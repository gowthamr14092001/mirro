import { expect } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';

export interface Session { board_id: string; owner_token: string; editor_token: string; commenter_token: string; viewer_token: string }
type Role = 'owner' | 'editor' | 'commenter' | 'viewer';

export async function newSession(base: string): Promise<Session> {
  return (await fetch(`${base}/api/eval/session`, { method: 'POST' })).json() as Promise<Session>;
}
export async function rest(base: string, token: string, method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${base}/api${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  expect(res.ok, `${method} ${path} -> ${res.status}`).toBe(true);
  return res.json();
}
export async function openAs(browser: Browser, s: Session, role: Role): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  page.on('pageerror', (e) => { throw e; });
  await page.goto(`/board/${s.board_id}?token=${s[`${role}_token`]}`);
  await expect(page.getByTestId('sync-status')).toHaveAttribute('data-status', 'saved');
  return page;
}
export const objects = (page: Page, type?: string) => page.locator(type ? `[data-type=${type}]` : '[data-object-id]');
export const drag = async (page: Page, from: [number, number], to: [number, number]) => {
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move((from[0] + to[0]) / 2, (from[1] + to[1]) / 2, { steps: 4 });
  await page.mouse.move(...to, { steps: 4 });
  await page.mouse.up();
};
