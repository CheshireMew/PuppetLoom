import { mkdir, writeFile } from "node:fs/promises";
import { dirname,join } from "node:path";
import { fileURLToPath } from "node:url";
import { CalmMotionController } from "./calm-motion.js";
import { mulberry32 } from "./hair-motion.js";
import { ModelPhysicsController,resolveParameterValues } from "./model.js";
import { featureGatedMotionState } from "./render-contract.js";
import { neutralMotionState } from "./deform.js";
import { dot,hairDelta,hairPlayer,type HairRig,type HairSurface,type HairShape } from "./cubism-hair-runtime.js";
import type { CubismGeneratedSidecars,CubismMotionJson } from "./cubism-types.js";
import type { LayerBinding, MotionChainState, PuppetLoomProject } from "./types.js";

const isHair=(l:LayerBinding)=>["frontHair","backHair","sideHair"].includes(l.role);
const canSimulate=(l:LayerBinding)=>l.visible!==false && l.weights.physics>0 &&
  (isHair(l)||["headwear","ear","topWear","bottomWear","tail","accessory"].includes(l.role));
const peak=(v:number[])=>{
  let max=0;
  for(let j=0;j<v.length;j+=2) max=Math.max(max,Math.hypot(v[j]!,v[j+1]!));
  return max;
};

/** Factor the signed displacement field, never the underlying art or its pose
 * grid. Independent one-dimensional blend shapes avoid a Cartesian product of
 * all knots of every lock. Twice-reorthogonalized modes also handle shared roots. */
function buildSurface(project:PuppetLoomProject,layer:LayerBinding,index:number,tolerance:number):HairSurface {
  const shapes:HairShape[]=[];
  const motion=new CalmMotionController(project);
  const hair=motion.advanceSecondary(0,1/60,neutralMotionState).secondary;
  const ears={x:[0,0],y:[0,0]};
  const earPose=()=>({earLeftX:ears.x[0]!,earRightX:ears.x[1]!,earLeftY:ears.y[0]!,earRightY:ears.y[1]!});
  const front=layer.role==="frontHair";
  const chains: Array<{chain:MotionChainState;limit:number}> = layer.hairStrands?.length
    ? layer.hairStrands.map(s=>({chain:hair.hairStrands![s.id]!,limit:s.physics.maxDisplacement}))
    : (front?[hair.frontHairLeft,hair.frontHairRight]:[hair.backHairLeft,hair.backHairRight])
      .map(chain=>({chain,limit:front?0.075:0.105}));
  if(front) chains.push({chain:hair.ahoge,limit:0.14});
  if(!isHair(layer)) {
    chains.length=0;
    if(layer.role==="headwear")chains.push({chain:hair.headwear,limit:0.045});
    if(layer.role==="ear"||layer.role==="headwear")chains.push({chain:ears,limit:0.018});
    if(layer.role==="topWear")chains.push({chain:hair.topCloth,limit:0.055});
    if(layer.role==="bottomWear")chains.push({chain:hair.skirt,limit:0.09});
    if(layer.role==="tail")chains.push({chain:hair.tail,limit:0.11});
    if(layer.role==="accessory")chains.push({chain:hair.accessory,limit:0.09});
  }
  motion.reset();
  for(const {chain} of chains) {chain.x.fill(0);chain.y.fill(0);}
  const threshold=Math.min(0.003,tolerance*0.01);
  const neutral=featureGatedMotionState(project,neutralMotionState);
  function addDirection(delta:number[]) {
    for(let pass=0;pass<2;pass++) for(const shape of shapes) {
      const weight=dot(delta,shape.direction);
      if(!pass) shape.extent=Math.max(shape.extent,Math.abs(weight)*2);
      for(let i=0;i<delta.length;i++) delta[i]!-=weight*shape.direction[i]!;
    }
    const error=peak(delta);
    if(!Number.isFinite(error)) throw Error("发束形变包含无效数值 "+layer.id);
    if(error<=threshold) return;
    const norm=Math.sqrt(dot(delta,delta));
    shapes.push({id:"ParamPLHair_"+index+"_"+shapes.length,direction:delta.map(x=>x/norm),extent:Math.max(1,2*norm)});
  }
  for(const {chain,limit} of chains) for(const axis of [chain.x,chain.y]) {
    for(let j=0;j<axis.length;j++) {
      for(const amplitude of [limit,-limit]) {
        axis[j]=amplitude;
        addDirection(hairDelta(project,layer,neutral,hair,earPose()));
      }
      axis[j]=0;
    }
  }
  // Include interactions of overlapping locks, shaped roots, pose keyforms and
  // nonlinear safety constraints. Probe independent states, not playback clips.
  const rand=mulberry32(1747+index);
  const axes=project.model.parameters.filter(p=>p.semantic?.startsWith("head-") || p.semantic?.startsWith("body-") ||
    project.model.bindings.some(b=>b.target.id===layer.id && b.parameterIds.includes(p.id)));
  for(let i=0;i<96;i++) {
    const parameters=Object.fromEntries(axes.map(p=>[p.id,p.min+(p.max-p.min)*rand()]));
    const state=featureGatedMotionState(project,{...neutralMotionState,parameters});
    for(const {chain,limit} of chains) for(const axis of [chain.x,chain.y]) {
      let value=rand()*2-1;
      for(let j=0;j<axis.length;j++) {
        value=value*0.7+(rand()*2-1)*0.3;
        axis[j]=value*limit*(i%3===0?1:0.5);
      }
    }
    addDirection(hairDelta(project,layer,state,hair,earPose()));
  }
  return {layerId:layer.id,role:layer.role,shapes};
}

