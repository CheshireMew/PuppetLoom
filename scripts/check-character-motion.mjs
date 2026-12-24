// Read-only regression for local PSD projects. No textures, calibration writes or exports.
import { readFile } from "node:fs/promises";
import { dirname,resolve } from "node:path";
import * as core from "../packages/core/dist/index.js";

const upgraded=process.argv.includes("--upgraded");
const path=resolve(process.argv.slice(2).find(arg=>arg!=="--upgraded")??"benchmarks/real-characters/corpus.json");
const manifest=core.parseCharacterBenchmarkManifest(JSON.parse(await readFile(path,"utf8")));
if(!manifest.characters.length)throw Error("未登记真实角色。");

function sample(p,controller,frame,control){
  const nowMs=frame*1000/60;
  const runtimeControl={version:1,viewerId:1,capturedAtMs:nowMs,
    sources:[{id:"regression",priority:1,blend:1,updatedAtMs:nowMs,...control}]};
  return core.featureGatedMotionState(p,controller.sampleForRender(frame/60,{primaryMotion:false,nowMs,runtimeControl}));
}
function check(p,entry) {
  const errors=new Set();
  const make=()=>new core.CalmMotionController(p);
  const sides=s=>[s.blinkLeft??s.blink,s.blinkRight??s.blink];
  const closed=s=>Math.min(...sides(s))>.99;
  if(!closed(sample(p,make(),0,{motion:{blink:1}})))errors.add("global blink");
  if(!closed(sample(p,make(),0,{expressions:{"agent-eyes-closed":1}})))errors.add("closed expression");
  const actions=entry.expected.requiredBehaviorIds??[];
  if(actions.includes("action-double-blink")){
    const ctrl=make();
    let count=0,last=false;
    for(let n=0;n<=44;n++){
      const hit=Math.min(...sides(sample(p,ctrl,n,{behavior:{id:"action-double-blink",startedAtMs:0}})))>.93;
      if(hit&&!last)count++;
      last=hit;
    }
    if(count!==2)errors.add("double blink "+count);
  }
  // Compare an action with the identical autonomous motion, not the rest pose.
  const earPixels={};
  if(actions.includes("action-ear-flick")){
    const ctrl=make(),baseline=make();
    const ears=p.layers.filter(l=>l.role===(entry.tags.includes("merged-ears")?"headwear":"ear"));
    if(!ears.length)errors.add("ear target");
    for(let n=0;n<=50;n++){
      const a=sample(p,ctrl,n,{behavior:{id:"action-ear-flick",startedAtMs:0}}), b=sample(p,baseline,n,{});
      for(const layer of ears){
        const on=core.deformedPoints(p,layer,a),off=core.deformedPoints(p,layer,b);
        const d=on.map((v,i)=>({x:(v.x-off[i].x)*p.canvas.width,y:(v.y-off[i].y)*p.canvas.height}));
        const root=layer.pivot;
        const distance=i=>Math.hypot(layer.mesh.points[i].x-root.x,layer.mesh.points[i].y-root.y);
        const pinned=d.reduce((best,_,i)=>distance(i)<distance(best)?i:best,0);
        const max=Math.max(...d.map(v=>Math.hypot(v.x-d[pinned].x,v.y-d[pinned].y)));
        earPixels[layer.id]=Math.max(earPixels[layer.id]??0,+max.toFixed(3));
      }
    }
    for(const [layer,value] of Object.entries(earPixels))if(value<.5)errors.add("inactive "+layer);
  }
  if(p.quality.safetyScale<entry.expected.minSafetyScale)errors.add("global scale");
  const ctrl=make();
  const axisDegrees={},gravityLayers=p.layers.filter(l=>l.hairGravity>0).map(l=>l.id);
  const parts=p.layers.filter(l=>l.flexibleParts?.length);
  let frames=0;
  for(const [headYaw,headPitch,n] of [[1,1,180],[-1,1,180],[1,-1,45],[-1,-1,45],[0,0,60]]){
    for(let i=0;i<n;i++){
      const pose=sample(p,ctrl,frames++,{motion:{headYaw,headPitch,headRoll:0,blink:0,
        ...(upgraded?{bodySway:headYaw*.75,headRoll:headPitch*.45,bodyRoll:headYaw*.28}:{})}});
      if(upgraded)for(const l of parts){
        const frame=core.createDeformationFrameContext(p,pose);
        frame.observeFlex=measurement=>{
          for(const a of measurement.angles){
            const amount=Math.abs(a.appliedDegrees*measurement.scale);
            axisDegrees[a.id]=Math.max(axisDegrees[a.id]??0,+amount.toFixed(3));
          }
        };
        core.deformedAuthoredPoints(p,l,core.evaluateLayerAuthoring(p,l,pose).points,pose,frame);
      }
      const r=core.validatePose(p,"motion",pose);
      for(const e of r.issues)if(e.severity==="error")errors.add(e.layerId+" "+e.message);
    }
  }
  if(upgraded){
    for(const l of parts)for(const a of l.flexibleParts)
      if(!(axisDegrees[a.id]>.01))errors.add("inactive "+a.id);
    if(!gravityLayers.length)errors.add("no gravity");
  }
  return {frames,earPixels,...(upgraded?{axisDegrees,gravityLayers}:{}),scale:p.quality.safetyScale,limits:p.disabledReasons.filter(r=>r.includes("安全限制")),errors:[...errors]};
}
for(const entry of manifest.characters) {
  try{
    const projectDirectory=resolve(dirname(path),entry.project);
    let p=await core.loadProjectRevision(projectDirectory,entry.revision);
    if(upgraded){
      const flex=JSON.parse(await readFile(resolve(dirname(path),"upgrades",entry.id+".json"),"utf8"));
      const plan=core.buildRigExtensionUpgradePlan({project:p,projectDirectory,baseRevision:entry.revision,importedLayers:[],
        options:{includeGravity:true,smoothContour:true,flex}});
      p=core.applySafetyLimits(core.applyCalibrationOverrides(p,plan.patch.overrides));
    }
    const result=check(p,entry);
    console.log(JSON.stringify({character:entry.label,revision:entry.revision,...result}));
    if(result.errors.length)process.exitCode=1;
  }catch(e){console.error(entry.label,e.message);process.exitCode=1;}
}
