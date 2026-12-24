import type { CaptureDrawPass, CapturePose } from "./capture-rig.js";
import type { CaptureRig } from "./schema.js";
import type { LayerBinding, Point, PuppetLoomProject } from "./types.js";

type Chain = CaptureRig["chains"][number];
type Drawing = NonNullable<Chain["drawings"]>["upper"];
type Canvas = PuppetLoomProject["canvas"];
type Frame = { start: Point; tangent: Point; span: number };
type Section = (u: number, transverse: number) => { axial: number; transverse: number };

const clamp = (x: number, min = 0, max = 1) => Math.max(min, Math.min(max, x));
const smooth = (x: number) => { const u = clamp(x); return u * u * (3 - 2 * u); };
const at = (p: Point, d: Point, length: number) => ({ x: p.x + d.x * length, y: p.y + d.y * length });
const distance = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);

/**
 * Resolve texture coordinates against its two UV landmarks in physical pixels.
 * This preserves the width of a diagonal or mirrored arm on non-square canvases.
 * Only the selected cross-section is deformed. No authored vertices are modified.
 */
function projectSection(canvas: Canvas, layer: LayerBinding, drawing: Drawing, mirror: boolean,
  frame: Frame, section: Section) {
  const width = canvas.width * layer.bounds.width, height = canvas.height * layer.bounds.height;
  const dx = (drawing.end.x - drawing.start.x) * width;
  const dy = (drawing.end.y - drawing.start.y) * height;
  const axis = Math.hypot(dx, dy);
  const lateral = (mirror ? -1 : 1) / axis;
  const { start, tangent } = frame;
  return layer.mesh.uvs.map(uv => {
    const x = (uv.x - drawing.start.x) * width;
    const y = (uv.y - drawing.start.y) * height;
    const { axial, transverse } = section((x * dx + y * dy) / (axis * axis), (y * dx - x * dy) * lateral);
    return {
      x: (start.x + tangent.x * axial - tangent.y * transverse) / canvas.width,
      y: (start.y + tangent.y * axial + tangent.x * transverse) / canvas.height
    };
  });
}

/** A projected cylinder still has a visible end cap. Keep it outside the cape
 * opening and avoid flattening the texture as the axis approaches the viewer. */
function projectedSpan(length: number, depth: number, minRatio: number) {
  return length * Math.sqrt(1 - (1 - minRatio * minRatio) * depth * depth);
}

// The material tucked into the opening stays behind the lace. Split along
// the authored sleeve axis, never by screen angle: rotating past horizontal
// must not move the entire forearm to the other side of the cape.
function throughOpening<T extends { layer: LayerBinding }>(entry: T, opacity: number, points: Point[],
  axis: number[], split: number, tucked: CaptureDrawPass<T>[], free: CaptureDrawPass<T>[]) {
  const { triangles } = entry.layer.mesh;
  const rear: { start: number; count: number }[] = [], front: typeof rear = [];
  for (let i = 0; i < triangles.length; i += 3) {
    const u = (axis[triangles[i]!]! + axis[triangles[i + 1]!]! + axis[triangles[i + 2]!]!) / 3;
    const ranges = u < split ? rear : front;
    const last = ranges[ranges.length - 1];
    if (last && last.start + last.count === i) last.count += 3;
    else ranges.push({ start: i, count: 3 });
  }
  if (rear.length) tucked.push({ entry, opacity, points, ranges: rear });
  if (front.length) free.push({ entry, opacity, points, ranges: front });
}

/**
 * The upper arm, skin, sheer fabric and cuff share joints. The returned wrist
 * is in canvas pixels so the hand can be solved before committing draw order.
 */
