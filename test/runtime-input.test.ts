import { describe, expect, it } from "vitest";
import { FaceInputMapper, MicrophoneInputMapper, MicrophoneVisemeMapper, UpperBodyInputMapper, type FacePoint } from "../apps/desktop/src/runtime-input.js";

function face(overrides: { noseX?: number; noseY?: number; roll?: number; gazeX?: number } = {}): FacePoint[] {
  const points = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
  const roll = overrides.roll ?? 0;
  points[33] = { x: 0.4, y: 0.4 - roll };
  points[263] = { x: 0.6, y: 0.4 + roll };
  points[1] = { x: overrides.noseX ?? 0.5, y: overrides.noseY ?? 0.5 };
  points[10] = { x: 0.5, y: 0.2 };
  points[152] = { x: 0.5, y: 0.8 };
  for (let index = 468; index < 473; index += 1) points[index] = { x: 0.4 + (overrides.gazeX ?? 0), y: 0.4 };
  for (let index = 473; index < 478; index += 1) points[index] = { x: 0.6 + (overrides.gazeX ?? 0), y: 0.4 };
  return points;
}

// Normalized 2:1 camera frame. Rotate the whole hand around its long axis,
// and flex only the selected digit by 90 degrees at each distal joint.
function handSample(side: "left" | "right", mirror: number, turn: number, folded = -1, edge = 1) {
  const i = side === "left" ? 0 : 1, sign = i ? -1 : 1;
  const camera = (x: number, y: number, z: number) => ({ x: .5 + mirror*x/2, y, z: z/2 });
  const poseLandmarks: FacePoint[] = [];
  poseLandmarks[11] = camera(.15,.25,0);
  poseLandmarks[12] = camera(-.15,.25,0);
  poseLandmarks[13+i] = camera(.15*sign,.4,-.2);
  poseLandmarks[15+i] = camera(.15*sign,.25,-.4);
  const tilt = edge*Math.sqrt(1-turn*turn);
  const point = (x: number, y: number, z = 0) => ({
    ...camera(sign*(.15+.05*(turn*x-tilt*z)),.25+.05*y,.05*(tilt*x+turn*z)),
    visibility: 0 // JS HandLandmarker leaves this at zero for every point.
  });
  const landmarks = [point(0,0)];
  for (let d=0; d<5; d++) {
    const x = d === 0 ? -.42 : .2*d-.5, y = d === 0 ? -.42 : -1;
    const dx = d === 0 ? -.22 : 0, dy = d === 0 ? -.22 : -.32;
    landmarks.push(point(x,y), point(x+dx,y+dy));
    if (d===folded) landmarks.push(point(x+dx,y+dy,-.3), point(x,y,-.3));
    else landmarks.push(point(x+2*dx,y+2*dy), point(x+3*dx,y+3*dy));
  }
  return {poseLandmarks, aspectRatio: 2, hands: [{side,landmarks}]};
}

