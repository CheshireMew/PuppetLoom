import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import * as core from "../../packages/core/dist/index.js";
import { CalmMotionController } from "../../packages/renderer/dist/index.js";
import { commandAt, clips, fps, warmup, ranges } from "./rig-measurements.mjs";

// Run the supplied Web Core and its host in this dedicated child process.
// The distributable contains neither the SDK nor a substitute physics solver.
async function startHost(corePath, frameworkPath) {
  if (!corePath || !frameworkPath) throw Error("需要指定本机的 --core 和 --framework，或 PUPPETLOOM_CUBISM_CORE 和 PUPPETLOOM_CUBISM_FRAMEWORK。");
  const file = resolve(corePath);
  const code = await readFile(file, "utf8");
  const load = new Function("module","exports","require","__dirname",code+"\n;return Live2DCubismCore;");
  globalThis.Live2DCubismCore = load({},{},createRequire(file),dirname(file));
  globalThis.window = globalThis;
  const host = createRequire(import.meta.url)(resolve(frameworkPath));
  await host.cubism4Ready();
  return host;
}

function metric() {
  let total = 0, n = 0, peak, last;
  return {
    add(distance, frame, vertex) {
      if (!Number.isFinite(distance)) throw Error("轨迹包含非有限值，帧 "+frame);
      total += distance*distance; n++;
      if (!peak || distance > peak.distance) peak = { distance, frame, vertex };
      if (last?.frame !== frame || last.distance < distance) last = { distance, frame, vertex };
    },
    result() { return n ? { rms:Math.sqrt(total/n),peak,last } : null; }
  };
}

