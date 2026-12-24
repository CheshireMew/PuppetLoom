import { parsePuppetLoomProject } from "./project-format.js";
import { defaultHairGravity, flexOutput, flexSpring, prepareFlex } from "./flex.js";
import { flexiblePartSchema, rigidRegionsSchema } from "./schema.js";
import { transformKeyform } from "./geometry-edit.js";
import { sampleBindingKeyform } from "./model.js";
import type {
  AuthoringAudit,
  AuthoringOperation,
  AuthoringPatch,
  AuthoringPreview,
  LayerCalibrationOverride,
  ModelBinding,
  ModelBehavior,
  ModelDeformer,
  ModelExpression,
  ModelParameter,
  ModelPhysics,
  PuppetLoomProject
} from "./types.js";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function upsertById<T extends { id: string }>(values: T[], value: T): void {
  const index = values.findIndex((candidate) => candidate.id === value.id);
  if (index < 0) values.push(clone(value));
  else values[index] = clone(value);
}

function requireExisting<T extends { id: string }>(values: T[], id: string, label: string): T {
  const value = values.find((candidate) => candidate.id === id);
  if (!value) throw new Error(`${label}不存在：${id}`);
  return value;
}

function descendantDeformerIds(deformers: ModelDeformer[], rootId: string): Set<string> {
  const result = new Set([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const deformer of deformers) {
      if (deformer.parentId && result.has(deformer.parentId) && !result.has(deformer.id)) {
        result.add(deformer.id);
        changed = true;
      }
    }
  }
  return result;
}

function moveLayer(project: PuppetLoomProject, operation: Extract<AuthoringOperation, { op: "move-layer" }>): void {
  const references = [operation.beforeLayerId, operation.afterLayerId].filter((value): value is string => Boolean(value));
  if (references.length !== 1) throw new Error("move-layer 必须且只能提供 beforeLayerId 或 afterLayerId。" );
  const target = requireExisting(project.layers, operation.layerId, "图层");
  const referenceId = references[0]!;
  if (referenceId === target.id) throw new Error("move-layer 的目标图层不能引用自身。" );
  requireExisting(project.layers, referenceId, "参照图层");
  const ordered = project.layers
    .map((layer, index) => ({ layer, index }))
    .sort((left, right) => left.layer.order - right.layer.order || left.index - right.index)
    .map((entry) => entry.layer)
    .filter((layer) => layer.id !== target.id);
  const referenceIndex = ordered.findIndex((layer) => layer.id === referenceId);
  const insertIndex = operation.beforeLayerId ? referenceIndex : referenceIndex + 1;
  ordered.splice(insertIndex, 0, target);
  ordered.forEach((layer, index) => { layer.order = index; });
  project.layers = ordered;
}

