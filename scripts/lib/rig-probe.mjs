import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, isDeepStrictEqual } from "node:util";
import { seamGap, clips, commandAt, compareFindings, containsUv, fps, inspectTriangles, measureCoverage, ranges, warmup } from "./rig-measurements.mjs";

const root = resolve(join(dirname(fileURLToPath(import.meta.url)), "../.."));
const inRepo = rel => import(pathToFileURL(join(root, rel)).href);
const usage = [
  "puppetloom diagnose motion --project DIR --layer ID --from N --to N --clip " + Object.keys(clips).join("|"),
  "  [--anchors rootU,rootV,tipU,tipV] [--mute-output PARAMETER_ID] [--frame N [--png NAME.png]]",
  "puppetloom diagnose coverage --project DIR --layer ID --revision N --rect x,y,width,height [--alpha 1..255]"
].join("\n");

function requireValue(ok, message) {
  if (!ok) throw new Error(message);
}

function integer(value, name) {
  requireValue(/^\d+$/.test(value) && Number.isSafeInteger(Number(value)), name + " 应为非负整数。");
  return Number(value);
}

function options(args) {
  const [mode, ...rest] = args;
  const fields = mode === "motion" ? ["from", "to", "clip", "anchors", "mute-output", "frame", "png", "video", "ffmpeg", "seam", "contact"]
    : mode === "coverage" ? ["revision", "rect", "alpha", "png"] : null;
  requireValue(fields, usage);
  const strings = Object.fromEntries(["project", "layer", ...fields].map(key => [key, { type: "string" }]));
  const { values, tokens } = parseArgs({ args: rest, options: strings, tokens: true });
  requireValue(tokens.length === Object.keys(values).length && values.project && values.layer, usage);
  if (mode === "motion") {
    for (const key of ["from", "to"]) values[key] = integer(values[key], key);
    requireValue(values.from !== values.to && Object.hasOwn(clips, values.clip), usage);
    if (values.video !== undefined) requireValue(/^[\p{L}\d_-][\p{L}\d_.-]*\.mp4$/iu.test(values.video), "请指定不带目录的新 MP4 文件名。");
    if (values.contact !== undefined) {
      const fields = values.contact.split(",");
      requireValue(fields.length===3 && fields.every(v=>v.trim() && Number.isFinite(+v)) && fields.slice(0,2).every(v=>+v>=0 && +v<=1),
        "接触点使用图层 UV 和原画布的水平地面高度 u,v,y。");
      values.contact = {uv:{x:+fields[0],y:+fields[1]},floorY:+fields[2]};
    }
    if (values.seam !== undefined) {
      const [id, axis, pixel, ...rest] = values.seam.split(",");
      requireValue(id && id !== values.layer && ["x","y"].includes(axis) && pixel?.trim() && Number.isFinite(+pixel) && !rest.length, "请指定相邻层 ID、固定坐标轴和原画像素位置。");
      values.seam = { id, axis, pixel: +pixel };
    }
    if (values.frame !== undefined) {
      values.frame = integer(values.frame, "frame");
      requireValue(values.frame < clips[values.clip] * fps, "帧号超出所选动作段。");
    }
    if (values.png !== undefined) requireValue(values.frame !== undefined && /^[\p{L}\d_-][\p{L}\d_.-]*\.png$/iu.test(values.png), "请指定 --frame 和不带目录的新 PNG 文件名。");
    if (values.anchors !== undefined) {
      const parts = values.anchors.split(",");
      requireValue(parts.length === 4 && parts.every(v => v.trim() && Number(v) >= 0 && Number(v) <= 1), "锚点使用根、梢的四个局部 UV 数值，范围为 0 至 1。");
      const [u, v, x, y] = parts.map(Number);
      requireValue(u !== x || v !== y, "根和梢不能重合。");
      values.anchors = [{ x: u, y: v }, { x, y }];
    }
    if (values["mute-output"] !== undefined) requireValue(values["mute-output"], "需要明确的物理输出参数 ID。");
  } else {
    if (values.png !== undefined) requireValue(/^[\p{L}\d_-][\p{L}\d_.-]*\.png$/iu.test(values.png), "请指定不带目录的新 PNG 文件名。");
    values.revision = integer(values.revision, "revision");
    values.alpha = integer(values.alpha ?? "1", "alpha");
    values.rect = values.rect?.split(",").map(v => integer(v, "rect"));
    requireValue(values.rect?.length === 4 && values.rect[2] > 0 && values.rect[3] > 0, usage);
  }
  return { mode, ...values };
}

