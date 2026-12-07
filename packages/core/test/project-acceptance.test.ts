import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { artifactPath } from "../../../test/support/artifacts.js";
import { createProject, loadCalibration, loadProject } from "../src/project.js";
import { projectFingerprint } from "../src/calibration-store.js";
import { inspectProjectAcceptance, saveProjectPerformanceReport } from "../src/project-acceptance.js";
import type { CalibrationDocument, CalibrationSessionDocument, PuppetLoomProject } from "../src/types.js";

let project: PuppetLoomProject, calibration: CalibrationDocument;
const source = artifactPath(`acceptance-source-${process.pid}`);
beforeAll(async () => {
  await createProject({ input: "test/fixtures/semantic.psd", output: source, seed: 42 });
  project = await loadProject(source); calibration = await loadCalibration(source);
});
function measurement(revision = 0, valid = true) {
  return { kind: "puppetloom-render-performance", version: 1, projectFingerprint: projectFingerprint(project), revision,
    measuredAt: "2026-12-07T01:00:00.000Z", valid,
    checks: { webgl2: true, motionVisible: true, medianFps: true, activeP95: true, activeP99: true, activeLongFrames: valid },
    active: { medianFps: 60, p95FrameMs: 16.8, p99FrameMs: 17, worstFrameMs: valid ? 17 : 45,
      longFramesOver40Ms: valid ? 0 : 2, trials: [{ p95FrameMs: 16.8, p99FrameMs: 17 }] },
    paused: { longFramesOver40Ms: 0 } };
}
async function writeReports(name: string, reports: unknown[]) {
  const root = artifactPath(`acceptance-${name}-${process.pid}`);
  await mkdir(join(root, "reports", "performance-checks"), { recursive: true });
  for (const [index, report] of reports.entries()) await writeFile(join(root, "reports", "performance-checks", `${index}.json`), JSON.stringify(report));
  return root;
}
function session(revision: number, status: CalibrationSessionDocument["evidenceStatus"], fingerprint = projectFingerprint(project)): CalibrationSessionDocument {
  return { version: 1, id: `session-${revision}`, fromRevision: revision - 1, toRevision: revision, createdAt: "2026-12-07T00:00:00.000Z", label: "test",
    beforeFingerprint: fingerprint, afterFingerprint: fingerprint, evidenceStatus: status,
    patch: { baseRevision: revision - 1, overrides: {} }, beforeOverrides: {}, afterOverrides: {} };
}

