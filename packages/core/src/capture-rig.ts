import { placeArm, insertArmDrawings, type ArmPlacement } from "./capture-arm.js";
import type { LayerBinding, MotionState, Point, PuppetLoomProject } from "./types.js";
import type { CaptureRig } from "./schema.js";
import { handJointKeys, armDepthKeys, jointMotionKeys, type JointKey, type RuntimeMotionInput } from "./runtime-control.js";

export type { CaptureRig };
type Chain = CaptureRig["chains"][number];
export interface CapturePose {
  arms?: Partial<Record<Chain["side"],ArmPlacement>>;
  joints: Partial<Record<JointKey,number>>;
  lag: Partial<Record<JointKey,number>>;
}

const clamp = (n: number, low=-1, high=1) => Math.min(high, Math.max(low,n));
const smooth = (t: number) => { const x = clamp(t,0); return x*x*(3-2*x); };
const rad = Math.PI / 180;
const articulatedKeys = new Set<JointKey>([...handJointKeys,...armDepthKeys]);
type Spring = { x: number; v: number };

/** Independent of behavior time. The same live channels feed both skeleton and fabric. */
export class CaptureController {
  private springs = new Map<string,Spring>();
  private arms: NonNullable<CapturePose["arms"]> = {};
  private previous = new Map<JointKey,number>();
  private lastTime: number | undefined;

  reset() {
    this.springs.clear();
    this.previous.clear();
    this.arms = {};
    this.lastTime = undefined;
  }

  private spring(id: string, target: number, dt: number, hz: number, damping: number) {
    const s = this.springs.get(id) ?? { x:0, v:0 };
    const omega = 2*Math.PI*hz;
    const steps = Math.max(1, Math.ceil(dt*omega*Math.max(1,damping)*4));
    const h = dt/steps;
    for (let i=0;i<steps;i++) {
      s.v += ((target-s.x)*omega*omega - 2*damping*omega*s.v)*h;
      s.x += s.v*h;
    }
    this.springs.set(id,s);
    return s.x;
  }

  advance(project: PuppetLoomProject, input: RuntimeMotionInput, time: number,
    tracked: Pick<MotionState,"bodySway"|"bodyRoll"|"bodyPitch"|"headYaw"|"headRoll"|"headPitch">) {
    const rig = project.model?.captureRig;
    if (!rig || project.runtime.features.upperBodyTracking === false) return;
    if (this.lastTime !== undefined && (time < this.lastTime || time-this.lastTime > .5)) {
      this.reset();
    }
    const dt = this.lastTime === undefined ? 1/60 : Math.min(.1,time-this.lastTime);
    this.lastTime = time;
    const joints: CapturePose["joints"] = {};
    const lag: CapturePose["lag"] = {};
    const targets = { ...input };
    // A wrist-only tracker or gamepad cannot specify the elbow plane.
    // Preserve it as a fallback, never stack it on top of a measured shoulder.
    for (const side of ["Left","Right"] as const) {
      if (targets[`shoulder${side}`] !== undefined) continue;
      const arm = input[`arm${side}`], y = input[`hand${side}Y`], x = input[`hand${side}X`];
      if (arm === undefined && x === undefined && y === undefined) continue;
      const lift = Math.max(arm ?? 0, y === undefined ? 0 : (1-y)/2);
      const spread = (side === "Left" ? 1 : -1)*(x ?? 0);
      targets[`shoulder${side}`] = clamp(.46*lift + .14*spread);
      targets[`elbow${side}`] ??= clamp(.72*lift - .16*spread);
    }
    for (const key of jointMotionKeys) {
      const value = targets[key];
      // An absent normal or bend must return to the inferred resting pose.
      // Zero explicitly selects the edge of the hand or a straight digit.
      if (articulatedKeys.has(key)) {
        if (value !== undefined) joints[key] = value;
        continue;
      }
      const was = this.previous.get(key);
      if (value === undefined && was === undefined) continue;
      const now = clamp(value ?? was!*Math.exp(-dt/.09));
      if (value === undefined && Math.abs(now)<.0005) this.previous.delete(key);
      else this.previous.set(key,now);
      joints[key] = now;
      if (key.startsWith("shoulder") || key.startsWith("elbow")) {
        lag[key] = this.spring(key, now, dt, key.startsWith("shoulder") ? 4.2 : 3.1, .74) - now;
      }
    }
    const active = Object.keys(joints).length > 0;
    const parameters: Record<string,number> = {};
    const sources = { ...targets, ...tracked, ...joints };
    for (const [i, response] of rig.responses.entries()) {
      const key = "response"+i;
      // A measured knee (even an explicit zero) must not claim an untracked
      // hand, or erase a lean authored on the active timeline.
      const driven = targets[response.input] !== undefined || Object.hasOwn(joints, response.input);
      if (!driven && !this.springs.has(key)) continue;
      const value = driven ? sources[response.input] ?? 0 : 0;
      const delayed = this.spring(key,value,dt,response.frequency,response.damping);
      const spring = this.springs.get(key)!;
      if (!driven && Math.abs(delayed)+Math.abs(spring.v)<.0001) {
        this.springs.delete(key);
        continue;
      }
      const id = response.parameter;
      const initial = parameters[id] ?? project.model.parameters.find(p=>p.id===id)!.default;
      parameters[id] = initial + response.follow*delayed + response.drag*(delayed-value);
    }
    const arms: NonNullable<CapturePose["arms"]> = {};
    for (const chain of rig.chains) {
      const s=chain.side;
      const articulated = chain.drawings?.sleeveParts &&
        [...articulatedKeys].some(key=>key.endsWith(s) && joints[key]!==undefined);
      if (!chain.drawings || (!articulated && joints[`shoulder${s}`]===undefined && joints[`elbow${s}`]===undefined && joints[`wrist${s}`]===undefined && joints[`forearm${s}X`]===undefined)) continue;
      arms[s]=placeArm(project.canvas,chain,{...targets,...joints},this.arms[s],dt);
    }
    this.arms=arms;
    if (!active && !Object.keys(parameters).length) return;
    return { pose: { joints, lag, arms }, parameters };
  }
}

