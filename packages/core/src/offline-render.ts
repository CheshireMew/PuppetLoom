import sharp from "sharp";
import { captureDrawPasses } from "./capture-rig.js";
import { join, resolve } from "node:path";
import { deformedPoints } from "./deform.js";
import { authoredLayersInRenderOrder, authoredOpacityFor, featureGatedMotionState, normalizedBlendMode, type SupportedBlendMode } from "./render-contract.js";
import type { ImportedPsd, PixelBuffer } from "./psd.js";
import type { LayerBinding, MotionState, Point, PuppetLoomProject, Rect } from "./types.js";

type Fragment = (index: number, r: number, g: number, b: number, alpha: number, mode: SupportedBlendMode) => void;
interface RenderProbe {
  rect: Rect;
  begin: (id: string, opacity: number) => Fragment;
}

interface RasterPoint extends Point {
  u: number;
  v: number;
}

function edge(a: Point, b: Point, point: Point): number {
  return (point.x - a.x) * (b.y - a.y) - (point.y - a.y) * (b.x - a.x);
}

function blend(target: Uint8ClampedArray, index: number, red: number, green: number, blue: number, alphaByte: number, mode: SupportedBlendMode): void {
  const sourceAlpha = alphaByte / 255;
  const targetAlpha = (target[index + 3] ?? 0) / 255;
  const outputAlpha = sourceAlpha + targetAlpha * (1 - sourceAlpha);
  if (outputAlpha <= 0) return;
  for (let channel = 0; channel < 3; channel += 1) {
    const source = ([red, green, blue][channel] ?? 0) / 255 * sourceAlpha;
    const destination = (target[index + channel] ?? 0) / 255 * targetAlpha;
    let output: number;
    if (mode === "multiply") output = source * destination + destination * (1 - sourceAlpha);
    else if (mode === "screen") output = source + destination * (1 - source);
    else if (mode === "add") output = Math.min(1, source + destination);
    else if (mode === "darken") output = Math.min(source, destination);
    else if (mode === "lighten") output = Math.max(source, destination);
    else output = source + destination * (1 - sourceAlpha);
    target[index + channel] = Math.round(Math.max(0, Math.min(1, output / outputAlpha)) * 255);
  }
  target[index + 3] = Math.round(outputAlpha * 255);
}

function sample(source: PixelBuffer, u: number, v: number): [number, number, number, number] {
  const sourceX = Math.max(0, Math.min(source.width - 1, u * (source.width - 1)));
  const sourceY = Math.max(0, Math.min(source.height - 1, v * (source.height - 1)));
  const left = Math.floor(sourceX); const right = Math.min(source.width - 1, left + 1);
  const top = Math.floor(sourceY); const bottom = Math.min(source.height - 1, top + 1);
  const fractionX = sourceX - left; const fractionY = sourceY - top;
  const channel = (offset: number): number => {
    const topValue = (source.data[(top * source.width + left) * 4 + offset] ?? 0) * (1 - fractionX)
      + (source.data[(top * source.width + right) * 4 + offset] ?? 0) * fractionX;
    const bottomValue = (source.data[(bottom * source.width + left) * 4 + offset] ?? 0) * (1 - fractionX)
      + (source.data[(bottom * source.width + right) * 4 + offset] ?? 0) * fractionX;
    return topValue * (1 - fractionY) + bottomValue * fractionY;
  };
  return [channel(0), channel(1), channel(2), channel(3)];
}

function rasterTriangle(
  output: PixelBuffer,
  source: PixelBuffer,
  triangle: [RasterPoint, RasterPoint, RasterPoint],
  opacity: number,
  clipMask: Uint8Array | undefined,
  blendMode: SupportedBlendMode,
  maskOutput?: Uint8Array,
  coverage?: Uint8Array,
  fragment?: Fragment
): void {
  const [a, b, c] = triangle;
  const area = edge(a, b, c);
  if (Math.abs(area) < 1e-8) return;
  const minX = Math.max(0, Math.floor(Math.min(a.x, b.x, c.x)));
  const maxX = Math.min(output.width - 1, Math.ceil(Math.max(a.x, b.x, c.x)));
  const minY = Math.max(0, Math.floor(Math.min(a.y, b.y, c.y)));
  const maxY = Math.min(output.height - 1, Math.ceil(Math.max(a.y, b.y, c.y)));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const pixelIndex = y * output.width + x;
      if (clipMask && clipMask[pixelIndex] !== 1) continue;
      const point = { x: x + 0.5, y: y + 0.5 };
      const wa = edge(b, c, point) / area;
      const wb = edge(c, a, point) / area;
      const wc = 1 - wa - wb;
      if (wa < -1e-5 || wb < -1e-5 || wc < -1e-5) continue;
      if (coverage?.[pixelIndex] === 1) continue;
      if (coverage) coverage[pixelIndex] = 1;
      const u = Math.max(0, Math.min(1, a.u * wa + b.u * wb + c.u * wc));
      const v = Math.max(0, Math.min(1, a.v * wa + b.v * wb + c.v * wc));
      const [red, green, blue, sampledAlpha] = sample(source, u, v);
      if (maskOutput) {
        if (sampledAlpha / 255 > 0.01) maskOutput[pixelIndex] = 1;
        continue;
      }
      const alpha = Math.round(sampledAlpha * opacity);
      if (alpha <= 0) continue;
      fragment?.(pixelIndex, red, green, blue, alpha, blendMode);
      blend(output.data, pixelIndex * 4, red, green, blue, alpha, blendMode);
    }
  }
}