describe("current-revision acceptance", () => {
  it("keeps structural success separate from missing performance and visual review", async () => {
    const result = await inspectProjectAcceptance(source, project, calibration, [], true, false);
    expect(result).toMatchObject({ ready: false, structure: { status: "passed" }, performance: { status: "unmeasured" }, visual: { status: "unreviewed" } });
  });

  it("does not use an old accepted session or an old performance pass for the current revision", async () => {
    const root = await writeReports("stale", [measurement(1)]);
    const current = { ...calibration, revision: 2, headSessionId: "session-2" };
    const result = await inspectProjectAcceptance(root, project, current, [session(1, "accepted"), session(2, "unreviewed")], true, false);
    expect(result).toMatchObject({ revision: 2, ready: false, performance: { status: "stale", revision: 1 }, visual: { status: "unreviewed", revision: 2 } });
  });

  it("requires a matching fingerprint even when the revision number matches", async () => {
    const root = await writeReports("fingerprint", [{ ...measurement(1), projectFingerprint: "a".repeat(64) }]);
    const result = await inspectProjectAcceptance(root, project, { ...calibration, revision: 1, headSessionId: "session-1" }, [session(1, "accepted", "b".repeat(64))], true, false);
    expect(result).toMatchObject({ ready: false, performance: { status: "stale" }, visual: { status: "stale" } });
  });

  it("can identify the exact current session in a legacy calibration without a head pointer", async () => {
    const root = await writeReports("legacy", [measurement(1)]);
    const result = await inspectProjectAcceptance(root, project, { ...calibration, revision: 1 }, [session(1, "accepted")], true, false);
    expect(result).toMatchObject({ ready: true, visual: { status: "accepted", revision: 1 } });
  });

  it("uses the latest current-revision failure instead of an older passing measurement", async () => {
    const root = await writeReports("latest", [measurement(1), { ...measurement(1, false), measuredAt: "2026-12-07T02:00:00.000Z" }]);
    const result = await inspectProjectAcceptance(root, project, { ...calibration, revision: 1, headSessionId: "session-1" }, [session(1, "accepted")], true, false);
    expect(result).toMatchObject({ ready: false, performance: { status: "failed", metrics: { longFramesOver40Ms: 2 } }, visual: { status: "accepted" } });
  });

  it("does not trust a passing label when the measurements violate the existing thresholds", async () => {
    const report = measurement(); report.active.trials[0]!.p95FrameMs = 35;
    const root = await writeReports("threshold", [report]);
    expect((await inspectProjectAcceptance(root, project, calibration, [], true, false)).performance.status).toBe("failed");
  });

  it("does not interpret broken or legacy unbound JSON as a pass", async () => {
    const root = await writeReports("invalid", [{ valid: true, revision: 0 }]);
    await writeFile(join(root, "reports", "performance-checks", "broken.json"), "{");
    expect((await inspectProjectAcceptance(root, project, calibration, [], true, false)).performance).toMatchObject({ status: "invalid", invalidReports: 2 });
  });

  it("does not fall back to an earlier pass when the latest current-revision report is incomplete", async () => {
    const root = await writeReports("incomplete-latest", [measurement(), {
      revision: 0, projectFingerprint: projectFingerprint(project), measuredAt: "2026-12-07T02:00:00.000Z", valid: true
    }]);
    expect((await inspectProjectAcceptance(root, project, calibration, [], true, false)).performance.status).toBe("invalid");
    await writeFile(join(root, "reports", "performance-checks", "new-complete.json"), JSON.stringify({ ...measurement(), measuredAt: "2026-12-07T03:00:00.000Z" }));
    expect((await inspectProjectAcceptance(root, project, calibration, [], true, false)).performance.status).toBe("passed");
  });

  it("is ready only when all three current-revision checks pass, with no draft", async () => {
    const root = await writeReports("ready", [measurement(1)]);
    const current = { ...calibration, revision: 1, headSessionId: "session-1" }, sessions = [session(1, "accepted")];
    expect((await inspectProjectAcceptance(root, project, current, sessions, true, false)).ready).toBe(true);
    expect((await inspectProjectAcceptance(root, project, current, sessions, true, true)).ready).toBe(false);
    expect((await inspectProjectAcceptance(root, project, current, sessions, false, false)).ready).toBe(false);
    expect((await inspectProjectAcceptance(root, project, current, [session(1, "rejected")], true, false)).ready).toBe(false);
  });

  it("appends measurements without overwriting results or modifying model and calibration files", async () => {
    const before = await Promise.all([readFile(join(source, "puppetloom.json")), readFile(join(source, "calibration", "current.json"))]);
    const first = await saveProjectPerformanceReport(source, measurement());
    const second = await saveProjectPerformanceReport(source, measurement());
    expect(first).not.toBe(second);
    expect(JSON.parse(await readFile(first, "utf8"))).toMatchObject({ kind: "puppetloom-render-performance", revision: 0 });
    const result = await inspectProjectAcceptance(source, project, calibration, [], true, false);
    expect(result.performance.status).toBe("passed");
    expect(await Promise.all([readFile(join(source, "puppetloom.json")), readFile(join(source, "calibration", "current.json"))])).toEqual(before);
    await expect(saveProjectPerformanceReport(source, { ...measurement(), projectFingerprint: "f".repeat(64) })).rejects.toThrow(/不一致/);
  });
});