async function compare(opt) {
  if (Boolean(opt.motion)===Boolean(opt.clip)) throw Error("请在 --motion 和 --clip 中指定一项。");
  if (opt.clip && !Object.hasOwn(clips,opt.clip)) throw Error("未知动作段 "+opt.clip);
  const folder = resolve(opt.export);
  const json = async path=>JSON.parse(await readFile(join(folder,path),"utf8"));
  const status = await json("export-status.json");
  if (!Number.isInteger(status.sourceRevision) || !status.sourceFingerprint || !(status.parameterScale>0)) throw Error("缺少完整的原生导出记录。");
  const project = await core.loadProjectRevision(opt.project,status.sourceRevision);
  if (createHash("sha256").update(JSON.stringify(project)).digest("hex") !== status.sourceFingerprint)
    throw Error("源项目与导出时的修订不同，不能归因。");
  const layer = project.layers.find(l=>l.id===opt.layer);
  const drawable = status.drawableIds?.[opt.layer];
  if (!layer || !drawable) throw Error("没有对应的导出图层。");
  const refs = (await json("model.model3.json")).FileReferences;
  const hair=status.hair;
  const registered=opt.motion && refs.Motions?.[opt.motion]?.[0];
  const entry=opt.motion && (hair?.motions.find(m=>m.id===opt.motion)??
    (registered&&project.model.behaviors.some(b=>b.id===opt.motion)?{id:opt.motion,file:registered.File}:undefined));
  if (opt.motion && (!entry || !Object.values(refs.Motions??{}).flat().some(m=>m.File===entry.file)))
    throw Error("导出中没有已登记的 Motion3 "+opt.motion);
  const doc=entry && await json(entry.file);
  const requested=opt.dynamicsMode??opt.hairMode;
  const mode=(!requested || requested==="auto") ? doc?"baked":hair?"live":"off" : requested;
  if (!["live","baked","off"].includes(mode) || (mode==="baked" && !doc)) throw Error("无效的动态形变模式，baked 需要 --motion。");
  if (mode==="live" && (hair?.version!==1 || hair.runtime!=="puppetloom/hair/driver.mjs")) throw Error("缺少程序化运动驱动，请检查导出记录。");
  const physicsJson = opt.previewPhysics
    ? core.nativeSidecars(project,status.parameterIds,status.parameterScale,hair?.filters).physics?.document
    : refs.Physics ? await json(refs.Physics) : null;
  const outputs = new Set(project.model.physics.map(g=>g.outputParameterId));
  const targets = new Set(physicsJson?.PhysicsSettings.flatMap(s=>s.Output.map(o=>o.Destination.Id)) ?? []);
  const expected=[...Object.values(hair?.filters??{}),...[...outputs].map(p=>status.parameterIds[p])];
  if (targets.size!==expected.length || expected.some(p=>!targets.has(p)))
    throw Error("导出物理输出与源修订不匹配，不能用源输出补齐。");
  const host = await startHost(opt.core || process.env.PUPPETLOOM_CUBISM_CORE, opt.framework || process.env.PUPPETLOOM_CUBISM_FRAMEWORK);
  const bytes=await readFile(join(folder,refs.Moc));
  const moc=host.CubismMoc.create(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength));
  if (!moc) throw Error("当前 Web Core 无法打开此 MOC3。");
  const model=moc.createModel();
  try {
    const raw=model.getModel(), canvas=raw.canvasinfo, draw=raw.drawables.ids.indexOf(drawable);
    if (draw<0 || model.getDrawableVertexCount(draw)!==layer.mesh.points.length ||
        canvas.CanvasWidth!==project.canvas.width || canvas.CanvasHeight!==project.canvas.height)
      throw Error("导出图层、画布尺寸或顶点身份不匹配。");
    const topology=ids=>Array.from({length:ids.length/3},(_,i)=>Array.from(ids.slice(i*3,i*3+3)).sort((a,b)=>a-b).join(",")).sort().join("/");
    if (topology(model.getDrawableVertexIndices(draw))!==topology(layer.mesh.triangles)) throw Error("导出网格拓扑已变化。");
    const scale=status.parameterScale;
    const params=project.model.parameters.map(({id})=>{
      const index=raw.parameters.ids.indexOf(status.parameterIds[id]);
      if (index<0) throw Error("导出模型缺少参数 "+id);
      return {id,index};
    });
    for(const id of expected) if(!raw.parameters.ids.includes(id)) throw Error("缺少物理参数 "+id);
    const physics=physicsJson && host.CubismPhysics.create(physicsJson);
    const control=new CalmMotionController(project), sampleNative=core.nativeLayerSampler(project,layer);
    const surface=hair?.layers.find(s=>s.layerId===layer.id);
    const shapes=surface && (await json(hair.forms)).find(s=>s.layerId===layer.id)?.forms;
    if (surface && (!shapes || shapes.length!==surface.parameterIds.length)) throw Error("发束数据不完整。");
    const forms=(shapes??[]).map(({id,deltas},i)=>{
      const slot=raw.parameters.ids.indexOf(id);
      if (slot<0 || id!==surface.parameterIds[i] || deltas.length!==layer.mesh.points.length*2) throw Error("发束顶点或参数不匹配 "+id);
      return {slot,deltas};
    });
    // Test the exported, self-contained module, independently of the source solver.
    const driver=mode==="live" && (await import(pathToFileURL(join(folder,hair.runtime)).href)).createHairDriver(model);
    const offset=new Float64Array(layer.mesh.points.length*2);
    let queue;
    if (doc) {
      const motion=host.CubismMotion.create(doc);
      motion.setIsLoop(doc.Meta.Loop);
      motion.setIsLoopFadeIn(true);
      queue=new host.CubismMotionQueueManager();
      queue.startMotion(motion,false,0);
    }
    const procedural=metric(), outside=[],parentEffect=metric();
    let maxProjectionPixels=0;
    const geometry=metric(), runtime=metric(), opacity=metric(), unmapped=metric(), physicsEffect=metric(), missing=[], excursions=[], opacityOutside=[];
    const channels=new Map([...outputs].map(id=>[id,metric()]));
    const frames=doc ? Math.ceil(doc.Meta.Duration*fps) : clips[opt.clip]*fps;
    const lead=doc ? 0 : warmup;
    const clearSlots=doc && hair && mode==="off" ? hair.layers.flatMap(l=>l.parameterIds.map(id=>raw.parameters.ids.indexOf(id))) : [];
    for (let frame=-lead;frame<frames;frame++) {
      const time=(frame+lead)/fps, nowMs=time*1000;
      const behavior=doc && entry.id!==hair?.idle ? {id:entry.id,startedAtMs:0} : undefined;
      const runtimeControl={version:1,viewerId:1,capturedAtMs:nowMs,
        sources:[{id:"rig-probe",priority:1,blend:1,updatedAtMs:nowMs,behavior,
          motion:doc?{blink:0,mouthOpen:0,breath:0}:commandAt(opt.clip,frame)}]};
      const state=core.featureGatedMotionState(project,control.sample(time,{primaryMotion:false,nowMs,runtimeControl}));
      if (doc) {
        // The host plays the actual file, including the parent curves.
        queue.doUpdateMotion(model,time);
        for(const slot of clearSlots) raw.parameters.values[slot]=0;
      } else {
        // Only drive inputs. Never inject PuppetLoom's delayed outputs into the host.
        for (const {id,index} of params) if (!outputs.has(id)) model.setParameterValueByIndex(index,state.parameters[id]*scale);
      }
      physics?.evaluate(model,1/fps);
      if (driver) maxProjectionPixels=Math.max(maxProjectionPixels,driver.update(time));
      model.update();
      if (frame<0) continue;
      const actual=Object.fromEntries(params.map(({id,index})=>[id,raw.parameters.values[index]/scale]));
      for (const [id,stats] of channels) stats.add(Math.abs(actual[id]-state.parameters[id]),frame);
      const posed=sampleNative(actual), exportedInputs=sampleNative(state.parameters);
      const atHostInputs=doc ? sampleNative({...actual,...Object.fromEntries([...outputs].map(id=>[id,state.parameters[id]]))}) : exportedInputs;
      const positions=model.getDrawableVertexPositions(draw);
      const visible=core.characterLayerVisible(project,layer.id,state) ? core.authoredOpacityFor(project,layer,state) : 0;
      const alpha=model.getDrawableOpacity(draw);
      opacity.add(Math.abs(visible-alpha),frame);
      if (Math.abs(visible-alpha)>.025) opacityOutside.push(frame);
      if (visible<=0 || alpha<=0) missing.push(frame);
      const nativePoints=core.deformedPoints(project,layer,state);
      // Decompose the observed error using only the host's own parameter values.
      // The total below always compares raw Core vertices to the original source.
      offset.fill(0);
      for(const {slot,deltas} of forms) {
        const weight=raw.parameters.values[slot]/100;
        for(let j=0;j<offset.length;j++) offset[j]+=deltas[j]*weight;
      }
      let peak=0,playbackPeak=0;
      for (const [i,p] of nativePoints.entries()) {
        const x=positions[i*2]*canvas.PixelsPerUnit+canvas.CanvasOriginX;
        const y=canvas.CanvasOriginY-positions[i*2+1]*canvas.PixelsPerUnit;
        const dx=offset[i*2],dy=offset[i*2+1];
        const e=Math.hypot(x-posed.positions[i*2]-dx,y-posed.positions[i*2+1]-dy);
        geometry.add(e,frame,i);
        peak=Math.max(peak,e);
        if (visible>0 && alpha>0) {
          const sx=exportedInputs.positions[i*2], sy=exportedInputs.positions[i*2+1];
          procedural.add(Math.hypot(sx-p.x*canvas.CanvasWidth,sy-p.y*canvas.CanvasHeight),frame,i);
          unmapped.add(Math.hypot(sx+dx-p.x*canvas.CanvasWidth,sy+dy-p.y*canvas.CanvasHeight),frame,i);
          const hx=atHostInputs.positions[i*2],hy=atHostInputs.positions[i*2+1];
          parentEffect.add(Math.hypot(sx-hx,sy-hy),frame,i);
          physicsEffect.add(Math.hypot(hx-posed.positions[i*2],hy-posed.positions[i*2+1]),frame,i);
          const distance=Math.hypot(x-p.x*canvas.CanvasWidth,y-p.y*canvas.CanvasHeight);
          runtime.add(distance,frame,i);
          playbackPeak=Math.max(playbackPeak,distance);
        }
      }
      if (playbackPeak>status.tolerancePixels) outside.push(frame);
      if (peak>status.tolerancePixels+0.01) excursions.push(frame);
    }
    let loop;
    if(doc?.Meta.Loop && mode==="baked") {
      // Measure the real transition through the SDK, independently of the
      // first complete traversal compared against the source above.
      const step=metric();
      const previous=Float64Array.from(model.getDrawableVertexPositions(draw));
      const fadeInSeconds=entry.loopFadeInSeconds??0;
      let boundaryStepPixels=0;
      const count=Math.max(2,Math.ceil(fadeInSeconds*fps)+1);
      for(let n=0;n<count;n++) {
        queue.doUpdateMotion(model,(frames+n)/fps);
        physics?.evaluate(model,1/fps);
        model.update();
        const next=model.getDrawableVertexPositions(draw);
        for(let i=0;i<next.length;i+=2) {
          const d=Math.hypot(next[i]-previous[i],next[i+1]-previous[i+1])*canvas.PixelsPerUnit;
          step.add(d,n,i/2);
          if(n<=1) boundaryStepPixels=Math.max(boundaryStepPixels,d);
        }
        previous.set(next);
      }
      loop={fadeInSeconds,boundaryStepPixels,frameStepPixels:step.result()};
    }
    const withinTolerance=!!runtime.result() && !outside.length && !opacityOutside.length;
    return {ok:true,withinTolerance,status:!runtime.result()?"no-visible-pairs":withinTolerance?"awaiting-visual-review":"outside-tolerance",
      host:"pixi-live2d-display/cubism4",coreVersion:Live2DCubismCore.Version.csmGetVersion(),
      sourceRevision:status.sourceRevision,layer:opt.layer,drawable,clip:opt.clip, motion:opt.motion,fps,warmup:lead,frames,
      dynamicsMode:mode,outsideOpacityTolerance:ranges(opacityOutside),hairMode:mode,hairParameters:forms.length,maxProjectionPixels:driver?maxProjectionPixels:null,
      loop,
      proceduralMotionPixels:procedural.result(),tolerancePixels:status.tolerancePixels,outsidePlaybackTolerance:ranges(outside),
      physics:opt.previewPhysics ? "preview-in-memory" : refs.Physics??null,notBothVisible:ranges(missing),opacity:opacity.result(),
      geometryAtHostParametersPixels:geometry.result(),outsideBakeTolerance:ranges(excursions),
      unparameterizedMotionPixels:unmapped.result(),parentMotionPixels:parentEffect.result(),physicsEffectPixels:physicsEffect.result(),
      playbackPixels:runtime.result(),physicsOutputErrors:Object.fromEntries([...channels].map(([id,stats])=>[id,stats.result()]))};
  } finally {
    moc.deleteModel(model);
    moc.release();
  }
}

process.once("message",async options=>{
  try { process.send({result:await compare(options)}); }
  catch (e) { process.send({error:e.message}); }
  finally { process.disconnect(); }
});