export function nativeHairRig(source:PuppetLoomProject,parameterIds:Record<string,string>,tolerance:number):HairRig|undefined {
  return nativeDynamicsRig(source,parameterIds,tolerance,true);
}

export function nativeDynamicsRig(source:PuppetLoomProject,parameterIds:Record<string,string>,tolerance:number,hairOnly=false):HairRig|undefined {
  const layers=source.layers.filter(l=>canSimulate(l)&&(!hairOnly||isHair(l)));
  if(!source.runtime.features.hairPhysics || !layers.length) return;
  const ids=new Set(layers.map(l=>l.id));
  const colliders=new Set(source.runtime.constraints?.collisions.flatMap(rule=>rule.colliderLayerIds)??[]);
  // No textures, source paths, revision history or unrelated meshes are needed
  // by the exported player. The host supplies expression and motion parameters.
  const project:PuppetLoomProject={
    version:source.version,name:"Hair",source:{psdPath:"",psdSha256:"",originalFileName:""},
    quality:{poseValidations:[],safetyScale:1,issues:[]},disabledReasons:[],rigLevel:source.rigLevel,
    canvas:source.canvas,anchors:source.anchors,runtime:source.runtime,
    layers:source.layers.filter(l=>ids.has(l.id)||colliders.has(l.id)||l.role==="topWear"||l.role==="bottomWear").map(l=>{
      const {generatedAsset,sourceLayerId,...data}=l;
      return {...data,texture:"",sourcePath:[],sourceName:l.id};
    }),
    model:{...source.model,expressions:[],behaviors:[],
      bindings:source.model.bindings.filter(b=>b.target.kind==="deformer" || ids.has(b.target.id))}
  };
  const surfaces=project.layers.filter(l=>ids.has(l.id)).map((layer,i)=>buildSurface(project,layer,i,tolerance)).filter(s=>s.shapes.length);
  if(!surfaces.length) return;
  const occupied=new Set(Object.values(parameterIds));
  for (const surface of surfaces) for(const shape of surface.shapes) {
    if(occupied.has(shape.id)) throw Error("发束参数 ID 冲突 "+shape.id);
    occupied.add(shape.id);
  }
  return {version:1,project,parameterIds,scale:100,surfaces};
}

export function hairForms(surface:HairSurface|undefined) {
  return surface?.shapes.map(s=>({id:s.id,deltas:s.direction.map(x=>x*s.extent)}));
}

export function hairParameters(rig:HairRig|undefined) {
  return rig?.surfaces.flatMap(surface=>surface.shapes.map((s,i)=>({
    id:s.id,sourceId:s.id,name:surface.layerId+" · "+(i+1),min:-100,default:0,max:100,blendShape:true
  })))??[];
}