export function captureOrder(project: PuppetLoomProject, layer: LayerBinding, state: MotionState, order: number) {
  if (!state.capture) return order;
  const chain = project.model.captureRig?.chains.find(c=>c.layers.includes(layer.id) || c.tips.includes(layer.id));
  if (!chain || chain.frontOrder === undefined) return order;
  const j = state.capture.joints, s = chain.side;
  const movement = chain.kind === "arm"
    ? Math.abs(j[`shoulder${s}`] ?? 0)+Math.abs(j[`elbow${s}`] ?? 0)
    : (j[`footLift${s}`] ?? 0) + Math.abs(j[`knee${s}`] ?? 0);
  return movement > .035 ? chain.frontOrder + (chain.tips.includes(layer.id) ? .01 : 0) : order;
}

export interface CaptureDrawPass<T> {
  entry: T;
  points?: Point[];
  opacity?: number;
  /** Original index buffer ranges. Both renderers use exactly the same triangles. */
  ranges?: { start:number; count:number }[];
}

/** A painted one-piece arm must pass through a sleeve opening. Its proximal
 * triangles stay behind the torso. The elbow must pass in front of the
 * belt but under the ruffle. Only the distal forearm can cross the cape.
 * Reuse disjoint index ranges and the original texture for all three passes. */
