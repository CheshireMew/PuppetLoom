// Public motion and UV diagnostics. All inputs are immutable project snapshots.
export const fps = 60;
export const warmup = 60;
export const clips = { blink: 2, turn: 4, tilt: 5, stop: 4, speech: 3, full: 28 };

function ramp(t, start, end) {
  const p = Math.min(1, Math.max(0, (t - start) / (end - start)));
  return p * p * (3 - 2 * p);
}

// Supply only external controls. The real controller generates the secondary motion.
export function commandAt(clip, frame) {
  if (clip === "full") {
    const sections = [[0,"blink"],[3,"turn"],[7,"tilt"],[12,"stop"],[16,"stop"],[20,"speech"],[23,"speech"],[26,"blink"]];
    const [start, key] = sections.findLast(([s]) => s*fps <= Math.max(0,frame));
    return commandAt(key, Math.min((clips[key]*fps), frame - start*fps));
  }
  const t = Math.max(0, frame / fps);
  const wave = Math.sin(Math.PI * 2 * t / clips[clip]);
  const pulse = center => ramp(t, center - 0.12, center) - ramp(t, center + 0.04, center + 0.19);
  const motion = { headYaw: 0, headPitch: 0, headRoll: 0, gazeX: 0, gazeY: 0,
    blink: 0, blinkLeft: 0, blinkRight: 0, mouthOpen: 0, breath: 0 };
  switch (clip) {
    case "blink":
      motion.gazeX = 0.55 * wave;
      motion.blink = pulse(0.4);
      motion.blinkLeft = motion.blink + pulse(1);
      motion.blinkRight = motion.blink + pulse(1.6);
      break;
    case "turn":
      motion.headYaw = 0.85 * wave;
      motion.headPitch = 0.65 * Math.sin(Math.PI * t);
      break;
    case "stop":
      motion.headYaw = 0.85 * (ramp(t, 0.2, 0.6) - 2 * ramp(t, 0.95, 1.2) + ramp(t, 1.65, 1.9));
      break;
    case "tilt":
      motion.headRoll = 0.8 * (ramp(t, 0.15, 0.55) - 2 * ramp(t, 1.95, 2.55) + ramp(t, 3.95, 4.25));
      break;
    case "speech":
      motion.headYaw = 0.55 * wave;
      motion.blink = motion.blinkLeft = motion.blinkRight = pulse(0.65) + pulse(2.15);
      motion.mouthOpen = Math.sin(Math.PI * 2 * t) ** 2 * (1 - ramp(t, 2.3, 2.6));
      break;
    default: throw new Error("未知动作段。");
  }
  return motion;
}

const cross = (a, b, p) => (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
const area = (points, ids, i) => cross(points[ids[i]], points[ids[i + 1]], points[ids[i + 2]]);

function inside(a, b, c, p, sign) {
  return sign * cross(a, b, p) >= -1e-12 && sign * cross(b, c, p) >= -1e-12 && sign * cross(c, a, p) >= -1e-12;
}

export function containsUv({ triangles: ids, uvs }, uv) {
  for (let i = 0; i < ids.length; i += 3) {
    const sign = Math.sign(area(uvs, ids, i));
    if (sign && inside(uvs[ids[i]], uvs[ids[i+1]], uvs[ids[i+2]], uv, sign)) return true;
  }
  return false;
}

// Match the offline renderer's u * (width - 1) texel coordinates.
// Rasterize only the requested patch. This diagnoses sampling support, not visibility.
export function measureCoverage(mesh, alpha, width, height, rect, threshold, onMiss) {
  const [x, y, w, h] = rect;
  if (rect.length !== 4 || !rect.every(Number.isSafeInteger) || x < 0 || y < 0 || w < 1 || h < 1 ||
      x + w > width || y + h > height || alpha.length !== w * h) throw new Error("请在该层纹理内指定有效矩形。");
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > 255) throw new Error("Alpha 阈值应在 1 到 255 之间。");
  if (width < 2 || height < 2) throw new Error("单行或单列纹理无法按二维 UV 诊断。");
  const uv = mesh.uvs.map(p => ({ x: p.x * (width - 1) - x, y: p.y * (height - 1) - y }));
  const mask = new Uint8Array(w * h);
  const ids = mesh.triangles;
  for (let i = 0; i < ids.length; i += 3) {
    const a = uv[ids[i]], b = uv[ids[i+1]], c = uv[ids[i+2]];
    const sign = Math.sign(cross(a, b, c));
    if (!sign) continue;
    const minX = Math.max(0, Math.floor(Math.min(a.x, b.x, c.x)));
    const maxX = Math.min(w - 1, Math.ceil(Math.max(a.x, b.x, c.x)));
    const minY = Math.max(0, Math.floor(Math.min(a.y, b.y, c.y)));
    const maxY = Math.min(h - 1, Math.ceil(Math.max(a.y, b.y, c.y)));
    for (let j = minY; j <= maxY; j++) for (let k = minX; k <= maxX; k++) {
      if (inside(a, b, c, { x: k, y: j }, sign)) mask[j * w + k] = 1;
    }
  }
  let painted = 0, uncovered = 0;
  const examples = [];
  for (let i = 0; i < alpha.length; i++) {
    if (alpha[i] < threshold) continue;
    painted++;
    if (mask[i]) continue;
    uncovered++;
    onMiss?.(i);
    if (examples.length < 8) examples.push({ x: x + i % w, y: y + Math.floor(i / w), alpha: alpha[i] });
  }
  return { rect, threshold, painted, uncovered, examples,
    status: !painted ? "no-alpha-at-threshold" : uncovered ? "inspect-uv" : "covered-at-sampled-centers" };
}

