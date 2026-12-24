import { clamp } from "./math.js";
import { sampleLocation } from "./mesh.js";
import { safeBendScale } from "./bend-limit.js";
import type { FlexiblePart, LayerBinding, MotionState, Point, PuppetLoomProject, Size } from "./types.js";

const rad = Math.PI / 180;
const smooth = (x: number) => (x = clamp(x, 0, 1), x*x*(3-2*x));
export const flexOutput = (id: string) => "param-flex-" + id;
export const flexSpring = (id: string) => "flex-follow-" + id;
export function defaultHairGravity(layer: Pick<LayerBinding, "role">) {
  return layer.role === "frontHair" ? 0.26 : layer.role === "sideHair" ? 0.78 : layer.role === "backHair" ? 0.66 : 0;
}

/** Solve equilibrium in the parent's frame. Subtract the rest load to retain the artist's neutral silhouette. */
export function gravityAngle(axisX: number, axisY: number, tilt: number, gravity: number) {
  if (gravity === 0 || tilt === 0) return 0;
  const torque = axisX * (Math.cos(tilt) - 1) - axisY * Math.sin(tilt);
  const vertical = axisY * Math.cos(tilt) + axisX * Math.sin(tilt);
  // Positive restoring stiffness for a supported upward-pointing plume.
  return Math.atan2(gravity * torque, 1 - gravity + gravity * Math.max(vertical, 0.1));
}

type Anchor = ReturnType<typeof sampleLocation>;
interface Axis {
  part: FlexiblePart;
  spine?: Spine | undefined;
  root: Anchor;
  tip: Anchor;
  weights: number[];
  x: number;
  y: number;
}
type RootConstraint = Array<{ index:number; read:number; write:number }>;
interface Prepared { axes: Axis[]; coverage: number[]; canvas: Size; constraints:RootConstraint[] }

/** A point inside a triangle is attached by three barycentric coefficients.
 * Project onto the null space of all such attachments, including the roots of
 * neighbouring strips. Orthogonalize once so shared triangles are order independent. */
function prepareRootConstraints(axes:Axis[],layer:LayerBinding,coverage:number[]):RootConstraint[] {
  const mobility=(i:number)=>Math.min(1,coverage[i]!) * (1-(layer.mesh.influences?.pin?.[i]??0));
  const basis:Map<number,number>[]=[];
  for (const {root} of axes) {
    const row=new Map<number,number>();
    for (const [j,i] of root.indices.entries()) {
      const weight=root.weights[j]!*mobility(i);
      if (Math.abs(weight)>1e-9) row.set(i,(row.get(i)??0)+weight);
    }
    for (const u of basis) {
      let dot=0;
      for (const [i,v] of u) dot+=(row.get(i)??0)*v;
      if (dot) for (const [i,v] of u) row.set(i,(row.get(i)??0)-dot*v);
    }
    const norm=Math.hypot(...row.values());
    if (norm<1e-8) continue;
    for (const [i,v] of row) row.set(i,v/norm);
    basis.push(row);
  }
  return basis.map(row=>Array.from(row,([index,v])=>({index,read:v/mobility(index),write:v*mobility(index)})));
}
const cache = new WeakMap<LayerBinding, Prepared>();
interface Spine {
  anchors: Anchor[];
  samples: Array<{segment:number;t:number;distance:number}>;
  lengths:number[];
}

/** Bind in the rest pose. An animated vertex must never jump from one side
 * of a curved tail to another merely because the two tips approach. */
function bindSpine(layer:LayerBinding,part:FlexiblePart,size:Size):Spine|undefined {
  if(!part.path?.length)return;
  const nodes=[part.root,...part.path,part.tip],rest={...layer.mesh,uvs:layer.mesh.points};
  const anchors=nodes.map(p=>sampleLocation(rest,p));
  const distances=[0];
  const segments=nodes.slice(1).map((p,i)=>{
    const a=nodes[i]!,x=(p.x-a.x)*size.width,y=(p.y-a.y)*size.height;
    distances.push(distances[i]!+Math.hypot(x,y));
    return {a,x,y};
  });
  const samples=layer.mesh.points.map(p=>{
    let best={segment:0,t:0,distance:Infinity};
    segments.forEach(({a,x,y},segment)=>{
      const dx=(p.x-a.x)*size.width,dy=(p.y-a.y)*size.height;
      const t=clamp((x*dx+y*dy)/(x*x+y*y),0,1);
      const distance=Math.hypot(dx-x*t,dy-y*t);
      if(distance<best.distance)best={segment,t,distance};
    });
    return best;
  });
  return {anchors,samples,lengths:distances.map(v=>v/distances.at(-1)!)};
}

/** Integrate tangent rotations along the posed polyline. Each section
 * retains its arc length and its painted width in pixel coordinates. */
