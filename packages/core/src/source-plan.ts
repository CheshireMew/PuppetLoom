import { join } from "node:path";
import sharp from "sharp";
import { z } from "zod";
import type { ImportedPsd, ImportedLayer } from "./psd.js";
import type { Size } from "./types.js";

const pixel = z.number().int().nonnegative(), length = z.number().int().positive();
const region = z.tuple([pixel,pixel,length,length]);
const text = z.string().trim().min(1);
export const sourcePlanSchema = z.object({
  parts: z.array(z.object({
    id: text, action: text, attachment: text, reveal: text, role: text,
    side: z.enum(["left","right","center"]).optional(), name: text.optional(),
    required: z.boolean().default(true), region: region.optional(), targetPixels: z.tuple([length,length]).optional()
  }).strict()).min(1)
}).strict().refine(plan => new Set(plan.parts.map(p => p.id)).size === plan.parts.length, "拆件 ID 重复。");
export type SourcePlan = z.infer<typeof sourcePlanSchema>;
export type RepairScope = { previous: number; layerId: string; region: [number,number,number,number] };

export function validateRegion(rect: number[], canvas: Size) {
  const [x,y,w,h] = region.parse(rect);
  if (x+w > canvas.width || y+h > canvas.height) throw new Error("局部复核区域超出原画布。");
}

export function matchSourcePlan(plan: SourcePlan, psd: ImportedPsd) {
  const assignments = plan.parts.map(part => {
    const matches = psd.layers.filter(l => l.role === part.role && (!part.side || part.side === l.side) && (!part.name || part.name === l.sourceName));
    const layer = matches.length === 1 ? matches[0] : undefined;
    const rect = part.region;
    let width = 0, height = 0;
    if (layer) {
      const b = layer.bounds, [x,y,w,h] = rect ?? [b.x,b.y,b.width,b.height];
      let x0 = x+w, y0 = y+h, x1 = x-1, y1 = y-1;
      for (let j=Math.max(y,b.y); j<Math.min(y+h,b.y+b.height); j++)
        for (let i=Math.max(x,b.x); i<Math.min(x+w,b.x+b.width); i++) if (colorAt(layer,i,j)) {
          x0 = Math.min(x0,i); x1 = Math.max(x1,i); y0 = Math.min(y0,j); y1 = Math.max(y1,j);
        }
      width = Math.max(0,x1-x0+1); height = Math.max(0,y1-y0+1);
    }
    const scale = part.targetPixels && width && height ? Math.max(part.targetPixels[0]/width,part.targetPixels[1]/height) : null;
    return { ...part, layerIds: matches.map(l => l.id), availablePixels: [width,height], requiredScale: scale,
      status: !matches.length ? "missing" : !layer ? "ambiguous" : !width || !height ? "outside-region" : "matched" };
  });
  const used = new Set<string>();
  for (const a of assignments) if (a.status === "matched" && a.required) {
    const id = a.layerIds[0]!;
    if (used.has(id)) a.status = "shared-layer";
    used.add(id);
  }
  return assignments;
}

function colorAt(l: ImportedLayer, x: number, y: number) {
  const u = x - l.bounds.x, v = y - l.bounds.y;
  if (u<0 || v<0 || u>=l.pixels.width || v>=l.pixels.height) return 0;
  const i = 4*(v*l.pixels.width+u), p = l.pixels.data;
  return !p[i+3] ? 0 : p[i]! + 256*p[i+1]! + 65536*p[i+2]! + 16777216*p[i+3]!;
}

/** Opt-in local repair contract, including hidden extensions of overlapping imported layers. */
export function checkLocalRepair(before: ImportedPsd, after: ImportedPsd, scope: RepairScope) {
  validateRegion(scope.region, before.canvas);
  const [x,y,w,h] = scope.region;
  const findings: string[] = [];
  if (before.canvas.width !== after.canvas.width || before.canvas.height !== after.canvas.height ||
      before.layers.length !== after.layers.length) return ["局部修复改变了画布或图层数量。"];
  if (!before.layers.some(l => l.id === scope.layerId)) return ["上一版没有指定的修复图层。"];
  let changed = false;
  for (const [index,a] of before.layers.entries()) {
    const b = after.layers[index]!;
    if (a.id !== b.id || a.order !== b.order || a.blendMode !== b.blendMode || a.opacity !== b.opacity ||
        JSON.stringify(a.sourcePath) !== JSON.stringify(b.sourcePath)) {
      findings.push(a.id+" 图层身份、顺序或合成属性变化。");
      continue;
    }
    const right = Math.max(a.bounds.x+a.bounds.width,b.bounds.x+b.bounds.width);
    const bottom = Math.max(a.bounds.y+a.bounds.height,b.bounds.y+b.bounds.height);
    outer: for (let j=Math.min(a.bounds.y,b.bounds.y);j<bottom;j++) for (let i=Math.min(a.bounds.x,b.bounds.x);i<right;i++) {
      if (colorAt(a,i,j) === colorAt(b,i,j)) continue;
      if (scope.layerId !== a.id || i<x || i>=x+w || j<y || j>=y+h) {
        findings.push(a.id+" 在授权区域外发生变化 ("+i+","+j+")。");
        break outer;
      }
      changed = true;
    }
  }
  if (!changed) findings.push("指定图层的修复区域没有实际变化。");
  return findings;
}

export async function sourceBoard(psd: ImportedPsd, rect: number[], reference: string, composite: string, path: string, previous?: string, priorLayer?: ImportedLayer) {
  validateRegion(rect, psd.canvas);
  const [left,top,width,height] = region.parse(rect);
  const scale = Math.min(3, 320/width, 320/height);
  const w = Math.max(1,Math.round(width*scale)), h = Math.max(1,Math.round(height*scale));
  const tiles: Buffer[] = [], ids: string[] = [];
  const append = async (id: string, image: sharp.Sharp) => {
    ids.push(id);
    for (const background of ["#f8f8f8","#24242c"]) tiles.push(await image.clone().flatten({background}).resize(w,h,{fit:"fill"}).png().toBuffer());
  };
  const crop = {left,top,width,height};
  await append("reference", sharp(reference).extract(crop));
  if (previous) await append("previous", sharp(previous).extract(crop));
  await append("composite",sharp(composite).extract(crop));
  for (const layer of priorLayer ? [priorLayer,...psd.layers] : psd.layers) {
    const x = Math.max(left,layer.bounds.x), y = Math.max(top,layer.bounds.y);
    const dx = Math.min(left+width,layer.bounds.x+layer.bounds.width)-x;
    const dy = Math.min(top+height,layer.bounds.y+layer.bounds.height)-y;
    if (dx <= 0 || dy <= 0) continue;
    const pixels = layer.pixels;
    const fragment = await sharp(Buffer.from(pixels.data.buffer,pixels.data.byteOffset,pixels.data.byteLength),
      {raw:{width:pixels.width,height:pixels.height,channels:4}}).extract({left:x-layer.bounds.x,top:y-layer.bounds.y,width:dx,height:dy}).png().toBuffer();
    const png = await sharp({create:{width,height,channels:4,background:"#00000000"}})
      .composite([{ input:fragment,left:x-left,top:y-top }]).png().toBuffer();
    await append(layer === priorLayer ? "previous:"+layer.id : layer.id,sharp(png));
  }
  const output = join(path,"local-"+rect.join("-")+".png");
  await sharp({create:{width:w*2,height:h*ids.length,channels:3,background:"#ffffff"}})
    .composite(tiles.map((input,i) => ({ input,left:i%2*w,top:Math.floor(i/2)*h }))).png().toFile(output);
  return { output, rect, rows:ids };
}
