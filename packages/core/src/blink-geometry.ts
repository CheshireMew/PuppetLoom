import type { LayerBinding, Point, PuppetLoomProject } from "./types.js";

/** Geometry keyforms own closure. In layered texture rigs the aperture moves
 * across the pupil, with the upper lid covering more distance. */
export function blinkPoint(_project: PuppetLoomProject, layer: LayerBinding, base: Point, blink: number): Point {
  if (layer.blinkMode === "geometry" || !["eyeWhite", "iris", "eyelash"].includes(layer.role)) return base;
  if(layer.role==="iris"&&layer.clipLayerId)return base;
  const t = Math.max(0, Math.min(1, blink));
  const closing = t * t * (3 - 2 * t);
  const white=layer.role==="eyeWhite"?layer:_project.layers?.find(l=>
    l.role==="eyeWhite"&&l.side===layer.side&&l.visible!==false);
  if(white&&(layer.role==="eyeWhite"||layer.role==="eyelash")){
    const target=white.pivot.y+white.bounds.height*.12;
    return {x:base.x,y:base.y+(target-base.y)*closing*.86};
  }
  return { x: base.x, y: layer.pivot.y + (base.y - layer.pivot.y) * (1 - closing * 0.72) };
}