function bendSpine(spine:Spine,axis:Axis,points:Point[],target:Point[],layer:LayerBinding,size:Size,angle:number) {
  const nodes=spine.anchors.map(a=>anchor(a,points,size));
  const {hold}=axis.part;
  const offsets=[{x:0,y:0}];
  function displacement(i:number,t:number) {
    const a=nodes[i]!,b=nodes[i+1]!,root=offsets[i]!;
    const u=spine.lengths[i]!,du=spine.lengths[i+1]!-u;
    const start=clamp((hold-u)/du,0,t);
    const theta=angle*Math.max(0,u+du*t-hold)/(1-hold);
    const half=angle*du*(t-start)/(2*(1-hold));
    const gain=Math.abs(half)<1e-9?1:Math.sin(half)/half;
    const c=Math.cos(theta-half)*gain-1,s=Math.sin(theta-half)*gain;
    const x=(b.x-a.x)*(t-start),y=(b.y-a.y)*(t-start);
    return {x:root.x+x*c-y*s,y:root.y+x*s+y*c,theta};
  }
  for(let i=0;i<nodes.length-1;i++)offsets.push(displacement(i,1));
  for(const [j,{segment:i,t}] of spine.samples.entries()){
    const w=axis.weights[j]!*(1-(layer.mesh.influences?.pin?.[j]??0));
    if(!w)continue;
    const a=nodes[i]!,b=nodes[i+1]!,d=displacement(i,t);
    const x=points[j]!.x*size.width-a.x-(b.x-a.x)*t;
    const y=points[j]!.y*size.height-a.y-(b.y-a.y)*t;
    const c=Math.cos(d.theta)-1,s=Math.sin(d.theta);
    target[j]!.x+=w*(d.x+x*c-y*s)/size.width;
    target[j]!.y+=w*(d.y+x*s+y*c)/size.height;
  }
}

export function prepareFlex(layer: LayerBinding, canvas: Size): Prepared {
  const cached = cache.get(layer);
  if (cached && cached.canvas === canvas) return cached;
  const coverage = layer.mesh.points.map(() => 0);
  const rest = { ...layer.mesh, uvs: layer.mesh.points };
  const axes = (layer.flexibleParts ?? []).map(part => {
    const dx = (part.tip.x - part.root.x) * canvas.width, dy = (part.tip.y - part.root.y) * canvas.height;
    const length = Math.hypot(dx, dy), x = dx / length, y = dy / length;
    const spine=bindSpine(layer,part,canvas);
    const weights = layer.mesh.points.map((p, i) => {
      const u = (p.x - part.root.x)*canvas.width, v = (p.y - part.root.y)*canvas.height;
      const along = clamp(u*x + v*y, 0, length);
      const distance = spine?.samples[i]?.distance ?? Math.hypot(u - x*along, v - y*along);
      const w = part.radiusPixels ? smooth((1 - distance / part.radiusPixels) * 3) : 1;
      coverage[i] = coverage[i]! + w;
      return w;
    });
    return { part, spine, x, y, root: sampleLocation(rest, part.root), tip: sampleLocation(rest, part.tip), weights };
  });
  for (const axis of axes) for (let i=0; i<coverage.length; i++) {
    axis.weights[i] = axis.weights[i]! / Math.max(1, coverage[i]!);
  }
  const value = { canvas, axes, constraints:prepareRootConstraints(axes,layer,coverage), coverage: coverage.map(w => Math.min(1, w)) };
  cache.set(layer, value);
  return value;
}

function anchor(sample: Anchor, points: Point[], size: Size) {
  let x = 0, y = 0;
  for (let j=0; j<3; j++) {
    const p = points[sample.indices[j]!]!, w = sample.weights[j]!;
    x += p.x * w; y += p.y * w;
  }
  return { x: x * size.width, y: y * size.height };
}

/** Integrate a circular arc along the released centreline, then rotate its cross-section.
 * Hinge rotation uses one common angle for the entire rigid pendant. */
function bend(p: Point, root: Point, x: number, y: number, length: number, angle: number,
  hold: number, hinge: boolean, size: Size, weight: number, out: Point) {
  const px = p.x * size.width - root.x, py = p.y * size.height - root.y;
  const s = px*x + py*y, normal = py*x - px*y;
  const free = s - length*hold;
  if (!hinge && free <= 0) return;
  const span = hinge ? 0 : Math.min(free, length*(1-hold));
  const theta = hinge ? angle : angle * span / (length*(1-hold));
  if (Math.abs(theta) < 1e-10) return;
  const c = Math.cos(theta), sin = Math.sin(theta), tail = hinge ? s : free - span;
  const along = span*(sin/theta - 1) + tail*(c-1) - normal*sin;
  const across = span*(1-c)/theta + tail*sin + normal*(c-1);
  out.x += (along*x - across*y)*weight / size.width;
  out.y += (along*y + across*x)*weight / size.height;
}

export interface FlexMeasurement {
  scale: number;
  triangle: number;
  angles: Array<{ id: string; gravityDegrees: number; inertiaDegrees: number; appliedDegrees: number }>;
}