/** Applies ordered, semantic authoring operations and validates the complete project graph. */
export function applyAuthoringOperations(project: PuppetLoomProject, operations: AuthoringOperation[]): PuppetLoomProject {
  const next = clone(parsePuppetLoomProject(project));
  for (const operation of operations) {
    if (operation.op === "insert-binding-key") {
      const binding = requireExisting(next.model.bindings, operation.bindingId, "绑定");
      const axis = binding.parameterIds.indexOf(operation.parameterId);
      if (axis < 0) throw new Error(`绑定 ${binding.id} 不包含参数 ${operation.parameterId}。`);
      const parameter = requireExisting(next.model.parameters, operation.parameterId, "参数");
      if (!Number.isFinite(operation.value) || operation.value < parameter.min || operation.value > parameter.max) throw new Error("插入值超出参数范围。" );
      if (binding.keyforms.some((keyform) => keyform.values[axis] === operation.value)) continue;
      const otherValues = binding.parameterIds.length === 1 ? [0] : [...new Set(binding.keyforms.map((keyform) => keyform.values[1 - axis]!))];
      const additions = otherValues.map((other) => sampleBindingKeyform(binding, binding.parameterIds.length === 1 ? [operation.value] : axis === 0 ? [operation.value, other] : [other, operation.value]));
      // Replace the binding identity so cached interpolation indexes cannot describe the old grid.
      upsertById(next.model.bindings, { ...binding, keyforms: [...binding.keyforms, ...additions] });
      continue;
    }
    if (operation.op === "transform-keyform") {
      transformKeyform(next, operation);
      continue;
    }
    if (operation.op === "upsert-parameter") {
      upsertById(next.model.parameters, operation.parameter);
      continue;
    }
    if (operation.op === "remove-parameter") {
      requireExisting(next.model.parameters, operation.id, "参数");
      const skirt = next.model.skirtPhysics;
      const parts = next.model.partPhysics;
      const hasDependencies = next.model.captureRig?.responses.some(r => r.parameter === operation.id)
        || parts?.responses.some(r => r.parameter === operation.id || r.inputs.some(v => "parameter" in v && v.parameter === operation.id))
        || parts?.contacts.some(c => c.x === operation.id || c.y === operation.id)
        || skirt?.inputs.some(input => "parameter" in input && input.parameter === operation.id)
        || skirt?.outputs.some(output => output.parameter === operation.id)
        || next.model.bindings.some((binding) => binding.parameterIds.includes(operation.id))
        || next.model.expressions.some((expression) => operation.id in expression.parameters)
        || next.model.physics.some((physics) => physics.inputParameterId === operation.id || physics.outputParameterId === operation.id)
        || next.model.behaviors.some((behavior) => behavior.tracks.some((track) => track.target.kind === "parameter" && track.target.id === operation.id));
      if (hasDependencies && !operation.cascade) throw new Error(`参数 ${operation.id} 仍被绑定、表情、物理或行为引用；如需同时移除依赖，请显式设置 cascade。`);
      next.model.parameters = next.model.parameters.filter((parameter) => parameter.id !== operation.id);
      if (operation.cascade) {
        next.model.bindings = next.model.bindings.filter((binding) => !binding.parameterIds.includes(operation.id));
        for (const expression of next.model.expressions) delete expression.parameters[operation.id];
        if (next.model.captureRig) next.model.captureRig.responses = next.model.captureRig.responses.filter(r => r.parameter !== operation.id);
        if (parts) {
          parts.contacts = parts.contacts.filter(c => c.x !== operation.id && c.y !== operation.id);
          for (const r of parts.responses) r.inputs = r.inputs.filter(s => !("parameter" in s) || s.parameter !== operation.id);
          parts.responses = parts.responses.filter(r => r.inputs.length && r.parameter !== operation.id);
          if (!parts.responses.length && !parts.contacts.length && !parts.attachments?.length) delete next.model.partPhysics;
        }
        if (skirt) {
          skirt.inputs = skirt.inputs.filter(input => !("parameter" in input) || input.parameter !== operation.id);
          skirt.outputs = skirt.outputs.filter(output => output.parameter !== operation.id);
          if (!skirt.inputs.length || !skirt.outputs.length) delete next.model.skirtPhysics;
        }
        next.model.physics = next.model.physics.filter((physics) => physics.inputParameterId !== operation.id && physics.outputParameterId !== operation.id);
        next.model.behaviors = next.model.behaviors.flatMap((behavior) => {
          const tracks = behavior.tracks.filter((track) => track.target.kind !== "parameter" || track.target.id !== operation.id);
          return tracks.length > 0 ? [{ ...behavior, tracks }] : [];
        });
      }
      continue;
    }
    if (operation.op === "upsert-deformer") {
      upsertById(next.model.deformers, operation.deformer);
      continue;
    }
    if (operation.op === "remove-deformer") {
      requireExisting(next.model.deformers, operation.id, "变形器");
      const removedIds = operation.cascade ? descendantDeformerIds(next.model.deformers, operation.id) : new Set([operation.id]);
      const children = next.model.deformers.filter((deformer) => deformer.parentId && removedIds.has(deformer.parentId) && !removedIds.has(deformer.id));
      const bindings = next.model.bindings.filter((binding) => binding.target.kind === "deformer" && removedIds.has(binding.target.id));
      const attachedLayers = next.layers.filter((layer) => layer.deformerId && removedIds.has(layer.deformerId));
      if (!operation.cascade && (children.length > 0 || bindings.length > 0 || attachedLayers.length > 0)) {
        throw new Error(`变形器 ${operation.id} 仍有子变形器、绑定或图层引用；如需清理整条依赖链，请显式设置 cascade。`);
      }
      next.model.deformers = next.model.deformers.filter((deformer) => !removedIds.has(deformer.id));
      next.model.bindings = next.model.bindings.filter((binding) => binding.target.kind !== "deformer" || !removedIds.has(binding.target.id));
      for (const layer of next.layers) if (layer.deformerId && removedIds.has(layer.deformerId)) delete layer.deformerId;
      continue;
    }
    if (operation.op === "set-part-physics") {
      if (operation.rig) next.model.partPhysics = clone(operation.rig);
      else delete next.model.partPhysics;
      continue;
    }
    if (operation.op === "set-skirt-physics") {
      if (operation.rig) next.model.skirtPhysics = clone(operation.rig);
      else delete next.model.skirtPhysics;
      continue;
    }
    if (operation.op === "set-capture-rig") {
      if (operation.rig) next.model.captureRig = clone(operation.rig);
      else delete next.model.captureRig;
      continue;
    }
    if (operation.op === "set-rigid-regions") {
      const layer = requireExisting(next.layers, operation.layerId, "图层");
      if (layer.locked) throw new Error("图层已锁定：" + layer.id);
      layer.rigidRegions = rigidRegionsSchema.parse(operation.regions);
      continue;
    }
    if (operation.op === "set-hair-gravity" || operation.op === "set-flexible-parts") {
      const layer = requireExisting(next.layers, operation.layerId, "图层");
      if (layer.locked) throw new Error("图层已锁定：" + layer.id);
      if (operation.op === "set-hair-gravity") {
        if (!defaultHairGravity(layer)) throw new Error("头发重力只用于头发；其它图层请设置柔性部件。");
        layer.hairGravity = operation.strength;
        continue;
      }
      const parts = operation.parts.map(p => flexiblePartSchema.parse(p) as typeof p);
      const managed = new Set(layer.flexibleParts?.filter(p => p.inertiaDegrees !== 0).map(p => p.id));
      for (const id of managed) {
        if (parts.some(p => p.id === id && p.inertiaDegrees !== 0)) continue;
        next.model.physics = next.model.physics.filter(g => g.id !== flexSpring(id));
        next.model.parameters = next.model.parameters.filter(p => p.id !== flexOutput(id));
      }
      for (const part of parts) {
        if (!part.inertiaDegrees) continue;
        const id = flexOutput(part.id);
        const driver = next.model.parameters.find(p => p.semantic === part.driver);
        if (!driver || driver.default !== 0 || driver.min !== -1 || driver.max !== 1) throw new Error("柔性驱动需要 -1 至 1 的中立参数：" + part.driver);
        if (!managed.has(part.id) && (next.model.parameters.some(p => p.id === id) || next.model.physics.some(g => g.id === flexSpring(part.id))))
          throw new Error("柔性部件参数已被占用：" + id);
        upsertById<ModelParameter>(next.model.parameters, { id, name: part.id + " Follow", group: "Flex", kind: "continuous", min: -1, default: 0, max: 1 });
        upsertById(next.model.physics, { id: flexSpring(part.id), name: part.id, inputParameterId: driver.id,
          outputParameterId: id, inputScale: 1, outputScale: 1, response: part.response, damping: part.damping });
      }
      layer.flexibleParts = parts;
      for (const axis of prepareFlex({ ...layer }, next.canvas).axes) {
        const {part}=axis;
        const {width,height}=next.canvas;
        const length=Math.hypot((part.tip.x-part.root.x)*width,(part.tip.y-part.root.y)*height);
        if (!axis.weights.some((w,i) => {
          const p=layer.mesh.points[i]!, dx=(p.x-part.root.x)*width, dy=(p.y-part.root.y)*height;
          const sample=axis.spine?.samples[i],lengths=axis.spine?.lengths;
          const free=sample&&lengths?
            lengths[sample.segment]!*(1-sample.t)+lengths[sample.segment+1]!*sample.t>part.hold:
            part.mode==="hinge" ? Math.hypot(dx,dy)>1e-5 : dx*axis.x+dy*axis.y>length*part.hold;
          return free && w>0 && (layer.mesh.influences?.pin?.[i] ?? 0)<1;
        })) throw new Error("柔性轴没有覆盖可移动顶点：" + part.id);
      }
      continue;
    }
    if (operation.op === "set-layer-head-pose") {
      const layer = next.layers.find((candidate) => candidate.id === operation.layerId);
      if (!layer) throw new Error(`图层不存在：${operation.layerId}`);
      if (operation.mode === "keyforms") layer.headPoseMode = "keyforms";
      else delete layer.headPoseMode;
      continue;
    }
    if (operation.op === "set-layer-deformer") {
      const layer = requireExisting(next.layers, operation.layerId, "图层");
      if (operation.deformerId !== null) requireExisting(next.model.deformers, operation.deformerId, "变形器");
      if (operation.deformerId === null) delete layer.deformerId;
      else layer.deformerId = operation.deformerId;
      continue;
    }
    if (operation.op === "move-layer") {
      moveLayer(next, operation);
      continue;
    }
    if (operation.op === "upsert-binding") {
      upsertById(next.model.bindings, operation.binding);
      continue;
    }
    if (operation.op === "remove-binding") {
      requireExisting(next.model.bindings, operation.id, "绑定");
      next.model.bindings = next.model.bindings.filter((binding) => binding.id !== operation.id);
      continue;
    }
    if (operation.op === "upsert-expression") {
      upsertById(next.model.expressions, operation.expression);
      continue;
    }
    if (operation.op === "remove-expression") {
      requireExisting(next.model.expressions, operation.id, "表情");
      const dependent = next.model.behaviors.some((behavior) => behavior.tracks.some((track) => track.target.kind === "expression" && track.target.id === operation.id));
      if (dependent && !operation.cascade) throw new Error(`表情 ${operation.id} 仍被行为引用；如需同时移除行为轨道，请显式设置 cascade。`);
      next.model.expressions = next.model.expressions.filter((expression) => expression.id !== operation.id);
      if (operation.cascade) next.model.behaviors = next.model.behaviors.flatMap((behavior) => {
        const tracks = behavior.tracks.filter((track) => track.target.kind !== "expression" || track.target.id !== operation.id);
        return tracks.length > 0 ? [{ ...behavior, tracks }] : [];
      });
      continue;
    }
    if (operation.op === "upsert-physics") {
      upsertById(next.model.physics, operation.physics);
      continue;
    }
    if (operation.op === "remove-physics") {
      requireExisting(next.model.physics, operation.id, "物理组");
      next.model.physics = next.model.physics.filter((physics) => physics.id !== operation.id);
      continue;
    }
    if (operation.op === "upsert-behavior") {
      upsertById(next.model.behaviors, operation.behavior);
      continue;
    }
    if (operation.op === "remove-behavior") {
      requireExisting(next.model.behaviors, operation.id, "行为");
      next.model.behaviors = next.model.behaviors.filter((behavior) => behavior.id !== operation.id);
    }
  }
  return parsePuppetLoomProject(next);
}

