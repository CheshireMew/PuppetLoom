import { speechChannels } from "./speech.js";
import type { LayerBinding, MouthPart, Point, PuppetLoomProject } from "./types.js";

const names: Record<MouthPart, string> = {
  rest: "mouth-rest", cavity: "mouth-cavity", tongue: "mouth-tongue",
  teeth: "mouth-teeth", upperLip: "mouth-upper-lip", lowerLip: "mouth-lower-lip"
};

/** Bind an explicitly named oral stack at import. No inference from generic face layers.
 * The shared rest line keeps cropped lips, teeth and tongue in the cavity's coordinate space.
 * All positions are ordinary editable mesh keyforms in the project. */
export function bindMouthParts(
  project: PuppetLoomProject, ids?: Record<MouthPart, string>, restLine?: Point,
  openContact?: Point
): boolean {
  const parts = Object.keys(names) as MouthPart[];
  const found = new Map<MouthPart, LayerBinding>();
  for (const part of parts) {
    const layers = project.layers.filter(l => ids ? l.id === ids[part] : l.sourceName.toLowerCase().trim() === names[part]);
    if (layers.length !== 1) {
      if (ids) throw new Error("找不到唯一口腔部件 " + part);
      return false;
    }
    found.set(part, layers[0]!);
  }
  if (new Set(found.values()).size !== parts.length) throw new Error("每个口腔部件需要独立图层。");
  const cavity = found.get("cavity")!;
  const rest = found.get("rest")!.bounds;
  const cx = restLine?.x ?? rest.x + rest.width * .5;
  const cy = restLine?.y ?? rest.y + rest.height * .5;
  const { width, height } = cavity.bounds;
  // The open drawing may be offset from the closed one. Register the upper
  // contact once, in canvas space, before scaling the jaw. Padded sprites can
  // supply the actual centre of the upper rim instead of the crop boundary.
  const top = openContact ?? { x: cavity.bounds.x + width * .5, y: cavity.bounds.y };
  const parameters = speechChannels.map(s => project.model.parameters.find(p => p.semantic === s)?.id);
  if (parameters.some(id => !id) || !width || !height) throw new Error("口腔缺少语音参数或有效范围。");
  const affected = new Set([...found.values()].map(l => l.id));
  // Existing jaw or face controls outside this stack remain intact.
  project.model.bindings = project.model.bindings.filter(b => !(b.target.kind === "layer" &&
    affected.has(b.target.id) && b.parameterIds.some(id => parameters.includes(id))));
  const orders = [...found.values()].map(l => l.order).sort((a, b) => a - b);
  parts.forEach((part, index) => {
    const layer = found.get(part)!;
    layer.role = "mouth";
    layer.mouthPart = part;
    layer.mouthVariant = part === "rest" ? "closed" : "open";
    layer.parentGroup = "head";
    layer.weights = { ...layer.weights, head: 1, body: 0, physics: 0, gaze: 0 };
    layer.order = orders[index]!;
    if (part === "teeth" || part === "tongue") layer.clipLayerId = cavity.id;
    else delete layer.clipLayerId;
    if (part === "rest") return;
    parameters.forEach((parameter, channel) => {
      const shape = (point: Point, t: number, opening: number): Point => {
        const dx = point.x - top.x, dy = point.y - top.y;
        if (channel === 0) {
          // The rest layer hides the cavity at zero. Keep enough area in
          // that hidden mesh for the face pose and expression to compose.
          const aperture = Math.max(.15, .105 + .78 * t);
          const lift = height * .045 * t;
          return {
            x: cx - top.x + dx * (-.055 + .025 * t),
            y: cy - top.y - lift + dy * (aperture - 1)
          };
        }
        // All vowels share the same rim. Avoid raising the outer vertices
        // independently of the opening (a spike during near-closure).
        const follow = t * Math.min(1, opening / .28);
        const spread = [0, -.01, .12, -.41, .055, -.33][channel]!;
        const depth = [0, .018, -.025, .04, 0, .058][channel]!;
        const tongue = part === "tongue" ? [0, .025, -.06, -.025, -.035, .03][channel]! : 0;
        const y = part === "teeth" ? 0 : dy * depth + height * tongue;
        return { x: follow * dx * spread, y: follow * y };
      };
      const vowel = channel !== 0;
      const makeKey = (t: number, opening: number) => ({
        values: vowel ? [t, opening] as [number, number] : [t] as [number],
        meshPointDeltas: Object.fromEntries(layer.mesh.points.map((p, i) => [i, shape(p, t, opening)]))
      });
      project.model.bindings.push({
        id: "oral-" + layer.id + "-" + parameter, target: { kind: "layer", id: layer.id },
        parameterIds: vowel ? [parameter!, parameters[0]!] : [parameter!],
        keyforms: vowel
          ? [0, 1].flatMap(t => [0, .28, 1].map(opening => makeKey(t, opening)))
          : [0, .1, 1].map(t => makeKey(t, 1))
      });
    });
  });
  project.runtime.features.mouthMotion = true;
  project.runtime.features.visemes = true;
  project.disabledReasons = project.disabledReasons.filter(reason => !reason.includes("嘴部开合"));
  return true;
}
