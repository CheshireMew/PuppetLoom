import { hz, kernel, MotionHistory } from "./spring-response.js";
import type { SkirtPhysics } from "./schema.js";
import type { MotionState, MotionTuning } from "./types.js";

export type { SkirtPhysics };
type Hem = SkirtPhysics["outputs"][number];
type Body = Record<SkirtPhysics["inputs"][number]["axis"], number>;

const limit = (x: number) => Math.max(-1, Math.min(1, x));

function body(rig: SkirtPhysics, state: MotionState, parameter: (id: string) => number): Body {
  const result = { travel: 0, roll: 0, drop: 0, step: 0 };
  for (const input of rig.inputs) {
    const value = "joint" in input ? state.capture?.joints[input.joint] ?? 0 : parameter(input.parameter);
    result[input.axis] += input.weight * value;
  }
  return { travel: limit(result.travel), roll: limit(result.roll), drop: limit(result.drop), step: limit(result.step) };
}

export class SkirtHistory extends MotionHistory<Body> {
  constructor() {
    super((a, b, t) => ({
      travel: a.travel + t*(b.travel-a.travel),
      roll: a.roll + t*(b.roll-a.roll),
      drop: a.drop + t*(b.drop-a.drop),
      step: a.step + t*(b.step-a.step)
    }));
  }
}

function displacement(output: Hem, now: Body, delayed: Body): number {
  const { depth, side, channel } = output;
  const drag = delayed.travel-now.travel;
  const vertical = delayed.drop-now.drop;
  const leg = delayed.step-now.step;
  const tilt = delayed.roll - .33*delayed.step;
  // Translation creates inertia only while moving. A held lean still changes
  // the hanging angle, and compression fans the two panels in opposite directions.
  const swing = (1.18+.13*depth)*drag + .21*leg - (.11+.53*depth)*delayed.roll;
  const spread = .46*vertical + .18*Math.abs(leg) + .16*Math.abs(drag)
    + .43*delayed.drop + .13*Math.abs(delayed.roll) + .12*Math.abs(delayed.step);
  switch (channel) {
    case "swing": return swing + side*spread;
    case "lift": return .62*vertical + side*(.93*tilt + .23*drag) - .14*swing*swing;
    case "tilt": return tilt + .38*drag;
    case "spread": return spread;
    case "flutter": return vertical + .67*drag + .45*leg;
    case "overlap": return Math.max(0, -side*swing);
  }
}

/** Outputs are normalized offsets from each parameter's neutral value. */
export function solveSkirt(rig: SkirtPhysics, state: MotionState, current: (id: string) => number,
  past: ((age: number) => (id: string) => number) | undefined, history: SkirtHistory | undefined,
  hasLiveInput: boolean, tuning?: MotionTuning): Map<string, number> {
  const now = body(rig, state, current);
  const live = history?.record(state, now, hasLiveInput);
  const samples = [now];
  const sections = new Map<number, Body>();
  const results = new Map<string, number>();
  for (const output of rig.outputs) {
    const { depth } = output;
    let delayed = sections.get(depth);
    if (!delayed) {
      delayed = { ...now };
      const weights = kernel(rig, depth, tuning);
      for (let i=1; i<weights.length; i++) {
        const age = i / hz;
        const sample = samples[i] ??= live?.(age) ?? (past ? body(rig, state, past(age)) : samples[i-1]!);
        const w = weights[i]!;
        delayed.travel += w*(sample.travel-now.travel);
        delayed.drop += w*(sample.drop-now.drop);
        delayed.roll += w*(sample.roll-now.roll);
        delayed.step += w*(sample.step-now.step);
      }
      sections.set(depth, delayed);
    }
    results.set(output.parameter, limit((tuning?.amplitude ?? 1) * output.gain * displacement(output, now, delayed)));
  }
  return results;
}
