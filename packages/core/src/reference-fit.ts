import { z } from "zod";
import { applyAuthoringOperations } from "./authoring.js";
import { safeBendScale } from "./bend-limit.js";
import { deformedPoints, neutralMotionState } from "./deform.js";
import { sampleLocation } from "./mesh.js";
import { authoringPatchSchema } from "./schema.js";
import { compileShapeGuide } from "./shape-guides.js";
import type { AuthoringPatch, ModelBinding, Point, PuppetLoomProject } from "./types.js";

const coordinate = z.number().finite();
const unit = coordinate.min(0).max(1), pose = coordinate.min(-1).max(1);
export const referenceFitSchema = z.object({
  baseRevision: z.number().int().nonnegative(), layerId: z.string().min(1),
  mode: z.enum(["pitch","joint"]), radiusPixels: coordinate.positive(),
  landmarks: z.array(z.object({ id:z.string().min(1), uv:z.object({x:unit,y:unit}).strict(),
    fixed:z.boolean().optional() }).strict()).min(1).max(64),
  samples: z.array(z.object({
    yaw: pose, pitch: pose, holdout:z.boolean().optional(),
    points:z.record(z.string(), z.object({x:coordinate,y:coordinate}).strict())
  }).strict()).min(2).max(100)
}).strict();

const key = (yaw:number,pitch:number) => yaw + "," + pitch;
function errors(d:Point[]) {
  const mean = (v:number[]) => v.reduce((a,b) => a+b,0) / v.length;
  const dx = mean(d.map(p=>p.x)), dy = mean(d.map(p=>p.y));
  return { rmsPixels:Math.sqrt(mean(d.map(p=>p.x**2+p.y**2))),
    shapeRmsPixels:Math.sqrt(mean(d.map(p=>(p.x-dx)**2+(p.y-dy)**2))), translation:{x:dx,y:dy},
    maxPixels:Math.max(...d.map(p=>Math.hypot(p.x,p.y))) };
}

/** The references are measured on aligned images in canvas pixels. We only
 * learn the change relative to a measured baseline, never its absolute position. */
