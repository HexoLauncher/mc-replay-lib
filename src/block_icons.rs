//! Block icon SVG rendering from installed Minecraft client JARs.
//!
//! Resolves block/item models directly from a client JAR (`assets/<ns>/items/`,
//! `models/item/`, `blockstates/`, and `particle` fallback) and produces a
//! self-contained SVG with base64-encoded PNG textures.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use serde_json::Value;
use zip::ZipArchive;

use crate::preview_clients::compare_versions;

const DISCOVERY_RETRY_INTERVAL: Duration = Duration::from_secs(30);
const MAX_ITEM_DEF_DEPTH: usize = 16;
const MAX_PARENT_DEPTH: usize = 32;
const MAX_TEX_REF_DEPTH: usize = 16;
const MAX_JSON_ENTRY_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PNG_ENTRY_BYTES: u64 = 8 * 1024 * 1024;
const VIEWBOX_SIZE: f64 = 32.0;

/// Strict validation of a block identifier: `[a-z0-9_.-]+:[a-z0-9_./-]+`, no `..`.
pub fn validate_block_id(id: &str) -> Result<(&str, &str), &'static str> {
    if id.is_empty() {
        return Err("missing block id");
    }
    if id.contains("..") {
        return Err("invalid block id");
    }
    let Some((ns, path)) = id.split_once(':') else {
        return Err("block id must include namespace");
    };
    if ns.is_empty() || path.is_empty() {
        return Err("invalid block id");
    }
    let ns_ok = ns
        .bytes()
        .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'.' | b'-'));
    let path_ok = path
        .bytes()
        .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'.' | b'/' | b'-'));
    if !ns_ok || !path_ok || path.starts_with('/') || path.ends_with('/') || path.contains("//") {
        return Err("invalid block id");
    }
    Ok((ns, path))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DiscoveredJar {
    pub version: String,
    pub path: PathBuf,
}

/// Returns true iff `name` parses as a Minecraft release version (2 or 3 dot-separated numeric parts).
pub(crate) fn is_release_version(name: &str) -> bool {
    let mut count = 0usize;
    for part in name.split('.') {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        if part.parse::<u32>().is_err() {
            return false;
        }
        count += 1;
    }
    matches!(count, 2 | 3)
}

/// Picks the best JAR for `wanted_version`: exact match, then closest newer,
/// then newest older; when `wanted_version` is `None`, picks the newest.
pub(crate) fn select_jar<'a>(
    candidates: &'a [DiscoveredJar],
    wanted_version: Option<&str>,
) -> Option<&'a Path> {
    if candidates.is_empty() {
        return None;
    }
    let wanted = wanted_version.map(str::trim).filter(|s| !s.is_empty());
    let Some(target) = wanted else {
        return candidates
            .iter()
            .max_by(|a, b| compare_versions(&a.version, &b.version).then_with(|| a.path.cmp(&b.path)))
            .map(|c| c.path.as_path());
    };

    // 1. Exact version match (preferring identical spelling first).
    if let Some(exact) = candidates.iter().find(|c| c.version == target) {
        return Some(exact.path.as_path());
    }
    if let Some(eq) = candidates
        .iter()
        .find(|c| compare_versions(&c.version, target) == Ordering::Equal)
    {
        return Some(eq.path.as_path());
    }

    // 2. Closest newer version.
    if let Some(newer) = candidates
        .iter()
        .filter(|c| compare_versions(&c.version, target) == Ordering::Greater)
        .min_by(|a, b| compare_versions(&a.version, &b.version).then_with(|| a.path.cmp(&b.path)))
    {
        return Some(newer.path.as_path());
    }

    // 3. Newest older version.
    candidates
        .iter()
        .filter(|c| compare_versions(&c.version, target) == Ordering::Less)
        .max_by(|a, b| compare_versions(&a.version, &b.version).then_with(|| a.path.cmp(&b.path)))
        .map(|c| c.path.as_path())
}

fn default_search_roots() -> (Option<PathBuf>, Option<PathBuf>) {
    #[cfg(target_os = "windows")]
    {
        let data = std::env::var_os("APPDATA").map(PathBuf::from);
        let vanilla = data.as_ref().map(|d| d.join(".minecraft"));
        (data, vanilla)
    }
    #[cfg(target_os = "macos")]
    {
        let data = std::env::var_os("HOME")
            .map(|h| PathBuf::from(h).join("Library").join("Application Support"));
        let vanilla = data.as_ref().map(|d| d.join("minecraft"));
        (data, vanilla)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let data = std::env::var_os("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("share"))
            });
        let vanilla = std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".minecraft"));
        (data, vanilla)
    }
}

pub(crate) fn discover_jars_in(
    data_dir: Option<&Path>,
    vanilla_dir: Option<&Path>,
) -> Vec<DiscoveredJar> {
    let mut found = Vec::new();

    if let Some(data) = data_dir {
        // <data>/Nolauncher/instance/*/<v>.jar
        let nolauncher_instances = data.join("Nolauncher").join("instance");
        if let Ok(instances) = fs::read_dir(&nolauncher_instances) {
            for instance in instances.flatten() {
                let inst_path = instance.path();
                if !inst_path.is_dir() {
                    continue;
                }
                if let Ok(files) = fs::read_dir(&inst_path) {
                    for file in files.flatten() {
                        let path = file.path();
                        if !path.is_file() {
                            continue;
                        }
                        if path
                            .extension()
                            .and_then(|e| e.to_str())
                            .is_some_and(|e| e.eq_ignore_ascii_case("jar"))
                            && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
                            && is_release_version(stem)
                        {
                            found.push(DiscoveredJar {
                                version: stem.to_owned(),
                                path,
                            });
                        }
                    }
                }
            }
        }

        // <data>/PrismLauncher/libraries/com/mojang/minecraft/<v>/minecraft-<v>-client.jar
        let prism_mc = data
            .join("PrismLauncher")
            .join("libraries")
            .join("com")
            .join("mojang")
            .join("minecraft");
        if let Ok(versions) = fs::read_dir(&prism_mc) {
            for ver_entry in versions.flatten() {
                let ver_dir = ver_entry.path();
                if !ver_dir.is_dir() {
                    continue;
                }
                let Some(ver) = ver_entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                if !is_release_version(&ver) {
                    continue;
                }
                let jar = ver_dir.join(format!("minecraft-{ver}-client.jar"));
                if jar.is_file() {
                    found.push(DiscoveredJar {
                        version: ver,
                        path: jar,
                    });
                }
            }
        }
    }

    // <vanilla>/versions/<v>/<v>.jar
    if let Some(vanilla) = vanilla_dir {
        let versions_dir = vanilla.join("versions");
        if let Ok(versions) = fs::read_dir(&versions_dir) {
            for ver_entry in versions.flatten() {
                let ver_dir = ver_entry.path();
                if !ver_dir.is_dir() {
                    continue;
                }
                let Some(ver) = ver_entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                if !is_release_version(&ver) {
                    continue;
                }
                let jar = ver_dir.join(format!("{ver}.jar"));
                if jar.is_file() {
                    found.push(DiscoveredJar {
                        version: ver,
                        path: jar,
                    });
                }
            }
        }
    }

    found.sort_by(|a, b| {
        compare_versions(&a.version, &b.version).then_with(|| a.path.cmp(&b.path))
    });
    found
}

fn discover_jars() -> Vec<DiscoveredJar> {
    let (data, vanilla) = default_search_roots();
    discover_jars_in(data.as_deref(), vanilla.as_deref())
}

struct DiscoveryState {
    last_attempt: Option<Instant>,
    jars: Vec<DiscoveredJar>,
}

/// Thread-safe cache of open client JARs and rendered block icon SVGs (including misses).
pub struct BlockIconCache {
    explicit_jar: Option<PathBuf>,
    discovery: Mutex<DiscoveryState>,
    renderers: Mutex<HashMap<PathBuf, Arc<JarIconRenderer>>>,
}

