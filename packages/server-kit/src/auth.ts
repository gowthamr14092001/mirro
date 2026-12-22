import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { SignJWT, jwtVerify } from 'jose';
import { config } from './config.ts';

const scrypt = promisify(scryptCb) as (p: string, s: Buffer, n: number) => Promise<Buffer>;
const key = new TextEncoder().encode(config.jwtSecret);

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(password, salt, 32)).toString('hex')}`;
}
export async function checkPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  // Hash even for unknown accounts, so timing does not reveal which emails exist.
  const [salt, hash] = (stored ?? `${'00'.repeat(16)}:${'00'.repeat(32)}`).split(':') as [string, string];
  const same = timingSafeEqual(await scrypt(password, Buffer.from(salt, 'hex'), 32), Buffer.from(hash, 'hex'));
  return same && !!stored;
}

export const signToken = (userId: string): Promise<string> =>
  new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(userId).setIssuedAt().setExpirationTime('45d').sign(key);

export async function verifyToken(token: string): Promise<string | null> {
  try {
    return (await jwtVerify(token, key, { algorithms: ['HS256'] })).payload.sub ?? null;
  } catch {
    return null;
  }
}

export function sameSecret(given: unknown): boolean {
  const a = Buffer.from(String(given ?? '')), b = Buffer.from(config.internalSecret);
  return a.length === b.length && timingSafeEqual(a, b);
}
