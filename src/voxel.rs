//! Block mesh of the replay world for the editor's 3D map (Solid shading).
//!
//! Every block face that borders open air is drawn, so overhangs, bridges, roofs and
//! tree canopies keep their real shape. To leave out sealed caves (which would multiply
//! the face count without being visible), air counts as open only if a simplified sky
//! light reaches it: full light above each column's top block, then one level less per
//! block into the space under overhangs, up to [`SKY_REACH`] blocks, much like
//! Minecraft's own sky light. Faces get that light level for shading.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::Arc;

use crate::terrain::{BlockPalette, SurfaceKind};
use crate::world::{BlockChunk, BlockWorld};

pub const FACE_DOWN: u8 = 0;
pub const FACE_UP: u8 = 1;
pub const FACE_NORTH: u8 = 2;
pub const FACE_SOUTH: u8 = 3;
pub const FACE_WEST: u8 = 4;
pub const FACE_EAST: u8 = 5;
const DIRECTIONS: [(i32, i32, i32); 6] = [(0, -1, 0), (0, 1, 0), (0, 0, -1), (0, 0, 1), (-1, 0, 0), (1, 0, 0)];

/// Light level directly under the sky.
const SKY: u8 = 15;
/// How far (in blocks) open air reaches under overhangs and into openings.
pub const SKY_REACH: i32 = 14;
/// Columns read around a chunk so light from neighbours is exact.
const MARGIN: i32 = SKY_REACH;
const WINDOW: i32 = 16 + 2 * MARGIN;
/// Near the edge of the loaded area, side faces this far below the top close the cut.
const EDGE_SKIRT: i32 = 6;
/// How far below a dimension roof the solid mass hanging from it is cut away.
pub const ROOF_CUT_DEPTH: i32 = 48;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Cell {
    /// Air, decorations (flowers, torches, rails): light passes, nothing is drawn.
    Open,
    /// Snow layers, carpets: light passes, drawn as a thin slab.
    Cover,
    /// Water and lava: drawn where they meet open air.
    Fluid,
    Solid,
    /// Inside a chunk that is not loaded.
    Missing,
}

fn classify(palette: Option<&BlockPalette>, state: u32) -> (Cell, [u8; 3]) {
    let Some(palette) = palette else {
        return if state == 0 { (Cell::Open, [0; 3]) } else { (Cell::Solid, [0x90, 0x90, 0x90]) };
    };
    let [r, g, b, kind] = palette.entry(state);
    let cell = match palette.kind(state) {
        SurfaceKind::Invisible | SurfaceKind::Decoration => Cell::Open,
        SurfaceKind::Cover => Cell::Cover,
        SurfaceKind::Water | SurfaceKind::Lava => Cell::Fluid,
        SurfaceKind::Solid => Cell::Solid,
    };
    let _ = kind;
    (cell, [r, g, b])
}

/// One visible block face.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Quad {
    /// Block position inside the chunk (0..16) and world Y.
    pub lx: u8,
    pub lz: u8,
    pub y: i16,
    /// `FACE_*`.
    pub face: u8,
    /// Thin slab (snow layer, carpet) or fluid surface; the viewer lowers its top.
    pub shape: Shape,
    pub rgb: [u8; 3],
    /// Light of the air in front of the face, 1..=15.
    pub light: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Shape {
    Full = 0,
    /// 2/16 high.
    Thin = 1,
    /// 14/16 high, like a still water surface.
    Fluid = 2,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChunkMesh {
    pub x: i32,
    pub z: i32,
    /// Hash of the faces: equal keys mean an identical mesh, so a block change that
    /// looks the same on the map (redstone power, crop age) is not sent again.
    pub key: u32,
    pub quads: Vec<Quad>,
}

fn fnv(hash: &mut u64, bytes: &[u8]) {
    for &byte in bytes {
        *hash = (*hash ^ byte as u64).wrapping_mul(0x0100_0000_01b3);
    }
}

/// When a mesh must be rebuilt: the revisions of the chunk and its neighbours
/// (missing ones count).
pub fn neighbourhood_key(world: &BlockWorld, cx: i32, cz: i32) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for dz in -1..=1 {
        for dx in -1..=1 {
            let revision = world.chunks.get(&(cx + dx, cz + dz)).map_or(0, |c| c.revision);
            fnv(&mut hash, &revision.to_le_bytes());
        }
    }
    hash
}

