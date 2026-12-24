import type { CaptureRig } from "./schema.js";
import type { LayerBinding, Point, PuppetLoomProject } from "./types.js";
import type { RuntimeMotionInput } from "./runtime-control.js";
import type { CapturePose, CaptureDrawPass } from "./capture-rig.js";

import { poseSleeve } from "./capture-sleeve.js";
import { handPlacement, poseHand, type HandPlacement } from "./capture-hand.js";

type Chain = CaptureRig["chains"][number];
type Drawing = NonNullable<Chain["drawings"]>["upper"];
export type ArmPlacement = { upper: number; lower: number; wrist: number; palm: boolean; hand?: HandPlacement };
const rad = Math.PI/180;
const clamp = (x:number, lo:number, hi:number) => Math.min(hi,Math.max(lo,x));
const smooth = (x:number) => {const t=clamp(x,0,1); return t*t*(3-2*t);};
const wrap = (x:number) => Math.atan2(Math.sin(x),Math.cos(x));
const length = (p:Point,q:Point) => Math.hypot(p.x-q.x,p.y-q.y);
const pixels = (p:Point,c:PuppetLoomProject["canvas"]) => ({x:p.x*c.width,y:p.y*c.height});

/** Directions measured outward from the downward vertical, independent of side.
 * Interpolate the actual forearm direction, never the two signs of a folded elbow. */
export function placeArm(canvas:PuppetLoomProject["canvas"], chain:Chain, motion:RuntimeMotionInput,
  previous: ArmPlacement | undefined, dt:number):ArmPlacement {
  const s=chain.side, sign=s==="Left" ? 1 : -1;
  const root=pixels(chain.root,canvas), elbow=pixels(chain.hinge,canvas), cuff=pixels(chain.end,canvas);
  const restUpper=Math.atan2(sign*(elbow.x-root.x),elbow.y-root.y);
  const restLower=Math.atan2(sign*(cuff.x-elbow.x),cuff.y-elbow.y);
  const shoulder=(motion[`shoulder${s}`]??0)*chain.limits[0]*rad;
  const upper=chain.covers.length && restUpper>0 && restUpper<Math.PI/2
    ? Math.max(restUpper*.42,restUpper+shoulder) : restUpper+shoulder;
  const relative=(motion[`elbow${s}`]??0)*chain.limits[1]*rad;
  let heading=restLower+shoulder+relative;
  const x=motion[`forearm${s}X`],y=motion[`forearm${s}Y`];
  const gap=motion.handLeftX!==undefined && motion.handRightX!==undefined
    ? motion.handLeftX-motion.handRightX : undefined;
  const above=motion.handLeftY!==undefined && motion.handRightY!==undefined
    ? Math.max(motion.handLeftY,motion.handRightY) : undefined;
  const apart=gap!==undefined && above!==undefined ? smooth(gap/.26)*smooth((.8-above)/.4) : 0;
  const handX=motion[`hand${s}X`],handY=motion[`hand${s}Y`];
  if(x!==undefined && y!==undefined){
    const measured=restLower+Math.atan2(x,y);
    heading=Math.hypot(x,y)>.28 ? measured : previous?.lower??heading;
  } else if(handX!==undefined && handY!==undefined && motion[`elbow${s}`]!==undefined) {
    // Legacy recordings retained a normalized wrist but clipped the bend.
    // Near the chest its position disambiguates the two elbow branches.
    const sideX=sign*handX;
    const reach=smooth((.69-sideX)/.34)*smooth((.73-handY)/.44)
      *smooth((Math.abs(shoulder)+Math.abs(relative))/.58);
    const ex=.5+.6*Math.sin(upper),ey=.6*Math.cos(upper);
    const toward=Math.atan2(sideX-ex,handY-ey);
    heading+=reach*wrap(toward-heading);
  }
  // When two wrists are still on their own sides, don't let the longer
  // projected forearms drag their palms through each other. Deliberate
  // crossings release the clearance as the measured wrist order reverses.
  if (apart>0) {
    const inward=wrap(heading-Math.PI);
    const clearance=(.34+.18*Math.max(0,Math.sin(upper))-.21*smooth((upper-1.5)/.85));
    heading-=apart*smooth((2.45-inward)/.64)*Math.max(0,inward-clearance);
  }
  // Avoid a full sweep on a detector dropout or a pole crossing.
  const step=Math.max(0,dt)*rad*560;
  const lower=previous ? previous.lower+clamp(wrap(heading-previous.lower),-step,step) : heading;
  const upright=wrap(lower-Math.PI);
  const relax=-clamp(upright,-.46,.46)*apart*smooth((1.48-Math.abs(upright))/.95);
  const measured=motion[`wrist${s}`];
  const target=measured===undefined ? relax : clamp(measured*chain.limits[2],-24,24)*rad;
  const wrist=previous ? previous.wrist+clamp(target-previous.wrist,-dt*3,dt*3) : target;
  const inclination=Math.abs(wrap(lower+wrist));
  // Hysteresis avoids flipping hand art whenever the thumb tracker jitters
  // near a horizontal reach. Neither drawing is bent or scaled in transition.
  const open=motion[`hand${s}Open`]??0;
  const palm=inclination>(previous?.palm ? 97 : 121)*rad || open>(previous?.palm ? .48 : .72);
  const hand = chain.drawings?.hand && handPlacement(s, motion, inclination, previous?.hand, dt);
  return {upper,lower,wrist,palm,...(hand ? {hand} : {})};
}

