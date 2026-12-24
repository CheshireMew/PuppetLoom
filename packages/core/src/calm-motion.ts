import { CaptureController } from "./capture-rig.js";
import { ModelPhysicsController } from "./model.js";
import { featureGatedMotionState } from "./render-contract.js";
import { neutralMotionState } from "./deform.js";
import { HairMotion, mulberry32, advanceChain, perkEnvelope, smoothstep } from "./hair-motion.js";
import type { MotionState, MotionTuning, PuppetLoomProject, SecondaryMotionPart, SecondaryMotionState } from "./types.js";
import type { RuntimeControlSnapshot } from "./runtime-control.js";
type PointerLookTarget = { x: number; y: number; strength: number };
import { controlledMotionValue, resolveRuntimeControl, runtimeAuthoredState } from "./motion-input.js";
import { SegmentedSpringChain } from "./secondary-motion.js";

export interface MotionEvent {
  start: number;
  transition: number;
  hold: number;
  returnDuration: number;
  yaw: number;
  pitch: number;
  roll: number;
}

interface TrackingAxis {
  value: number;
  velocity: number;
}

export interface MotionSampleOptions {
  primaryMotion?: boolean;
  lookTarget?: PointerLookTarget;
  runtimeControl?: RuntimeControlSnapshot;
  nowMs?: number;
}

export function eventValue(event: MotionEvent, time: number, key: "yaw" | "pitch" | "roll", lead = 0): number {
  const local = time - event.start + lead;
  const target = event[key];
  if (local <= 0) return 0;
  if (local < event.transition) return target * smoothstep(local / event.transition);
  // A deliberate look should settle, not freeze on one mathematically exact
  // value. Ease a few percent back toward neutral during the pause so the
  // character keeps breathing through the beat and the return stays smooth.
  const settledTarget = target * 0.955;
  if (local < event.transition + event.hold) {
    const settling = (local - event.transition) / event.hold;
    return target + (settledTarget - target) * smoothstep(settling);
  }
  const returning = (local - event.transition - event.hold) / event.returnDuration;
  if (returning < 1) return settledTarget * (1 - smoothstep(returning));
  return 0;
}

function makeEvents(seed: number, seconds = 900): MotionEvent[] {
  const random = mulberry32(seed);
  const events: MotionEvent[] = [];
  let cursor = 1.15 + random() * 0.55;
  let index = 0;
  const firstDirection = random() < 0.5 ? -1 : 1;
  while (cursor < seconds) {
    const phraseStep = index % 4;
    const isVertical = phraseStep >= 2;
    const looksUp = phraseStep === 2;
    const direction = phraseStep === 0 ? firstDirection : phraseStep === 1 ? -firstDirection : (random() < 0.5 ? -1 : 1);
    const magnitude = 0.62 + random() * 0.16;
    events.push({
      start: cursor,
      transition: 0.68 + random() * 0.22,
      hold: 0.55 + random() * 0.28,
      returnDuration: 0.88 + random() * 0.24,
      yaw: direction * (isVertical ? 0.08 + random() * 0.08 : magnitude),
      pitch: isVertical ? (looksUp ? -(0.26 + random() * 0.1) : 0.3 + random() * 0.12) : (random() - 0.5) * 0.1,
      roll: direction * (isVertical ? 0.03 + random() * 0.035 : 0.12 + random() * 0.08)
    });
    cursor += 3.6 + random() * 0.65;
    index += 1;
  }
  return events;
}

function advanceTracking(axis: TrackingAxis, target: number, delta: number, response: number, stability: number): void {
  const angularFrequency = 5 + Math.max(0, Math.min(1, response)) * 8;
  const dampingRatio = 0.72 + Math.max(0, Math.min(1, stability)) * 0.38;
  const acceleration = (target - axis.value) * angularFrequency * angularFrequency
    - 2 * dampingRatio * angularFrequency * axis.velocity;
  axis.velocity += acceleration * delta;
  axis.value += axis.velocity * delta;
}

function advanceRateLimited(axis: TrackingAxis, target: number, delta: number, maximumSpeed: number): void {
  const maximumStep = Math.max(0, maximumSpeed) * delta;
  const step = Math.max(-maximumStep, Math.min(maximumStep, target - axis.value));
  axis.velocity = step / delta;
  axis.value += step;
}

