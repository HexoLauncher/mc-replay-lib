/**
 * Decode the little-endian MCRF envelope, including unaligned float payloads.
 * @param {ArrayBuffer} arrayBuffer
 */
export function parseFrameContainer(arrayBuffer) {
  const v = new DataView(arrayBuffer);
  const fail = () => { throw new Error('Malformed MCRF frame'); };
  if (v.byteLength < 20 || v.getUint32(0, false) !== 0x4d435246 || v.getUint32(4, true) !== 1) fail();
  const length = v.getUint32(8, true), offset = 12 + length;
  if (!length || offset + 8 > v.byteLength) fail();
  const width = v.getUint32(offset, true), height = v.getUint32(offset + 4, true);
  const count = width * height;
  if (!width || !height || !Number.isSafeInteger(count) || offset + 8 + count * 4 !== v.byteLength) fail();
  const data = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    data[i] = v.getFloat32(offset + 8 + i * 4, true);
    if (!Number.isFinite(data[i]) || data[i] < 0) fail();
  }
  return { bmp: new Uint8Array(arrayBuffer, 12, length), depth: { width, height, data } };
}

