import type { BehaviorTrack, ModelBehavior, PuppetLoomProject } from "./types.js";
import { trackValue } from "./model.js";

export interface PhoneCue {
  phone: string;
  /** Optional artist annotation. Keep the recognizer's phone intact. */
  viseme?: "a" | "i" | "u" | "e" | "o" | "closed";
  start: number;
  end: number;
  peak?: number;
  confidence?: number;
  labialTransition?: boolean;
}
export interface SpeechAnalysis {
  duration: number;
  cues: PhoneCue[];
  energies?: [number, number][];
  engine?: string;
}
export const speechChannels = ["mouth-open", "mouth-a", "mouth-i", "mouth-u", "mouth-e", "mouth-o"] as const;
export type SpeechReplacement = "speech" | "all";
const silence = /^(sil|pau|sp|rest|pause|silence)$/i;
type Shape = [number, number, number, number, number, number];
const rest: Shape = [0, 0, 0, 0, 0, 0];
const clamp = (x: number) => Math.max(0, Math.min(1, x));

/** Anatomical opening and independent shape coordinates. A rounded vowel can be quiet. */
export function phoneShape(phone: string): Shape {
  const p = phone.toLowerCase().normalize("NFD").replace(/[\p{M}ːˈˌʲʰ.:0-9]/gu, "");
  if (silence.test(p) || /^(closed|[mbp])$/.test(p)) return [...rest];
  if (/^(ch|sh|zh|ts|tʃ|tɕ|dʒ|dʑ|[ʃʒɕʑsztdθð])/.test(p)) return [.13, 0, .43, .08, 0, 0];
  if (/^[fvβɸʋ]/.test(p)) return [.09, 0, .18, 0, 0, 0];
  if (/^[nɲŋɴɳlɭɹɾr]/.test(p)) return [.19, 0, .32, 0, .08, 0];
  if (/^[kgɡqhxʔ]/.test(p)) return [.19, 0, 0, 0, 0, 0];
  if (/^[aɑɐæʌ]/.test(p)) return [.94, 1, 0, 0, 0, 0];
  if (/^[iɪɨj]/.test(p)) return [.29, 0, 1, 0, 0, 0];
  if (/^[wuʊɯʉy]/.test(p)) return [.32, 0, 0, 1, 0, 0];
  if (/^[eɛɜøœ]/.test(p)) return [.51, 0, .08, 0, .92, 0];
  if (/^[oɔɒɵ]/.test(p)) return [.57, 0, 0, 0, 0, 1];
  return [.35, .12, 0, 0, .15, 0];
}

export function validateSpeech(analysis: SpeechAnalysis): void {
  if (!analysis || !Number.isFinite(analysis.duration) || analysis.duration <= 0 || analysis.duration > 3600 ||
      !Array.isArray(analysis.cues)) throw new Error("音频分析需要有效的时长和音素数组。");
  let end = 0;
  for (const cue of analysis.cues) {
    if (!cue || typeof cue.phone !== "string" || !cue.phone.trim() || !Number.isFinite(cue.start) ||
        !Number.isFinite(cue.end) || cue.start < end || cue.end <= cue.start || cue.end > analysis.duration + .00001 ||
        (cue.viseme !== undefined && !["a","i","u","e","o","closed"].includes(cue.viseme)) ||
        (cue.confidence !== undefined && !(cue.confidence >= 0 && cue.confidence <= 1)))
      throw new Error("音素必须按时间排列、互不重叠且在音频范围内。");
    end = cue.end;
  }
  let last = -1;
  for (const [time, amplitude] of analysis.energies ?? []) {
    if (!Number.isFinite(time) || !Number.isFinite(amplitude) || time <= last || time < 0 || time > analysis.duration || amplitude < 0)
      throw new Error("声音能量时间序列无效。");
    last = time;
  }
}