export interface HairFrame { time:number; parameters:Record<string,number> }
// Keep every frame of the original trajectory, including the tail. At a
// restart the SDK crossfades from its retained parameters. Bound the first
// playback's fade from neutral in canvas pixels, including slower consumers.
function loopFade(rig:HairRig,tracks:number[][],times:number[],tolerance:number) {
  const ranges=rig.surfaces.map(({shapes})=>({shapes,points:new Float64Array(shapes[0]!.direction.length)}));
  const limit=tolerance*0.35;
  function fits(span:number) {
    for(const stride of [1,2]) {
      const played=new Float64Array(tracks.length);
      for(let i=0;i<times.length && times[i]!<span;i+=stride) {
        const weight=0.5-0.5*Math.cos(Math.PI*times[i]!/span);
        let k=0;
        for(const {shapes,points} of ranges) {
          points.fill(0);
          for(const shape of shapes) {
            const goal=tracks[k]![i]!;
            played[k]!+=(goal-played[k]!)*weight;
            const diff=(played[k]!-goal)*shape.extent/100;
            if(diff!==0) for(let v=0;v<points.length;v++) points[v]!+=diff*shape.direction[v]!;
            k++;
          }
          for(let v=0;v<points.length;v+=2) if(Math.hypot(points[v]!,points[v+1]!)>limit) return false;
        }
      }
    }
    return true;
  }
  for(let span=Math.min(0.75,times.at(-1)!/4);span>=1/60;span*=0.75) if(fits(span)) return span;
  return 0;
}

/** Bake a series of primary input poses to standard Cubism parameter curves.
 * No sampled vertices are stored in a motion file. */
export function appendHairMotion(rig:HairRig,doc:CubismMotionJson,frames:Iterable<HairFrame>,tolerance:number) {
  // Parent tracks already have their own easing. Applying the bridge's
  // additional half-second envelope would desynchronize the whole chain.
  for(const curve of doc.Curves) curve.FadeInTime=curve.FadeOutTime=0;
  const player=hairPlayer(rig), shapes=rig.surfaces.flatMap(s=>s.shapes);
  const tracks=shapes.map(()=>[] as number[]);
  const times:number[]=[];
  let maxResidual=0;
  for(const {time,parameters} of frames) {
    if(time<0 || time<=(times.at(-1)??-1)) throw Error("发束动作时间必须递增。");
    const {values,residualPixels}=player.sample(time,parameters);
    maxResidual=Math.max(maxResidual,residualPixels);
    times.push(time);
    for(const [j,s] of shapes.entries()) tracks[j]!.push(values[s.id]!);
  }
  if(maxResidual>tolerance || !Number.isFinite(maxResidual)) throw Error("发束动作未达到目标精度，最大残差 "+maxResidual+" px。");
  if(times.length<2 || times[0]!==0 || Math.abs(times.at(-1)!-doc.Meta.Duration)>1e-5) throw Error("发束采样没有覆盖完整动作。");
  const fade=doc.Meta.Loop?loopFade(rig,tracks,times,tolerance):0;
  for(const [j,shape] of shapes.entries()) {
    const track=tracks[j]!;
    const segments=[0,track[0]!];
    // Bound per-component simplification error in pixel units. The directions
    // are orthogonal, so total L2 error is bounded by the root sum of squares.
    const epsilon=Math.min(0.008,tolerance*0.03)*100/(shape.extent*Math.sqrt(shapes.length));
    const keep=new Set([0,track.length-1]);
    const ranges:Array<[number,number]>=[[0,track.length-1]];
    while(ranges.length) {
      const [a,b]=ranges.pop()!;
      let error=epsilon,mid=-1;
      for(let i=a+1;i<b;i++) {
        const expected=track[a]!+(track[b]!-track[a]!)*(times[i]!-times[a]!)/(times[b]!-times[a]!);
        const value=Math.abs(expected-track[i]!);
        if(value>error){mid=i;error=value;}
      }
      if(mid!==-1){keep.add(mid);ranges.push([a,mid],[mid,b]);}
    }
    if(keep.size===2 && Math.abs(track[0]!)<1e-9 && Math.abs(track.at(-1)!)<1e-9) continue;
    for(const i of [...keep].sort((a,b)=>a-b).slice(1)) segments.push(0,times[i]!,track[i]!);
    doc.Curves.push({Target:"Parameter",Id:shape.id,Segments:segments.map(n=>Number(n.toFixed(7))),FadeInTime:fade,FadeOutTime:0});
    doc.Meta.TotalSegmentCount+=keep.size-1;
    doc.Meta.TotalPointCount+=keep.size;
  }
  doc.Meta.CurveCount=doc.Curves.length;
  doc.Meta.Fps=60;
  return maxResidual;
}