impl BlockIconCache {
    pub fn new(explicit_jar: Option<PathBuf>) -> Self {
        Self {
            explicit_jar,
            discovery: Mutex::new(DiscoveryState {
                last_attempt: None,
                jars: Vec::new(),
            }),
            renderers: Mutex::new(HashMap::new()),
        }
    }

    /// Renders (or retrieves from cache) the SVG icon for a validated block id.
    /// Returns `None` if no client JAR is available or the block has nothing drawable.
    pub fn render_svg(&self, id: &str, recording_version: Option<&str>) -> Option<Arc<Vec<u8>>> {
        let (ns, path) = validate_block_id(id).ok()?;
        let jar_path = self.resolve_jar_path(recording_version)?;
        let renderer = self.renderer_for(&jar_path)?;
        renderer.render_svg(id, ns, path)
    }

    fn resolve_jar_path(&self, recording_version: Option<&str>) -> Option<PathBuf> {
        if let Some(explicit) = &self.explicit_jar {
            return explicit.is_file().then(|| explicit.clone());
        }
        let mut guard = self.discovery.lock().unwrap_or_else(|e| e.into_inner());
        let needs_discovery = match guard.last_attempt {
            None => true,
            Some(when) => guard.jars.is_empty() && when.elapsed() >= DISCOVERY_RETRY_INTERVAL,
        };
        if needs_discovery {
            guard.jars = discover_jars();
            guard.last_attempt = Some(Instant::now());
        }
        select_jar(&guard.jars, recording_version).map(Path::to_path_buf)
    }

    fn renderer_for(&self, jar_path: &Path) -> Option<Arc<JarIconRenderer>> {
        {
            let guard = self.renderers.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = guard.get(jar_path) {
                return Some(Arc::clone(existing));
            }
        }
        let opened = JarIconRenderer::open(jar_path).ok()?;
        let renderer = Arc::new(opened);
        let mut guard = self.renderers.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard
            .entry(jar_path.to_path_buf())
            .or_insert_with(|| Arc::clone(&renderer));
        Some(Arc::clone(entry))
    }
}

struct JarIconRenderer {
    archive: Mutex<ZipArchive<File>>,
    cache: RwLock<HashMap<String, Option<Arc<Vec<u8>>>>>,
}

impl JarIconRenderer {
    fn open(path: &Path) -> Result<Self, String> {
        let file = File::open(path).map_err(|e| e.to_string())?;
        let archive = ZipArchive::new(file).map_err(|e| e.to_string())?;
        Ok(Self {
            archive: Mutex::new(archive),
            cache: RwLock::new(HashMap::new()),
        })
    }

    fn render_svg(&self, id: &str, ns: &str, path: &str) -> Option<Arc<Vec<u8>>> {
        if let Ok(guard) = self.cache.read()
            && let Some(cached) = guard.get(id)
        {
            return cached.clone();
        }

        let rendered = {
            let mut archive = self.archive.lock().unwrap_or_else(|e| e.into_inner());
            render_block_from_archive(&mut archive, ns, path).map(|svg| Arc::new(svg.into_bytes()))
        };

        if let Ok(mut guard) = self.cache.write() {
            guard.insert(id.to_owned(), rendered.clone());
        }
        rendered
    }
}

// ---------------------------------------------------------------------------
// Archive reading helpers
// ---------------------------------------------------------------------------

fn read_zip_bytes(archive: &mut ZipArchive<File>, entry_name: &str, limit: u64) -> Option<Vec<u8>> {
    let mut entry = archive.by_name(entry_name).ok()?;
    if entry.size() > limit {
        return None;
    }
    let mut buf = Vec::with_capacity(entry.size() as usize);
    entry.read_to_end(&mut buf).ok()?;
    Some(buf)
}

fn read_zip_json(archive: &mut ZipArchive<File>, entry_name: &str) -> Option<Value> {
    let bytes = read_zip_bytes(archive, entry_name, MAX_JSON_ENTRY_BYTES)?;
    serde_json::from_slice(&bytes).ok()
}

fn zip_entry_exists(archive: &mut ZipArchive<File>, entry_name: &str) -> bool {
    archive.by_name(entry_name).is_ok()
}

fn parse_resloc(raw: &str) -> (&str, &str) {
    match raw.split_once(':') {
        Some((ns, path)) if !ns.is_empty() => (ns, path),
        _ => ("minecraft", raw),
    }
}

fn normalize_resloc(raw: &str) -> String {
    let (ns, path) = parse_resloc(raw);
    format!("{ns}:{path}")
}

// ---------------------------------------------------------------------------
// Tints
// ---------------------------------------------------------------------------

type Rgb = [f64; 3];

fn rgb_from_u32(hex: u32) -> Rgb {
    [
        ((hex >> 16) & 0xFF) as f64 / 255.0,
        ((hex >> 8) & 0xFF) as f64 / 255.0,
        (hex & 0xFF) as f64 / 255.0,
    ]
}

const TINT_GRASS: Rgb = [0x7C as f64 / 255.0, 0xBD as f64 / 255.0, 0x6B as f64 / 255.0];
const TINT_FOLIAGE: Rgb = [0x48 as f64 / 255.0, 0xB5 as f64 / 255.0, 0x18 as f64 / 255.0];
const TINT_SPRUCE: Rgb = [0x61 as f64 / 255.0, 0x99 as f64 / 255.0, 0x61 as f64 / 255.0];
const TINT_BIRCH: Rgb = [0x80 as f64 / 255.0, 0xA7 as f64 / 255.0, 0x55 as f64 / 255.0];
const TINT_LILY_PAD: Rgb = [0x20 as f64 / 255.0, 0x80 as f64 / 255.0, 0x30 as f64 / 255.0];
const TINT_WATER: Rgb = [0x3F as f64 / 255.0, 0x76 as f64 / 255.0, 0xE4 as f64 / 255.0];
const TINT_REDSTONE: Rgb = [0xFF as f64 / 255.0, 0x32 as f64 / 255.0, 0x00 as f64 / 255.0];

fn parse_tint_color_value(v: &Value) -> Option<Rgb> {
    if let Some(n) = v.as_i64() {
        return Some(rgb_from_u32((n as i32) as u32));
    }
    if let Some(arr) = v.as_array()
        && arr.len() == 3
    {
        let r = arr[0].as_f64()?;
        let g = arr[1].as_f64()?;
        let b = arr[2].as_f64()?;
        if r.is_finite() && g.is_finite() && b.is_finite() {
            return Some([r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0)]);
        }
    }
    None
}

fn parse_item_tints(val: Option<&Value>) -> Vec<Option<Rgb>> {
    let Some(arr) = val.and_then(Value::as_array) else {
        return Vec::new();
    };
    arr.iter()
        .map(|entry| {
            let ty = entry.get("type").and_then(Value::as_str).unwrap_or("");
            let (_, short_ty) = parse_resloc(ty);
            match short_ty {
                "constant" => entry.get("value").and_then(parse_tint_color_value),
                "grass" => Some(TINT_GRASS),
                "foliage" => Some(TINT_FOLIAGE),
                "dye" | "map_color" | "potion" | "firework" | "team" | "custom_model_data" => {
                    entry.get("default").and_then(parse_tint_color_value)
                }
                _ => entry
                    .get("value")
                    .or_else(|| entry.get("default"))
                    .and_then(parse_tint_color_value),
            }
        })
        .collect()
}