function previewId(value: string): string {
  const normalized = value.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return normalized || "preview";
}

function bindingPreviews(binding: ModelBinding, prefix: string): AuthoringPreview[] {
  return binding.keyforms.map((keyform, index) => ({
    id: previewId(`${prefix}-${binding.id}-${index + 1}`),
    label: `${binding.id} · ${keyform.values.join(", ")}`,
    parameters: Object.fromEntries(binding.parameterIds.map((id, axis) => [id, keyform.values[axis]!]))
  }));
}

function validatePreviews(previews: AuthoringPreview[], projects: PuppetLoomProject[]): AuthoringPreview[] {
  const parameters = new Map(projects.flatMap((project) => project.model.parameters).map((parameter) => [parameter.id, parameter]));
  const expressions = new Set(projects.flatMap((project) => project.model.expressions.map((expression) => expression.id)));
  const behaviors = new Set(projects.flatMap((project) => project.model.behaviors.map((behavior) => behavior.id)));
  const ids = new Set<string>();
  for (const preview of previews) {
    if (ids.has(preview.id)) throw new Error(`预览 ID 重复：${preview.id}`);
    ids.add(preview.id);
    for (const [id, value] of Object.entries(preview.parameters ?? {})) {
      const parameter = parameters.get(id);
      if (!parameter) throw new Error(`预览 ${preview.id} 引用了不存在的参数：${id}`);
      if (value < parameter.min || value > parameter.max) throw new Error(`预览 ${preview.id} 的参数 ${id} 超出 ${parameter.min}..${parameter.max}。`);
    }
    for (const id of Object.keys(preview.expressions ?? {})) if (!expressions.has(id)) throw new Error(`预览 ${preview.id} 引用了不存在的表情：${id}`);
    if (preview.behavior && !behaviors.has(preview.behavior.id)) throw new Error(`预览 ${preview.id} 引用了不存在的行为：${preview.behavior.id}`);
  }
  return previews;
}

