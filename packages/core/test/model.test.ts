import { describe, expect, it } from "vitest";
import { bindMouthParts } from "../src/oral-rig.js";
import { speechFrames, withSpeech } from "../src/speech.js";
import { deformedPoints, deformedPointsForPreview, neutralMotionState } from "../src/deform.js";
import { createDefaultAuthoringModel, evaluateLayerAuthoring, ModelPhysicsController, resolveMotionState, resolveParameterValues } from "../src/model.js";
import { parsePuppetLoomProject } from "../src/project-format.js";
import { CalmMotionController } from "../src/calm-motion.js";
import { measureLayerVisibility } from "../src/offline-render.js";
import { trackValue } from "../src/model.js";
import { applyAuthoringOperations } from "../src/authoring.js";
import { createCubismParameterMappings, generateCubismSidecars } from "../src/cubism-format.js";
import { featureGatedMotionState, authoredLayersInRenderOrder, authoredOpacityFor } from "../src/render-contract.js";
import { puppetLoomProjectSchema } from "../src/schema.js";
import type { AuthoringModel, LayerBinding, PuppetLoomProject } from "../src/types.js";

function layer(id = "layer", order = 0): LayerBinding {
  return {
    id, sourceName: id, sourcePath: [id], role: "accessory", side: "center", order, opacity: 1, blendMode: "normal",
    bounds: { x: 0, y: 0, width: 1, height: 1 }, texture: `textures/${id}.png`, pivot: { x: 0, y: 0 },
    mesh: {
      rows: 2, cols: 2,
      points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }],
      uvs: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }, { x: 1, y: 1 }],
      triangles: [0, 1, 2, 1, 3, 2]
    },
    weights: { head: 0, body: 0, gaze: 0, physics: 0 }, parentGroup: "root"
  };
}

function project(model: AuthoringModel = createDefaultAuthoringModel(), layers = [layer()]): PuppetLoomProject {
  return {
    version: 3, name: "authoring-model", canvas: { width: 100, height: 100 },
    source: { originalFileName: "fixture.psd", psdSha256: "0".repeat(64), psdPath: "source/fixture.psd" },
    rigLevel: "minimal", layers, model, anchors: {},
    runtime: {
      seed: 1, profile: "calm-v1",
      envelope: { headYaw: 0, headPitch: 0, headRollDegrees: 0, bodySway: 0, bodyRollDegrees: 0, gazeX: 0, gazeY: 0, breath: 0, globalScale: 1 },
      features: { headTurn: false, bodyFollow: false, gaze: false, hairPhysics: false, blink: false, mouthMotion: false }
    },
    quality: { poseValidations: [], safetyScale: 1, issues: [] }, disabledReasons: []
  };
}

describe("layer visibility and input ownership", () => {
  it("attributes only the post-clip foreground that actually covers a target", () => {
    const p = project(createDefaultAuthoringModel(), [layer("behind"),layer("pin",1),
      {...layer("hair",2), opacity:.5}, {...layer("mask",3), visible:false},
      {...layer("sleeve",4), clipLayerId:"mask"}]);
    const sources = new Map(p.layers.map(l=>[l.id, {width:1, height:1,
      data:new Uint8ClampedArray([0,0,0,l.id==="mask"?0:255])}]));
    const rect = {x:40,y:40,width:4,height:4};
    const check = () => measureLayerVisibility(p,sources,neutralMotionState,"pin",rect).measurement;
    const r = check();
    expect(r.paintedAlphaPixels).toBeCloseTo(16);
    expect(r.visibleFraction).toBeCloseTo(127/255);
    expect(r.coveredBy.map(l=>l.layer)).toEqual(["hair"]);
    sources.get("mask")!.data[3] = 255;
    expect(check().status).toBe("covered");
    sources.get("pin")!.data[3] = 0;
    expect(check().visibleFraction).toBeNull();
  });

  it("an unrelated joint or disabled source cannot cancel an authored pose", () => {
    const p = project();
    p.runtime.features.upperBodyTracking = true;
    p.model.captureRig = { chains:[],hems:[],travel:{x:0,y:0},responses:[
      {input:"spineLean",parameter:"param-body-roll",frequency:3,damping:.74,follow:1,drag:0}] };
    p.model.behaviors.push({id:"tilt",name:"tilt",duration:1,loop:false,autoplay:true,tracks:[
      {target:{kind:"parameter",id:"param-body-roll"},keyframes:[{time:0,value:.43}]}]});
    const controller = new CalmMotionController(p);
    const pose = controller.sample(0,{primaryMotion:false,nowMs:0,runtimeControl:{version:1,viewerId:1,capturedAtMs:0,sources:[
      {id:"knee",priority:1,blend:1,updatedAtMs:0,motion:{kneeLeft:0}},
      {id:"off",priority:2,blend:0,updatedAtMs:0,parameters:{"param-body-roll":0}}]}});
    expect(resolveMotionState(p,pose).bodyRoll).toBeCloseTo(.43);
  });
});