function findLayer(project, id) {
  const layer = project.layers.find(item => item.id === id);
  requireValue(layer, "该 revision 没有指定图层 " + id + "，请用 describe 确认真实 ID。");
  return layer;
}

async function coverage(core, sharp, opt) {
  const project = await core.loadProjectRevision(opt.project, opt.revision);
  const layer = findLayer(project, opt.layer);
  const image = sharp(join(opt.project, layer.texture));
  const { width, height } = await image.metadata();
  const [left, top, w, h] = opt.rect;
  requireValue(left + w <= width && top + h <= height, "选区超出图层纹理 " + width + " × " + height + "。");
  const alpha = await image.extract({ left, top, width: w, height: h }).ensureAlpha().extractChannel("alpha").raw().toBuffer();
  const overlay = opt.png ? await sharp(join(opt.project,layer.texture)).extract({left,top,width:w,height:h})
    .flatten({background:"#808080"}).toColourspace("srgb").raw().toBuffer() : null;
  const report = measureCoverage(layer.mesh, alpha, width, height, opt.rect, opt.alpha, overlay ?
    i=>{overlay[3*i]=255;overlay[3*i+1]=0;overlay[3*i+2]=125;} : undefined);
  let png;
  if (overlay) {
    const folder=join(opt.project,"reports");
    await mkdir(folder,{recursive:true});
    requireValue(await realpath(folder)===folder,"证据目录必须在当前项目内。");
    png=join(folder,opt.png);
    await writeFile(png,await sharp(overlay,{raw:{width:w,height:h,channels:3}}).png().toBuffer(),{flag:"wx"});
  }
  return { revision: opt.revision, texture: layer.texture, width, height, clipLayerId: layer.clipLayerId ?? null, ...report, png };
}

function peak(list, sample) {
  if (!list.peak || sample.distance > list.peak.distance) list.peak = sample;
  list.last = sample;
}

function delta(a, b, canvas, frame) {
  const dx = (a.x - b.x) * canvas.width, dy = (a.y - b.y) * canvas.height;
  return { frame, dx, dy, distance: Math.hypot(dx, dy) };
}

function geometry(core, project, layer, sample) {
  const frame = core.authoredRenderFrame(project, sample);
  const item = frame.layers.find(entry => entry.layer.id === layer.id);
  if (!item || item.opacity <= 0) return { state: frame.state, opacity: 0 };
  requireValue(Number.isFinite(item.opacity), "图层透明度不是有限数值。");
  const context = core.createDeformationFrameContext(project, frame.state);
  let flex,correction;
  context.observeCorrection = value => { correction=value; };
  context.observeFlex = value => { flex = value; };
  const points = core.deformedAuthoredPoints(project, layer, item.authoring.points, frame.state, context);
  return { state: frame.state, opacity: item.opacity, points, flex, correction };
}

