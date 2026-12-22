import { boundsOf, connectorSegment, paintOrder } from '@mirro/shared';
import type { BoardObject, Rect } from '@mirro/shared';

/** Paints a board in miniature. Returns the board area the picture covers, or null for an empty board. */
export function drawMini(canvas: HTMLCanvasElement, objects: BoardObject[], w: number, h: number, links = false): Rect | null {
  const ratio = devicePixelRatio || 1;
  canvas.width = w * ratio;
  canvas.height = h * ratio;
  const shapes = objects.filter((o) => o.type !== 'connector');
  const b = boundsOf(shapes);
  if (!b) return null;
  const ctx = canvas.getContext('2d')!;
  const k = Math.min(w / (b.w * 1.12 + 120), h / (b.h * 1.12 + 120), 0.5);
  const area = { x: b.x + b.w / 2 - w / k / 2, y: b.y + b.h / 2 - h / k / 2, w: w / k, h: h / k };
  ctx.setTransform(k * ratio, 0, 0, k * ratio, -area.x * k * ratio, -area.y * k * ratio);
  const byId = new Map(objects.map((o) => [o.id, o]));
  for (const o of links ? [...objects].sort(paintOrder) : shapes) {
    if (o.type === 'connector') {
      const s = connectorSegment(o, (id) => byId.get(id));
      ctx.strokeStyle = '#5A6875';
      ctx.lineWidth = 1 / k;
      ctx.beginPath(); ctx.moveTo(s.x1, s.y1); ctx.lineTo(s.x2, s.y2); ctx.stroke();
      continue;
    }
    if (o.type === 'text') { ctx.fillStyle = '#B4BFC7'; ctx.fillRect(o.x, o.y + 6, Math.min(o.w, o.text.length * 9), Math.max(8, 2 / k)); continue; }
    const [sw, sh] = [Math.max(o.w, 1.5 / k), Math.max(o.h, 1.5 / k)];
    ctx.fillStyle = o.color ?? '#FFFFFF';
    ctx.beginPath();
    if (o.type === 'ellipse') ctx.ellipse(o.x + sw / 2, o.y + sh / 2, sw / 2, sh / 2, 0, 0, Math.PI * 2); else ctx.rect(o.x, o.y, sw, sh);
    ctx.fill();
    if (o.type !== 'sticky') { ctx.strokeStyle = o.type === 'frame' ? '#C5CED5' : '#7C8B97'; ctx.lineWidth = 1 / k; ctx.stroke(); }
  }
  return area;
}