function* behaviorFrames(project:PuppetLoomProject,duration:number,id?:string):Generator<HairFrame> {
  const controller=new ModelPhysicsController(project);
  const n=Math.max(1,Math.ceil(duration*60-1e-8));
  for(let i=0;i<=n;i++){
    const time=i===n?duration:i/60;
    const sample=controller.sample({...neutralMotionState,...(id?{behavior:{id,timeSeconds:time}}:{})},time);
    yield {time,parameters:sample.parameters??resolveParameterValues(project,sample)};
  }
}

export async function writeHairRuntime(output:string,source:PuppetLoomProject,rig:HairRig,sidecars:CubismGeneratedSidecars,tolerance:number) {
  const folder=join(output,"puppetloom","hair");
  await mkdir(folder,{recursive:true});
  const runtime="puppetloom/hair/driver.mjs";
  const here=dirname(fileURLToPath(import.meta.url));
  const ext=import.meta.url.endsWith(".ts")?"ts":"js";
  const {build}=await import("esbuild");
  const bundle=await build({stdin:{resolveDir:here,contents:
    'import {bindHairModel,bindPixiHairModel} from "./cubism-hair-runtime.'+ext+'";\n'+
    'const rig='+JSON.stringify(rig)+';\nexport function createHairDriver(model){return bindHairModel(rig,model)}'+
    '\nexport function attachPixiHair(model){return bindPixiHairModel(rig,model)}\nexport {createHairDriver as createDynamicsDriver,attachPixiHair as attachPixiDynamics}'},
    bundle:true,write:false,platform:"browser",target:"es2022",format:"esm",minify:true});
  await writeFile(join(output,runtime),bundle.outputFiles[0]!.contents);
  const forms="puppetloom/hair/forms.json";
  await writeFile(join(output,forms),JSON.stringify(rig.surfaces.map(s=>({layerId:s.layerId,forms:hairForms(s)}))));
  sidecars.displayInfo.document.ParameterGroups.push({Id:"GroupPLHair",GroupId:"",Name:"Secondary motion"});
  for(const p of hairParameters(rig)) sidecars.displayInfo.document.Parameters.push({Id:p.id,Name:p.name,GroupId:"GroupPLHair"});
  const idleId="PuppetLoomHairIdle";
  const hasIdle=source.model.behaviors.some(b=>b.autoplay);
  if(!hasIdle) {
    if(sidecars.motions.some(m=>m.id===idleId)) throw Error("待机动作 ID 冲突 "+idleId);
    sidecars.motions.push({id:idleId,name:"Secondary motion idle",file:"puppetloom/hair/idle.motion3.json",document:{
      Version:3,Meta:{Duration:16,Fps:60,Loop:true,AreBeziersRestricted:true,CurveCount:0,TotalSegmentCount:0,
        TotalPointCount:0,UserDataCount:0,TotalUserDataSize:0},Curves:[],UserData:[]
    }});
  }
  const motions=sidecars.motions.map(m=>{
    const frames=behaviorFrames(source,m.document.Meta.Duration,m.file==="puppetloom/hair/idle.motion3.json"?undefined:m.id);
    const maxProjectionPixels=appendHairMotion(rig,m.document,frames,tolerance);
    const loopFadeInSeconds=m.document.Curves.find(c=>c.FadeInTime>0)?.FadeInTime??0;
    return {id:m.id,file:m.file,loopFadeInSeconds,maxProjectionPixels};
  });
  return {version:1,runtime,forms,motions,idle:hasIdle?null:idleId,
    layers:rig.surfaces.map(s=>({layerId:s.layerId,role:s.role,parameterIds:s.shapes.map(f=>f.id)}))};
}
