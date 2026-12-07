import { describe, expect, it } from "vitest";
import { measureMotionDiagnostics } from "../src/motion-diagnostics.js";
import { deformedPoints, neutralMotionState } from "../src/deform.js";
import { makeGridMesh } from "../src/mesh.js";
import { createDefaultAuthoringModel } from "../src/model.js";
import type { LayerBinding, PuppetLoomProject, Rect } from "../src/types.js";

function layer(id: string, role: LayerBinding["role"], side: LayerBinding["side"], bounds: Rect): LayerBinding {
  return { id, role, side, bounds, sourceName: id, sourcePath: [id], order: 1, opacity: 1, blendMode: "normal", texture: `${id}.png`,
    pivot: { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }, mesh: makeGridMesh(bounds, 3, 3),
    weights: { head: 0, body: 0, gaze: role === "iris" ? 1 : 0, physics: 0 }, parentGroup: "head" };
}
function fixture(): PuppetLoomProject {
  const left = layer("iris-left", "iris", "left", { x: 0.56, y: 0.23, width: 0.02, height: 0.03 });
  const right = layer("iris-right", "iris", "right", { x: 0.41, y: 0.23, width: 0.04, height: 0.06 });
  left.clipLayerId = "white-left"; right.clipLayerId = "white-right";
  return { version: 4, name: "diagnostics", canvas: { width: 1000, height: 1600 },
    source: { originalFileName: "fixture.psd", psdPath: "source/fixture.psd", psdSha256: "0".repeat(64) }, rigLevel: "semantic",
    layers: [layer("face", "face", "center", { x: 0.25, y: 0.1, width: 0.5, height: 0.4 }),
      layer("neck", "neck", "center", { x: 0.46, y: 0.45, width: 0.08, height: 0.12 }),
      layer("mouth", "mouth", "center", { x: 0.46, y: 0.36, width: 0.08, height: 0.03 }),
      layer("white-left", "eyeWhite", "left", { x: 0.52, y: 0.21, width: 0.1, height: 0.09 }),
      layer("white-right", "eyeWhite", "right", { x: 0.39, y: 0.21, width: 0.1, height: 0.09 }), left, right],
    anchors: { neck: { x: 0.5, y: 0.55 } }, model: createDefaultAuthoringModel(),
    runtime: { seed: 42, envelope: { headYaw: 0, headPitch: 0, headRollDegrees: 0, bodySway: 0, bodyRollDegrees: 0, gazeX: 0.2, gazeY: 0.1, breath: 0, globalScale: 1 },
      features: { headTurn: true, bodyFollow: false, gaze: true, blink: false, mouthMotion: true, hairPhysics: false } },
    quality: { poseValidations: [], safetyScale: 1, issues: [] }, disabledReasons: [] };
}
function translateWithYaw(project: PuppetLoomProject, id: string) {
  project.model.bindings.push({ id: `move-${id}`, parameterIds: ["param-head-yaw"], target: { kind: "layer", id },
    keyforms: [-1, 0, 1].map(value => ({ values: [value], transform: { translation: { x: value * 0.02, y: 0 }, rotationDegrees: 0, scale: { x: 1, y: 1 } } })) });
}

describe("read-only motion diagnostics", () => {
  it("reports signed horizontal and vertical pixel movement separately for both anatomical eyes", () => {
    const report = measureMotionDiagnostics(fixture());
    const [left, right] = report.gaze.eyes;
    expect(left!.samples.find(sample => sample.pose === "right")!.displacement).toEqual({ x: 4, y: 0, distance: 4 });
    expect(right!.samples.find(sample => sample.pose === "up")!.displacement).toEqual({ x: 0, y: -9.6, distance: 9.6 });
    expect(report.gaze.pairs[0]!.samples.find(sample => sample.pose === "down")!.difference.y).toBe(-4.8);
    expect(left!.samples.find(sample => sample.pose === "right")!.maskCenterMargins!.left).toBeGreaterThan(0);
  });

  it("identifies legacy transparent padding without changing the existing gaze or model", () => {
    const project = fixture(), before = JSON.stringify(project);
    const iris = project.layers.find(layer => layer.id === "iris-left")!;
    const pose = { ...neutralMotionState, gazeX: 1, gazeY: -1 };
    const renderedBefore = deformedPoints(project, iris, pose);
    const report = measureMotionDiagnostics(project, new Map([[iris.id, { x: 0.4, y: 0.4, width: 0.05, height: 0.04 }]]));
    expect(report.gaze.eyes[0]).toMatchObject({ boundsSource: "texture-alpha", layerToVisibleRatio: { x: 20, y: 25 } });
    expect(report.gaze.notices.map(notice => notice.code)).toContain("iris-transparent-padding");
    expect(JSON.stringify(project)).toBe(before);
    expect(deformedPoints(project, iris, pose)).toEqual(renderedBefore);
  });

  it("keeps a stationary eye visible in the report and never invents a missing mask or missing anatomy", () => {
    const project = fixture();
    const right = project.layers.find(layer => layer.id === "iris-right")!;
    right.weights.gaze = 0; delete right.clipLayerId;
    const report = measureMotionDiagnostics(project);
    expect(report.gaze.notices).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "gaze-x-stationary", layerIds: [right.id] }),
      expect.objectContaining({ code: "gaze-y-stationary", layerIds: [right.id] }),
      expect.objectContaining({ code: "gaze-mask-missing", layerIds: [right.id] })
    ]));
    project.layers = project.layers.filter(layer => !["face", "neck", "mouth"].includes(layer.id));
    const connections = measureMotionDiagnostics(project).connections;
    expect(connections).toMatchObject({ faceLayerId: null, neckLayerId: null, neckRootSource: null });
    expect(connections.samples.every(sample => sample.head === null && sample.neckRoot === null && sample.mouths.length === 0)).toBe(true);
  });

  it("measures authored head translation and separates mouth detachment from coherent head movement", () => {
    const project = fixture();
    translateWithYaw(project, "face"); translateWithYaw(project, "mouth");
    let sample = measureMotionDiagnostics(project).connections.samples.find(sample => sample.pose === "yaw-right")!;
    expect(sample.head!.x).toBe(20);
    expect(sample.neckRoot!.distance).toBe(0);
    expect(sample.mouths[0]!.relativeToFace!.distance).toBe(0);
    const detached = { ...project, model: { ...project.model, bindings: project.model.bindings.filter(binding => binding.id !== "move-mouth") } };
    sample = measureMotionDiagnostics(detached).connections.samples.find(sample => sample.pose === "yaw-right")!;
    expect(sample.mouths[0]!.relativeToFace!.x).toBe(-20);
  });

  it("reports active open-mouth variants as well as the closed mouth", () => {
    const project = fixture();
    project.layers[2]!.mouthVariant = "closed";
    project.layers.push({ ...layer("mouth-open", "mouth", "center", { x: 0.46, y: 0.38, width: 0.08, height: 0.05 }), mouthVariant: "open" });
    expect(measureMotionDiagnostics(project).connections.samples[0]!.mouths.map(mouth => mouth.variant)).toEqual(["closed", "open"]);
  });

  it("measures an explicitly assigned hidden mask because the renderer still uses it for clipping", () => {
    const project = fixture();
    project.layers.find(layer => layer.id === "white-left")!.visible = false;
    expect(measureMotionDiagnostics(project).gaze.eyes[0]!.samples[0]!.maskCenterMargins).not.toBeNull();
  });
});
