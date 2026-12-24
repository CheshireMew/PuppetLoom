import { describe, expect, it } from "vitest";
import type { CaptureDrawPass, CapturePose, CaptureRig } from "../src/capture-rig.js";
import { poseSleeve } from "../src/capture-sleeve.js";
import { makeGridMesh } from "../src/mesh.js";
import type { LayerBinding, PuppetLoomProject } from "../src/types.js";

const canvas = { width: 400, height: 300 };
const project = { canvas } as PuppetLoomProject;
const drawing = (layer: string, start = 0) => ({ layer, start: { x: .5, y: start }, end: { x: .5, y: 1 } });
type Pass = CaptureDrawPass<{ layer: LayerBinding }>;
function source(id: string, order: number): Pass {
  const bounds = { x: 0, y: 0, width: .1, height: id === "cuff" ? .08 : .3 };
  const layer = { id, order, bounds, mesh: makeGridMesh(bounds, 17, 9) } as LayerBinding;
  return { entry: { layer } };
}

function solve(lower: number, depth?: number, lag = 0, side: "Left" | "Right" = "Left") {
  const chain: CaptureRig["chains"][number] = {
    kind: "arm", side, layers: ["paint"], tips: [], covers: ["rear", "front"], frontOrder: 5,
    root: { x: .5, y: .15 }, hinge: { x: .5, y: .45 }, end: { x: .5, y: .75 }, limits: [130, 120, 45], sleeve: 1,
    drawings: {
      upper: drawing("upper"), forearm: drawing("old"), palm: drawing("palm"), relaxed: drawing("rest"),
      mirror: side === "Right", sleeveParts: {
        skin: drawing("skin"), fabric: drawing("fabric"), cuff: drawing("cuff", .5), fabricOpacity: .64
      }
    }
  };
  const pose: CapturePose = {
    arms: { [side]: { upper: 0, lower, wrist: .2, palm: false } },
    lag: { [`elbow${side}`]: lag },
    joints: depth === undefined ? {} : { [`upperDepth${side}`]: depth, [`forearmDepth${side}`]: depth }
  };
  const passes = ["upper", "skin", "fabric", "cuff", "rear", "paint", "front", "torso"].map(source);
  const sleeve = poseSleeve(project, pose, chain, passes, { x: .025, y: .01 }, .75)!;
  sleeve.put([source("palm", 0), source("thumb", 0)]);
  const drawn = passes.slice(4);
  const at = (id: string, row: number, col = 4) => {
    const p = drawn.find(pass => pass.entry.layer.id === id)!.points![row * 9 + col]!;
    return { x: p.x * canvas.width, y: p.y * canvas.height };
  };
  return { ...sleeve, at, drawn, order: drawn.map(p => p.entry.layer.id) };
}

describe("independent sleeve pieces", () => {
  it("keeps the elbow and wrist seated in both depth groups, including mirrored art", () => {
    for (const side of ["Left", "Right"] as const) {
      const down = solve(0, 0, 0, side);
      const raised = solve(-2.3, 1, .8, side);
      expect(down.order).toEqual(["rear", "upper", "skin", "fabric", "front", "torso", "skin", "fabric", "palm", "thumb", "cuff"]);
      expect(raised.order).toEqual(down.order);
      for (const { at, wrist } of [down, raised]) {
        expect(at("upper", 0).x).toBeCloseTo(210);
        expect(at("upper", 0).y).toBeCloseTo(48);
        for (const key of ["x", "y"] as const) {
          expect(at("skin", 0)[key]).toBeCloseTo(at("upper", 16)[key]);
          expect(at("fabric", 0)[key]).toBeCloseTo(at("upper", 16)[key]);
          expect(at("skin", 16)[key]).toBeCloseTo(wrist[key]);
          expect(at("fabric", 16)[key]).toBeCloseTo(wrist[key]);
          expect(at("cuff", 8)[key]).toBeCloseTo(wrist[key]);
        }
      }
    }
  });

  it("keeps each triangle on its side of the lace as the arm crosses horizontal", () => {
    const before = solve(Math.PI / 2 - .01), after = solve(Math.PI / 2 + .01);
    expect(before.drawn.map(p => p.ranges)).toEqual(after.drawn.map(p => p.ranges));
    for (const id of ["skin", "fabric"]) {
      const pieces = before.drawn.filter(p => p.entry.layer.id === id);
      const indices: number[] = [];
      for (const pass of pieces) {
        expect(pass.opacity).toBeCloseTo(id === "fabric" ? .48 : .75);
        for (const { start, count } of pass.ranges!)
          for (let i = start; i < start + count; i += 3) indices.push(i);
      }
      const n = pieces[0]!.entry.layer.mesh.triangles.length / 3;
      expect(indices.sort((a, b) => a - b)).toEqual(Array.from({ length: n }, (_, i) => 3 * i));
    }
  });

  it("projects each arm segment and distinguishes an unmeasured bend from measured planar motion", () => {
    const span = (depth?: number) => {
      const { at, wrist } = solve(Math.PI, depth);
      return at("upper", 16).y - wrist.y;
    };
    expect(span(0)).toBeCloseTo(90);
    expect(span()).toBeLessThan(span(0));
    expect(span()).toBeGreaterThan(span(1));
    expect(solve(0, 1).at("upper", 16).y).toBeLessThan(solve(0, 0).at("upper", 16).y);
  });

  it("applies gravity and drag to fabric only, without folding any triangles", () => {
    for (const side of ["Left", "Right"] as const) {
      const still = solve(Math.PI / 2, 0, 0, side);
      const moving = solve(Math.PI / 2, 0, .9, side);
      expect(still.at("fabric", 8).y).toBeGreaterThan(still.at("skin", 8).y);
      expect(moving.at("fabric", 8).y).toBeLessThan(still.at("fabric", 8).y);
      expect(moving.at("skin", 8)).toEqual(still.at("skin", 8));
      for (const { points, entry } of solve(2.9, 1, -1, side).drawn) {
        if (!points) continue;
        const { triangles } = entry.layer.mesh;
        let minArea = Infinity;
        for (let i = 0; i < triangles.length; i += 3) {
          const a = points[triangles[i]!]!, b = points[triangles[i + 1]!]!, c = points[triangles[i + 2]!]!;
          const area = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
          minArea = Math.min(minArea, side === "Left" ? -area : area);
        }
        expect(minArea).toBeGreaterThan(0);
      }
    }
  });
});
