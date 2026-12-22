import { expect, test } from '@playwright/test';
import { newSession, objects, rest } from './helpers.ts';

test('2,000 objects open in under 2 seconds and pan smoothly', async ({ browser, baseURL }) => {
  const s = await newSession(baseURL!);
  const types = ['sticky', 'sticky', 'rect', 'ellipse'];
  await rest(baseURL!, s.owner_token, 'POST', `/boards/${s.board_id}/objects/batch`, {
    objects: Array.from({ length: 2000 }, (_, i) => ({ type: types[i % 4], x: (i % 50) * 200, y: Math.floor(i / 50) * 200, w: 170, h: 150, text: `Note ${i} with a few words on it` })),
  });
  // A cold load: a new profile, nothing cached.
  const page = await (await browser.newContext()).newPage();
  const start = Date.now();
  await page.goto(`/board/${s.board_id}?token=${s.editor_token}`);
  await expect(objects(page)).toHaveCount(2000);
  const total = Date.now() - start;
  // Count from the moment the request leaves. A freshly started Chromium on Windows can sit idle for seconds
  // before it connects to anything, a bare test server included, and that is not load time of the board.
  const idle = await page.evaluate(() => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).requestStart);
  const load = Math.round(total - idle);
  await page.waitForTimeout(800);
  const measure = (zoomed: boolean) => page.evaluate(async (zoomIn) => {
    const el = document.querySelector('[data-testid=canvas]')!;
    if (zoomIn) for (let i = 0; i < 8; i++) el.dispatchEvent(new WheelEvent('wheel', { deltaY: -30, ctrlKey: true, clientX: 600, clientY: 400, bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 500));
    const frames: number[] = [];
    let last = performance.now();
    for (let i = 0; i < 120; i++) {
      el.dispatchEvent(new WheelEvent('wheel', { deltaX: i < 60 ? 24 : -24, deltaY: i < 60 ? 10 : -10, bubbles: true, cancelable: true }));
      await new Promise(requestAnimationFrame);
      const now = performance.now();
      frames.push(now - last);
      last = now;
    }
    frames.sort((a, b) => a - b);
    return { median: frames[60]!, p95: frames[113]! };
  }, zoomed);
  const [far, near] = [await measure(false), await measure(true)];
  console.log(`2,000 objects: drawn ${load} ms after the request (${total} ms with browser idle time); frame time zoomed out ${far.median.toFixed(1)}/${far.p95.toFixed(1)} ms, zoomed in ${near.median.toFixed(1)}/${near.p95.toFixed(1)} ms (median/p95)`);
  expect(load).toBeLessThan(2000);
  expect(far.median).toBeLessThan(34);
  expect(near.median).toBeLessThan(34);

});
