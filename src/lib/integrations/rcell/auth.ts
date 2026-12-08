// Autentikasi layanan RCELL: HMAC + anti-replay + binding owner yang diperiksa di database pada setiap permintaan.
// Identitas dan hak akses tidak pernah diambil dari isi permintaan.
import { timingSafeEqual } from 'node:crypto';
import { prisma } from '@/lib/prisma';
import { RcellError } from './errors';
import { signRequest } from './signature';

export const MAX_BODY_BYTES = 32 * 1024;
export const MAX_SKEW_SECONDS = 60;
export const RATE_LIMIT_PER_MINUTE = 60;
const NONCE_TTL_MS = 10 * 60_000;

export type RcellConfig = { audience: string; storeId: string; cursorSecret: string; keys: Map<string, string> };

/**
 * Integrasi mati kecuali dinyalakan lengkap dan lingkungannya disebut jelas ("staging" atau "production").
 * Di kedua lingkungan hanya baca; operasi tulis tetap ditolak.
 */
export function rcellConfig(env: NodeJS.ProcessEnv = process.env): RcellConfig | null {
  if (env.RCELL_INTEGRATION_ENABLED !== 'true' || !['staging', 'production'].includes(env.RCELL_INTEGRATION_ENV ?? '')) return null;
  const keys = new Map<string, string>();
  for (const entry of (env.RCELL_KEYS ?? '').split(',')) {
    const at = entry.indexOf(':');
    const keyId = entry.slice(0, at).trim(), secret = entry.slice(at + 1).trim();
    if (at > 0 && /^[A-Za-z0-9_-]{1,40}$/.test(keyId) && secret.length >= 32) keys.set(keyId, secret);
  }
  const audience = env.RCELL_AUDIENCE?.trim(), storeId = env.RCELL_STORE_ID?.trim(), cursorSecret = env.RCELL_CURSOR_SECRET?.trim();
  if (!keys.size || !audience || !storeId || !cursorSecret || cursorSecret.length < 32) return null;
  return { audience, storeId, cursorSecret, keys };
}

export type RcellActor = { userId: number; subject: string; storeId: string };

export async function authenticate(request: Request, body: string, config: RcellConfig, now = new Date()): Promise<RcellActor> {
  const header = (name: string) => request.headers.get(name) ?? '';
  const keyId = header('x-rcell-key-id'), timestamp = header('x-rcell-timestamp'), nonce = header('x-rcell-nonce'),
    subject = header('x-rcell-subject'), signature = header('x-rcell-signature');
  const secret = config.keys.get(keyId);
  if (header('x-rcell-version') !== 'v1' || !secret || !/^\d{1,12}$/.test(timestamp) || !/^[A-Za-z0-9_-]{16,80}$/.test(nonce) ||
      !/^[A-Za-z0-9._:|@-]{8,200}$/.test(subject) || !/^[0-9a-f]{64}$/.test(signature)) throw new RcellError('UNAUTHENTICATED');
  if (Math.abs(Math.floor(now.getTime() / 1000) - Number(timestamp)) > MAX_SKEW_SECONDS) throw new RcellError('UNAUTHENTICATED');
  const url = new URL(request.url);
  const expected = await signRequest(secret, { keyId, audience: config.audience, method: request.method, path: url.pathname, query: url.search.slice(1), body, timestamp, nonce, subject });
  if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'))) throw new RcellError('UNAUTHENTICATED');

  const binding = await prisma.rcellBinding.findUnique({ where: { subject }, include: { user: { select: { id: true, role: true, active: true } } } });
  if (!binding || !binding.active || binding.storeId !== config.storeId || !binding.scopes.includes('read') || !binding.user.active || binding.user.role !== 'owner') {
    throw new RcellError('FORBIDDEN');
  }
  const recent = await prisma.rcellNonce.count({ where: { subject, createdAt: { gt: new Date(now.getTime() - 60_000) } } });
  if (recent >= RATE_LIMIT_PER_MINUTE) throw new RcellError('RATE_LIMITED');
  try {
    await prisma.rcellNonce.create({ data: { nonce: `${keyId}:${nonce}`, subject, createdAt: now, expiresAt: new Date(now.getTime() + NONCE_TTL_MS) } });
  } catch (error) {
    if ((error as { code?: string }).code === 'P2002') throw new RcellError('REPLAYED');
    throw error;
  }
  // Nonce kedaluwarsa dibersihkan sambil lalu; kegagalannya tidak memengaruhi permintaan.
  if (Math.random() < 0.02) await prisma.rcellNonce.deleteMany({ where: { expiresAt: { lt: now } } }).catch(() => undefined);
  return { userId: binding.user.id, subject, storeId: binding.storeId };
}
