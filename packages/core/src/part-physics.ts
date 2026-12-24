import { hz, kernel, MotionHistory } from "./spring-response.js";
import type { PartPhysics } from "./schema.js";
import type { MotionState, Point, SecondaryMotionTuning } from "./types.js";

export type { PartPhysics };
export class PartHistory extends MotionHistory<number[]> {
  constructor() { super((a, b, t) => a.map((x, i) => x + t*(b[i]!-x))); }
}

type Read = (id: string) => number;
type Response = PartPhysics["responses"][number];

// The source can be an angle, a translation, or a live joint. Follow is the
// settled pose. Drag is spring lag relative to the current pose, never a clock.
function drive(response: Response, key: "follow" | "drag", state: MotionState, read: Read) {
  let sum = 0;
  for (const input of response.inputs) {
    if (input[key] !== 0) sum += input[key] * ("joint" in input ? state.capture?.joints[input.joint] ?? 0 : read(input.parameter));
  }
  return sum;
}

export function solveParts(rig: PartPhysics, state: MotionState, current: Read, past: ((age: number) => Read) | undefined,
  history: PartHistory | undefined, hasLiveInput: boolean, tuning: SecondaryMotionTuning | undefined): Map<string, number> {
  const drag = (read: Read) => rig.responses.map(r => drive(r, "drag", state, read));
  const now = drag(current);
  const historyAt = history?.record(state, now, hasLiveInput);
  const samples = [now];
  const result = new Map<string, number>();
  for (const [index, response] of rig.responses.entries()) {
    const settings = tuning?.[response.part];
    let movement = drive(response, "follow", state, current);
    if ((past || historyAt) && response.inputs.some(s => s.drag !== 0)) {
      const weights = kernel(response, 1, settings, 10);
      for (let i = 1; i < weights.length; i++) {
        const sample = samples[i] ??= historyAt?.(i/hz) ?? (past ? drag(past(i/hz)) : samples[i-1]!);
        movement += weights[i]! * (sample[index]! - now[index]!);
      }
    }
    result.set(response.parameter, movement * (settings?.amplitude ?? 1));
  }
  return result;
}

type Pin = PartPhysics["contacts"][number]["source"];
type Probe = (pin: Pin, params: Record<string, number>) => { point: Point; opacity: number };
type Range = { min: number; max: number };

// Solve against the authored surfaces, after all shoulder and torso transforms.
// Sampling the local Jacobian avoids assuming a world-aligned or square canvas.
export function solveContacts(rig: PartPhysics, parameters: Record<string, number>, ranges: Map<string, Range>,
  explicit: (id: string) => boolean, probe: Probe): void {
  for (const { source, target, x, y } of rig.contacts) {
    const lockX = explicit(x), lockY = explicit(y);
    if (lockX && lockY) continue;
    const anchor = probe(source, parameters);
    if (anchor.opacity <= 0) continue;
    const origin = probe(target, parameters).point;
    const tangent = (id: string): Point => {
      const { min, max } = ranges.get(id)!;
      const value = parameters[id]!;
      const step = (value < (min+max)/2 ? 1 : -1) * (max-min) * .025;
      const point = probe(target, { ...parameters, [id]: value+step }).point;
      return { x:(point.x-origin.x)/step, y:(point.y-origin.y)/step };
    };
    const a = tangent(x), b = tangent(y);
    const dx = (anchor.point.x-origin.x) * anchor.opacity, dy = (anchor.point.y-origin.y) * anchor.opacity;
    const shift = (id: string, amount: number) => {
      const { min, max } = ranges.get(id)!;
      parameters[id] = Math.max(min, Math.min(max, parameters[id]!+amount));
    };
    if (lockX || lockY) {
      const v = lockX ? b : a;
      const norm = v.x*v.x + v.y*v.y;
      if (norm > 1e-12) shift(lockX ? y : x, (v.x*dx+v.y*dy)/norm);
    } else {
      const det = a.x*b.y - a.y*b.x;
      if (Math.abs(det) < 1e-12) continue;
      shift(x, (b.y*dx-b.x*dy)/det);
      shift(y, (a.x*dy-a.y*dx)/det);
    }
  }
}