fn content_key(quads: &[Quad]) -> u32 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for q in quads {
        fnv(&mut hash, &[q.lx, q.lz, q.face, q.shape as u8, q.rgb[0], q.rgb[1], q.rgb[2], q.light]);
        fnv(&mut hash, &q.y.to_le_bytes());
    }
    (hash ^ (hash >> 32)) as u32
}

/// The 3x3 chunks around the one being meshed.
struct Neighbourhood<'a> {
    cx: i32,
    cz: i32,
    chunks: [Option<&'a BlockChunk>; 9],
}

impl<'a> Neighbourhood<'a> {
    fn new(world: &'a BlockWorld, cx: i32, cz: i32) -> Self {
        let mut chunks = [None; 9];
        for dz in 0..3 {
            for dx in 0..3 {
                chunks[(dz * 3 + dx) as usize] =
                    world.chunks.get(&(cx + dx - 1, cz + dz - 1)).map(|c| c.as_ref());
            }
        }
        Self { cx, cz, chunks }
    }

    fn chunk(&self, wx: i32, wz: i32) -> Option<&'a BlockChunk> {
        let dx = wx.div_euclid(16) - self.cx + 1;
        let dz = wz.div_euclid(16) - self.cz + 1;
        if !(0..3).contains(&dx) || !(0..3).contains(&dz) {
            return None;
        }
        self.chunks[(dz * 3 + dx) as usize]
    }
}

/// Highest Y in a column that is not open (cover counts), or `None` for an all-open column.
fn column_top(chunk: &BlockChunk, lx: u8, lz: u8, palette: Option<&BlockPalette>) -> Option<i32> {
    for section in (0..chunk.sections.len()).rev() {
        if let Some(state) = chunk.uniform_section(section)
            && classify(palette, state).0 == Cell::Open
        {
            continue;
        }
        let base = chunk.min_y + section as i32 * 16;
        for y in (base..base + 16).rev() {
            if let Some(state) = chunk.state_at(lx, y, lz)
                && classify(palette, state).0 != Cell::Open
            {
                return Some(y);
            }
        }
    }
    None
}