export function captureDrawPasses<T extends {layer: LayerBinding}>(project: PuppetLoomProject,
  state: MotionState, entries: T[], geometry?: (l:LayerBinding)=>Point[], opacity?: (l:LayerBinding)=>number): CaptureDrawPass<T>[] {
  const passes: CaptureDrawPass<T>[] = entries.map(entry=>({entry}));
  if (!state.capture || !project.model?.captureRig) return passes;
  for (const chain of project.model.captureRig.chains) {
    if (chain.kind!=="arm") continue;
    if (chain.drawings && state.capture.arms?.[chain.side] && geometry && opacity) {
      const layer=entries.find(e=>e.layer.id===chain.layers[0])?.layer;
      if(!layer) continue;
      const points=geometry(layer);
      const {width,height}=project.canvas;
      // Recover the posed shoulder from the original mesh, including body sway
      // and authoring offsets, without applying the joint rotation a second time.
      const correction=chainTransform(project,layer,state.capture,chain,0,0);
      let x=0, y=0, total=0;
      for(const [i,rest] of layer.mesh.points.entries()) {
        const dist=Math.hypot((rest.x-chain.root.x)*width,(rest.y-chain.root.y)*height);
        const weight=1/(1+dist**4);
        const d=correction(rest);
        x+=(points[i]!.x-rest.x-d.x)*weight;
        y+=(points[i]!.y-rest.y-d.y)*weight;
        total+=weight;
      }
      if(total) insertArmDrawings(project,state.capture,chain,passes,{x:x/total,y:y/total},opacity(layer));
      continue;
    }
    if (!chain.covers.length || chain.frontOrder===undefined) continue;
    const s = chain.side, j = state.capture.joints;
    if (Math.abs(j[`shoulder${s}`]??0)+Math.abs(j[`elbow${s}`]??0) <= .035) continue;
    const end = passes.reduce((index,p,i)=>chain.covers.includes(p.entry.layer.id) ? i : index,-1);
    if (end < 0) continue;
    const opening = passes.findIndex(p=>chain.covers.includes(p.entry.layer.id) && p.entry.layer.order>chain.frontOrder!);
    const sleeve: CaptureDrawPass<T>[] = [];
    const front: CaptureDrawPass<T>[] = [];
    const {width,height} = project.canvas;
    const dx=(chain.hinge.x-chain.root.x)*width, dy=(chain.hinge.y-chain.root.y)*height;
    for (let i=0;i<end;i++) {
      const pass = passes[i]!, layer=pass.entry.layer;
      if (!chain.layers.includes(layer.id)) continue;
      const {points,triangles} = layer.mesh;
      const depth = points.map(p=>((p.x-chain.root.x)*width*dx+(p.y-chain.root.y)*height*dy)/(dx*dx+dy*dy));
      const distal: NonNullable<typeof pass.ranges> = [];
      const elbow: NonNullable<typeof pass.ranges> = [];
      const proximal: NonNullable<typeof pass.ranges> = [];
      for (let start=0;start<triangles.length;start+=3) {
        const position = depth[triangles[start]!]!+depth[triangles[start+1]!]!+depth[triangles[start+2]!]!;
        // The triangle centroid is expressed in upper-arm lengths.
        const u = position/3;
        const list = opening>i && u>=.69 && u<1.2 ? elbow : u>=1 ? distal : proximal;
        const last=list[list.length-1];
        if (last && last.start+last.count===start) last.count+=3;
        else list.push({start,count:3});
      }
      if (!distal.length && !elbow.length) continue;
      pass.ranges=proximal;
      if (elbow.length) sleeve.push({entry:pass.entry,ranges:elbow});
      if (distal.length) front.push({entry:pass.entry,ranges:distal});
    }
    passes.splice(end+1,0,...front);
    if (sleeve.length) passes.splice(opening,0,...sleeve);
  }
  return passes;
}

function rotate(point: Point, pivot: Point, angle: number) {
  const x = point.x-pivot.x, y = point.y-pivot.y;
  const c = Math.cos(angle), s = Math.sin(angle);
  point.x = pivot.x + c*x - s*y;
  point.y = pivot.y + s*x + c*y;
}

function along(p: Point, a: Point, b: Point) {
  const dx = b.x-a.x, dy = b.y-a.y;
  return ((p.x-a.x)*dx+(p.y-a.y)*dy)/(dx*dx+dy*dy);
}

/** Compose distal-to-proximal rotations in square pixel space. Skin weights always
 * use rest coordinates, so cuffs and shoe contacts cannot creep between frames. */
