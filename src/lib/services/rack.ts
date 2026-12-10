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
