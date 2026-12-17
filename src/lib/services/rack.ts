import type { Prisma } from '@prisma/client';

const rackParts = (rack: string) => { const name = rack.replace(/\s+/g, ' ').trim(); return { name, bare: name.replace(/^rak\s+/i, '') }; };

export function findRack(db: Prisma.TransactionClient, rack: string): Promise<{ id: number; name: string } | null> {
  const { name, bare } = rackParts(rack);
  return db.location.findFirst({
    where: { OR: [name, bare, 'Rak ' + bare].map(value => ({ name: { equals: value, mode: 'insensitive' as const } })) },
    select: { id: true, name: true },
  });
}

/** Rak "A1" juga cocok dengan lokasi lama bernama "Rak A1"; dibuat bila belum ada. */
export async function findOrCreateRack(db: Prisma.TransactionClient, rack: string): Promise<{ id: number; name: string }> {
  const { name, bare } = rackParts(rack);
  const found = await findRack(db, rack);
  if (found) return found;
  const last = await db.location.findFirst({ orderBy: { sortOrder: 'desc' }, select: { sortOrder: true } });
  return db.location.create({ data: { name: /^[a-z]{1,2}\d{1,3}$/i.test(bare) ? bare.toUpperCase() : name, sortOrder: (last?.sortOrder ?? 0) + 1 }, select: { id: true, name: true } });
}

export const rackNames = (racks: string[]) => [...new Set(racks)].join(', ');

export type RackRef = { id: number; name: string };

/** Rak tambahan tiap barang. Kosong (tanpa galat) bila tabelnya belum ada, supaya pencarian tidak ikut rusak. */
export async function extraRacks(db: Prisma.TransactionClient, productIds: number[]): Promise<Map<number, RackRef[]>> {
  const result = new Map<number, RackRef[]>();
  if (!productIds.length) return result;
  try {
    const rows = await db.productRack.findMany({ where: { productId: { in: productIds } }, select: { productId: true, location: { select: { id: true, name: true } } } });
    for (const row of rows) result.set(row.productId, [...(result.get(row.productId) ?? []), row.location]);
  } catch { /* tabel belum ada */ }
  return result;
}

/** Nama semua rak satu barang: rak utama ditambah rak tambahan, tanpa kembar dan berurutan. */
export function rackLabel(primary: RackRef | null, extra: RackRef[] = []): string | null {
  const all = new Map<number, string>();
  if (primary) all.set(primary.id, primary.name);
  for (const rack of extra) all.set(rack.id, rack.name);
  return all.size ? [...all.values()].sort((a, b) => a.localeCompare(b, 'id', { numeric: true })).join(', ') : null;
}

/** Menambah rak untuk barang (silikon boleh di beberapa rak); rak lama tidak hilang. */
export async function addRack(tx: Prisma.TransactionClient, productId: number, locationId: number) {
  const product = await tx.product.findUnique({ where: { id: productId }, select: { locationId: true } });
  if (!product) throw new Error('PRODUCT_GONE');
  if (product.locationId && product.locationId !== locationId) {
    await tx.productRack.upsert({ where: { productId_locationId: { productId, locationId: product.locationId } }, create: { productId, locationId: product.locationId }, update: {} });
  }
  await tx.productRack.upsert({ where: { productId_locationId: { productId, locationId } }, create: { productId, locationId }, update: {} });
  if (!product.locationId) await tx.product.update({ where: { id: productId }, data: { locationId } });
}

/** Mengeluarkan barang dari satu rak; rak lainnya tetap. */
export async function removeRack(tx: Prisma.TransactionClient, productId: number, locationId: number) {
  await tx.productRack.deleteMany({ where: { productId, locationId } });
  const product = await tx.product.findUnique({ where: { id: productId }, select: { locationId: true } });
  if (product?.locationId === locationId) {
    const next = await tx.productRack.findFirst({ where: { productId }, orderBy: { locationId: 'asc' }, select: { locationId: true } });
    await tx.product.update({ where: { id: productId }, data: { locationId: next?.locationId ?? null } });
  }
}
