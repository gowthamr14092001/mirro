import { toSvg } from '@mirro/shared';
import type { BoardObject } from '@mirro/shared';

const save = (blob: Blob, name: string) => {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
};

export async function exportBoard(objects: BoardObject[], name: string, format: 'png' | 'svg' | 'pdf'): Promise<void> {
  const file = `${name.replace(/[^\p{L}\p{N} _-]/gu, '').trim() || 'board'}.${format}`;
  const { svg, bounds } = toSvg(objects);
  const vector = new Blob([svg], { type: 'image/svg+xml' });
  if (format === 'svg') return save(vector, file);
  const url = URL.createObjectURL(vector);
  try {
    const image = new Image();
    await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = () => reject(new Error('The board could not be drawn for export.')); image.src = url; });
    // Browsers refuse canvases much larger than this, so big boards are scaled to fit.
    const scale = Math.min(2, 12_000 / bounds.w, 12_000 / bounds.h, Math.sqrt(60e6 / (bounds.w * bounds.h)));
    const canvas = Object.assign(document.createElement('canvas'), { width: Math.ceil(bounds.w * scale), height: Math.ceil(bounds.h * scale) });
    canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
    if (format === 'png') {
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
      if (!blob) throw new Error('The board is too large to export as PNG. Try SVG.');
      return save(blob, file);
    }
    const { jsPDF } = await import('jspdf');
    // PDF pages cannot exceed 14,400 units.
    const fit = Math.min(1, 14_000 / Math.max(bounds.w, bounds.h));
    const [w, h] = [bounds.w * fit, bounds.h * fit];
    const pdf = new jsPDF({ orientation: w > h ? 'landscape' : 'portrait', unit: 'px', format: [w, h], hotfixes: ['px_scaling'] });
    pdf.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, w, h);
    save(pdf.output('blob'), file);
  } finally { URL.revokeObjectURL(url); }
}