export function fitReference(project:PuppetLoomProject, input:unknown) {
  const spec = referenceFitSchema.parse(input);
  const layer = project.layers.find(l=>l.id===spec.layerId);
  if (!layer || layer.locked) throw Error("请指定可编辑图层。");
  const {width,height} = project.canvas, mesh = layer.mesh;
  const axes = ["head-yaw","head-pitch"].map(s=>{
    const p = project.model.parameters.find(p=>p.semantic===s);
    if (!p || p.min !== -1 || p.default !== 0 || p.max !== 1) throw Error("需要范围为 -1..1 的头部参数 "+s);
    return p.id;
  }) as [string,string];
  const ids = new Set(spec.landmarks.map(l=>l.id));
  if (ids.size!==spec.landmarks.length || spec.landmarks.every(l=>l.fixed)) throw Error("标记须唯一，至少一个可移动。");
  const locations = spec.landmarks.map(({uv,id})=>{
    const loc = sampleLocation(mesh,uv);
    const at = (vertices:Point[])=>loc.indices.reduce((p,k,j)=>({
      x:p.x+vertices[k]!.x*loc.weights[j]!, y:p.y+vertices[k]!.y*loc.weights[j]!
    }),{x:0,y:0});
    const q = at(mesh.uvs);
    if (loc.weights.some(w=>w < -1e-6) || Math.hypot(q.x-uv.x,q.y-uv.y)>1e-6) throw Error(id+" 没有 UV 三角形覆盖。");
    return at;
  });
  const samples = spec.samples, training = samples.filter(s=>!s.holdout);
  const poses = new Map(samples.map(s=>[key(s.yaw,s.pitch),s]));
  const xs = [...new Set(training.map(s=>s.yaw))], ys = [...new Set(training.map(s=>s.pitch))];
  if (poses.size!==samples.length || training.length!==xs.length*ys.length || !xs.includes(0) || !ys.includes(0)
      || ys.length<2 || (spec.mode==="joint" && xs.length<2))
    throw Error("训练样本必须是包含中立行列、无重复姿态的完整转头×俯仰网格。");
  for (const s of samples) {
    if (Object.keys(s.points).some(id=>!ids.has(id)) || spec.landmarks.some(l=>!l.fixed && !s.points[l.id]))
      throw Error("姿态 "+key(s.yaw,s.pitch)+" 的参考点与标记不匹配。");
  }
  const matching = project.model.bindings.filter(b=>b.target.kind==="layer" && b.target.id===layer.id &&
    axes.every(id=>b.parameterIds.includes(id)));
  if (matching.length>1 || matching[0]?.blinkMode) throw Error("存在多套或条件式头部绑定，请先明确控制表面。");
  let binding:ModelBinding;
  if (matching.length) {
    const b = matching[0]!;
    let working = project;
    for (const [id,values] of [[axes[0],xs],[axes[1],ys]] as const) for (const value of values)
      working = applyAuthoringOperations(working,[{op:"insert-binding-key",bindingId:b.id,parameterId:id,value}]);
    binding = structuredClone(working.model.bindings.find(item=>item.id===b.id)!);
  } else {
    const id = "reference-"+layer.id;
    if (project.model.bindings.some(b=>b.id===id)) throw Error("绑定 ID 冲突 "+id);
    binding = {id,target:{kind:"layer",id:layer.id},parameterIds:axes,
      keyforms:training.map(s=>({values:[s.yaw,s.pitch]}))};
  }
  type Sample = typeof samples[number];
  const evaluate = (p:PuppetLoomProject,s:Sample)=>deformedPoints(p,p.layers.find(l=>l.id===layer.id)!,
    {...neutralMotionState,headYaw:s.yaw,headPitch:s.pitch});
  const before = new Map(samples.map(s=>[s,evaluate(project,s)]));
  const targets = new Map(samples.map(s=>{
    const ref = poses.get(key(spec.mode==="joint"?0:s.yaw,0));
    if (!ref || (!s.holdout && ref.holdout)) throw Error("缺少同一转头角的零俯仰参考。");
    return [s,locations.map((at,i)=>{
      const mark=spec.landmarks[i]!;
      if (mark.fixed) return at(before.get(s)!);
      const a=at(before.get(ref)!), start=ref.points[mark.id]!, end=s.points[mark.id]!;
      return {x:a.x+(end.x-start.x)/width, y:a.y+(end.y-start.y)/height};
    })] as const;
  }));
  const residual = (s:Sample,points:Point[])=>locations.map((at,i)=>{
    const p=at(points), target=targets.get(s)![i]!;
    return {x:(target.x-p.x)*width, y:(target.y-p.y)*height};
  });
  const proposed = (b:ModelBinding)=>applyAuthoringOperations(project,[{op:"upsert-binding",binding:b}]);
  const fitted = training.filter(s=>s.pitch!==0 || spec.mode==="joint" && s.yaw!==0);
  const steps:number[] = [];
  let current = proposed(binding);
  for (let iteration=0;iteration<5;iteration++) {
    const points=fitted.map(s=>evaluate(current,s));
    const loss=errors(fitted.flatMap((s,i)=>residual(s,points[i]!))).rmsPixels;
    if (loss<0.01) break;
    const corrections=fitted.map((s,i)=>{
      const d=residual(s,points[i]!);
      const guide=compileShapeGuide({kind:"fit-landmarks",radiusPixels:spec.radiusPixels,points:locations.map((at,j)=>{
        const source=at(mesh.points);
        return {source,label:spec.landmarks[j]!.id,target:{x:source.x+d[j]!.x/width,y:source.y+d[j]!.y/height}};
      })},project.canvas);
      return mesh.points.map(p=>{const q=guide(p);return {x:q.x-p.x,y:q.y-p.y};});
    });
    let improved=false;
    for (let gain=1;gain>=1/32;gain/=2) {
      const next=structuredClone(binding);
      for (const [i,s] of fitted.entries()) {
        const k=next.keyforms.find(f=>f.values[next.parameterIds.indexOf(axes[0])]===s.yaw && f.values[next.parameterIds.indexOf(axes[1])]===s.pitch)!;
        for (const [vertex,d] of corrections[i]!.entries()) {
          if (Math.abs(d.x)+Math.abs(d.y)<1e-12) continue;
          const deltas=k.meshPointDeltas??={}, prev=deltas[vertex]??{x:0,y:0};
          deltas[vertex]={x:prev.x+d.x*gain,y:prev.y+d.y*gain};
        }
      }
      const candidate=proposed(next), moved=fitted.map(s=>evaluate(candidate,s));
      if (moved.some((v,i)=>safeBendScale(before.get(fitted[i]!)!,v,mesh.triangles,0.1,mesh.points).scale<1)) continue;
      if (errors(fitted.flatMap((s,i)=>residual(s,moved[i]!))).rmsPixels>=loss-1e-7) continue;
      current=candidate; binding=next; steps.push(gain); improved=true; break;
    }
    if (!improved) break;
  }
  const rows=samples.map(s=>{
    const v=evaluate(current,s);
    return {yaw:s.yaw,pitch:s.pitch,holdout:!!s.holdout,
      baseline:errors(residual(s,before.get(s)!)),proposal:errors(residual(s,v)),
      safe:safeBendScale(before.get(s)!,v,mesh.triangles,0.1,mesh.points).scale===1};
  });
  const summary=(selection:Sample[])=>selection.length ? {
    baseline:errors(selection.flatMap(s=>residual(s,before.get(s)!))),
    proposal:errors(selection.flatMap(s=>residual(s,evaluate(current,s)))) } : null;
  const holdout = summary(samples.filter(s=>s.holdout));
  // The audit persists twelve named previews. The renderer adds the complete
  // key grid and its midpoints, so reserve named slots for unseen poses first.
  const previews = [...samples.filter(s=>s.holdout), ...training].slice(0,12);
  const patch:AuthoringPatch={version:1,baseRevision:spec.baseRevision,label:("参考姿态拟合 · "+layer.id).slice(0,160),
    operations:[{op:"upsert-binding",binding}],
    previews:previews.map((s,i)=>({id:"pose-"+i,label:(s.holdout?"留出 ":"训练 ")+key(s.yaw,s.pitch),
      parameters:{[axes[0]]:s.yaw,[axes[1]]:s.pitch}}))};
  authoringPatchSchema.parse(patch);
  return {patch,report:{layerId:layer.id,baseRevision:spec.baseRevision,mode:spec.mode,steps,training:summary(fitted),holdout,rows,
    status:!steps.length?"no-improvement":rows.some(r=>!r.safe)?"blocked":
      holdout && holdout.proposal.rmsPixels>holdout.baseline.rmsPixels+0.01?"holdout-regressed":"awaiting-visual-review"}};
}