function probeRevision(core, Controller, project, revision, opt) {
  const layer = findLayer(project, opt.layer);
  const controller = new Controller(project);
  const requested = opt["mute-output"];
  const spring = project.model.physics.find(g => g.outputParameterId === requested);
  const muted = spring?.outputParameterId;
  const parameter = project.model.parameters.find(p => p.id === muted);
  const follow = muted && layer.flexibleParts?.some(part=>"param-flex-"+part.id===muted);
  if (opt.anchors) requireValue(opt.anchors.every(uv => containsUv(layer.mesh, uv)), "根或梢没有 UV 三角形覆盖，请先核对纹理和网格。");

  const channels = [...Object.keys(commandAt(opt.clip, 0)), "bodySway", "bodyPitch", "bodyRoll"];
  const primary = [], events = [], hidden = [], muteMissing = [], atLimit = [];
  const tracking = {}, effect = {}, poses = [];
  const contact = {};
  if (opt.contact) requireValue(containsUv(layer.mesh,opt.contact.uv) && opt.contact.floorY>=0 && opt.contact.floorY<=project.canvas.height, "接触点缺少网格覆盖，或地面超出画布。");
  const neighbor = opt.seam && findLayer(project, opt.seam.id);
  const missing = [], separated = [], limited = [], corrected=[], fallback=[], videoSamples = [];
  let initial, selected, maxGap, worstLimit, firstCorrection;
  if (neighbor) requireValue(opt.seam.pixel >= 0 && opt.seam.pixel < (opt.seam.axis === "x" ? project.canvas.width : project.canvas.height), "接缝采样线不在画布内。");
  for (let frame = -warmup; frame < clips[opt.clip] * fps; frame++) {
    const time = (frame + warmup) / fps;
    const nowMs = time * 1000;
    const motion = commandAt(opt.clip, frame);
    const runtimeControl = { version: 1, viewerId: 1, capturedAtMs: nowMs,
      sources: [{ id: "rig-probe", priority: 1, blend: 1, updatedAtMs: nowMs, motion }] };
    const sample = controller.sample(time, { primaryMotion: false, nowMs, runtimeControl });
    if (frame < 0) continue;
    const { state, opacity, points, flex, correction } = geometry(core, project, layer, sample);
    if (opt.video && frame % 2 === 0) videoSamples.push(sample);
    if(correction){
      corrected.push(frame);
      if(correction.fallback)fallback.push(frame);
      firstCorrection??={frame,...correction};
    }
    if (flex && flex.scale < 1) {
      limited.push(frame);
      if (!worstLimit || flex.scale < worstLimit.scale) worstLimit = { frame, ...flex };
    }
    let gap;
    if (neighbor) {
      const other = geometry(core, project, neighbor, sample);
      gap = seamGap({ points, triangles: layer.mesh.triangles }, { points: other.points, triangles: neighbor.mesh.triangles }, project.canvas, opt.seam.axis, opt.seam.pixel);
      if (gap === null) missing.push(frame);
      else if (gap > 1e-5) {
        separated.push(frame);
        if (!maxGap || gap > maxGap.pixels) maxGap = { frame, pixels: gap };
      }
    }
    const applied = Object.fromEntries(channels.map(key => [key, state[key] ?? 0]));
    requireValue(Object.values(applied).every(Number.isFinite), "主动作出现无效值，帧号 " + frame);
    primary.push(applied);
    if (frame === opt.frame) {
      poses.push(sample);
      selected = { frame, seconds: frame / fps, motion, applied, opacity, flex, correction, gap };
    }
    let neutralized;
    if (muted) {
      const value = state.parameters?.[muted];
      requireValue(Number.isFinite(value), "物理输出缺失或无效，帧号 " + frame);
      if (value <= parameter.min || value >= parameter.max) atLimit.push(frame);
      // A one-frame intervention, without modifying controller history or re-solving downstream springs.
      const replacement = follow ? state.parameters[spring.inputParameterId] : parameter.default;
      neutralized = { ...sample, parameters: { ...sample.parameters, [muted]: replacement } };
      if (frame === opt.frame) {
        poses.push(neutralized);
        selected.output = { id: muted, value, default: parameter.default, replacement };
      }
    }
    if (requested && !muted && frame === opt.frame) poses.push(sample);
    if (!points) { hidden.push(frame); continue; }
    const issues = inspectTriangles(layer.mesh, points);
    for (const issue of issues) events.push({ frame, ...issue });
    if (frame === opt.frame) selected.issues = issues;
    if (issues.some(i => i.kind === "nonfinite")) continue;
    if (opt.contact) {
      const p = core.meshPointAtUv({ ...layer.mesh,points },opt.contact.uv);
      const x = p.x*project.canvas.width, gap = opt.contact.floorY-p.y*project.canvas.height;
      contact.first ??= {frame,x,gap};
      const drift = x-contact.first.x;
      if (!contact.highest || contact.highest.gap < gap) contact.highest = {frame,gap};
      if (!contact.lowest || contact.lowest.gap > gap) contact.lowest = {frame,gap};
      if (!contact.slide || Math.abs(contact.slide.drift)<Math.abs(drift)) contact.slide = {frame,drift};
      if (frame===opt.frame) selected.contact = {x,gap,drift};
    }
    if (opt.anchors) {
      const [a, b] = opt.anchors.map(uv => core.meshPointAtUv({ ...layer.mesh, points }, uv));
      const vector = { x: b.x - a.x, y: b.y - a.y };
      initial ??= { frame, a, b, vector };
      const relative = delta(vector, initial.vector, project.canvas, frame);
      peak(tracking, relative);
      if (frame === opt.frame) selected.anchors = { root: a, tip: b, relative };
    }
    if (muted) {
      const other = geometry(core, project, layer, neutralized);
      if (!other.points || other.points.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) {
        muteMissing.push(frame);
        continue;
      }
      let largest;
      for (const [vertex, p] of points.entries()) {
        const difference = delta(p, other.points[vertex], project.canvas, frame);
        if (!largest || difference.distance > largest.distance) largest = { ...difference, vertex };
      }
      if (largest) peak(effect, largest);
      if (frame === opt.frame) selected.output.effect = largest;
    }
  }
  const appliedRanges = Object.fromEntries(channels.map(key => {
    const values = primary.map(item => item[key]);
    return [key, [Math.min(...values), Math.max(...values)]];
  }));
  const summary = { revision, features: project.runtime.features, envelope: project.runtime.envelope,
    correctedFrames:ranges(corrected), fallbackFrames:ranges(fallback), firstCorrection,
    limitedFrames: ranges(limited), worstLimit,
    contact:opt.contact ? {...opt.contact,...contact} : undefined,
    seam: neighbor ? { ...opt.seam, missing: ranges(missing), separated: ranges(separated), maxGap: maxGap ?? null } : undefined,
    appliedRanges, hiddenFrames: ranges(hidden), events: events.length, first: events[0] ?? null,
    issueFrames: ranges([...new Set(events.map(e => e.frame))]), selected,
    relativePixels: opt.anchors ? { baselineFrame: initial?.frame ?? null, ...tracking } : undefined,
    output: muted ? { id: muted, intervention:follow ? "settled" : "default", atLimit: ranges(atLimit), unmeasured: ranges(muteMissing), maxVertexPixels: effect } : requested ? { id:requested, status:"absent" } : undefined };
  return { project, layer, primary, hidden, events, poses, summary, videoSamples };
}

