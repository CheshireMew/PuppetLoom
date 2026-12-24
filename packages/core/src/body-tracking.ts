import { armDepthKeys, handJointKeys, type JointKey, type RuntimeMotionInput, type RuntimeMotionInputKey } from "./runtime-control.js";

export interface PoseLandmark {
  x: number;
  y: number;
  z?: number;
  visibility?: number;
  presence?: number;
}

export interface BodyTrackingSample {
  /** MediaPipe indices. Use width/height for normalized video, 1 for pixels. Depth uses x units. */
  poseLandmarks?: (PoseLandmark | undefined)[];
  aspectRatio?: number;
  hands?: Array<{ side: "left" | "right"; landmarks: (PoseLandmark | undefined)[] }>;
}

const clamp = (n: number, low = -1, high = 1) => Math.min(high, Math.max(low, n));
const distance = (a: PoseLandmark, b: PoseLandmark) => Math.hypot(a.x-b.x, a.y-b.y);
const degrees = 180 / Math.PI;
const wrap = (n: number) => ((n + 540) % 360 + 360) % 360 - 180;
const center = (a: PoseLandmark, b: PoseLandmark) => ({ x: (a.x+b.x)/2, y: (a.y+b.y)/2 });

type Points = (PoseLandmark | undefined)[];
type Vector = { x: number; y: number; z: number };
const handKeys = new Set<RuntimeMotionInputKey>(handJointKeys);
const depthKeys = new Set<RuntimeMotionInputKey>(armDepthKeys);
const dot = (a: Vector,b: Vector) => a.x*b.x+a.y*b.y+a.z*b.z;
const norm = (v: Vector) => Math.hypot(v.x,v.y,v.z);
const vector = (a: PoseLandmark,b: PoseLandmark,depth: boolean): Vector => ({
  x:b.x-a.x, y:b.y-a.y, z:depth ? b.z!-a.z! : 0
});

// Apply the same aspect correction to image x and MediaPipe depth. Never
// subtract a pose landmark from a hand landmark in z: their origins differ.
function metric(p: PoseLandmark | undefined, ratio: number, visibilityMissing = false): PoseLandmark | undefined {
  if (!p || !Number.isFinite(p.x*ratio) || !Number.isFinite(p.y) ||
      !((visibilityMissing || (p.visibility ?? 1) >= .5) && (p.presence ?? 1) >= .5)) return undefined;
  const z = p.z === undefined ? undefined : p.z*ratio;
  return {x:p.x*ratio, y:p.y, ...(z!==undefined && Number.isFinite(z) ? {z} : {})};
}

// Resolve both hands together. Greedy nearest-wrist assignment can steal the
// only plausible track for the second wrist when the hands pass one another.
function matchHands(hands: BodyTrackingSample["hands"], pose: Points, ratio: number, width: number) {
  const candidates = (hands ?? []).map(({side,landmarks}) => {
    // Tasks Vision JS reports zero on all 21 points when the hand model
    // omits visibility. Do not let that sentinel discard a detected hand.
    const missing = landmarks.length===21 && landmarks.every(p=>p?.visibility===0 && p.presence===undefined);
    const points = landmarks.map(p=>metric(p,ratio,missing));
    const cost = [0,1].map(i=>{
      const wrist=pose[15+i];
      if (!wrist || !points[0]) return Infinity;
      const error=distance(points[0],wrist)/width;
      if (error>=.55) return Infinity;
      // Use corresponding pose fingertips to resolve crossed wrists. Treat
      // the detector's handedness as a weak hint, since it may be mirrored.
      const tips = [[17+i,20],[19+i,8],[21+i,4]] as const;
      let residual = 0;
      for (const [poseIndex,handIndex] of tips) {
        const a=pose[poseIndex], b=points[handIndex];
        if (a && b) residual+=Math.min(.3,distance(a,b)/width);
      }
      return error+residual*.2+((i===0)===(side==="left") ? 0 : .04);
    });
    return {points,cost};
  });
  const options = [undefined,...candidates];
  let best = Infinity;
  let pair: (Points | undefined)[] = [];
  for (const left of options) for (const right of options) {
    if (left && left===right) continue;
    const total = (left?.cost[0] ?? 1)+(right?.cost[1] ?? 1);
    if (total<best) {
      best=total;
      pair=[left?.points,right?.points];
    }
  }
  return pair;
}

