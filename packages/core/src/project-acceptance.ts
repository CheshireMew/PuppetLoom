import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { loadProjectRevision, projectFingerprint } from "./calibration-store.js";
import type { CalibrationDocument, CalibrationSessionDocument, PuppetLoomProject } from "./types.js";

export const PERFORMANCE_THRESHOLDS = Object.freeze({ medianFps: 59, p95FrameMs: 20, p99FrameMs: 26, activeLongFrameAllowance: 1 });
const nonnegative = z.number().finite().nonnegative();
const trialSchema = z.object({ p95FrameMs: nonnegative, p99FrameMs: nonnegative }).passthrough();
const performanceSchema = z.object({
  kind: z.literal("puppetloom-render-performance"),
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  projectFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  measuredAt: z.string().datetime({ offset: true }),
  valid: z.boolean(),
  checks: z.object({ webgl2: z.boolean(), motionVisible: z.boolean(), medianFps: z.boolean(), activeP95: z.boolean(), activeP99: z.boolean(), activeLongFrames: z.boolean() }),
  active: z.object({ medianFps: nonnegative, p95FrameMs: nonnegative, p99FrameMs: nonnegative, worstFrameMs: nonnegative,
    longFramesOver40Ms: z.number().int().nonnegative(), trials: z.array(trialSchema).min(1) }).passthrough(),
  paused: z.object({ longFramesOver40Ms: z.number().int().nonnegative() }).passthrough()
}).passthrough();

export type ProjectPerformanceReport = z.infer<typeof performanceSchema>;
export type PerformanceAcceptanceStatus = "passed" | "failed" | "unmeasured" | "stale" | "invalid";
export type VisualAcceptanceStatus = "accepted" | "rejected" | "unreviewed" | "stale";
export interface ProjectAcceptance {
  revision: number;
  fingerprint: string;
  ready: boolean;
  structure: { status: "passed" | "failed" };
  performance: {
    status: PerformanceAcceptanceStatus;
    reportPath?: string;
    measuredAt?: string;
    revision?: number;
    invalidReports: number;
    metrics?: { medianFps: number; p95FrameMs: number; p99FrameMs: number; worstFrameMs: number; longFramesOver40Ms: number };
  };
  visual: { status: VisualAcceptanceStatus; sessionId?: string; revision?: number };
}

function performancePassed(report: ProjectPerformanceReport): boolean {
  return report.valid && Object.values(report.checks).every(Boolean)
    && report.active.medianFps >= PERFORMANCE_THRESHOLDS.medianFps
    && report.active.p95FrameMs <= PERFORMANCE_THRESHOLDS.p95FrameMs && report.active.p99FrameMs <= PERFORMANCE_THRESHOLDS.p99FrameMs
    && report.active.trials.every(trial => trial.p95FrameMs <= PERFORMANCE_THRESHOLDS.p95FrameMs && trial.p99FrameMs <= PERFORMANCE_THRESHOLDS.p99FrameMs)
    && report.active.longFramesOver40Ms <= report.paused.longFramesOver40Ms + PERFORMANCE_THRESHOLDS.activeLongFrameAllowance;
}

