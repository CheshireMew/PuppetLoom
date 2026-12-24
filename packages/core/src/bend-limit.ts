import type { Point } from "./types.js";

/** First unsafe scale of a linearly blended displacement, including interior area minima. */
export function safeBendScale(from: Point[], to: Point[], triangles: number[], floor = 0.1, rest?: Point[]) {
  let scale = 1, triangle = -1;
  for (let i = 0; i < triangles.length; i += 3) {
    const a = triangles[i]!, b = triangles[i+1]!, c = triangles[i+2]!;
    const u = from[b]!.x - from[a]!.x, v = from[b]!.y - from[a]!.y;
    const x = from[c]!.x - from[a]!.x, y = from[c]!.y - from[a]!.y;
    const du = to[b]!.x - to[a]!.x - u, dv = to[b]!.y - to[a]!.y - v;
    const dx = to[c]!.x - to[a]!.x - x, dy = to[c]!.y - to[a]!.y - y;
    const area = u*y - v*x;
    if (Math.abs(area) < 1e-16) continue;
    let minimum = floor;
    if (rest) {
      const original = (rest[b]!.x-rest[a]!.x)*(rest[c]!.y-rest[a]!.y) - (rest[b]!.y-rest[a]!.y)*(rest[c]!.x-rest[a]!.x);
      minimum = Math.max(floor, Math.min(1-1e-8, 0.081*Math.abs(original/area)));
    }
    const A = (du*dy - dv*dx) / area, B = (du*y + u*dy - dv*x - v*dx) / area;
    const ratio = (t: number) => (A*t + B)*t + 1;
    let hi = A > 0 && B < 0 ? Math.min(-B / (2*A), scale) : scale;
    if (ratio(hi) > minimum) continue;
    // On [0, hi] the first crossing is unique, even when both endpoints at 0 and 1 are safe.
    let lo = 0;
    for (let j = 0; j < 32; j++) {
      const mid = (lo + hi) / 2;
      if (ratio(mid) > minimum) lo = mid;
      else hi = mid;
    }
    scale = lo;
    triangle = i / 3;
  }
  return { scale, triangle };
}
