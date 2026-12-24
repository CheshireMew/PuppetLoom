import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { panel } from "../scripts/rig_probe.mjs";
import { seamGap, clips, commandAt, compareFindings, containsUv, fps, inspectTriangles, measureCoverage } from "../scripts/rig_measurements.mjs";

const triangle = [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 0, y: 1 }];
const mesh = { triangles: [0, 1, 2], uvs: triangle, points: triangle };

test("the motion clips drive primary controls, including asymmetric blinks and a held tilt", () => {
  for (const clip of Object.keys(clips)) {
    const inputs = Array.from({ length: clips[clip] * fps }, (_, i) => commandAt(clip, i));
    assert.ok(inputs.some(input => Object.values(input).some(v => Math.abs(v) > 0.3)));
    assert.ok(inputs.every(input => Object.values(input).every(v => Number.isFinite(v) && Math.abs(v) <= 1)));
    assert.ok(inputs.every(input => !("hairX" in input || "parameters" in input)));
  }
  assert.equal(commandAt("blink", fps).blinkLeft, 1);
  assert.equal(commandAt("blink", fps).blinkRight, 0);
  assert.equal(commandAt("tilt", fps).headRoll, commandAt("tilt", 90).headRoll);
  assert.equal(commandAt("stop", 2 * fps).headYaw, 0);
});

test("UV coverage uses local offsets, ignores unpainted points and preserves both windings", () => {
  for (const triangles of [[0,1,2], [2,1,0]]) {
    const m = { ...mesh, triangles };
    const report = measureCoverage(m, [255,0,0,128], 5, 3, [2,1,2,2], 1);
    assert.equal(report.painted, 2);
    assert.deepEqual(report.examples, [{ x: 3, y: 2, alpha: 128 }]);
    assert.equal(measureCoverage(m, [4], 5, 3, [3,2,1,1], 10).status, "no-alpha-at-threshold");
    assert.equal(containsUv(m, { x: 0.5, y: 0.5 }), true);
    assert.equal(containsUv(m, { x: 0.75, y: 0.75 }), false);
  }
});

test("diagnostics distinguish a collapse, a flip, and a missing numeric result", () => {
  const check = y => inspectTriangles(mesh, [triangle[0], triangle[1], { x: 0, y }]);
  assert.deepEqual(check(1), []);
  assert.equal(check(0.03)[0].kind, "collapsed");
  assert.equal(check(-1)[0].kind, "flipped");
  assert.equal(check(NaN)[0].kind, "nonfinite");
});

test("compare events at the same frame only and withhold attribution on incompatible inputs", () => {
  const issue = frame => ({ frame, triangle: 2, kind: "flipped" });
  const a = [issue(1), issue(2)], b = [issue(2), issue(3), issue(4)];
  const result = compareFindings(a, b, []);
  assert.deepEqual(result.cleared.frames, [[1,1]]);
  assert.deepEqual(result.added.frames, [[3,4]]);
  assert.deepEqual(compareFindings(a, b, ["uv"]), { comparable: false, blockers: ["uv"] });
});

test("selected frame panel has one column per revision and one row per intervention", async () => {
  const core = {
    loadProjectTextureSources: async () => new Map(),
    renderProjectPoseWithSources: (_, __, value) => ({ data: Buffer.alloc(2 * 3 * 4, value) })
  };
  const side = { project: { canvas: { width: 2, height: 3 } }, poses: [128, 255] };
  const data = await panel(core, sharp, "", [side, side]);
  const { width, height } = await sharp(data).metadata();
  assert.deepEqual([width, height], [4, 6]);
});

test("scanline distinguishes separation from overlap and missing geometry",()=>{
  const size={width:200,height:100};
  const offset=x=>({...mesh,points:triangle.map(p=>({...p,x:p.x+x}))});
  assert.equal(seamGap(mesh,offset(0.6),size,"y",50).toFixed(1),"20.0");
  assert.equal(seamGap(mesh,offset(0.2),size,"y",50),0);
  assert.equal(seamGap(mesh,offset(0.6),size,"y",110),null);
  assert.equal(seamGap(mesh,{...mesh,points:undefined},size,"y",20),null);
  assert.equal(clips.full*fps,1680);
});