/** Append the actual measurement to its source project; never replace another result or alter a model revision. */
export async function saveProjectPerformanceReport(projectDirectory: string, input: unknown): Promise<string> {
  const report = performanceSchema.parse(input);
  const project = await loadProjectRevision(projectDirectory, report.revision);
  if (projectFingerprint(project) !== report.projectFingerprint) throw new Error("性能报告与该 revision 的项目内容不一致，不能登记。" );
  const directory = join(resolve(projectDirectory), "reports", "performance-checks");
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${Date.now()}-${randomUUID()}.json`);
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  await rename(temporary, path);
  return path;
}

async function performanceAcceptance(root: string, revision: number, fingerprint: string): Promise<ProjectAcceptance["performance"]> {
  const directory = join(root, "reports", "performance-checks");
  let files;
  try { files = await readdir(directory, { withFileTypes: true }); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { status: "unmeasured", invalidReports: 0 }; throw cause; }
  const reports: Array<{ report: ProjectPerformanceReport; path: string; modifiedAt: number }> = [];
  const invalid: Array<{ path: string; modifiedAt: number; revision?: number; fingerprint?: string; measuredAt?: number }> = [];
  for (const file of files.filter(file => file.isFile() && file.name.endsWith(".json"))) {
    const path = join("reports", "performance-checks", file.name);
    const modifiedAt = (await stat(join(root, path))).mtimeMs;
    let raw: Record<string, unknown> = {};
    try {
      const value: unknown = JSON.parse(await readFile(join(root, path), "utf8"));
      if (value && typeof value === "object") raw = value as Record<string, unknown>;
      reports.push({ report: performanceSchema.parse(value), path, modifiedAt });
    } catch {
      const measuredAt = typeof raw.measuredAt === "string" ? Date.parse(raw.measuredAt) : NaN;
      invalid.push({ path, modifiedAt, ...(typeof raw.revision === "number" ? { revision: raw.revision } : {}),
        ...(typeof raw.projectFingerprint === "string" ? { fingerprint: raw.projectFingerprint } : {}),
        ...(Number.isFinite(measuredAt) ? { measuredAt } : {}) });
    }
  }
  const invalidReports = invalid.length;
  reports.sort((a, b) => Date.parse(b.report.measuredAt) - Date.parse(a.report.measuredAt) || b.path.localeCompare(a.path));
  const current = reports.find(({ report }) => report.revision === revision && report.projectFingerprint === fingerprint);
  const newerInvalid = invalid.filter(item => (item.revision === undefined || item.revision === revision)
    && (item.fingerprint === undefined || item.fingerprint === fingerprint)
    && (!current || (item.measuredAt === undefined ? item.modifiedAt >= current.modifiedAt : item.measuredAt >= Date.parse(current.report.measuredAt))))
    .sort((a, b) => b.modifiedAt - a.modifiedAt)[0];
  if (newerInvalid) return { status: "invalid", invalidReports, reportPath: newerInvalid.path };
  const selected = current ?? reports[0];
  if (!selected) return { status: invalidReports ? "invalid" : "unmeasured", invalidReports };
  const { report, path } = selected;
  return {
    status: current ? performancePassed(report) ? "passed" : "failed" : "stale",
    reportPath: path, measuredAt: report.measuredAt, revision: report.revision, invalidReports,
    metrics: { medianFps: report.active.medianFps, p95FrameMs: report.active.p95FrameMs, p99FrameMs: report.active.p99FrameMs,
      worstFrameMs: report.active.worstFrameMs, longFramesOver40Ms: report.active.longFramesOver40Ms }
  };
}

/** Keep current-revision decisions separate from historical accepted counts and from structural validity. */
export async function inspectProjectAcceptance(root: string, project: PuppetLoomProject, calibration: CalibrationDocument,
  sessions: CalibrationSessionDocument[], structurallyValid: boolean, draftPresent: boolean): Promise<ProjectAcceptance> {
  const fingerprint = projectFingerprint(project);
  const performance = await performanceAcceptance(root, calibration.revision, fingerprint);
  const head = sessions.find(session => session.toRevision === calibration.revision && (!calibration.headSessionId || session.id === calibration.headSessionId));
  const visual: ProjectAcceptance["visual"] = head
    ? { status: head.afterFingerprint === fingerprint ? head.evidenceStatus : "stale", sessionId: head.id, revision: head.toRevision }
    : { status: sessions.some(session => session.evidenceStatus !== "unreviewed") ? "stale" : "unreviewed" };
  return { revision: calibration.revision, fingerprint,
    ready: structurallyValid && performance.status === "passed" && visual.status === "accepted" && !draftPresent,
    structure: { status: structurallyValid ? "passed" : "failed" }, performance, visual };
}
