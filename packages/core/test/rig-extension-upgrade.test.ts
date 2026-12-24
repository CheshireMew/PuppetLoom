import { beforeAll, describe, expect, it } from "vitest";
import { applyCalibrationOverrides } from "../src/calibration.js";
import { importPsd, type ImportedPsd } from "../src/psd.js";
import { buildRigExtensionUpgradePlan } from "../src/rig-extension-upgrade.js";
import { buildRig } from "../src/rig.js";
import { puppetLoomProjectSchema } from "../src/schema.js";
import type { PuppetLoomProject } from "../src/types.js";

let imported: ImportedPsd;
let legacy: PuppetLoomProject;

beforeAll(async () => {
  imported = await importPsd("test/fixtures/semantic.psd");
  legacy = structuredClone(buildRig({
    imported,
    name: "legacy-extension-project",
    seed: 42,
    source: { originalFileName: "semantic.psd", psdSha256: "0".repeat(64), psdPath: "source/source.psd" }
  }));
  for (const layer of legacy.layers) {
    delete layer.hairStrands;
    if (layer.mesh.influences) {
      delete layer.mesh.influences.headAttachment;
      delete layer.mesh.influences.physicsRelease;
    }
  }
  if (legacy.runtime.poseField) delete legacy.runtime.poseField.faceDepthProfile;
});

describe("existing-project rig extension upgrade", () => {
  it("plans revision-only strands, six-point face depth and explicitly requested torso volume", () => {
    const plan = buildRigExtensionUpgradePlan({
      projectDirectory: "workspace/models/legacy-extension-project",
      project: legacy,
      importedLayers: imported.layers,
      baseRevision: 7,
      options: { includeTorsoVolume: true }
    });
    expect(plan.baseRevision).toBe(7);
    expect(plan.additions.faceDepthProfile).toBe(true);
    expect(plan.additions.torsoVolumeProfile).toBe(true);
    expect(plan.additions.hairLayers.map((layer) => layer.role)).toEqual(expect.arrayContaining(["frontHair", "backHair"]));
    expect(plan.additions.hairLayers.every((layer) => layer.strandCount >= 2)).toBe(true);
    const upgraded = applyCalibrationOverrides(legacy, plan.patch!.overrides);
    expect(upgraded.runtime.poseField?.faceDepthProfile?.points).toHaveLength(6);
    expect(upgraded.runtime.torsoVolumeProfile?.points).toHaveLength(4);
    expect(upgraded.layers.filter((layer) => ["frontHair", "backHair"].includes(layer.role)).every((layer) => (layer.hairStrands?.length ?? 0) >= 2)).toBe(true);
    expect(puppetLoomProjectSchema.parse(upgraded)).toBeDefined();
  });

  it("installs a reviewed flexible axis and its spring atomically, pinned to the chosen revision",()=>{
    const layer=legacy.layers.find(l=>l.role==="bottomWear")??legacy.layers[0]!;
    const flex={baseRevision:2,layers:[{layerId:layer.id,parts:[{id:"hem",mode:"bend",driver:"body-sway",
      root:layer.mesh.points[0],tip:layer.mesh.points.at(-1)}]}]};
    const plan=(project:PuppetLoomProject)=>buildRigExtensionUpgradePlan({projectDirectory:".",project,importedLayers:imported.layers,baseRevision:2,options:{flex}});
    const upgraded=applyCalibrationOverrides(legacy,plan(legacy).patch!.overrides);
    expect(upgraded.model.physics.some(p=>p.id==="flex-follow-hem")).toBe(true);
    expect(upgraded.layers.find(l=>l.id===layer.id)!.flexibleParts?.[0]?.id).toBe("hem");
    expect(()=>plan(upgraded)).toThrow(/覆盖/);
    flex.baseRevision=1;
    expect(()=>plan(legacy)).toThrow(/修订/);
  });

  it("opts legacy hair into gravity once and keeps an explicit zero",()=>{
    const project=structuredClone(legacy);
    const front=project.layers.find(l=>l.role==="frontHair")!, back=project.layers.find(l=>l.role==="backHair")!;
    expect(back.hairGravity).toBeGreaterThan(front.hairGravity!);
    delete back.hairGravity;
    front.hairGravity=0;
    const plan=(project:PuppetLoomProject,includeGravity=false)=>buildRigExtensionUpgradePlan({
      projectDirectory:".",project,importedLayers:imported.layers,baseRevision:7,options:{includeGravity}
    });
    expect(plan(project).patch?.overrides.layers?.[back.id]?.hairGravity).toBeUndefined();
    const result=plan(project,true);
    expect(result.additions.gravityLayers).toEqual([back.id]);
    const next=applyCalibrationOverrides(project,result.patch!.overrides);
    expect(plan(next,true).additions.gravityLayers).toEqual([]);
    expect(next.layers.find(l=>l.id===front.id)!.hairGravity).toBe(0);
  });

  it("does not silently add torso volume without explicit intent", () => {
    const plan = buildRigExtensionUpgradePlan({ projectDirectory: ".", project: legacy, importedLayers: imported.layers, baseRevision: 7 });
    expect(plan.additions.torsoVolumeProfile).toBe(false);
    expect(plan.patch?.overrides.runtime?.torsoVolumeProfile).toBeUndefined();
  });
});
