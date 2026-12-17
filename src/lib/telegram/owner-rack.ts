// Owner melihat, mengisi, dan mengganti isi rak (barang tanpa foto): draf dulu, disimpan setelah tombol ditekan.
// Silikon/casing boleh ada di beberapa rak: menulisnya di rak lain MENAMBAH rak, tidak memindahkan.
// Barang lain tetap satu rak: menulisnya di rak lain memindahkan.
import { isUncounted } from '@/lib/services/uncounted';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { addRack, extraRacks, findOrCreateRack, findRack, rackLabel, rackNames, removeRack } from '@/lib/services/rack';
import { answerTelegramCallback, sendTelegramLongMessage, sendTelegramMessage } from './client';
import { ACCESSORY } from './photo-caption';
import { parseRackList } from './rack-list';

const KIND = 'OWNER_RACK';
const TTL = 30 * 60_000;
const idr = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 });
const squash = (value: string) => value.toLocaleLowerCase('id-ID').replace(/[^\p{L}\p{N}]+/gu, '');

type Plan =
  | { type: 'create'; name: string; qty: number | null; rack: string; costPrice: number; sellPrice: number }
  | { type: 'update'; mode?: 'move' | 'add'; productId: number; name: string; qty: number | null; rack: string; expectedStock: number; expectedLocationId: number | null };

/** Barang yang sekarang ada di rak itu tetapi tidak ditulis di daftar baru. */
type Leftover = { productId: number; name: string; locationId: number; rack: string };

class Stale extends Error {}

export async function handleOwnerRackView(chatId: bigint, rack: string) {
  const location = await findRack(prisma, rack);
  let products: Array<{ name: string; stock: number }> = [];
  if (location) {
    try {
      products = await prisma.product.findMany({ where: { OR: [{ locationId: location.id }, { racks: { some: { locationId: location.id } } }] }, select: { name: true, stock: true }, orderBy: { name: 'asc' } });
    } catch {
      products = await prisma.product.findMany({ where: { locationId: location.id }, select: { name: true, stock: true }, orderBy: { name: 'asc' } });
    }
  }
  if (!products.length) return sendTelegramMessage(chatId, `Rak ${rack} belum ada isinya. Untuk mengisi, kirim:\n\nRak ${rack}\nnama barang\njual 15rb`);
  await sendTelegramLongMessage(chatId, `Rak ${rack}\n${products.map(product => isUncounted(product.name) ? product.name : `${product.name} : ${product.stock}`).join('\n')}`);
  return sendTelegramMessage(chatId, 'Untuk mengubah isinya: salin daftar di atas, edit, lalu kirim lagi.');
}