describe("desktop runtime input mapping", () => {
  it("calibrates neutral face before producing stable head, body, gaze, blink and mouth input", () => {
    const mapper = new FaceInputMapper(2);
    expect(mapper.sample({ landmarks: face() }, 0)).toMatchObject({ headYaw: 0, bodySway: 0, bodyPitch: 0, bodyRoll: 0 });
    expect(mapper.sample({ landmarks: face() }, 33)).toMatchObject({ headYaw: 0, bodySway: 0, bodyPitch: 0, bodyRoll: 0 });
    let motion;
    for (let index = 0; index < 8; index += 1) motion = mapper.sample({
      landmarks: face({ noseX: 0.54, noseY: 0.54, roll: 0.02, gazeX: 0.02 }),
      blendshapes: { eyeBlinkLeft: 1, eyeBlinkRight: 0.8, jawOpen: 0.7 }
    }, 66 + index * 33);
    expect(motion!.headYaw).toBeGreaterThan(0.6);
    expect(motion!.headPitch).toBeGreaterThan(0.25);
    expect(motion!.headRoll).toBeGreaterThan(0.3);
    expect(motion!.bodySway).toBeGreaterThan(0.1);
    expect(motion!.bodyPitch).toBeGreaterThan(0.04);
    expect(motion!.bodyRoll).toBeGreaterThan(0.05);
    expect(motion!.bodySway).toBeLessThan(motion!.headYaw!);
    expect(motion!.bodyPitch).toBeLessThan(motion!.headPitch!);
    expect(motion!.bodyRoll).toBeLessThan(motion!.headRoll!);
    expect(motion!.gazeX).toBeGreaterThan(0.6);
    expect(motion!.blink).toBeGreaterThan(0.85);
    expect(motion!.mouthOpen).toBeGreaterThan(0.65);
  });

  it("keeps non-zero neutral blendshape scores from washing out the face", () => {
    const mapper = new FaceInputMapper(8);
    const neutralBlendshapes = {
      eyeBlinkLeft: 0.16,
      eyeBlinkRight: 0.12,
      jawOpen: 0.14,
      mouthFunnel: 0.1,
      mouthPucker: 0.08
    };
    let motion;
    for (let index = 0; index < 8; index += 1) {
      motion = mapper.sample({ landmarks: face(), blendshapes: neutralBlendshapes }, index * 33);
      expect(motion).toMatchObject({ blink: 0, mouthOpen: 0 });
    }
    for (let index = 0; index < 12; index += 1) {
      motion = mapper.sample({
        landmarks: face(),
        blendshapes: { eyeBlinkLeft: 0.19, eyeBlinkRight: 0.14, jawOpen: 0.17, mouthFunnel: 0.13, mouthPucker: 0.1 }
      }, 264 + index * 33);
    }
    expect(motion).toMatchObject({ blink: 0, mouthOpen: 0 });
  });

  it("ignores natural blinks during calibration but still reaches a full blink and open mouth", () => {
    const mapper = new FaceInputMapper(10);
    for (let index = 0; index < 10; index += 1) {
      const blink = index === 2 || index === 3 ? 0.95 : 0.13;
      const motion = mapper.sample({
        landmarks: face(),
        blendshapes: { eyeBlinkLeft: blink, eyeBlinkRight: blink, jawOpen: index === 4 ? 0.75 : 0.12 }
      }, index * 33);
      expect(motion).toMatchObject({ blink: 0, mouthOpen: 0 });
    }
    let motion;
    for (let index = 0; index < 8; index += 1) motion = mapper.sample({
      landmarks: face(),
      blendshapes: { eyeBlinkLeft: 0.9, eyeBlinkRight: 0.82, jawOpen: 0.72 }
    }, 330 + index * 33);
    expect(motion!.blink).toBeGreaterThan(0.85);
    expect(motion!.mouthOpen).toBeGreaterThan(0.85);
  });

  it("requires agreement from both eyes so one-eye tracking noise does not fade the face", () => {
    const mapper = new FaceInputMapper(2);
    mapper.sample({ landmarks: face(), blendshapes: { eyeBlinkLeft: 0.12, eyeBlinkRight: 0.12 } }, 0);
    mapper.sample({ landmarks: face(), blendshapes: { eyeBlinkLeft: 0.12, eyeBlinkRight: 0.12 } }, 33);
    let motion;
    for (let index = 0; index < 8; index += 1) motion = mapper.sample({
      landmarks: face(),
      blendshapes: { eyeBlinkLeft: 0.95, eyeBlinkRight: 0.14 }
    }, 66 + index * 33);
    expect(motion!.blink).toBe(0);
    expect(motion!.blinkLeft).toBeGreaterThan(0.9);
    expect(motion!.blinkRight).toBeLessThan(0.05);
  });

  it("maps brows, smile, cheeks and vowel groups without discarding legacy mouth-open", () => {
    const mapper = new FaceInputMapper(1);
    mapper.sample({ landmarks: face(), blendshapes: {} }, 0);
    let motion;
    for (let index = 0; index < 8; index += 1) motion = mapper.sample({
      landmarks: face(),
      blendshapes: { browInnerUp: 0.8, browDownLeft: 0.1, browDownRight: 0.25, mouthSmileLeft: 0.7, mouthSmileRight: 0.8, cheekPuff: 0.6, jawOpen: 0.55, mouthFunnel: 0.7, mouthPucker: 0.65 }
    }, 33 + index * 33);
    expect(motion!.browLeft).toBeGreaterThan(0.4);
    expect(motion!.browRight).toBeGreaterThan(0.25);
    expect(motion!.smile).toBeGreaterThan(0.65);
    expect(motion!.cheekPuff).toBeGreaterThan(0.5);
    expect(motion!.mouthOpen).toBeGreaterThan(0.45);
    expect(motion!.mouthU).toBeGreaterThan(0.5);
    expect(motion!.mouthO).toBeGreaterThan(0.4);
  });

  it("drops missing faces so TTL fallback can restore autonomous motion", () => {
    const mapper = new FaceInputMapper(1);
    expect(mapper.sample({ landmarks: face() }, 0)).toBeDefined();
    expect(mapper.sample(undefined, 33)).toBeUndefined();
  });

  it("clears stale blink and mouth output before calibrating a face again", () => {
    const mapper = new FaceInputMapper(2);
    mapper.sample({ landmarks: face(), blendshapes: { eyeBlinkLeft: 0.1, eyeBlinkRight: 0.1, jawOpen: 0.1 } }, 0);
    mapper.sample({ landmarks: face(), blendshapes: { eyeBlinkLeft: 0.1, eyeBlinkRight: 0.1, jawOpen: 0.1 } }, 33);
    let motion;
    for (let index = 0; index < 6; index += 1) motion = mapper.sample({
      landmarks: face(),
      blendshapes: { eyeBlinkLeft: 0.9, eyeBlinkRight: 0.9, jawOpen: 0.75 }
    }, 66 + index * 33);
    expect(motion!.blink).toBeGreaterThan(0.8);
    expect(motion!.mouthOpen).toBeGreaterThan(0.8);
    for (let index = 0; index < 31; index += 1) mapper.sample(undefined, 300 + index * 33);
    expect(mapper.calibrated).toBe(false);
    expect(mapper.sample({
      landmarks: face(),
      blendshapes: { eyeBlinkLeft: 0.14, eyeBlinkRight: 0.12, jawOpen: 0.13 }
    }, 1400)).toMatchObject({ blink: 0, mouthOpen: 0 });
  });

  it("drives a stable two-state mouth without leaving it open after speech", () => {
    const mapper = new MicrophoneInputMapper();
    const silent = new Float32Array(1024).fill(0.002);
    expect(mapper.sample(silent)).toBe(0);
    const loud = Float32Array.from({ length: 1024 }, (_, index) => index % 2 ? 0.12 : -0.12);
    const speaking = Array.from({ length: 5 }, () => mapper.sample(loud));
    expect(speaking.at(-1)).toBe(1);
    expect(speaking.every((value) => value === 0 || value === 1)).toBe(true);
    const closing = Array.from({ length: 5 }, () => mapper.sample(silent));
    expect(closing.at(-1)).toBe(0);
    expect(closing.every((value) => value === 0 || value === 1)).toBe(true);
  });

  it("extracts deterministic local viseme weights from microphone spectrum", () => {
    const mapper = new MicrophoneVisemeMapper();
    const loud = Float32Array.from({ length: 1024 }, (_, index) => index % 2 ? 0.12 : -0.12);
    const spectrum = new Float32Array(512).fill(-100);
    spectrum.fill(-12, 5, 30);
    let motion;
    for (let index = 0; index < 6; index += 1) motion = mapper.sample(loud, spectrum, 48_000);
    expect(motion!.mouthOpen).toBeGreaterThan(0.7);
    expect(motion!.mouthU).toBeGreaterThan(0.5);
    expect(motion!.mouthO).toBeGreaterThan(0.4);
    expect(motion!.mouthOpen).toBeLessThan(1);
    expect(motion!.mouthU! + motion!.mouthO! + motion!.mouthA! + motion!.mouthI! + motion!.mouthE!).toBeLessThanOrEqual(1.001);
    for (let index = 0; index < 12; index++) motion = mapper.sample(new Float32Array(1024), spectrum, 48_000);
    expect(motion).toMatchObject({ mouthOpen: 0, mouthU: 0, mouthO: 0 });
  });

  it("retargets mirrored cameras, compensates pixel aspect and releases one occluded chain", () => {
    for (const mirror of [1,-1]) {
      const mapper = new UpperBodyInputMapper(2);
      const pose = (up: boolean, visibility = 1) => {
        const points: Array<FacePoint & {visibility?: number}> = [];
        const point = (x:number,y:number) => ({x:.5+mirror*x/2,y});
        points[11]=point(.1,.25); points[12]=point(-.1,.25);
        points[13]={...(up ? point(.25,.25) : point(.1,.4)),visibility};
        points[15]=up ? point(.4,.1) : point(.1,.55);
        points[23]=point(.08,.5); points[24]=point(-.08,.5);
        points[25]=point(.08,.7); points[27]=point(.08,.9);
        points[26]=up ? point(-.2,.66) : point(-.08,.7);
        points[28]=up ? point(-.08,.8) : point(-.08,.9);
        return {poseLandmarks:points,aspectRatio:2};
      };
      expect(mapper.sample(pose(false))).toBeUndefined();
      expect(mapper.sample(pose(false))!.shoulderLeft).toBe(0);
      for (let i=0;i<20;i++) mapper.sample(pose(true));
      const raised = mapper.sample(pose(true))!;
      expect(raised.shoulderLeft).toBeCloseTo(90/155,3);
      expect(raised.elbowLeft).toBeCloseTo(45/120,3);
      expect(raised.kneeRight).toBeLessThan(-.5);
      expect(raised.footLiftRight).toBeCloseTo(.5,3);
      expect(raised.kneeLeft).toBe(0);
      expect(mapper.sample(pose(true,0))!.shoulderLeft).toBe(raised.shoulderLeft);
      for(let i=0;i<26;i++) mapper.sample(pose(true,0));
      const released = mapper.sample(pose(true,0))!;
      expect(released.shoulderLeft).toBeLessThan(.01);
      expect(released.kneeRight).toBeLessThan(-.5);
      for(let i=0;i<35;i++) mapper.sample(undefined);
      expect(mapper.calibrated).toBe(false);
    }
  });

  it("keeps palm orientation and each digit independent of mirror, side and foreshortening", () => {
    const digits = ["thumb","index","middle","ring","little"] as const;
    for (const [side,name] of [["left","Left"],["right","Right"]] as const) {
      for (const mirror of [-1,1]) for (const turn of [-1,0,.6,1]) for (let d=0;d<5;d++) {
        const motion = new UpperBodyInputMapper(1).sample(handSample(side,mirror,turn,d))!;
        expect(motion[`palmTurn${name}`]).toBeCloseTo(turn,4);
        expect(motion[`upperDepth${name}`]).toBeCloseTo(.8,4);
        expect(motion[`forearmDepth${name}`]).toBeCloseTo(.8,4);
        digits.forEach((digit,index)=>{
          const curl = motion[`${digit}Curl${name}`];
          if (d===index) expect(curl).toBeGreaterThan(.8);
          else expect(curl).toBe(0);
        });
      }
    }
  });

  it("distinguishes both edges of either hand through a flip even with mirror and wrist roll", () => {
    for (const [side,name] of [["left","Left"],["right","Right"]] as const) {
      for (const mirror of [-1,1]) for (const edge of [-1,1]) for (const turn of [-.6,0,.6]) {
        const sample = handSample(side,mirror,turn,-1,edge);
        const landmarks = sample.hands[0]!.landmarks;
        if (mirror<0) {
          // Rotate 90° in the image plane with 2:1 pixel aspect.
          const origin = landmarks[0]!;
          for (const p of landmarks) [p.x,p.y]=[origin.x-(p.y-origin.y)/2,origin.y+2*(p.x-origin.x)];
        }
        const motion = new UpperBodyInputMapper(1).sample(sample)!;
        expect(motion[`palmTurn${name}`]).toBeCloseTo(turn,4);
        expect(motion[`palmSide${name}`]).toBeCloseTo(edge*Math.sqrt(1-turn*turn),4);
      }
    }
  });

  it("never infers a flip path from a 2D hand, placeholder depth or a collapsed palm", () => {
    const sample = handSample("left",1,.6);
    const landmarks = sample.hands[0]!.landmarks;
    const flat = landmarks.map(({x,y})=>({x,y}));
    const mapper = new UpperBodyInputMapper(1);
    expect(mapper.sample(sample)!.palmSideLeft).toBeCloseTo(.8,4);
    for (const points of [flat,flat.map(p=>({...p,z:0})),landmarks.map((p,i)=>i===5 ? landmarks[17]! : p)]) {
      const motion = mapper.sample({...sample,hands:[{side:"left",landmarks:points}]},130)!;
      expect(motion.palmTurnLeft).toBeDefined();
      expect(motion.palmSideLeft).toBeUndefined();
    }
  });

  it("matches both hands by pose fingertips when wrists cross and hand labels are mirrored", () => {
    const sample = handSample("left",1,1,2);
    sample.hands.push(handSample("right",1,1,3).hands[0]!);
    sample.hands.forEach((hand,i)=>{
      hand.side = i ? "left" : "right";
      const shift = .5-hand.landmarks[0]!.x;
      for (const p of hand.landmarks) p.x+=shift;
      for (const [pose,digit] of [[15,0],[17,20],[19,8],[21,4]] as const) {
        const {x,y} = hand.landmarks[digit]!;
        sample.poseLandmarks[pose+i]={x,y};
      }
    });
    sample.hands.reverse();
    const motion = new UpperBodyInputMapper(1).sample(sample)!;
    expect(motion.middleCurlLeft).toBeGreaterThan(.8);
    expect(motion.ringCurlRight).toBeGreaterThan(.8);
    expect(motion).toMatchObject({ringCurlLeft:0,middleCurlRight:0,palmTurnLeft:1,palmTurnRight:1});
  });

  it("filters fast flips, releases only the missing finger and leaves 2D body recordings sparse", () => {
    const mapper = new UpperBodyInputMapper(1);
    const first = mapper.sample(handSample("left",1,1,1))!;
    const sample = handSample("left",1,-1);
    sample.hands[0]!.landmarks.forEach((p,i)=>{ p.visibility = i===8 ? .1 : 1; });
    const held = mapper.sample(sample,33)!;
    expect(held.indexCurlLeft).toBe(first.indexCurlLeft);
    expect(held.palmTurnLeft).toBeGreaterThan(0);
    expect(held.palmTurnLeft).toBeLessThan(1);
    for (let i=0;i<12;i++) mapper.sample(sample,33);
    const released = mapper.sample(sample,33)!;
    expect(released.indexCurlLeft).toBeUndefined();
    expect(released.ringCurlLeft).toBe(0);
    expect(released.palmTurnLeft).toBeCloseTo(-1,3);
    const poseOnly = {poseLandmarks: sample.poseLandmarks.map(({x,y})=>({x,y})), aspectRatio: 2};
    for (const motion of [mapper.sample(poseOnly,130)!,new UpperBodyInputMapper(1).sample(poseOnly)!]) {
      expect(motion.shoulderLeft).toBeDefined();
      expect(Object.keys(motion).some(k=>/Curl|Depth|palmTurn|palmSide/.test(k))).toBe(false);
    }
  });

  it("maps pose and hand landmarks to calibrated upper-body channels", () => {
    const mapper = new UpperBodyInputMapper(1);
    const pose = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5 }));
    pose[11] = { x: 0.4, y: 0.45 };
    pose[12] = { x: 0.6, y: 0.45 };
    pose[15] = { x: 0.3, y: 0.25 };
    pose[16] = { x: 0.7, y: 0.3 };
    const openHand = Array.from({ length: 21 }, () => ({ x: 0.3, y: 0.15 }));
    openHand[0] = { x: 0.3, y: 0.25 };
    openHand[9] = { x: 0.3, y: 0.2 };
    for (const [index, x] of [[4, 0.15], [8, 0.22], [12, 0.3], [16, 0.38], [20, 0.45]] as const) openHand[index] = { x, y: 0.02 };
    mapper.sample({ poseLandmarks: pose });
    let motion;
    for (let index = 0; index < 8; index += 1) motion = mapper.sample({ poseLandmarks: pose, hands: [{ side: "left", landmarks: openHand }] });
    expect(motion!.armLeft).toBeGreaterThan(0.8);
    expect(motion!.armRight).toBeGreaterThan(0.6);
    expect(motion!.handLeftOpen).toBeGreaterThan(0.2);
    pose[16] = {...pose[15]!};
    for (let i=0;i<10;i++) motion = mapper.sample({poseLandmarks:pose,hands:[{side:"left",landmarks:openHand}]});
    expect(motion!.handLeftOpen).toBeGreaterThan(.2);
    expect(motion!.handRightOpen).toBe(0);
  });
});
