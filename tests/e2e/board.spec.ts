import { expect, test } from '@playwright/test';
import { drag, newSession, objects, openAs, rest } from './helpers.ts';

const shot = (name: string) => (process.env.SHOTS ? `${process.env.SHOTS}/${name}.png` : undefined);

test('six browsers and REST clients edit at once and nothing is lost', async ({ browser, baseURL }) => {
  const s = await newSession(baseURL!);
  const pages = await Promise.all(Array.from({ length: 6 }, (_, i) => openAs(browser, s, i % 2 ? 'editor' : 'owner')));
  await Promise.all([
    ...pages.map(async (page, i) => {
      for (let k = 0; k < 5; k++) {
        await page.keyboard.press('n');
        await page.mouse.click(180 + i * 160, 160 + k * 110);
        await page.keyboard.type(`b${i}n${k}`);
        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
      }
    }),
    ...Array.from({ length: 40 }, (_, i) => rest(baseURL!, s.editor_token, 'POST', `/boards/${s.board_id}/objects`, { type: 'rect', x: i * 30, y: 900, w: 24, h: 24, text: `r${i}` })),
  ]);
  for (const page of pages) await expect(objects(page)).toHaveCount(70, { timeout: 15_000 });
  const saved = (await rest(baseURL!, s.viewer_token, 'GET', `/boards/${s.board_id}/objects`)).objects.map((o: any) => o.text).sort();
  expect(saved.filter((t: string) => t.startsWith('b'))).toEqual(Array.from({ length: 30 }, (_, n) => `b${Math.floor(n / 5)}n${n % 5}`));
  for (const page of pages) expect((await page.evaluate(() => (window as any).mirro.store.all().map((o: any) => o.text))).sort()).toEqual(saved);
  await pages[1]!.mouse.move(500, 400);
  await expect(pages[0]!.getByTestId('cursor').filter({ hasText: 'Eval editor' }).first()).toBeVisible();
});

test('draw, type, move, resize, connect, undo and redo', async ({ browser, baseURL }) => {
  const s = await newSession(baseURL!);
  const [page, other] = [await openAs(browser, s, 'editor'), await openAs(browser, s, 'owner')];
  await page.keyboard.press('r');
  await drag(page, [300, 250], [480, 370]);
  await page.keyboard.type('Client');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Ellipse' }).click();
  await drag(page, [700, 250], [880, 370]);
  await page.keyboard.type('Server');
  await page.keyboard.press('Escape');
  await page.keyboard.press('c');
  await drag(page, [390, 310], [790, 310]);
  await expect(objects(other, 'connector')).toHaveCount(1);
  const get = async (text: string) => (await rest(baseURL!, s.viewer_token, 'GET', `/boards/${s.board_id}/objects`)).objects.find((o: any) => o.text === text);
  const [client, server] = [await get('Client'), await get('Server')];
  expect((await rest(baseURL!, s.viewer_token, 'GET', `/boards/${s.board_id}/objects`)).objects.find((o: any) => o.type === 'connector')).toMatchObject({ from: client.id, to: server.id });

  await drag(page, [390, 310], [390, 510]);
  await expect.poll(async () => (await get('Client')).y).toBe(client.y + 200);
  await drag(page, [480, 570], [540, 620]);
  await expect.poll(async () => (await get('Client')).w).toBe(client.w + 60);

  // The other person's edit is not touched by my undo.
  await objects(other, 'ellipse').click();
  await other.keyboard.press('ArrowRight');
  await expect.poll(async () => (await get('Server')).x).toBe(server.x + 8);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await get('Client')).w).toBe(client.w);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await get('Client')).y).toBe(client.y);
  expect((await get('Server')).x).toBe(server.x + 8);
  await page.keyboard.press('Control+Shift+z');
  await expect.poll(async () => (await get('Client')).y).toBe(client.y + 200);
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Delete');
  await expect(objects(other)).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(objects(other)).toHaveCount(3);
});