/** Apply all masks to a common posed surface, so overlapping axes never compound in list order. */
export function solveFlex(project: PuppetLoomProject, layer: LayerBinding, points: Point[], state: MotionState,
  observe?: (measurement: FlexMeasurement) => void): Point[] {
  const size = project.canvas;
  const envelope = project.runtime.envelope;
  const roll = rad * (state.headRoll*envelope.headRollDegrees*layer.weights.head + state.bodyRoll*envelope.bodyRollDegrees*layer.weights.body);
  const hair = project.runtime.features?.hairPhysics && roll !== 0 && defaultHairGravity(layer) ? layer.hairGravity ?? 0 : 0;
  if (!hair && !layer.flexibleParts?.length) return points;
  const { axes, coverage, constraints } = prepareFlex(layer, size);
  const target = points.map(p => ({ ...p }));
  const angles: FlexMeasurement["angles"] = [];
  if (hair) {
    const h = layer.bounds.height;
    const neck = project.anchors.neck;
    const rootY = layer.secondaryAnchors?.frontHairRoot?.y ?? clamp(layer.pivot.y, layer.bounds.y, layer.bounds.y + h*0.42);
    const length = Math.max(h*0.2, layer.bounds.y + h - rootY) * size.height;
    const angle = gravityAngle(0, 1, roll, hair);
    for (let i = 0; i < points.length; i++) {
      const rest = layer.mesh.points[i]!;
      const v = (rest.y - rootY) * size.height;
      if (v <= 0) continue;
      const inside = (rest.x - (project.anchors.nose?.x ?? 0.5))*roll < 0;
      const hold = layer.role === "sideHair" && inside ? 0.42 : 0.14;
      const guard = layer.role === "backHair" && neck
        ? 0.35 + 0.65*smooth(Math.hypot((rest.x-neck.x)*size.width, (rest.y-neck.y)*size.height)/(length*0.3)) : 1;
      const w = (1-coverage[i]!) * (1-(layer.mesh.influences?.pin?.[i] ?? 0)) * guard
        * (layer.mesh.influences?.physicsRelease?.[i] ?? smooth(v/length));
      const p = points[i]!;
      bend(p, { x: p.x*size.width + Math.sin(roll)*v, y: p.y*size.height - Math.cos(roll)*v },
        -Math.sin(roll), Math.cos(roll), length, angle, hold, false, size, w, target[i]!);
    }
    angles.push({ id: layer.id, gravityDegrees: angle/rad, inertiaDegrees: 0, appliedDegrees: angle/rad });
  }
  for (const axis of axes) {
    const part = axis.part;
    const root = anchor(axis.root, points, size), tip = anchor(axis.tip, points, size);
    const dx = tip.x-root.x, dy = tip.y-root.y, length = Math.hypot(dx, dy);
    if (length < 1e-6) continue;
    const driver = project.model.parameters.find(p => p.semantic === part.driver);
    const current = driver ? state.parameters?.[driver.id] ?? driver.default : 0;
    const delayed = state.parameters?.[flexOutput(part.id)] ?? current;
    // Measure the posed attachment in canvas pixels. This also covers authored
    // rotations, local parent weights and a parent that has no head/body semantic.
    const tilt = Math.atan2(axis.x*dy - axis.y*dx, axis.x*dx + axis.y*dy);
    const gravityDegrees = gravityAngle(axis.x, axis.y, tilt, part.gravity) / rad;
    const inertiaDegrees = (delayed - current) * part.inertiaDegrees;
    const appliedDegrees = clamp(gravityDegrees + inertiaDegrees, -part.maxDegrees, part.maxDegrees);
    angles.push({ id: part.id, gravityDegrees, inertiaDegrees, appliedDegrees });
    if (!appliedDegrees) continue;
    if(axis.spine){
      bendSpine(axis.spine,axis,points,target,layer,size,appliedDegrees*rad);
      continue;
    }
    for (let i=0; i<points.length; i++) {
      const weight = axis.weights[i]! * (1 - (layer.mesh.influences?.pin?.[i] ?? 0));
      if (weight) bend(points[i]!, root, dx/length, dy/length, length, appliedDegrees*rad,
        part.hold, part.mode === "hinge", size, weight, target[i]!);
    }
  }
  for (const row of constraints) {
    let dx=0,dy=0;
    for (const {index,read} of row) {
      dx+=read*(target[index]!.x-points[index]!.x);
      dy+=read*(target[index]!.y-points[index]!.y);
    }
    for (const {index,write} of row) {
      target[index]!.x-=dx*write;
      target[index]!.y-=dy*write;
    }
  }
  const { scale, triangle } = safeBendScale(points, target, layer.mesh.triangles, 0.1, layer.mesh.points);
  observe?.({ angles, scale, triangle });
  for (let i=0; i<points.length; i++) {
    const p = points[i]!, proposed = target[i]!;
    p.x += (proposed.x-p.x)*scale;
    p.y += (proposed.y-p.y)*scale;
  }
  return points;
}
