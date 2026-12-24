import type { Command } from "commander";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadProjectRevision, loadProjectTextureSources, measureLayerVisibility, neutralMotionState,
  PuppetLoomError, reviewAction, visibilityStripPng } from "@puppetloom/core";
import { diagnoseRig } from "../../../../scripts/lib/rig-probe.mjs";
import { print, run } from "../cli-support.js";

export function registerDiagnostics(program: Command) {
  const root = program.command("diagnose").description("检查已保存动作、跟随、遮挡和局部纹理覆盖");
  for (const mode of ["action", "visibility"] as const) {
    const cmd = root.command(mode).requiredOption("--project <dir>", "规范项目目录")
      .requiredOption("--revision <number>", "校准修订").option("--json", "输出 JSON");
    if (mode === "action") cmd.description("按 60 Hz 回放动作，列出主动轨道、自动输出和被接管的输出")
      .requiredOption("--behavior <id>", "已有动作 ID");
    else cmd.description("定位遮住目标图层的前景，支持已保存动作和中立姿态")
      .requiredOption("--layer <id>", "目标图层 ID")
      .requiredOption("--rect <region>", "原画布像素 x,y,width,height")
      .option("--behavior <id>", "已有动作 ID，与 --at 一起使用")
      .option("--at <seconds>", "从动作起点连续计算至该秒")
      .option("--png <name>", "输出单层、合成和隐藏该层的同位置三联图");
    cmd.action(async (opt: { project:string; revision:string; behavior?:string; at?:string;
      rect?:string; layer?:string; png?:string; json?:boolean }) => run(async () => {
      const revision = Number(opt.revision);
      if (!/^\d+$/.test(opt.revision) || !Number.isSafeInteger(revision))
        throw new PuppetLoomError("INVALID_INPUT", "修订号必须是非负整数。");
      const project = await loadProjectRevision(opt.project, revision);
      if (mode === "action") return print({ ok:true, revision, ...reviewAction(project, opt.behavior!).report }, opt);
      if (!!opt.behavior !== (opt.at !== undefined) || opt.at?.trim() === "")
        throw new PuppetLoomError("INVALID_INPUT", "--behavior 和 --at 需要同时提供。");
      if (opt.png !== undefined && !/^[\p{L}\d_-][\p{L}\d_.-]*\.png$/iu.test(opt.png))
        throw new PuppetLoomError("INVALID_INPUT", "请指定不带目录的新 PNG 文件名。");
      if (!/^\d+,\d+,\d+,\d+$/.test(opt.rect!)) throw new PuppetLoomError("INVALID_INPUT", "请指定原画布选区 x,y,width,height。");
      const [x,y,width,height] = opt.rect!.split(",").map(Number) as [number, number, number, number];
      const pose = opt.behavior ? reviewAction(project, opt.behavior, Number(opt.at)).pose : neutralMotionState;
      const result = measureLayerVisibility(project, await loadProjectTextureSources(opt.project, project),
        pose, opt.layer!, {x,y,width,height});
      const output = opt.png && resolve(opt.project, "reports", opt.png);
      if (output) {
        await mkdir(resolve(opt.project, "reports"), {recursive:true});
        await writeFile(output, await visibilityStripPng(result), { flag: "wx" });
      }
      print({ ok:true, revision, behavior:opt.behavior ?? null, at:opt.at === undefined ? null : Number(opt.at),
        ...result.measurement, output }, opt);
    }, opt));
  }
  for (const mode of ["motion", "coverage"] as const) {
    const cmd = root.command(mode).requiredOption("--project <dir>", "规范项目目录")
      .requiredOption("--layer <id>", "目标图层 ID").option("--json", "输出 JSON");
    if (mode === "motion") cmd.description("固定输入和时间步，对照两版实际形变和物理响应")
      .requiredOption("--from <revision>", "基线版本").requiredOption("--to <revision>", "候选版本")
      .requiredOption("--clip <name>", "blink、turn、tilt、stop、speech 或连续 28 秒 full")
      .option("--anchors <uv>", "固定端与自由端的纹理坐标 u,v,u,v")
      .option("--mute-output <id>", "同帧对照指定输出，柔性轴去掉滞后，其它通道置回默认值")
      .option("--contact <spec>", "接触点 UV 与原画布的水平地面像素高度 u,v,y")
      .option("--seam <spec>", "另一层 ID,x或y,原画布像素坐标")
      .option("--frame <index>", "查看第几帧，从零开始").option("--png <name>", "指定帧并排图，新文件名")
      .option("--video <name>", "并排正常速度回放，新 MP4 文件名").option("--ffmpeg <file>", "视频编码工具");
    else cmd.description("检查实际图层纹理有色区域对应的 UV 三角形")
      .requiredOption("--revision <number>", "校准修订").requiredOption("--rect <region>", "局部纹理整数像素 x,y,width,height")
      .option("--alpha <threshold>", "Alpha 下限，1..255").option("--png <name>", "用粉红色标出缺失区域，新 PNG 文件名");
    cmd.action(async (options: Record<string,string> & { json?: boolean }) => run(async () => {
      const args = Object.entries(options).filter(([key]) => key !== "json").map(([key,value]) =>
        "--" + (key === "muteOutput" ? "mute-output" : key) + "=" + value);
      print(await diagnoseRig([mode, ...args]), options);
    }, options));
  }
}