/** Remap one source drawing in physical pixels, rotating the hand as a whole
 * around the wrist. Only soft sleeves have mid-span displacement. */
function mount(canvas:PuppetLoomProject["canvas"], layer:LayerBinding, drawing:Drawing,
  from:Point, to:Point, mirror:boolean, sag=0) {
  const w=layer.bounds.width*canvas.width, h=layer.bounds.height*canvas.height;
  const sx=(drawing.end.x-drawing.start.x)*w, sy=(drawing.end.y-drawing.start.y)*h;
  const sourceLength=Math.hypot(sx,sy);
  const dx=to.x-from.x,dy=to.y-from.y,span=length(from,to);
  const scale=(mirror?-1:1)/span;
  return layer.mesh.uvs.map(uv=>{
    const x=(uv.x-drawing.start.x)*w,y=(uv.y-drawing.start.y)*h;
    const u=(x*sx+y*sy)/(sourceLength*sourceLength);
    const lateral=(y*sx-x*sy)/sourceLength*scale;
    return {x:(from.x+u*dx-lateral*dy)/canvas.width,
      y:(from.y+u*dy+lateral*dx+sag*smooth(u*2)*smooth(2-2*u))/canvas.height};
  });
}

/** Keep each forearm and its hand in a single depth group when the hands cross.
 * Original resources remain available to the non-tracked authored animation. */
export function insertArmDrawings<T extends {layer:LayerBinding}>(project:PuppetLoomProject, pose:CapturePose,
  chain:Chain, passes:CaptureDrawPass<T>[], offset:Point, opacity:number) {
  const art=chain.drawings, arm=pose.arms?.[chain.side];
  const base=passes.findIndex(p=>p.entry.layer.id===chain.layers[0]);
  if(!art || !arm || base<0 || opacity<=0) return;
  const find=(drawing:Drawing)=>passes.find(p=>p.entry.layer.id===drawing.layer)?.entry;
  if (art.sleeveParts) {
    const sleeve = poseSleeve(project, pose, chain, passes, offset, opacity);
    if (sleeve) {
      if (art.hand && arm.hand) {
        const digits = poseHand(project.canvas, chain, sleeve.wrist, sleeve.angle, arm.wrist, arm.hand, find, opacity);
        if (digits) return sleeve.put(digits);
      }
      const drawing = arm.palm ? art.palm : art.relaxed;
      const entry = find(drawing);
      if (entry) {
        const {width,height} = project.canvas;
        const span = Math.hypot((drawing.start.x-drawing.end.x)*entry.layer.bounds.width*width,
          (drawing.start.y-drawing.end.y)*entry.layer.bounds.height*height);
        const angle = sleeve.angle + arm.wrist;
        const end = {x:sleeve.wrist.x + (chain.side==="Left"?1:-1)*span*Math.sin(angle),
          y:sleeve.wrist.y + span*Math.cos(angle)};
        return sleeve.put([{entry,opacity,points:mount(project.canvas,entry.layer,drawing,sleeve.wrist,end,art.mirror)}]);
      }
    }
  }
  const hand=arm.palm ? art.palm : art.relaxed;
  const a=find(art.upper),b=find(art.forearm),c=find(hand);
  if(!a || !b || !c) return;
  const sign=chain.side==="Left" ? 1 : -1, canvas=project.canvas;
  const root=pixels(chain.root,canvas),hinge=pixels(chain.hinge,canvas),end=pixels(chain.end,canvas);
  const upperLength=length(root,hinge),lowerLength=length(hinge,end);
  root.x+=offset.x*canvas.width;
  root.y+=offset.y*canvas.height;
  const advance=(p:Point,dir:number,len:number)=>({x:p.x+sign*Math.sin(dir)*len,y:p.y+Math.cos(dir)*len});
  const elbow=advance(root,arm.upper,upperLength);
  const fold=smooth((Math.abs(wrap(arm.lower-arm.upper))/rad-100)/72);
  const cuff=advance(elbow,arm.lower,lowerLength*(1-.23*fold));
  const lag=pose.lag[`elbow${chain.side}`]??0;
  const sag=chain.sleeve*lowerLength*(.038*Math.abs(Math.sin(arm.lower))+.024*clamp(lag,-1,1));
  const handLength=length(pixels(hand.start,{width:c.layer.bounds.width*canvas.width,height:c.layer.bounds.height*canvas.height}),
    pixels(hand.end,{width:c.layer.bounds.width*canvas.width,height:c.layer.bounds.height*canvas.height}));
  const wrist=advance(cuff,arm.lower,lowerLength*.095);
  const fingers=advance(wrist,arm.lower+arm.wrist,handLength);
  const upper={entry:a,opacity,points:mount(canvas,a.layer,art.upper,root,elbow,art.mirror)};
  const sleeve={entry:b,opacity,points:mount(canvas,b.layer,art.forearm,elbow,cuff,art.mirror,sag)};
  const palm={entry:c,opacity,points:mount(canvas,c.layer,hand,wrist,fingers,art.mirror)};
  passes.splice(base,1,upper);
  const edge=passes.findIndex(p=>chain.covers.includes(p.entry.layer.id) && p.entry.layer.order>(chain.frontOrder??0));
  const over=Math.abs(wrap(arm.lower))>Math.PI/2;
  const index=over ? passes.length : edge<0 ? base+1 : edge;
  // The cuff hides the base of the wrist, even in the edge-on hand pose.
  passes.splice(index,0,palm,sleeve);
}