export async function handleOwnerRackList(chatId: bigint, text: string) {
  const { items, errors } = parseRackList(text);
  const products = await prisma.product.findMany({ select: { id: true, name: true, stock: true, locationId: true, location: { select: { id: true, name: true } } } });
  const extra = await extraRacks(prisma, products.filter(product => isUncounted(product.name)).map(product => product.id));
  const racksOf = (product: (typeof products)[number]) => {
    const all = new Map<number, string>();
    if (product.location) all.set(product.location.id, product.location.name);
    for (const rack of extra.get(product.id) ?? []) all.set(rack.id, rack.name);
    return all;
  };
  const rackIds = new Map<string, number | null>();
  const rackId = async (rack: string) => { if (!rackIds.has(rack)) rackIds.set(rack, (await findRack(prisma, rack))?.id ?? null); return rackIds.get(rack)!; };
  const plans: Plan[] = [], lines: string[] = [];
  for (const item of items) {
    const found = products.filter(product => squash(product.name) === squash(item.name));
    if (found.length > 1) { errors.push(`${item.name} — ada ${found.length} barang bernama sama di katalog.`); continue; }
    const product = found[0];
    if (product && isUncounted(product.name)) {
      const here = racksOf(product), id = await rackId(item.rack);
      plans.push({ type: 'update', mode: 'add', productId: product.id, name: product.name, qty: null, rack: item.rack, expectedStock: product.stock, expectedLocationId: product.locationId });
      lines.push(id !== null && here.has(id) ? `• ${product.name}: sudah di rak ${item.rack}` : `• ${product.name}: tambah rak ${item.rack}${here.size ? ` (sekarang: ${rackLabel(null, [...here].map(([rid, name]) => ({ id: rid, name })))})` : ''}`);
    } else if (product) {
      plans.push({ type: 'update', mode: 'move', productId: product.id, name: product.name, qty: item.qty, rack: item.rack, expectedStock: product.stock, expectedLocationId: product.locationId });
      lines.push(`• ${product.name}: ${item.qty === null ? '' : `stok ${product.stock} → ${item.qty}, `}lokasi ${product.location?.name ?? '-'} → ${item.rack}`);
    } else if (item.sellPrice === null) {
      errors.push(`${item.name} — barang baru, harga jualnya belum ditulis.`);
    } else {
      plans.push({ type: 'create', name: item.name, qty: item.qty, rack: item.rack, costPrice: item.costPrice ?? 0, sellPrice: item.sellPrice });
      lines.push(`• ${item.name} (baru): ${item.qty === null ? '' : `stok ${item.qty}, `}jual ${idr.format(item.sellPrice)}, modal ${idr.format(item.costPrice ?? 0)}, lokasi ${item.rack}`);
    }
  }
  if (errors.length) {
    return sendTelegramLongMessage(chatId, ['Belum ada yang disimpan. Perbaiki lalu kirim ulang seluruh daftarnya:', ...errors.map(error => '• ' + error)].join('\n'));
  }
  const listed = new Set(plans.flatMap(plan => plan.type === 'update' ? [plan.productId] : []));
  const leftovers: Leftover[] = [];
  for (const rack of new Set(plans.map(plan => plan.rack))) {
    const id = await rackId(rack);
    if (id === null) continue;
    for (const product of products) {
      if (racksOf(product).has(id) && !listed.has(product.id)) leftovers.push({ productId: product.id, name: product.name, locationId: id, rack });
    }
  }
  const draft = await prisma.telegramDraft.create({ data: { chatId, kind: KIND, status: 'PENDING', expiresAt: new Date(Date.now() + TTL),
    payload: { plans, leftovers } as unknown as Prisma.InputJsonValue }, select: { id: true } });
  const notes = plans.some(plan => plan.type === 'update') ? '\n\nHarga barang yang sudah ada tidak diubah. Silikon yang sudah di rak lain tetap di sana (rak ini ditambahkan).' : '';
  const others = leftovers.length ? `\n\nSekarang juga ada di rak itu tetapi tidak kamu tulis (${leftovers.length}):\n${leftovers.map(item => `• ${item.name} (rak ${item.rack})`).join('\n')}` : '';
  await sendTelegramLongMessage(chatId, `Draf isi rak (${plans.length} barang):\n${lines.join('\n')}${others}${notes}`);
  return sendTelegramMessage(chatId, 'Simpan daftar di atas?', { inline_keyboard: [
    [{ text: leftovers.length ? 'Simpan, yang lain tetap di rak' : 'Ya, simpan', callback_data: `rcms:owner:rack:save:${draft.id}` }],
    ...(leftovers.length ? [[{ text: 'Simpan, yang lain keluar dari rak', callback_data: `rcms:owner:rack:swap:${draft.id}` }]] : []),
    [{ text: 'Batal', callback_data: `rcms:owner:rack:cancel:${draft.id}` }],
  ] });
}

async function apply(tx: Prisma.TransactionClient, plans: Plan[], ownerId: number) {
  const category = await rackCategory(tx);
  const note = 'Isi rak Telegram owner ' + ownerId;
  const existing = new Set((await tx.product.findMany({ select: { name: true } })).map(product => squash(product.name)));
  const racks = new Map<string, number>();
  for (const plan of plans) {
    let locationId = racks.get(plan.rack);
    if (locationId === undefined) racks.set(plan.rack, locationId = (await findOrCreateRack(tx, plan.rack)).id);
    if (plan.type === 'create') {
      if (existing.has(squash(plan.name))) throw new Stale(plan.name);
      const row = await tx.product.create({ data: { name: plan.name, categoryId: await category(plan.name), locationId, costPrice: BigInt(plan.costPrice), sellPrice: BigInt(plan.sellPrice), stock: plan.qty ?? 0, minStock: 1 }, select: { id: true } });
      if (isUncounted(plan.name)) await tx.productRack.create({ data: { productId: row.id, locationId } });
      if (plan.qty !== null && plan.qty > 0) await tx.inventoryMovement.create({ data: { productId: row.id, type: 'IN', qty: plan.qty, costAtTime: BigInt(plan.costPrice), note, userId: null } });
      continue;
    }
    if (plan.mode === 'add') { await addRack(tx, plan.productId, locationId); continue; }
    const current = await tx.product.findUnique({ where: { id: plan.productId }, select: { costPrice: true } });
    const changed = await tx.product.updateMany({ where: { id: plan.productId, stock: plan.expectedStock, locationId: plan.expectedLocationId }, data: { ...(plan.qty === null ? {} : { stock: plan.qty }), locationId } });
    if (!current || changed.count !== 1) throw new Stale(plan.name);
    const diff = plan.qty === null ? 0 : plan.qty - plan.expectedStock;
    if (diff !== 0) await tx.inventoryMovement.create({ data: { productId: plan.productId, type: 'ADJUST', qty: diff, costAtTime: current.costPrice, note, userId: null } });
  }
}

