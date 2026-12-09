// Owner mengisi banyak barang tanpa foto per rak: draf dulu, disimpan setelah tombol ditekan.
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { findOrCreateRack, rackNames } from '@/lib/services/rack';
import { answerTelegramCallback, sendTelegramLongMessage, sendTelegramMessage } from './client';
import { ACCESSORY } from './photo-caption';
import { parseRackList } from './rack-list';

const KIND = 'OWNER_RACK';
const TTL = 30 * 60_000;
const idr = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 });
const squash = (value: string) => value.toLocaleLowerCase('id-ID').replace(/[^\p{L}\p{N}]+/gu, '');

type Plan =
  | { type: 'create'; name: string; qty: number; rack: string; costPrice: number; sellPrice: number }
  | { type: 'update'; productId: number; name: string; qty: number; rack: string; expectedStock: number; expectedLocationId: number | null };

class Stale extends Error {}

export async function handleOwnerRackList(chatId: bigint, text: string) {
  const { items, errors } = parseRackList(text);
  const products = await prisma.product.findMany({ select: { id: true, name: true, stock: true, locationId: true, location: { select: { name: true } } } });
  const plans: Plan[] = [], lines: string[] = [];
  for (const item of items) {
    const found = products.filter(product => squash(product.name) === squash(item.name));
    if (found.length > 1) { errors.push(`${item.name} — ada ${found.length} barang bernama sama di katalog.`); continue; }
    const product = found[0];
    if (product) {
      plans.push({ type: 'update', productId: product.id, name: product.name, qty: item.qty, rack: item.rack, expectedStock: product.stock, expectedLocationId: product.locationId });
      lines.push(`• ${product.name}: stok ${product.stock} → ${item.qty}, lokasi ${product.location?.name ?? '-'} → ${item.rack}`);
    } else if (item.sellPrice === null) {
      errors.push(`${item.name} — barang baru, harga jualnya belum ditulis.`);
    } else {
      plans.push({ type: 'create', name: item.name, qty: item.qty, rack: item.rack, costPrice: item.costPrice ?? 0, sellPrice: item.sellPrice });
      lines.push(`• ${item.name} (baru): stok ${item.qty}, jual ${idr.format(item.sellPrice)}, modal ${idr.format(item.costPrice ?? 0)}, lokasi ${item.rack}`);
    }
  }
  if (errors.length) {
    return sendTelegramLongMessage(chatId, ['Belum ada yang disimpan. Perbaiki lalu kirim ulang seluruh daftarnya:', ...errors.map(error => '• ' + error)].join('\n'));
  }
  const draft = await prisma.telegramDraft.create({ data: { chatId, kind: KIND, status: 'PENDING', expiresAt: new Date(Date.now() + TTL),
    payload: { plans } as unknown as Prisma.InputJsonValue }, select: { id: true } });
  const notes = plans.some(plan => plan.type === 'update') ? '\n\nHarga barang yang sudah ada tidak diubah.' : '';
  await sendTelegramLongMessage(chatId, `Draf isi rak (${plans.length} barang):\n${lines.join('\n')}${notes}`);
  return sendTelegramMessage(chatId, 'Simpan daftar di atas?', { inline_keyboard: [
    [{ text: 'Ya, simpan', callback_data: `rcms:owner:rack:save:${draft.id}` }],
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
      const row = await tx.product.create({ data: { name: plan.name, categoryId: await category(plan.name), locationId, costPrice: BigInt(plan.costPrice), sellPrice: BigInt(plan.sellPrice), stock: plan.qty, minStock: 1 }, select: { id: true } });
      if (plan.qty > 0) await tx.inventoryMovement.create({ data: { productId: row.id, type: 'IN', qty: plan.qty, costAtTime: BigInt(plan.costPrice), note, userId: null } });
      continue;
    }
    const current = await tx.product.findUnique({ where: { id: plan.productId }, select: { costPrice: true } });
    const changed = await tx.product.updateMany({ where: { id: plan.productId, stock: plan.expectedStock, locationId: plan.expectedLocationId }, data: { stock: plan.qty, locationId } });
    if (!current || changed.count !== 1) throw new Stale(plan.name);
    const diff = plan.qty - plan.expectedStock;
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
  const match = /^rcms:owner:rack:(save|cancel):([A-Za-z0-9_-]{10,40})$/.exec(callback.data ?? '');
  if (!match) return answerTelegramCallback(callback.id, 'Tombol tidak valid.');
  const [, action, id] = match, chatId = BigInt(ownerId);
  const open = { id, chatId, kind: KIND, status: 'PENDING', expiresAt: { gt: new Date() } };
  const inactive = () => answerTelegramCallback(callback.id, 'Draf sudah diproses atau kedaluwarsa. Kirim ulang daftarnya bila perlu.');
  if (action === 'cancel') {
    const cancelled = await prisma.telegramDraft.updateMany({ where: open, data: { status: 'CANCELLED' } });
    return cancelled.count ? answerTelegramCallback(callback.id, 'Dibatalkan.') : inactive();
  }
  let plans: Plan[] | null;
  try {
    plans = await prisma.$transaction(async tx => {
      const claimed = await tx.telegramDraft.updateMany({ where: open, data: { status: 'CONFIRMED', confirmedAt: new Date() } });
      if (claimed.count !== 1) return null;
      const draft = await tx.telegramDraft.findUnique({ where: { id }, select: { payload: true } });
      const list = (draft!.payload as unknown as { plans: Plan[] }).plans;
      await apply(tx, list, ownerId);
      return list;
    }, { timeout: 30_000 });
  } catch (error) {
    if (!(error instanceof Stale)) throw error;
    await answerTelegramCallback(callback.id, 'Belum disimpan.');
    return sendTelegramMessage(chatId, `Belum ada yang disimpan: data “${error.message}” sudah berubah sejak draf dibuat. Kirim ulang daftarnya.`);
  }
  if (!plans) return inactive();
  await answerTelegramCallback(callback.id, 'Tersimpan.');
  return sendTelegramMessage(chatId, `✅ ${plans.length} barang tersimpan di rak ${rackNames(plans.map(plan => plan.rack))}.`);
}