describe("skirt following", () => {
  function skirt() {
    const p = project();
    for (const id of ["front", "tail", "left", "right"]) {
      p.model.parameters.push({ id, name: id, group: "Cloth", kind: "continuous", min: -1, default: 0, max: 1 });
    }
    p.model.behaviors.push({ id: "shift", name: "shift", loop: true, duration: 1, tracks: [
      { target: { kind: "parameter", id: "param-body-sway" }, keyframes: [
        { time: 0, value: 0 }, { time: .25, value: .65 }, { time: .8, value: -.4 }, { time: 1, value: 0 }
      ] }
    ] });
    return applyAuthoringOperations(p, [{ op: "set-skirt-physics", rig: {
      frequency: 1.2, damping: .6,
      inputs: [
        { parameter: "param-body-sway", axis: "travel", weight: 1 },
        { joint: "pelvisX", axis: "travel", weight: 1 },
        { parameter: "param-body-roll", axis: "roll", weight: 1 }
      ],
      outputs: [
        { parameter: "front", channel: "swing", depth: 0, gain: 1, side: 0 },
        { parameter: "tail", channel: "swing", depth: 1, gain: 1, side: 0 },
        { parameter: "left", channel: "lift", depth: .7, gain: 1, side: -1 },
        { parameter: "right", channel: "lift", depth: .7, gain: 1, side: 1 }
      ]
    } }]);
  }

  it("uses the same loop history when seeking, playing or baking a motion", () => {
    const p = skirt(), player = new ModelPhysicsController(p);
    const frame = (t: number) => ({ ...neutralMotionState, behavior: { id: "shift", timeSeconds: t } });
    const at = (t: number) => resolveParameterValues(p, frame(t)).tail!;
    for (let i=0; i<30; i++) expect(player.sample(frame(i/24), i/24).parameters!.tail).toBeCloseTo(at(i/24), 8);
    expect(at(1)).toBeCloseTo(at(0), 8);
    expect(Math.abs(at(.2))).toBeGreaterThan(.1);
    expect(resolveParameterValues(p, { ...frame(.2), parameters: { tail: 0 } }).tail).toBe(0);
    const mappings = createCubismParameterMappings(p.model.parameters);
    const doc = generateCubismSidecars(p, mappings).motions[0]!.document;
    const id = mappings.find(m => m.sourceId === "tail")!.targetIds[0]!;
    const curve = doc.Curves.find(c => c.Id === id)!;
    expect(curve.Segments[1+3*6]).toBeCloseTo(at(.2), 5);
    expect(p.model.behaviors[0]!.tracks).toHaveLength(1);
  });

  it("lags at the tip, settles, and resets the live history without mixing players", () => {
    const p = skirt();
    const live = new ModelPhysicsController(p);
    const captured = (x: number) => ({ ...neutralMotionState, capture: { joints: { pelvisX: x }, lag: {} } });
    live.sample(captured(0), 0);
    const moving = live.sample(captured(.65), .1).parameters!;
    expect(moving.tail!).toBeLessThan(moving.front!);
    expect(live.sample(captured(.65), .1).parameters).toEqual(moving);
    expect(new ModelPhysicsController(p).sample(captured(.65), .1).parameters!.tail).toBe(0);
    for (let i=2; i<=30; i++) live.sample(captured(.65), i/10);
    expect(live.sample(captured(.65), 3).parameters!.tail).toBeCloseTo(0, 6);
    expect(live.sample(captured(0), .1).parameters!.tail).toBe(0);
    const tilted = resolveParameterValues(p, { ...neutralMotionState, bodyRoll: .6 });
    expect(tilted.left!).toBeLessThan(0);
    expect(tilted.right!).toBeGreaterThan(0);
  });

  it("honors editor tuning without changing the character or the manual overrides", () => {
    const p = skirt();
    const pose = { ...neutralMotionState, behavior: { id: "shift", timeSeconds: .2 } };
    const at = () => resolveParameterValues(p, pose).tail!;
    const auto = at();
    const tune = { amplitude: .5, response: .5, stability: .5 };
    p.runtime.secondaryMotionTuning = { skirt: tune };
    expect(at()).toBeCloseTo(.5*auto, 8);
    tune.response = 1;
    const faster = at();
    expect(faster).not.toBeCloseTo(.5*auto, 4);
    tune.stability = 1;
    expect(at()).not.toBeCloseTo(faster, 4);
    tune.amplitude = 0;
    expect(at()).toBeCloseTo(0);
    expect(resolveParameterValues(p, { ...pose, parameters: { tail: .2 } }).tail).toBe(.2);
  });

  it("preserves manual channels and rejects missing, duplicate and circular routing", () => {
    const p = skirt();
    p.model.behaviors[0]!.tracks.push({ target: { kind: "parameter", id: "tail" }, keyframes: [{ time: 0, value: .42 }] });
    const pose = { ...neutralMotionState, behavior: { id: "shift", timeSeconds: .2 } };
    expect(resolveParameterValues(p, pose).tail).toBe(.42);
    expect(() => applyAuthoringOperations(p, [{ op: "remove-parameter", id: "front" }])).toThrow();
    for (const parameter of ["absent", "left", "param-body-sway"]) {
      const bad = structuredClone(p);
      bad.model.skirtPhysics!.outputs[0]!.parameter = parameter;
      expect(puppetLoomProjectSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("part dynamics", () => {
  function makeRig() {
    const p = project(createDefaultAuthoringModel(), [layer("arm"), layer("cape"), layer("chain")]);
    for (const id of ["swing", "contact-x", "contact-y"]) {
      p.model.parameters.push({ id, name: id, group: "Cloth", kind: "continuous", min: -1, default: 0, max: 1 });
    }
    for (const [id, target, x, y] of [
      ["param-body-sway", "arm", .2, -.1], ["contact-x", "cape", .3, .1],
      ["contact-y", "cape", -.1, .3], ["swing", "chain", .05, .04]
    ] as const) {
      p.model.bindings.push({ id, target: { kind: "layer", id: target }, parameterIds: [id],
        keyforms: [-1,0,1].map(k => ({ values:[k], transform:{ translation:{ x:k*x, y:k*y } } })) });
    }
    p.model.behaviors.push({ id: "motion", name: "motion", loop: false, duration: 1,
      tracks: [{ target:{ kind:"parameter", id:"param-body-sway" }, keyframes:[
        { time:0, value:0 }, { time:.2, value:.8 }, { time:1, value:0 }
      ] }] });
    const pin = (layer: string) => ({ layer, uv:{ x:.5, y:.5 } });
    return applyAuthoringOperations(p, [{ op:"set-part-physics", rig:{
      layers:["chain"], responses:[{ part:"accessory", parameter:"swing", frequency:2, damping:.57,
        inputs:[{ parameter:"param-body-sway", follow:0, drag:1 }, { joint:"shoulderLeft", follow:.2, drag:.5 }] }],
      contacts:[{ source:pin("arm"), target:pin("cape"), x:"contact-x", y:"contact-y" }],
      attachments:[{ source:pin("cape"), target:pin("chain") }]
    }}]);
  }

  it("uses actual surface positions, keeps the root attached and respects held outputs", () => {
    const p = makeRig();
    const pose = { ...neutralMotionState, bodySway: .65 };
    const [arm, cape, chain] = p.layers;
    const expected = deformedPoints(p, arm!, pose)[0]!;
    expect(expected.x).toBeCloseTo(.13);
    for (const l of [cape!,chain!]) {
      for (const pts of [deformedPoints(p,l,pose), deformedPointsForPreview(p,l,pose)]) {
        expect(pts[0]!.x).toBeCloseTo(expected.x,7);
        expect(pts[0]!.y).toBeCloseTo(expected.y,7);
      }
    }
    expect(resolveParameterValues(p,{ ...pose, parameters:{"contact-x":0} })["contact-x"]).toBe(0);
    arm!.visible = false;
    expect(resolveParameterValues(p,pose)["contact-y"]).toBe(0);
    const link = p.model.partPhysics!.attachments![0]!;
    p.model.partPhysics!.attachments!.push({source:link.target,target:link.source});
    expect(puppetLoomProjectSchema.safeParse(p).success).toBe(false);
  });

  it("shares action sampling with exported curves, resets live lag and lets an artist hold one parameter", () => {
    const p = makeRig(), live = new ModelPhysicsController(p);
    const pose = { ...neutralMotionState, behavior:{ id:"motion", timeSeconds:.2 } };
    const wanted = resolveParameterValues(p, pose).swing!;
    expect(wanted).toBeLessThan(-.1);
    expect(live.sample(pose, .2).parameters!.swing).toBeCloseTo(wanted, 7);
    const mappings = createCubismParameterMappings(p.model.parameters);
    const curve = generateCubismSidecars(p,mappings).motions[0]!.document.Curves.find(
      c => c.Id === mappings.find(v => v.sourceId === "swing")!.targetIds[0]);
    expect(curve!.Segments[19]).toBeCloseTo(wanted, 5);
    live.sample(neutralMotionState, 1);
    const raised = { ...neutralMotionState, capture:{joints:{shoulderLeft:.6}, lag:{}} };
    expect(live.sample(raised, 1.04).parameters!.swing).toBeLessThan(0);
    live.reset();
    expect(live.sample(raised, 1.04).parameters!.swing).toBeCloseTo(.12);
    expect(live.sample({...raised, parameters:{swing:0}}, 1.05).parameters!.swing).toBe(0);
    expect(() => applyAuthoringOperations(p, [{op:"remove-parameter",id:"swing"}])).toThrow();
  });
});

describe("speech and oral parts", () => {
  it("keeps silent smiles outside dialogue, accepts an explicit lip correction, and respects seals", () => {
    const p=project();
    p.runtime.features.mouthMotion=true;
    p.runtime.features.visemes=true;
    const old = {target:{kind:"parameter" as const,id:"param-mouth-open"},keyframes:[
      {time:0,value:0},{time:.13,value:.6,easing:"hold" as const},{time:1.8,value:.92},{time:2,value:0}]};
    const b={id:"smile",name:"smile",duration:2,loop:false,tracks:[old]};
    const audio = {duration:2,cues:[{phone:"s",viseme:"u" as const,start:.8,end:1},
      {phone:"closed",start:1,end:1.12},{phone:"a",start:1.12,end:1.29}]};
    const next = withSpeech(p,b,audio).tracks[0]!;
    expect(trackValue(old,.13)).toBe(.6);
    for(const t of [.05,.13,.41,1.59,1.9]) expect(trackValue(next,t)).toBeCloseTo(trackValue(old,t),4);
    expect(trackValue(next,1.06)).toBe(0);
    expect(speechFrames(audio)[90]!.shape[3]).toBeGreaterThan(.98);
    expect(trackValue(withSpeech(p,b,audio,0,"all").tracks[0]!,.41)).toBe(0);
    expect(next.keyframes.every((key,i,a)=>i===0 || key.time>a[i-1]!.time)).toBe(true);
    expect(withSpeech(p,b,{duration:2,cues:[{phone:"sil",start:0,end:2}]})).toBe(b);
  });
  it("preserves the incoming smile curve at an exact dialogue boundary and retains inactive tracks", () => {
    const p = project();
    p.runtime.features.mouthMotion = true;
    p.runtime.features.visemes = false;
    const old = { target: { kind: "parameter" as const, id: "param-mouth-open" },
      keyframes: [{time:0,value:0}, {time:.4,value:.68}, {time:1.7,value:.23}] };
    const vowel = { ...old, target: { ...old.target, id: "param-mouth-i" } };
    const b = { id:"test", name:"test", duration:2, loop:false, tracks:[old,vowel] };
    const next = withSpeech(p,b,{duration:2,cues:[{phone:"a",start:.48,end:1.05}]});
    expect(next.tracks).toContain(vowel);
    const keys = next.tracks.find(t => t.target.id === old.target.id)!;
    expect(trackValue(keys,.1)).toBeCloseTo(trackValue(old,.1),6);
    expect(trackValue(keys,1.3)).toBeCloseTo(trackValue(old,1.3),6);
    expect(keys.keyframes.every((k,i,all) => i === 0 || k.time - all[i-1]!.time > 1e-9)).toBe(true);
  });

  it("registers a displaced open drawing to the resting lip and opens downwards across vowels", () => {
    const names = ["rest", "cavity", "tongue", "teeth", "upper-lip", "lower-lip"];
    const p = project(createDefaultAuthoringModel(), names.map((name, i) => layer("mouth-" + name, i)));
    const lip = { x: .48, y: .36 };
    const cavity = p.layers[1]!;
    // A 2x2 mesh, with the upper contact halfway along its top edge.
    bindMouthParts(p, undefined, lip, { x: .5, y: 0 });
    for (const [mouthOpen, vowel] of [[.06, "mouthI"], [.32, "mouthU"], [.57, "mouthO"], [.94, "mouthA"]] as const) {
      const state = { ...neutralMotionState, mouthOpen, [vowel]: 1 };
      const pts = evaluateLayerAuthoring(p, cavity, state).points;
      const top = (pts[0]!.y + pts[1]!.y) / 2;
      expect((pts[0]!.x + pts[1]!.x) / 2).toBeCloseTo(lip.x);
      expect(Math.abs(top - lip.y)).toBeLessThan(.05);
      expect(pts[2]!.y - lip.y).toBeGreaterThan(.65 * mouthOpen);
      expect(evaluateLayerAuthoring(p, p.layers[4]!, state).points).toEqual(pts);
    }
  });

  it("prepares a rounded vowel, closes for a bilabial, and releases into silence", () => {
    const frames = speechFrames({ duration: 1, cues: [
      { start: .1, end: .16, phone: "k" }, { start: .16, end: .3, phone: "oː" },
      { start: .3, end: .35, phone: "m" }, { start: .35, end: .7, phone: "a" }
    ] });
    expect(frames[0]!.shape[0]).toBe(0);
    expect(frames[13]!.shape[5]).toBeGreaterThan(.65);
    expect(frames[32]!.shape).toEqual([0, 0, 0, 0, 0, 0]);
    expect(frames[51]!.shape[0]).toBeGreaterThan(.85);
    expect(frames[90]!.shape).toEqual([0, 0, 0, 0, 0, 0]);
    expect(() => speechFrames({ duration: 1, cues: [{ start: .2, end: .1, phone: "a" }] })).toThrow();
  });

  it("preserves the action, binds only the complete stack and seeks to continuous mouth shapes", () => {
    const names = ["rest", "cavity", "tongue", "teeth", "upper-lip", "lower-lip"];
    const p = project(createDefaultAuthoringModel(), names.map((name, i) => layer("mouth-" + name, i)));
    expect(bindMouthParts(p)).toBe(true);
    expect(p.layers[2]!.clipLayerId).toBe(p.layers[1]!.id);
    expect(p.layers[3]!.clipLayerId).toBe(p.layers[1]!.id);
    const body = { target: { kind: "parameter" as const, id: "param-body-roll" }, keyframes: [{ time: 0, value: .42 }] };
    const original = { name: "greeting", id: "greeting", duration: 2, loop: false, tracks: [body] };
    const action = withSpeech(p, original, { duration: 1, cues: [{ start: .1, end: .6, phone: "i" }] }, .5);
    expect(original.tracks).toEqual([body]);
    expect(action.tracks[0]).toEqual(body);
    expect(action.tracks).toHaveLength(7);
    p.model.behaviors.push(action);
    const pose = { ...neutralMotionState, behavior: { id: action.id, timeSeconds: .75 } };
    expect(featureGatedMotionState(p, pose).mouthI).toBe(1);
    expect(authoredOpacityFor(p, p.layers[0]!, pose)).toBe(0);
    expect(authoredOpacityFor(p, p.layers[1]!, pose)).toBe(1);
    const size = (mouthI: number, mouthU: number) => {
      const pts = evaluateLayerAuthoring(p, p.layers[1]!, { ...neutralMotionState, mouthOpen: .3, mouthI, mouthU }).points;
      return pts[1]!.x - pts[0]!.x;
    };
    expect(size(1, 0)).toBeGreaterThan(size(0, 1));
    expect(featureGatedMotionState(p, { ...pose, behavior: { id: action.id, timeSeconds: .2 } }).mouthOpen).toBe(0);
    action.autoplay = true;
    const controller = new CalmMotionController(p);
    const live = controller.sampleForRender(.75, { nowMs: 750, primaryMotion: false, runtimeControl: {
      version: 1, viewerId: 1, capturedAtMs: 750, sources: [
        { id: "microphone", priority: 65, blend: 1, updatedAtMs: 750, motion: { mouthOpen: 0 } }
      ]
    } });
    expect(featureGatedMotionState(p, live)).toMatchObject({ mouthOpen: 0, mouthI: 0 });
    expect(featureGatedMotionState(p, controller.sampleForRender(.8, { primaryMotion: false })).mouthI).toBe(1);
    const partial = project(createDefaultAuthoringModel(), [layer("mouth-cavity")]);
    expect(bindMouthParts(partial)).toBe(false);
    expect(partial.runtime.features.visemes).toBeFalsy();
  });

  it("keeps a legacy two-sprite mouth binary and never draws two vowel sprites together", () => {
    const layers = (["closed", "open", "a", "o"] as const).map((variant, i) =>
      ({ ...layer(variant, i), role: "mouth" as const, mouthVariant: variant }));
    const p = project(createDefaultAuthoringModel(), layers.slice(0, 2));
    p.runtime.features.mouthMotion = true;
    const result = withSpeech(p, { id: "talk", name: "talk", tracks: [], duration: 1, loop: false },
      { duration: 1, cues: [{ phone: "i", start: .2, end: .6 }] });
    expect(new Set(result.tracks[0]!.keyframes.map(k => k.value))).toEqual(new Set([0, 1]));
    p.runtime.features.visemes = true;
    p.layers = layers;
    const pose = { ...neutralMotionState, mouthOpen: .8, mouthA: .9, mouthO: .8 };
    expect(layers.map(l => authoredOpacityFor(p, l, pose))).toEqual([0, 0, 1, 0]);
  });
});

describe("AI authoring model", () => {
  it("propagates global and expression blinks through the player, including explicit one-sided input",()=>{
    const p=project();
    p.runtime.features.blink=true;
    p.runtime.features.asymmetricBlink=true;
    p.model.expressions.push({id:"close",name:"close",parameters:{"param-blink":1}});
    const sample=(motion:{blink?:number;blinkLeft?:number},close=0)=>{
      const controller=new CalmMotionController(p);
      const state=controller.sampleForRender(0,{primaryMotion:false,nowMs:0,runtimeControl:{
        version:1,viewerId:1,capturedAtMs:0,sources:[{id:"test",priority:1,blend:1,updatedAtMs:0,motion,expressions:{close}}]}});
      const result=featureGatedMotionState(p,featureGatedMotionState(p,state));
      return [result.blinkLeft,result.blinkRight];
    };
    expect(sample({blink:1})).toEqual([1,1]);
    expect(sample({},1)).toEqual([1,1]);
    expect(sample({blink:1,blinkLeft:0})).toEqual([0,1]);
  });

  it("maps semantic fields into parameters while explicit values win and clamp", () => {
    const value = resolveMotionState(project(), {
      ...neutralMotionState,
      headYaw: -0.4,
      parameters: { "param-head-yaw": 9 }
    });
    expect(value.headYaw).toBe(1);
    expect(value.parameters?.["param-head-yaw"]).toBe(1);
  });

  it("interpolates layer mesh, opacity and draw order from one custom parameter", () => {
    const custom = { id: "smile", name: "Smile", group: "Expression", kind: "continuous" as const, min: 0, default: 0, max: 1 };
    const first = layer("first", 0);
    const second = layer("second", 1);
    const value = project({
      parameters: [...createDefaultAuthoringModel().parameters, custom], deformers: [],
      bindings: [{
        id: "smile-first", parameterIds: [custom.id], target: { kind: "layer", id: first.id },
        keyforms: [
          { values: [0], meshPointDeltas: { "1": { x: 0, y: 0 } }, opacityMultiplier: 1, drawOrderOffset: 0 },
          { values: [1], meshPointDeltas: { "1": { x: 0.2, y: 0.1 } }, opacityMultiplier: 0.5, drawOrderOffset: 3 }
        ]
      }]
    }, [first, second]);
    const state = { ...neutralMotionState, parameters: { smile: 0.5 } };
    const evaluated = evaluateLayerAuthoring(value, first, state);
    expect(evaluated.points[1]).toEqual({ x: 1.1, y: 0.05 });
    expect(authoredOpacityFor(value, first, state)).toBeCloseTo(0.75);
    expect(authoredLayersInRenderOrder(value, state).map((entry) => entry.id)).toEqual(["second", "first"]);
  });

  it("switches directly between closed and open art when the slight mouth is inactive", () => {
    const closed = { ...layer("mouth-closed"), role: "mouth" as const, mouthVariant: "closed" as const };
    const slight = { ...layer("mouth-slight"), role: "mouth" as const, mouthVariant: "slight" as const, visible: false };
    const open = { ...layer("mouth-open"), role: "mouth" as const, mouthVariant: "open" as const };
    const value = project(createDefaultAuthoringModel(), [closed, slight, open]);
    value.runtime.features.mouthMotion = true;

    expect(authoredOpacityFor(value, closed, { ...neutralMotionState, mouthOpen: 0.49 })).toBe(1);
    expect(authoredOpacityFor(value, open, { ...neutralMotionState, mouthOpen: 0.49 })).toBe(0);
    expect(authoredOpacityFor(value, closed, { ...neutralMotionState, mouthOpen: 0.5 })).toBe(0);
    expect(authoredOpacityFor(value, open, { ...neutralMotionState, mouthOpen: 0.5 })).toBe(1);
  });

  it("bilinearly samples a complete two-parameter keyform grid", () => {
    const parameters = [
      { id: "x", name: "X", group: "Custom", kind: "continuous" as const, min: 0, default: 0, max: 1 },
      { id: "y", name: "Y", group: "Custom", kind: "continuous" as const, min: 0, default: 0, max: 1 }
    ];
    const value = project({ parameters, deformers: [], bindings: [{
      id: "xy", parameterIds: ["x", "y"], target: { kind: "layer", id: "layer" },
      keyforms: [
        { values: [0, 0], meshPointDeltas: { "0": { x: 0, y: 0 } } },
        { values: [1, 0], meshPointDeltas: { "0": { x: 1, y: 0 } } },
        { values: [0, 1], meshPointDeltas: { "0": { x: 0, y: 1 } } },
        { values: [1, 1], meshPointDeltas: { "0": { x: 1, y: 1 } } }
      ]
    }] });
    expect(deformedPoints(value, value.layers[0]!, { ...neutralMotionState, parameters: { x: 0.25, y: 0.75 } })[0]).toEqual({ x: 0.25, y: 0.75 });
  });

  it("applies a child deformer before its parent", () => {
    const attached = { ...layer(), deformerId: "child" };
    const value = project({
      parameters: [{ id: "turn", name: "Turn", group: "Custom", kind: "continuous", min: 0, default: 0, max: 1 }],
      deformers: [
        { id: "parent", name: "Parent", kind: "rotation", pivot: { x: 0, y: 0 } },
        { id: "child", name: "Child", kind: "rotation", parentId: "parent", pivot: { x: 0, y: 0 } }
      ],
      bindings: ["child", "parent"].map((id) => ({
        id: `turn-${id}`, parameterIds: ["turn"] as [string], target: { kind: "deformer" as const, id },
        keyforms: [{ values: [0] as [number] }, { values: [1] as [number], transform: { rotationDegrees: 90 } }]
      }))
    }, [attached]);
    const points = deformedPoints(value, attached, { ...neutralMotionState, parameters: { turn: 1 } });
    expect(points[1]!.x).toBeCloseTo(-1);
    expect(points[1]!.y).toBeCloseTo(0);
  });

  it("migrates a real legacy-shaped document in memory without requiring model data", () => {
    const current = project();
    const { model: _model, ...legacy } = current;
    const migrated = parsePuppetLoomProject({ ...legacy, version: 2 });
    expect(migrated.version).toBe(4);
    expect(migrated.model.parameters.find((parameter) => parameter.semantic === "head-yaw")).toBeDefined();
    expect(migrated.layers).toEqual(current.layers.map((layer) => ({ ...layer, mesh: { ...layer.mesh, topology: "grid" } })));

    const authoredV3 = parsePuppetLoomProject(current);
    expect(authoredV3.version).toBe(4);
    expect(authoredV3.model).toEqual(current.model);
    expect(authoredV3.layers[0]?.mesh.topology).toBe("grid");
  });

  it("rejects missing targets and incomplete two-axis grids at the JSON boundary", () => {
    const invalid = project({
      parameters: [
        { id: "x", name: "X", group: "Custom", kind: "continuous", min: 0, default: 0, max: 1 },
        { id: "y", name: "Y", group: "Custom", kind: "continuous", min: 0, default: 0, max: 1 }
      ],
      deformers: [],
      bindings: [{
        id: "invalid", parameterIds: ["x", "y"], target: { kind: "layer", id: "missing" },
        keyforms: [{ values: [0, 0] }, { values: [1, 1] }]
      }]
    });
    const result = puppetLoomProjectSchema.safeParse(invalid);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map((issue) => issue.message)).toEqual(expect.arrayContaining([
      "绑定目标不存在。", "双参数绑定必须提供完整的矩形关键形态网格。"
    ]));
  });

  it("combines named expressions with autoplay behavior and keeps explicit parameters authoritative", () => {
    const model = createDefaultAuthoringModel();
    model.parameters.push({ id: "smile", name: "Smile", group: "Expression", kind: "continuous", min: 0, default: 0, max: 1 });
    model.expressions.push({ id: "happy", name: "Happy", parameters: { smile: 1 } });
    model.behaviors.push({
      id: "idle-expression", name: "Idle Expression", duration: 1, loop: false, autoplay: true,
      tracks: [{ target: { kind: "expression", id: "happy" }, keyframes: [{ time: 0, value: 0 }, { time: 1, value: 1, easing: "linear" }] }]
    });
    const value = project(model);
    expect(resolveParameterValues(value, { ...neutralMotionState, timeSeconds: 0.5 }).smile).toBeCloseTo(0.5);
    expect(resolveParameterValues(value, { ...neutralMotionState, timeSeconds: 0.5, parameters: { smile: 0.2 } }).smile).toBe(0.2);
    expect(resolveParameterValues(value, { ...neutralMotionState, expressions: { happy: 0.75 } }).smile).toBe(0.75);
    expect(resolveParameterValues(value, { ...neutralMotionState, behavior: { id: "idle-expression", timeSeconds: 1, weight: 0.4 } }).smile).toBeCloseTo(0.4);
  });

  it("runs authored parameter physics deterministically and lets an explicit output override it", () => {
    const model = createDefaultAuthoringModel();
    model.parameters.push(
      { id: "drive", name: "Drive", group: "Physics", kind: "continuous", min: -1, default: 0, max: 1 },
      { id: "lag", name: "Lag", group: "Physics", kind: "continuous", min: -1, default: 0, max: 1 }
    );
    model.physics.push({ id: "drive-lag", name: "Drive Lag", inputParameterId: "drive", outputParameterId: "lag", inputScale: 1, outputScale: 1, response: 10, damping: 1 });
    const value = project(model);
    const left = new ModelPhysicsController(value);
    const right = new ModelPhysicsController(value);
    const outputs = Array.from({ length: 60 }, (_, index) => {
      const state = { ...neutralMotionState, parameters: { drive: 1 }, timeSeconds: index / 60 };
      return [left.sample(state).parameters!.lag!, right.sample(state).parameters!.lag!];
    });
    expect(outputs.every(([a, b]) => a === b)).toBe(true);
    expect(outputs[0]![0]).toBeGreaterThan(0);
    expect(outputs.at(-1)![0]).toBeGreaterThan(0.98);
    expect(left.sample({ ...neutralMotionState, parameters: { drive: 1, lag: -0.5 }, timeSeconds: 1.1 }).parameters!.lag).toBe(-0.5);
  });
});