export async function panel(core, sharp, directory, sides) {
  const canvas = sides[0].project.canvas;
  const scale = Math.min(1, 1536 / Math.max(canvas.width, canvas.height));
  const width = Math.max(1, Math.round(canvas.width * scale)), height = Math.max(1, Math.round(canvas.height * scale));
  const tiles = [];
  for (const [column, { project, poses }] of sides.entries()) {
    const textures = await core.loadProjectTextureSources(directory, project);
    for (const [row, sample] of poses.entries()) {
      const image = core.renderProjectPoseWithSources(project, textures, sample, width, height);
      tiles.push({ input: Buffer.from(image.data), raw: { width, height, channels: 4 }, left: column * width, top: row * height });
    }
  }
  return sharp({ create: { width: width * 2, height: height * sides[0].poses.length, channels: 4, background: "#777" } })
    .composite(tiles).png().toBuffer();
}

async function motion(core, sharp, opt) {
  const { CalmMotionController } = await inRepo("packages/renderer/dist/index.js");
  const a = await core.loadProjectRevision(opt.project, opt.from);
  const b = await core.loadProjectRevision(opt.project, opt.to);
  requireValue(isDeepStrictEqual(a.canvas, b.canvas) && a.runtime.seed === b.runtime.seed, "画布或随机种子不同，无法公平比较。");
  if (opt["mute-output"]) requireValue([a,b].some(p=>p.model.physics.some(g=>g.outputParameterId===opt["mute-output"])),
    "两版均没有这个物理输出，请核对 author inspect。");
  const before = probeRevision(core, CalmMotionController, a, opt.from, opt);
  const after = probeRevision(core, CalmMotionController, b, opt.to, opt);
  const blockers = [];
  for (const [name, left, right] of [
    ["effective-motion", before.primary, after.primary],
    ["envelope", a.runtime.envelope, b.runtime.envelope],
    ["features", a.runtime.features, b.runtime.features],
    ["triangle-indices", before.layer.mesh.triangles, after.layer.mesh.triangles],
    ["uv", before.layer.mesh.uvs, after.layer.mesh.uvs],
    ["texture", before.layer.texture, after.layer.texture],
    ["visibility", before.hidden, after.hidden]
  ]) if (!isDeepStrictEqual(left, right)) blockers.push(name);
  if (before.hidden.length === before.primary.length || after.hidden.length === after.primary.length) blockers.push("no-drawn-frames");
  const comparison = compareFindings(before.events, after.events, blockers);
  const result = { clip: opt.clip, fps, warmup, frames: before.primary.length, canvas: a.canvas, seed: a.runtime.seed,
    anchors: opt.anchors, before: before.summary, after: after.summary, comparison };
  if (opt.png || opt.video) {
    const folder = join(opt.project, "reports");
    await mkdir(folder, { recursive: true });
    requireValue(await realpath(folder) === folder, "证据目录必须在当前项目内。");
    if (opt.png) {
      result.png = join(folder, opt.png);
      const data = await panel(core, sharp, opt.project, [before, after]);
      await writeFile(result.png, data, { flag: "wx" });
    }
    if (opt.video) {
      result.video = join(folder, opt.video);
      await renderVideo(core, opt, [before, after], result.video);
    }
  }
  return result;
}