fn id_based_tint(ns: &str, path: &str) -> Option<Rgb> {
    if ns != "minecraft" {
        return None;
    }
    match path {
        "grass_block" | "grass" | "short_grass" | "tall_grass" | "fern" | "large_fern"
        | "potted_fern" | "bush" | "pink_petals" | "wildflowers" | "sugar_cane" => Some(TINT_GRASS),
        "spruce_leaves" => Some(TINT_SPRUCE),
        "birch_leaves" => Some(TINT_BIRCH),
        "lily_pad" => Some(TINT_LILY_PAD),
        "oak_leaves" | "jungle_leaves" | "acacia_leaves" | "dark_oak_leaves"
        | "mangrove_leaves" | "vine" | "leaf_litter" | "melon_stem" | "pumpkin_stem"
        | "attached_melon_stem" | "attached_pumpkin_stem" => Some(TINT_FOLIAGE),
        "water" | "water_cauldron" | "bubble_column" => Some(TINT_WATER),
        "redstone_wire" => Some(TINT_REDSTONE),
        _ => None,
    }
}

fn resolve_tint(tints: &[Option<Rgb>], tint_index: usize, ns: &str, path: &str) -> Option<Rgb> {
    if let Some(slot) = tints.get(tint_index)
        && slot.is_some()
    {
        return *slot;
    }
    if tint_index == 0 {
        return id_based_tint(ns, path);
    }
    None
}

// ---------------------------------------------------------------------------
// Model resolution
// ---------------------------------------------------------------------------

struct ItemModelRef {
    model: String,
    tints: Vec<Option<Rgb>>,
}

fn walk_item_model_def(node: &Value, depth: usize) -> Option<ItemModelRef> {
    if depth >= MAX_ITEM_DEF_DEPTH {
        return None;
    }
    let obj = node.as_object()?;
    let ty = obj.get("type").and_then(Value::as_str);
    if let Some(ty) = ty {
        let (_, short_ty) = parse_resloc(ty);
        if short_ty == "model"
            && let Some(model) = obj.get("model").and_then(Value::as_str)
        {
            return Some(ItemModelRef {
                model: model.to_owned(),
                tints: parse_item_tints(obj.get("tints")),
            });
        }
        if short_ty == "special"
            && let Some(base) = obj.get("base").and_then(Value::as_str)
        {
            return Some(ItemModelRef {
                model: base.to_owned(),
                tints: parse_item_tints(obj.get("tints")),
            });
        }
    }

    if let Some(inner) = obj.get("model")
        && inner.is_object()
        && let Some(found) = walk_item_model_def(inner, depth + 1)
    {
        return Some(found);
    }
    if let Some(fallback) = obj.get("fallback")
        && let Some(found) = walk_item_model_def(fallback, depth + 1)
    {
        return Some(found);
    }
    if let Some(cases) = obj.get("cases").and_then(Value::as_array) {
        for case in cases {
            if let Some(m) = case.get("model")
                && let Some(found) = walk_item_model_def(m, depth + 1)
            {
                return Some(found);
            }
        }
    }
    if let Some(entries) = obj.get("entries").and_then(Value::as_array) {
        for entry in entries {
            if let Some(m) = entry.get("model")
                && let Some(found) = walk_item_model_def(m, depth + 1)
            {
                return Some(found);
            }
        }
    }
    if let Some(on_false) = obj.get("on_false")
        && let Some(found) = walk_item_model_def(on_false, depth + 1)
    {
        return Some(found);
    }
    if let Some(on_true) = obj.get("on_true")
        && let Some(found) = walk_item_model_def(on_true, depth + 1)
    {
        return Some(found);
    }
    if let Some(models) = obj.get("models").and_then(Value::as_array) {
        for m in models {
            if let Some(found) = walk_item_model_def(m, depth + 1) {
                return Some(found);
            }
        }
    }
    None
}

fn resolve_item_def(archive: &mut ZipArchive<File>, ns: &str, path: &str) -> Option<ItemModelRef> {
    let entry = format!("assets/{ns}/items/{path}.json");
    let json = read_zip_json(archive, &entry)?;
    let root = json.get("model")?;
    walk_item_model_def(root, 0)
}

fn extract_blockstate_model_from_apply(val: &Value) -> Option<String> {
    if let Some(model) = val.get("model").and_then(Value::as_str) {
        return Some(model.to_owned());
    }
    if let Some(arr) = val.as_array() {
        for item in arr {
            if let Some(model) = item.get("model").and_then(Value::as_str) {
                return Some(model.to_owned());
            }
        }
    }
    None
}

fn resolve_blockstate_model(archive: &mut ZipArchive<File>, ns: &str, path: &str) -> Option<String> {
    let entry = format!("assets/{ns}/blockstates/{path}.json");
    let json = read_zip_json(archive, &entry)?;
    if let Some(variants) = json.get("variants").and_then(Value::as_object) {
        if let Some(empty) = variants.get("")
            && let Some(model) = extract_blockstate_model_from_apply(empty)
        {
            return Some(model);
        }
        for val in variants.values() {
            if let Some(model) = extract_blockstate_model_from_apply(val) {
                return Some(model);
            }
        }
    }
    if let Some(multipart) = json.get("multipart").and_then(Value::as_array) {
        for part in multipart {
            if let Some(apply) = part.get("apply")
                && let Some(model) = extract_blockstate_model_from_apply(apply)
            {
                return Some(model);
            }
        }
    }
    None
}

fn extract_texture_value(val: &Value) -> Option<&str> {
    val.as_str()
        .or_else(|| val.get("sprite").and_then(Value::as_str))
}

struct ResolvedModel {
    textures: HashMap<String, String>,
    elements: Vec<ModelElement>,
    gui_rotation: [f64; 3],
    is_generated: bool,
}

#[derive(Clone)]
struct ModelElement {
    from: [f64; 3],
    to: [f64; 3],
    rotation: Option<ElementRotation>,
    shade: bool,
    faces: Vec<(FaceDir, ModelFace)>,
}

#[derive(Clone)]
struct ElementRotation {
    origin: [f64; 3],
    angles: [f64; 3],
    rescale_axis: Option<usize>,
    rescale_angle_deg: f64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum FaceDir {
    Up,
    Down,
    North,
    South,
    West,
    East,
}

impl FaceDir {
    fn from_name(name: &str) -> Option<Self> {
        match name {
            "up" => Some(Self::Up),
            "down" => Some(Self::Down),
            "north" => Some(Self::North),
            "south" => Some(Self::South),
            "west" => Some(Self::West),
            "east" => Some(Self::East),
            _ => None,
        }
    }
}

#[derive(Clone)]
struct ModelFace {
    uv: Option<[f64; 4]>,
    texture: String,
    rotation: i32,
    tint_index: Option<usize>,
}

fn parse_vec3(val: &Value) -> Option<[f64; 3]> {
    let arr = val.as_array()?;
    if arr.len() != 3 {
        return None;
    }
    let x = arr[0].as_f64()?;
    let y = arr[1].as_f64()?;
    let z = arr[2].as_f64()?;
    if x.is_finite() && y.is_finite() && z.is_finite() {
        Some([x, y, z])
    } else {
        None
    }
}

fn parse_vec4(val: &Value) -> Option<[f64; 4]> {
    let arr = val.as_array()?;
    if arr.len() != 4 {
        return None;
    }
    let a = arr[0].as_f64()?;
    let b = arr[1].as_f64()?;
    let c = arr[2].as_f64()?;
    let d = arr[3].as_f64()?;
    if a.is_finite() && b.is_finite() && c.is_finite() && d.is_finite() {
        Some([a, b, c, d])
    } else {
        None
    }
}

fn parse_elements(arr: &[Value]) -> Vec<ModelElement> {
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let Some(from) = item.get("from").and_then(parse_vec3) else {
            continue;
        };
        let Some(to) = item.get("to").and_then(parse_vec3) else {
            continue;
        };
        let shade = item.get("shade").and_then(Value::as_bool).unwrap_or(true);
        let rotation = item.get("rotation").and_then(|rot| {
            let origin = rot
                .get("origin")
                .and_then(parse_vec3)
                .unwrap_or([8.0, 8.0, 8.0]);
            let rescale = rot.get("rescale").and_then(Value::as_bool).unwrap_or(false);
            if let (Some(axis), Some(angle)) = (
                rot.get("axis").and_then(Value::as_str),
                rot.get("angle").and_then(Value::as_f64),
            ) && angle.is_finite()
            {
                let (angles, axis_idx) = match axis {
                    "x" => ([angle, 0.0, 0.0], 0),
                    "y" => ([0.0, angle, 0.0], 1),
                    "z" => ([0.0, 0.0, angle], 2),
                    _ => return None,
                };
                return Some(ElementRotation {
                    origin,
                    angles,
                    rescale_axis: rescale.then_some(axis_idx),
                    rescale_angle_deg: angle,
                });
            }
            // 1.21.11+ multi-axis rotation `{ "x": ..., "y": ..., "z": ... }`
            let rx = rot.get("x").and_then(Value::as_f64).unwrap_or(0.0);
            let ry = rot.get("y").and_then(Value::as_f64).unwrap_or(0.0);
            let rz = rot.get("z").and_then(Value::as_f64).unwrap_or(0.0);
            if rx.is_finite()
                && ry.is_finite()
                && rz.is_finite()
                && (rx != 0.0 || ry != 0.0 || rz != 0.0)
            {
                Some(ElementRotation {
                    origin,
                    angles: [rx, ry, rz],
                    rescale_axis: None,
                    rescale_angle_deg: 0.0,
                })
            } else {
                None
            }
        });
        let mut faces = Vec::new();
        if let Some(face_map) = item.get("faces").and_then(Value::as_object) {
            for (name, fval) in face_map {
                let Some(dir) = FaceDir::from_name(name) else {
                    continue;
                };
                let Some(tex) = fval.get("texture").and_then(extract_texture_value) else {
                    continue;
                };
                let uv = fval.get("uv").and_then(parse_vec4);
                let rotation = fval
                    .get("rotation")
                    .and_then(Value::as_i64)
                    .map(|r| r.rem_euclid(360) as i32)
                    .unwrap_or(0);
                let tint_index = fval
                    .get("tintindex")
                    .and_then(Value::as_i64)
                    .and_then(|i| usize::try_from(i).ok());
                faces.push((
                    dir,
                    ModelFace {
                        uv,
                        texture: tex.to_owned(),
                        rotation,
                        tint_index,
                    },
                ));
            }
        }
        out.push(ModelElement {
            from,
            to,
            rotation,
            shade,
            faces,
        });
    }
    out
}

