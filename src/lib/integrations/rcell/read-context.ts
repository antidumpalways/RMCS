// Alat bersama untuk operasi baca: transaksi READ ONLY, periode WIB, dan cursor bersegel.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import type { Period } from './contracts';
import { RcellError } from './errors';

export type ReadTx = Prisma.TransactionClient;
export type ReadResult = { data: unknown; sources: string[]; warnings: string[]; period?: Period };

/** Postgres menolak setiap penulisan di dalam transaksi ini, dan semua angka berasal dari satu snapshot. */
export function readOnly<T>(run: (tx: ReadTx) => Promise<T>): Promise<T> {
  return prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    return run(tx);
  }, { isolationLevel: 'RepeatableRead', maxWait: 5_000, timeout: 15_000 });
}

const DAY = 86_400_000;
export const wibToday = (now = new Date()) => new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
export const daysBefore = (date: string, days: number) => new Date(Date.parse(date + 'T00:00:00Z') - days * DAY).toISOString().slice(0, 10);

/** Tanggal WIB inklusif menjadi rentang UTC [start, end). */
export function wibRange(period: Period, maxDays: number): { start: Date; end: Date } {
  const start = new Date(period.from_date + 'T00:00:00+07:00'), end = new Date(new Date(period.to_date + 'T00:00:00+07:00').getTime() + DAY);
  const days = (end.getTime() - start.getTime()) / DAY;
  if (days < 1) throw new RcellError('INVALID_REQUEST', 'from_date harus sebelum atau sama dengan to_date.');
  if (days > maxDays) throw new RcellError('INVALID_REQUEST', `Rentang maksimal ${maxDays} hari.`);
  return { start, end };
}

export type Position = { t: string; id: string };

export const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

export function sealCursor(secret: string, filter: string, position: Position): string {
  const body = Buffer.from(JSON.stringify({ f: filter, t: position.t, i: position.id })).toString('base64url');
  return body + '.' + createHmac('sha256', secret).update(body).digest('base64url');
}

export function openCursor(secret: string, filter: string, cursor: string | undefined): Position | null {
  if (!cursor) return null;
  const [body, mac] = cursor.split('.');
  const expected = createHmac('sha256', secret).update(body ?? '').digest(), given = Buffer.from(mac ?? '', 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new RcellError('INVALID_REQUEST', 'Cursor tidak sah.');
  const value = JSON.parse(Buffer.from(body, 'base64url').toString()) as { f: string; t: string; i: string };
  if (value.f !== filter) throw new RcellError('INVALID_REQUEST', 'Cursor dipakai dengan filter yang berbeda.');
  return { t: value.t, id: value.i };
}

export const rupiah = (value: bigint | null | undefined) => (value ?? 0n).toString();
export const clip = (value: string | null | undefined, max = 200) => (value ? value.slice(0, max) : null);