async function renderVideo(core, opt, sides, path) {
  const {width:w,height:h} = sides[0].project.canvas;
  const scale = Math.min(720/w,720/h,1);
  const width = Math.max(2, Math.round(w*scale/2)*2), height = Math.max(2, Math.round(h*scale/2)*2);
  const textures = await Promise.all(sides.map(s => core.loadProjectTextureSources(opt.project,s.project)));
  const child = spawn(opt.ffmpeg ?? process.env.PUPPETLOOM_FFMPEG ?? "ffmpeg", [
    "-v","error","-n","-f","rawvideo","-pixel_format","rgb24","-video_size",width*2+"x"+height,"-framerate","30","-i","pipe:0",
    "-an","-c:v","libx264","-pix_fmt","yuv420p","-crf","17","-movflags","+faststart",path
  ], { windowsHide:true, stdio:["pipe","ignore","pipe"] });
  let error = "";
  child.stderr.on("data", text => { error = (error+text).slice(-2000); });
  child.stdin.on("error", e => { error += e.message; });
  const done = once(child,"close").catch(e => { error += e.message; return [-1]; });
  try {
    for (let frame=0; frame<sides[0].videoSamples.length; frame++) {
      const data = Buffer.alloc(width*height*6);
      for (const [column,side] of sides.entries()) {
        const pixels = core.renderProjectPoseWithSources(side.project,textures[column],side.videoSamples[frame],width,height).data;
        for (let i=0;i<pixels.length;i+=4) {
          const a = pixels[i+3]/255, j = 3*(i/4+(Math.floor(i/(4*width))+column)*width);
          for (let c=0;c<3;c++) data[j+c] = pixels[i+c]*a+119*(1-a);
        }
      }
      if (child.stdin.destroyed) break;
      if (!child.stdin.write(data)) await Promise.race([once(child.stdin,"drain"), done.then(() => { throw Error(error || "编码中断"); })]);
    }
  } finally {
    child.stdin.end();
    const [exit] = await done;
    if (exit !== 0) throw Error(error || "视频编码失败。");
  }
}

export async function diagnoseRig(args) {
  const opt = options(args);
  opt.project = await realpath(opt.project);
  const core = await inRepo("packages/core/dist/index.js");
  const sharp = createRequire(join(root, "package.json"))("sharp");
  const identity = await core.loadCalibration(opt.project);
  const result = opt.mode === "motion" ? await motion(core, sharp, opt) : await coverage(core, sharp, opt);
  const latest = await core.loadCalibration(opt.project);
  requireValue(latest.baseProjectSha256 === identity.baseProjectSha256 && latest.headSessionId === identity.headSessionId && latest.revision === identity.revision, "测量期间项目发生变化，请重新选择版本。");
  return { ok:true, mode:opt.mode, project:opt.project, layer:opt.layer,
    currentRevisionAtStart:identity.revision, baseProjectSha256:identity.baseProjectSha256, ...result };
}