function blinkValue(time: number, seed: number): number {
  const random = mulberry32(seed ^ 0x9e3779b9);
  let cursor = 2 + random() * 2.5;
  while (cursor < time + 0.25) {
    const duration = 0.12 + random() * 0.06;
    if (time >= cursor && time <= cursor + duration) {
      const phase = (time - cursor) / duration;
      return phase < 0.45 ? smoothstep(phase / 0.45) : 1 - smoothstep((phase - 0.45) / 0.55);
    }
    cursor += 3.5 + random() * 3.5;
  }
  return 0;
}

function mouthValue(time: number, seed: number): number {
  const random = mulberry32(seed ^ 0x6a09e667);
  let cursor = 1.45 + random() * 0.85;
  while (cursor <= time + 0.4) {
    const syllableCount = 4 + Math.floor(random() * 4);
    let syllableStart = 0;
    for (let index = 0; index < syllableCount; index += 1) {
      const duration = 0.3 + random() * 0.12;
      const gap = 0.045 + random() * 0.065;
      const peak = 0.48 + random() * 0.52;
      const local = time - cursor - syllableStart;
      if (local >= 0 && local <= duration) {
        const phase = local / duration;
        return peak * (phase < 0.46 ? smoothstep(phase / 0.46) : 1 - smoothstep((phase - 0.46) / 0.54));
      }
      syllableStart += duration + gap;
    }
    cursor += syllableStart + 3.2 + random() * 2.4;
  }
  return 0;
}

function earTwitchValue(time: number, seed: number, side: "left" | "right"): { x: number; y: number } {
  const random = mulberry32(seed ^ (side === "left" ? 0x3c6ef372 : 0xa54ff53a));
  let cursor = 1.35 + random() * 1.55;
  while (cursor < time + 0.8) {
    const flapDuration = 0.22 + random() * 0.055;
    const flapCount = 3 + Math.floor(random() * 2);
    const amplitude = 0.016 + random() * 0.004;
    const asymmetry = (random() < 0.5 ? -1 : 1) * (0.0014 + random() * 0.0011);
    const local = time - cursor;
    const eventDuration = flapDuration * flapCount;
    if (local >= 0 && local <= eventDuration) {
      const flapIndex = Math.min(flapCount - 1, Math.floor(local / flapDuration));
      const flapPhase = (local - flapIndex * flapDuration) / flapDuration;
      const lift = perkEnvelope(flapPhase) * (1 - flapIndex * 0.055);
      return { x: asymmetry * lift, y: -amplitude * lift };
    }
    cursor += eventDuration + 4.8 + random() * 4.2;
  }
  return { x: 0, y: 0 };
}

export class CalmMotionController {
  readonly project: PuppetLoomProject;
  readonly events: MotionEvent[];
  private lastTime = 0;
  private lastBodyPitch = 0;
  private lastBodyRoll = 0;
  private readonly hasEarControls: boolean;
  private readonly trackedYaw: TrackingAxis = { value: 0, velocity: 0 };
  private readonly trackedPitch: TrackingAxis = { value: 0, velocity: 0 };
  private readonly trackedRoll: TrackingAxis = { value: 0, velocity: 0 };
  private readonly trackedBody: TrackingAxis = { value: 0, velocity: 0 };
  private readonly trackedBodyPitch: TrackingAxis = { value: 0, velocity: 0 };
  private readonly trackedBodyRoll: TrackingAxis = { value: 0, velocity: 0 };
  private readonly trackedLookX: TrackingAxis = { value: 0, velocity: 0 };
  private readonly trackedLookY: TrackingAxis = { value: 0, velocity: 0 };
  private readonly trackedLookStrength: TrackingAxis = { value: 0, velocity: 0 };
  private readonly trackedEarLeftX: TrackingAxis = { value: 0, velocity: 0 };
  private readonly trackedEarLeftY: TrackingAxis = { value: 0, velocity: 0 };
  private readonly trackedEarRightX: TrackingAxis = { value: 0, velocity: 0 };
  private readonly trackedEarRightY: TrackingAxis = { value: 0, velocity: 0 };
  private readonly hair: HairMotion;
  private readonly headwear = new SegmentedSpringChain({ segments: 3, stiffness: 36, damping: 11.4, propagation: 1.04, maxDisplacement: 0.045 });
  private readonly topCloth = new SegmentedSpringChain({ segments: 3, stiffness: 24, damping: 8.6, propagation: 1.06, maxDisplacement: 0.055 });
  private readonly skirt = new SegmentedSpringChain({ segments: 4, stiffness: 18, damping: 7, propagation: 1.09, maxDisplacement: 0.09 });
  private readonly tail = new SegmentedSpringChain({ segments: 5, stiffness: 18, damping: 6.8, propagation: 1.09, maxDisplacement: 0.11 });
  private readonly accessory = new SegmentedSpringChain({ segments: 4, stiffness: 11, damping: 4.9, propagation: 1.1, maxDisplacement: 0.09 });

