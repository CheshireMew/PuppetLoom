// Kept for callers of the original Skill module.
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";

const root=process.env.PUPPETLOOM_ROOT || fileURLToPath(new URL("../../../",import.meta.url));
const fromRoot=path=>import(pathToFileURL(resolve(root,path)).href);

export const { clips, commandAt, compareFindings, containsUv, fps, inspectTriangles,
  measureCoverage, ranges, seamGap, warmup } = await fromRoot("scripts/lib/rig-measurements.mjs");
