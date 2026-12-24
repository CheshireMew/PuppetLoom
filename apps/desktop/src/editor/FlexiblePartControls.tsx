import { useState } from "react";
import type { FlexiblePart, LayerBinding, Point, Size } from "@puppetloom/core";

type Props = {
  layer: LayerBinding;
  canvas: Size;
  vertex: number | undefined;
  onChange: (parts: FlexiblePart[]) => void;
};

const drivers = { "head-yaw": "左右转头", "head-pitch": "抬头低头", "head-roll": "歪头", "body-sway": "身体横移", "body-pitch": "身体俯仰", "body-roll": "身体倾斜" };
const controls = [
  ["gravity", "重力", 0, 1, 0.01], ["hold", "固定段", 0, 0.95, 0.01],
  ["inertiaDegrees", "惯性角度", -60, 60, 0.5], ["maxDegrees", "角度上限", 1, 60, 1],
  ["response", "响应", 1, 30, 0.1], ["damping", "阻尼", 0.1, 2, 0.05]
] as const;

export function FlexiblePartControls({ layer, canvas, vertex, onChange }: Props) {
  const [root, setRoot] = useState<Point>();
  const [error, setError] = useState("");
  const point = vertex === undefined ? undefined : layer.mesh.points[vertex];
  const parts = layer.flexibleParts ?? [];
  const valid = point && point.x >= 0 && point.y >= 0 && point.x <= 1 && point.y <= 1;
  const dim = Math.max(canvas.width, canvas.height);
  function save(next: FlexiblePart[]) {
    try { onChange(next); setError(""); return true; }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); return false; }
  }
  function add() {
    if (!root || !point) return;
    const dx = (point.x-root.x)*canvas.width, dy = (point.y-root.y)*canvas.height;
    const head = layer.parentGroup === "head";
    const horizontal = Math.abs(dx) > Math.abs(dy);
    const driver = horizontal ? head ? "head-pitch" : "body-pitch" : head ? "head-yaw" : "body-sway";
    const part: FlexiblePart = {
      id: "axis-" + crypto.randomUUID(), root, tip: point, mode: "bend", driver, hold: 0.12, gravity: 0.65,
      inertiaDegrees: (horizontal ? Math.sign(dx) : -Math.sign(dy))*10, maxDegrees: 22, response: 9, damping: 0.76,
      radiusPixels: Math.max(2, Math.round(0.42 * Math.hypot(dx, dy)))
    };
    if (save([...parts.map(p=>p.radiusPixels ? p : {...p,radiusPixels:dim*2}), part])) setRoot(undefined);
  }
  return <section className="mesh-density">
    <h3>柔性部件</h3>
    <div className="order-row">
      <button disabled={layer.locked || !valid} onClick={() => setRoot(point)}>取选中点为根</button>
      <button disabled={layer.locked || !valid || !root || (root.x === point?.x && root.y === point?.y) || parts.length >= 24} onClick={add}>取末端并绑定</button>
    </div>
    {root && <small>根点 {Math.round(root.x*canvas.width)}, {Math.round(root.y*canvas.height)} px</small>}
    {error && <p role="alert">{error}</p>}
    {parts.map((part,index) => {
      const edit = (change: Partial<FlexiblePart>) => save(parts.map(p => p === part ? { ...p, ...change } : p));
      return <details key={part.id}>
        <summary>{index+1} · {part.mode === "bend" ? "柔性弯曲" : "刚性吊坠"} · {drivers[part.driver]}</summary>
        <div className="order-row">
          <button disabled={layer.locked || !valid} onClick={()=>edit({root:point!})}>更新根点</button>
          <button disabled={layer.locked || !valid} onClick={()=>edit({tip:point!})}>更新末端</button>
          {parts.length===1 && part.radiusPixels!==undefined && <button disabled={layer.locked} onClick={()=>{const {radiusPixels: _radius,...whole}=part;save([whole]);}}>作用整层</button>}
        </div>
        {part.mode==="bend"&&<div className="order-row">
          <button disabled={layer.locked || !valid || (part.path?.length??0)>=32}
            onClick={()=>edit({path:[...(part.path??[]),point!]})}>添加中间点</button>
          {!!part.path?.length&&<button disabled={layer.locked} onClick={()=>edit({
            path:part.path!.length===1?undefined:part.path!.slice(0,-1)
          })}>撤回第 {part.path.length} 点</button>}
        </div>}
        <label>形态<select disabled={layer.locked || !!part.path?.length} value={part.mode} onChange={e => edit({ mode: e.target.value as FlexiblePart["mode"] })}><option value="bend">柔性弯曲</option><option value="hinge">刚性吊坠</option></select></label>
        <label>驱动<select disabled={layer.locked} value={part.driver} onChange={e => edit({ driver: e.target.value as FlexiblePart["driver"] })}>{Object.entries(drivers).map(([k,v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        {controls.map(([key,label,min,max,step]) => key === "hold" && part.mode === "hinge" ? null :
          <label className="range-row" key={key}><span>{label}<output>{part[key].toFixed(2)}</output></span>
            <input type="range" disabled={layer.locked} min={min} max={max} step={step} value={part[key]} onChange={e => edit({ [key]: Number(e.target.value) })} /></label>)}
        <label className="range-row"><span>影响半径<output>{part.radiusPixels === undefined ? "整层" : part.radiusPixels + " px"}</output></span>
          <input type="range" disabled={layer.locked} min={1} max={dim*2} value={part.radiusPixels ?? dim*2} onChange={e => edit({ radiusPixels: Number(e.target.value) })} /></label>
        <button disabled={layer.locked} onClick={() => save(parts.filter(p => p !== part))}>解除这条绑定</button>
      </details>;
    })}
  </section>;
}