  private readonly capture = new CaptureController();
  private readonly modelPhysics: ModelPhysicsController;
  private renderSecondary: SecondaryMotionState | undefined;
  private readonly secondaryTunings = new Map<SecondaryMotionPart, MotionTuning>();

  constructor(project: PuppetLoomProject) {
    this.project = project;
    this.hasEarControls = project.model?.parameters?.some(p=>p.semantic==="ear-x" || p.semantic==="ear-y") ?? false;
    this.events = makeEvents(project.runtime.seed);
    this.modelPhysics = new ModelPhysicsController(project);
    this.hair = new HairMotion(project);
    for (const part of ["headwear", "ears", "topCloth", "skirt", "tail", "accessory"] satisfies SecondaryMotionPart[]) {
      this.secondaryTunings.set(part, { amplitude: 1, response: 0.5, stability: 0.5, ...(project.runtime.secondaryMotionTuning?.[part] ?? {}) });
    }

  }

  reset(): void {
    this.lastTime = this.lastBodyPitch = this.lastBodyRoll = 0;
    this.hair.reset();
    this.capture.reset();
    for (const axis of [this.trackedYaw, this.trackedPitch, this.trackedRoll, this.trackedBody, this.trackedBodyPitch, this.trackedBodyRoll, this.trackedLookX, this.trackedLookY, this.trackedLookStrength, this.trackedEarLeftX, this.trackedEarLeftY, this.trackedEarRightX, this.trackedEarRightY]) {
      axis.value = 0;
      axis.velocity = 0;
    }
    for (const chain of [this.headwear, this.topCloth, this.skirt, this.tail, this.accessory]) chain.reset();
    this.modelPhysics.reset();
  }

  sample(timeSeconds: number, options: MotionSampleOptions = {}): MotionState {
    return this.sampleInternal(timeSeconds, options, false);
  }

  /** Hot-path sample whose secondary-chain arrays are reused by the renderer after each frame has been consumed. */
  sampleForRender(timeSeconds: number, options: MotionSampleOptions = {}): MotionState {
    return this.sampleInternal(timeSeconds, options, true);
  }