// Subpixel coverage for small, articulated features. Restrict the supersampled
// buffer to the local mouth or hand and clip teeth/tongue at the same scale.
function drawDetailLayer(output: PixelBuffer, vertices: RasterPoint[], indices: number[], source: PixelBuffer,
  opacity: number, mode: SupportedBlendMode, mask?: { points: RasterPoint[]; indices: number[]; source: PixelBuffer },
  fragment?: Fragment): boolean {
  const scale = 4;
  let left = output.width, top = output.height, right = 0, bottom = 0;
  for (const p of vertices) {
    left = Math.min(left, Math.floor(p.x)); top = Math.min(top, Math.floor(p.y));
    right = Math.max(right, Math.ceil(p.x)); bottom = Math.max(bottom, Math.ceil(p.y));
  }
  left = Math.max(0, left); top = Math.max(0, top);
  const width = (Math.min(output.width, right) - left) * scale;
  const height = (Math.min(output.height, bottom) - top) * scale;
  if (width <= 0 || height <= 0) return true;
  if (width * height > 4_000_000) return false;
  const buffer = { width, height, data: new Uint8ClampedArray(width * height * 4) };
  const clip = mask ? new Uint8Array(width * height) : undefined;
  const draw = (points: RasterPoint[], triangles: number[], texture: PixelBuffer, stencil: boolean) => {
    const local = points.map(p => ({ ...p, x: (p.x - left) * scale, y: (p.y - top) * scale }));
    const coverage = new Uint8Array(width * height);
    for (let i = 0; i < triangles.length; i += 3) {
      rasterTriangle(buffer, texture, [local[triangles[i]!]!, local[triangles[i+1]!]!, local[triangles[i+2]!]!],
        1, stencil ? undefined : clip, "normal", stencil ? clip : undefined, coverage);
    }
  };
  if (mask) draw(mask.points, mask.indices, mask.source, true);
  draw(vertices, indices, source, false);
  for (let y = 0; y < height; y += scale) for (let x = 0; x < width; x += scale) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let j = y; j < y + scale; j++) for (let i = x; i < x + scale; i++) {
      const p = (j * width + i) * 4, alpha = buffer.data[p + 3]!;
      a += alpha; r += alpha * buffer.data[p]!; g += alpha * buffer.data[p + 1]!; b += alpha * buffer.data[p + 2]!;
    }
    if (a > 0) {
      const index = (top + y / scale) * output.width + left + x / scale;
      const alpha = opacity * a / (scale * scale);
      fragment?.(index, r / a, g / a, b / a, alpha, mode);
      blend(output.data, index * 4, r / a, g / a, b / a, alpha, mode);
    }
  }
  return true;
}

export function renderProjectPoseWithSources(project: PuppetLoomProject, sources: Map<string, PixelBuffer>, state: MotionState, width: number, height: number): PixelBuffer {
  return rasterPose(project, sources, state, width, height);
}