function bindingFromOperation(operation: AuthoringOperation, before: PuppetLoomProject): ModelBinding | undefined {
  if (operation.op === "insert-binding-key") return before.model.bindings.find((binding) => binding.id === operation.bindingId);
  if (operation.op === "upsert-binding") return operation.binding;
  if (operation.op === "remove-binding") return before.model.bindings.find((binding) => binding.id === operation.id);
  return undefined;
}

function expressionFromOperation(operation: AuthoringOperation, before: PuppetLoomProject): ModelExpression | undefined {
  if (operation.op === "upsert-expression") return operation.expression;
  if (operation.op === "remove-expression") return before.model.expressions.find((expression) => expression.id === operation.id);
  return undefined;
}

function physicsFromOperation(operation: AuthoringOperation, before: PuppetLoomProject): ModelPhysics | undefined {
  if (operation.op === "upsert-physics") return operation.physics;
  if (operation.op === "remove-physics") return before.model.physics.find((physics) => physics.id === operation.id);
  return undefined;
}

function behaviorFromOperation(operation: AuthoringOperation, before: PuppetLoomProject): ModelBehavior | undefined {
  if (operation.op === "upsert-behavior") return operation.behavior;
  if (operation.op === "remove-behavior") return before.model.behaviors.find((behavior) => behavior.id === operation.id);
  return undefined;
}

