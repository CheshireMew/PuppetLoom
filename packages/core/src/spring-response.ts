import type { MotionState, MotionTuning } from "./types.js";

export const hz = 60;
type Oscillator = { frequency: number; damping: number };

// Weights are differences of the exact damped step response. A constant input
// stays constant. Sampling the same recent history also works after a seek.
const kernels = new WeakMap<Oscillator, { frequency: number; damping: number; sections: Map<number, number[]> }>();
export function kernel(rig: Oscillator, depth: number, tuning?: MotionTuning, maxHz = 4): number[] {
  const frequency = Math.max(.8, Math.min(maxHz, rig.frequency * (1 + .7*((tuning?.response ?? .5)-.5))));
  const damping = Math.max(.4, Math.min(.98, rig.damping + .5*((tuning?.stability ?? .5)-.5)));
  let cache = kernels.get(rig);
  if (!cache || cache.frequency !== frequency || cache.damping !== damping) {
    cache = { frequency, damping, sections: new Map() };
    kernels.set(rig, cache);
  }
  const existing = cache.sections.get(depth);
  if (existing) return existing;
  const omega = 2 * Math.PI * frequency * (1 + 1.7 * (1-depth) ** 2);
  const decay = damping * omega;
  const ring = omega * Math.sqrt(1 - damping ** 2);
  const weights: number[] = [];
  let previous = 1;
  for (let i = 0; i < Math.ceil(hz * 9 / decay); i++) {
    const t = (i + .5) / hz;
    const residual = Math.exp(-decay * t) * (Math.cos(ring*t) + decay / ring * Math.sin(ring*t));
    weights.push(previous - residual);
    previous = residual;
  }
  weights.push(previous);
  cache.sections.set(depth, weights);
  return weights;
}

interface Sample<T> { time: number; pose: T; action: string | undefined; local: number; live: boolean }

/** Live history is per player. The editor and independent render workers never share it. */
export class MotionHistory<T> {
  private readonly samples: Sample<T>[] = [];

  constructor(private readonly mix: (a: T, b: T, t: number) => T) {}

  reset(): void { this.samples.length = 0; }

  record(state: MotionState, pose: T, live: boolean): (age: number) => T | undefined {
    const time = state.timeSeconds ?? 0;
    const action = state.behavior?.id;
    const local = state.behavior?.timeSeconds ?? time;
    const last = this.samples.at(-1);
    if (last && (time < last.time || time-last.time > .5 || action !== last.action
      || Math.abs((local-last.local)-(time-last.time)) > .1)) this.reset();
    if (this.samples.at(-1)?.time === time) this.samples.pop();
    this.samples.push({ time, pose, action, local, live });
    // Slowest supported spring decays below 0.02% within 4.5 seconds.
    while (this.samples.length > 2 && this.samples[1]!.time < time - 4.6) this.samples.shift();
    let i = this.samples.length - 1;
    return age => {
      const at = time-age;
      while (i > 0 && this.samples[i]!.time > at) i--;
      const a = this.samples[i]!, b = this.samples[i+1];
      if (at < a.time || (!a.live && !b?.live)) return undefined;
      if (!b) return a.pose;
      const t = (at-a.time)/(b.time-a.time);
      return this.mix(a.pose, b.pose, t);
    };
  }
}
