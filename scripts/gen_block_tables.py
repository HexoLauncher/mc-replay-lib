"""Writes assets/block_states/<protocol>.txt from PrismarineJS minecraft-data
or from Mojang's official data generator (`server.jar --reports` -> `reports/blocks.json`).

Each line is `name state_count has_collision`, in block-state ID order, so the
editor can map a recording's numeric state IDs to block names and reuse the
colours exported from the 1.20.1 preview client (assets/block_palette_1_20_1.bin).

    python scripts/gen_block_tables.py
    python scripts/gen_block_tables.py --from-report 776 path/to/reports/blocks.json
"""
import argparse
import json
import pathlib
import urllib.request

BASE = "https://raw.githubusercontent.com/PrismarineJS/minecraft-data/master/data/"
# protocol -> minecraft-data folder holding blocks.json
VERSIONS = {
    751: "pc/1.16.2",
    753: "pc/1.16.2",
    754: "pc/1.16.2",
    755: "pc/1.17",
    756: "pc/1.17",
    757: "pc/1.18",
    758: "pc/1.18",
    759: "pc/1.19",
    760: "pc/1.19.2",
    761: "pc/1.19.3",
    762: "pc/1.19.4",
    763: "pc/1.20",
    764: "pc/1.20.2",
    765: "pc/1.20.4",
    766: "pc/1.20.5",
    767: "pc/1.21.1",
    768: "pc/1.21.3",
    769: "pc/1.21.4",
    770: "pc/1.21.5",
    771: "pc/1.21.6",
    772: "pc/1.21.8",
    773: "pc/1.21.9",
    774: "pc/1.21.11",
    775: "pc/26.1",
}

# Suffix/token heuristics for brand-new blocks not yet present in an older table when
# converting Mojang's `reports/blocks.json` (which omits bounding-box metadata).
NON_COLLIDING_SUFFIXES = (
    "_air", "_sapling", "_shrub", "_bush", "_grass", "_fern", "_flower", "_tulip",
    "_orchid", "_daisy", "_bluet", "_allium", "_poppy", "_dandelion", "_torch",
    "_sign", "_banner", "_button", "_pressure_plate", "_rail", "_vine", "_vines",
    "_roots", "_sprouts", "_fungus", "_mushroom", "_coral", "_coral_fan", "_kelp",
    "_seagrass", "_petals", "_litter", "_blossom", "_carpet", "_fire", "_crop",
    "_crops", "_stem", "_wire", "_lever", "_tripwire", "_string", "_cobweb",
    "_hanging_moss", "_eyeblossom", "_wildflowers", "_leaf_litter",
)
NON_COLLIDING_EXACT = {
    "air", "cave_air", "void_air", "water", "lava", "fire", "soul_fire",
    "torch", "redstone_wire", "lever", "tripwire", "cobweb", "short_grass",
    "tall_grass", "fern", "large_fern", "dead_bush", "seagrass", "tall_seagrass",
    "kelp", "kelp_plant", "vine", "sugar_cane", "nether_portal", "end_portal",
    "bubble_column", "light", "structure_void",
}


def load_known_collisions(out_dir: pathlib.Path, protocol: int) -> dict[str, int]:
    """Inherits `has_collision` for known block names from earlier generated tables."""
    known: dict[str, int] = {}
    for path in sorted(out_dir.glob("*.txt")):
        try:
            p = int(path.stem)
        except ValueError:
            continue
        if p >= protocol:
            continue
        for line in path.read_text(encoding="utf-8").splitlines():
            parts = line.split()
            if len(parts) >= 3:
                known[parts[0]] = int(parts[2])
    return known


def infer_collision(name: str, known: dict[str, int]) -> int:
    if name in known:
        return known[name]
    if name in NON_COLLIDING_EXACT or name.endswith(NON_COLLIDING_SUFFIXES):
        return 0
    return 1


def write_from_mojang_report(out_dir: pathlib.Path, protocol: int, report_path: pathlib.Path) -> None:
    report = json.loads(report_path.read_text(encoding="utf-8"))
    known = load_known_collisions(out_dir, protocol)
    entries = []
    for key, info in report.items():
        name = key.removeprefix("minecraft:")
        ids = [state["id"] for state in info["states"]]
        lo, hi = min(ids), max(ids)
        if hi - lo + 1 != len(ids):
            raise SystemExit(f"{report_path}: non-contiguous state IDs for {name}")
        entries.append((lo, name, len(ids)))
    entries.sort()

    lines = []
    expected = 0
    for lo, name, count in entries:
        if lo != expected:
            raise SystemExit(f"{report_path}: gap before {name} (expected {expected}, got {lo})")
        expected += count
        lines.append(f"{name} {count} {infer_collision(name, known)}")
    (out_dir / f"{protocol}.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(protocol, report_path, len(lines), "blocks", expected, "states")


def write_from_minecraft_data(out_dir: pathlib.Path, only: set[int] | None = None) -> None:
    cache: dict[str, list[dict]] = {}
    for protocol, folder in VERSIONS.items():
        if only is not None and protocol not in only:
            continue
        if folder not in cache:
            with urllib.request.urlopen(BASE + folder + "/blocks.json", timeout=60) as response:
                cache[folder] = json.load(response)
        blocks = sorted(cache[folder], key=lambda b: b["minStateId"])
        lines = []
        expected = 0
        for block in blocks:
            if block["minStateId"] != expected:
                raise SystemExit(f"{folder}: gap before {block['name']}")
            count = block["maxStateId"] - block["minStateId"] + 1
            expected += count
            lines.append(f"{block['name']} {count} {0 if block.get('boundingBox') == 'empty' else 1}")
        (out_dir / f"{protocol}.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
        print(protocol, folder, len(lines), "blocks", expected, "states")


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate assets/block_states/<protocol>.txt")
    parser.add_argument(
        "--from-report",
        nargs=2,
        action="append",
        metavar=("PROTOCOL", "BLOCKS_JSON"),
        help="Generate a table from Mojang's official data generator reports/blocks.json",
    )
    parser.add_argument(
        "--only",
        nargs="+",
        type=int,
        help="Only regenerate the specified protocol numbers from minecraft-data",
    )
    args = parser.parse_args()
    out_dir = pathlib.Path(__file__).resolve().parent.parent / "assets" / "block_states"
    out_dir.mkdir(parents=True, exist_ok=True)
    if args.from_report:
        for proto_str, report_file in args.from_report:
            write_from_mojang_report(out_dir, int(proto_str), pathlib.Path(report_file))
    else:
        write_from_minecraft_data(out_dir, set(args.only) if args.only else None)


if __name__ == "__main__":
    main()
