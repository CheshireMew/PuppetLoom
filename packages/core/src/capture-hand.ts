import type { CaptureDrawPass } from "./capture-rig.js";
import type { RuntimeMotionInput } from "./runtime-control.js";
import type { CaptureRig } from "./schema.js";
import type { LayerBinding, Point, PuppetLoomProject } from "./types.js";

type Chain = CaptureRig["chains"][number];
type Drawing = NonNullable<Chain["drawings"]>["upper"];
type Canvas = PuppetLoomProject["canvas"];
type Position = Point & { z: number };
const digits = ["thumb","index","middle","ring","little"] as const;
export type HandPlacement = { turn: number; side: number; curls: number[] };

const clamp = (x: number, min = 0, max = 1) => Math.min(max,Math.max(min,x));
const smooth = (x: number) => { const u = clamp(x); return u*u*(3-2*u); };
const rad = Math.PI/180;

/** A missing input is different from a measured side view or a straight digit.
 * The soft cascade is a rest pose for older body-only recordings. */
export function handPlacement(side: Chain["side"], motion: RuntimeMotionInput, inclination: number,
  previous: HandPlacement | undefined, dt: number): HandPlacement {
  const raised = smooth((inclination/rad - 53)/88);
  const extend = Math.max(raised, clamp(motion[`hand${side}Open`] ?? 0));
  const relax = [.26,.12,.19,.27,.32];
  const approach = (from: number | undefined, to: number, rate: number) =>
    from === undefined ? to : from + clamp(to-from,-dt*rate,dt*rate);
  const normal = motion[`palmTurn${side}`] ?? (-.94 + 1.94*raised);
  const sideInput = motion[`palmSide${side}`];
  const edge = sideInput ?? Math.sqrt(Math.max(0,1-normal*normal));
  // Filter the angle on a circle. Crossing the back of the hand must not
  // spin through a front view, and the two edge views occlude opposite digits.
  const from = previous && Math.atan2(previous.side,previous.turn);
  const target = Math.hypot(edge,normal) < .05 ? from ?? 0 : Math.atan2(edge,normal);
  const delta = target - (from ?? target);
  const roll = from === undefined ? target : from + clamp(Math.atan2(Math.sin(delta),Math.cos(delta)), -dt*11, dt*11);
  const turn = Math.cos(roll);
  const curls = digits.map((name,i) => {
    const value = motion[`${name}Curl${side}`] ?? relax[i]! * (1 - .92*extend);
    return approach(previous?.curls[i],clamp(value),6);
  });
  return {turn,side:Math.sin(roll),curls};
}

// UV coordinates measured along the authored socket-to-tip axis. A diagonal
// sprite and an upright one can share a skeleton without sharing their pivot.
function coordinates(uv: Point, d: Drawing) {
  const x = uv.x-d.start.x, y = uv.y-d.start.y;
  if (Math.abs(d.end.y-d.start.y)>.9) {
    const u = y/(d.end.y-d.start.y);
    return {u, v:x-(d.end.x-d.start.x)*smooth((u-.4)/.6)};
  }
  const dx = d.end.x-d.start.x, dy = d.end.y-d.start.y;
  return { u: (x*dx+y*dy)/(dx*dx+dy*dy), v: (y*dx-x*dy)/Math.hypot(dx,dy) };
}

type Range = {start: number; count: number};
function segmentRanges(layer: LayerBinding, drawing: Drawing, cuts: number[]) {
  const {triangles,uvs} = layer.mesh;
  const ranges = cuts.slice(1).map(() => [] as Range[]);
  const heights = uvs.map(uv=>coordinates(uv,drawing).u);
  for (let i=0; i<triangles.length; i+=3) {
    const h = (heights[triangles[i]!]! + heights[triangles[i+1]!]! + heights[triangles[i+2]!]!)/3;
    const k = h<cuts[1]! ? 0 : h<cuts[2]! ? 1 : 2;
    const group = ranges[k]!, last = group[group.length-1];
    if (last && last.start + last.count === i) last.count += 3;
    else group.push({start:i,count:3});
  }
  return ranges;
}

/** Solve in the palm's local space, then project once about the cuff. A
 * rotating finger has thickness even when it points directly at the camera.
 * Sections are sorted, so curled fingertips can pass in front of a knuckle
 * without reversing the entire digit mesh or mirroring the wrist. */
