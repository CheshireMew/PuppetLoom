import { deformedPoints, neutralMotionState } from "./deform.js";
import { meshPointAtUv } from "./mesh.js";
import { authoredOpacityFor, featureGatedMotionState } from "./render-contract.js";
import { characterLayerVisible } from "./character-state.js";
import { safetyPoses } from "./safety.js";
import type { LayerBinding, MotionState, Point, PuppetLoomProject, Rect } from "./types.js";

export interface PixelDisplacement { x: number; y: number; distance: number }
export interface GazeSample {
  pose: string;
  displacement: PixelDisplacement;
  maskCenterMargins: { left: number; right: number; top: number; bottom: number } | null;
}
export interface EyeMotionDiagnostic {
  layerId: string;
  side: LayerBinding["side"];
  maskLayerId: string | null;
  boundsSource: "texture-alpha" | "mesh-alpha" | "layer-bounds";
  layerToVisibleRatio: { x: number; y: number };
  samples: GazeSample[];
}
export interface MotionDiagnosticNotice { code: string; layerIds: string[]; message: string }
export interface MotionDiagnostics {
  units: "canvas-pixels";
  gaze: {
    enabled: boolean;
    eyes: EyeMotionDiagnostic[];
    pairs: Array<{ leftLayerId: string; rightLayerId: string; samples: Array<{ pose: string; difference: PixelDisplacement }> }>;
    notices: MotionDiagnosticNotice[];
  };
  connections: {
    faceLayerId: string | null;
    neckLayerId: string | null;
    neckRootSource: "anchor" | "layer-bottom" | null;
    samples: Array<{
      pose: string;
      head: PixelDisplacement | null;
      neckRoot: PixelDisplacement | null;
      mouths: Array<{ layerId: string; variant: string; movement: PixelDisplacement; relativeToFace: PixelDisplacement | null; offsetFromMouthAnchor: PixelDisplacement | null }>;
    }>;
  };
}

const gazePoses = [
  { id: "neutral", gazeX: 0, gazeY: 0 },
  { id: "left", gazeX: -1, gazeY: 0 },
  { id: "right", gazeX: 1, gazeY: 0 },
  { id: "up", gazeX: 0, gazeY: -1 },
  { id: "down", gazeX: 0, gazeY: 1 }
];
const unitBounds: Rect = { x: 0, y: 0, width: 1, height: 1 };
const rounded = (value: number) => Number(value.toFixed(6));

function delta(project: PuppetLoomProject, from: Point, to: Point): PixelDisplacement {
  const x = (to.x - from.x) * project.canvas.width;
  const y = (to.y - from.y) * project.canvas.height;
  return { x: rounded(x), y: rounded(y), distance: rounded(Math.hypot(x, y)) };
}

function boundsOf(points: Point[]): Rect {
  const xs = points.map(p => p.x), ys = points.map(p => p.y);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

function visibleBounds(layer: LayerBinding, textureBounds: ReadonlyMap<string, Rect>): { bounds: Rect; source: EyeMotionDiagnostic["boundsSource"] } {
  const texture = textureBounds.get(layer.id);
  if (texture) return { bounds: texture, source: "texture-alpha" };
  const contours = layer.mesh.art?.regions.flatMap(region => region.outer) ?? [];
  return contours.length ? { bounds: boundsOf(contours), source: "mesh-alpha" } : { bounds: unitBounds, source: "layer-bounds" };
}

function center(rect: Rect): Point { return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }; }
function uvFor(layer: LayerBinding, point: Point): Point {
  return { x: (point.x - layer.bounds.x) / layer.bounds.width, y: (point.y - layer.bounds.y) / layer.bounds.height };
}

/** Sample the actual posed mesh, including keyforms, per-vertex weights and collision corrections. */
function pointSampler(project: PuppetLoomProject, layer: LayerBinding, state: MotionState): (uv: Point) => Point {
  const mesh = { ...layer.mesh, points: deformedPoints(project, layer, featureGatedMotionState(project, state)) };
  return uv => meshPointAtUv(mesh, uv);
}

