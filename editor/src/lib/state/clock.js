/** @param {number} ms */
export function clock(ms) {
  const total = Math.max(0, Math.round(ms));
  return `${String(Math.floor(total / 60000)).padStart(2, '0')}:${String(Math.floor(total / 1000) % 60).padStart(2, '0')}.${String(total % 1000).padStart(3, '0')}`;
}
