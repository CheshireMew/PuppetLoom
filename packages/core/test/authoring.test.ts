import { placeArm } from "../src/capture-arm.js";
import { captureDrawPasses } from "../src/capture-rig.js";
import { CalmMotionController } from "../src/calm-motion.js";
import { deformedPointsForPreview } from "../src/deform.js";
import { describe, expect, it } from "vitest";
import { applyAuthoringOperations, authoringLayerOverrides, buildAuthoringAudit } from "../src/authoring.js";
import { applyCalibrationOverrides, mergeCalibrationOverrides } from "../src/calibration.js";
import { meshPointAtUv } from "../src/mesh.js";
import { fitReference,fitReferenceSet } from "../src/reference-fit.js";
import { safeBendScale } from "../src/bend-limit.js";
import { ModelPhysicsController, createDefaultAuthoringModel, sampleBindingKeyform, evaluateLayerAuthoring } from "../src/model.js";
import { deformedPoints, neutralMotionState } from "../src/deform.js";
import type { GeometryEditOperation, LayerBinding, PuppetLoomProject } from "../src/types.js";

function fixture(): PuppetLoomProject {
  const layer: LayerBinding = {
    id: "face", sourceName: "face", sourcePath: ["face"], role: "face", side: "center", order: 0, opacity: 1, blendMode: "normal",
    bounds: { x: 0, y: 0, width: 1, height: 1 }, texture: "textures/face.png", pivot: { x: 0.5, y: 0.5 },
    mesh: {
      rows: 2, cols: 2,
      points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }],
      uvs: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }], triangles: [0, 1, 2, 1, 3, 2]
    },
    weights: { head: 0, body: 0, gaze: 0, physics: 0 }, parentGroup: "root"
  };
  return {
    version: 3, name: "authoring", canvas: { width: 100, height: 100 },
    source: { originalFileName: "fixture.psd", psdSha256: "0".repeat(64), psdPath: "source/fixture.psd" },
    rigLevel: "minimal", layers: [layer], model: createDefaultAuthoringModel(), anchors: {},
    runtime: {
      seed: 1, profile: "calm-v1",
      envelope: { headYaw: 0, headPitch: 0, headRollDegrees: 0, bodySway: 0, bodyRollDegrees: 0, gazeX: 0, gazeY: 0, breath: 0, globalScale: 1 },
      features: { headTurn: false, bodyFollow: false, gaze: false, hairPhysics: false, blink: false, mouthMotion: false }
    },
    quality: { poseValidations: [], safetyScale: 1, issues: [] }, disabledReasons: []
  };
}