/** Read-only measurements. Differences are observations, never a universal character proportion or a model edit. */
export function measureMotionDiagnostics(project: PuppetLoomProject, textureBounds: ReadonlyMap<string, Rect> = new Map()): MotionDiagnostics {
  const neutral = { ...neutralMotionState };
  const visible = project.layers.filter(layer => layer.visible !== false && layer.opacity > 0 && characterLayerVisible(project, layer.id, neutral));
  const eyes = visible.filter(layer => layer.role === "iris").map((layer): EyeMotionDiagnostic => {
    const { bounds, source } = visibleBounds(layer, textureBounds);
    // Only the declared clip is a real mask. A nearby eye-white is not silently substituted.
    // Clip masks participate in rendering even when the mask's own drawable is hidden.
    const mask = project.layers.find(candidate => candidate.id === layer.clipLayerId);
    const neutralCenter = pointSampler(project, layer, neutral)(center(bounds));
    const samples = gazePoses.map(pose => {
      const state = { ...neutralMotionState, gazeX: pose.gazeX, gazeY: pose.gazeY };
      const posedCenter = pointSampler(project, layer, state)(center(bounds));
      let maskCenterMargins: GazeSample["maskCenterMargins"] = null;
      if (mask) {
        const maskUv = visibleBounds(mask, textureBounds).bounds;
        const sample = pointSampler(project, mask, state);
        const b = boundsOf([
          sample({ x: maskUv.x, y: maskUv.y }), sample({ x: maskUv.x + maskUv.width, y: maskUv.y }),
          sample({ x: maskUv.x, y: maskUv.y + maskUv.height }), sample({ x: maskUv.x + maskUv.width, y: maskUv.y + maskUv.height })
        ]);
        // Signed center-to-bounds margins, not a claim about raster Alpha containment.
        maskCenterMargins = {
          left: rounded((posedCenter.x - b.x) * project.canvas.width),
          right: rounded((b.x + b.width - posedCenter.x) * project.canvas.width),
          top: rounded((posedCenter.y - b.y) * project.canvas.height),
          bottom: rounded((b.y + b.height - posedCenter.y) * project.canvas.height)
        };
      }
      return { pose: pose.id, displacement: delta(project, neutralCenter, posedCenter), maskCenterMargins };
    });
    return { layerId: layer.id, side: layer.side, maskLayerId: mask?.id ?? null, boundsSource: source,
      layerToVisibleRatio: { x: rounded(1 / Math.max(bounds.width, 1e-9)), y: rounded(1 / Math.max(bounds.height, 1e-9)) }, samples };
  });
  // Multiple iris layers are reported individually; every anatomical pair stays identifiable.
  const pairs = eyes.filter(eye => eye.side === "left").flatMap(left => eyes.filter(eye => eye.side === "right").map(right => ({
    leftLayerId: left.layerId, rightLayerId: right.layerId,
    samples: left.samples.map((sample, index) => {
      const other = right.samples[index]!.displacement;
      const x = sample.displacement.x - other.x, y = sample.displacement.y - other.y;
      return { pose: sample.pose, difference: { x: rounded(x), y: rounded(y), distance: rounded(Math.hypot(x, y)) } };
    })
  })));
  const notices: MotionDiagnosticNotice[] = [];
  for (const eye of eyes) {
    if (!eye.maskLayerId) notices.push({ code: "gaze-mask-missing", layerIds: [eye.layerId], message: "虹膜没有可用的显式遮罩。" });
    if (eye.layerToVisibleRatio.x >= 2 || eye.layerToVisibleRatio.y >= 2) notices.push({ code: "iris-transparent-padding", layerIds: [eye.layerId], message: "图层边界明显大于可见虹膜；核对视线幅度是否受透明留白放大。" });
    if (project.runtime.features.gaze) {
      for (const axis of ["x", "y"] as const) {
        const envelope = axis === "x" ? project.runtime.envelope.gazeX : project.runtime.envelope.gazeY;
        const samples = eye.samples.filter(s => axis === "x" ? ["left", "right"].includes(s.pose) : ["up", "down"].includes(s.pose));
        if (envelope > 0 && samples.every(s => Math.abs(s.displacement[axis]) < 1e-6)) notices.push({ code: `gaze-${axis}-stationary`, layerIds: [eye.layerId], message: `该虹膜在 ${axis.toUpperCase()} 方向没有响应；核对权重、关键形和约束。` });
      }
    }
    if (eye.samples.some(s => s.maskCenterMargins && Object.values(s.maskCenterMargins).some(value => value < -0.5))) notices.push({ code: "gaze-center-outside-mask-bounds", layerIds: [eye.layerId], message: "部分姿态的虹膜中心超出遮罩边界范围；请结合实际画面检查。" });
  }

  const face = visible.find(layer => layer.role === "face");
  const neck = visible.find(layer => layer.role === "neck");
  const mouths = visible.filter(layer => layer.role === "mouth");
  const faceUv = face ? uvFor(face, project.runtime.semanticCage?.points.nose.position ?? center(face.bounds)) : null;
  const neckRoot = neck ? project.anchors.neck ?? { x: neck.bounds.x + neck.bounds.width / 2, y: neck.bounds.y + neck.bounds.height } : null;
  const neckUv = neck && neckRoot ? uvFor(neck, neckRoot) : null;
  const neutralHead = face && faceUv ? pointSampler(project, face, neutral)(faceUv) : null;
  const neutralNeck = neck && neckUv ? pointSampler(project, neck, neutral)(neckUv) : null;
  const mouthPoints = mouths.map(layer => {
    const variant = layer.mouthVariant ?? "closed";
    const activation: MotionState = { ...neutralMotionState, mouthOpen: variant === "closed" ? 0 : variant === "slight" ? 0.42 : 1,
      mouthA: Number(variant === "a"), mouthI: Number(variant === "i"), mouthU: Number(variant === "u"), mouthE: Number(variant === "e"), mouthO: Number(variant === "o") };
    const uv = center(visibleBounds(layer, textureBounds).bounds);
    const position = pointSampler(project, layer, activation)(uv);
    // Follow the face at this mouth's rest location, so ordinary head rotation is not called detachment.
    const facePoint = face ? uvFor(face, meshPointAtUv(layer.mesh, uv)) : null;
    const reference = face && facePoint ? pointSampler(project, face, activation)(facePoint) : null;
    const mouthAnchor = face && project.runtime.semanticCage ? pointSampler(project, face, activation)(uvFor(face, project.runtime.semanticCage.points.mouth.position)) : null;
    return { layer, variant, activation, uv, position, facePoint, reference, mouthAnchor };
  }).filter(({ layer, activation }) => authoredOpacityFor(project, layer, activation) > 0);
  const samples = safetyPoses.map(pose => {
    // Isolate head movement: no secondary physics, gaze or body input mixed into these measurements.
    const state = { ...neutralMotionState, headYaw: pose.yaw, headPitch: pose.pitch, headRoll: pose.roll };
    return {
      pose: pose.id,
      head: face && faceUv && neutralHead ? delta(project, neutralHead, pointSampler(project, face, state)(faceUv)) : null,
      neckRoot: neck && neckUv && neutralNeck ? delta(project, neutralNeck, pointSampler(project, neck, state)(neckUv)) : null,
      mouths: mouthPoints.map(({ layer, variant, activation, uv, position, facePoint, reference, mouthAnchor }) => {
        const activeState = { ...activation, headYaw: pose.yaw, headPitch: pose.pitch, headRoll: pose.roll };
        const current = pointSampler(project, layer, activeState)(uv);
        const faceCurrent = face && facePoint ? pointSampler(project, face, activeState)(facePoint) : null;
        return { layerId: layer.id, variant, movement: delta(project, position, current),
          offsetFromMouthAnchor: mouthAnchor ? delta(project, mouthAnchor, position) : null,
          relativeToFace: reference && faceCurrent ? delta(project, { x: position.x - reference.x, y: position.y - reference.y }, { x: current.x - faceCurrent.x, y: current.y - faceCurrent.y }) : null };
      })
    };
  });
  return { units: "canvas-pixels", gaze: { enabled: project.runtime.features.gaze, eyes, pairs, notices },
    connections: { faceLayerId: face?.id ?? null, neckLayerId: neck?.id ?? null, neckRootSource: neck ? project.anchors.neck ? "anchor" : "layer-bottom" : null, samples } };
}
