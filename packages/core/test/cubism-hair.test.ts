import {beforeAll,describe,expect,it} from "vitest";
import {CalmMotionController} from "../src/calm-motion.js";
import {buildRig,makeGridMesh} from "../src/rig.js";
import {importPsd} from "../src/psd.js";
import {deformedPoints,neutralMotionState} from "../src/deform.js";
import {nativeCubismParameterId,nativeSidecars} from "../src/cubism-native.js";
import {appendHairMotion,hairForms,hairParameters,nativeHairRig,nativeDynamicsRig} from "../src/cubism-hair.js";
import {bindHairModel,bindPixiHairModel} from "../src/cubism-hair-runtime.js";
import {featureGatedMotionState} from "../src/render-contract.js";
import {HairMotion} from "../src/hair-motion.js";
import type {PuppetLoomProject} from "../src/types.js";

let source:PuppetLoomProject;
let ids:Record<string,string>;
beforeAll(async()=>{
  source=buildRig({imported:await importPsd("test/fixtures/semantic.psd"),name:"hair",seed:42,
    source:{originalFileName:"semantic.psd",psdSha256:"0".repeat(64),psdPath:"source/source.psd"}});
  ids=Object.fromEntries(source.model.parameters.map(p=>[p.id,nativeCubismParameterId(p.id)]));
});

