import { describe, expect, it } from "vitest";
import { applyAuthoringOperations } from "../src/authoring.js";
import { deformedPoints, neutralMotionState } from "../src/deform.js";
import { makeGridMesh } from "../src/mesh.js";
import { createDefaultAuthoringModel, evaluateLayerAuthoring, resolveMotionState, resolveParameterValues } from "../src/model.js";
import { planStandardPerformanceActions } from "../src/performance-actions.js";
import { reviewAction } from "../src/action-review.js";
import type { LayerBinding, PuppetLoomProject, SemanticRole, Side } from "../src/types.js";

function layer(id: string, role: SemanticRole, side: Side, x: number, y: number, extra: Partial<LayerBinding> = {}): LayerBinding {
  const bounds = { x, y, width: 0.12, height: 0.28 };
  return {
    id, sourceName: id, sourcePath: [id], role, side, order: 1, opacity: 1, blendMode: "normal", bounds,
    texture: `textures/${id}.png`, pivot: { x: x + 0.06, y: y + 0.02 }, mesh: makeGridMesh(bounds, 3, 3),
    weights: { head: role === "eyebrow" ? 1 : 0, body: role === "eyebrow" ? 0 : 1, gaze: 0, physics: ["headwear", "tail", "ear"].includes(role) ? 1 : 0 },
    parentGroup: ["eyebrow", "eyeWhite", "eyeClosed", "mouth", "headwear", "ear"].includes(role) ? "head" : "body",
    ...extra
  };
}

function project(): PuppetLoomProject {
  return {
    version: 4, name: "action-fixture", canvas: { width: 1000, height: 1400 },
    source: { originalFileName: "fixture.psd", psdSha256: "7".repeat(64), psdPath: "source/fixture.psd" }, rigLevel: "semantic",
    layers: [
      layer("brow-left", "eyebrow", "left", 0.52, 0.18), layer("brow-right", "eyebrow", "right", 0.36, 0.18),
      layer("eye-left", "eyeWhite", "left", 0.52, 0.23), layer("eye-right", "eyeWhite", "right", 0.36, 0.23),
      layer("eye-closed-left", "eyeClosed", "left", 0.52, 0.23), layer("eye-closed-right", "eyeClosed", "right", 0.36, 0.23),
      layer("mouth-closed", "mouth", "center", 0.44, 0.31, { mouthVariant: "closed" }),
      layer("mouth-slight", "mouth", "center", 0.44, 0.31, { mouthVariant: "slight" }),
      layer("mouth-open", "mouth", "center", 0.44, 0.31, { mouthVariant: "open" }),
      layer("ear-headwear", "headwear", "center", 0.38, 0.08, { secondaryAnchors: { earHingeLeft: { x: 0.41, y: 0.1 }, earHingeRight: { x: 0.47, y: 0.1 } } }),
      layer("arm-left", "arm", "left", 0.58, 0.42), layer("arm-right", "arm", "right", 0.3, 0.42),
      layer("leg-left", "leg", "left", 0.52, 0.68), layer("leg-right", "leg", "right", 0.36, 0.68),
      layer("tail", "tail", "center", 0.64, 0.62)
    ],
    model: createDefaultAuthoringModel(), anchors: {},
    runtime: {
      seed: 1, profile: "coherent-v1",
      envelope: { headYaw: 1, headPitch: 1, headRollDegrees: 3, bodySway: 0.02, bodyRollDegrees: 2, breath: 0.01, gazeX: 0.2, gazeY: 0.12, globalScale: 1 },
      features: { headTurn: true, bodyFollow: true, gaze: true, hairPhysics: false, blink: true, mouthMotion: true }
    },
    quality: { poseValidations: [], safetyScale: 1, issues: [] }, disabledReasons: []
  };
}