export function poseSleeve<T extends { layer: LayerBinding }>(
  project: PuppetLoomProject, pose: CapturePose, chain: Chain, passes: CaptureDrawPass<T>[],
  offset: Point, opacity: number
): { wrist: Point; angle: number; put: (hand: CaptureDrawPass<T>[]) => void } | undefined {
  const art = chain.drawings, parts = art?.sleeveParts, arm = pose.arms?.[chain.side];
  if (!arm || !parts || !art || chain.kind !== "arm" || opacity <= 0) return;
  const base = passes.findIndex(p => p.entry.layer.id === chain.layers[0]);
  const find = (d: Drawing) => passes.find(p => p.entry.layer.id === d.layer)?.entry;
  const upper = find(art.upper), skin = find(parts.skin), fabric = find(parts.fabric), cuff = find(parts.cuff);
  if (base < 0 || !upper || !skin || !fabric || !cuff) return;

  const { canvas } = project, side = chain.side, sign = side === "Left" ? 1 : -1;
  const px = (p: Point) => ({ x: p.x * canvas.width, y: p.y * canvas.height });
  const axis = (angle: number) => ({ x: sign * Math.sin(angle), y: Math.cos(angle) });
  const root = px(chain.root), hinge = px(chain.hinge), end = px(chain.end);
  const upperLength = distance(root, hinge), lowerLength = distance(hinge, end);
  const bend = Math.acos(clamp(Math.cos(arm.lower - arm.upper), -1, 1));
  const fold = smooth((bend / Math.PI - .49) / .45);
  // Legacy 2D takes have no depth measurements. A folded elbow is only a
  // conservative fallback. An explicit zero always restores a planar segment.
  const upperDepth = clamp(pose.joints[`upperDepth${side}`] ?? 0);
  const lowerDepth = clamp(pose.joints[`forearmDepth${side}`] ?? .72 * fold);
  const a: Frame = {
    start: { x: root.x + offset.x * canvas.width, y: root.y + offset.y * canvas.height },
    tangent: axis(arm.upper),
    span: projectedSpan(upperLength, upperDepth, chain.covers.length ? .72 : .48)
  };
  const b: Frame = {
    start: at(a.start, a.tangent, a.span),
    tangent: axis(arm.lower),
    span: projectedSpan(lowerLength, lowerDepth, .52)
  };
  const wrist = at(b.start, b.tangent, b.span);
  const turn = a.tangent.x * b.tangent.y - a.tangent.y * b.tangent.x;
  const lag = clamp((pose.lag[`shoulder${side}`] ?? 0) * .45 + (pose.lag[`elbow${side}`] ?? 0), -1, 1);
  const armPoints = projectSection(canvas, upper.layer, art.upper, art.mirror, a, (u, v) => {
    const flex = smooth((u - .56) / .36);
    const inner = clamp(turn * v / (.14 * upperLength));
    return { axial: a.span * u, transverse: v * (1 + flex * (.045 * upperDepth - .08 * inner)) };
  });

  // The arm retains its contour underneath the fabric. Only the inside edge
  // of the elbow compresses. All layer centerlines meet exactly at u=0 and 1.
  const forearm = (u: number, v: number) => {
    const inside = clamp(turn * v / (.16 * lowerLength));
    const crease = 1 - smooth(u / .37);
    return {
      axial: b.span * u,
      transverse: v * (1 + .08 * lowerDepth * smooth(u) - .09 * crease * inside)
    };
  };
  const skinAxis: number[] = [], fabricAxis: number[] = [];
  const skinPoints = projectSection(canvas, skin.layer, parts.skin, art.mirror, b, (u, v) => {
    skinAxis.push(u);
    return forearm(u, v);
  });
  const fabricPoints = projectSection(canvas, fabric.layer, parts.fabric, art.mirror, b, (u, v) => {
    fabricAxis.push(u);
    const section = forearm(u, v);
    const window = smooth(u / .42) * smooth((1 - u) / .44);
    const weight = chain.sleeve * window;
    // Resolve gravity in the local frame. The low side of a horizontal sleeve
    // droops, while a vertical one gathers toward its lower seam.
    const sag = .068 * b.tangent.x - .057 * sign * lag;
    const gather = .027 * b.tangent.y + .015 * Math.sin(2 * Math.PI * u) * (fold + lowerDepth);
    const bulk = .085 * lowerDepth + .05 * fold - .044 * Math.cos(3 * Math.PI * u) * Math.abs(turn);
    return {
      axial: section.axial + weight * b.span * gather,
      transverse: section.transverse * (1 + weight * bulk) + weight * b.span * sag
    };
  });
  // The cuff is a rigid ring. Its second landmark indicates the direction
  // toward the fingers, not another full forearm length.
  const anchor = parts.cuff;
  const cuffSpan = Math.hypot((anchor.end.x - anchor.start.x) * cuff.layer.bounds.width * canvas.width,
    (anchor.end.y - anchor.start.y) * cuff.layer.bounds.height * canvas.height);
  const ring = { start: wrist, tangent: axis(arm.lower + .22 * arm.wrist), span: cuffSpan };
  const cuffScale = 1 + .08 * lowerDepth;
  const cuffPoints = projectSection(canvas, cuff.layer, anchor, art.mirror, ring,
    (u, v) => ({ axial: u * cuffSpan * cuffScale, transverse: v * cuffScale }));

  return {
    wrist, angle: arm.lower,
    put(hand) {
      passes.splice(base, 1, { entry: upper, opacity, points: armPoints });
      const opening = passes.findIndex(p => chain.covers.includes(p.entry.layer.id) &&
        p.entry.layer.order > (chain.frontOrder ?? 0));
      const fabricAlpha = opacity * (parts.fabricOpacity ?? 1);
      const ringPass = { entry: cuff, opacity, points: cuffPoints };
      if (opening < 0) {
        passes.splice(base + 1, 0, { entry: skin, opacity, points: skinPoints },
          { entry: fabric, opacity: fabricAlpha, points: fabricPoints }, ...hand, ringPass);
        return;
      }
      const tucked: CaptureDrawPass<T>[] = [], free: CaptureDrawPass<T>[] = [];
      // The near side of the fabric must emerge before the skin. The
      // two sprites can have different mesh spacing and different grain
      // directions. Keep the entire last covered strip underneath the cloth.
      const lift = smooth((bend - .72)/1.48);
      const anchor = Math.min(0, ...fabricAxis);
      const cut = .065 + lift * anchor * 1.9;
      throughOpening(skin, opacity, skinPoints, skinAxis, cut+.104, tucked, free);
      throughOpening(fabric, fabricAlpha, fabricPoints, fabricAxis, cut, tucked, free);
      passes.splice(Math.max(base + 1, opening), 0, ...tucked);
      // Keep fingers and cuff in front of the skirt even when hanging down.
      passes.push(...free, ...hand, ringPass);
    }
  };
}