export function buildAuthoringAudit(patch: AuthoringPatch, before: PuppetLoomProject, after: PuppetLoomProject): AuthoringAudit {
  before = parsePuppetLoomProject(before);
  after = parsePuppetLoomProject(after);
  const explicit = patch.previews ?? [];
  const inferred = explicit.length > 0 ? [] : patch.operations.flatMap((operation, index) => {
    if (operation.op === "set-rigid-regions" || operation.op === "set-flexible-parts" || operation.op === "set-hair-gravity") {
      const layer = after.layers.find(l => l.id === operation.layerId)!;
      const axes = new Set<string>([layer.parentGroup === "body" ? "body-roll" : "head-roll"]);
      for (const part of layer.flexibleParts ?? []) axes.add(part.driver);
      return after.model.parameters.filter(p => p.semantic && axes.has(p.semantic)).flatMap(p =>
        [-1, 1].map((value,j) => ({
          id: previewId("flex-" + index + "-" + p.id + "-" + j), label: layer.sourceName + " " + p.name + " " + value,
          parameters: { [p.id]: value, ...Object.fromEntries((layer.flexibleParts ?? []).filter(part => part.inertiaDegrees && p.semantic === part.driver).map(part => [flexOutput(part.id), 0])) }
        })));
    }
    if (operation.op === "transform-keyform") {
      const binding = after.model.bindings.find((candidate) => candidate.id === operation.bindingId)!;
      return [{ id: previewId(`op-${index + 1}-${binding.id}`), label: `${binding.id} · ${operation.values.join(", ")}`, parameters: Object.fromEntries(binding.parameterIds.map((id, axis) => [id, operation.values[axis]!])) }];
    }
    const binding = bindingFromOperation(operation, before);
    if (binding) return bindingPreviews(binding, `op-${index + 1}`);
    const expression = expressionFromOperation(operation, before);
    if (expression) return [{ id: previewId(`op-${index + 1}-${expression.id}`), label: expression.name, expressions: { [expression.id]: 1 } }];
    const physics = physicsFromOperation(operation, before);
    if (physics) {
      const parameter = [...before.model.parameters, ...after.model.parameters].find((candidate) => candidate.id === physics.inputParameterId);
      return parameter ? [parameter.min, parameter.max].map((value, previewIndex) => ({
        id: previewId(`op-${index + 1}-${physics.id}-${previewIndex + 1}`),
        label: `${physics.name} · ${physics.inputParameterId} ${value}`,
        parameters: { [physics.inputParameterId]: value },
        settleSeconds: Math.min(5, Math.max(0.5, 6 / physics.response))
      })) : [];
    }
    const behavior = behaviorFromOperation(operation, before);
    if (behavior) {
      const times = [...new Set(behavior.tracks.flatMap((track) => track.keyframes.map((keyframe) => keyframe.time)))].slice(0, 12);
      return times.map((time, previewIndex) => ({
        id: previewId(`op-${index + 1}-${behavior.id}-${previewIndex + 1}`),
        label: `${behavior.name} · ${time.toFixed(2)}s`,
        behavior: { id: behavior.id, timeSeconds: time }
      }));
    }
    return [];
  });
  const deduplicated = [...explicit, ...inferred].filter((preview, index, all) => all.findIndex((candidate) => JSON.stringify({
    parameters: candidate.parameters,
    expressions: candidate.expressions,
    behavior: candidate.behavior,
    settleSeconds: candidate.settleSeconds
  }) === JSON.stringify({
    parameters: preview.parameters,
    expressions: preview.expressions,
    behavior: preview.behavior,
    settleSeconds: preview.settleSeconds
  })) === index).slice(0, 12);
  const changes: NonNullable<AuthoringAudit["changes"]> = [];
  const content = (value: unknown) => JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
  if (content(before.model.captureRig)!==content(after.model.captureRig)) {
    changes.push({collection:"captureRig",id:"captureRig",
      kind:!before.model.captureRig ? "added" : !after.model.captureRig ? "removed" : "updated",
      fields:(["chains","responses","hems","travel"] as const).filter(k=>content(before.model.captureRig?.[k])!==content(after.model.captureRig?.[k]))});
  }
  if (content(before.model.partPhysics) !== content(after.model.partPhysics)) {
    changes.push({ collection: "partPhysics", id: "partPhysics",
      kind: !before.model.partPhysics ? "added" : !after.model.partPhysics ? "removed" : "updated",
      fields: (["responses","contacts","attachments","layers"] as const).filter(k => content(before.model.partPhysics?.[k]) !== content(after.model.partPhysics?.[k])) });
  }
  if (content(before.model.skirtPhysics) !== content(after.model.skirtPhysics)) {
    changes.push({ collection: "skirtPhysics", id: "skirtPhysics",
      kind: !before.model.skirtPhysics ? "added" : !after.model.skirtPhysics ? "removed" : "updated",
      fields: (["inputs","outputs","frequency","damping"] as const).filter(k => content(before.model.skirtPhysics?.[k]) !== content(after.model.skirtPhysics?.[k])) });
  }
  for (const collection of ["parameters", "deformers", "bindings", "expressions", "physics", "behaviors", "layers"] as const) {
    const oldValues = collection === "layers" ? before.layers : before.model[collection];
    const newValues = collection === "layers" ? after.layers : after.model[collection];
    const previous = new Map(oldValues.map((value) => [value.id, value as unknown as Record<string, unknown>]));
    const current = new Map(newValues.map((value) => [value.id, value as unknown as Record<string, unknown>]));
    for (const id of new Set([...previous.keys(), ...current.keys()])) {
      const oldValue = previous.get(id), newValue = current.get(id);
      const fields = [...new Set([...Object.keys(oldValue ?? {}), ...Object.keys(newValue ?? {})])]
        .filter((field) => content(oldValue?.[field]) !== content(newValue?.[field])).sort();
      if (fields.length) changes.push({ collection, id, kind: !oldValue ? "added" : !newValue ? "removed" : "updated", fields });
    }
  }
  return { version: 1, operations: clone(patch.operations), previews: validatePreviews(deduplicated, [before, after]), changes };
}