function depthFraction(a: PoseLandmark,b: PoseLandmark,width: number) {
  if (a.z===undefined || b.z===undefined) return undefined;
  const v=vector(a,b,true), span=norm(v);
  return span>.075*width ? Math.abs(v.z)/span : undefined;
}

function handOpenness(points: Points): number {
  const wrist = points[0], palm = points[9];
  if (!wrist || !palm) return 0;
  const tips = [4,8,12,16,20].map(i => points[i]).filter((p): p is PoseLandmark => !!p);
  if (tips.length < 4) return 0;
  const spread = tips.reduce((sum,p) => sum + distance(wrist,p),0) / tips.length;
  return clamp((spread / Math.max(1e-6, distance(wrist,palm)) - 1.45) / 1.65, 0);
}

/** Signed camera-facing and lateral components of the palm normal. */
function palmOrientation(points: Points, sign: number): { turn: number; side?: number } | undefined {
  const wrist=points[0], index=points[5], little=points[17];
  if (!wrist || !index || !little) return undefined;
  const depth=wrist.z!==undefined && index.z!==undefined && little.z!==undefined;
  const a=vector(wrist,index,depth), b=vector(wrist,little,depth);
  const length=(norm(a)+norm(b))/2;
  if (length<1e-6 || Math.min(norm(a),norm(b))<.25*length) return undefined;
  const cross={x:a.y*b.z-a.z*b.y, y:a.z*b.x-a.x*b.z, z:a.x*b.y-a.y*b.x};
  // Without measured depth the apparent palm width estimates foreshortening.
  // A lower bound also prevents a collapsed triangle amplifying tiny jitter.
  const area=norm(cross);
  const scale=Math.max(area,length*length*(depth ? .16 : .64));
  const facing=clamp(sign*cross.z/scale);
  const turn=Math.abs(facing)<.025 ? 0 : facing;
  // Project the normal onto the perpendicular to the wrist-to-knuckles
  // direction. This keeps the index-nearer edge positive on both hands,
  // including mirrored frames and rotations within the image plane.
  const x=(a.x+b.x)/2, y=(a.y+b.y)/2, projected=Math.hypot(x,y);
  if (!depth || area<.16*length*length || projected<.25*length ||
      !points.some(p=>p?.z!==undefined && p.z!==wrist.z)) return {turn};
  const lateral=clamp((cross.x*y-cross.y*x)/(projected*area));
  return {turn,side:Math.abs(lateral)<.025 ? 0 : lateral};
}

function bend(a: Vector,b: Vector,rest: number,range: number) {
  const angle=Math.acos(clamp(dot(a,b)/(norm(a)*norm(b))))*degrees;
  return clamp((angle-rest)/range,0,1);
}

// Each digit uses its own three joints, independent of its neighbours' tips.
// The thumb also opposes across the palm with little interphalangeal flexion.
function fingerCurl(points: Points, base: number) {
  const wrist=points[0], root=points[base], joint=points[base+1], near=points[base+2], tip=points[base+3];
  if (!wrist || !root || !joint || !near || !tip) return undefined;
  const depth=[wrist,root,joint,near,tip].every(p=>p.z!==undefined);
  const metacarpal=vector(wrist,root,depth), proximal=vector(root,joint,depth);
  const middle=vector(joint,near,depth), distal=vector(near,tip,depth);
  const scale=norm(metacarpal);
  if (scale<1e-6 || Math.min(norm(proximal),norm(middle),norm(distal))<.015*scale) return undefined;
  const thumb=base===1;
  const flexion = .36*bend(metacarpal,proximal,thumb?30:22,56)
    + .52*bend(proximal,middle,8,thumb?42:78)
    + .32*bend(middle,distal,8,thumb?55:60);
  let curl=clamp((flexion-.035)/.94,0,1);
  const index=points[5], little=points[17];
  if (thumb && index && little) {
    const in3d=depth && index.z!==undefined && little.z!==undefined;
    const across=vector(index,little,in3d);
    if (norm(across)>.45*scale) {
      const projected=dot(vector(root,tip,in3d),across)/dot(across,across);
      curl=Math.max(curl,clamp((projected-.1)/.8,0,1));
    }
  }
  return curl;
}

