import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Command } from "commander";
import {
  loadCalibration, loadCalibrationDraft, loadProject, PuppetLoomError, saveAuthoringPatch,
  validateSpeech, withSpeech, speechWindows, type AuthoringPatch, type SpeechAnalysis, type SpeechReplacement
} from "@puppetloom/core";
import { print, run } from "../cli-support.js";

interface Options {
  audio?: string; cues?: string; out?: string; python: string; ffmpeg: string; modelDir?: string;
  project?: string; behavior?: string; apply?: boolean; offset: string; json?: boolean;
  replace: SpeechReplacement;
}

async function analyze(options: Options): Promise<SpeechAnalysis> {
  if (!!options.audio === !!options.cues) throw new PuppetLoomError("INVALID_INPUT", "请选择 --audio 或 --cues 其中一项。");
  if (options.cues) return JSON.parse(await readFile(resolve(options.cues), "utf8"));
  if (!options.modelDir) throw new PuppetLoomError("INVALID_INPUT", "请设置 --model-dir 或 PUPPETLOOM_SPEECH_MODELS。");
  const script = fileURLToPath(new URL("../../../../scripts/recognize-phonemes.py", import.meta.url));
  const result = await promisify(execFile)(options.python, ["-X", "utf8", "-B", script,
    "--audio", resolve(options.audio!), "--model-dir", resolve(options.modelDir), "--ffmpeg", options.ffmpeg],
    { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(result.stdout);
}

export function registerLipSync(author: Command) {
  author.command("lip-sync")
    .description("本地分析人声和音素，预览口型轨道或作为修订写入指定动作")
    .option("--audio <media>", "含原声的视频或音频")
    .option("--model-dir <directory>", "本地 Silero 与 Wav2Vec2 音素模型目录", process.env.PUPPETLOOM_SPEECH_MODELS)
    .option("--python <executable>", "安装 numpy、onnxruntime 的 Python", process.env.PUPPETLOOM_PYTHON ?? "python")
    .option("--ffmpeg <executable>", "解码器路径", process.env.PUPPETLOOM_FFMPEG ?? "ffmpeg")
    .option("--cues <json>", "复用已有音素分析，跳过模型推理")
    .option("--out <json>", "保存可复用的分析结果")
    .option("--project <project-dir>", "目标项目")
    .option("--behavior <id>", "保留已有动作并更新口型，或新建同名动作")
    .option("--replace <mode>", "speech 仅覆盖对白，all 替换整段口型", "speech")
    .option("--offset <seconds>", "语音在动作内的起点，负数裁掉开头", "0")
    .option("--apply", "写入新修订，默认仅分析和预览")
    .option("--json", "输出 JSON")
    .action(async (options: Options) => {
      await run(async () => {
        const offset = Number(options.offset);
        if (!["all", "speech"].includes(options.replace)) throw new PuppetLoomError("INVALID_INPUT", "--replace 仅支持 speech 或 all。");
        if (!Number.isFinite(offset) || (!!options.project !== !!options.behavior) || (options.apply && !options.project))
          throw new PuppetLoomError("INVALID_INPUT", "需要有效的时间偏移。写入时请同时指定项目和动作。");
        const analysis = await analyze(options);
        validateSpeech(analysis);
        if (options.out) await writeFile(resolve(options.out), JSON.stringify(analysis), { flag: "wx" });
        const summary = { engine: analysis.engine ?? "cues", duration: analysis.duration, cues: analysis.cues,
          annotatedCues: analysis.cues.filter(c => c.viseme).length,
          ...(options.out ? { output: resolve(options.out) } : {}) };
        if (!options.project || !options.behavior) return print({ ok: true, ...summary }, options);
        const directory = resolve(options.project);
        const calibration = await loadCalibration(directory);
        const project = await loadProject(directory);
        const existing = project.model.behaviors.find(b => b.id === options.behavior);
        const target = existing ?? { id: options.behavior, name: options.behavior, duration: analysis.duration + offset, tracks: [], loop: false };
        const audible = analysis.cues.filter(c => c.end + offset > 0 && c.start + offset < target.duration);
        const windows = speechWindows(analysis, target.duration, offset);
        if (!windows.length) throw new PuppetLoomError("INVALID_INPUT", "目标时段没有可用音素，保留原动作。");
        const behavior = withSpeech(project, target, analysis, offset, options.replace);
        const preview = [...audible].sort((a, b) => b.end - b.start - (a.end - a.start)).slice(0, 4);
        const patch: AuthoringPatch = { version: 1, baseRevision: calibration.revision,
          label: "语音口型 · " + behavior.name, operations: [{ op: "upsert-behavior", behavior }],
          previews: preview.map((c, i) => ({ id: "speech-" + i, label: c.phone,
            behavior: { id: behavior.id, timeSeconds: Math.max(0, Math.min(behavior.duration, offset + (c.start + c.end) / 2)) } })) };
        const report = { ok: true, ...summary, behavior: behavior.id, created: !existing, offset,
          replace: options.replace, speechWindows: windows, transitionSeconds: existing && options.replace === "speech" ? .08 : 0,
          baseRevision: calibration.revision, durationClipped: offset < 0 || offset + analysis.duration > behavior.duration,
          tracks: behavior.tracks.filter(t => t.target.kind === "parameter" &&
            project.model.parameters.some(p => p.id === t.target.id && p.semantic?.startsWith("mouth-")))
            .map(t => ({ id: t.target.id, samples: t.keyframes.length, max: t.keyframes.reduce((m, k) => Math.max(m, k.value), 0) })) };
        if (!options.apply) return print({ ...report, applied: false }, options);
        if (await loadCalibrationDraft(directory)) throw new PuppetLoomError("REVISION_CONFLICT", "请先处理当前草稿。");
        const saved = await saveAuthoringPatch(directory, patch);
        print({ ...report, applied: true, revision: saved.calibration.revision, sessionPath: saved.sessionPath }, options);
      }, options);
    });
}
