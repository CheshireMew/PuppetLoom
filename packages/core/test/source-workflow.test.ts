import { appendFile, readFile, stat } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { artifactPath } from "../../../test/support/artifacts.js";
import { readySourceCandidate, finalizeSourceReview, prepareSourceTask, reviewSourceCandidate } from "../src/source-workflow.js";

describe("source preparation workflow", () => {
  it("keeps the original, candidate and visual evidence bound to one review decision", async () => {
    const directory = artifactPath(`source-workflow-${process.pid}-${Date.now()}`);
    const prepared = await prepareSourceTask({ reference: "test/fixtures/semantic-reference.png", output: directory, name: "Semantic fixture", plan:{parts:[{id:"face",role:"face",action:"turn",attachment:"neck",reveal:"cheeks",region:[120,100,270,250],targetPixels:[400,400]}]} });
    expect(prepared.task).toMatchObject({ status: "awaiting-decomposition", reference: { width: 512, height: 512 } });

    const result = await reviewSourceCandidate({ task: directory, psd: "test/fixtures/semantic.psd" });
    expect(result).toMatchObject({ blockers: [], task: { status: "awaiting-visual-review", reviews: [{ index: 1 }] }, review: { valid: true, requiresVisualReview: true } });
    expect((await stat(result.review.artifacts.comparison!)).isFile()).toBe(true);
    expect((await stat(result.review.artifacts.layerContactSheet)).isFile()).toBe(true);

    expect(result.assignments[0]).toMatchObject({status:"matched",layerIds:["layer-005-face"]});
    expect(result.assignments[0]!.requiredScale).toBeGreaterThan(1);
    expect(result.boards[0]!.rows).toContain("layer-005-face");
    await expect(readySourceCandidate(directory,1)).rejects.toThrow();
    const finalized = await finalizeSourceReview({ task: directory, review: 1, decision: "ready", note: "并排重组一致，逐图层结构完整。" });
    expect(finalized.status).toBe("ready");
    expect((await readySourceCandidate(directory,1)).candidate).toBe(result.candidate);
    const repair=await reviewSourceCandidate({task:directory,psd:"test/fixtures/semantic.psd",repair:{previous:1,layerId:"layer-005-face",region:[120,100,270,250]}});
    expect(repair.blockers.join()).toContain("没有实际变化");
    expect(repair.boards[0]!.rows).toContain("previous:layer-005-face");
    await appendFile(result.candidate,"changed");
    await expect(readySourceCandidate(directory,1)).rejects.toThrow(/旧结论失效/);
    expect(finalized.reviews[0]!.status).toBe("ready");
    expect(JSON.parse(await readFile(`${directory}/reviews/0001/visual-decision.json`, "utf8"))).toMatchObject({ decision: "ready", review: 1 });
  });
});
