// Compatibility entry point. All measurements live in the current PuppetLoom CLI.
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";

const root=process.env.PUPPETLOOM_ROOT || fileURLToPath(new URL("../../../",import.meta.url));
const fromRoot=path=>import(pathToFileURL(resolve(root,path)).href);

export const { panel } = await fromRoot("scripts/lib/rig-probe.mjs");

if (import.meta.main) {
  const args=process.argv.slice(2);
  if (!args.includes("--json") && !args.includes("--help")) args.push("--json");
  const call=spawnSync(process.execPath,[resolve(root,"apps/cli/dist/index.js"),"diagnose",...args],{stdio:"inherit",windowsHide:true});
  if (call.error) throw call.error;
  process.exitCode=call.status??1;
}
