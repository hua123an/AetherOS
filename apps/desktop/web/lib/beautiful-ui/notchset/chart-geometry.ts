export type Pt = readonly [number, number];

/** A smooth path through the points (Catmull-Rom as cubic Béziers). */
export function smoothPath(pts: readonly Pt[]) {
  if (!pts.length) return "";
  const f = (n: number) => n.toFixed(1);
  let d = `M ${f(pts[0]![0])} ${f(pts[0]![1])}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[i + 2] ?? p2;
    d += ` C ${f(p1[0] + (p2[0] - p0[0]) / 6)} ${f(p1[1] + (p2[1] - p0[1]) / 6)} ${f(p2[0] - (p3[0] - p1[0]) / 6)} ${f(p2[1] - (p3[1] - p1[1]) / 6)} ${f(p2[0])} ${f(p2[1])}`;
  }
  return d;
}

/** `n` points linearly interpolated across the values (never bin-averaged, so short ranges stay smooth). */
export function resample(values: readonly number[], n: number) {
  if (values.length < 2) return Array.from({ length: n }, () => values[0] ?? 0);
  return Array.from({ length: n }, (_, b) => {
    const p = (b / (n - 1)) * (values.length - 1);
    const i = Math.floor(p);
    const fr = p - i;
    const a = values[i]!;
    const z = values[Math.min(values.length - 1, i + 1)]!;
    return a + (z - a) * fr;
  });
}

/** A percentage string, for HTML labels laid over an SVG. */
export const pct = (v: number, of: number) => `${((v / of) * 100).toFixed(3)}%`;
