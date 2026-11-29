// Owner menambahkan beberapa barang baru sekaligus, satu baris per barang, tanpa AI:
//   Barang baru:
//   Telkomsel 5GB 5 hari : modal 60rb jual 65rb stok 20
//   ROKOK :
//   Batangan OB : modal 1500 jual 2000 stok 4
import { prisma } from '@/lib/prisma';
import { loadQuotas, saveQuotas } from '@/lib/services/product-quota';
import { sendTelegramLongMessage } from './client';
import { parseNewProductSpec } from './new-product';
import { parsePhotoCaption } from './photo-caption';

const HEADER = /^(?:tolong\s+)?(?:(?:tambah(?:kan|in)?|input)\s+)?(?:barang|produk)\s+baru\s*[:\-]?\s*/i;
// Judul kategori di antara baris barang: "ROKOK :", "Voucher".
const GROUP = /^([\p{L}][\p{L}\s&]{1,30}?)\s*:?$/u;
const NL = '\n';
const idr = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 });
const squash = (value: string) => value.toLocaleLowerCase('id-ID').replace(/[^\p{L}\p{N}]+/gu, '');

export type NewItem = { name: string; group: string | null; costPrice: number | null; sellPrice: number; stock: number | null };

export function isNewProductList(text: string): boolean {
  const lines = text.trim().split(/\r?\n/);
  return HEADER.test(lines[0] ?? '') && lines.length > 1 && lines.some(line => /\bjual\b|\bharga\b/i.test(line) && /\d/.test(line));
}

export function parseNewProductList(text: string): { items: NewItem[]; invalid: string[] } {
  const lines = text.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const rest = lines[0].replace(HEADER, '');
  const items: NewItem[] = [], invalid: string[] = [];
  let group: string | null = null;
  for (const raw of [rest, ...lines.slice(1)].filter(Boolean)) {
    const line = raw.replace(/^(?:[-•*]|\d{1,2}[.)])\s+/, '');
    const title = GROUP.exec(line);
    if (title) { group = title[1].trim(); continue; }
    const parsed = parsePhotoCaption(line);
    if (parsed?.kind !== 'create') { invalid.push(`${raw}${parsed?.kind === 'invalid' ? ' — ' + parsed.reason : ' — tulis “nama : modal … jual … stok …”'}`); continue; }
    const name = parsed.name.replace(/(\d)\s*(?:hari|hr)\b/gi, '$1 Hari');
    items.push({ name, group: parsed.category ?? group, costPrice: parsed.costPrice, sellPrice: parsed.sellPrice, stock: parsed.stock });
  }
  return { items, invalid };
}

type Category = { id: number; name: string };

// Voucher dikenali dari masa aktif, rokok eceran dari katanya; selain itu memakai judul kategori yang ditulis owner.
function pickCategory(item: NewItem, categories: Category[]): Category | null {
  const find = (word: string) => categories.find(category => squash(category.name) === squash(word))
    ?? categories.find(category => squash(category.name).includes(squash(word)) || squash(word).includes(squash(category.name))) ?? null;
  if (item.group) return find(item.group);
  if (/\d\s*hari\b/i.test(item.name)) return find('voucher');
  if (/\b(?:rokok|batangan|ketengan|samsue?)\b/i.test(item.name)) return find('rokok');
  return null;
}

export async function handleNewProductList(chatId: bigint, ownerId: number, text: string) {
  const { items, invalid } = parseNewProductList(text);
  const [categories, existing, quotas] = await Promise.all([
    prisma.category.findMany({ select: { id: true, name: true }, orderBy: { sortOrder: 'asc' } }),
    prisma.product.findMany({ select: { id: true, name: true } }),
    loadQuotas(),
  ]);
  const names = new Set(existing.map(product => squash(product.name)));
  const created: string[] = [], skipped: string[] = [], missingCost: string[] = [];
  for (const item of items) {
    if (names.has(squash(item.name))) { skipped.push(`${item.name} — sudah ada; ubah lewat “Update harga/modal/stok”`); continue; }
    const category = pickCategory(item, categories);
    if (!category) { skipped.push(`${item.name} — kategorinya belum jelas. Tulis judul kategori di atasnya (pilihan: ${categories.map(entry => entry.name).join(', ') || 'belum ada'})`); continue; }
    const spec = /\d\s*hari\b/i.test(item.name) ? parseNewProductSpec(item.name, item.group) : null;
    const cost = BigInt(item.costPrice ?? 0), stock = item.stock ?? 0;
    const product = await prisma.$transaction(async tx => {
      const row = await tx.product.create({ data: { name: item.name, categoryId: category.id, provider: spec?.provider ?? null, validity: spec?.validity ?? null,
        costPrice: cost, sellPrice: BigInt(item.sellPrice), stock, minStock: 3 }, select: { id: true } });
      if (stock > 0) await tx.inventoryMovement.create({ data: { productId: row.id, type: 'IN', qty: stock, costAtTime: cost, note: 'Stok awal barang baru Telegram owner ' + ownerId, userId: null } });
      return row;
    });
    if (spec?.quota && !quotas.has(product.id)) await saveQuotas([{ productId: product.id, quota: spec.quota }]);
    names.add(squash(item.name));
    if (item.costPrice === null) missingCost.push(item.name);
    created.push(`• ${item.name} · ${category.name} · modal ${idr.format(cost)} · jual ${idr.format(item.sellPrice)} · stok ${stock}${item.costPrice !== null && item.sellPrice < item.costPrice ? ' ⚠️ jual di bawah modal' : ''}`);
  }
  const problems = [...skipped, ...invalid];
  return sendTelegramLongMessage(chatId, [
    created.length ? `🆕 Barang baru disimpan (${created.length}):${NL}${created.join(NL)}${NL}Salah tulis? Kirim “hapus <nama barang>”.` : 'Belum ada barang yang disimpan.',
    missingCost.length ? `Modal belum diisi (Rp 0): ${missingCost.join(', ')}. Isi lewat “Update modal”.` : '',
    problems.length ? `⚠️ Belum disimpan:${NL}${problems.map(line => '• ' + line).join(NL)}` : '',
  ].filter(Boolean).join(NL + NL));
}