describe("standard performance action library", () => {
  it("leads with the eyes and preserves existing gestures in the daily plan", () => {
    const p = project();
    const plan = planStandardPerformanceActions(p, 0);
    expect(plan.profile).toBe("daily");
    expect(plan.parts.find(v => v.part === "arm-left")?.status).toBe("skipped");
    expect(plan.behaviors.map(b=>b.id)).not.toContain("action-step-in-place");
    const q = applyAuthoringOperations(p,plan.patch!.operations);
    const {report, pose} = reviewAction(q,"action-listen");
    const onset = (id:string) => report.primary.find(t => t.id === id)!.firstChange!;
    expect(onset("param-gaze-x")).toBeLessThan(onset("param-head-yaw"));
    expect(onset("param-head-yaw")).toBeLessThan(onset("param-body-sway"));
    expect([pose.headYaw,pose.gazeX,pose.bodySway]).toEqual([0,0,0]);
    const previous = q.model.behaviors.find(b => b.id === "action-listen")!;
    previous.tracks[0]!.keyframes[2]!.value = .23;
    const again = planStandardPerformanceActions(q,1);
    expect(again.changed).toBe(false);
    expect(again.preserved).toContain(previous.id);
  });

  it("uses the artist's control range once and leaves the matching generic rotation at rest", () => {
    const p = project();
    p.model.parameters.push({ id: "lean", name: "Lean", kind: "continuous", group: "body", min: -3, default: 1, max: 3 });
    p.model.bindings.push({ id: "lean-bind", target: { kind: "layer", id: "arm-left" }, parameterIds: ["lean"],
      keyforms: [-3, 1, 3].map(value => ({ values: [value],
        transform: { translation: { x: 0, y: 0 }, rotationDegrees: value - 1, scale: { x: 1, y: 1 } } })) });
    const plan = planStandardPerformanceActions(p, 0, "daily", { "body-roll": "lean" });
    const q = applyAuthoringOperations(p, plan.patch!.operations);
    const tracks = q.model.behaviors.find(b => b.id === "action-listen")!.tracks;
    const values = (id: string) => tracks.find(t => t.target.id === id)!.keyframes.map(k => k.value);
    expect(Math.max(...values("lean"))).toBeCloseTo(1.36);
    expect(Math.min(...values("lean"))).toBeCloseTo(.6);
    expect(values("param-body-roll")).toEqual([0, 0]);
    expect(() => planStandardPerformanceActions(p, 0, "daily", { "body-roll": "lean", "head-roll": "lean" })).toThrow();
    expect(() => planStandardPerformanceActions(p, 0, "daily", { "body-roll": "param-gaze-x" })).toThrow();
    p.model.bindings = [];
    expect(() => planStandardPerformanceActions(p, 0, "daily", { "body-roll": "lean" })).toThrow();
  });

  it("does not rotate a palm as a whole arm or build one half of a step", () => {
    const p = project();
    p.layers.find(l => l.id === "arm-right")!.role = "hand";
    p.layers.find(l => l.id === "leg-left")!.role = "foot";
    const plan = planStandardPerformanceActions(p, 0, "extended");
    expect(plan.behaviors.map(b => b.id)).not.toContain("action-wave-right");
    expect(plan.parts.find(v => v.part === "leg-right")?.status).toBe("skipped");
    expect(plan.patch!.operations.some(op => op.op === "upsert-parameter" && op.parameter.id.startsWith("param-performance-leg"))).toBe(false);
  });

  it("keeps split hands and disabled eye controls out of template motion", () => {
    const p = project();
    p.layers.push(layer("raised", "hand","left",.7,.25));
    p.runtime.features.blink = false;
    const plan = planStandardPerformanceActions(p,0,"extended");
    const ids = plan.behaviors.map(b=>b.id);
    expect(ids).not.toContain("action-wave-left");
    expect(ids).not.toContain("action-double-blink");
    expect(ids).toContain("action-wave-right");
  });
  it("authors reusable expressions, gestures, and idempotent limb bindings", () => {
    const before = project();
    const plan = planStandardPerformanceActions(before, 4, "extended");
    expect(plan.changed).toBe(true);
    expect(plan.expressions.map((value) => value.id)).toContain("performance-surprised");
    expect(plan.behaviors.map((value) => value.id)).toEqual(expect.arrayContaining(["action-wave-left", "action-wave-right", "action-step-in-place", "action-bow", "action-ear-flick", "action-tail-wag"]));
    expect(plan.parts.filter((part) => part.status === "completed").map((part) => part.part)).toEqual(expect.arrayContaining(["eyes", "mouth", "ears", "tail"]));
    expect(plan.patch?.previews).toHaveLength(12);
    expect(plan.patch?.previews.map((preview) => preview.id)).toEqual(expect.arrayContaining(["action-ear-flick", "action-tail-wag"]));
    const after = applyAuthoringOperations(before, plan.patch!.operations);
    expect(planStandardPerformanceActions(after, 5, "extended").changed).toBe(false);
    expect(after.model.bindings.filter((binding) => binding.id.includes("performance-arm-left"))).toHaveLength(1);
  });

  it("moves a separated arm through an authored behavior and returns it to rest", () => {
    const before = project();
    const after = applyAuthoringOperations(before, planStandardPerformanceActions(before, 0, "extended").patch!.operations);
    const arm = after.layers.find((value) => value.id === "arm-left")!;
    const activeState = { headYaw: 0, headPitch: 0, headRoll: 0, bodySway: 0, bodyPitch: 0, bodyRoll: 0, gazeX: 0, gazeY: 0, breath: 0, hairX: 0, hairY: 0, backHairX: 0, backHairY: 0, ahogeX: 0, ahogeY: 0, headwearX: 0, headwearY: 0, earX: 0, earY: 0, clothX: 0, clothY: 0, tailX: 0, tailY: 0, accessoryX: 0, accessoryY: 0, blink: 0, mouthOpen: 0, behavior: { id: "action-wave-left", timeSeconds: 0.8 } };
    expect(resolveParameterValues(after, activeState)["param-performance-arm-left"]).toBeCloseTo(1);
    const moved = evaluateLayerAuthoring(after, arm, activeState).points;
    expect(Math.max(...moved.map((point, index) => Math.hypot(point.x - arm.mesh.points[index]!.x, point.y - arm.mesh.points[index]!.y)))).toBeGreaterThan(0.08);
    const rested = evaluateLayerAuthoring(after, arm, { ...activeState, behavior: { id: "action-wave-left", timeSeconds: 2.4 } }).points;
    expect(rested).toEqual(arm.mesh.points);
  });

  it("drives real ear hinges and tail artwork, then returns both to neutral", () => {
    const before = project();
    const after = applyAuthoringOperations(before, planStandardPerformanceActions(before, 0).patch!.operations);
    const ears = after.layers.find((value) => value.id === "ear-headwear")!;
    const tail = after.layers.find((value) => value.id === "tail")!;
    const earState = { ...neutralMotionState, behavior: { id: "action-ear-flick", timeSeconds: 0.12 } };
    const resolvedEar = resolveMotionState(after, earState);
    expect(Math.abs(resolvedEar.earY)).toBeGreaterThan(0.006);
    expect(deformedPoints(after, ears, earState)).not.toEqual(ears.mesh.points);
    const tailState = { ...neutralMotionState, behavior: { id: "action-tail-wag", timeSeconds: 0.55 } };
    expect(Math.abs(resolveParameterValues(after, tailState)["param-performance-tail-wag"]!)).toBeGreaterThan(0.8);
    expect(deformedPoints(after, tail, tailState)).not.toEqual(tail.mesh.points);
    expect(deformedPoints(after, ears, { ...neutralMotionState, behavior: { id: "action-ear-flick", timeSeconds: 0.82 } })).toEqual(ears.mesh.points);
    expect(deformedPoints(after, tail, { ...neutralMotionState, behavior: { id: "action-tail-wag", timeSeconds: 1.9 } })).toEqual(tail.mesh.points);
  });

  it("moves separate ear layers even when a previous Agent revision disabled their procedural physics", () => {
    const before = project();
    before.layers = [
      ...before.layers.filter((value) => value.id !== "ear-headwear"),
      layer("ear-left", "ear", "left", 0.56, 0.08, { weights: { head: 1, body: 0, gaze: 0, physics: 0 } }),
      layer("ear-right", "ear", "right", 0.32, 0.08, { weights: { head: 1, body: 0, gaze: 0, physics: 0 } })
    ];
    const plan = planStandardPerformanceActions(before, 0);
    const after = applyAuthoringOperations(before, plan.patch!.operations);
    const activeState = { ...neutralMotionState, behavior: { id: "action-ear-flick", timeSeconds: 0.36 } };
    for (const id of ["ear-left", "ear-right"]) {
      const ear = after.layers.find((value) => value.id === id)!;
      expect(deformedPoints(after, ear, activeState)).not.toEqual(ear.mesh.points);
    }
    expect(after.model.parameters.find((value) => value.id === "param-performance-ear-y")?.semantic).toBeUndefined();
    expect(planStandardPerformanceActions(after, 1).changed).toBe(false);
  });

  it("reports absent parts and missing expression assets without fabricating actions", () => {
    const incomplete = project();
    incomplete.layers = incomplete.layers.filter((value) => !["eye-closed-left", "eye-closed-right", "mouth-slight", "mouth-open", "ear-headwear", "tail"].includes(value.id));
    const plan = planStandardPerformanceActions(incomplete, 0);
    expect(plan.parts.find((part) => part.part === "eyes")?.status).toBe("needs-assets");
    expect(plan.parts.find((part) => part.part === "mouth")?.status).toBe("needs-assets");
    expect(plan.parts.find((part) => part.part === "ears")?.status).toBe("not-present");
    expect(plan.parts.find((part) => part.part === "tail")?.status).toBe("not-present");
    expect(plan.behaviors.map((value) => value.id)).not.toEqual(expect.arrayContaining(["action-double-blink", "action-short-talk", "action-ear-flick", "action-tail-wag"]));
  });
});