export function inspectTriangles(mesh, points) {
  const ids = mesh.triangles;
  const findings = [];
  for (let i = 0; i < ids.length; i += 3) {
    const base = area(mesh.points, ids, i);
    const ratio = area(points, ids, i) / base;
    // Mirror PuppetLoom's sampled safety criterion. Preserve the original winding.
    const kind = !base ? "invalid-rest" : !Number.isFinite(ratio) ? "nonfinite"
      : ratio < 0 ? "flipped" : ratio < 0.08 ? "collapsed" : null;
    if (kind) findings.push({ kind, triangle: i / 3, ratio: Number.isFinite(ratio) ? ratio : null });
  }
  return findings;
}

export function ranges(frames) {
  const result = [];
  for (const frame of frames) {
    const last = result.at(-1);
    if (last && frame === last[1] + 1) last[1] = frame;
    else result.push([frame, frame]);
  }
  return result;
}

// A mesh change invalidates triangle identities. Never match by array position alone.
export function compareFindings(before, after, blockers) {
  if (blockers.length) return { comparable: false, blockers };
  function exceptions(a, b) {
    const known = new Set(b.map(item => [item.frame, item.triangle, item.kind].join("/")));
    const delta = a.filter(item => !known.has([item.frame, item.triangle, item.kind].join("/")));
    return { events: delta.length, frames: ranges([...new Set(delta.map(d => d.frame))]), first: delta[0] ?? null };
  }
  return { comparable: true, added: exceptions(after, before), cleared: exceptions(before, after) };
}

// Intersect two sets of triangle interiors with the same scanline. Keep disconnected
// intervals distinct: a hole or an absent contour is not a zero-width seam.
export function seamGap(first, second, canvas, axis, pixel) {
  const other = axis === "x" ? "y" : "x";
  function intervals({ points, triangles }) {
    const spans = [];
    if (!points) return spans;
    for (let i=0; i<triangles.length; i+=3) {
      const hits = [];
      for (let j=0; j<3; j++) {
        const p = points[triangles[i+j]], q = points[triangles[i+(j+1)%3]];
        const a = p[axis] * (axis === "x" ? canvas.width : canvas.height);
        const b = q[axis] * (axis === "x" ? canvas.width : canvas.height);
        if ((a <= pixel) === (b <= pixel)) continue;
        const t = (pixel-a)/(b-a);
        const hit = (p[other] + (q[other]-p[other])*t) * (other === "x" ? canvas.width : canvas.height);
        if (Number.isFinite(hit)) hits.push(hit);
      }
      if (hits.length === 2) spans.push([Math.min(...hits), Math.max(...hits)]);
    }
    return spans;
  }
  const a = intervals(first), b = intervals(second);
  if (!a.length || !b.length) return null;
  let gap = Infinity;
  for (const [u,v] of a) for (const [x,y] of b) gap = Math.min(gap,Math.max(0,u-y,x-v));
  return gap;
}