test('edits made offline survive a reload and merge on reconnect', async ({ browser, baseURL }) => {
  const s = await newSession(baseURL!);
  await rest(baseURL!, s.owner_token, 'POST', `/boards/${s.board_id}/objects`, { type: 'sticky', x: 0, y: 0, text: 'before' });
  const [a, b] = [await openAs(browser, s, 'editor'), await openAs(browser, s, 'owner')];
  await a.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
  await a.reload();
  await expect(a.getByTestId('sync-status')).toHaveText('Saved');
  await a.context().setOffline(true);
  await expect(a.getByTestId('sync-status')).toContainText('Offline');
  await a.keyboard.press('n');
  await a.mouse.click(300, 300);
  await a.keyboard.type('made offline');
  await a.keyboard.press('Escape');
  await b.keyboard.press('n');
  await b.mouse.click(900, 300);
  await b.keyboard.type('made online');
  await b.keyboard.press('Escape');
  await a.waitForTimeout(400);
  await a.reload();
  await expect(objects(a, 'sticky').filter({ hasText: 'made offline' })).toBeVisible();
  await a.context().setOffline(false);
  for (const p of [a, b]) for (const t of ['before', 'made offline', 'made online']) await expect(objects(p, 'sticky').filter({ hasText: t })).toHaveCount(1);
  await expect(a.getByTestId('sync-status')).toHaveText('Saved');
});

test('AI clustering lands for everyone and undoes from either side', async ({ browser, baseURL }) => {
  const s = await newSession(baseURL!);
  const texts = ['Slow deploy pipeline', 'Deploy failed on Friday', 'Deploy needs a rollback', 'Great teamwork in the outage', 'Teamwork across squads', 'Retro notes get lost'];
  await rest(baseURL!, s.owner_token, 'POST', `/boards/${s.board_id}/objects/batch`, { objects: texts.map((text, i) => ({ type: 'sticky', x: (i % 3) * 210, y: Math.floor(i / 3) * 210, text })) });
  const [asker, other] = [await openAs(browser, s, 'editor'), await openAs(browser, s, 'owner')];
  const positions = (p: typeof asker) => p.evaluate(() => (window as any).mirro.store.all().map((o: any) => [o.text, o.x, o.y, o.color]).sort());
  const before = await positions(other);
  await asker.keyboard.press('Control+a');
  await asker.getByRole('button', { name: 'Cluster', exact: true }).click();
  for (const p of [asker, other]) await expect(objects(p, 'frame')).toHaveCount(3);
  await asker.getByRole('button', { name: 'Show' }).click();
  await expect(asker.getByTestId('ai-job')).toContainText('Clustered 6 notes');
  await asker.waitForTimeout(300);
  if (shot('cluster')) await asker.screenshot({ path: shot('cluster') });
  await asker.getByTestId('canvas').click({ position: { x: 200, y: 600 } });
  await asker.keyboard.press('Control+z');
  for (const p of [asker, other]) await expect(objects(p, 'frame')).toHaveCount(0);
  expect(await positions(other)).toEqual(before);
  await asker.keyboard.press('Control+Shift+z');
  await expect(objects(other, 'frame')).toHaveCount(3);
  await other.getByRole('button', { name: 'AI', exact: true }).click();
  await other.getByRole('complementary').getByRole('button', { name: 'Undo' }).click();
  for (const p of [asker, other]) await expect(objects(p, 'frame')).toHaveCount(0);
  expect(await positions(asker)).toEqual(before);
});

test('AI draws a diagram, summarises and leaves critique comments', async ({ browser, baseURL }) => {
  const s = await newSession(baseURL!);
  const page = await openAs(browser, s, 'owner');
  await page.getByRole('button', { name: 'AI', exact: true }).click();
  await page.getByLabel('Draw a diagram').fill('Draw the architecture of a URL shortener');
  await page.getByRole('button', { name: 'Draw', exact: true }).click();
  await expect(objects(page, 'connector')).not.toHaveCount(0);
  await page.getByRole('button', { name: 'Critique my system design' }).click();
  await expect(page.locator('.pin').first()).toBeVisible();
  await page.getByRole('button', { name: 'Summarise the board' }).click();
  await expect(objects(page, 'frame')).toHaveCount(2);
  await page.getByRole('button', { name: 'Fit everything' }).click();
  await page.waitForTimeout(400);
  if (shot('diagram')) await page.screenshot({ path: shot('diagram') });
});