export function poseHand<T extends {layer: LayerBinding}>(canvas: Canvas, chain: Chain,
  cuff: Point, forearm: number, wrist: number, placement: HandPlacement,
  find: (drawing: Drawing)=>T | undefined, opacity: number): CaptureDrawPass<T>[] | undefined {
  const art = chain.drawings, hand = art?.hand;
  if (!hand || !art) return;
  const bone = Math.hypot((chain.end.x-chain.hinge.x)*canvas.width,(chain.end.y-chain.hinge.y)*canvas.height);
  const width = bone*hand.width, height = bone*hand.height;
  const sign = chain.side==="Left" ? 1 : -1;
  const angle = forearm + wrist, sin = Math.sin(angle), cos = Math.cos(angle);
  const origin = {x:cuff.x + sign*Math.sin(forearm)*height*.15, y:cuff.y + Math.cos(forearm)*height*.15};
  const screen = (x: number,y: number) => ({
    x: (origin.x + sign*(sin*y-cos*x))/canvas.width,
    y: (origin.y + cos*y+sin*x)/canvas.height
  });
  const face = placement.turn, edge = placement.side;
  const roll = (x: number,y: number,z: number): Position =>
    ({x:x*face+z*edge, y, z:z*face-x*edge});
  // Closing the four knuckles arches the transverse metacarpal line.
  const cup = placement.curls.slice(1).reduce((a,b)=>a+smooth(b),0)/4;
  const queue: {depth: number; draw: CaptureDrawPass<T>}[] = [];
  const profile = smooth((.48-Math.abs(face))/.22);
  const projected = Math.hypot(face,.39*edge);
  const palm = (d: Drawing, alpha: number, side: boolean) => {
    if (alpha<=0) return true;
    const entry = find(d);
    if (!entry) return false;
    const points = entry.layer.mesh.uvs.map(uv => {
      const {u,v} = coordinates(uv,d);
      // Do not squeeze the wrist into a line when the palm turns edge-on.
      const taper = side ? .62 : 1;
      const span = projected + (.96*taper - projected)*(1-smooth(u/.42));
      const arch = smooth(u/.67);
      const local = v*width*span*(1+(.06+.44*edge*edge)*cup*arch);
      const facing = (art.mirror === (sign<0) ? 1 : -1)*(side && edge<0 ? -1 : 1);
      return screen(local*facing, u*height*(1+(.13*edge*edge-.06)*cup*smooth(u/.85)));
    });
    queue.push({depth:0,draw:{entry,points,opacity:alpha*opacity}});
    return true;
  };
  if (!palm(face<0 ? hand.back : hand.face, 1-smooth((profile-.5)*2), false)
    || !palm(hand.edge, smooth(profile*2), true)) return;

  for (const [i,name] of digits.entries()) {
    const d = hand[name], curl = clamp(placement.curls[i] ?? 0), thumb = i===0;
    const length = height*d.length, r = d.radius*width;
    const cuts = [0,.45,.75,1];
    const spread = d.spread*rad*(1-.85*curl);
    const socket = d.socket;
    const root = roll(socket.x*width, socket.y*height, (thumb ? .072 : .015)*width);
    const grip = smooth((curl-.55)/.45);
    // Flexion is cumulative from the metacarpal joint to the fingertip.
    // The thumb opposes across the palm and has only two flexion joints.
    const joints = [root];
    const angles = thumb ? [42,24,-10] : [72+4*grip,166+5*grip,222+14*grip];
    for (let k=0;k<3;k++) {
      const pitch = angles[k]!*rad*curl;
      const heading = thumb ? spread+curl*rad*(59+22*k) : spread;
      const step = length*(cuts[k+1]!-cuts[k]!)*(thumb ? 1-.29*grip : 1);
      const lateral = Math.sin(heading)*Math.cos(pitch);
      const offset = roll(step*lateral, step*Math.cos(heading)*Math.cos(pitch),step*Math.sin(pitch)*(thumb ? 1 : 1-.15*grip));
      const start = joints[k]!;
      joints.push({x:start.x+offset.x,y:start.y+offset.y,z:start.z+offset.z});
    }
    const buffers = new Map<Drawing,Range[][]>();
    for (let k=0;k<3;k++) {
      const a = joints[k]!, b = joints[k+1]!, dx=b.x-a.x, dy=b.y-a.y;
      const dorsal = thumb && curl>.83 ? face>.62 : face*Math.cos(angles[k]!*rad*curl) < -.25;
      const drawing = dorsal && d.dorsal ? d.dorsal : d;
      const entry = find(drawing);
      if (!entry) return;
      if (!buffers.has(drawing)) buffers.set(drawing, segmentRanges(entry.layer,drawing,cuts));
      const ranges = buffers.get(drawing)![k]!;
      if (!ranges.length) continue;
      const span = Math.hypot(dx,dy);
      const nx = span>.001 ? dy/span : 1, ny = span>.001 ? -dx/span : 0;
      const start=cuts[k]!, end=cuts[k+1]!;
      const points = entry.layer.mesh.uvs.map(uv => {
        const {u,v} = coordinates(uv,drawing);
        const t = clamp((u-start)/(end-start),-.14,1.14);
        const side = 2*r*v*(thumb ? 1.04-.20*u : 1+.11*smooth(curl*2));
        // Overlap the two contours at the hinge. A knuckle seen end-on
        // becomes a rounded cap instead of a zero-area quad.
        const cap = Math.sqrt(Math.max(0,1-5.35*v*v));
        const endOn = clamp(1-span/(r*2.7));
        const overlap = r*(cap*1.28-.24)*Math.max(endOn,smooth(curl/.52));
        // Bury the feathered socket under the knuckle even when the first
        // phalanx projects horizontally out of the palm in a side view.
        const base = k===0 ? Math.max(endOn,.93*smooth(curl/.6)) : 1;
        const tip = k===2 ? .4*endOn : 1;
        const axial = overlap*(tip*t-base*(1-t));
        return screen(a.x+t*dx+side*nx-axial*ny,a.y+t*dy+side*ny+axial*nx);
      });
      queue.push({depth:(a.z+b.z)*.5 + (thumb ? face*curl*length*.84 : 0),draw:{ entry,points,opacity,ranges }});
    }
  }
  return queue.sort((a,b)=>a.depth-b.depth).map(item=>item.draw);
}