/** One neutral sample window per performer. Each limb can disappear separately.
 * Angles are anatomical, positive toward that side of the body, regardless of mirroring. */
export class BodyInputMapper {
  private frames = 0;
  private missing = 0;
  private reference = new Map<string, { mean: number; count: number }>();
  private output: RuntimeMotionInput = {};
  private lost: RuntimeMotionInput = {};

  constructor(private readonly calibrationFrames = 18) {}
  get calibrated() { return this.frames >= Math.max(1, this.calibrationFrames); }

  reset() {
    this.reference.clear();
    this.output = {};
    this.lost = {};
    this.frames = this.missing = 0;
  }

  sample(sample: BodyTrackingSample | undefined, deltaMs = 33): RuntimeMotionInput | undefined {
    const dt = Number.isFinite(deltaMs) ? clamp(deltaMs, 1, 200) : 33;
    const ratio = sample?.aspectRatio ?? 1;
    const points = sample?.poseLandmarks?.map(p => metric(p,ratio));
    const ls = points?.[11], rs = points?.[12];
    const targets: RuntimeMotionInput = {};
    if (ls && rs && distance(ls,rs) > .015) {
      this.missing = 0;
      const learning = !this.calibrated;
      if (learning) this.frames++;
      const baseline = (key: string, input: number, circular = false) => {
        const r = this.reference.get(key) ?? { mean:input, count:0 };
        if (learning || !r.count) {
          const d = input - r.mean;
          r.mean += (circular ? wrap(d) : d) / ++r.count;
          this.reference.set(key,r);
        }
        return r.mean;
      };
      const angle = (k: JointKey, value: number, span: number) => {
        const delta = wrap(value - baseline(k,value,true));
        // Projected hinges can jitter across the +/-180 degree boundary.
        // Keep the previous bend sign while the lower segment is edge-on.
        const previous = this.output[k] ?? 0;
        targets[k] = Math.abs(delta)>163 && Math.abs(previous)>.7
          ? Math.sign(previous) : clamp(delta/span);
      };
      const shoulders = center(ls,rs);
      const width = baseline("width",distance(ls,rs));
      const axis = Math.sign(baseline("axis",ls.x-rs.x)) || 1;
      const cx = baseline("cx",shoulders.x), cy = baseline("cy",shoulders.y);
      const lh = points?.[23], rh = points?.[24];
      const hips = lh && rh && distance(lh,rh) > width*.15 ? center(lh,rh) : undefined;
      if (hips) {
        targets.pelvisX = clamp((hips.x-baseline("px",hips.x))*axis/width);
        targets.pelvisDrop = clamp((hips.y-baseline("py",hips.y))/width);
        angle("spineLean", degrees*Math.atan2((shoulders.x-hips.x)*axis,hips.y-shoulders.y), 32);
      }
      const matched = matchHands(sample?.hands, points, ratio, width);
      for (const [i,side] of [[0,"Left"],[1,"Right"]] as const) {
        const sign = (i ? -1 : 1)*axis;
        const direction = (a: PoseLandmark,b: PoseLandmark) =>
          distance(a,b) < .075*width ? undefined : degrees*Math.atan2((b.x-a.x)*sign,b.y-a.y);
        const sh = i ? rs : ls, el = points?.[13+i], wr = points?.[15+i];
        const hand = matched[i];
        if (hand) {
          const palm=palmOrientation(hand,sign);
          if (palm) targets[`palmTurn${side}`]=palm.turn;
          if (palm?.side!==undefined) targets[`palmSide${side}`]=palm.side;
          for (const [base,digit] of [[1,"thumb"],[5,"index"],[9,"middle"],[13,"ring"],[17,"little"]] as const) {
            const curl=fingerCurl(hand,base);
            if (curl!==undefined) targets[`${digit}Curl${side}`]=curl;
          }
        }
        const upperDepth=el && depthFraction(sh,el,width);
        const forearmDepth=el && wr && depthFraction(el,wr,width);
        if (upperDepth!==undefined) targets[`upperDepth${side}`]=upperDepth;
        if (forearmDepth!==undefined) targets[`forearmDepth${side}`]=forearmDepth;
        if (wr) {
          targets[`arm${side}`] = clamp((sh.y-wr.y)/width+.15,0);
          targets[`hand${side}X`] = clamp((wr.x-cx)/width);
          targets[`hand${side}Y`] = clamp((wr.y-cy)/width);
          targets[`hand${side}Open`] = hand ? handOpenness(hand) : 0;
        }
        const upper = el && direction(sh,el);
        const lower = el && wr && direction(el,wr);
        if (upper !== undefined) angle(`shoulder${side}`,upper,155);
        if (lower !== undefined && upper !== undefined) {
          angle(`elbow${side}`,wrap(lower-upper),120);
          // A folded arm may change the sign of its projected bend while
          // the forearm itself barely moves. Filter directions on the circle.
          const direction = (lower-baseline("lower"+side,lower,true))/degrees;
          targets[`forearm${side}X`] = Math.sin(direction);
          targets[`forearm${side}Y`] = Math.cos(direction);
        }
        const knuckle = hand?.[9] ?? points?.[19+i];
        const palm = wr && knuckle && direction(hand?.[0] ?? wr,knuckle);
        if (palm !== undefined && lower !== undefined) angle(`wrist${side}`,wrap(palm-lower),65);

        const hip = points?.[23+i], knee = points?.[25+i], ankle = points?.[27+i];
        const thigh = hip && knee && direction(hip,knee);
        const shin = knee && ankle && direction(knee,ankle);
        if (thigh !== undefined) angle(`hip${side}`,thigh,75);
        if (shin !== undefined && thigh !== undefined) angle(`knee${side}`,wrap(shin-thigh),110);
        if (ankle && shin !== undefined) {
          const toe = points?.[31+i], heel = points?.[29+i] ?? ankle;
          const foot = toe && direction(heel,toe);
          if (foot !== undefined) angle(`ankle${side}`,foot,70);
          targets[`footShift${side}`] = clamp((ankle.x-baseline("step"+side,ankle.x))*axis/width);
          targets[`footLift${side}`] = clamp((baseline("foot"+side,ankle.y)-ankle.y)/width,0);
        }
      }
    } else {
      this.missing += dt;
      if (this.missing > 1000) { this.reset(); return undefined; }
    }
    if (!this.calibrated) return undefined;
    // Hold short detector gaps. Longer gaps release only the absent channels.
    for (const key of new Set([...Object.keys(targets), ...Object.keys(this.output)]) as Set<RuntimeMotionInputKey>) {
      const target = targets[key];
      const absent = target === undefined || !Number.isFinite(target);
      const lost = this.lost[key] = absent ? (this.lost[key] ?? 0) + dt : 0;
      if (absent && lost < 110) continue;
      const isHand=handKeys.has(key), isDepth=depthKeys.has(key);
      // Zero is a visible side-on palm or a straight finger. Release absent
      // measurements to the rig rather than reporting a fabricated pose.
      if ((isHand || isDepth) && absent) {
        delete this.output[key];
        delete this.lost[key];
        continue;
      }
      const current = this.output[key] ?? (isHand || isDepth ? target! : key.startsWith("forearm") && key.endsWith("Y") ? 1 : 0);
      const response = absent ? 145 : isHand ? 44 : key.startsWith("hand") ? 95 : 62;
      const step = ((absent ? 0 : target)-current)*(1-Math.exp(-dt/response));
      const maxStep = dt*(isHand ? .014 : key.startsWith("elbow") || key.startsWith("wrist") ? .005 : .009);
      const value = current + clamp(step,-maxStep,maxStep);
      this.output[key] = Math.abs(value) < .0001 ? 0 : value;
    }
    return Object.keys(this.output).length ? { ...this.output } : undefined;
  }
}
