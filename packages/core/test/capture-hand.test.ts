import { describe, expect, it } from "vitest";
import { handPlacement, poseHand } from "../src/capture-hand.js";
import { CaptureController, type CaptureRig } from "../src/capture-rig.js";
import { makeGridMesh } from "../src/mesh.js";
import type { LayerBinding, PuppetLoomProject } from "../src/types.js";

const canvas = {width:500, height:800};
const sprite = (layer:string) => ({ layer, start:{x:.5,y:1}, end:{x:.5,y:0} });
const digit = (name:string,x:number) => ({
  ...sprite(name), dorsal:sprite(name+"-back"), socket:{x,y:.85}, length:.85, radius:.12, spread:x*40
});
const chain: CaptureRig["chains"][number] = {
  kind:"arm",side:"Left",root:{x:.5,y:.2},hinge:{x:.5,y:.4},end:{x:.5,y:.6},
  layers:["arm"],tips:[],covers:[],limits:[120,115,40],sleeve:1,
  drawings:{
    upper:sprite("upper"),forearm:sprite("forearm"),palm:sprite("palm"),relaxed:sprite("rest"),mirror:false,
    sleeveParts:{skin:sprite("skin"),fabric:sprite("fabric"),cuff:sprite("cuff")},
    hand:{face:sprite("face"),edge:sprite("edge"),back:sprite("back"),width:.32,height:.4,
      thumb:digit("thumb",-.42),index:digit("index",-.3),middle:digit("middle",-.1),
      ring:digit("ring",.1),little:digit("little",.3)}
  }
};
const mesh = makeGridMesh({x:0,y:0,width:.1,height:.2},21,9);
const draw = (turn:number,side:number,curls=[0,0,0,0,0]) =>
  poseHand(canvas,chain,{x:250,y:200},Math.PI,0,{turn,side,curls},
    d=>({layer:{id:d.layer,mesh} as LayerBinding}),1)!;

describe("articulated hands",()=>{
  it("accepts an isolated finger at rest and releases a missing palm instead of pinning it edge-on",()=>{
    const project = {canvas,runtime:{features:{}},model:{captureRig:{chains:[chain],responses:[]}}} as unknown as PuppetLoomProject;
    const body = {bodySway:0,bodyRoll:0,bodyPitch:0,headYaw:0,headRoll:0,headPitch:0};
    const controller = new CaptureController();
    const arms = controller.advance(project,{indexCurlLeft:1},0,body)!.pose.arms;
    expect(arms.Left?.hand?.curls[1]).toBe(1);
    expect(arms.Right).toBeUndefined();
    const profile = handPlacement("Left",{palmTurnLeft:0,indexCurlLeft:0},0,undefined,.03);
    expect(profile.turn).toBeCloseTo(0);
    expect(profile.curls[1]).toBe(0);
    expect(handPlacement("Left",{},0,profile,.1).turn).toBeLessThan(-.5);
  });

  it("covers both edge views and takes the short path through the back",()=>{
    for (const sign of [1,-1]) {
      const passes = draw(0,sign);
      const order = passes.map(p=>p.entry.layer.id);
      expect(Math.sign(order.indexOf("index")-order.indexOf("little"))).toBe(sign);
      const pts = passes.find(p=>p.entry.layer.id==="edge")!.points!;
      expect(Math.abs(pts[0]!.x-pts[8]!.x)).toBeGreaterThan(.02);
    }
    const a = handPlacement("Left",{palmTurnLeft:-1,palmSideLeft:.05},0,undefined,.03);
    const b = handPlacement("Left",{palmTurnLeft:-1,palmSideLeft:-.05},0,a,.03);
    expect(b.turn).toBeLessThan(-.99);
    expect(b.side).toBeLessThan(0);
  });

  it("articulates every digit without moving its neighbours or duplicating triangles",()=>{
    const group = (passes:ReturnType<typeof draw>,name:string) => passes.filter(p=>p.entry.layer.id.startsWith(name));
    const fingers = ["thumb","index","middle","ring","little"];
    const rest = draw(1,0);
    for (const [i,finger] of fingers.entries()) {
      const bent = draw(1,0,fingers.map((_,j)=>Number(i===j)));
      for (const name of fingers) {
        const before=group(rest,name).map(p=>p.points);
        const after=group(bent,name).map(p=>p.points);
        if(name===finger) expect(after).not.toEqual(before);
        else expect(after).toEqual(before);
      }
      const used = group(bent,finger).flatMap(p=>p.ranges!.flatMap(r=>Array.from({length:r.count},(_,k)=>r.start+k)));
      expect(used.sort((a,b)=>a-b)).toEqual(mesh.triangles.map((_,k)=>k));
    }
    expect(draw(-1,0).filter(p=>p.ranges).every(p=>p.entry.layer.id.endsWith("-back"))).toBe(true);
  });
});