  private sampleInternal(timeSeconds: number, options: MotionSampleOptions, reuseSecondary: boolean): MotionState {
    const primaryMotion = options.primaryMotion ?? true;
    const active = primaryMotion ? this.events.find((event) => timeSeconds >= event.start - 0.42 && timeSeconds <= event.start + event.transition + event.hold + event.returnDuration) : undefined;
    const phase = (this.project.runtime.seed % 97) / 97 * Math.PI * 2;
    const microYaw = primaryMotion ? Math.sin(timeSeconds * 0.55 + phase) * 0.018 + Math.sin(timeSeconds * 0.19 + phase * 0.7) * 0.012 : 0;
    const microPitch = primaryMotion ? Math.sin(timeSeconds * 0.37 + phase * 1.3) * 0.01 : 0;
    const microRoll = primaryMotion ? Math.sin(timeSeconds * 0.29 + phase * 0.45) * 0.008 : 0;
    const tuning = this.project.runtime.motionTuning ?? { amplitude: 1, response: 0.72, stability: 0.42 };
    const delta = this.lastTime === 0 ? 1 / 60 : Math.max(1 / 240, Math.min(0.05, timeSeconds - this.lastTime));
    this.lastTime = timeSeconds;
    const runtimeControl = resolveRuntimeControl(options.runtimeControl, options.nowMs ?? Date.now());
    const controlled = (key: Parameters<typeof controlledMotionValue>[1], base: number): number => controlledMotionValue(base, key, runtimeControl);

    const recordedLookTarget = runtimeControl.motion.lookTargetStrength === undefined
      ? undefined
      : {
          x: runtimeControl.motion.lookTargetX ?? 0,
          y: runtimeControl.motion.lookTargetY ?? 0,
          strength: runtimeControl.motion.lookTargetStrength
        };
    const lookTarget = primaryMotion ? recordedLookTarget ?? options.lookTarget : undefined;
    advanceTracking(this.trackedLookX, Math.max(-1, Math.min(1, lookTarget?.x ?? 0)), delta, 1, 0.72);
    advanceTracking(this.trackedLookY, Math.max(-1, Math.min(1, lookTarget?.y ?? 0)), delta, 1, 0.72);
    advanceTracking(this.trackedLookStrength, Math.max(0, Math.min(1, lookTarget?.strength ?? 0)), delta, 1, 0.82);
    const lookStrength = Math.max(0, Math.min(1, this.trackedLookStrength.value));
    const autonomousYaw = ((active ? eventValue(active, timeSeconds, "yaw") : 0) + microYaw) * tuning.amplitude;
    const autonomousPitch = ((active ? eventValue(active, timeSeconds, "pitch") : 0) + microPitch) * tuning.amplitude;
    const autonomousRoll = ((active ? eventValue(active, timeSeconds, "roll") : 0) + microRoll) * tuning.amplitude;
    const pointerYaw = this.trackedLookX.value * 0.92 * tuning.amplitude;
    const pointerPitch = this.trackedLookY.value * 0.96 * tuning.amplitude;
    const pointerRoll = this.trackedLookX.value * 0.1 * tuning.amplitude;
    // Pointer tracking is an interactive layer, not a replacement for the
    // character's idle performance. Keeping part of the autonomous pose alive
    // prevents a stationary cursor from freezing the entire head.
    const pointerDistance = Math.max(Math.abs(this.trackedLookX.value), Math.abs(this.trackedLookY.value));
    const autonomousRetention = 1 - lookStrength * Math.min(1, 0.65 + pointerDistance * 0.35);
    const desiredYaw = controlled("headYaw", Math.max(-1, Math.min(1, autonomousYaw * autonomousRetention + (pointerYaw + microYaw * 0.2) * lookStrength)));
    const desiredPitch = controlled("headPitch", Math.max(-1, Math.min(1, autonomousPitch * autonomousRetention + (pointerPitch + microPitch * 0.18) * lookStrength)));
    const desiredRoll = controlled("headRoll", Math.max(-1, Math.min(1, autonomousRoll * autonomousRetention + (pointerRoll + microRoll * 0.24) * lookStrength)));
    const autonomousGazeX = ((active ? eventValue(active, timeSeconds, "yaw", 0.38) * 1.25 : 0) + microYaw * 0.7) * tuning.amplitude;
    const autonomousGazeY = ((active ? eventValue(active, timeSeconds, "pitch", 0.32) * 1.05 : 0) + microPitch * 0.55) * tuning.amplitude;
    const gazeTargetX = controlled("gazeX", autonomousGazeX * autonomousRetention + this.trackedLookX.value * 1.1 * tuning.amplitude * lookStrength);
    const gazeTargetY = controlled("gazeY", autonomousGazeY * autonomousRetention + this.trackedLookY.value * 0.92 * tuning.amplitude * lookStrength);

    advanceTracking(this.trackedYaw, desiredYaw, delta, tuning.response, tuning.stability);
    advanceTracking(this.trackedPitch, desiredPitch, delta, tuning.response, tuning.stability);
    advanceTracking(this.trackedRoll, desiredRoll, delta, tuning.response, tuning.stability);
    const yaw = Math.max(-1, Math.min(1, this.trackedYaw.value));
    const pitch = Math.max(-1, Math.min(1, this.trackedPitch.value));
    const roll = Math.max(-1, Math.min(1, this.trackedRoll.value));
    const gazeX = gazeTargetX - yaw * 0.55;
    const gazeY = gazeTargetY - pitch * 0.42;

    for (const [axis, target] of [
      [this.trackedBody, controlled("bodySway", yaw * 0.62)],
      [this.trackedBodyPitch, controlled("bodyPitch", pitch * 0.46)],
      [this.trackedBodyRoll, controlled("bodyRoll", roll * 0.52 + yaw * 0.16)]
    ] as const) {
      advanceRateLimited(axis, target, delta, 3);
    }

    // Authored actions, expressions and parameter overrides can turn the head
    // independently of tracking. Derive inertia from the pose that actually plays.
    const authored = { ...runtimeAuthoredState(this.project, runtimeControl) };
    const tracked = { headYaw: yaw, headPitch: pitch, headRoll: roll, bodySway: this.trackedBody.value, bodyPitch: this.trackedBodyPitch.value, bodyRoll: this.trackedBodyRoll.value };
    const capture = this.capture.advance(this.project, runtimeControl.motion, timeSeconds, tracked);
    if (capture) authored.parameters = { ...capture.parameters, ...authored.parameters };
    const parent: typeof tracked & Pick<MotionState, "parameters"> = this.project.model
      ? featureGatedMotionState(this.project, { ...neutralMotionState, ...tracked, ...authored, timeSeconds })
      : tracked;
    const dynamics = this.advanceSecondary(timeSeconds, delta, parent, reuseSecondary);
    // A live mouth source owns the six speech coordinates as a group. Otherwise
    // the active behavior can reopen a silent microphone or leave stale vowels.
    if (runtimeControl.motion.mouthOpen !== undefined && this.project.model) {
      const parameters = { ...authored.parameters };
      for (const p of this.project.model.parameters) {
        if (!p.semantic?.startsWith("mouth-") || parameters[p.id] !== undefined) continue;
        const key = p.semantic === "mouth-open" ? "mouthOpen" as const :
          ("mouth" + p.semantic.slice(6).toUpperCase()) as "mouthA" | "mouthI" | "mouthU" | "mouthE" | "mouthO";
        const base = parent.parameters?.[p.id] ?? 0;
        parameters[p.id] = runtimeControl.motion[key] === undefined ? 0 : controlled(key, base);
      }
      authored.parameters = parameters;
    }
    const blink = controlled("blink", this.project.runtime.features.blink ? blinkValue(timeSeconds, this.project.runtime.seed) : 0);
    const breathPeriod = 5.1 + ((this.project.runtime.seed % 17) / 17) * 0.7;
    const breathPhase = (timeSeconds / breathPeriod) * Math.PI * 2 - Math.PI * 0.5;
    const breath = controlled("breath", Math.max(-1, Math.min(1, Math.sin(breathPhase) * 0.86 + Math.sin(breathPhase * 0.5 + phase) * 0.1)));

    return this.modelPhysics.sample({
      headYaw: yaw,
      headPitch: pitch,
      headRoll: roll,
      bodySway: this.trackedBody.value,
      bodyPitch: this.trackedBodyPitch.value,
      bodyRoll: this.trackedBodyRoll.value,
      gazeX: this.project.runtime.features.gaze ? gazeX : 0,
      gazeY: this.project.runtime.features.gaze ? gazeY : 0,
      breath,
      ...dynamics.channels,
      ...(this.project.runtime.features.hairPhysics ? { secondary: dynamics.secondary } : {}),
      blink,
      ...(runtimeControl.motion.blinkLeft !== undefined ? { blinkLeft: controlled("blinkLeft", blink) } : {}),
      ...(runtimeControl.motion.blinkRight !== undefined ? { blinkRight: controlled("blinkRight", blink) } : {}),
      browLeft: controlled("browLeft", 0),
      browRight: controlled("browRight", 0),
      smile: controlled("smile", 0),
      cheekPuff: controlled("cheekPuff", 0),
      mouthOpen: controlled("mouthOpen", this.project.runtime.features.mouthMotion && !this.project.runtime.features.visemes ? mouthValue(timeSeconds, this.project.runtime.seed) : 0),
      mouthA: controlled("mouthA", 0),
      mouthI: controlled("mouthI", 0),
      mouthU: controlled("mouthU", 0),
      mouthE: controlled("mouthE", 0),
      mouthO: controlled("mouthO", 0),
      armLeft: controlled("armLeft", 0),
      armRight: controlled("armRight", 0),
      handLeftX: controlled("handLeftX", 0),
      handLeftY: controlled("handLeftY", 0),
      handRightX: controlled("handRightX", 0),
      handRightY: controlled("handRightY", 0),
      handLeftOpen: controlled("handLeftOpen", 0),
      handRightOpen: controlled("handRightOpen", 0),
      ...authored,
      ...(capture ? {capture:capture.pose} : {}),
      timeSeconds
    }, timeSeconds);
  }

