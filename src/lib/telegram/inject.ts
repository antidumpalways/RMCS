// Inject voucher saat shift berjalan: voucher habis lalu diisi ulang memakai saldo toko.
//   Inject Axis 3 hari : 10
//   Inject:
//   Telkomsel 5 hari : 5 bayar 68rb      ("bayar" = total yang benar-benar dibayar; tanpa itu dipakai modal katalog)
// Setelah Simpan: stok bertambah dan saldo berkurang sebesar modalnya. Ini bukan pengeluaran: uang berubah menjadi stok.
import { prisma } from '@/lib/prisma';
import { setCombinedBalance } from '@/lib/services/combined-balance';
import { answerTelegramCallback, sendTelegramMessage, type InlineKeyboard } from './client';
import { formatTelegramRupiah } from './core';
import { resolveCountItems } from './count-extract';
import { INJECT_WORD, interpretMoney, isCountMessage, type CountMessage } from './group-count';
import { parseStockList, type StockListItem } from './stock-list';

const INJECT_TTL = 30 * 60_000;
const MAX_QTY = 10_000;
const NL = '\n';
const PAID = /\s*(?:[,;(]\s*)?\b(?:bayar(?:nya)?|dibayar|seharga|harga|modal(?:nya)?|total(?:\s+bayar)?)\s*[:=]?\s*((?:rp\.?\s*)?\d[\d.,]*\s*(?:rb|ribu|k|jt|juta)?)\s*\)?\s*$/i;
const FILLER = /\b(?:inje(?:ct|k|ck)[a-z]*|tolong|sudah|udah|tadi|barusan|baru|ya|bang|kak|pakai|pake|saldo)\b/gi;

export type InjectLine = { productId: number; name: string; qty: number; cost: string; catalogCost: string };
type InjectPayload = { version: 1; kind: 'STOCK_INJECT'; actorName: string; lines: InjectLine[] };

export function isInjectMessage(text: string): boolean {
  const lines = text.trim().split(/\r?\n/);
  const first = lines[0] ?? '';
  if (!INJECT_WORD.test(first) || /\?/.test(first) || isCountMessage(text)) return false;
  // "Uang keluar: 120rb inject" adalah catatan uang, bukan perintah inject.
  if (/^\s*(?:uang|pengeluaran|biaya|belanja|bon|kasbon|admin|total|susulan|rekap)\b/i.test(first)) return false;
  return lines.length > 1 || /\d/.test(first);
}

export function parseInjectMessage(text: string): { items: Array<StockListItem & { paid: number | null }>; invalid: string[] } {
  const paid = new Map<string, number>(), invalid: string[] = [], body: string[] = [];
  for (const raw of text.trim().split(/\r?\n/)) {
    let line = raw.trim();
    const price = PAID.exec(line);
    let amount: number | null = null;
    if (price) {
      amount = interpretMoney(price[1], 'expense').amount;
      // "bayar 1190" tanpa satuan bisa rupiah atau ribuan: jangan ditebak.
      if (amount === null || amount < 1000 || (amount < 10_000 && !/(?:rb|ribu|k|jt|juta)|[.,]\d{3}/i.test(price[1]) && !/^\D*\d{1,3}\D*$/.test(price[1]))) { invalid.push(raw.trim()); continue; }
      line = line.slice(0, price.index);
    }
    line = line.replace(FILLER, ' ').replace(/^[\s:.,\-]+/, '').replace(/^(?:voucher|vc|stok|stock)\b(?=\s*[:.\-]*\s*$|\s+\S)/i, '').replace(/^[\s:.,\-]+/, '').replace(/\s+/g, ' ').trim();
    if (!line) continue;
    if (amount !== null) paid.set(line, amount);
    body.push(line);
  }
  const parsed = body.length ? parseStockList(['Update stok', ...body].join(NL), { lenient: true, tolerant: true }) : null;
  return { items: (parsed?.items ?? []).map(item => ({ ...item, paid: paid.get(item.sourceText) ?? null })), invalid: [...invalid, ...(parsed?.invalid ?? [])] };
}

/** Inject yang sudah disimpan di grup ini sejak waktu tertentu. */
export async function injectsSince(chatId: bigint, since: Date): Promise<InjectLine[]> {
  const rows = await prisma.telegramDraft.findMany({ where: { chatId, kind: 'STOCK_INJECT', status: 'CONFIRMED', confirmedAt: { gte: since } }, select: { payload: true }, take: 100 });
  return rows.flatMap(row => (row.payload as unknown as InjectPayload).lines ?? []);
}

