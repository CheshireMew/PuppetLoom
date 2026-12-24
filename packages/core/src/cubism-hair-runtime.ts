import { evaluateLayerAuthoringResolved } from "./model.js";
import { deformedAuthoredPoints, neutralMotionState } from "./deform.js";
import type { HairState } from "./hair-motion.js";
import { CalmMotionController } from "./calm-motion.js";
import { featureGatedMotionState } from "./render-contract.js";
import type { LayerBinding, MotionState, PuppetLoomProject, SecondaryMotionState } from "./types.js";

export interface HairShape { id:string; direction:number[]; extent:number }
export interface HairSurface { layerId:string; role?:string; shapes:HairShape[] }
export interface HairRig {
  version:1;
  project:PuppetLoomProject;
  surfaces:HairSurface[];
  parameterIds:Record<string,string>;
  scale:number;
}

export function hairDelta(project:PuppetLoomProject, layer:LayerBinding, state:MotionState, hair:HairState | SecondaryMotionState, ears:Partial<MotionState>={}):number[] {
  // The two evaluations differ only in the chain state. This leaves the authored
  // turn, ear/face actions, gravity, flex springs and safety limits in the base.
  const empty={x:[],y:[]};
  const secondary:SecondaryMotionState="skirt" in hair?hair:{...hair,headwear:empty,topCloth:empty,skirt:empty,tail:empty,accessory:empty};
  const authored=evaluateLayerAuthoringResolved(project,layer,state).points;
  const base=deformedAuthoredPoints(project,layer,authored,state);
  const moved=deformedAuthoredPoints(project,layer,authored,{...state,...ears,secondary});
  const values=new Array<number>(base.length*2);
  for (let i=0;i<base.length;i++) {
    values[2*i]=(moved[i]!.x-base[i]!.x)*project.canvas.width;
    values[2*i+1]=(moved[i]!.y-base[i]!.y)*project.canvas.height;
  }
  return values;
}

export function dot(a:number[],b:number[]) {
  let value=0;
  for(let j=0;j<a.length;j++) value+=a[j]!*b[j]!;
  return value;
}

/** One controller per model. Only parent pose/ordinary parameters enter from
 * the host. No source animation frames or precomputed source spring outputs. */
export function hairPlayer(rig:HairRig) {
  const {project}=rig;
  const motion=new CalmMotionController(project);
  const surfaces=rig.surfaces.map(surface=>({
    layer:project.layers.find(l=>l.id===surface.layerId)!,shapes:surface.shapes
  }));
  let last:number|undefined, particles:ReturnType<typeof motion.advanceSecondary>|undefined;
  const reset=()=>{motion.reset();last=undefined;};
  function sample(time:number,parameters:Record<string,number>) {
    if (!Number.isFinite(time) || time<0) throw Error("Invalid hair simulation time");
    if (last!==undefined && time<last) reset();
    const state=featureGatedMotionState(project,{...neutralMotionState,parameters});
    if (last!==time) {
      const delta=!last ? 1/60 : Math.max(1/240,Math.min(0.05,time-last));
      particles=motion.advanceSecondary(time,delta,state);
      last=time;
    }
    const {earLeftX,earLeftY,earRightX,earRightY}=particles!.channels;
    const ears={earLeftX,earLeftY,earRightX,earRightY};
    const values:Record<string,number>={};
    let residualPixels=0;
    for (const {layer,shapes} of surfaces) {
      const residual=hairDelta(project,layer,state,particles!.secondary,ears);
      for (const shape of shapes) {
        const amount=Math.max(-shape.extent,Math.min(shape.extent,dot(residual,shape.direction)));
        values[shape.id]=amount*100/shape.extent;
        for(let j=0;j<residual.length;j++) residual[j]!-=amount*shape.direction[j]!;
      }
      for(let j=0;j<residual.length;j+=2) residualPixels=Math.max(residualPixels,Math.hypot(residual[j]!,residual[j+1]!));
    }
    return {values,residualPixels};
  }
  return {sample,reset};
}

interface CoreModel {
  parameters:{ids:readonly string[];values:Float32Array};
}

/** Call after input/motion and physics, before Core.update(). This writes only
 * blend-shape parameters and never mutates a drawable or a texture. */
export function bindHairModel(rig:HairRig, model:CoreModel | {getModel():CoreModel}) {
  if (rig.version!==1) throw Error("Unsupported hair rig");
  const raw="getModel" in model ? model.getModel() : model;
  const params=raw.parameters;
  const index=(id:string)=>{
    const i=params.ids.indexOf(id);
    if(i<0) throw Error("Missing hair rig parameter "+id);
    return i;
  };
  const inputs=Object.entries(rig.parameterIds).map(([name,id])=>({name,slot:index(id)}));
  const outputs=rig.surfaces.flatMap(s=>s.shapes.map(shape=>({name:shape.id,slot:index(shape.id)})));
  const player=hairPlayer(rig);
  return {
    update(timeSeconds:number) {
      const values:Record<string,number>={};
      for(const {name,slot} of inputs) values[name]=params.values[slot]!/rig.scale;
      const result=player.sample(timeSeconds,values);
      for(const {name,slot} of outputs) params.values[slot]=result.values[name]!;
      return result.residualPixels;
    },
    reset() {
      player.reset();
      for(const {slot} of outputs) params.values[slot]=0;
    }
  };
}

interface PixiModel {
  elapsedTime:number;
  internalModel:{
    coreModel:Parameters<typeof bindHairModel>[1];
    on(name:"beforeModelUpdate",fn:()=>void):void;
    off(name:"beforeModelUpdate",fn:()=>void):void;
  };
}

/** Use the host playback clock, including pauses. One subscription per instance. */
const subscriptions=new WeakMap<PixiModel,()=>void>();
export function bindPixiHairModel(rig:HairRig,model:PixiModel) {
  subscriptions.get(model)?.();
  const host=model.internalModel;
  const driver=bindHairModel(rig,host.coreModel);
  let start=model.elapsedTime;
  let active=true;
  function update() {
    if(model.elapsedTime<start) start=model.elapsedTime;
    driver.update((model.elapsedTime-start)/1000);
  }
  function detach() {
    if(!active) return;
    active=false;
    host.off("beforeModelUpdate",update);
    subscriptions.delete(model);
    driver.reset();
  }
  host.on("beforeModelUpdate",update);
  subscriptions.set(model,detach);
  return {detach,reset(){start=model.elapsedTime;driver.reset();}};
}