fn is_generated_parent(model_ref: &str) -> bool {
    let norm = normalize_resloc(model_ref);
    matches!(
        norm.as_str(),
        "minecraft:item/generated"
            | "minecraft:builtin/generated"
            | "minecraft:item/handheld"
            | "minecraft:item/handheld_rod"
            | "minecraft:item/handheld_mace"
    )
}

fn resolve_model_chain(archive: &mut ZipArchive<File>, model_ref: &str) -> Option<ResolvedModel> {
    let mut chain: Vec<Value> = Vec::new();
    let mut visited = HashSet::new();
    let mut current = normalize_resloc(model_ref);
    let mut is_generated = false;

    for _ in 0..MAX_PARENT_DEPTH {
        if is_generated_parent(&current) {
            is_generated = true;
        }
        if !visited.insert(current.clone()) {
            break;
        }
        let (ns, path) = parse_resloc(&current);
        let entry = format!("assets/{ns}/models/{path}.json");
        let Some(json) = read_zip_json(archive, &entry) else {
            break;
        };
        let next_parent = json
            .get("parent")
            .and_then(Value::as_str)
            .map(normalize_resloc);
        chain.push(json);
        match next_parent {
            Some(parent) => {
                if is_generated_parent(&parent) {
                    is_generated = true;
                }
                current = parent;
            }
            None => break,
        }
    }

    if chain.is_empty() {
        return None;
    }

    let mut textures = HashMap::new();
    let mut gui_rotation = [30.0, 225.0, 0.0];
    let mut elements = Vec::new();

    // Merge from root parent down to child so child values override parent values.
    for model in chain.iter().rev() {
        if let Some(tex_map) = model.get("textures").and_then(Value::as_object) {
            for (k, v) in tex_map {
                if let Some(tex) = extract_texture_value(v) {
                    textures.insert(k.clone(), tex.to_owned());
                }
            }
        }
        if let Some(rot) = model
            .get("display")
            .and_then(|d| d.get("gui"))
            .and_then(|g| g.get("rotation"))
            .and_then(parse_vec3)
        {
            gui_rotation = rot;
        }
        if let Some(elems) = model.get("elements").and_then(Value::as_array) {
            elements = parse_elements(elems);
        }
    }

    Some(ResolvedModel {
        textures,
        elements,
        gui_rotation,
        is_generated,
    })
}

fn resolve_texture_ref<'a>(
    textures: &'a HashMap<String, String>,
    mut raw: &'a str,
) -> Option<&'a str> {
    for _ in 0..MAX_TEX_REF_DEPTH {
        if let Some(key) = raw.strip_prefix('#') {
            raw = textures.get(key)?.as_str();
        } else if !raw.is_empty() {
            return Some(raw);
        } else {
            return None;
        }
    }
    None
}

// ---------------------------------------------------------------------------
// PNG IHDR + animated strips + base64
// ---------------------------------------------------------------------------

struct LoadedTexture {
    data_uri: String,
    /// Height in 16x16 UV space so that `[0..16, 0..16]` covers exactly frame 0.
    uv_height: f64,
}

fn parse_png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    const PNG_SIG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    if bytes.len() < 24 || &bytes[0..8] != PNG_SIG || &bytes[12..16] != b"IHDR" {
        return None;
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    if width == 0 || height == 0 {
        return None;
    }
    Some((width, height))
}

