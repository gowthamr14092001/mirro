import { waitUntil } from '@vercel/functions';

/** Work that outlives its request. Vercel would freeze it half way without this; elsewhere it changes nothing. */
export const background = (work: Promise<unknown>): void => waitUntil(work.catch(() => {}));