  /** Evaluate only secondary motion from a resolved pose, e.g. a host tracking input. */
  advanceSecondary(timeSeconds: number, delta: number,
    parent: Pick<MotionState,"headYaw"|"headPitch"|"headRoll"|"bodySway"|"bodyPitch"|"bodyRoll">, reuseSecondary = true) {
    const phase = (this.project.runtime.seed % 97) / 97 * Math.PI * 2;
    const bodyVertical = Math.max(-3, Math.min(3, ((parent.bodyPitch ?? 0) - this.lastBodyPitch) / delta));
    const rollSpeed = Math.max(-3, Math.min(3, (parent.bodyRoll - this.lastBodyRoll) / delta));
    this.lastBodyPitch = parent.bodyPitch ?? 0;
    this.lastBodyRoll = parent.bodyRoll;
    const { headVelocity, pitchVelocity, rollVelocity, bodyVelocity, hairLateral, hairVertical } = this.hair.advance(timeSeconds, delta, parent);
    const headwearWobble = Math.sin(timeSeconds * 0.39 + phase * 1.73) * 0.055;
    const earLeftTwitch = earTwitchValue(timeSeconds, this.project.runtime.seed, "left");
    const earRightTwitch = earTwitchValue(timeSeconds, this.project.runtime.seed, "right");
    const clothWind = Math.sin(timeSeconds * 0.36 + phase * 1.09) * 0.19;
    const tailWind = Math.sin(timeSeconds * 0.27 + phase * 1.87) * 0.14 + Math.sin(timeSeconds * 0.62 + phase * 0.52) * 0.05;
    const accessoryWind = Math.sin(timeSeconds * 0.66 + phase * 1.31) * 0.09;
    advanceChain(this.headwear,
      -(headVelocity * 0.4 + bodyVelocity * 0.6 + rollVelocity * 0.28) * 0.01 + headwearWobble * 0.24,
      -(pitchVelocity * 0.4 + bodyVertical * 0.6) * 0.006,
      delta,
      this.secondaryTunings.get("headwear")!
    );
    const bodyLateral = bodyVelocity + rollSpeed * 0.35;
    advanceChain(this.topCloth, -bodyLateral * 0.021 + clothWind * 0.032, -bodyVertical * 0.008, delta, this.secondaryTunings.get("topCloth")!);
    const skirtSway = Math.sin(timeSeconds * 0.95 + phase * 0.74) * 0.25 + Math.sin(timeSeconds * 1.65 + phase * 0.29) * 0.07;
    const supportedSkirt = this.project.layers?.some((layer) => layer.role === "bottomWear" && layer.garmentStructure === "supported") ?? false;
    advanceChain(
      this.skirt,
      -bodyLateral * (supportedSkirt ? 0.032 : 0.031) + skirtSway * (supportedSkirt ? 0.085 : 0.115),
      -bodyVertical * (supportedSkirt ? 0.007 : 0.008),
      delta,
      this.secondaryTunings.get("skirt")!
    );
    const tailSwing = Math.sin(timeSeconds * 1.35 + phase * 0.76) * 0.056 + Math.sin(timeSeconds * 0.63 + phase * 1.32) * 0.012;
    advanceChain(this.tail, -bodyLateral * 0.01 + tailWind * 0.008, -bodyVertical * 0.015 + tailSwing, delta, this.secondaryTunings.get("tail")!);
    advanceChain(this.accessory, -hairLateral * 0.023 + accessoryWind * 0.028, -hairVertical * 0.014 + Math.sin(timeSeconds * 0.51 + phase * 1.61) * 0.008, delta, this.secondaryTunings.get("accessory")!);
    const configuredEarTuning = this.project.runtime.secondaryMotionTuning?.ears;
    if (configuredEarTuning) {
      const earTuning = this.secondaryTunings.get("ears")!;
      advanceTracking(this.trackedEarLeftX, earLeftTwitch.x * earTuning.amplitude, delta, earTuning.response, earTuning.stability);
      advanceTracking(this.trackedEarLeftY, earLeftTwitch.y * earTuning.amplitude, delta, earTuning.response, earTuning.stability);
      advanceTracking(this.trackedEarRightX, earRightTwitch.x * earTuning.amplitude, delta, earTuning.response, earTuning.stability);
      advanceTracking(this.trackedEarRightY, earRightTwitch.y * earTuning.amplitude, delta, earTuning.response, earTuning.stability);
    } else {
      this.trackedEarLeftX.value = earLeftTwitch.x;
      this.trackedEarLeftY.value = earLeftTwitch.y;
      this.trackedEarRightX.value = earRightTwitch.x;
      this.trackedEarRightY.value = earRightTwitch.y;
      this.trackedEarLeftX.velocity = this.trackedEarLeftY.velocity = 0;
      this.trackedEarRightX.velocity = this.trackedEarRightY.velocity = 0;
    }

    const reusable = reuseSecondary ? this.renderSecondary : undefined;
    const secondary: SecondaryMotionState = {
      ...this.hair.sample(reusable),
      headwear: this.headwear.sample(reusable?.headwear),
      topCloth: this.topCloth.sample(reusable?.topCloth),
      skirt: this.skirt.sample(reusable?.skirt),
      tail: this.tail.sample(reusable?.tail),
      accessory: this.accessory.sample(reusable?.accessory)
    };
    if (reuseSecondary) this.renderSecondary = secondary;
    const tip = (values: number[]): number => values.at(-1) ?? 0;
    const pairTip = (left: number[], right: number[]): number => (tip(left) + tip(right)) * 0.5;

    return {secondary, channels: {
      hairX: this.project.runtime.features.hairPhysics ? pairTip(secondary.frontHairLeft.x, secondary.frontHairRight.x) : 0,
      hairY: this.project.runtime.features.hairPhysics ? pairTip(secondary.frontHairLeft.y, secondary.frontHairRight.y) : 0,
      ahogeX: this.project.runtime.features.hairPhysics ? tip(secondary.ahoge.x) : 0,
      ahogeY: this.project.runtime.features.hairPhysics ? tip(secondary.ahoge.y) : 0,
      backHairX: this.project.runtime.features.hairPhysics ? pairTip(secondary.backHairLeft.x, secondary.backHairRight.x) : 0,
      backHairY: this.project.runtime.features.hairPhysics ? pairTip(secondary.backHairLeft.y, secondary.backHairRight.y) : 0,
      headwearX: this.project.runtime.features.hairPhysics ? tip(secondary.headwear.x) : 0,
      headwearY: this.project.runtime.features.hairPhysics ? tip(secondary.headwear.y) : 0,
      earX: !this.hasEarControls && this.project.runtime.features.hairPhysics ? (this.trackedEarLeftX.value + this.trackedEarRightX.value) * 0.5 : 0,
      earY: !this.hasEarControls && this.project.runtime.features.hairPhysics ? (this.trackedEarLeftY.value + this.trackedEarRightY.value) * 0.5 : 0,
      earLeftX: this.project.runtime.features.hairPhysics ? this.trackedEarLeftX.value : 0,
      earLeftY: this.project.runtime.features.hairPhysics ? this.trackedEarLeftY.value : 0,
      earRightX: this.project.runtime.features.hairPhysics ? this.trackedEarRightX.value : 0,
      earRightY: this.project.runtime.features.hairPhysics ? this.trackedEarRightY.value : 0,
      clothX: this.project.runtime.features.hairPhysics ? tip(secondary.skirt.x) : 0,
      clothY: this.project.runtime.features.hairPhysics ? tip(secondary.skirt.y) : 0,
      tailX: this.project.runtime.features.hairPhysics ? tip(secondary.tail.x) : 0,
      tailY: this.project.runtime.features.hairPhysics ? tip(secondary.tail.y) : 0,
      accessoryX: this.project.runtime.features.hairPhysics ? tip(secondary.accessory.x) : 0,
      accessoryY: this.project.runtime.features.hairPhysics ? tip(secondary.accessory.y) : 0,
    }};
  }
}