fn load_texture(archive: &mut ZipArchive<File>, tex_ref: &str) -> Option<LoadedTexture> {
    let (ns, path) = parse_resloc(tex_ref);
    let png_entry = format!("assets/{ns}/textures/{path}.png");
    let png_bytes = read_zip_bytes(archive, &png_entry, MAX_PNG_ENTRY_BYTES)?;
    let (width, height) = parse_png_dimensions(&png_bytes)?;

    let mcmeta_entry = format!("assets/{ns}/textures/{path}.png.mcmeta");
    let uv_height = if height > width && zip_entry_exists(archive, &mcmeta_entry) {
        let frame_h = read_zip_json(archive, &mcmeta_entry)
            .and_then(|v| v.get("animation")?.get("height")?.as_u64())
            .and_then(|h| u32::try_from(h).ok())
            .filter(|&h| h > 0 && h <= height)
            .unwrap_or(width);
        16.0 * (height as f64) / (frame_h as f64)
    } else {
        16.0
    };

    let data_uri = format!("data:image/png;base64,{}", base64_encode(&png_bytes));
    Some(LoadedTexture {
        data_uri,
        uv_height,
    })
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

// ---------------------------------------------------------------------------
// 3D math & projection
// ---------------------------------------------------------------------------

fn rot_x(v: [f64; 3], deg: f64) -> [f64; 3] {
    if deg == 0.0 {
        return v;
    }
    let (s, c) = deg.to_radians().sin_cos();
    [v[0], v[1] * c - v[2] * s, v[1] * s + v[2] * c]
}

fn rot_y(v: [f64; 3], deg: f64) -> [f64; 3] {
    if deg == 0.0 {
        return v;
    }
    let (s, c) = deg.to_radians().sin_cos();
    [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c]
}

fn rot_z(v: [f64; 3], deg: f64) -> [f64; 3] {
    if deg == 0.0 {
        return v;
    }
    let (s, c) = deg.to_radians().sin_cos();
    [v[0] * c - v[1] * s, v[0] * s + v[1] * c, v[2]]
}

fn apply_element_rotation(p: [f64; 3], rot: &ElementRotation) -> [f64; 3] {
    let mut v = [
        p[0] - rot.origin[0],
        p[1] - rot.origin[1],
        p[2] - rot.origin[2],
    ];
    v = rot_z(v, rot.angles[2]);
    v = rot_y(v, rot.angles[1]);
    v = rot_x(v, rot.angles[0]);
    if let Some(axis) = rot.rescale_axis {
        let c = rot.rescale_angle_deg.to_radians().cos().abs();
        if c > 1e-4 {
            let scale = 1.0 / c;
            for (i, comp) in v.iter_mut().enumerate() {
                if i != axis {
                    *comp *= scale;
                }
            }
        }
    }
    [
        v[0] + rot.origin[0],
        v[1] + rot.origin[1],
        v[2] + rot.origin[2],
    ]
}

fn project_gui(p: [f64; 3], gui_rot: [f64; 3]) -> [f64; 3] {
    let centered = [p[0] - 8.0, p[1] - 8.0, p[2] - 8.0];
    // Minecraft ItemTransform applies Euler XYZ: R_x(rx) * R_y(ry) * R_z(rz).
    let v = rot_x(rot_y(rot_z(centered, gui_rot[2]), gui_rot[1]), gui_rot[0]);
    // Screen X = +v.x, Screen Y = -v.y (SVG Y points down), Depth = +v.z (closer to viewer).
    [v[0], -v[1], v[2]]
}

fn face_corners_and_default_uv(
    from: [f64; 3],
    to: [f64; 3],
    dir: FaceDir,
) -> ([[f64; 3]; 4], [f64; 4]) {
    let [x1, y1, z1] = from;
    let [x2, y2, z2] = to;
    match dir {
        FaceDir::Up => (
            [[x1, y2, z1], [x2, y2, z1], [x2, y2, z2], [x1, y2, z2]],
            [x1, z1, x2, z2],
        ),
        FaceDir::Down => (
            [[x1, y1, z2], [x2, y1, z2], [x2, y1, z1], [x1, y1, z1]],
            [x1, 16.0 - z2, x2, 16.0 - z1],
        ),
        FaceDir::North => (
            [[x2, y2, z1], [x1, y2, z1], [x1, y1, z1], [x2, y1, z1]],
            [16.0 - x2, 16.0 - y2, 16.0 - x1, 16.0 - y1],
        ),
        FaceDir::South => (
            [[x1, y2, z2], [x2, y2, z2], [x2, y1, z2], [x1, y1, z2]],
            [x1, 16.0 - y2, x2, 16.0 - y1],
        ),
        FaceDir::West => (
            [[x1, y2, z1], [x1, y2, z2], [x1, y1, z2], [x1, y1, z1]],
            [z1, 16.0 - y2, z2, 16.0 - y1],
        ),
        FaceDir::East => (
            [[x2, y2, z2], [x2, y2, z1], [x2, y1, z1], [x2, y1, z2]],
            [16.0 - z2, 16.0 - y2, 16.0 - z1, 16.0 - y1],
        ),
    }
}

fn face_camera_normal(projected: &[[f64; 3]; 4]) -> [f64; 3] {
    // Convert screen Y back to camera +Y before computing outward normal (BL - TL) x (TR - TL).
    let to_cam = |p: [f64; 3]| [p[0], -p[1], p[2]];
    let tl = to_cam(projected[0]);
    let tr = to_cam(projected[1]);
    let bl = to_cam(projected[3]);
    let a = [bl[0] - tl[0], bl[1] - tl[1], bl[2] - tl[2]];
    let b = [tr[0] - tl[0], tr[1] - tl[1], tr[2] - tl[2]];
    let n = [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ];
    let len = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
    if len > 1e-9 {
        [n[0] / len, n[1] / len, n[2] / len]
    } else {
        [0.0, 0.0, 1.0]
    }
}

fn shade_for_normal(normal: [f64; 3], shade_enabled: bool) -> f64 {
    if !shade_enabled {
        return 1.0;
    }
    if normal[1] > 0.5 {
        1.0
    } else if normal[1] < -0.5 {
        0.5
    } else if normal[0] < 0.0 {
        0.8
    } else {
        0.6
    }
}

// ---------------------------------------------------------------------------
// SVG generation
// ---------------------------------------------------------------------------

struct SvgDefs {
    textures: HashMap<String, (usize, LoadedTexture)>,
    texture_order: Vec<String>,
    filters: HashMap<(u16, u16, u16), (usize, Rgb)>,
    filter_order: Vec<(u16, u16, u16)>,
    clips: Vec<[f64; 4]>,
}

impl SvgDefs {
    fn new() -> Self {
        Self {
            textures: HashMap::new(),
            texture_order: Vec::new(),
            filters: HashMap::new(),
            filter_order: Vec::new(),
            clips: Vec::new(),
        }
    }

    fn ensure_texture(
        &mut self,
        archive: &mut ZipArchive<File>,
        tex_ref: &str,
    ) -> Option<usize> {
        let key = normalize_resloc(tex_ref);
        if let Some((idx, _)) = self.textures.get(&key) {
            return Some(*idx);
        }
        let loaded = load_texture(archive, &key)?;
        let idx = self.texture_order.len();
        self.texture_order.push(key.clone());
        self.textures.insert(key, (idx, loaded));
        Some(idx)
    }

    fn ensure_filter(&mut self, rgb: Rgb) -> Option<usize> {
        let q = (
            (rgb[0].clamp(0.0, 1.0) * 1000.0).round() as u16,
            (rgb[1].clamp(0.0, 1.0) * 1000.0).round() as u16,
            (rgb[2].clamp(0.0, 1.0) * 1000.0).round() as u16,
        );
        if q == (1000, 1000, 1000) {
            return None;
        }
        if let Some((idx, _)) = self.filters.get(&q) {
            return Some(*idx);
        }
        let idx = self.filter_order.len();
        self.filter_order.push(q);
        self.filters.insert(q, (idx, rgb));
        Some(idx)
    }

    fn add_clip(&mut self, x: f64, y: f64, w: f64, h: f64) -> usize {
        let idx = self.clips.len();
        self.clips.push([x, y, w, h]);
        idx
    }

    fn write_defs(&self, out: &mut String) {
        out.push_str("<defs>");
        for key in &self.texture_order {
            if let Some((idx, tex)) = self.textures.get(key) {
                let _ = write!(
                    out,
                    r#"<image id="t{idx}" href="{}" x="0" y="0" width="16" height="{:.4}" preserveAspectRatio="none"/>"#,
                    tex.data_uri, tex.uv_height
                );
            }
        }
        for q in &self.filter_order {
            if let Some((idx, rgb)) = self.filters.get(q) {
                let _ = write!(
                    out,
                    r#"<filter id="f{idx}" color-interpolation-filters="sRGB" x="0%" y="0%" width="100%" height="100%"><feColorMatrix type="matrix" values="{:.4} 0 0 0 0 0 {:.4} 0 0 0 0 0 {:.4} 0 0 0 0 0 1 0"/></filter>"#,
                    rgb[0], rgb[1], rgb[2]
                );
            }
        }
        for (idx, [x, y, w, h]) in self.clips.iter().enumerate() {
            let _ = write!(
                out,
                r#"<clipPath id="c{idx}"><rect x="{x:.4}" y="{y:.4}" width="{w:.4}" height="{h:.4}"/></clipPath>"#
            );
        }
        out.push_str("</defs>");
    }
}

struct ProjectedFace {
    depth: f64,
    order: usize,
    corners_2d: [[f64; 2]; 4],
    uv: [f64; 4],
    rotation: i32,
    tex_idx: usize,
    filter_idx: Option<usize>,
}

fn render_elements_svg(
    archive: &mut ZipArchive<File>,
    model: &ResolvedModel,
    tints: &[Option<Rgb>],
    ns: &str,
    path: &str,
) -> Option<String> {
    if model.elements.is_empty() {
        return None;
    }

    let mut defs = SvgDefs::new();
    let mut faces = Vec::new();
    let mut min_x = f64::INFINITY;
    let mut max_x = f64::NEG_INFINITY;
    let mut min_y = f64::INFINITY;
    let mut max_y = f64::NEG_INFINITY;

    // Seed bounds with a full [0..16]^3 cube so full cubes fill the viewBox and
    // partial shapes retain their size relative to a full cube.
    for cx in [0.0, 16.0] {
        for cy in [0.0, 16.0] {
            for cz in [0.0, 16.0] {
                let p = project_gui([cx, cy, cz], model.gui_rotation);
                min_x = min_x.min(p[0]);
                max_x = max_x.max(p[0]);
                min_y = min_y.min(p[1]);
                max_y = max_y.max(p[1]);
            }
        }
    }

    let mut order_counter = 0usize;
    for elem in &model.elements {
        for (dir, face) in &elem.faces {
            let (raw_corners, default_uv) = face_corners_and_default_uv(elem.from, elem.to, *dir);
            let mut projected = [[0.0; 3]; 4];
            for (i, &corner) in raw_corners.iter().enumerate() {
                let rotated = match &elem.rotation {
                    Some(rot) => apply_element_rotation(corner, rot),
                    None => corner,
                };
                projected[i] = project_gui(rotated, model.gui_rotation);
            }

            // Back-face culling in 2D screen space (positive cross product = front-facing).
            let ux = projected[1][0] - projected[0][0];
            let uy = projected[1][1] - projected[0][1];
            let vx = projected[3][0] - projected[0][0];
            let vy = projected[3][1] - projected[0][1];
            if ux * vy - uy * vx <= 1e-6 {
                continue;
            }

            let uv = face.uv.unwrap_or(default_uv);
            if (uv[2] - uv[0]).abs() < 1e-6 || (uv[3] - uv[1]).abs() < 1e-6 {
                continue;
            }

            let Some(tex_resloc) = resolve_texture_ref(&model.textures, &face.texture) else {
                continue;
            };
            let Some(tex_idx) = defs.ensure_texture(archive, tex_resloc) else {
                continue;
            };

            let normal = face_camera_normal(&projected);
            let shade = shade_for_normal(normal, elem.shade);
            let tint = face
                .tint_index
                .and_then(|idx| resolve_tint(tints, idx, ns, path))
                .unwrap_or([1.0, 1.0, 1.0]);
            let combined = [tint[0] * shade, tint[1] * shade, tint[2] * shade];
            let filter_idx = defs.ensure_filter(combined);

            for p in &projected {
                min_x = min_x.min(p[0]);
                max_x = max_x.max(p[0]);
                min_y = min_y.min(p[1]);
                max_y = max_y.max(p[1]);
            }

            let depth = (projected[0][2] + projected[1][2] + projected[2][2] + projected[3][2]) * 0.25;
            faces.push(ProjectedFace {
                depth,
                order: order_counter,
                corners_2d: [
                    [projected[0][0], projected[0][1]],
                    [projected[1][0], projected[1][1]],
                    [projected[2][0], projected[2][1]],
                    [projected[3][0], projected[3][1]],
                ],
                uv,
                rotation: face.rotation,
                tex_idx,
                filter_idx,
            });
            order_counter += 1;
        }
    }

    if faces.is_empty() {
        return None;
    }

    // Sort back to front with a total order; quantized depth preserves JSON order for overlays.
    faces.sort_by_key(|f| ((f.depth * 1000.0).round() as i64, f.order));

    let span = (max_x - min_x).max(max_y - min_y).max(1e-6);
    let pad = span * 0.02;
    let total = span + pad * 2.0;
    let scale = VIEWBOX_SIZE / total;
    let cx = (min_x + max_x) * 0.5;
    let cy = (min_y + max_y) * 0.5;
    let map_pt = |pt: [f64; 2]| -> [f64; 2] {
        [
            (pt[0] - cx) * scale + VIEWBOX_SIZE * 0.5,
            (pt[1] - cy) * scale + VIEWBOX_SIZE * 0.5,
        ]
    };

    let mut body = String::new();
    for face in &faces {
        let c = [
            map_pt(face.corners_2d[0]),
            map_pt(face.corners_2d[1]),
            map_pt(face.corners_2d[2]),
            map_pt(face.corners_2d[3]),
        ];
        let (p0, p1, p3) = match face.rotation {
            90 => (c[1], c[2], c[0]),
            180 => (c[2], c[3], c[1]),
            270 => (c[3], c[0], c[2]),
            _ => (c[0], c[1], c[3]),
        };

        let [u1, v1, u2, v2] = face.uv;
        let du = u2 - u1;
        let dv = v2 - v1;
        let a = (p1[0] - p0[0]) / du;
        let b = (p1[1] - p0[1]) / du;
        let mc = (p3[0] - p0[0]) / dv;
        let d = (p3[1] - p0[1]) / dv;
        let e = p0[0] - a * u1 - mc * v1;
        let f = p0[1] - b * u1 - d * v1;

        let clip_idx = defs.add_clip(
            u1.min(u2),
            v1.min(v2),
            du.abs(),
            dv.abs(),
        );

        let _ = write!(
            body,
            r#"<g transform="matrix({a:.4} {b:.4} {mc:.4} {d:.4} {e:.4} {f:.4})">"#
        );
        if let Some(fidx) = face.filter_idx {
            let _ = write!(
                body,
                r##"<g filter="url(#f{fidx})"><g clip-path="url(#c{clip_idx})"><use href="#t{}"/></g></g>"##,
                face.tex_idx
            );
        } else {
            let _ = write!(
                body,
                r##"<g clip-path="url(#c{clip_idx})"><use href="#t{}"/></g>"##,
                face.tex_idx
            );
        }
        body.push_str("</g>");
    }

    let mut svg = String::with_capacity(body.len() + 512);
    let _ = write!(
        svg,
        r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {s} {s}" width="{s}" height="{s}" style="image-rendering:pixelated">"#,
        s = VIEWBOX_SIZE as u32
    );
    defs.write_defs(&mut svg);
    svg.push_str(&body);
    svg.push_str("</svg>");
    Some(svg)
}

fn render_generated_svg(
    archive: &mut ZipArchive<File>,
    model: &ResolvedModel,
    tints: &[Option<Rgb>],
    ns: &str,
    path: &str,
) -> Option<String> {
    let mut layer_indices: Vec<(usize, &str)> = Vec::new();
    for (k, v) in &model.textures {
        if let Some(rest) = k.strip_prefix("layer")
            && let Ok(idx) = rest.parse::<usize>()
        {
            layer_indices.push((idx, v.as_str()));
        }
    }
    if layer_indices.is_empty() {
        return None;
    }
    layer_indices.sort_by_key(|(idx, _)| *idx);

    let mut defs = SvgDefs::new();
    let mut layers = Vec::new();
    for (layer_idx, raw_tex) in layer_indices {
        let Some(tex_resloc) = resolve_texture_ref(&model.textures, raw_tex) else {
            continue;
        };
        let Some(tex_idx) = defs.ensure_texture(archive, tex_resloc) else {
            continue;
        };
        let filter_idx = resolve_tint(tints, layer_idx, ns, path)
            .and_then(|rgb| defs.ensure_filter(rgb));
        layers.push((tex_idx, filter_idx));
    }

    if layers.is_empty() {
        return None;
    }

    let clip_idx = defs.add_clip(0.0, 0.0, 16.0, 16.0);
    let mut svg = String::with_capacity(512);
    svg.push_str(
        r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="32" height="32" style="image-rendering:pixelated">"#,
    );
    defs.write_defs(&mut svg);
    for (tex_idx, filter_idx) in layers {
        if let Some(fidx) = filter_idx {
            let _ = write!(
                svg,
                r##"<g filter="url(#f{fidx})"><g clip-path="url(#c{clip_idx})"><use href="#t{tex_idx}"/></g></g>"##
            );
        } else {
            let _ = write!(
                svg,
                r##"<g clip-path="url(#c{clip_idx})"><use href="#t{tex_idx}"/></g>"##
            );
        }
    }
    svg.push_str("</svg>");
    Some(svg)
}

fn render_particle_svg(
    archive: &mut ZipArchive<File>,
    tex_resloc: &str,
    tints: &[Option<Rgb>],
    ns: &str,
    path: &str,
) -> Option<String> {
    let mut defs = SvgDefs::new();
    let tex_idx = defs.ensure_texture(archive, tex_resloc)?;
    let filter_idx = resolve_tint(tints, 0, ns, path).and_then(|rgb| defs.ensure_filter(rgb));
    let clip_idx = defs.add_clip(0.0, 0.0, 16.0, 16.0);

    let mut svg = String::with_capacity(512);
    svg.push_str(
        r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="32" height="32" style="image-rendering:pixelated">"#,
    );
    defs.write_defs(&mut svg);
    if let Some(fidx) = filter_idx {
        let _ = write!(
            svg,
            r##"<g filter="url(#f{fidx})"><g clip-path="url(#c{clip_idx})"><use href="#t{tex_idx}"/></g></g>"##
        );
    } else {
        let _ = write!(
            svg,
            r##"<g clip-path="url(#c{clip_idx})"><use href="#t{tex_idx}"/></g>"##
        );
    }
    svg.push_str("</svg>");
    Some(svg)
}

fn try_render_model(
    archive: &mut ZipArchive<File>,
    model_ref: &str,
    tints: &[Option<Rgb>],
    ns: &str,
    path: &str,
    particle_fallbacks: &mut Vec<(String, Vec<Option<Rgb>>)>,
) -> Option<String> {
    let model = resolve_model_chain(archive, model_ref)?;

    if !model.elements.is_empty()
        && let Some(svg) = render_elements_svg(archive, &model, tints, ns, path)
    {
        return Some(svg);
    }

    if model.is_generated
        && let Some(svg) = render_generated_svg(archive, &model, tints, ns, path)
    {
        return Some(svg);
    }

    if let Some(raw_particle) = model.textures.get("particle")
        && let Some(resolved) = resolve_texture_ref(&model.textures, raw_particle)
    {
        particle_fallbacks.push((resolved.to_owned(), tints.to_vec()));
    }

    None
}

fn render_block_from_archive(
    archive: &mut ZipArchive<File>,
    ns: &str,
    path: &str,
) -> Option<String> {
    let mut particle_fallbacks: Vec<(String, Vec<Option<Rgb>>)> = Vec::new();

    // 1. 1.21.4+ client item definition: assets/<ns>/items/<id>.json
    if let Some(item_def) = resolve_item_def(archive, ns, path)
        && let Some(svg) = try_render_model(
            archive,
            &item_def.model,
            &item_def.tints,
            ns,
            path,
            &mut particle_fallbacks,
        )
    {
        return Some(svg);
    }

    // 2. Classic item model: assets/<ns>/models/item/<id>.json
    let item_model_ref = format!("{ns}:item/{path}");
    if let Some(svg) = try_render_model(
        archive,
        &item_model_ref,
        &[],
        ns,
        path,
        &mut particle_fallbacks,
    ) {
        return Some(svg);
    }

    // 3. Blockstate: assets/<ns>/blockstates/<id>.json
    if let Some(bs_model) = resolve_blockstate_model(archive, ns, path)
        && let Some(svg) = try_render_model(
            archive,
            &bs_model,
            &[],
            ns,
            path,
            &mut particle_fallbacks,
        )
    {
        return Some(svg);
    }

    // 4. Particle texture fallbacks in discovery order (chests, beds, signs, water, etc.)
    for (particle_tex, tints) in particle_fallbacks {
        if let Some(svg) = render_particle_svg(archive, &particle_tex, &tints, ns, path) {
            return Some(svg);
        }
    }

    None
}

// ---------------------------------------------------------------------------
// Unit tests (hermetic fake JARs in tempdir)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    /// Builds a minimal valid PNG header + IHDR chunk (enough for IHDR reading and embedding).
    fn fake_png(width: u32, height: u32) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        out.extend_from_slice(&13u32.to_be_bytes());
        out.extend_from_slice(b"IHDR");
        out.extend_from_slice(&width.to_be_bytes());
        out.extend_from_slice(&height.to_be_bytes());
        out.extend_from_slice(&[8, 6, 0, 0, 0]); // 8-bit RGBA
        out.extend_from_slice(&[0, 0, 0, 0]); // placeholder CRC
        out.extend_from_slice(&0u32.to_be_bytes());
        out.extend_from_slice(b"IEND");
        out.extend_from_slice(&[0xAE, 0x42, 0x60, 0x82]);
        out
    }

    fn build_fake_jar(dir: &Path, name: &str, entries: &[(&str, &[u8])]) -> PathBuf {
        let path = dir.join(name);
        let file = File::create(&path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = SimpleFileOptions::default();
        for (entry_name, bytes) in entries {
            zip.start_file(*entry_name, opts).unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap();
        path
    }

    const CUBE_MODEL: &str = r##"{
      "display": { "gui": { "rotation": [30, 225, 0] } },
      "elements": [{
        "from": [0, 0, 0],
        "to": [16, 16, 16],
        "faces": {
          "up":    { "texture": "#top",   "tintindex": 0 },
          "down":  { "texture": "#bottom" },
          "north": { "texture": "#side" },
          "south": { "texture": "#side" },
          "west":  { "texture": "#side" },
          "east":  { "texture": "#side" }
        }
      }]
    }"##;

    #[test]
    fn validate_block_id_strict() {
        assert_eq!(validate_block_id("minecraft:stone"), Ok(("minecraft", "stone")));
        assert_eq!(
            validate_block_id("mod_a-1.2:sub/block_01"),
            Ok(("mod_a-1.2", "sub/block_01"))
        );
        for bad in [
            "",
            "stone",
            ":stone",
            "minecraft:",
            "minecraft:../secret",
            "minecraft:a..b",
            "Minecraft:stone",
            "minecraft:stone brick",
            "minecraft:a:b",
            "minecraft:/stone",
            "minecraft:stone/",
            "minecraft:a//b",
            "minecraft:stone?x=1",
        ] {
            assert!(validate_block_id(bad).is_err(), "should reject {bad:?}");
        }
    }

    #[test]
    fn base64_encoder_matches_rfc4648() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn release_version_and_selection() {
        assert!(is_release_version("1.21"));
        assert!(is_release_version("1.21.4"));
        assert!(is_release_version("26.1.2"));
        assert!(!is_release_version("24w14a"));
        assert!(!is_release_version("1.21.4-rc1"));
        assert!(!is_release_version("1.21.1-fabric"));
        assert!(!is_release_version("1"));
        assert!(!is_release_version("1.2.3.4"));

        let jars = vec![
            DiscoveredJar { version: "1.20.1".into(), path: PathBuf::from("1.20.1.jar") },
            DiscoveredJar { version: "1.21.1".into(), path: PathBuf::from("1.21.1.jar") },
            DiscoveredJar { version: "1.21.4".into(), path: PathBuf::from("1.21.4.jar") },
            DiscoveredJar { version: "26.1.2".into(), path: PathBuf::from("26.1.2.jar") },
        ];
        // Exact
        assert_eq!(select_jar(&jars, Some("1.21.1")), Some(Path::new("1.21.1.jar")));
        // Closest newer
        assert_eq!(select_jar(&jars, Some("1.21")), Some(Path::new("1.21.1.jar")));
        assert_eq!(select_jar(&jars, Some("1.21.2")), Some(Path::new("1.21.4.jar")));
        assert_eq!(select_jar(&jars, Some("1.19.4")), Some(Path::new("1.20.1.jar")));
        // Newest older when nothing newer exists
        assert_eq!(select_jar(&jars, Some("26.2")), Some(Path::new("26.1.2.jar")));
        // No recording -> newest
        assert_eq!(select_jar(&jars, None), Some(Path::new("26.1.2.jar")));
    }

    #[test]
    fn discovers_jars_across_launcher_layouts() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let vanilla = dir.path().join("vanilla");

        // Nolauncher
        let nl = data.join("Nolauncher/instance/pack1");
        fs::create_dir_all(&nl).unwrap();
        fs::write(nl.join("1.21.4.jar"), b"").unwrap();
        fs::write(nl.join("1.21.4-rc1.jar"), b"").unwrap(); // ignored

        // PrismLauncher
        let prism = data.join("PrismLauncher/libraries/com/mojang/minecraft/1.20.1");
        fs::create_dir_all(&prism).unwrap();
        fs::write(prism.join("minecraft-1.20.1-client.jar"), b"").unwrap();

        // Vanilla
        let van = vanilla.join("versions/26.1.2");
        fs::create_dir_all(&van).unwrap();
        fs::write(van.join("26.1.2.jar"), b"").unwrap();

        let found = discover_jars_in(Some(&data), Some(&vanilla));
        let versions: Vec<&str> = found.iter().map(|j| j.version.as_str()).collect();
        assert_eq!(versions, vec!["1.20.1", "1.21.4", "26.1.2"]);
    }

    #[test]
    fn renders_cube_items_def_generated_particle_animated_and_tints() {
        let dir = tempfile::tempdir().unwrap();
        let png16 = fake_png(16, 16);
        let png_strip = fake_png(16, 64); // 4-frame animated strip

        let jar = build_fake_jar(
            dir.path(),
            "client.jar",
            &[
                ("assets/minecraft/models/block/cube_tinted.json", CUBE_MODEL.as_bytes()),
                // 1. Cube via blockstates (sprite object syntax + #ref)
                (
                    "assets/minecraft/blockstates/stone.json",
                    br#"{"variants":{"":{"model":"minecraft:block/stone"}}}"#,
                ),
                (
                    "assets/minecraft/models/block/stone.json",
                    br##"{
                        "parent": "minecraft:block/cube_tinted",
                        "textures": {
                            "all": { "sprite": "minecraft:block/stone" },
                            "top": "#all",
                            "bottom": "#all",
                            "side": "#all"
                        }
                    }"##,
                ),
                // 2. 1.21.4+ items/ path with select + constant tint (signed ARGB)
                (
                    "assets/minecraft/items/tinted_cube.json",
                    br#"{
                        "model": {
                            "type": "minecraft:select",
                            "cases": [{
                                "when": "a",
                                "model": {
                                    "type": "minecraft:model",
                                    "model": "minecraft:block/stone",
                                    "tints": [{ "type": "minecraft:constant", "value": -8536725 }]
                                }
                            }]
                        }
                    }"#,
                ),
                // 3. Generated flat item (layer0 + layer1)
                (
                    "assets/minecraft/models/item/torch.json",
                    br#"{
                        "parent": "minecraft:item/generated",
                        "textures": {
                            "layer0": "minecraft:block/torch"
                        }
                    }"#,
                ),
                // 4. Particle fallback + animated strip + id-based water tint
                (
                    "assets/minecraft/blockstates/water.json",
                    br#"{"variants":{"":{"model":"minecraft:block/water"}}}"#,
                ),
                (
                    "assets/minecraft/models/block/water.json",
                    br#"{"textures":{"particle":"minecraft:block/water_still"}}"#,
                ),
                (
                    "assets/minecraft/textures/block/water_still.png.mcmeta",
                    br#"{"animation":{}}"#,
                ),
                // 5. Special item falling back to particle (chest)
                (
                    "assets/minecraft/items/chest.json",
                    br#"{
                        "model": {
                            "type": "minecraft:special",
                            "base": "minecraft:item/chest",
                            "model": { "type": "minecraft:chest" }
                        }
                    }"#,
                ),
                (
                    "assets/minecraft/models/item/chest.json",
                    br#"{"textures":{"particle":"minecraft:block/missing_tex"}}"#,
                ),
                (
                    "assets/minecraft/blockstates/chest.json",
                    br#"{"variants":{"":{"model":"minecraft:block/chest"}}}"#,
                ),
                (
                    "assets/minecraft/models/block/chest.json",
                    br#"{"textures":{"particle":"minecraft:block/stone"}}"#,
                ),
                // 6. Redstone wire uses id-based #FF3200 tint
                (
                    "assets/minecraft/blockstates/redstone_wire.json",
                    br#"{"variants":{"":{"model":"minecraft:block/redstone_wire"}}}"#,
                ),
                (
                    "assets/minecraft/models/block/redstone_wire.json",
                    br##"{
                        "parent": "minecraft:block/cube_tinted",
                        "textures": {
                            "top": "minecraft:block/stone",
                            "bottom": "minecraft:block/stone",
                            "side": "minecraft:block/stone"
                        }
                    }"##,
                ),
                // Textures
                ("assets/minecraft/textures/block/stone.png", &png16),
                ("assets/minecraft/textures/block/torch.png", &png16),
                ("assets/minecraft/textures/block/water_still.png", &png_strip),
            ],
        );

        let cache = BlockIconCache::new(Some(jar));

        // Cube renders 3 visible faces (up, east, north) with shading filters (0.8 and 0.6)
        let stone = String::from_utf8(
            cache.render_svg("minecraft:stone", None).unwrap().as_ref().clone(),
        )
        .unwrap();
        assert!(stone.starts_with("<svg "));
        assert!(stone.contains("image-rendering:pixelated"));
        assert!(stone.contains("data:image/png;base64,"));
        assert_eq!(stone.matches("<g transform=\"matrix(").count(), 3);
        assert!(stone.contains("0.8000"));
        assert!(stone.contains("0.6000"));

        // 1.21.4+ items/ path with constant signed ARGB tint (-8536725 = 0xFF7DBD6B)
        let tinted = String::from_utf8(
            cache
                .render_svg("minecraft:tinted_cube", None)
                .unwrap()
                .as_ref()
                .clone(),
        )
        .unwrap();
        assert!(tinted.contains("feColorMatrix"));
        assert!(tinted.contains("0.4902")); // 0x7D / 255 = 125/255 = 0.4902

        // Generated flat item uses 16x16 viewBox, no 3D matrix
        let torch = String::from_utf8(
            cache.render_svg("minecraft:torch", None).unwrap().as_ref().clone(),
        )
        .unwrap();
        assert!(torch.contains(r#"viewBox="0 0 16 16""#));
        assert!(!torch.contains("transform=\"matrix("));

        // Animated water particle: height 64 / width 16 = 4 frames => height="64.0000" clipped to 16x16, tinted #3F76E4
        let water = String::from_utf8(
            cache.render_svg("minecraft:water", None).unwrap().as_ref().clone(),
        )
        .unwrap();
        assert!(water.contains(r#"height="64.0000""#));
        assert!(water.contains(r#"width="16.0000" height="16.0000""#));
        assert!(water.contains("feColorMatrix"));
        // #3F76E4 => 63/255 = 0.2471
        assert!(water.contains("0.2471"));

        // Special chest skips missing item particle texture and uses blockstate particle fallback
        let chest = String::from_utf8(
            cache.render_svg("minecraft:chest", None).unwrap().as_ref().clone(),
        )
        .unwrap();
        assert!(chest.contains(r#"viewBox="0 0 16 16""#));

        // Redstone wire gets #FF3200 id-based tint (1.0000, 0.1961, 0.0000)
        let redstone = String::from_utf8(
            cache
                .render_svg("minecraft:redstone_wire", None)
                .unwrap()
                .as_ref()
                .clone(),
        )
        .unwrap();
        assert!(redstone.contains("feColorMatrix"));
        assert!(redstone.contains("1.0000 0 0 0 0 0 0.1961 0 0 0 0 0 0.0000"));

        // Unknown block returns None (and caches the miss)
        assert!(cache.render_svg("minecraft:nonexistent_block", None).is_none());
        assert!(cache.render_svg("minecraft:nonexistent_block", None).is_none());
    }
}