function chainTransform(project: PuppetLoomProject, layer: LayerBinding, pose: CapturePose, chain: Chain, shift: number, drop: number) {
  const {width:w,height:h} = project.canvas;
  const pixels = (p: Point) => ({x:p.x*w,y:p.y*h});
  const root = pixels(chain.root), hinge = pixels(chain.hinge), end = pixels(chain.end);
  const s = chain.side, sign = s==="Left" ? -1 : 1;
  const arm = chain.kind==="arm", j = pose.joints;
  const a = arm ? j[`shoulder${s}`] : j[`hip${s}`];
  const b = arm ? j[`elbow${s}`] : j[`knee${s}`];
  const c = arm ? j[`wrist${s}`] : j[`ankle${s}`];
  const requested = (a??0)*chain.limits[0]*rad;
  // For a downward arm in a sewn-in sleeve, preserve clearance from the
  // torso. Transfer any remaining inward rotation to the free forearm.
  const restSpread = Math.atan2(sign*(root.x-hinge.x),hinge.y-root.y);
  const constrained = arm && chain.covers.length && restSpread>0 && restSpread<Math.PI/2
    ? Math.max(requested,-.58*restSpread) : requested;
  const alpha = constrained*sign;
  const limit = chain.limits[1]*rad;
  const beta = clamp((b??0)*limit + requested-constrained,-limit,limit)*sign;
  // Ankle input measures the absolute shoe orientation. The foot stays flat at rest.
  const gamma = (c??0)*chain.limits[2]*sign*rad - (arm ? 0 : alpha+beta);
  const tip = chain.tips.includes(layer.id), cover = chain.covers.includes(layer.id);
  const shoulderDrag = pose.lag[`shoulder${s}`] ?? 0;
  const elbowDrag = pose.lag[`elbow${s}`] ?? 0;
  const placedEnd = {...end};
  rotate(placedEnd,hinge,beta);
  rotate(placedEnd,root,alpha);
  const length = Math.hypot(end.x-root.x,end.y-root.y);
  const lift = clamp(j[`footLift${s}`] ?? 0,0);
  // Visible ground contacts correct the projected chain, including the pelvis
  // displacement. With joint-only control the ankle is free to take a step.
  const footX = j[`footShift${s}`];
  const horizontal = arm || footX === undefined ? 0 :
    clamp(end.x-placedEnd.x-shift*w+footX*length*.46,-length*.7,length*.7);
  const vertical = arm || (j[`footLift${s}`] === undefined && !drop) ? 0 :
    clamp(end.y-placedEnd.y-drop*h-lift*length*.53, -length*.46,length*.32);
  return (rest: Point) => {
    const p = pixels(rest), start = {...p};
    const u = along(start,root,hinge), v = along(start,hinge,end);
    if (cover) {
      // The neckline stays sewn down. All front/back ruffles share this surface.
      const outer = (root.x-start.x)*sign/Math.max(1,Math.hypot(hinge.x-root.x,hinge.y-root.y));
      const weight = smooth((outer+.29)/.55);
      const swing = clamp(alpha,-1.86,1.86)*.94 + sign*shoulderDrag*.17;
      rotate(p,root,swing);
      const seam = smooth((u+.34)/.78);
      p.x = start.x+(p.x-start.x)*weight*seam;
      // Near vertical, rotating the shoulder cap through the collar would
      // uncover the painted arm root. Keep the upper seam under tension.
      const rise = Math.max(0,sign*swing-.68);
      const seamY = start.y-rise*length*.31*smooth((outer+.12)/.58);
      p.y = start.y+((sign*swing>0 ? Math.min(p.y,seamY) : p.y)-start.y)*weight;
    } else {
      const handWeight = tip ? 1 : smooth((v-.79)/.40);
      const bendWeight = tip ? 1 : smooth((v+(arm ? .42 : .23))/(arm ? .84 : .46));
      rotate(p,end,gamma*handWeight);
      rotate(p,hinge,beta*bendWeight);
      // Anchor the hidden shoulder cap on inward swings. The exposed upper
      // arm reaches full rotation before it exits the opening.
      const anchor = arm && !tip && sign*alpha<0 ? smooth((u+.05)/.56) : 1;
      rotate(p,root,alpha*anchor);
      if (arm && !tip && chain.sleeve) {
        const volume = smooth((v+.15)/.68)*smooth((.97-v)/.4)*chain.sleeve;
        p.x -= sign*length*volume*(shoulderDrag*.065+elbowDrag*.048);
        p.y += length*volume*(Math.abs(Math.sin(alpha+beta))*.026 + elbowDrag*.022);
      }
      if (!arm) {
        const projected = tip ? 1 : clamp(along(start,root,end),0,1);
        p.x += horizontal*projected;
        p.y += vertical*projected;
      }
    }
    return { x:(p.x-start.x)/w, y:(p.y-start.y)/h };
  };
}

/** This pass is deliberately after the cached authoring/physics pass. Never
 * modify the cached points or feed the previous frame back into the skeleton. */
export function applyCapturePose(project: PuppetLoomProject, layer: LayerBinding, state: MotionState, points: Point[]) {
  const rig = project.model?.captureRig, pose = state.capture;
  if (!rig || !pose) return points;
  const dx = rig.travel.x*(pose.joints.pelvisX??0), dy = rig.travel.y*(pose.joints.pelvisDrop??0);
  const chain = rig.chains.find(c=>c.layers.includes(layer.id) || c.tips.includes(layer.id) || c.covers.includes(layer.id));
  if (!chain && !dx && !dy) return points;
  const transform = chain && chainTransform(project,layer,pose,chain,dx,dy);
  const hem = dy>0 && rig.hems.find(h => h.layer === layer.id);
  return points.map((p,i)=>{
    const rest = layer.mesh.points[i]!;
    if (hem) {
      const depth = clamp((rest.y-hem.waist.y)/(hem.floor-hem.waist.y),0,1);
      const settle = depth*depth*(2-depth);
      const lateral = clamp((rest.x-hem.waist.x)/(hem.floor-hem.waist.y)*3);
      return { x:p.x+dx+hem.spread*dy*settle*lateral*project.canvas.height/project.canvas.width,
        y:p.y+dy*(1-settle) };
    }
    const offset = transform?.(rest);
    return { x:p.x+dx+(offset?.x??0), y:p.y+dy+(offset?.y??0) };
  });
}