test('comments mention people, who are notified; viewers cannot edit', async ({ browser, baseURL }) => {
  const s = await newSession(baseURL!);
  await rest(baseURL!, s.owner_token, 'POST', `/boards/${s.board_id}/objects`, { type: 'sticky', x: 0, y: 0, text: 'Ship on Monday?' });
  const [commenter, viewer] = [await openAs(browser, s, 'commenter'), await openAs(browser, s, 'viewer')];
  await expect(commenter.getByRole('navigation', { name: 'Tools' })).toHaveCount(0);
  await objects(commenter, 'sticky').click();
  await commenter.getByRole('button', { name: 'Comment on this' }).click();
  const box = commenter.getByRole('textbox', { name: /Comment on "Ship/ });
  await box.pressSequentially('@Eval v');
  await commenter.getByRole('button', { name: '@Eval viewer' }).click();
  await box.press('End');
  await box.pressSequentially('is this right?');
  await box.press('Enter');
  await expect(viewer.getByRole('button', { name: 'Notifications, 1 new' })).toBeVisible();
  await expect(viewer.locator('.pin')).toHaveText('1');
  await viewer.keyboard.press('n');
  await viewer.mouse.click(300, 600);
  await expect(objects(viewer)).toHaveCount(1);
  if (shot('comments')) await commenter.screenshot({ path: shot('comments') });
});

test('saves, previews and restores a version, and exports', async ({ browser, baseURL }) => {
  const s = await newSession(baseURL!);
  await rest(baseURL!, s.owner_token, 'POST', `/boards/${s.board_id}/objects`, { type: 'sticky', x: 0, y: 0, text: 'keep me' });
  const [page, other] = [await openAs(browser, s, 'editor'), await openAs(browser, s, 'viewer')];
  await page.getByRole('button', { name: 'Version history' }).click();
  await page.getByLabel('Name this version').fill('Good state');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: /Good state/ })).toBeVisible();
  await objects(page, 'sticky').click();
  await page.keyboard.press('Delete');
  await expect(objects(other)).toHaveCount(0);
  await page.getByRole('button', { name: /Good state/ }).click();
  await expect(objects(page, 'sticky')).toHaveText('keep me');
  await expect(objects(other)).toHaveCount(0);
  await page.getByRole('button', { name: 'Restore this version' }).click();
  await expect(objects(other, 'sticky')).toHaveText('keep me');
  for (const format of ['PNG', 'SVG', 'PDF']) {
    await page.getByRole('button', { name: 'Export', exact: true }).click();
    const [file] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: `Export as ${format}` }).click()]);
    expect(file.suggestedFilename()).toBe(`Eval board.${format.toLowerCase()}`);
  }
});

test('sign up, create a board from a template, share it by link', async ({ browser }) => {
  const signUp = async (name: string, next = '/') => {
    const page = await (await browser.newContext()).newPage();
    await page.goto(next);
    if (name === 'Asha' && shot('login')) await page.screenshot({ path: shot('login') });
    await page.getByRole('button', { name: 'Create an account' }).click();
    await page.getByLabel('Name').fill(name);
    await page.getByLabel('Email').fill(`${name.toLowerCase()}-${Date.now()}@example.com`);
    await page.getByLabel('Password').fill('correct horse');
    await page.getByRole('button', { name: 'Create account' }).click();
    return page;
  };
  const owner = await signUp('Asha');
  await owner.getByRole('button', { name: 'New board' }).click();
  await owner.getByLabel('Name').fill('Sprint 12 retro');
  await owner.getByText('What went well, what did not').click();
  await owner.getByRole('button', { name: 'Create board' }).click();
  await expect(objects(owner, 'frame')).toHaveCount(3);
  await owner.waitForTimeout(300);
  if (shot('retro')) await owner.screenshot({ path: shot('retro') });
  await owner.getByRole('button', { name: 'Share' }).click();
  await owner.getByRole('button', { name: 'New viewer link' }).click();
  const url = await owner.getByLabel('viewer link', { exact: true }).inputValue();
  if (shot('share')) await owner.screenshot({ path: shot('share') });
  const guest = await signUp('Ravi', new URL(url).pathname);
  await expect(objects(guest, 'frame')).toHaveCount(3);
  await expect(guest.getByText('You can view')).toBeVisible();
  await guest.goto('/');
  await expect(guest.getByText('Shared with you')).toBeVisible();
  if (shot('home')) await guest.screenshot({ path: shot('home') });
});
