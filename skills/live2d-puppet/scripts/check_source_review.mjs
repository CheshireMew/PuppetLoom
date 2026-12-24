// Compatibility check only. The public source finalize command repeats the
// candidate check before saving, even when invoked without the Skill.
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";

const root=process.env.PUPPETLOOM_ROOT || fileURLToPath(new URL("../../../",import.meta.url));
const fromRoot=path=>import(pathToFileURL(resolve(root,path)).href);

async function main() {
  const [mode,...args]=process.argv.slice(2), string={type:"string"};
  const {values}=parseArgs({args,options:{task:string,review:string,note:string,decision:string,
    json:{type:"boolean"},help:{type:"boolean",short:"h"}}});
  if (values.help) { console.log("source ready --task DIR --review N"); return; }
  if (!values.task || !/^[1-9]\d*$/.test(values.review) || !["finalize","ready"].includes(mode)) throw Error("需要任务目录和复核序号。");
  const core=await fromRoot("packages/core/dist/index.js");
  const root=resolve(values.task), index=Number(values.review);
  if (mode==="ready") console.log(JSON.stringify(await core.readySourceCandidate(root,index)));
  else await core.checkSourceCandidate(root,await core.readSourceTask(root),index);
}
if (import.meta.main) main().catch(error=>{
  console.error(JSON.stringify({ok:false,error:error.message}));
  process.exitCode=1;
});
