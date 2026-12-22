import { boundsOf, connectorSegment } from './model.ts';
import type { BoardObject, Rect } from './model.ts';

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
  // Control characters are not allowed in XML at all.
  // eslint-disable-next-line no-control-regex
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

function wrap(text: string, width: number, size: number): string[] {
  const max = Math.max(4, Math.floor(width / (size * 0.54)));
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (let word of para.split(' ')) {
      while (word.length > max) { if (line) { out.push(line); line = ''; } out.push(word.slice(0, max)); word = word.slice(max); }
      if (line && line.length + word.length + 1 > max) { out.push(line); line = word; } else line = line ? `${line} ${word}` : word;
    }
    out.push(line);
  }
  return out;
}

const tspans = (lines: string[], x: number, y: number, size: number, anchor: string, weight = 400) =>
  `<text font-size="${size}" font-weight="${weight}" text-anchor="${anchor}" fill="#26323F">${lines
    .map((l, i) => `<tspan x="${x}" y="${y + i * size * 1.35}">${esc(l) || ' '}</tspan>`).join('')}</text>`;

const layer = (o: BoardObject) => (o.type === 'frame' ? 0 : o.type === 'connector' ? 1 : 2);
export const paintOrder = (a: BoardObject, b: BoardObject): number =>
  layer(a) - layer(b) || (a.z ?? 0) - (b.z ?? 0) || (a.id < b.id ? -1 : 1);

/** The board as a standalone SVG. PNG and PDF export are made from the same string. */
export function toSvg(objects: BoardObject[]): { svg: string; bounds: Rect } {
  const byId = new Map(objects.map((o) => [o.id, o]));
  const b = boundsOf(objects) ?? { x: 0, y: 0, w: 400, h: 300 };
  const bounds = { x: b.x - 40, y: b.y - 40, w: b.w + 80, h: b.h + 80 };
  const body = [...objects].sort(paintOrder).map((o) => {
    const fill = o.color ?? '#FFFFFF';
    if (o.type === 'connector') {
      const s = connectorSegment(o, (id) => byId.get(id));
      const label = o.text ? tspans([o.text], (s.x1 + s.x2) / 2, (s.y1 + s.y2) / 2 - 6, 13, 'middle') : '';
      return `<line x1="${s.x1}" y1="${s.y1}" x2="${s.x2}" y2="${s.y2}" stroke="#4A5866" stroke-width="2" marker-end="url(#arrow)"/>${label}`;
    }
    if (o.type === 'frame') {
      return `<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" rx="6" fill="${fill}" stroke="#B9C4CE" stroke-width="1.5"/>${tspans([o.text], o.x + 20, o.y + 36, 20, 'start', 600)}`;
    }
    if (o.type === 'text') return tspans(wrap(o.text, o.w, 18), o.x, o.y + 20, 18, 'start');
    const size = 16;
    const lines = wrap(o.text, o.w - 28, size);
    const ty = o.y + o.h / 2 - ((lines.length - 1) * size * 1.35) / 2 + size * 0.35;
    const shape = o.type === 'ellipse'
      ? `<ellipse cx="${o.x + o.w / 2}" cy="${o.y + o.h / 2}" rx="${o.w / 2}" ry="${o.h / 2}" fill="${fill}" stroke="#4A5866" stroke-width="1.5"/>`
      : `<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" rx="${o.type === 'sticky' ? 2 : 8}" fill="${fill}"${o.type === 'rect' ? ' stroke="#4A5866" stroke-width="1.5"' : ''}/>`;
    return shape + tspans(lines, o.x + o.w / 2, ty, size, 'middle');
  }).join('\n');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${bounds.x} ${bounds.y} ${bounds.w} ${bounds.h}" width="${bounds.w}" height="${bounds.h}" font-family="Helvetica, Arial, sans-serif"><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 10 5 0 10z" fill="#4A5866"/></marker></defs><rect x="${bounds.x}" y="${bounds.y}" width="${bounds.w}" height="${bounds.h}" fill="#F3F5F6"/>\n${body}\n</svg>`;
  return { svg, bounds };
}
