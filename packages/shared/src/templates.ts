import { COLORS } from './model.ts';
import type { CreateObject } from './model.ts';

export const TEMPLATES = {
  retro: { name: 'Retro', about: 'What went well, what did not, what to try' },
  journey: { name: 'User journey', about: 'Steps, actions, feelings and opportunities' },
} as const;
export type TemplateId = keyof typeof TEMPLATES;

export function templateObjects(id: TemplateId): CreateObject[] {
  const out: CreateObject[] = [];
  if (id === 'retro') {
    const cols: [string, string, string][] = [
      ['Went well', COLORS.mint, 'Something worth repeating'],
      ['Did not go well', COLORS.coral, 'Something that slowed us down'],
      ['Try next', COLORS.sky, 'One change for next sprint'],
    ];
    cols.forEach(([title, color, hint], i) => {
      const x = i * 480;
      out.push({ type: 'frame', x, y: 0, w: 440, h: 660, text: title, color: COLORS.white });
      out.push({ type: 'sticky', x: x + 28, y: 72, w: 180, h: 180, text: hint, color });
    });
    return out;
  }
  const steps = ['Discover', 'Sign up', 'First use', 'Return'];
  const rows: [string, string][] = [['Actions', COLORS.yellow], ['Feelings', COLORS.lilac], ['Opportunities', COLORS.mint]];
  out.push({ type: 'frame', x: 0, y: 0, w: 200 + steps.length * 210, h: 800, text: 'User journey', color: COLORS.white });
  steps.forEach((s, c) => out.push({ type: 'rect', x: 180 + c * 210, y: 64, w: 180, h: 64, text: s, color: COLORS.sand }));
  rows.forEach(([label, color], r) => {
    out.push({ type: 'text', x: 24, y: 220 + r * 210, w: 146, h: 40, text: label });
    steps.forEach((_, c) => out.push({ type: 'sticky', x: 180 + c * 210, y: 150 + r * 210, w: 180, h: 180, text: '', color }));
  });
  return out;
}
