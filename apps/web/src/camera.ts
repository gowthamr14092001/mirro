import { boundsOf } from '@mirro/shared';
import type { Rect } from '@mirro/shared';
import { Signal } from './store.ts';

export interface View { x: number; y: number; z: number }
export const MIN_ZOOM = 0.05, MAX_ZOOM = 4;

/** x, y is the board point at the top left of the viewport. Screen = (board - view) * zoom. */
export class Camera {
  view = new Signal<View>({ x: -200, y: -200, z: 1 });
  size = { w: innerWidth, h: innerHeight };
  /** Pixels on the right covered by an open panel. */
  covered = 0;
  toBoard(sx: number, sy: number) { const v = this.view.value; return { x: v.x + sx / v.z, y: v.y + sy / v.z }; }
  pan(dx: number, dy: number): void { const v = this.view.value; this.view.set({ ...v, x: v.x - dx / v.z, y: v.y - dy / v.z }); }
  zoom(factor: number, sx = this.size.w / 2, sy = this.size.h / 2): void {
    const v = this.view.value;
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, v.z * factor));
    this.view.set({ x: v.x + sx / v.z - sx / z, y: v.y + sy / v.z - sy / z, z });
  }
  centre() { return this.toBoard((this.size.w - this.covered) / 2, this.size.h / 2); }
  goTo(x: number, y: number): void { const v = this.view.value; this.view.set({ ...v, x: x - this.size.w / 2 / v.z, y: y - this.size.h / 2 / v.z }); }
  /** Shows all of another person's screen, whatever shape it has. */
  show(r: Rect): void {
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.min(this.size.w / r.w, this.size.h / r.h)));
    this.view.set({ x: r.x + r.w / 2 - this.size.w / 2 / z, y: r.y + r.h / 2 - this.size.h / 2 / z, z });
  }
  fit(objects: Rect[], maxZoom = 1): void {
    const b = boundsOf(objects);
    if (!b) return;
    const w = this.size.w - this.covered;
    const side = w < 700 ? 16 : 110;
    const z = Math.max(MIN_ZOOM, Math.min(maxZoom, (w - side * 2) / Math.max(b.w, 1), (this.size.h - 220) / Math.max(b.h, 1)));
    this.view.set({ x: b.x + b.w / 2 - w / 2 / z, y: b.y + b.h / 2 - this.size.h / 2 / z, z });
  }
}
