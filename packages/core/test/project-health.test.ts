import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { artifactPath } from "../../../test/support/artifacts.js";
import { createProject, loadProject, saveCalibrationPatch, setCalibrationEvidenceStatus } from "../src/project.js";
import { projectFingerprint } from "../src/calibration-store.js";
import { saveProjectPerformanceReport } from "../src/project-acceptance.js";
import { inspectProjectHealth, scanProjectLibrary } from "../src/project-health.js";

describe("project production health", () => {
  it("reports verified capability gaps and finds the project through a bounded library scan", async () => {
    const library = artifactPath(`project-health-${process.pid}-${Date.now()}`);
    const projectDirectory = `${library}/characters/semantic`;
    await createProject({ input: "test/fixtures/semantic.psd", output: projectDirectory, seed: 42 });

    const health = await inspectProjectHealth(projectDirectory);
    expect(health).toMatchObject({ version: 1, valid: true, revision: 0, capabilities: { rigLevel: "semantic", layers: 19 } });
    expect(health.capabilities.missingProductionAssets).toEqual(["closed-eyes", "mouth-shapes"]);
    expect(health.acceptance).toMatchObject({ revision: 0, ready: false, structure: { status: "passed" }, performance: { status: "unmeasured" }, visual: { status: "unreviewed" } });
    expect(health.motionDiagnostics.gaze.eyes).toHaveLength(2);
    expect(health.motionDiagnostics.gaze.eyes.every(eye => eye.boundsSource === "texture-alpha")).toBe(true);
    expect(health.motionDiagnostics.connections.samples.some(sample => sample.pose === "yaw-right")).toBe(true);
    expect(health.issues.map((issue) => issue.code)).toEqual(expect.arrayContaining(["missing-closed-eyes", "missing-mouth-shapes"]));

    const report = await scanProjectLibrary(library, { maxDepth: 3, maximumProjects: 10 });
    expect(report.failures).toEqual([]);
    expect(report.summary).toMatchObject({ total: 1, valid: 1, missingClosedEyes: 1, missingMouthShapes: 1 });
    expect(report.projects[0]!.projectDirectory).toBe(resolve(projectDirectory));

    const saved = await saveCalibrationPatch(projectDirectory, { baseRevision: 0, label: "验收状态集成检查", overrides: { runtime: { envelope: { gazeX: 0.12 } } } });
    await setCalibrationEvidenceStatus(projectDirectory, saved.session.id, "accepted");
    const snapshot = await loadProject(projectDirectory);
    await saveProjectPerformanceReport(projectDirectory, {
      kind: "puppetloom-render-performance", version: 1, revision: 1, projectFingerprint: projectFingerprint(snapshot),
      measuredAt: "2026-12-07T01:00:00.000Z", valid: true,
      checks: { webgl2: true, motionVisible: true, medianFps: true, activeP95: true, activeP99: true, activeLongFrames: true },
      active: { medianFps: 60, p95FrameMs: 17, p99FrameMs: 17, worstFrameMs: 17, longFramesOver40Ms: 0, trials: [{ p95FrameMs: 17, p99FrameMs: 17 }] },
      paused: { longFramesOver40Ms: 0 }
    });
    expect((await inspectProjectHealth(projectDirectory)).acceptance).toMatchObject({ ready: true, performance: { status: "passed" }, visual: { status: "accepted" } });
    await saveCalibrationPatch(projectDirectory, { baseRevision: 1, label: "下一版本", overrides: { runtime: { envelope: { gazeX: 0.11 } } } });
    const next = await inspectProjectHealth(projectDirectory);
    expect(next.evidence.accepted).toBe(1);
    expect(next.acceptance).toMatchObject({ revision: 2, ready: false, performance: { status: "stale" }, visual: { status: "unreviewed" } });
  });
});
