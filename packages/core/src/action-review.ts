import { neutralMotionState } from "./deform.js";
import { ModelPhysicsController, secondaryOutputs } from "./model.js";
import { featureGatedMotionState } from "./render-contract.js";
import type { MotionState, PuppetLoomProject } from "./types.js";

/** Replay the saved performance with no extra idle gestures, camera or wind.
 * Keep automatic project timelines and the same solver on the whole interval. */
export function reviewAction(project: PuppetLoomProject, id: string, until?: number) {
  const model = project.model;
  const behavior = model.behaviors.find(b => b.id === id);
  if (!behavior) throw new Error("找不到指定的动作。");
  const end = until ?? behavior.duration;
  if (!Number.isFinite(end) || end < 0 || end > behavior.duration) throw new Error("采样时间超出动作范围。");
  const automatic = new Set([...secondaryOutputs(model), ...model.physics.map(p => p.outputParameterId)]);
  const active = model.behaviors.filter(b => b.autoplay || b === behavior);
  const authors = new Set(active.flatMap(b => b.tracks.flatMap(t => t.target.kind === "parameter" ? [t.target.id] :
    Object.keys(model.expressions.find(e => e.id === t.target.id)?.parameters ?? {}))));
  const parameters = model.parameters.filter(p => authors.has(p.id) || automatic.has(p.id));
  const channels = parameters.map(({ id }) => ({ id, min: Infinity, max: -Infinity,
    firstChange: null as number | null, peakTime: 0, peakDelta: 0 }));
  const physics = new ModelPhysicsController(project);
  const hz = 60, steps = Math.ceil(end * hz);
  let pose: MotionState = neutralMotionState;
  for (let frame = 0; frame <= steps; frame++) {
    const time = Math.min(frame / hz, end);
    pose = featureGatedMotionState(project, physics.sample({ ...neutralMotionState,
      behavior: { id, timeSeconds: time } }, time));
    for (const [i, channel] of channels.entries()) {
      const value = pose.parameters![channel.id]!;
      const delta = Math.abs(value - parameters[i]!.default);
      channel.min = Math.min(channel.min, value);
      channel.max = Math.max(channel.max, value);
      if (delta > 1e-5 && channel.firstChange === null) channel.firstChange = time;
      if (delta > channel.peakDelta) {
        channel.peakDelta = delta;
        channel.peakTime = time;
      }
    }
  }
  const gaze = parameters.filter(p => p.semantic === "gaze-x" || p.semantic === "gaze-y").map(p => p.id);
  const driven = channels.filter(c => !automatic.has(c.id));
  return { pose, report: {
    behavior: id, duration: behavior.duration, sampledUntil: end, hz, frames: steps + 1,
    autoplay: active.filter(b => b.autoplay).map(b => b.id),
    primary: driven,
    animatedGaze: driven.some(c => gaze.includes(c.id) && c.max - c.min > 1e-5),
    authoredOutputs: [...automatic].filter(key => authors.has(key)),
    automatic: channels.filter(c => automatic.has(c.id) && !authors.has(c.id)),
    attachments: model.partPhysics?.attachments?.length ?? 0
  }};
}