const injectKeyboard = (id: string): InlineKeyboard => ({ inline_keyboard: [[{ text: '✅ Simpan inject', callback_data: 'rcms:inj:ok:' + id }, { text: 'Batal', callback_data: 'rcms:inj:no:' + id }]] });
const FORMAT = ['Contoh:', 'Inject Axis 3 hari : 10', '', 'atau beberapa sekaligus:', 'Inject:', 'Axis 3 hari : 10', 'Telkomsel 5 hari : 5 bayar 68rb', '(angka = jumlah yang di-inject; "bayar" = total uang yang dipakai bila beda dari modal biasa)'].join(NL);

export async function handleInjectMessage(chatId: bigint, actor: { identityId: string; displayName: string; linkedUserId: number | null }, text: string, shiftStart: Date | null) {
  const parsed = parseInjectMessage(text);
  if (!parsed.items.length) return sendTelegramMessage(chatId, 'Inject belum terbaca, belum ada yang disimpan.' + NL + FORMAT);
  const message: CountMessage = { items: parsed.items, skipped: [], invalid: [], admin: null, total: null, expense: null, events: [] };
  const { counts } = await resolveCountItems(message);
  const ids = counts.flatMap(entry => entry.product ? [entry.product.id] : []);
  const products = new Map((await prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, stock: true, costPrice: true } })).map(product => [product.id, product]));
  const lines: InjectLine[] = [], preview: string[] = [], problems: string[] = [];
  for (const { item, product } of counts) {
    const row = product ? products.get(product.id) : undefined;
    const paid = (item as StockListItem & { paid: number | null }).paid;
    if (!row) { problems.push(`${item.label} (${item.stock}) — belum ada di katalog atau namanya kurang jelas`); continue; }
    if (item.stock < 1 || item.stock > MAX_QTY) { problems.push(`${item.label} (${item.stock}) — jumlah tidak masuk akal`); continue; }
    if (paid === null && row.costPrice <= 0n) { problems.push(`${row.name} — modalnya belum tercatat, tulis “bayar …” di belakang barisnya`); continue; }
    if (lines.some(line => line.productId === row.id)) { problems.push(`${item.label} — barang yang sama ditulis dua kali, gabungkan jumlahnya`); continue; }
    const catalogCost = row.costPrice * BigInt(item.stock), cost = paid === null ? catalogCost : BigInt(paid);
    lines.push({ productId: row.id, name: row.name, qty: item.stock, cost: cost.toString(), catalogCost: catalogCost.toString() });
    preview.push(`• ${row.name}: +${item.stock} (stok ${row.stock} → ${row.stock + item.stock}), saldo ${formatTelegramRupiah(cost)}${paid === null ? '' : ' (sesuai yang ditulis)'}`);
  }
  // Bila ada baris yang bermasalah, jangan simpan sebagian: uang dan stok harus lengkap.
  if (problems.length || parsed.invalid.length) {
    return sendTelegramMessage(chatId, ['Inject belum disimpan. Perbaiki baris ini lalu kirim ulang semuanya:', ...problems.map(item => '• ' + item), ...parsed.invalid.slice(0, 6).map(item => '• tidak terbaca: ' + item), '', FORMAT].join(NL));
  }
  const total = lines.reduce((sum, line) => sum + BigInt(line.cost), 0n);
  const earlier = await injectsSince(chatId, shiftStart ?? new Date(Date.now() - 12 * 3_600_000));
  const repeated = lines.filter(line => earlier.some(old => old.productId === line.productId && old.qty === line.qty));
  const payload: InjectPayload = { version: 1, kind: 'STOCK_INJECT', actorName: actor.displayName, lines };
  const draft = await prisma.telegramDraft.create({ data: { userId: actor.linkedUserId, telegramIdentityId: actor.identityId, chatId, kind: 'STOCK_INJECT', payload: payload as object, status: 'PENDING', expiresAt: new Date(Date.now() + INJECT_TTL) }, select: { id: true } });
  const out = ['💉 INJECT VOUCHER (belum disimpan)', ...preview, '', 'Saldo yang terpakai: ' + formatTelegramRupiah(total)];
  if (repeated.length) out.push('', `⚠️ Inject yang sama sudah disimpan di shift ini (${repeated.map(line => `${line.name} +${line.qty}`).join(', ')}). Simpan hanya kalau memang inject lagi.`);
  out.push('', 'Tekan Simpan: stok bertambah dan uang seharusnya otomatis berkurang. Jangan ditulis lagi di “Uang keluar” atau “Tambah stok”.');
  return sendTelegramMessage(chatId, out.join(NL), injectKeyboard(draft.id));
}