describe("native hair transfer",()=>{
  it("preserves the non-hair chains when no hair layer is present",()=>{
    const p=structuredClone(source);
    const bounds={x:.3,y:.3,width:.35,height:.4};
    const roles=["topWear","bottomWear","ear","accessory","headwear","tail"] as const;
    p.layers=roles.map((role,order)=>({
      id:role,role,order,sourceName:role,sourcePath:[role],parentGroup:"root",side:role==="ear"?"right":"center",
      texture:"",blendMode:"normal",opacity:1,bounds,pivot:{x:.45,y:.35},mesh:makeGridMesh(bounds,5,5),
      weights:{head:0,body:0,physics:1,gaze:0}
    }));
    const rig=nativeDynamicsRig(p,ids,.5)!;
    expect(rig.surfaces.map(s=>s.role)).toEqual(roles);
    const params=[...Object.values(ids),...hairParameters(rig).map(s=>s.id)];
    const values=new Float32Array(params.length);
    const driver=bindHairModel(rig,{parameters:{ids:params,values}});
    const controller=new CalmMotionController(p);
    let peak=0;
    for(let i=0;i<90;i++){
      const time=i/60;
      const state=featureGatedMotionState(p,{...neutralMotionState,headYaw:Math.sin(time*5),bodySway:Math.cos(time*7)*.8});
      for(const [id,target] of Object.entries(ids))values[params.indexOf(target)]=state.parameters![id]!*100;
      const motion=controller.advanceSecondary(time,1/60,state);
      expect(driver.update(time)).toBeLessThan(.05);
      if(i%5)continue;
      for(const l of p.layers){
        const src=deformedPoints(p,l,{...state,...motion.channels,secondary:motion.secondary});
        const vertices=deformedPoints(p,l,state).flatMap(v=>[v.x*p.canvas.width,v.y*p.canvas.height]);
        for(const form of hairForms(rig.surfaces.find(s=>s.layerId===l.id))!)
          form.deltas.forEach((v,j)=>vertices[j]!+=v*values[params.indexOf(form.id)]!/100);
        for(const [j,v] of src.entries())peak=Math.max(peak,Math.hypot(v.x*p.canvas.width-vertices[j*2]!,v.y*p.canvas.height-vertices[j*2+1]!));
      }
    }
    expect(peak).toBeLessThan(.05);
  });
  it.each(["strands","legacy"] as const)("preserves signed motion, pins and gravity for %s with host inputs alone",kind=>{
    const p=structuredClone(source);
    const layers=p.layers.filter(l=>["frontHair","backHair"].includes(l.role));
    expect(layers.length).toBeGreaterThanOrEqual(2);
    for (const l of layers) {
      if(kind==="legacy") {
        delete l.hairStrands;
        if(l.role==="backHair") l.role="sideHair";
      } else expect(l.hairStrands?.length).toBeGreaterThan(0);
      l.hairGravity=0.62;
      l.mesh.influences??={};
      l.mesh.influences.pin=l.mesh.points.map((_,i)=>i===1?1:0);
    }
    const rig=nativeHairRig(p,ids,.5)!;
    expect(rig.surfaces.length).toBe(layers.length);
    const params=[...Object.values(ids),...hairParameters(rig).map(s=>s.id)];
    const values=new Float32Array(params.length);
    const driver=bindHairModel(rig,{parameters:{ids:params,values}});
    const solver=new HairMotion(p);
    let amplitude=0,error=0;
    const first:number[]=[];
    const delta=1/60;
    for(let n=0;n<140;n++) {
      const time=n*delta;
      const state=featureGatedMotionState(p,{...neutralMotionState,headYaw:Math.sin(time*6)*.85,headRoll:Math.sin(time*3)*.78,bodyPitch:Math.cos(time*5)*.55});
      for(const [key,id] of Object.entries(ids))values[params.indexOf(id)]=state.parameters![key]!*100;
      if(!n) first.push(...values);
      const before=values.slice(0,Object.keys(ids).length);
      solver.advance(time,delta,state);
      expect(driver.update(time)).toBeLessThan(.05);
      expect(values.slice(0,before.length)).toEqual(before);
      if(n%7!==0)continue;
      const empty={x:[],y:[]};
      const secondary={...solver.sample(),headwear:empty,topCloth:empty,skirt:empty,tail:empty,accessory:empty};
      for(const layer of layers) {
        const native=deformedPoints(p,layer,state);
        const expected=deformedPoints(p,layer,{...state,secondary});
        const positions=native.flatMap(pt=>[pt.x*p.canvas.width,pt.y*p.canvas.height]);
        for(const form of hairForms(rig.surfaces.find(s=>s.layerId===layer.id))!) {
          const amount=values[params.indexOf(form.id)]!/100;
          form.deltas.forEach((d,j)=>positions[j]!+=amount*d);
        }
        for(const [i,v] of expected.entries()) {
          const x=v.x*p.canvas.width,y=v.y*p.canvas.height;
          error=Math.max(error,Math.hypot(positions[2*i]!-x,positions[2*i+1]!-y));
          amplitude=Math.max(amplitude,Math.hypot(native[i]!.x*p.canvas.width-x,native[i]!.y*p.canvas.height-y));
        }
        expect(expected[1]).toEqual(native[1]);
      }
    }
    expect(amplitude).toBeGreaterThan(0.25);
    expect(error).toBeLessThan(.05);
    values.set(first);
    driver.update(0);
    const initial=values.slice();
    driver.update(0);
    expect(values).toEqual(initial);
    driver.reset();
    expect(values.slice(Object.keys(ids).length).every(x=>x===0)).toBe(true);
    driver.update(0);
    expect(values).toEqual(initial);
  });

  it("omits disabled hair and refuses to drive mismatched models",()=>{
    const p=structuredClone(source);
    p.runtime.features.hairPhysics=false;
    expect(nativeHairRig(p,ids,.5)).toBeUndefined();
    const rig=nativeHairRig(source,ids,.5)!;
    expect(()=>bindHairModel(rig,{parameters:{ids:Object.values(ids),values:new Float32Array(Object.keys(ids).length)}})).toThrow(/Missing/);
  });

  it("binds once to the Pixi playback clock and restores neutral shapes on detach",()=>{
    const rig=nativeHairRig(source,ids,.5)!;
    const keys=[...Object.values(ids),...hairParameters(rig).map(p=>p.id)];
    const values=new Float32Array(keys.length);
    const listeners=new Set<()=>void>();
    const model={elapsedTime:10_000,internalModel:{
      coreModel:{parameters:{ids:keys,values}},
      on:(name:string,fn:()=>void)=>{expect(name).toBe("beforeModelUpdate");listeners.add(fn);},
      off:(_name:string,fn:()=>void)=>listeners.delete(fn)
    }};
    bindPixiHairModel(rig,model);
    const subscription=bindPixiHairModel(rig,model);
    expect(listeners.size).toBe(1);
    model.elapsedTime+=16;
    for(const fn of listeners)fn();
    expect(values.some(v=>v!==0)).toBe(true);
    subscription.detach();
    expect(values.every(v=>v===0)).toBe(true);
    expect(listeners.size).toBe(0);
  });

  it("links an auxiliary angle filter ahead of its hair spring",()=>{
    const p=structuredClone(source);
    p.model.physics=[{id:"lag",inputParameterId:"param-head-yaw",outputParameterId:"param-head-roll",name:"Lag",
      response:9,damping:.85,inputScale:1,outputScale:1}];
    const physics=nativeSidecars(p,ids,100,{"param-head-roll":"HairFilter"}).physics!.document;
    expect(physics.Meta).toMatchObject({PhysicsSettingCount:2,TotalInputCount:3,TotalOutputCount:2});
    expect(physics.PhysicsSettings[0]!.Output).toMatchObject([{Destination:{Id:"HairFilter"}}]);
    expect(physics.PhysicsSettings[1]!.Input).toMatchObject([{Source:{Id:"HairFilter"},Weight:100,Type:"Angle"}]);
    expect(physics.PhysicsSettings[1]!.Output).toMatchObject([{Destination:{Id:ids["param-head-roll"]}}]);
  });

  it("preserves the original loop tail, parent timing and rejects incomplete timelines",()=>{
    const rig=nativeHairRig(source,ids,.5)!;
    const project=structuredClone(source);
    project.model.behaviors=[{id:"turn",name:"Turn",duration:1,loop:true,tracks:[
      {target:{kind:"parameter",id:"param-head-yaw"},keyframes:[{time:0,value:0},{time:.5,value:.6},{time:1,value:0}]}
    ]}];
    const doc=nativeSidecars(project,ids).motions[0]!.document;
    const parents=doc.Curves.map(c=>c.Segments.slice());
    const frames=Array.from({length:61},(_,i)=>({time:doc.Meta.Duration*i/60,parameters:{"param-head-yaw":Math.sin(i/10)}}));
    expect(()=>appendHairMotion(rig,structuredClone(doc),frames.slice(1),.5)).toThrow(/覆盖/);
    expect(appendHairMotion(rig,doc,frames,.5)).toBeLessThan(.05);
    expect(doc.Curves.slice(0,parents.length).map(c=>c.Segments)).toEqual(parents);
    expect(doc.Curves.slice(0,parents.length).every(c=>c.FadeInTime===0 && c.FadeOutTime===0)).toBe(true);
    const hair=doc.Curves.slice(parents.length);
    expect(hair.some(c=>c.Segments.at(-1)!==c.Segments[1])).toBe(true);
    expect(hair.some(c=>c.FadeInTime>0 && c.FadeOutTime===0)).toBe(true);
    expect(doc.Meta.CurveCount).toBe(doc.Curves.length);
    expect(doc.Meta.CurveCount).toBeGreaterThan(parents.length);
    for(const curve of doc.Curves.slice(parents.length)) {
      expect(curve.Segments.at(-2)).toBe(doc.Meta.Duration);
    }
  });
});
