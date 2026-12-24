import type { LayerBinding, Point } from "./types.js";
import { safeBendScale } from "./bend-limit.js";

export function locallyDeformable(l: LayerBinding): boolean {
  if(l.flexibleParts?.length || l.rigidRegions?.length)return true;
  // Pure keyform art must retain the exact authored coordinates, including
  // invalid ones that authoring validation needs to report.
  if(!l.weights.head && !l.weights.body && !l.weights.physics && l.role!=="ear")return false;
  return ["frontHair","backHair","sideHair","ear","headwear","topWear","bottomWear","tail","accessory"].includes(l.role);
}

export interface LocalCorrection { layerId:string; triangle:number; iterations:number; fallback:boolean }

/** Weighted least-squares rigid fit in canvas pixels. Each island follows the
 * posed surface, with a smooth falloff and no dependency on declaration order. */
function fitRegions(layer: LayerBinding, posed: Point[], canvas: { width: number; height: number }): Point[] {
  if (!layer.rigidRegions?.length) return posed;
  const { width, height } = canvas;
  const offsets = new Map<number, { x: number; y: number; weight: number }>();
  for (const r of layer.rigidRegions) {
    if (!r.strength) continue;
    const nodes = [];
    let x = 0, y = 0, u = 0, v = 0, sum = 0;
    for (const [i, p] of layer.mesh.points.entries()) {
      const a = (p.x - r.center.x) * width, b = (p.y - r.center.y) * height;
      const t = Math.max(0, (Math.hypot(a, b) - r.inner) / (r.outer - r.inner));
      if (t >= 1) continue;
      const w = 1 - t * t * (3 - 2 * t);
      const c = (posed[i]!.x - r.center.x) * width, d = (posed[i]!.y - r.center.y) * height;
      nodes.push({ i, a, b, c, d, w });
      sum += w*w;
      x += a*w*w; y += b*w*w; u += c*w*w; v += d*w*w;
    }
    if (nodes.length < 2 || sum < 1e-8) continue;
    x /= sum; y /= sum; u /= sum; v /= sum;
    let dot = 0, cross = 0;
    for (const n of nodes) {
      dot += n.w*n.w*((n.a-x)*(n.c-u) + (n.b-y)*(n.d-v));
      cross += n.w*n.w*((n.a-x)*(n.d-v) - (n.b-y)*(n.c-u));
    }
    const angle = Math.atan2(cross, dot), cos = Math.cos(angle), sin = Math.sin(angle);
    for (const { i, a, b, c, d, w } of nodes) {
      const delta = offsets.get(i) ?? { x: 0, y: 0, weight: 0 };
      const weight = w * r.strength;
      delta.x += weight * (cos*(a-x) - sin*(b-y) + u - c) / width;
      delta.y += weight * (sin*(a-x) + cos*(b-y) + v - d) / height;
      delta.weight += weight;
      offsets.set(i, delta);
    }
  }
  if (!offsets.size) return posed;
  const out = posed.slice();
  for (const [i, delta] of offsets) {
    const scale = (1 - (layer.mesh.influences?.pin?.[i] ?? 0)) / Math.max(1, delta.weight);
    out[i] = { x: posed[i]!.x + delta.x * scale, y: posed[i]!.y + delta.y * scale };
  }
  return out;
}

/**
 * Position-based inequality constraints on the final posed mesh. Only the
 * vertices of a violating triangle move. The signed area gradient gives
 * the minimum-norm linearized correction, weighted by vertex mobility.
 * Never change UVs, the rest mesh, or an immobile vertex.
 */