const sharedLayer=referenceFitSchema.pick({layerId:true,samples:true}).extend({
  landmarks:z.array(referenceFitSchema.shape.landmarks.element.extend({
    joint:z.string().min(1).optional(), confidence:coordinate.positive().max(1).default(1)
  })).min(1).max(64)
});
export const referenceSetSchema=referenceFitSchema.pick({baseRevision:true,mode:true,radiusPixels:true})
  .extend({layers:z.array(sharedLayer).min(2).max(32)}).strict();

/** A joint names coincident features, e.g. one lid corner on two meshes.
 * Fit displacements, retaining the original offset between the painted parts.
 * Other landmarks follow the project's own projected depth and authored pose. */
export function fitReferenceSet(project:PuppetLoomProject,input:unknown) {
  if(!input||typeof input!=="object"||!("layers" in input))return fitReference(project,input);
  const {layers,...settings}=referenceSetSchema.parse(input);
  const ids=new Set(layers.map(l=>l.layerId));
  if(ids.size!==layers.length)throw Error("联合拟合中图层不可重复。");
  const grid=layers[0]!.samples;
  const byPose=layers.map(l=>new Map(l.samples.map(s=>[key(s.yaw,s.pitch),s])));
  if(byPose.some(m=>m.size!==grid.length||grid.some(s=>{
    const other=m.get(key(s.yaw,s.pitch));return !other||!!other.holdout!==!!s.holdout;
  })))throw Error("联合拟合必须使用相同姿态和留出分组。");
  const joints=new Map<string,{index:number;id:string;confidence:number;uv:Point}[]>();
  for(const [index,l] of layers.entries())for(const m of l.landmarks)if(m.joint){
    const group=joints.get(m.joint)??[];
    if(m.fixed||group.some(v=>v.index===index))throw Error("每个联合锚点在每层只能引用一个可动标记。");
    group.push({index,id:m.id,confidence:m.confidence,uv:m.uv});joints.set(m.joint,group);
  }
  if(!joints.size||[...joints.values()].some(g=>g.length<2))throw Error("每个 joint 至少需要两层的对应标记。");
  let worstDisagreement=0;
  for(const group of joints.values())for(const s of grid){
    if(s.holdout||s.pitch===0&&(settings.mode==="pitch"||s.yaw===0))continue;
    const observed=group.map(({index,id,confidence})=>{
      const origin=byPose[index]!.get(key(settings.mode==="joint"?0:s.yaw,0));
      const end=byPose[index]!.get(key(s.yaw,s.pitch))!.points[id],start=origin?.points[id];
      if(!start||origin?.holdout||!end)throw Error("联合标记缺少训练坐标或基准 "+id);
      return {start,end,confidence,x:end.x-start.x,y:end.y-start.y};
    });
    // Huber reweighting prevents one bad annotation dominating the joint.
    let x=0,y=0;
    for(let iter=0;iter<6;iter++){
      let dx=0,dy=0,total=0;
      for(const o of observed){
        const w=o.confidence/(iter?Math.max(1,Math.hypot(o.x-x,o.y-y)/2):1);
        dx+=o.x*w;dy+=o.y*w;total+=w;
      }
      x=dx/total;y=dy/total;
    }
    for(const o of observed){
      worstDisagreement=Math.max(worstDisagreement,Math.hypot(o.x-x,o.y-y));
      o.end.x=o.start.x+x;o.end.y=o.start.y+y;
    }
  }
  const fits=layers.map(l=>fitReference(project,{...settings,...l,
    landmarks:l.landmarks.map(({id,uv,fixed})=>({id,uv,fixed}))}));
  const patch:AuthoringPatch={...fits[0]!.patch,label:"头部多图层联合拟合",
    operations:fits.filter(f=>f.report.steps.length).flatMap(f=>f.patch.operations)};
  const blocked=fits.find(f=>["holdout-regressed","blocked"].includes(f.report.status));
  let status=blocked?.report.status??(patch.operations.length?"awaiting-visual-review":"no-improvement");
  let maxJointDriftPixels=0,baselineDriftPixels=0;
  if(patch.operations.length){
    authoringPatchSchema.parse(patch);
    const candidate=applyAuthoringOperations(project,patch.operations);
    const axis=(name:"yaw"|"pitch")=>{
      const v=[...new Set(grid.filter(s=>!s.holdout).map(s=>s[name]))].sort((a,b)=>a-b);
      return v.concat(v.slice(1).map((x,i)=>(x+v[i]!)/2));
    };
    const {width,height}=project.canvas;
    const posed=(p:PuppetLoomProject,yaw:number,pitch:number)=>layers.map(l=>{
      const layer=p.layers.find(a=>a.id===l.layerId)!;
      return deformedPoints(p,layer,{...neutralMotionState,headYaw:yaw,headPitch:pitch});
    });
    const drift=(points:Point[][],origins:Point[][])=>{
      let worst=0;
      for(const group of joints.values()){
        const delta=group.map(({index,uv})=>{
          const mesh=project.layers.find(l=>l.id===layers[index]!.layerId)!.mesh;
          const at=sampleLocation(mesh,uv);
          return at.indices.reduce((d,i,k)=>{
            const p=points[index]![i]!,q=origins[index]![i]!,w=at.weights[k]!;
            return {x:d.x+(p.x-q.x)*w*width,y:d.y+(p.y-q.y)*w*height};
          },{x:0,y:0});
        });
        for(const a of delta)for(const b of delta)worst=Math.max(worst,Math.hypot(a.x-b.x,a.y-b.y));
      }
      return worst;
    };
    for(const x of axis("yaw")){
      const ref=posed(project,settings.mode==="joint"?0:x,0);
      for(const y of axis("pitch")){
        const a=posed(project,x,y),b=posed(candidate,x,y);
        baselineDriftPixels=Math.max(baselineDriftPixels,drift(a,ref));
        maxJointDriftPixels=Math.max(maxJointDriftPixels,drift(b,ref));
        for(const [i,l] of layers.entries()){
          const mesh=project.layers.find(v=>v.id===l.layerId)!.mesh;
          if(safeBendScale(a[i]!,b[i]!,mesh.triangles,.1,mesh.points).scale<1)status="blocked";
        }
      }
    }
    if(maxJointDriftPixels>Math.max(.5,baselineDriftPixels+.01))status="blocked";
  }
  return {patch,report:{...settings,status,baselineDriftPixels,maxJointDriftPixels,
    joints:[...joints.keys()],worstDisagreement,layers:fits.map(f=>f.report)}};
}
