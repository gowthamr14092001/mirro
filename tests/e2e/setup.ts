import { startStack } from '../stack.ts';
/** Starts the whole system, unless E2E_URL points at one that is already running. */
export default async function setup() {
  if (process.env.E2E_URL) return;
  const stack = await startStack(18300, 'e2e-db');
  return () => stack.stop();
}
