import { expect, test } from '@playwright/test';
import { drag, newSession, objects, openAs, rest } from './helpers.ts';

const all = async (base: string, s: any) => (await rest(base, s.viewer_token, 'GET', `/boards/${s.board_id}/objects`)).objects as any[];
const batch = (base: string, s: any, list: [string, number, number][]) => rest(base, s.owner_token, 'POST', `/boards/${s.board_id}/objects/batch`, { objects: list.map(([text, x, y]) => ({ type: 'sticky', text, x, y, w: 100, h: 100 })) });

test('snaps while moving, scales a group, aligns it, and each is one undo', async ({ browser, baseURL }) => {
  const s = await newSession(baseURL!);
  await batch(baseURL!, s, [['a', 0, 0], ['b', 300, 200]]);
  const page = await openAs(browser, s, 'editor');
  const find = async (t: string) => (await all(baseURL!, s)).find((o) => o.text === t);
  const centre = async (t: string): Promise<[number, number]> => { const b = (await objects(page).filter({ hasText: t }).boundingBox())!; return [b.x + b.width / 2, b.y + b.height / 2]; };
  const [x, y] = await centre('b');
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 150, y, { steps: 5 });
  await page.mouse.move(x - 296, y, { steps: 5 });
  await expect(page.locator('.guides line')).not.toHaveCount(0);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/snap.png` });
  await page.mouse.up();
  await expect.poll(async () => (await find('b')).x).toBe(0);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await find('b')).x).toBe(300);

  await page.keyboard.press('Control+a');
  const h = (await page.locator('[data-handle=se]').boundingBox())!;
  await drag(page, [h.x + 6, h.y + 6], [h.x + 206, h.y + 156]);
  await expect.poll(async () => { const b = await find('b'); return [b.x, b.y, b.w, b.h]; }).toEqual([450, 300, 150, 150]);
  expect(await find('a')).toMatchObject({ x: 0, y: 0, w: 150, h: 150 });
  await page.getByRole('button', { name: 'Align', exact: true }).click();
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/align.png` });
  await page.getByRole('button', { name: 'Align top' }).click();
  await expect.poll(async () => (await find('b')).y).toBe(0);
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+z');
  await expect.poll(async () => { const b = await find('b'); return [b.x, b.y, b.w, b.h]; }).toEqual([300, 200, 100, 100]);
});

test('votes from two people both count and can be taken back', async ({ browser, baseURL }) => {
  const s = await newSession(baseURL!);
  await batch(baseURL!, s, [['pick me', 0, 0]]);
  const pages = [await openAs(browser, s, 'editor'), await openAs(browser, s, 'owner')];
  await Promise.all(pages.map(async (p) => { await objects(p).click(); await p.getByRole('button', { name: 'Vote' }).click(); }));
  for (const p of pages) await expect(p.locator('.votes')).toHaveText('2');
  await pages[0]!.getByRole('button', { name: 'Vote' }).click();
  await expect(pages[1]!.locator('.votes')).toHaveText('1');
});

test('follows another person until you move, and the minimap jumps', async ({ browser, baseURL }) => {
  const s = await newSession(baseURL!);
  await batch(baseURL!, s, [['near', 0, 0], ['far', 6000, 3000]]);
  const [me, them] = [await openAs(browser, s, 'editor'), await openAs(browser, s, 'owner')];
  const middle = (p: typeof me) => p.evaluate(() => { const v = (window as any).mirro.view; return [v.x + v.w / 2, v.y + v.h / 2]; });
  await me.getByRole('button', { name: 'Follow Eval owner' }).click();
  await expect(me.getByText('Following Eval owner')).toBeVisible();
  await them.getByRole('button', { name: 'Zoom to 100%' }).or(them.locator('.zoom-value')).first().click();
  await them.mouse.move(700, 400);
  await them.mouse.wheel(0, 900);
  await expect.poll(async () => { const [a, b] = await Promise.all([me.locator('.zoom-value').textContent(), them.locator('.zoom-value').textContent()]); return a === b; }).toBe(true);
  await me.mouse.move(700, 400);
  await me.mouse.wheel(0, 50);
  await expect(me.getByText('Following Eval owner')).toHaveCount(0);
  const map = (await me.getByTestId('minimap').boundingBox())!;
  await me.mouse.click(map.x + 12, map.y + 12);
  const first = await middle(me);
  await me.mouse.click(map.x + map.width - 12, map.y + map.height - 12);
  await expect.poll(async () => (await middle(me))[0]! - first[0]!).toBeGreaterThan(4000);
});

test('two fingers zoom', async ({ browser, baseURL }) => {
  const s = await newSession(baseURL!);
  const page = await openAs(browser, s, 'viewer');
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: string, gap: number) => cdp.send('Input.dispatchTouchEvent', { type: type as 'touchStart', touchPoints: type === 'touchEnd' ? [] : [{ x: 600 - gap, y: 400, id: 1 }, { x: 600 + gap, y: 400, id: 2 }] });
  await touch('touchStart', 50);
  await touch('touchMove', 75);
  await touch('touchMove', 100);
  await touch('touchEnd', 0);
  await expect(page.locator('.zoom-value')).toHaveText('200%');
});

test('dictated sentences become notes for everyone', async ({ browser, baseURL }) => {
  const s = await newSession(baseURL!);
  const context = await browser.newContext();
  // Stands in for the browser's speech service, which needs a microphone and the internet.
  await context.addInitScript(() => {
    (window as any).SpeechRecognition = (window as any).webkitSpeechRecognition = class {
      onresult?: (e: unknown) => void;
      onend?: () => void;
      start() {
        const results = ['deploys are slow', 'pairing helped'].map((transcript) => Object.assign([{ transcript }], { isFinal: true }));
        setTimeout(() => this.onresult?.({ resultIndex: 0, results }), 50);
      }
      stop() { this.onend?.(); }
      abort() {}
    };
  });
  const speaker = await context.newPage();
  await speaker.goto(`/board/${s.board_id}?token=${s.editor_token}`);
  await expect(speaker.getByTestId('sync-status')).toHaveAttribute('data-status', 'saved');
  const other = await openAs(browser, s, 'viewer');
  await speaker.getByRole('button', { name: 'Dictate sticky notes' }).click();
  await expect(other.locator('[data-type=sticky]')).toHaveText(['Deploys are slow', 'Pairing helped']);
  await speaker.getByRole('button', { name: 'Stop dictating' }).click();
  await expect(speaker.getByRole('button', { name: 'Dictate sticky notes' })).toBeVisible();
});
