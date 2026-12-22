import { useEffect, useRef, useState } from 'react';
import type { Rect } from '@mirro/shared';
import type { Camera } from './camera.ts';
import { drawMini } from './mini.ts';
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
      setArea(drawMini(canvas.current!, store.order.value.map((id) => store.get(id)!), W, H));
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
    <div className="bar minimap" data-testid="minimap" aria-hidden="true" style={{ width: W, height: H, visibility: area ? undefined : 'hidden' }}
      onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); go(e); }} onPointerMove={go}>
      <canvas ref={canvas} style={{ width: W, height: H }} />
      {area && <i style={{ left: (v.x - area.x) * k, top: (v.y - area.y) * k, width: (camera.size.w / v.z) * k, height: (camera.size.h / v.z) * k }} />}
    </div>
  );
}
