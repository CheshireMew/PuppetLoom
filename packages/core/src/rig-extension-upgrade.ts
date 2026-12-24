import { join, resolve } from "node:path";
import { z } from "zod";
import { applyAuthoringOperations,authoringLayerOverrides } from "./authoring.js";
import { flexiblePartSchema } from "./schema.js";
import { defaultHairGravity } from "./flex.js";
import { inferHairStrands } from "./hair-strands.js";
import { loadCalibration, loadProject } from "./project.js";
import { importPsd, type ImportedLayer } from "./psd.js";
import { defaultFaceDepthProfile, defaultTorsoVolumeProfile } from "./rig-extension-defaults.js";
import type { CalibrationPatch, LayerBinding, PuppetLoomProject } from "./types.js";

const axesSchema=z.object({
  baseRevision:z.number().int().nonnegative(),
  layers:z.array(z.object({layerId:z.string().min(1),parts:z.array(flexiblePartSchema).min(1).max(24)}).strict()).min(1)
}).strict();

export interface RigExtensionUpgradeOptions {
  flex?:unknown;
  /** Torso volume is never inferred silently because flat or loose clothing may not need it. */
  includeTorsoVolume?: boolean;
  includeGravity?: boolean;
  smoothContour?: boolean;
}

export interface RigExtensionUpgradePlan {
  version: 1;
  task: "rig-extension-upgrade";
  project: string;
  projectDirectory: string;
  baseRevision: number;
  upToDate: boolean;
  additions: {
    hairLayers: Array<{ id: string; sourceName: string; role: LayerBinding["role"]; strandCount: number }>;
    gravityLayers?: string[];
    flexibleLayers?:string[];
    faceDepthProfile: boolean;
    smoothContour?: boolean;
    torsoVolumeProfile: boolean;
  };
  diagnostics:{
    inheritedScale:number;
    limits:string[];
    hairWithoutGravity:string[];
    parts:Array<{id:string;role:string;locked:boolean;axes:number;mergedEars:boolean;passiveWeight:number}>;
  };
  skipped: string[];
  patch?: CalibrationPatch;
}

export interface BuildRigExtensionUpgradePlanInput {
  projectDirectory: string;
  project: PuppetLoomProject;
  importedLayers: ImportedLayer[];
  baseRevision: number;
  options?: RigExtensionUpgradeOptions;
}

function sameSourcePath(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index]);
}

function sourceLayerFor(projectLayer: LayerBinding, importedLayers: ImportedLayer[]): ImportedLayer | undefined {
  return importedLayers.find((layer) => layer.id === projectLayer.id)
    ?? importedLayers.find((layer) => sameSourcePath(layer.sourcePath, projectLayer.sourcePath));
}

function canUseTorsoVolume(project: PuppetLoomProject): boolean {
  return Boolean(
    project.runtime.features.bodyFollow
    && project.layers.some((layer) => layer.role === "topWear" || layer.role === "bottomWear")
  );
}

/**
 * Plans a revision-only adoption of extension fields for an existing project.
 * It reads the project's own preserved PSD and never rebuilds or replaces the project directory.
 */
