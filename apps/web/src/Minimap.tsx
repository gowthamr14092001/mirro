import { useEffect, useRef, useState } from 'react';
import { boundsOf } from '@mirro/shared';
import type { Rect } from '@mirro/shared';
import type { Camera } from './camera.ts';
import { useSignal } from './store.ts';
import type { ObjectStore } from './store.ts';

const W = 176, H = 108;

/** The whole board in miniature. Click or drag to go somewhere. */
export function Minimap({ store, camera, onMove }: { store: ObjectStore; camera: Camera; onMove: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [area, setArea] = useState<Rect | null>(null);
  const v = useSignal(camera.view);
  useEffect(() => {
    let timer = 0;
    const draw = () => {
      timer = 0;
      const objects = store.order.value.map((id) => store.get(id)!).filter((o) => o.type !== 'connector');
      const b = boundsOf(objects);
      const ctx = canvas.current!.getContext('2d')!;
      const ratio = devicePixelRatio || 1;
      canvas.current!.width = W * ratio;
      canvas.current!.height = H * ratio;
      if (!b) { setArea(null); return; }
      const k = Math.min(W / (b.w * 1.1 + 200), H / (b.h * 1.1 + 200));
      const a = { x: b.x + b.w / 2 - W / k / 2, y: b.y + b.h / 2 - H / k / 2, w: W / k, h: H / k };
      ctx.setTransform(k * ratio, 0, 0, k * ratio, -a.x * k * ratio, -a.y * k * ratio);
      for (const o of objects) {
        ctx.fillStyle = o.type === 'frame' ? '#E3E9ED' : o.type === 'sticky' ? o.color ?? '#FFE27A' : o.type === 'text' ? '#C5CED5' : '#8FA0AD';
        ctx.fillRect(o.x, o.y, Math.max(o.w, 1.5 / k), Math.max(o.h, 1.5 / k));
      }
      setArea(a);
    };
    draw();
    // Redrawn at most four times a second, however busy the board is.
    const stop = store.version.subscribe(() => { timer ||= window.setTimeout(draw, 250); });
    return () => { stop(); clearTimeout(timer); };
  }, [store]);
  const go = (e: React.PointerEvent) => {
    if (!area || !e.buttons) return;
    const box = e.currentTarget.getBoundingClientRect();
    onMove();
    camera.goTo(area.x + ((e.clientX - box.left) / W) * area.w, area.y + ((e.clientY - box.top) / H) * area.h);
  };
  const k = area ? W / area.w : 0;
  return (
    <div className="bar minimap" data-testid="minimap" aria-hidden="true" style={{ width: W, height: H }}
      onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); go(e); }} onPointerMove={go}>
      <canvas ref={canvas} style={{ width: W, height: H }} />
      {area && <i style={{ left: (v.x - area.x) * k, top: (v.y - area.y) * k, width: (camera.size.w / v.z) * k, height: (camera.size.h / v.z) * k }} />}
    </div>
  );
}