/// Builds the visible faces of chunk `(cx, cz)`; `None` if the chunk is not loaded.
///
/// `roof` is the top of a dimension ceiling (the Nether's bedrock at Y127). Like a map
/// mod's cave mode, the solid run hanging from it (at most [`ROOF_CUT_DEPTH`] blocks)
/// is left out, so the caverns below show and are lit as if open to the sky. Anything
/// built on top of the roof is kept.
pub fn mesh_chunk(
    world: &BlockWorld,
    cx: i32,
    cz: i32,
    palette: Option<&BlockPalette>,
    roof: Option<i32>,
) -> Option<ChunkMesh> {
    let center = world.chunks.get(&(cx, cz))?;
    let hood = Neighbourhood::new(world, cx, cz);
    let min_y = center.min_y;
    let max_y = center.min_y + center.sections.len() as i32 * 16; // exclusive
    let ox = cx * 16 - MARGIN;
    let oz = cz * 16 - MARGIN;
    let w = WINDOW as usize;

    // Column tops across the window. Missing columns are opaque and dark.
    const MISSING: i32 = i32::MAX;
    let mut tops = vec![MISSING; w * w];
    for iz in 0..WINDOW {
        for ix in 0..WINDOW {
            let (wx, wz) = (ox + ix, oz + iz);
            if let Some(chunk) = hood.chunk(wx, wz) {
                tops[iz as usize * w + ix as usize] =
                    column_top(chunk, wx.rem_euclid(16) as u8, wz.rem_euclid(16) as u8, palette)
                        .unwrap_or(min_y - 1);
            }
        }
    }
    // Per column: the roof cut `[low, high]` and the floor (highest block below the cut,
    // or the top when nothing is cut), which bounds lighting from below.
    let mut cuts: Vec<Option<(i32, i32)>> = vec![None; w * w];
    let mut floors = tops.clone();
    if let Some(roof) = roof {
        let open = |chunk: &BlockChunk, lx: u8, y: i32, lz: u8| {
            chunk.state_at(lx, y, lz).is_none_or(|state| classify(palette, state).0 == Cell::Open)
        };
        for iz in 0..WINDOW {
            for ix in 0..WINDOW {
                let top = tops[iz as usize * w + ix as usize];
                if top == MISSING || top < roof {
                    continue;
                }
                let (wx, wz) = (ox + ix, oz + iz);
                let chunk = hood.chunk(wx, wz).expect("loaded column");
                let (lx, lz) = (wx.rem_euclid(16) as u8, wz.rem_euclid(16) as u8);
                if open(chunk, lx, roof, lz) {
                    continue;
                }
                let mut low = roof;
                while low > roof - ROOF_CUT_DEPTH && low > min_y && !open(chunk, lx, low - 1, lz) {
                    low -= 1;
                }
                let mut floor = low - 1;
                while floor >= min_y && open(chunk, lx, floor, lz) {
                    floor -= 1;
                }
                cuts[iz as usize * w + ix as usize] = Some((low, roof));
                floors[iz as usize * w + ix as usize] = if floor >= min_y { floor } else { min_y - 1 };
            }
        }
    }
    let y_top = tops.iter().copied().filter(|&t| t != MISSING).max().unwrap_or(min_y - 1);
    let y0 = (floors.iter().copied().filter(|&t| t != MISSING).min().unwrap_or(min_y) - SKY_REACH).max(min_y);
    if y_top < y0 {
        return Some(ChunkMesh { x: cx, z: cz, key: content_key(&[]), quads: Vec::new() });
    }
    let h = (y_top - y0 + 1) as usize;
    let index = |ix: i32, iz: i32, y: i32| ((y - y0) as usize * w + iz as usize) * w + ix as usize;

    // Cells from y0 up to each column's top; everything above a top is open sky.
    let mut cells = vec![(Cell::Missing, [0u8; 3]); w * w * h];
    for iz in 0..WINDOW {
        for ix in 0..WINDOW {
            let top = tops[iz as usize * w + ix as usize];
            if top == MISSING {
                continue;
            }
            let (wx, wz) = (ox + ix, oz + iz);
            let chunk = hood.chunk(wx, wz).expect("loaded column");
            let (lx, lz) = (wx.rem_euclid(16) as u8, wz.rem_euclid(16) as u8);
            for y in y0..=top.min(y_top) {
                let state = chunk.state_at(lx, y, lz).unwrap_or(0);
                cells[index(ix, iz, y)] = classify(palette, state);
            }
            for y in (top + 1).max(y0)..=y_top {
                cells[index(ix, iz, y)] = (Cell::Open, [0; 3]);
            }
            if let Some((low, high)) = cuts[iz as usize * w + ix as usize] {
                for y in low.max(y0)..=high.min(y_top) {
                    cells[index(ix, iz, y)] = (Cell::Open, [0; 3]);
                }
            }
        }
    }

    // Sky light: full above tops and straight down through open cells, then spreading.
    let mut light = vec![0u8; w * w * h];
    let mut queue = VecDeque::new();
    let passes = |cell: Cell| matches!(cell, Cell::Open | Cell::Cover);
    for iz in 0..WINDOW {
        for ix in 0..WINDOW {
            let top = tops[iz as usize * w + ix as usize];
            if top == MISSING {
                continue;
            }
            for y in (y0..=y_top).rev() {
                let i = index(ix, iz, y);
                if !passes(cells[i].0) {
                    break;
                }
                light[i] = SKY;
                if y <= top {
                    queue.push_back((ix, iz, y));
                }
            }
        }
    }
    // Sky-lit cells above a floor shine sideways into the space under neighbouring overhangs.
    for iz in 0..WINDOW {
        for ix in 0..WINDOW {
            let floor = floors[iz as usize * w + ix as usize];
            if floor == MISSING {
                continue;
            }
            for &(dx, _, dz) in &DIRECTIONS[2..] {
                let (nx, nz) = (ix + dx, iz + dz);
                if !(0..WINDOW).contains(&nx) || !(0..WINDOW).contains(&nz) {
                    continue;
                }
                let ntop = tops[nz as usize * w + nx as usize];
                if ntop == MISSING {
                    continue;
                }
                for y in (floor + 1).max(y0)..=ntop.min(y_top) {
                    if light[index(ix, iz, y)] < SKY {
                        continue;
                    }
                    let i = index(nx, nz, y);
                    if passes(cells[i].0) && light[i] < SKY - 1 {
                        light[i] = SKY - 1;
                        queue.push_back((nx, nz, y));
                    }
                }
            }
        }
    }
    while let Some((ix, iz, y)) = queue.pop_front() {
        let level = light[index(ix, iz, y)];
        if level <= 1 {
            continue;
        }
        for &(dx, dy, dz) in &DIRECTIONS {
            let (nx, ny, nz) = (ix + dx, y + dy, iz + dz);
            if !(0..WINDOW).contains(&nx) || !(0..WINDOW).contains(&nz) || ny < y0 || ny > y_top {
                continue;
            }
            let i = index(nx, nz, ny);
            if passes(cells[i].0) && light[i] < level - 1 {
                light[i] = level - 1;
                queue.push_back((nx, nz, ny));
            }
        }
    }

    // Faces of the centre chunk.
    let mut quads = Vec::new();
    for iz in MARGIN..MARGIN + 16 {
        for ix in MARGIN..MARGIN + 16 {
            let top = tops[iz as usize * w + ix as usize];
            let floor = floors[iz as usize * w + ix as usize];
            for y in y0..=top.min(y_top) {
                let (cell, rgb) = cells[index(ix, iz, y)];
                if matches!(cell, Cell::Open | Cell::Missing) {
                    continue;
                }
                for (face, &(dx, dy, dz)) in DIRECTIONS.iter().enumerate() {
                    let face = face as u8;
                    let (nx, ny, nz) = (ix + dx, y + dy, iz + dz);
                    if ny < min_y {
                        continue;
                    }
                    let (ncell, nlight) = if ny >= max_y || ny > y_top {
                        (Cell::Open, SKY)
                    } else if ny < y0 {
                        (Cell::Solid, 0)
                    } else {
                        let i = index(nx, nz, ny);
                        (cells[i].0, light[i])
                    };
                    let (show, light_level) = match (cell, ncell) {
                        // The loaded area ends here: close the cut near the surface.
                        (_, Cell::Missing) => {
                            let near_surface = y >= top - EDGE_SKIRT || (y <= floor && y >= floor - EDGE_SKIRT);
                            (face >= FACE_NORTH && near_surface, SKY)
                        }
                        (Cell::Cover, Cell::Open) => (face != FACE_DOWN && nlight > 0, nlight),
                        (Cell::Cover, _) => (false, 0),
                        // A snow layer or carpet hides the top of the block it lies on.
                        (_, Cell::Cover) => (face != FACE_UP && nlight > 0, nlight),
                        (_, Cell::Open) => (nlight > 0, nlight),
                        _ => (false, 0),
                    };
                    if !show {
                        continue;
                    }
                    let mut rgb = rgb;
                    let shape = match cell {
                        Cell::Cover => Shape::Thin,
                        Cell::Fluid => Shape::Fluid,
                        _ => Shape::Full,
                    };
                    if cell == Cell::Fluid && face == FACE_UP {
                        // Deeper water looks darker, as on vanilla maps.
                        let mut depth = 1;
                        while y - depth >= y0 && depth < 24 && cells[index(ix, iz, y - depth)].0 == Cell::Fluid {
                            depth += 1;
                        }
                        let shade = (1.0 - depth as f32 * 0.04).clamp(0.55, 1.0);
                        rgb = rgb.map(|c| (c as f32 * shade) as u8);
                    }
                    quads.push(Quad {
                        lx: (ix - MARGIN) as u8,
                        lz: (iz - MARGIN) as u8,
                        y: y as i16,
                        face,
                        shape,
                        rgb,
                        light: light_level.max(1),
                    });
                }
            }
        }
    }
    Some(ChunkMesh { x: cx, z: cz, key: content_key(&quads), quads })
}

