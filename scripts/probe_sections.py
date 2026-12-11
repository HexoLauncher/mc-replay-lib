"""Inspect paletted chunk-section framing in a Flashback cache packet."""
import struct
import sys
import zipfile


def vi(data, at):
    value = 0
    for shift in range(0, 35, 7):
        b = data[at]
        at += 1
        value |= (b & 127) << shift
        if b < 128:
            return value, at
    raise ValueError("long varint")


with zipfile.ZipFile(sys.argv[1]) as archive:
    cache = archive.read("level_chunk_caches/0")
size = struct.unpack_from(">i", cache)[0]
packet = cache[4:4 + size]
packet_id, at = vi(packet, 0)
x, z = struct.unpack_from(">ii", packet, at)
at += 8
assert packet[at] == 10
at += 1
while packet[at] != 0:
    kind = packet[at]
    at += 1
    length = struct.unpack_from(">H", packet, at)[0]
    at += 2
    name = packet[at:at + length].decode()
    at += length
    assert kind == 12
    count = struct.unpack_from(">i", packet, at)[0]
    at += 4 + count * 8
    print("heightmap", name, count)
at += 1
section_len, at = vi(packet, at)
section = packet[at:at + section_len]
print("packet", hex(packet_id), x, z, "sections", section_len)

pos = 0
while pos < len(section):
    section_start = pos
    non_air = struct.unpack_from(">h", section, pos)[0]
    pos += 2
    output = []
    for entries in (4096, 64):
        bits = section[pos]
        pos += 1
        palette = []
        if bits == 0:
            single, pos = vi(section, pos)
            palette.append(single)
        elif bits <= (8 if entries == 4096 else 3):
            count, pos = vi(section, pos)
            for _ in range(count):
                item, pos = vi(section, pos)
                palette.append(item)
        long_count, pos = vi(section, pos)
        pos += long_count * 8
        output.append((bits, palette[:8], long_count))
    print("section", section_start, "nonair", non_air, "block", output[0], "biome", output[1])