export async function handleInjectCallback(c: { id: string; data?: string; message?: { chat: { id: number | string } } }, notifyOwners: (text: string) => Promise<void>) {
  const match = /^rcms:inj:(ok|no):([A-Za-z0-9_-]{10,40})$/.exec(c.data ?? '');
  if (!match || !c.message) return answerTelegramCallback(c.id, 'Tombol tidak dikenali.');
  const chatId = BigInt(c.message.chat.id), draftId = match[2];
  const row = await prisma.telegramDraft.findUnique({ where: { id: draftId } });
  const payload = row?.payload as Partial<InjectPayload> | undefined;
  if (!row || row.kind !== 'STOCK_INJECT' || row.chatId !== chatId || row.status !== 'PENDING' || row.expiresAt <= new Date() || payload?.kind !== 'STOCK_INJECT' || !Array.isArray(payload.lines)) {
    return answerTelegramCallback(c.id, 'Inject ini sudah diproses atau kedaluwarsa. Tidak ada perubahan.');
  }
  if (match[1] === 'no') {
    await prisma.telegramDraft.updateMany({ where: { id: draftId, status: 'PENDING' }, data: { status: 'CANCELLED' } });
    await answerTelegramCallback(c.id, 'Dibatalkan.');
    return sendTelegramMessage(chatId, 'Inject dibatalkan. Stok dan saldo tidak berubah.');
  }
  const lines = payload.lines, applied: string[] = [];
  const total = lines.reduce((sum, line) => sum + BigInt(line.cost), 0n);
  let saved = false;
  try {
    saved = await prisma.$transaction(async tx => {
      const claimed = await tx.telegramDraft.updateMany({ where: { id: draftId, chatId, kind: 'STOCK_INJECT', status: 'PENDING', expiresAt: { gt: new Date() } }, data: { status: 'CONFIRMED', confirmedAt: new Date() } });
      if (claimed.count !== 1) return false;
      for (const line of lines) {
        if (!Number.isSafeInteger(line.productId) || !Number.isSafeInteger(line.qty) || line.qty < 1 || line.qty > MAX_QTY || !/^\d{1,13}$/.test(line.cost)) throw new Error('INJECT_INVALID');
        const product = await tx.product.update({ where: { id: line.productId }, data: { stock: { increment: line.qty } }, select: { name: true, stock: true } });
        await tx.inventoryMovement.create({ data: { productId: line.productId, type: 'IN', qty: line.qty, costAtTime: BigInt(line.cost) / BigInt(line.qty), note: `Inject saldo Telegram ${payload.actorName ?? ''}`.trim(), userId: null } });
        applied.push(`• ${product.name}: +${line.qty} → stok ${product.stock}`);
      }
      // Uang berubah menjadi stok: saldo gabungan berkurang, tanpa dicatat sebagai pengeluaran.
      await setCombinedBalance(tx, { deltaBalance: -total, createdById: null, sourceDraftId: draftId, note: `Inject voucher oleh ${payload.actorName ?? 'karyawan'}` });
      return true;
    }, { isolationLevel: 'Serializable', timeout: 20000 });
  } catch (error) {
    if ((error as { code?: string }).code !== 'P2034') throw error;
    return answerTelegramCallback(c.id, 'Ada yang menyimpan bersamaan. Tekan Simpan sekali lagi.');
  }
  if (!saved) return answerTelegramCallback(c.id, 'Inject ini sudah diproses. Tidak ditambah dua kali.');
  await answerTelegramCallback(c.id, 'Tersimpan.');
  await sendTelegramMessage(chatId, ['✅ INJECT TERSIMPAN', ...applied, 'Saldo terpakai: ' + formatTelegramRupiah(total) + ' (sudah dihitung, jangan ditulis lagi).'].join(NL));
  // Modal yang ditulis beda lebih dari 10% dari katalog diberi tanda untuk owner.
  const unusual = lines.filter(line => { const normal = BigInt(line.catalogCost), gap = BigInt(line.cost) - normal; return normal > 0n && (gap < 0n ? -gap : gap) * 10n > normal; });
  try {
    await notifyOwners(['💉 INJECT VOUCHER DARI GRUP', 'Oleh: ' + (payload.actorName ?? 'karyawan'), ...applied, 'Saldo terpakai: ' + formatTelegramRupiah(total),
      ...unusual.map(line => `⚠️ ${line.name}: dibayar ${formatTelegramRupiah(BigInt(line.cost))}, modal katalog ${formatTelegramRupiah(BigInt(line.catalogCost))}.`)].join(NL));
  } catch { /* Info untuk owner hanya pelengkap. */ }
}