/// Meshes by chunk, rebuilt only when the chunk or a neighbour changed.
#[derive(Debug, Default)]
pub struct MeshCache {
    /// Per chunk: the neighbourhood key it was built for, and the mesh.
    meshes: BTreeMap<(i32, i32), (u64, Arc<ChunkMesh>)>,
}

impl MeshCache {
    /// Meshes for the loaded chunks within `radius` chunks (square) of `center`, or all
    /// loaded chunks when `center` is `None`.
    pub fn meshes(
        &mut self,
        world: &BlockWorld,
        palette: Option<&BlockPalette>,
        center: Option<(i32, i32)>,
        radius: i32,
        roof: Option<i32>,
    ) -> Vec<Arc<ChunkMesh>> {
        let roof_key = roof.map_or(0, |r| (r as i64 as u64 + 1).wrapping_mul(0x9e37_79b9_7f4a_7c15));
        let mut out = Vec::new();
        for &(cx, cz) in world.chunks.keys() {
            if let Some((ox, oz)) = center
                && ((cx as i64 - ox as i64).abs() > radius as i64 || (cz as i64 - oz as i64).abs() > radius as i64)
            {
                continue;
            }
            let key = neighbourhood_key(world, cx, cz) ^ roof_key;
            let mesh = match self.meshes.get(&(cx, cz)) {
                Some((built_for, mesh)) if *built_for == key => mesh.clone(),
                _ => {
                    let Some(mesh) = mesh_chunk(world, cx, cz, palette, roof) else { continue };
                    let mesh = Arc::new(mesh);
                    self.meshes.insert((cx, cz), (key, mesh.clone()));
                    mesh
                }
            };
            out.push(mesh);
        }
        if self.meshes.len() > 4 * world.chunks.len().max(1024) {
            self.meshes.retain(|key, _| world.chunks.contains_key(key));
        }
        out
    }
}