export function protectMesh(layer:LayerBinding, points:Point[], report?:(event:LocalCorrection)=>void, canvas?:{width:number;height:number}):Point[] {
  if (!locallyDeformable(layer)) return points;
  if (canvas) points = fitRegions(layer, points, canvas);
  const {points:rest,triangles:t,influences}=layer.mesh;
  const pin=influences?.pin;
  const d2=(a:Point,b:Point)=>(a.x-b.x)**2+(a.y-b.y)**2;
  let first=-1, result=points;
  for(let pass=0;pass<24;pass++) {
    let changed=false;
    for(let i=0;i<t.length;i+=3) {
      const ia=t[i]!,ib=t[i+1]!,ic=t[i+2]!;
      const a=rest[ia]!,b=rest[ib]!,c=rest[ic]!;
      const signed=(b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x);
      if(Math.abs(signed)<1e-16) continue;
      let p=result[ia]!,q=result[ib]!,r=result[ic]!;
      const area=(q.x-p.x)*(r.y-p.y)-(q.y-p.y)*(r.x-p.x);
      const max2=Math.max(d2(a,b),d2(b,c),d2(c,a))*1.775**2;
      const wide=Math.max(d2(p,q),d2(q,r),d2(r,p))>max2;
      if(area/signed>=0.115 && !wide) continue;
      if(first<0) {
        first=i/3;
        result=points.map(v=>({...v}));
        p=result[ia]!;q=result[ib]!;r=result[ic]!;
      }
      changed=true;
      const u=1-(pin?.[ia]??0), v=1-(pin?.[ib]??0), w=1-(pin?.[ic]??0);
      if(area/signed<0.115) {
        const den=u*d2(q,r)+v*d2(r,p)+w*d2(p,q);
        if(den>1e-18) {
          const step=(signed*0.12-area)/den;
          const px=(q.y-r.y)*step, py=(r.x-q.x)*step;
          const qx=(r.y-p.y)*step, qy=(p.x-r.x)*step;
          p.x+=u*px; p.y+=u*py;
          q.x+=v*qx; q.y+=v*qy;
          r.x-=w*(px+qx); r.y-=w*(py+qy);
        }
      }
      if(wide) {
        const shorten=(x:Point,y:Point,m:number,n:number)=>{
          const length2=d2(x,y);
          if(length2<=max2 || m+n<=0)return;
          const f=(1-0.995*Math.sqrt(max2/length2))/(m+n);
          const dx=(y.x-x.x)*f,dy=(y.y-x.y)*f;
          x.x+=dx*m;x.y+=dy*m;y.x-=dx*n;y.y-=dy*n;
        };
        shorten(p,q,u,v);shorten(q,r,v,w);shorten(r,p,w,u);
      }
    }
    if(!changed) {
      if(first>=0) report?.({layerId:layer.id,triangle:first,iterations:pass,fallback:false});
      return result;
    }
  }
  // Extremely ill-conditioned islands can have competing constraints. Back
  // off only this layer, retaining its common translation and fixed points.
  report?.({layerId:layer.id,triangle:first,iterations:24,fallback:true});
  let x=0,y=0;
  for(let i=0;i<rest.length;i++){x+=points[i]!.x-rest[i]!.x;y+=points[i]!.y-rest[i]!.y;}
  const from=rest.map((p,i)=>pin?.[i]===1?points[i]!:{x:p.x+x/rest.length,y:p.y+y/rest.length});
  if(pin?.some(v=>v===1)) for(let i=0;i<from.length;i++) if(pin[i]!==1)from[i]=rest[i]!;
  let scale=safeBendScale(from,result,t,0.115,rest).scale;
  for(let i=0;i<t.length;i+=3) {
    const a=t[i]!,b=t[i+1]!,c=t[i+2]!;
    const base=Math.max(d2(rest[a]!,rest[b]!),d2(rest[b]!,rest[c]!),d2(rest[c]!,rest[a]!));
    const dest=Math.max(d2(result[a]!,result[b]!),d2(result[b]!,result[c]!),d2(result[c]!,result[a]!));
    if(dest>3.15*base)scale=Math.min(scale,0.77/(Math.sqrt(dest/base)-1));
  }
  return from.map((p,i)=>({x:p.x+scale*(result[i]!.x-p.x),y:p.y+scale*(result[i]!.y-p.y)}));
}