function rasterPose(project: PuppetLoomProject, sources: Map<string, PixelBuffer>, state: MotionState, width: number, height: number, probe?: RenderProbe): PixelBuffer {
  const renderState = featureGatedMotionState(project, state);
  const output: PixelBuffer = { width, height, data: new Uint8ClampedArray(width * height * 4) };
  const scale = probe ? 1 : Math.min(width / project.canvas.width, height / project.canvas.height);
  const drawnWidth = project.canvas.width * scale;
  const drawnHeight = project.canvas.height * scale;
  const offsetX = probe ? -probe.rect.x : (width - drawnWidth) * 0.5;
  const offsetY = probe ? -probe.rect.y : (height - drawnHeight) * 0.5;
  const toPixel = (point: Point): Point => ({ x: offsetX + point.x * project.canvas.width * scale, y: offsetY + point.y * project.canvas.height * scale });
  const clipMasks = new Map<string, Uint8Array>();
  const maskFor = (layerId: string): Uint8Array | undefined => {
    const existing = clipMasks.get(layerId);
    if (existing) return existing;
    const layer = project.layers.find((candidate) => candidate.id === layerId);
    const source = sources.get(layerId);
    if (!layer || !source) return undefined;
    const mask = new Uint8Array(width * height);
    const points = deformedPoints(project, layer, renderState);
    for (let index = 0; index < layer.mesh.triangles.length; index += 3) {
      const indices = layer.mesh.triangles.slice(index, index + 3);
      if (indices.length !== 3) continue;
      const raster = indices.map((pointIndex) => ({ ...toPixel(points[pointIndex]!), u: layer.mesh.uvs[pointIndex]!.x, v: layer.mesh.uvs[pointIndex]!.y })) as [RasterPoint, RasterPoint, RasterPoint];
      rasterTriangle(output, source, raster, 1, undefined, "normal", mask);
    }
    clipMasks.set(layerId, mask);
    return mask;
  };
  const entries = authoredLayersInRenderOrder(project, renderState).map(layer=>({layer}));
  const geometry=(l:LayerBinding)=>deformedPoints(project,l,renderState);
  const alpha=(l:LayerBinding)=>authoredOpacityFor(project,l,renderState);
  for (const {entry:{layer},ranges,points:posed,opacity:visibility} of captureDrawPasses(project,renderState,entries,geometry,alpha)) {
    const source = sources.get(layer.id);
    const opacity = visibility ?? alpha(layer);
    const fragment = probe?.begin(layer.id, opacity);
    if (!source || opacity <= 0) continue;
    const points = posed ?? geometry(layer);
    if ((layer.mouthPart && layer.mouthPart !== "rest") || (posed && layer.role === "hand")) {
      const raster = (vertices: Point[], uvs: Point[]) => vertices.map((p, i) => ({ ...toPixel(p), u: uvs[i]!.x, v: uvs[i]!.y }));
      const mask = layer.clipLayerId ? project.layers.find(l => l.id === layer.clipLayerId) : undefined;
      const texture = mask && sources.get(mask.id);
      const indices = ranges ? ranges.flatMap(r => layer.mesh.triangles.slice(r.start,r.start+r.count)) : layer.mesh.triangles;
      if (drawDetailLayer(output, raster(points, layer.mesh.uvs), indices, source, opacity,
        normalizedBlendMode(layer.blendMode), mask && texture ? { points: raster(deformedPoints(project, mask, renderState), mask.mesh.uvs),
          indices: mask.mesh.triangles, source: texture } : undefined, fragment)) continue;
    }
    const clip = layer.clipLayerId ? maskFor(layer.clipLayerId) : undefined;
    const coverage = new Uint8Array(width * height);
    for (const {start,count} of ranges ?? [{start:0,count:layer.mesh.triangles.length}])
    for (let index = start; index < start+count; index += 3) {
      const ia = layer.mesh.triangles[index];
      const ib = layer.mesh.triangles[index + 1];
      const ic = layer.mesh.triangles[index + 2];
      if (ia === undefined || ib === undefined || ic === undefined) continue;
      const pa = points[ia]; const pb = points[ib]; const pc = points[ic];
      const ua = layer.mesh.uvs[ia]; const ub = layer.mesh.uvs[ib]; const uc = layer.mesh.uvs[ic];
      if (!pa || !pb || !pc || !ua || !ub || !uc) continue;
      const a = { ...toPixel(pa), u: ua.x, v: ua.y };
      const b = { ...toPixel(pb), u: ub.x, v: ub.y };
      const c = { ...toPixel(pc), u: uc.x, v: uc.y };
      rasterTriangle(output, source, [a, b, c], opacity, clip, normalizedBlendMode(layer.blendMode), undefined, coverage, fragment);
    }
  }
  return output;
}

/** Attribute occlusion after UV sampling, per-pass clipping and transparency.
 * Omitting a draw leaves the clip masks, joint transforms and layer order intact. */
