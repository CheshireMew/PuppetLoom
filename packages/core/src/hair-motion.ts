import type { MotionTuning, MotionState, PuppetLoomProject, SecondaryMotionPart, SecondaryMotionState, SemanticRole } from "./types.js";
import { SegmentedSpringChain } from "./secondary-motion.js";

interface RuntimeHairStrand {
  chain: SegmentedSpringChain;
  role: Extract<SemanticRole, "frontHair" | "backHair" | "sideHair">;
  phase: number;
  order: number;
}

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function stablePhase(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 4294967296 * Math.PI * 2;
}

export function advanceChain(
  chain: SegmentedSpringChain,
  targetX: number,
  targetY: number,
  delta: number,
  tuning: MotionTuning
): void {
  chain.advance(targetX * tuning.amplitude, targetY * tuning.amplitude, delta, tuning);
}

export function smoothstep(value: number): number {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

export function perkEnvelope(phase: number): number {
  if (phase <= 0 || phase >= 1) return 0;
  if (phase < 0.2) return smoothstep(phase / 0.2);
  if (phase < 0.38) return 1;
  return 1 - smoothstep((phase - 0.38) / 0.62);
}

function ahogePerkValue(time: number, seed: number): number {
  const random = mulberry32(seed ^ 0xbb67ae85);
  let cursor = 2.2 + random() * 2.1;
  while (cursor < time + 0.9) {
    const duration = 0.46 + random() * 0.14;
    const amplitude = 0.95 + random() * 0.35;
    const local = time - cursor;
    if (local >= 0 && local <= duration) return perkEnvelope(local / duration) * amplitude;
    cursor += 5.6 + random() * 4.6;
  }
  return 0;
}


export type HairPose = Pick<MotionState,"headYaw"|"headPitch"|"headRoll"|"bodySway"|"bodyPitch">;
export type HairState = Pick<SecondaryMotionState,"frontHairLeft"|"frontHairRight"|"backHairLeft"|"backHairRight"|"ahoge"|"hairStrands">;

/** The renderer and the independent exported player both consume resolved parent
 * poses. The solver never requires samples from another controller. */
export class HairMotion {
  private readonly frontHairLeft = new SegmentedSpringChain({ segments: 4, stiffness: 31, damping: 10.2, propagation: 1.08, maxDisplacement: 0.075 });
  private readonly frontHairRight = new SegmentedSpringChain({ segments: 4, stiffness: 28, damping: 9.4, propagation: 1.1, maxDisplacement: 0.075 });
  private readonly backHairLeft = new SegmentedSpringChain({ segments: 5, stiffness: 23, damping: 7.4, propagation: 1.09, maxDisplacement: 0.105 });
  private readonly backHairRight = new SegmentedSpringChain({ segments: 5, stiffness: 21, damping: 6.9, propagation: 1.11, maxDisplacement: 0.105 });
  private readonly ahoge = new SegmentedSpringChain({ segments: 5, stiffness: 19, damping: 5.6, propagation: 1.12, maxDisplacement: 0.14 });
  private readonly hairStrandChains = new Map<string,RuntimeHairStrand>();
  private readonly secondaryTunings = new Map<SecondaryMotionPart,MotionTuning>();
  private previous:HairPose = {headYaw:0,headPitch:0,headRoll:0,bodySway:0,bodyPitch:0};
  constructor(private readonly project:Pick<PuppetLoomProject,"layers"|"runtime">) {
    for (const key of ["frontHair","backHair","ahoge"] as const) {
      this.secondaryTunings.set(key,{amplitude:1,response:0.5,stability:0.5,...project.runtime.secondaryMotionTuning?.[key]});
    }
    for (const layer of project.layers ?? []) {
      if (layer.role !== "frontHair" && layer.role !== "backHair" && layer.role !== "sideHair") continue;
      for (const [order, strand] of (layer.hairStrands ?? []).entries()) {
        this.hairStrandChains.set(strand.id, {
          chain: new SegmentedSpringChain({
            segments: strand.physics.segments,
            stiffness: strand.physics.stiffness,
            damping: strand.physics.damping,
            propagation: layer.role === "frontHair" ? 1.08 : 1.11,
            maxDisplacement: strand.physics.maxDisplacement
          }),
          role: layer.role,
          phase: stablePhase(strand.id),
          order
        });
      }
    }
  }

  reset() {
    this.previous={headYaw:0,headPitch:0,headRoll:0,bodySway:0,bodyPitch:0};
    for (const chain of [this.frontHairLeft,this.frontHairRight,this.backHairLeft,this.backHairRight,this.ahoge]) chain.reset();
    for (const strand of this.hairStrandChains.values()) strand.chain.reset();
  }

  advance(timeSeconds:number, delta:number, pose:HairPose) {
    const speed=(k:keyof HairPose, limit:number)=>Math.max(-limit,Math.min(limit,(pose[k]-this.previous[k])/delta));
    const headVelocity=speed("headYaw",2.5),pitchVelocity=speed("headPitch",2.5),rollVelocity=speed("headRoll",2.5);
    const bodyVelocity=speed("bodySway",1.2);
    const hairLateral=headVelocity*0.6+bodyVelocity*0.4+rollVelocity*0.18;
    const hairVertical=pitchVelocity*0.6+speed("bodyPitch",3)*0.4;
    this.previous={headYaw:pose.headYaw,headPitch:pose.headPitch,headRoll:pose.headRoll,bodySway:pose.bodySway,bodyPitch:pose.bodyPitch};
    const phase=(this.project.runtime.seed%97)/97*Math.PI*2;
    const frontHairWind = Math.sin(timeSeconds * 0.81 + phase * 0.63) * 0.34 + Math.sin(timeSeconds * 0.29 + phase * 1.17) * 0.14;
    const frontHairLift = Math.sin(timeSeconds * 0.67 + phase * 1.46) * 0.15 + Math.sin(timeSeconds * 0.24 + phase * 0.55) * 0.06;
    const ahogeWind = Math.sin(timeSeconds * 1.07 + phase * 1.41) * 0.34 + Math.sin(timeSeconds * 0.43 + phase * 0.38) * 0.16;
    const ahogePerk = ahogePerkValue(timeSeconds, this.project.runtime.seed);
    const backHairWind = Math.sin(timeSeconds * 0.68 + phase * 0.92 + Math.PI) * 0.29 + Math.sin(timeSeconds * 0.33 + phase * 1.58) * 0.13;
    const backHairLift = Math.sin(timeSeconds * 0.56 + phase * 0.27) * 0.11;
    const frontTargetX = -hairLateral * 0.02 + frontHairWind * 0.027;
    const frontTargetY = -hairVertical * 0.013 + frontHairLift * 0.019;
    const frontTuning = this.secondaryTunings.get("frontHair")!;
    advanceChain(this.frontHairLeft, frontTargetX + Math.sin(timeSeconds * 0.53 + phase * 1.91) * 0.0045, frontTargetY, delta, frontTuning);
    advanceChain(this.frontHairRight, frontTargetX + Math.sin(timeSeconds * 0.61 + phase * 0.31) * 0.004, frontTargetY * 0.92, delta, frontTuning);

    const backTargetX = -hairLateral * 0.034 + backHairWind * 0.072;
    const backTargetY = -hairVertical * 0.023 + backHairLift * 0.028;
    const backTuning = this.secondaryTunings.get("backHair")!;
    advanceChain(this.backHairLeft, backTargetX + Math.sin(timeSeconds * 0.33 + phase * 0.43) * 0.008, backTargetY, delta, backTuning);
    advanceChain(this.backHairRight, backTargetX + Math.sin(timeSeconds * 0.41 + phase * 1.37) * 0.0075, backTargetY * 1.06, delta, backTuning);

    for (const strand of this.hairStrandChains.values()) {
      const front = strand.role === "frontHair";
      const baseX = front ? frontTargetX : backTargetX;
      const baseY = front ? frontTargetY : backTargetY;
      const independentWind = Math.sin(timeSeconds * (0.47 + strand.order * 0.037) + strand.phase) * (front ? 0.006 : 0.012)
        + Math.sin(timeSeconds * 0.23 + strand.phase * 0.61) * (front ? 0.0025 : 0.005);
      const independentLift = Math.sin(timeSeconds * (0.39 + strand.order * 0.021) + strand.phase * 1.19) * (front ? 0.0024 : 0.0045);
      advanceChain(
        strand.chain,
        baseX + independentWind,
        baseY + independentLift,
        delta,
        this.secondaryTunings.get(front ? "frontHair" : "backHair")!
      );
    }

    advanceChain(this.ahoge,
      -hairLateral * 0.026 + ahogeWind * 0.1,
      -hairVertical * 0.011 + frontHairLift * 0.016 - ahogePerk * 0.08,
      delta,
      this.secondaryTunings.get("ahoge")!
    );
    return {headVelocity,pitchVelocity,rollVelocity,bodyVelocity,hairLateral,hairVertical};
  }

  sample(reusable?:HairState):HairState {
    const hairStrands = reusable?.hairStrands ?? {};
    for (const [id, strand] of this.hairStrandChains) hairStrands[id] = strand.chain.sample(hairStrands[id]);
    return {
      frontHairLeft: this.frontHairLeft.sample(reusable?.frontHairLeft),
      frontHairRight: this.frontHairRight.sample(reusable?.frontHairRight),
      backHairLeft: this.backHairLeft.sample(reusable?.backHairLeft),
      backHairRight: this.backHairRight.sample(reusable?.backHairRight),
      ahoge: this.ahoge.sample(reusable?.ahoge),
      hairStrands
    };
  }
}