export function buildRigExtensionUpgradePlan(input: BuildRigExtensionUpgradePlanInput): RigExtensionUpgradePlan {
  const root = resolve(input.projectDirectory);
  const { project, importedLayers, baseRevision } = input;
  const options = input.options ?? {};
  const layerOverrides: NonNullable<CalibrationPatch["overrides"]["layers"]> = {};
  const hairLayers: RigExtensionUpgradePlan["additions"]["hairLayers"] = [];
  const skipped: string[] = [];
  const flex=options.flex===undefined?undefined:axesSchema.parse(options.flex);
  const flexibleLayers=new Set<string>();
  let model:PuppetLoomProject["model"]|undefined;
  if(flex){
    if(flex.baseRevision!==baseRevision)throw Error("柔性绑定方案与当前修订不一致。");
    for(const {layerId} of flex.layers){
      const layer=project.layers.find(l=>l.id===layerId);
      if(!layer||layer.locked||layer.flexibleParts?.length||flexibleLayers.has(layerId))
        throw Error("不能覆盖缺失、锁定、重复或已绑定的图层 "+layerId);
      flexibleLayers.add(layerId);
    }
    const candidate=applyAuthoringOperations(project,flex.layers.map(({layerId,parts})=>({op:"set-flexible-parts",layerId,parts:parts.map(({radiusPixels,...part})=>radiusPixels===undefined?part:{...part,radiusPixels})})));
    Object.assign(layerOverrides,authoringLayerOverrides(project,candidate));
    model=candidate.model;
  }

  for (const layer of project.layers.filter((candidate) => ["frontHair", "sideHair", "backHair"].includes(candidate.role))) {
    if (flexibleLayers.has(layer.id) || layer.locked || layer.flexibleParts?.length || (layer.hairStrands?.length ?? 0) >= 2) continue;
    const importedLayer = sourceLayerFor(layer, importedLayers);
    if (!importedLayer) {
      skipped.push(`${layer.sourceName}：在项目源 PSD 中找不到对应图层。`);
      continue;
    }
    const strands = inferHairStrands(importedLayer, layer, project.canvas);
    if (strands.length < 2) {
      skipped.push(`${layer.sourceName}：轮廓不足以形成至少两条可靠房束，继续使用旧物理。`);
      continue;
    }
    layerOverrides[layer.id] = { hairStrands: strands };
    hairLayers.push({ id: layer.id, sourceName: layer.sourceName, role: layer.role, strandCount: strands.length });
  }

  const gravityLayers: string[] = [];
  if (options.includeGravity) for (const layer of project.layers) {
    const strength = defaultHairGravity(layer);
    if (flexibleLayers.has(layer.id) || !strength || layer.hairGravity !== undefined || layer.locked || layer.flexibleParts?.length) continue;
    if (!project.runtime.features.hairPhysics) { skipped.push(layer.sourceName + "：头发物理未启用。"); continue; }
    layerOverrides[layer.id] = { ...layerOverrides[layer.id], hairGravity: strength };
    gravityLayers.push(layer.id);
  }
  const addFaceDepth = Boolean(project.runtime.poseField && !project.runtime.poseField.faceDepthProfile);
  const profile=project.runtime.poseField?.faceDepthProfile;
  const smoothContour=!!(options.smoothContour&&profile&&profile.contourBand===undefined);
  const faceDepthProfile=addFaceDepth?defaultFaceDepthProfile():smoothContour?{...profile!,contourBand:defaultFaceDepthProfile().contourBand!}:undefined;
  const addTorsoVolume = Boolean(options.includeTorsoVolume && !project.runtime.torsoVolumeProfile && canUseTorsoVolume(project));
  if (options.includeTorsoVolume && !addTorsoVolume && !project.runtime.torsoVolumeProfile && !canUseTorsoVolume(project)) {
    skipped.push("当前项目没有识别出会跟随身体的上装或下装，因此没有套用躯干体积曲线。");
  }
  const overrides: CalibrationPatch["overrides"] = {
    ...(model?{model}:{}),
    ...(Object.keys(layerOverrides).length > 0 ? { layers: layerOverrides } : {}),
    ...(faceDepthProfile || addTorsoVolume ? {
      runtime: {
        ...(faceDepthProfile ? { poseField: { faceDepthProfile } } : {}),
        ...(addTorsoVolume ? { torsoVolumeProfile: defaultTorsoVolumeProfile() } : {})
      }
    } : {})
  };
  const additions = { hairLayers,...(options.smoothContour?{smoothContour:!!faceDepthProfile?.contourBand}:{}),...(flex?{flexibleLayers:[...flexibleLayers]}:{}), ...(options.includeGravity ? { gravityLayers } : {}), faceDepthProfile: addFaceDepth, torsoVolumeProfile: addTorsoVolume };
  const upToDate = Object.keys(overrides).length === 0;
  return {
    version: 1,
    task: "rig-extension-upgrade",
    project: project.name,
    projectDirectory: root,
    baseRevision,
    upToDate,
    additions,
    diagnostics:{
      inheritedScale:project.quality.safetyScale,
      limits:project.disabledReasons.filter(s=>s.includes("安全限制")),
      hairWithoutGravity:project.layers.filter(l=>defaultHairGravity(l)&&l.hairGravity===undefined).map(l=>l.id),
      parts:project.layers.filter(l=>["ear","headwear","tail","topWear","bottomWear","accessory","arm"].includes(l.role)||l.flexibleParts?.length)
        .map(l=>({id:l.id,role:l.role,locked:!!l.locked,axes:l.flexibleParts?.length??0,passiveWeight:l.weights.physics,
          mergedEars:l.role==="headwear"&&!!(l.secondaryAnchors?.earHingeLeft||l.secondaryAnchors?.earHingeRight)}))
    },
    skipped,
    ...(!upToDate ? { patch: { baseRevision, label: flex?"按角色挂点接入柔性部件和绑定扩展":gravityLayers.length ? "接入头发重力与缺失的绑定扩展" : "接入多房束、侧脸深度与躯干体积曲线", overrides } } : {})
  };
}

export async function planRigExtensionUpgrade(projectDirectory: string, options: RigExtensionUpgradeOptions = {}): Promise<RigExtensionUpgradePlan> {
  const root = resolve(projectDirectory);
  const [project, calibration] = await Promise.all([loadProject(root), loadCalibration(root)]);
  const needsSource=project.layers.some(l=>defaultHairGravity(l)&&!l.locked&&!l.flexibleParts?.length&&(l.hairStrands?.length??0)<2);
  const imported=needsSource?await importPsd(join(root,project.source.psdPath)):{layers:[]};
  return buildRigExtensionUpgradePlan({ projectDirectory: root, project, importedLayers: imported.layers, baseRevision: calibration.revision, options });
}
