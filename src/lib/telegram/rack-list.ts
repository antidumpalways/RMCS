// Membaca daftar barang per rak dari owner. Murni (tanpa database).
//   Rak A1
//   Silikon Vivo Y12 : 4
//   Silikon Oppo A57 : 3
//   Modal 5rb, jual 15rb
import { isUncounted } from '@/lib/services/uncounted';
import { parseAmount } from './stock-list';

/** qty null: barang tanpa hitungan (silikon/casing), hanya letaknya yang dicatat. */
export type RackItem = { name: string; qty: number | null; rack: string; costPrice: number | null; sellPrice: number | null };
export type RackList = { items: RackItem[]; errors: string[] };

// Kode rak seperti A1, B-4, atau angka saja ("Rak 2").
const HEADER = /^(?:(?:isi|input|stok)\s+)?rak\s+([a-z]{0,2}\s?-?\s?\d{1,3})\s*:?$/i;
const ITEM = /^(.+?)\s*[:=]\s*(\d{1,6})\s*(?:pcs|pc|unit|biji|buah)?$/i;
const PRICE_LINE_START = /^(?:harga\s+)?(?:modal|beli|jual|harga)\b/i;

/** "nama : jumlah", atau nama saja untuk silikon/casing. */
function readItem(line: string): { name: string; qty: number | null } | null {
  const counted = ITEM.exec(line);
  const name = (counted?.[1] ?? line).replace(/\s+/g, ' ').trim();
  // "Silikon X 3 pcs" tanpa titik dua ditolak, supaya jumlahnya tidak ikut jadi nama barang.
  if (isUncounted(name) && !PRICE_LINE_START.test(name) && (counted || !/[:=]|\b(?:pcs|pc|unit|biji|buah)$/i.test(name))) return { name, qty: null };
  return counted ? { name, qty: Number(counted[2]) } : null;
}
const PRICE_LINE = /^(?:harga\s+)?(?:modal|beli|jual|harga)\b/i;
const MONEY = '((?:rp\\.?\\s*)?(?:\\d+(?:[.,]\\d+)?\\s*(?:rb|ribu|k|jt|juta)(?![a-z\\d])|\\d{1,3}(?:[.,]\\d{3})+|\\d+))';
const COST = new RegExp('\\b(?:modal|beli)\\s*[:=]?\\s*' + MONEY, 'i');
const SELL = new RegExp('\\b(?:harga\\s+jual|jual|harga(?!\\s+(?:modal|beli)))\\s*[:=]?\\s*' + MONEY, 'i');

const squash = (value: string) => value.toLocaleLowerCase('id-ID').replace(/[^\p{L}\p{N}]+/gu, '');
const linesOf = (text: string) => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

export function isRackList(text: string): boolean {
  const lines = linesOf(text);
  return HEADER.test(lines[0] ?? '') && lines.slice(1).some(line => readItem(line) !== null);
}

const rackCode = (value: string) => value.replace(/[\s-]+/g, '').toUpperCase();

/** Pesan yang hanya berisi "Rak A1": permintaan melihat isi rak. */
export function parseRackView(text: string): string | null {
  const lines = linesOf(text);
  const header = lines.length === 1 ? HEADER.exec(lines[0]) : null;
  return header ? rackCode(header[1]) : null;
}

type Price = { costPrice: number | null; sellPrice: number | null };

function parsePrice(line: string): Price | null {
  const read = (pattern: RegExp) => {
    const match = pattern.exec(line);
    if (!match) return null;
    const amount = parseAmount(match[1].trim());
    return amount !== null && amount >= 100 && amount <= 1_000_000_000 ? amount : NaN;
  };
  const costPrice = read(COST), sellPrice = read(SELL);
  const leftover = line.replace(COST, ' ').replace(SELL, ' ').replace(/[\s,;.|\-]+/g, '');
  if (Number.isNaN(costPrice) || Number.isNaN(sellPrice) || (costPrice === null && sellPrice === null) || leftover) return null;
  return { costPrice, sellPrice };
}

/** Satu baris harga berlaku untuk raknya; bila hanya ada satu baris harga di seluruh pesan, berlaku untuk semua rak. */
export function parseRackList(text: string): RackList {
  const sections: Array<{ rack: string; items: Array<{ name: string; qty: number | null }>; price: Price | null }> = [];
  const errors: string[] = [], seen = new Set<string>();
  for (const raw of linesOf(text)) {
    const header = HEADER.exec(raw);
    if (header) { sections.push({ rack: rackCode(header[1]), items: [], price: null }); continue; }
    const section = sections[sections.length - 1];
    const line = raw.replace(/^(?:[-•*]|\d{1,2}[.)])\s+/, '');
    if (section && PRICE_LINE.test(line)) {
      const price = parsePrice(line);
      if (!price) errors.push(`${raw} — harga tidak terbaca. Contoh: “Modal 5rb, jual 15rb”.`);
      else if (section.price) errors.push(`${raw} — rak ${section.rack} sudah punya baris harga.`);
      else section.price = price;
      continue;
    }
    const item = readItem(line);
    const name = item?.name ?? '';
    if (!section || !item || name.length > 100 || !/\p{L}/u.test(name)) { errors.push(`${raw} — tulis “nama barang : jumlah”.`); continue; }
    if (seen.has(squash(name))) { errors.push(`${name} — ditulis dua kali.`); continue; }
    seen.add(squash(name));
    section.items.push({ name, qty: item.qty });
  }
  const prices = sections.flatMap(section => section.price ? [section.price] : []);
  const shared = prices.length === 1 ? prices[0] : null;
  const items = sections.flatMap(section => section.items.map(item => ({ ...item, rack: section.rack,
    costPrice: (section.price ?? shared)?.costPrice ?? null, sellPrice: (section.price ?? shared)?.sellPrice ?? null })));
  if (!items.length && !errors.length) errors.push('Belum ada barang yang tertulis.');
  if (items.length > 80) errors.push('Maksimal 80 barang per pesan.');
  return { items, errors };
}