// Silikon/casing masuk kategorinya sendiri bila ada; selain itu kategori aksesoris.
async function rackCategory(tx: Prisma.TransactionClient) {
  const categories = await tx.category.findMany({ select: { id: true, name: true }, orderBy: { sortOrder: 'asc' } });
  let accessory = categories.find(category => ACCESSORY.test(category.name))?.id;
  return async (name: string) => {
    const own = /silikon|silicon|case|casing/i.test(name) ? categories.find(category => /silikon|silicon|case|casing/i.test(category.name))?.id : undefined;
    return own ?? (accessory ??= (await tx.category.create({ data: { name: 'Aksesoris' }, select: { id: true } })).id);
  };
}

export async function handleOwnerRackCallback(callback: { id: string; data?: string }, ownerId: number) {
  const match = /^rcms:owner:rack:(save|swap|cancel):([A-Za-z0-9_-]{10,40})$/.exec(callback.data ?? '');
  if (!match) return answerTelegramCallback(callback.id, 'Tombol tidak valid.');
  const [, action, id] = match, chatId = BigInt(ownerId);
  const open = { id, chatId, kind: KIND, status: 'PENDING', expiresAt: { gt: new Date() } };
  const inactive = () => answerTelegramCallback(callback.id, 'Draf sudah diproses atau kedaluwarsa. Kirim ulang daftarnya bila perlu.');
  if (action === 'cancel') {
    const cancelled = await prisma.telegramDraft.updateMany({ where: open, data: { status: 'CANCELLED' } });
    return cancelled.count ? answerTelegramCallback(callback.id, 'Dibatalkan.') : inactive();
  }
  let saved: { plans: Plan[]; removed: number } | null;
  try {
    saved = await prisma.$transaction(async tx => {
      const claimed = await tx.telegramDraft.updateMany({ where: open, data: { status: 'CONFIRMED', confirmedAt: new Date() } });
      if (claimed.count !== 1) return null;
      const draft = await tx.telegramDraft.findUnique({ where: { id }, select: { payload: true } });
      const { plans, leftovers = [] } = draft!.payload as unknown as { plans: Plan[]; leftovers?: Leftover[] };
      await apply(tx, plans, ownerId);
      // Keluar dari rak hanya mengosongkan lokasi; barang dan stoknya tetap ada.
      const out = action === 'swap' ? leftovers : [];
      for (const item of out) {
        const product = await tx.product.findUnique({ where: { id: item.productId }, select: { name: true } });
        if (!product) throw new Stale(item.name);
        if (isUncounted(product.name)) { await removeRack(tx, item.productId, item.locationId); continue; }
        const moved = await tx.product.updateMany({ where: { id: item.productId, locationId: item.locationId }, data: { locationId: null } });
        if (moved.count !== 1) throw new Stale(item.name);
      }
      return { plans, removed: out.length };
    }, { timeout: 30_000 });
  } catch (error) {
    if (!(error instanceof Stale)) throw error;
    await answerTelegramCallback(callback.id, 'Belum disimpan.');
    return sendTelegramMessage(chatId, `Belum ada yang disimpan: data “${error.message}” sudah berubah sejak draf dibuat. Kirim ulang daftarnya.`);
  }
  if (!saved) return inactive();
  const { plans, removed } = saved;
  await answerTelegramCallback(callback.id, 'Tersimpan.');
  return sendTelegramMessage(chatId, `✅ ${plans.length} barang tersimpan di rak ${rackNames(plans.map(plan => plan.rack))}.${removed ? ` ${removed} barang lain dikeluarkan dari rak (stoknya tetap).` : ''}`);
}