interface Segment { start: number; end: number; shape: Shape }
function segments(cues: PhoneCue[]): Segment[] {
  const sequence: Segment[] = [];
  for (const cue of cues) {
    let { start } = cue;
    const { end } = cue;
    const phone = cue.viseme ?? cue.phone.trim();
    const previous = sequence.at(-1);
    // Weak competing labials can round the lips between vowels, never force a closure.
    if (cue.labialTransition && previous && previous.shape[0] >= .27 && phoneShape(phone)[0] > .45 &&
        Math.abs(previous.end - start) < .005 && previous.end - previous.start > .05) {
      previous.end -= .034;
      start += Math.min(.008, (end - start) * .2);
      sequence.push({ start: previous.end, end: start, shape: [.34, 0, 0, .67, 0, 0] });
    }
    const vowels = phoneShape(phone)[0] === 0 ? null : phone.toLowerCase().match(/[aɑiɪeɛouʊɔæɑɒɯə]/gu);
    if (vowels && vowels.length > 1 && end - start > .08) {
      vowels.forEach((v, i) => sequence.push({ start: start + (end - start) * i / vowels.length,
        end: start + (end - start) * (i + 1) / vowels.length, shape: phoneShape(v) }));
    } else sequence.push({ start, end, shape: phoneShape(phone) });
  }
  // The lips can prepare the next vowel during a velar stop. Keep the
  // jaw independent and avoid smearing across silence or a bilabial seal.
  for (const [i, item] of sequence.entries()) {
    const next = sequence[i + 1];
    if (!next || next.start - item.end > .01 || item.end - item.start > .16) continue;
    if (item.shape[0] === .19 && item.shape.slice(1).every(v => v === 0) && next.shape[0] > .25) {
      for (let j = 1; j < item.shape.length; j++) item.shape[j] = .78 * next.shape[j]!;
      item.shape[0] += .25 * (next.shape[0] - item.shape[0]);
    }
  }
  return sequence;
}

/** Bake at 100 Hz. A compact, anticipatory kernel avoids frame-rate-dependent smoothing.
 * Preserve complete closures, shorten consonants and follow the actual decay of long vowels. */
export function speechFrames(analysis: SpeechAnalysis, duration = analysis.duration, offset = 0) {
  validateSpeech(analysis);
  if (!Number.isFinite(offset) || !Number.isFinite(duration) || duration <= 0 || duration > 3600) throw new Error("时间范围无效。");
  const sequence = segments(analysis.cues);
  const energies = new Map(analysis.energies?.map(([time, level]) => [Math.round(time * 100), level]));
  const results: { time: number; shape: Shape }[] = [];
  let cursor = 0;
  for (let tick = 0; tick <= Math.ceil(duration * 100); tick++) {
    const time = Math.min(duration, tick / 100), t = time - offset;
    while (cursor < sequence.length && sequence[cursor]!.end <= t - .09) cursor++;
    const shape: Shape = [...rest];
    let weight = 0;
    let index = cursor;
    for (let step = -7; step <= 8; step++) {
      const x = t + step * .01;
      while (index < sequence.length && sequence[index]!.end <= x) index++;
      const cue = sequence[index];
      const w = Math.exp(-.5 * ((step - 1.5) / 2.35) ** 2);
      weight += w;
      if (!cue || x < cue.start) continue;
      for (let channel = 0; channel < shape.length; channel++) shape[channel]! += w * cue.shape[channel]!;
    }
    for (let j = 0; j < shape.length; j++) shape[j]! /= weight;
    let center = sequence[cursor];
    for (let i = cursor; center && center.end <= t; ) center = sequence[++i];
    if (center && center.start > t) center = undefined;
    if (center && center.shape[0] === 0) {
      const depth = clamp(Math.min(t - center.start, center.end - t) / Math.min(.018, (center.end - center.start) * .35));
      for (let j = 0; j < shape.length; j++) shape[j]! *= 1 - depth;
    }
    if (energies.size && shape[0] > 0) {
      const n = Math.round(t * 100);
      let peak = 0, mean = 0;
      for (let k = -24; k <= 10; k++) {
        const e = energies.get(n + k) ?? 0;
        peak = Math.max(peak, e);
        if (k >= -2 && k <= 2) mean += e * .2;
      }
      if (peak > 0) shape[0] *= .23 + .77 * Math.sqrt(clamp(mean / (.88 * peak)));
    }
    results.push({ time, shape: shape.map(value => Math.round(clamp(value) * 10000) / 10000) as Shape });
  }
  return results;
}

/** Keep the old performance outside the spoken phrases. Bridge short consonant
 * gaps so a smile cannot flash through between syllables or over a lip seal. */
export function speechWindows(analysis: SpeechAnalysis, duration: number, offset = 0) {
  const windows: { start: number; end: number }[] = [];
  for (const cue of analysis.cues) {
    if (!cue.viseme && silence.test(cue.phone.trim())) continue;
    const start = Math.max(0, cue.start + offset), end = Math.min(duration, cue.end + offset);
    if (end <= start) continue;
    const last = windows.at(-1);
    if (last && start - last.end <= .24) last.end = end;
    else windows.push({ start, end });
  }
  return windows;
}