/// Binary format of `POST /api/replay/terrain.mesh` (little endian):
///
/// ```text
/// "MCRM" u16 version=1, u16 flags (bit 0: colours known), u32 chunk count
/// per chunk: i32 x, i32 z, u32 key, u32 quad count (0xFFFFFFFF: unchanged, the
///            client keeps the mesh it has for this key), then per quad 8 bytes:
///            u8 (lx << 4 | lz), i16 y, u8 (face | shape << 3), u8 r, g, b, u8 light
/// ```
///
/// Chunks not listed are out of range or unloaded.
pub fn encode_meshes(meshes: &[Arc<ChunkMesh>], known: &HashMap<(i32, i32), u32>, colours_known: bool) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(b"MCRM");
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&(colours_known as u16).to_le_bytes());
    out.extend_from_slice(&(meshes.len() as u32).to_le_bytes());
    for mesh in meshes {
        out.extend_from_slice(&mesh.x.to_le_bytes());
        out.extend_from_slice(&mesh.z.to_le_bytes());
        out.extend_from_slice(&mesh.key.to_le_bytes());
        if known.get(&(mesh.x, mesh.z)) == Some(&mesh.key) {
            out.extend_from_slice(&u32::MAX.to_le_bytes());
            continue;
        }
        out.extend_from_slice(&(mesh.quads.len() as u32).to_le_bytes());
        for q in &mesh.quads {
            out.push(q.lx << 4 | q.lz);
            out.extend_from_slice(&q.y.to_le_bytes());
            out.push(q.face | (q.shape as u8) << 3);
            out.extend_from_slice(&q.rgb);
            out.push(q.light);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::world::SECTION_SIZE;

    /// 0 air, 1 stone, 2 water, 3 flower, 4 snow layer.
    fn palette() -> BlockPalette {
        let mut bytes = b"MCBP".to_vec();
        bytes.extend(1u32.to_le_bytes());
        bytes.extend(5u32.to_le_bytes());
        for entry in [[0, 0, 0, 0], [112, 112, 112, 1], [63, 118, 228, 0x12], [0, 124, 0, 4], [255, 255, 255, 5]] {
            bytes.extend(entry);
        }
        bytes.extend(0u32.to_le_bytes());
        BlockPalette::parse(&bytes).unwrap()
    }

    fn world_with(blocks: &[(i32, i32, i32, u32)]) -> BlockWorld {
        let mut sections = vec![vec![0u32; SECTION_SIZE]; 5];
        for &(x, y, z, state) in blocks {
            sections[(y / 16) as usize][((y % 16) * 256 + z * 16 + x) as usize] = state;
        }
        let mut world = BlockWorld::default();
        world.chunks.insert((0, 0), Arc::new(BlockChunk::new(0, 0, 0, sections)));
        world
    }

    fn faces_at(mesh: &ChunkMesh, x: u8, y: i16, z: u8) -> Vec<u8> {
        let mut faces: Vec<u8> =
            mesh.quads.iter().filter(|q| (q.lx, q.y, q.lz) == (x, y, z)).map(|q| q.face).collect();
        faces.sort();
        faces
    }

    #[test]
    fn a_dimension_roof_is_cut_away_to_show_the_caverns_below() {
        let p = palette();
        let mut blocks = Vec::new();
        // Ground up to y=10, a cavern, a solid roof from y=56 to 63, a pillar joining
        // ground and roof at x=z=12, and a block built on the roof.
        for x in 0..16 {
            for z in 0..16 {
                for y in (0..=10).chain(56..=63) {
                    blocks.push((x, y, z, 1));
                }
                if (x, z) == (12, 12) {
                    for y in 11..56 {
                        blocks.push((x, y, z, 1));
                    }
                }
            }
        }
        blocks.push((3, 66, 3, 1));
        let world = world_with(&blocks);

        let sealed = mesh_chunk(&world, 0, 0, Some(&p), None).unwrap();
        assert!(faces_at(&sealed, 5, 10, 5).is_empty(), "without a roof cut the cavern is sealed");
        assert!(faces_at(&sealed, 5, 63, 5).contains(&FACE_UP));

        let cut = mesh_chunk(&world, 0, 0, Some(&p), Some(63)).unwrap();
        let floor = cut.quads.iter().find(|q| (q.lx, q.y, q.lz, q.face) == (5, 10, 5, FACE_UP)).unwrap();
        assert_eq!(floor.light, SKY, "the cavern floor is lit as if open");
        // Nothing is left of the roof; the pillar is cut ROOF_CUT_DEPTH below it.
        let cut_bottom = 63 - ROOF_CUT_DEPTH;
        assert!(cut.quads.iter().all(|q| !(cut_bottom as i16..=63).contains(&q.y)));
        assert!(faces_at(&cut, 12, cut_bottom as i16 - 1, 12).contains(&FACE_UP));
        assert!(faces_at(&cut, 12, 12, 12).contains(&FACE_NORTH));
        // The build on the roof stays, with its underside now in the open.
        assert_eq!(faces_at(&cut, 3, 66, 3), vec![FACE_DOWN, FACE_UP, FACE_NORTH, FACE_SOUTH, FACE_WEST, FACE_EAST]);
    }

    #[test]
    fn overhangs_keep_their_underside_and_sealed_caves_are_skipped() {
        let p = palette();
        let mut blocks = Vec::new();
        // Stone ground at y=10 over the whole chunk, a slab of stone floating at y=14
        // over x=4..8, and a sealed one-block cave at y=5.
        for x in 0..16 {
            for z in 0..16 {
                for y in 0..=10 {
                    if (x, y, z) != (8, 5, 8) {
                        blocks.push((x, y, z, 1));
                    }
                }
            }
        }
        for x in 4..8 {
            for z in 4..8 {
                blocks.push((x, 14, z, 1));
            }
        }
        blocks.push((12, 11, 12, 3)); // a flower: looked through
        blocks.push((2, 11, 2, 4)); // a snow layer
        let world = world_with(&blocks);
        let mesh = mesh_chunk(&world, 0, 0, Some(&p), None).unwrap();

        // Floating slab: top and underside both drawn.
        assert!(faces_at(&mesh, 5, 14, 5).contains(&FACE_UP));
        assert!(faces_at(&mesh, 5, 14, 5).contains(&FACE_DOWN));
        // The ground under the slab is lit from the sides, darker than open ground.
        let under = mesh.quads.iter().find(|q| (q.lx, q.y, q.lz, q.face) == (5, 10, 5, FACE_UP)).unwrap();
        let open = mesh.quads.iter().find(|q| (q.lx, q.y, q.lz, q.face) == (12, 10, 1, FACE_UP)).unwrap();
        assert!(under.light < open.light, "{} vs {}", under.light, open.light);
        // Nothing around the sealed cave.
        assert!(faces_at(&mesh, 8, 4, 8).is_empty());
        assert!(faces_at(&mesh, 8, 6, 8).is_empty());
        // The flower is not drawn but the ground under it is.
        assert!(faces_at(&mesh, 12, 11, 12).is_empty());
        assert_eq!(faces_at(&mesh, 12, 10, 12), vec![FACE_UP]);
        // The snow layer hides the top of the stone below it.
        assert!(faces_at(&mesh, 2, 10, 2).is_empty());
        let snow = mesh.quads.iter().find(|q| (q.lx, q.y, q.lz, q.face) == (2, 11, 2, FACE_UP)).unwrap();
        assert_eq!(snow.shape, Shape::Thin);
        // Chunk edges next to unloaded chunks get closing walls near the top only.
        assert!(faces_at(&mesh, 0, 10, 7).contains(&FACE_WEST));
        assert!(!faces_at(&mesh, 0, 2, 7).contains(&FACE_WEST));
    }

    #[test]
    fn water_draws_its_surface_only_and_caches_by_neighbourhood() {
        let p = palette();
        let mut blocks = Vec::new();
        for x in 0..16 {
            for z in 0..16 {
                blocks.push((x, 0, z, 1));
                for y in 1..=3 {
                    blocks.push((x, y, z, 2));
                }
            }
        }
        let mut world = world_with(&blocks);
        let mesh = mesh_chunk(&world, 0, 0, Some(&p), None).unwrap();
        let top = mesh.quads.iter().find(|q| (q.lx, q.y, q.lz, q.face) == (5, 3, 5, FACE_UP)).unwrap();
        assert_eq!(top.shape, Shape::Fluid);
        assert!(top.rgb[2] < 228);
        assert!(faces_at(&mesh, 5, 0, 5).is_empty(), "the floor under water is hidden");

        let mut cache = MeshCache::default();
        let first = cache.meshes(&world, Some(&p), None, 8, None);
        let again = cache.meshes(&world, Some(&p), None, 8, None);
        assert!(Arc::ptr_eq(&first[0], &again[0]));
        world.chunks.insert((1, 0), Arc::new(BlockChunk::new(1, 0, 0, vec![vec![1]; 4]))); // all stone
        let after = cache.meshes(&world, Some(&p), Some((0, 0)), 0, None);
        assert_eq!(after.len(), 1);
        assert_ne!(after[0].key, first[0].key, "a neighbour loading changes the mesh");
        // A change that leaves the faces as they were keeps the client's key.
        let mut changed = (*world.chunks[&(0, 0)]).clone();
        changed.revision += 1_000_000;
        world.chunks.insert((0, 0), Arc::new(changed));
        let same = cache.meshes(&world, Some(&p), Some((0, 0)), 0, None);
        assert!(!Arc::ptr_eq(&same[0], &after[0]), "rebuilt");
        assert_eq!(same[0].key, after[0].key);

        let known = HashMap::from([((0, 0), after[0].key)]);
        let bytes = encode_meshes(&after, &known, true);
        assert_eq!(bytes.len(), 12 + 16);
        let fresh = encode_meshes(&after, &HashMap::new(), true);
        assert_eq!(fresh.len(), 12 + 16 + after[0].quads.len() * 8);
    }
}