export function measureLayerVisibility(project: PuppetLoomProject, sources: Map<string, PixelBuffer>,
  state: MotionState, layerId: string, rect: Rect) {
  const { x, y, width, height } = rect;
  if (![x,y,width,height].every(Number.isSafeInteger) || x < 0 || y < 0 || width < 1 || height < 1 ||
    x + width > project.canvas.width || y + height > project.canvas.height) throw new Error("选区必须位于原画布内，单位为整数像素。");
  if (!project.layers.some(l => l.id === layerId) || !sources.has(layerId)) throw new Error("找不到目标图层或纹理。");
  const make = () => ({ width, height, data:new Uint8ClampedArray(width*height*4) });
  const isolated = make(), without = make();
  const remaining = new Float32Array(width*height);
  const blocked = new Map<string,number>();
  const blendModes = new Set<SupportedBlendMode>();
  let passes = 0, opacity = 0;
  const composite = rasterPose(project, sources, state, width, height, {
    rect,
    begin(id, alpha) {
      if (id === layerId) {
        passes++;
        opacity = Math.max(opacity, alpha);
      }
      return (i,r,g,b,byte,mode) => {
        const a = byte / 255;
        if (id === layerId) {
          blend(isolated.data, i*4, r,g,b,byte,"normal");
          remaining[i] = a + remaining[i]! * (1-a);
        } else {
          blend(without.data, i*4, r,g,b,byte,mode);
          if (remaining[i]! > 0) {
            const loss = remaining[i]! * a;
            blocked.set(id, (blocked.get(id) ?? 0) + loss);
            remaining[i] = remaining[i]! - loss;
          }
        }
        if (mode !== "normal") blendModes.add(mode);
      };
    }
  });
  const visible = remaining.reduce((s,v) => s+v,0);
  const coveredBy = [...blocked].map(([layer,alphaPixels]) => ({layer,alphaPixels})).sort((a,b) => b.alphaPixels-a.alphaPixels);
  const painted = coveredBy.reduce((s,l) => s+l.alphaPixels, visible);
  return { isolated, without, composite, measurement: {
    layerId, rect, passes, opacity, paintedAlphaPixels: painted, visibleAlphaPixels: visible,
    visibleFraction: painted ? visible/painted : null, coveredBy, nonNormalBlendModes: [...blendModes],
    status: !passes ? "not-drawn" : !opacity ? "zero-opacity" : !painted ? "no-samples" :
      !visible ? "covered" : coveredBy.length ? "partial" : "exposed"
  } };
}

export async function visibilityStripPng({ isolated, without, composite }: ReturnType<typeof measureLayerVisibility>) {
  const { width, height } = isolated;
  return sharp({create: {width: width*3, height, channels:4, background:"#00000000"}}).composite(
    [isolated, composite, without].map((frame,i) => ({input: Buffer.from(frame.data), raw: { width, height, channels:4 as const }, left:i*width, top:0}))
  ).png().toBuffer();
}

export function renderProjectPose(project: PuppetLoomProject, imported: ImportedPsd, state: MotionState, width: number, height: number): PixelBuffer {
  return renderProjectPoseWithSources(project, new Map(imported.layers.map((layer) => [layer.id, layer.pixels])), state, width, height);
}

export async function renderProjectPosePng(project: PuppetLoomProject, imported: ImportedPsd, state: MotionState, width: number, height: number): Promise<Buffer> {
  const pixels = renderProjectPose(project, imported, state, width, height);
  return sharp(Buffer.from(pixels.data), { raw: { width, height, channels: 4 } }).png().toBuffer();
}

export async function loadProjectTextureSources(projectDirectory: string, project: PuppetLoomProject): Promise<Map<string, PixelBuffer>> {
  const root = resolve(projectDirectory);
  const entries = await Promise.all(project.layers.map(async (layer) => {
    const image = await sharp(join(root, layer.texture)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return [layer.id, { width: image.info.width, height: image.info.height, data: new Uint8ClampedArray(image.data) }] as const;
  }));
  return new Map(entries);
}

export async function renderProjectDirectoryPose(
  projectDirectory: string,
  project: PuppetLoomProject,
  state: MotionState,
  width: number,
  height: number
): Promise<PixelBuffer> {
  return renderProjectPoseWithSources(project, await loadProjectTextureSources(projectDirectory, project), state, width, height);
}

export async function renderProjectDirectoryPosePng(
  projectDirectory: string,
  project: PuppetLoomProject,
  state: MotionState,
  width: number,
  height: number
): Promise<Buffer> {
  const pixels = await renderProjectDirectoryPose(projectDirectory, project, state, width, height);
  return sharp(Buffer.from(pixels.data), { raw: { width, height, channels: 4 } }).png().toBuffer();
}