describe("authoring operations", () => {
  it("keeps capture separate from actions, previews, and explicit parameters", () => {
    const p=fixture();
    p.canvas.width=200;
    const chain = {side:"Left" as const,kind:"arm" as const,root:{x:0,y:0},hinge:{x:0,y:.5},end:{x:0,y:1},
      layers:["face"],tips:[],covers:[],limits:[90,90,45] as [number,number,number],sleeve:0};
    const id=p.model.parameters[0]!.id;
    const rig={chains:[chain],travel:{x:.1,y:.1},hems:[],
      responses:[{input:"shoulderLeft" as const,parameter:id,follow:.5,drag:.5,frequency:3,damping:.8}]};
    const bind=()=>applyAuthoringOperations(p,[{op:"set-capture-rig",rig}]);
    const project=bind();
    const ctrl=new CalmMotionController(project);
    const pose=(t:number,shoulderLeft:number,override=false)=>ctrl.sampleForRender(t,{primaryMotion:false,runtimeControl:{
      version:1,viewerId:1,capturedAtMs:t*1000,sources:[{id:"camera",updatedAtMs:t*1000,priority:55,blend:1,
        motion:{shoulderLeft},...(override?{parameters:{[id]:.3}}:{})}]}});
    const raised=pose(0,1);
    expect(raised.parameters![id]).toBeLessThan(0);
    const layer=project.layers[0]!;
    const result=deformedPoints(project,layer,raised);
    expect(result[2]!.x).toBeCloseTo(.5);
    expect(result[2]!.y).toBeCloseTo(0);
    expect(deformedPointsForPreview(project,layer,raised)).toEqual(result);
    expect(deformedPoints(project,layer,pose(.02,0))).toEqual(layer.mesh.points);
    expect(pose(.04,.7,true).parameters![id]).toBe(.3);
    ctrl.reset();
    expect(ctrl.sample(0).capture).toBeUndefined();
    expect(p.model.captureRig).toBeUndefined();
    chain.layers=["absent"];
    expect(bind).toThrow();
  });
  it("keeps palms rigid and the forearm facing up when a projected elbow changes sign",()=>{
    const p=fixture();
    p.canvas.width=200;
    const drawing=(layer:string)=>({layer,start:{x:.5,y:.9},end:{x:.5,y:.1}});
    const chain={kind:"arm" as const,side:"Left" as const,layers:["face"],tips:[],covers:[],sleeve:1,
      root:{x:.5,y:.2},hinge:{x:.5,y:.4},end:{x:.5,y:.6},limits:[130,100,38] as [number,number,number],
      drawings:{upper:drawing("upper"),forearm:drawing("sleeve"),palm:drawing("palm"),relaxed:drawing("rest"),mirror:false}};
    const motion={forearmLeftX:.02,forearmLeftY:-.99,shoulderLeft:0,elbowLeft:1};
    const first=placeArm(p.canvas,chain,motion,undefined,1/30);
    const folded=placeArm(p.canvas,chain,{...motion,elbowLeft:-1,forearmLeftX:-.02},first,1/30);
    expect(folded.palm).toBe(true);
    expect(Math.abs(folded.lower-first.lower)).toBeLessThan(.05);
    const old=placeArm(p.canvas,chain,{shoulderLeft:-.08,elbowLeft:-.4,handLeftX:.2,handLeftY:.1,
      handRightX:-.2,handRightY:.1},undefined,1/30);
    expect(Math.cos(old.lower)).toBeLessThan(-.8);
    p.model.captureRig={chains:[chain],travel:{x:0,y:0},hems:[],responses:[]};
    const entries=["face","upper","sleeve","palm","rest"].map(id=>({layer:{...p.layers[0]!,id}}));
    const passes=captureDrawPasses(p,{...neutralMotionState,capture:{joints:{},lag:{},arms:{Left:folded}}},entries,l=>l.mesh.points,()=>1);
    const posed=passes.filter(pass=>pass.points);
    expect(posed.map(p=>p.entry.layer.id)).toEqual(["upper","palm","sleeve"]);
    const [a,b,d]=posed[1]!.points;
    expect(Math.hypot((b!.x-a!.x)*200,(b!.y-a!.y)*100)).toBeCloseTo(200);
    expect(Math.hypot((d!.x-a!.x)*200,(d!.y-a!.y)*100)).toBeCloseTo(100);
  });
  it("draws every arm triangle once across the two sides of a cuff",()=>{
    const p=fixture(), arm=p.layers[0]!;
    const lace={...arm,id:"lace",order:3};
    arm.mesh.points.push({x:.5,y:.5});
    arm.mesh.triangles=[0,1,4, 1,3,4, 1,3,2];
    const rig={chains:[{side:"Left" as const,kind:"arm" as const,root:{x:0,y:0},hinge:{x:0,y:.5},end:{x:0,y:1},
      layers:[arm.id],tips:[],covers:[lace.id],limits:[90,90,30] as [number,number,number],sleeve:1,frontOrder:2}],
      travel:{x:0,y:0},hems:[],responses:[]};
    p.model.captureRig=rig;
    const draw=captureDrawPasses(p,{...neutralMotionState,capture:{joints:{shoulderLeft:.6},lag:{}}},[{layer:arm},{layer:lace}]);
    expect(draw.map(d=>d.entry.layer.id)).toEqual([arm.id,arm.id,lace.id,arm.id]);
    expect(draw.flatMap(d=>d.ranges??[])).toEqual([{start:0,count:3},{start:3,count:3},{start:6,count:3}]);
  });
  it("locks planted shoe contacts independently of knee and hip motion",()=>{
    const p=fixture();
    const rig={chains:[{side:"Right" as const,kind:"leg" as const,root:{x:0,y:0},hinge:{x:0,y:.5},end:{x:0,y:1},
      layers:["face"],tips:[],covers:[],limits:[45,76,25] as [number,number,number],sleeve:0}],
      travel:{x:.1,y:.12},responses:[],hems:[]};
    const project=applyAuthoringOperations(p,[{op:"set-capture-rig",rig}]);
    const pose={...neutralMotionState,capture:{lag:{},joints:{hipRight:.4,kneeRight:-.68,footShiftRight:0,footLiftRight:0,pelvisDrop:.8,pelvisX:.45}}};
    const ankle=deformedPoints(project,project.layers[0]!,pose)[2]!;
    expect(ankle.x).toBeCloseTo(0,5);
    expect(ankle.y).toBeCloseTo(1,5);
  });
  it("holds gravity after a stop and restores the original hair when strength is zero", () => {
    const p=fixture(), layer=p.layers[0]!;
    layer.role="backHair"; layer.weights.head=1; layer.pivot={x:0,y:0};
    p.runtime.features.hairPhysics=true; p.runtime.envelope.headRollDegrees=15;
    const setup=(strength:number)=>applyAuthoringOperations(p,[{op:"set-hair-gravity",layerId:"face",strength}]);
    const original=setup(0), weighted=setup(0.85), pose={...neutralMotionState,headRoll:1};
    const run=(project:PuppetLoomProject,state=pose)=>deformedPoints(project,project.layers[0]!,state);
    expect(run(weighted,neutralMotionState)).toEqual(run(original,neutralMotionState));
    expect(run(weighted)[0]).toEqual(run(original)[0]);
    expect(run(weighted)[2]!.x).toBeGreaterThan(run(original)[2]!.x+0.02);
    expect(run(weighted,{...pose,timeSeconds:30})).toEqual(run(weighted));
    expect(run(original)).toEqual(run(p));
  });
  it("binds arbitrary axes with reversible independent springs and pixel-correct hinge rotation",()=>{
    const p=fixture(); p.canvas.width=200;
    const part={id:"ribbon",driver:"head-yaw" as const,root:{x:0,y:0},tip:{x:1,y:0},mode:"hinge" as const,
      hold:0.1,response:10,damping:0.76,inertiaDegrees:16,maxDegrees:22,gravity:0};
    const authored=applyAuthoringOperations(p,[{op:"set-flexible-parts",layerId:"face",parts:[part]}]);
    const restored=applyCalibrationOverrides(p,{model:authored.model,layers:authoringLayerOverrides(p,authored)});
    const ctrl=new ModelPhysicsController(restored), state={...neutralMotionState,headYaw:1};
    const run=(sample:typeof state)=>deformedPoints(restored,restored.layers[0]!,sample);
    const early=run(ctrl.sample(state,0));
    expect(early[0]).toEqual({x:0,y:0});
    expect(early[1]!.y).toBeLessThan(-0.2);
    expect(Math.hypot(early[1]!.x*200,early[1]!.y*100)).toBeCloseTo(200,8);
    for (let t=1;t<180;t++) ctrl.sample(state,t/60);
    expect(run(ctrl.sample(state,3))[1]!.y).toBeCloseTo(run(state)[1]!.y,6);
    const clean=applyAuthoringOperations(restored,[{op:"set-flexible-parts",layerId:"face",parts:[]}]);
    expect(clean.model).toEqual(p.model);
    const up={...part,root:{x:0,y:1},tip:{x:0,y:0},mode:"bend" as const};
    const bend=applyAuthoringOperations(p,[{op:"set-flexible-parts",layerId:"face",parts:[up]}]);
    const pts=deformedPoints(bend,bend.layers[0]!,new ModelPhysicsController(bend).sample(state,0));
    expect(pts[2]).toEqual({x:0,y:1});
    expect(Math.abs(pts[0]!.x)).toBeGreaterThan(0.01);
    expect(()=>applyAuthoringOperations(p,[{op:"set-flexible-parts",layerId:"face",parts:[part,up]}])).toThrow();
  });
  it("integrates a bent tail along its painted centreline and protects the root",()=>{
    const p=fixture();
    const part={id:"tail",mode:"bend" as const,driver:"body-sway" as const,root:{x:0,y:0},tip:{x:1,y:1},
      path:[{x:0,y:1}],hold:0,response:8,damping:.7,inertiaDegrees:10,maxDegrees:20,gravity:0};
    const project=applyAuthoringOperations(p,[{op:"set-flexible-parts",layerId:"face",parts:[part]}]);
    const state={...neutralMotionState,parameters:{"param-body-sway":-1,"param-flex-tail":0}};
    const pts=deformedPoints(project,project.layers[0]!,state);
    const theta=Math.PI/36;
    expect(pts[0]).toEqual({x:0,y:0});
    expect(pts[2]!.x).toBeCloseTo((Math.cos(theta)-1)/theta,7);
    expect(pts[2]!.y).toBeCloseTo(Math.sin(theta)/theta,7);
    expect(pts[3]!.y-pts[2]!.y).toBeCloseTo((Math.cos(theta)-Math.cos(2*theta))/theta,7);
    expect(()=>applyAuthoringOperations(p,[{op:"set-flexible-parts",layerId:"face",parts:[{...part,path:[part.tip]}]}])).toThrow();
  });

  it("preserves off-vertex and overlapping roots regardless of authoring order",()=>{
    const p=fixture();
    const part={driver:"head-yaw" as const,mode:"bend" as const,hold:0,response:8,damping:0.7,
      inertiaDegrees:18,maxDegrees:32,gravity:0.5,radiusPixels:110};
    const a={...part,id:"a",root:{x:0.1,y:0.2},tip:{x:1,y:1}};
    const b={...part,id:"b",root:{x:0.5,y:0.1},tip:{x:0,y:1}};
    function run(parts:typeof a[]) {
      const rig=applyAuthoringOperations(p,[{op:"set-flexible-parts",layerId:"face",parts}]);
      const state=new ModelPhysicsController(rig).sample({...neutralMotionState,headYaw:1},0);
      return deformedPoints(rig,rig.layers[0]!,state);
    }
    const points=run([a,b]),reverse=run([b,a]);
    for (const {root} of [a,b]) {
      const projected=meshPointAtUv({...p.layers[0]!.mesh,points},root);
      expect(projected.x).toBeCloseTo(root.x,9);
      expect(projected.y).toBeCloseTo(root.y,9);
    }
    expect(points[3]!.x).not.toBeCloseTo(1,3);
    for (const [i,q] of points.entries()) {
      expect(q.x).toBeCloseTo(reverse[i]!.x,9);
      expect(q.y).toBeCloseTo(reverse[i]!.y,9);
    }
  });
  it("limits an interior fold even when both endpoints retain winding",()=>{
    const a=fixture().layers[0]!.mesh.points;
    const limit=safeBendScale(a,a.map(p=>({x:1-p.x,y:1-p.y})),[0,1,2]);
    expect(limit.triangle).toBe(0);
    expect(limit.scale).toBeCloseTo((1-Math.sqrt(0.1))/2,7);
  });
  it("fits registered layers together without sharing their neutral offsets or training on held out observations",()=>{
    const p=fixture();
    p.layers.push({...structuredClone(p.layers[0]!),id:"nose",role:"nose"});
    const layers=["face","nose"].map((layerId,i)=>({layerId,
      landmarks:[{id:"corner",joint:"bridge",uv:{x:0,y:0}}],
      samples:[0,.5,1].map(pitch=>({yaw:0,pitch,holdout:pitch===.5,
        points:{corner:{x:50+i*5,y:32+i*9+(pitch===.5?3:pitch*(5+i*2))}}}))}));
    const input={baseRevision:0,mode:"pitch",radiusPixels:70,layers};
    const {patch,report}=fitReferenceSet(p,input);
    expect(report.status).toBe("awaiting-visual-review");
    expect(patch.operations).toHaveLength(2);
    expect(report).toMatchObject({maxJointDriftPixels:0,worstDisagreement:1});
    const candidate=applyAuthoringOperations(p,patch.operations);
    for(const l of candidate.layers)
      expect(deformedPoints(candidate,l,{...neutralMotionState,headPitch:1})[0]!.y).toBeCloseTo(.06);
    layers[0]!.samples[1]!.holdout=false;
    expect(()=>fitReferenceSet(p,input)).toThrow(/留出/);
  });

  it("learns pitch residuals, preserves authored yaw and measures withheld poses independently",()=>{
    const p=applyAuthoringOperations(fixture(),[{op:"upsert-binding",binding:{id:"head",target:{kind:"layer",id:"face"},
      parameterIds:["param-head-pitch","param-head-yaw"],keyforms:[0,1].flatMap(yaw=>[0,1].map(pitch=>({
        values:[pitch,yaw] as [number,number],meshPointDeltas:{"0":{x:0.1*yaw,y:0}}})))}}]);
    const input={layerId:"face",baseRevision:0,mode:"pitch",radiusPixels:70,
      landmarks:[{id:"nose",uv:{x:0,y:0}},{id:"pin",uv:{x:1,y:1},fixed:true}],
      samples:[0,1].flatMap(yaw=>[0,0.5,1].map(pitch=>({yaw,pitch,holdout:pitch===0.5,points:{nose:{x:50+15*yaw,y:30+pitch*5}}})))};
    const {patch,report}=fitReference(p,input);
    expect(report.status).toBe("awaiting-visual-review");
    expect(report.holdout!.proposal.rmsPixels).toBeCloseTo(0,6);
    const next=applyAuthoringOperations(p,patch.operations);
    expect(next.model.bindings).toHaveLength(1);
    const points=deformedPoints(next,next.layers[0]!,{...neutralMotionState,headYaw:1});
    expect(points[0]!.x).toBeCloseTo(0.1,9);
    expect(points[0]!.y).toBe(0);
    expect(fitReference(p,{...input,mode:"joint"}).report.training!.proposal.rmsPixels).toBeCloseTo(0,6);
    expect(()=>fitReference(p,{...input,samples:input.samples.slice(1)})).toThrow();
    const more=input.samples.flatMap(s=>s.holdout?[0.1,0.2,0.3,0.4,0.5].map(pitch=>({...s,pitch,points:{nose:{...s.points.nose,y:30+pitch*5}}})):[s]);
    const large=fitReference(p,{...input,samples:more});
    expect(large.patch.previews).toHaveLength(12);
    expect(large.report.rows).toHaveLength(14);
  });
  it("transports a closed aperture through the head surface instead of adding open-eye offsets", () => {
    const project = applyAuthoringOperations(fixture(), [
      { op: "set-layer-head-pose", layerId: "face", mode: "keyforms" },
      { op: "upsert-binding", binding: { id: "head", target: { kind: "layer", id: "face" }, parameterIds: ["param-head-yaw", "param-head-pitch"],
        keyforms: [0, 1].flatMap(yaw => [0, 1].map(pitch => ({ values: [yaw, pitch] as [number, number], meshPointDeltas: { "2": { x: 0, y: -0.5 * yaw }, "3": { x: 0, y: -0.5 * yaw } } }))) } },
      { op: "upsert-binding", binding: { id: "blink", target: { kind: "layer", id: "face" }, parameterIds: ["param-blink"],
        keyforms: [{ values: [0] }, { values: [1], meshPointDeltas: { "0": { x: 0, y: 0.45 }, "1": { x: 0, y: 0.45 }, "2": { x: 0, y: -0.45 }, "3": { x: 0, y: -0.45 } } }] } }
    ]);
    const points = evaluateLayerAuthoring(project, project.layers[0]!, { ...neutralMotionState, headYaw: 1, blink: 1 }).points;
    expect(points[0]!.y).toBeCloseTo(0.225, 10);
    expect(points[2]!.y).toBeCloseTo(0.275, 10);
    expect(points[2]!.y).toBeGreaterThan(points[0]!.y);
  });
  it("persists complete head keyforms without applying procedural yaw twice, while retaining roll", () => {
    const before = fixture();
    before.layers[0]!.weights.head = 1;
    before.runtime.envelope.headYaw = 1;
    before.runtime.envelope.headPitch = 1;
    before.runtime.envelope.headRollDegrees = 10;
    const after = applyAuthoringOperations(before, [
      { op: "set-layer-head-pose", layerId: "face", mode: "keyforms" },
      { op: "upsert-binding", binding: { id: "reference-head", target: { kind: "layer", id: "face" }, parameterIds: ["param-head-yaw"],
        keyforms: [{ values: [0] }, { values: [1], meshPointDeltas: { "0": { x: 0.04, y: 0.02 } } }] } }
    ]);
    const restored = applyCalibrationOverrides(before, { model: after.model, layers: authoringLayerOverrides(before, after) });
    expect(restored.layers[0]!.headPoseMode).toBe("keyforms");
    const state = { ...neutralMotionState, headYaw: 1, headPitch: 1 };
    const posed = deformedPoints(restored, restored.layers[0]!, state)[0]!;
    expect(posed.x).toBeCloseTo(0.04, 10);
    expect(posed.y).toBeCloseTo(0.02, 10);
    expect(deformedPoints(restored, restored.layers[0]!, { ...state, headRoll: 1 })[0]).not.toEqual({ x: 0.04, y: 0.02 });
    const switched = applyAuthoringOperations(restored, [{ op: "set-layer-head-pose", layerId: "face", mode: "procedural" }]);
    expect(switched.model).toEqual(restored.model);
    expect(applyCalibrationOverrides(restored, { layers: authoringLayerOverrides(restored, switched) }).layers[0]!.headPoseMode).toBeUndefined();
  });
  it("inserts complete two-dimensional key rows using runtime interpolation without changing existing poses", () => {
    const before = applyAuthoringOperations(fixture(), [{ op: "upsert-binding", binding: {
      id: "turn", parameterIds: ["param-head-yaw", "param-head-pitch"], target: { kind: "layer", id: "face" },
      keyforms: [-1, 1].flatMap((x) => [-1, 1].map((y) => ({ values: [x, y] as [number, number], meshPointDeltas: { "1": { x: x * 0.02 + x * y * 0.01, y: y * 0.02 } }, transform: { translation: { x: x * 0.01, y: y * 0.01 }, rotationDegrees: x * 3, scale: { x: 1 + y * 0.01, y: 1 } }, opacityMultiplier: 0.9 + x * 0.05, drawOrderOffset: x * 2 })))
    } }]);
    const after = applyAuthoringOperations(before, [
      { op: "insert-binding-key", bindingId: "turn", parameterId: "param-head-yaw", value: 0 },
      { op: "insert-binding-key", bindingId: "turn", parameterId: "param-head-pitch", value: 0.25 }
    ]);
    expect(after.model.bindings[0]!.keyforms).toHaveLength(9);
    expect(after.model.bindings[0]!.keyforms.slice(0, 4)).toEqual(before.model.bindings[0]!.keyforms);
    for (const x of [-1, -0.63, 0, 0.37, 1]) for (const y of [-1, -0.4, 0.25, 0.8, 1]) {
      const previous = sampleBindingKeyform(before.model.bindings[0]!, [x, y]);
      const current = sampleBindingKeyform(after.model.bindings[0]!, [x, y]);
      expect(current.meshPointDeltas!["1"]!.x).toBeCloseTo(previous.meshPointDeltas!["1"]!.x, 12);
      expect(current.meshPointDeltas!["1"]!.y).toBeCloseTo(previous.meshPointDeltas!["1"]!.y, 12);
      expect(current.transform!.rotationDegrees).toBeCloseTo(previous.transform!.rotationDegrees!, 12);
      expect(current.transform!.scale!.x).toBeCloseTo(previous.transform!.scale!.x, 12);
      expect(current.opacityMultiplier).toBeCloseTo(previous.opacityMultiplier!, 12);
      expect(current.drawOrderOffset).toBeCloseTo(previous.drawOrderOffset!, 12);
    }
    expect(applyAuthoringOperations(after, [{ op: "insert-binding-key", bindingId: "turn", parameterId: "param-head-yaw", value: 0 }])).toEqual(after);
  });
  it("edits an existing keyform with ordered rest-space selection without touching the other poses", () => {
    const before = applyAuthoringOperations(fixture(), [
      { op: "upsert-parameter", parameter: { id: "custom", name: "Custom", group: "Custom", kind: "continuous", min: -1, default: 0, max: 1 } },
      { op: "upsert-binding", binding: { id: "local", parameterIds: ["custom"], target: { kind: "layer", id: "face" }, keyforms: [{ values: [-1], meshPointDeltas: { "3": { x: 0.01, y: 0 } } }, { values: [0] }, { values: [1] }] } }
    ]);
    const operation: GeometryEditOperation = { op: "transform-keyform", bindingId: "local", values: [1], coordinateSpace: "rest-canvas", selection: { kind: "rect", rect: { x: 0.8, y: -0.1, width: 0.4, height: 1.2 } }, transforms: [{ kind: "translate", delta: { x: -0.1, y: 0 } }, { kind: "scale", origin: { x: 0, y: 0 }, factors: { x: 0.5, y: 1 } }] };
    const after = applyAuthoringOperations(before, [operation]);
    const [negative, neutral, edited] = after.model.bindings[0]!.keyforms;
    expect(negative).toEqual(before.model.bindings[0]!.keyforms[0]);
    expect(neutral).toEqual({ values: [0] });
    expect(edited!.meshPointDeltas!["1"]!.x).toBeCloseTo(-0.55);
    expect(edited!.meshPointDeltas!["3"]!.x).toBeCloseTo(-0.55);
    expect(Object.keys(edited!.meshPointDeltas!)).toEqual(["1", "3"]);
    expect(after.layers).toEqual(before.layers);
    expect(before.model.bindings[0]!.keyforms[2]).toEqual({ values: [1] });
    expect(buildAuthoringAudit({ version: 1, baseRevision: 0, operations: [operation] }, before, after).previews[0]!.parameters).toEqual({ custom: 1 });
    expect(() => applyAuthoringOperations(before, [{ ...operation, values: [0.5] }])).toThrow(/已有关键形/);
    expect(() => applyAuthoringOperations(before, [{ ...operation, selection: { kind: "indices", indices: [999] } }])).toThrow(/不存在的顶点/);
    expect(() => applyAuthoringOperations(before, [{ ...operation, selection: { kind: "line", start: { x: 0, y: 0 }, end: { x: 0, y: 0 }, radius: 1 } }])).toThrow(/不能重合/);
  });

  it("applies feathered geometry edits and preserves a zero operation exactly", () => {
    const before = applyAuthoringOperations(fixture(), [
      { op: "upsert-binding", binding: { id: "local", parameterIds: ["param-head-yaw"], target: { kind: "layer", id: "face" }, keyforms: [{ values: [0] }] } }
    ]);
    const operation: GeometryEditOperation = { op: "transform-keyform", bindingId: "local", values: [0], coordinateSpace: "rest-canvas", selection: { kind: "circle", center: { x: 0, y: 0 }, radius: 2, feather: 1 }, transforms: [{ kind: "translate", delta: { x: 0.1, y: 0 } }] };
    const after = applyAuthoringOperations(before, [operation]);
    expect(after.model.bindings[0]!.keyforms[0]!.meshPointDeltas!["0"]!.x).toBeCloseTo(0.1);
    expect(after.model.bindings[0]!.keyforms[0]!.meshPointDeltas!["1"]!.x).toBeCloseTo(0.05);
    const noop = applyAuthoringOperations(before, [{ ...operation, transforms: [{ kind: "translate", delta: { x: 0, y: 0 } }] }]);
    expect(noop).toEqual(before);
  });
  it("builds parameters, deformers, attachments and bindings as one validated graph", () => {
    const before = fixture();
    const after = applyAuthoringOperations(before, [
      { op: "upsert-parameter", parameter: { id: "smile", name: "Smile", group: "Expression", kind: "continuous", min: 0, default: 0, max: 1 } },
      { op: "upsert-deformer", deformer: { id: "face-warp", name: "Face Warp", kind: "warp", bounds: { x: 0, y: 0, width: 1, height: 1 }, rows: 2, cols: 2, controlPoints: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }] } },
      { op: "set-layer-deformer", layerId: "face", deformerId: "face-warp" },
      { op: "upsert-binding", binding: { id: "smile-face", parameterIds: ["smile"], target: { kind: "layer", id: "face" }, keyforms: [{ values: [0] }, { values: [1], meshPointDeltas: { "2": { x: 0.03, y: -0.02 } } }] } }
    ]);
    expect(after.model.parameters.some((parameter) => parameter.id === "smile")).toBe(true);
    expect(after.layers[0]!.deformerId).toBe("face-warp");
    expect(after.model.bindings[0]!.id).toBe("smile-face");
    expect(before.layers[0]!.deformerId).toBeUndefined();
  });

  it("requires explicit cascading before removing referenced graph nodes", () => {
    const built = applyAuthoringOperations(fixture(), [
      { op: "upsert-parameter", parameter: { id: "custom", name: "Custom", group: "Custom", kind: "continuous", min: 0, default: 0, max: 1 } },
      { op: "upsert-binding", binding: { id: "custom-face", parameterIds: ["custom"], target: { kind: "layer", id: "face" }, keyforms: [{ values: [0] }, { values: [1] }] } }
    ]);
    expect(() => applyAuthoringOperations(built, [{ op: "remove-parameter", id: "custom" }])).toThrow(/cascade/);
    const removed = applyAuthoringOperations(built, [{ op: "remove-parameter", id: "custom", cascade: true }]);
    expect(removed.model.parameters.some((parameter) => parameter.id === "custom")).toBe(false);
    expect(removed.model.bindings).toHaveLength(0);
  });

  it("moves complete layers in recoverable back-to-front order without mutating the baseline", () => {
    const before = fixture();
    const face = before.layers[0]!;
    before.layers = [
      { ...face, id: "face", sourceName: "face", sourcePath: ["face"], role: "face", order: 0 },
      { ...face, id: "brow", sourceName: "brow", sourcePath: ["brow"], role: "eyebrow", order: 1 },
      { ...face, id: "neck", sourceName: "neck", sourcePath: ["neck"], role: "neck", order: 2 },
      { ...face, id: "back-hair", sourceName: "back_hair", sourcePath: ["back_hair"], role: "backHair", order: 3 }
    ];
    const after = applyAuthoringOperations(before, [
      { op: "move-layer", layerId: "back-hair", beforeLayerId: "face" }
    ]);
    expect(after.layers.map((layer) => layer.id)).toEqual(["back-hair", "face", "brow", "neck"]);
    expect(after.layers.map((layer) => layer.order)).toEqual([0, 1, 2, 3]);
    expect(before.layers.map((layer) => layer.id)).toEqual(["face", "brow", "neck", "back-hair"]);
    expect(authoringLayerOverrides(before, after)).toMatchObject({
      "back-hair": { order: 0 },
      face: { order: 1 },
      brow: { order: 2 },
      neck: { order: 3 }
    });
    const audit = buildAuthoringAudit({ version: 1, baseRevision: 0, operations: [{ op: "move-layer", layerId: "back-hair", beforeLayerId: "face" }] }, before, after);
    expect(audit.changes?.filter((change) => change.collection === "layers").map((change) => change.id).sort()).toEqual(["back-hair", "brow", "face", "neck"]);
    expect(audit.changes).toEqual(before.layers.map((layer) => ({ collection: "layers", id: layer.id, kind: "updated", fields: ["order"] })));
  });

  it("rejects ambiguous or self-referencing layer moves", () => {
    expect(() => applyAuthoringOperations(fixture(), [{ op: "move-layer", layerId: "face" }])).toThrow(/必须且只能/);
    expect(() => applyAuthoringOperations(fixture(), [{ op: "move-layer", layerId: "face", beforeLayerId: "face" }])).toThrow(/不能引用自身/);
  });

  it("turns keyform coordinates into visual evidence previews and persists intent in calibration", () => {
    const before = fixture();
    const patch = {
      version: 1 as const,
      baseRevision: 0,
      label: "增加笑容参数",
      operations: [
        { op: "upsert-parameter" as const, parameter: { id: "smile", name: "Smile", group: "Expression", kind: "continuous" as const, min: 0, default: 0, max: 1 } },
        { op: "upsert-binding" as const, binding: { id: "smile-face", parameterIds: ["smile"] as [string], target: { kind: "layer" as const, id: "face" }, keyforms: [{ values: [0] as [number] }, { values: [1] as [number], opacityMultiplier: 0.8 }] } }
      ]
    };
    const after = applyAuthoringOperations(before, patch.operations);
    const audit = buildAuthoringAudit(patch, before, after);
    expect(audit.previews.map((preview) => preview.parameters)).toEqual([{ smile: 0 }, { smile: 1 }]);

    const attachments = authoringLayerOverrides(before, after);
    const overrides = mergeCalibrationOverrides({}, { model: after.model, ...(Object.keys(attachments).length > 0 ? { layers: attachments } : {}) });
    const reopened = applyCalibrationOverrides(before, overrides);
    expect(reopened.model).toEqual(after.model);
  });
});