export function authoringLayerOverrides(before: PuppetLoomProject, after: PuppetLoomProject): Record<string, LayerCalibrationOverride> {
  return Object.fromEntries(after.layers.flatMap((layer) => {
    const previous = before.layers.find((candidate) => candidate.id === layer.id);
    if (!previous) return [];
    const override: LayerCalibrationOverride = {};
    if (previous.deformerId !== layer.deformerId) override.deformerId = layer.deformerId ?? null;
    if (JSON.stringify(previous.flexibleParts) !== JSON.stringify(layer.flexibleParts)) override.flexibleParts = layer.flexibleParts ?? [];
    if (JSON.stringify(previous.rigidRegions) !== JSON.stringify(layer.rigidRegions)) override.rigidRegions = layer.rigidRegions ?? [];
    if (previous.hairGravity !== layer.hairGravity) override.hairGravity = layer.hairGravity ?? 0;
    if (previous.headPoseMode !== layer.headPoseMode) override.headPoseMode = layer.headPoseMode ?? null;
    if (previous.order !== layer.order) override.order = layer.order;
    return Object.keys(override).length > 0 ? [[layer.id, override]] : [];
  }));
}

export function authoringSummary(project: PuppetLoomProject, revision: number): {
  project: string;
  revision: number;
  parameters: ModelParameter[];
  deformers: ModelDeformer[];
  bindings: ModelBinding[];
  expressions: ModelExpression[];
  physics: PuppetLoomProject["model"]["physics"];
  behaviors: PuppetLoomProject["model"]["behaviors"];
  captureRig?: PuppetLoomProject["model"]["captureRig"];
  skirtPhysics?: PuppetLoomProject["model"]["skirtPhysics"];
  partPhysics?: PuppetLoomProject["model"]["partPhysics"];
  flexibleLayers: Array<{ layerId: string; hairGravity: number; parts: NonNullable<PuppetLoomProject["layers"][number]["flexibleParts"]> }>;
  layerAttachments: Array<{ layerId: string; deformerId: string }>;
  layerOrder: Array<{ layerId: string; role: string; order: number }>;
} {
  return {
    project: project.name,
    revision,
    parameters: project.model.parameters,
    deformers: project.model.deformers,
    bindings: project.model.bindings,
    expressions: project.model.expressions,
    physics: project.model.physics,
    behaviors: project.model.behaviors,
    ...(project.model.captureRig ? { captureRig: project.model.captureRig } : {}),
    ...(project.model.skirtPhysics ? { skirtPhysics: project.model.skirtPhysics } : {}),
    ...(project.model.partPhysics ? { partPhysics: project.model.partPhysics } : {}),
    flexibleLayers: project.layers.filter(l => l.hairGravity !== undefined || l.flexibleParts?.length)
      .map(l => ({ layerId: l.id, hairGravity: l.hairGravity ?? 0, parts: l.flexibleParts ?? [] })),
    layerAttachments: project.layers.flatMap((layer) => layer.deformerId ? [{ layerId: layer.id, deformerId: layer.deformerId }] : []),
    layerOrder: project.layers.map((layer) => ({ layerId: layer.id, role: layer.role, order: layer.order })).sort((left, right) => left.order - right.order)
  };
}