function spliceSpeech(old: BehaviorTrack, next: BehaviorTrack, windows: ReturnType<typeof speechWindows>, duration: number) {
  // Only re-sample original spans cut by a blend boundary. Preserve old
  // sub-frame events and avoid changing easing on untouched spans.
  const times = new Set(old.keyframes.map(key => key.time));
  const rounded = (time: number) => Math.round(time * 1e9) / 1e9;
  const guards = windows.map(w => ({ ...w, left: Math.max(0, rounded(w.start - .08)),
    right: Math.min(duration, rounded(w.end + .08)) }));
  const split = new Set<number>();
  function sampleBetween(start: number, end: number) {
    for (let n = Math.ceil(start * 100); n / 100 < end; n++) {
      if (n / 100 > start) times.add(n / 100);
    }
  }
  let boundary = 0;
  for (const g of guards) {
    for (const time of [g.left, g.start, g.end, g.right]) times.add(time);
    sampleBetween(g.left, g.right);
    for (const time of [g.left, g.right]) {
      while (boundary < old.keyframes.length && old.keyframes[boundary]!.time < time) boundary++;
      const left = old.keyframes[boundary - 1], right = old.keyframes[boundary];
      if (left && right && time < right.time && !split.has(boundary) && (right.easing ?? "smoothstep") === "smoothstep") {
        split.add(boundary);
        sampleBetween(left.time, right.time);
      }
    }
  }
  let idx = 0, span = 0;
  const keys: BehaviorTrack["keyframes"] = [];
  for (const time of [...times].sort((a,b) => a-b)) {
    while (idx < guards.length && time > guards[idx]!.right) idx++;
    const g = guards[idx];
    while (span < old.keyframes.length && old.keyframes[span]!.time < time) span++;
    const key = old.keyframes[span];
    if (!g || time < g.left) {
      keys.push(key?.time === time && !split.has(span) ? key : { time, value: trackValue(old, time), easing: "linear" });
      continue;
    }
    if (time === g.left && time < g.start) {
      // Easing belongs to the incoming span, including a key exactly on the edge.
      keys.push(key?.time === time && !split.has(span) ? key :
        { time, value: trackValue(old, time), easing: key?.easing === "hold" ? "hold" : "linear" });
      continue;
    }
    const t = clamp(1 - Math.max(g.start - time, time - g.end, 0) / .08);
    const weight = t*t*(3-2*t);
    const value = (1-weight)*trackValue(old,time) + weight*trackValue(next,time);
    keys.push({ time, value, easing: "linear" });
  }
  return { ...next, keyframes: keys };
}

/** Update only semantic mouth tracks. Preserve expression tracks, timing, and non-mouth keys. */
export function withSpeech(project: PuppetLoomProject, behavior: ModelBehavior, analysis: SpeechAnalysis, offset = 0,
  replace: SpeechReplacement = "speech"): ModelBehavior {
  if (!project.runtime.features.mouthMotion) throw new Error("项目缺少有效的张闭口绑定。");
  const frames = speechFrames(analysis, behavior.duration, offset);
  const windows = speechWindows(analysis, behavior.duration, offset);
  if (!windows.length) return behavior;
  const ids = speechChannels.map((semantic, channel) => channel && !project.runtime.features.visemes
    ? undefined : project.model.parameters.find(p => p.semantic === semantic)?.id);
  if (!ids[0]) throw new Error("缺少 mouth-open 参数。");
  const tracks = behavior.tracks.filter(t => t.target.kind !== "parameter" || !ids.includes(t.target.id));
  const articulated = project.layers.some(l => l.mouthPart === "cavity");
  const binary = !articulated && !project.runtime.features.visemes && !project.layers.some(l => l.mouthVariant === "slight");
  ids.forEach((id, channel) => {
    if (!id) return;
    let open = false;
    const keyframes: BehaviorTrack["keyframes"] = [];
    for (const frame of frames) {
      let value = frame.shape[channel]!;
      if (binary) {
        open = value >= (open ? .1 : .2);
        value = Number(open);
      }
      const last = keyframes.at(-1);
      if (last && last.value === value && keyframes.at(-2)?.value === value) last.time = frame.time;
      else keyframes.push({ time: frame.time, value, easing: "linear" });
    }
    const old = behavior.tracks.find(t => t.target.kind === "parameter" && t.target.id === id);
    const next: BehaviorTrack = { target: { kind: "parameter", id }, keyframes };
    tracks.push(old && replace === "speech" ? spliceSpeech(old, next, windows, behavior.duration) : next);
  });
  return { ...behavior, tracks };
}
