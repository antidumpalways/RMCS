// Pesan grup karyawan setelah shift: "Update stok" berisi sisa stok fisik + Admin + Total saldo/kas.
// Bot menghitung barang yang laku dari selisih stok sistem dan stok hitungan, lalu mencocokkannya dengan uang terkumpul.
import { parseStockList, parseAmount, type StockListItem } from './stock-list';

export type CountMoney = { raw: string; amount: number | null; assumedThousands: boolean };
export type CountMessage = {
  items: StockListItem[];
  skipped: string[];
  /** Baris stok yang tidak terbaca; dilaporkan ke karyawan, tidak diam-diam dibuang. */
  invalid: string[];
  admin: CountMoney | null;
  total: CountMoney | null;
  /** Jumlah semua baris uang keluar (belanja dan sejenisnya). */
  expense: CountMoney | null;
  /** Kejadian uang di luar stok: uang masuk (bayar utang, HP laku), uang keluar (belanja), bon; masing-masing dengan keterangan. */
  events: CashEvent[];
  /** Baris inject yang diselipkan di laporan stok; harus dikirim terpisah. */
  injectLines?: string[];
};
export type CashEvent = { kind: 'in' | 'out' | 'bon'; money: CountMoney; note: string };

// Satu kejadian per baris, boleh diulang: "Uang masuk: 500 bayar utang pak Budi", "Uang keluar: 1190 belanja", "Bon: 200 bu Sari".
// Titik dua boleh tidak ditulis asalkan langsung diikuti angka ("Admin 82").
const SEPARATOR = String.raw`(?:\s*[:=]\s*|\s+(?=(?:rp\.?\s*)?\d))`;
const EVENT_LINE = new RegExp(String.raw`^(uang\s+masuk|pemasukan|uang\s+keluar|pengeluaran|biaya|belanja|bon|kasbon|piutang)` + SEPARATOR + '(.+)$', 'i');
// Pilihan pertama: bentuk gabungan "6 juta 500" / "6jt 500rb"; sesudah itu satu angka biasa.
const AMOUNT_NOTE = /^\s*((?:rp\.?\s*)?\d+\s*(?:jt|juta)\s*(?:\d{1,3}(?:[.,]\d{3})+|\d+\s*(?:rb|ribu|k)|\d{3,})(?![\p{L}\d])|(?:rp\.?\s*)?\d[\d.,]*\s*(?:rb|ribu|k|jt|juta)?)(?![\p{L}\d])\s*(.*)$/iu;
const COMPOUND = /^\s*(?:rp\.?\s*)?(\d+)\s*(?:jt|juta)\s*(\d{1,3}(?:[.,]\d{3})+|\d+)\s*(rb|ribu|k)?\s*$/i;
function eventKind(word: string): CashEvent['kind'] {
  if (/^(?:uang\s+masuk|pemasukan)/i.test(word)) return 'in';
  if (/^(?:bon|kasbon|piutang)/i.test(word)) return 'bon';
  return 'out';
}

const HEADER = /^(?:tolong\s+)?(?:update|updet|apdet)\s+(?:stok|stock)(?:\s+(?:akhir|fisik|sekarang|terbaru|shift|tutup|pagi|siang|sore|malam|begadang|bergadang|dini|buka|awal|mulai|serah|terima))*\s*[:.,-]*\s*/i;
// "Modal" yang ditulis karyawan berarti uang gabungan saldo + cash, sama seperti "Total".
const FINANCE_NAME = String.raw`(admin|total(?:\s+(?:saldo|kas|uang|akhir))*|modal(?:\s+(?:awal|akhir|saldo|kas|uang))*|saldo(?:\s+(?:total|akhir))*|kas)`;
const FINANCE_LINE = new RegExp('^' + FINANCE_NAME + SEPARATOR + '(.+)$', 'i');
// Isian template yang dibiarkan kosong ("Admin:") bukan barang.
const FINANCE_EMPTY = new RegExp('^(?:' + FINANCE_NAME + String.raw`|uang\s+masuk|uang\s+keluar|pengeluaran|bon)\s*[:=]\s*$`, 'i');
export const INJECT_WORD = /\binje(?:ct|k|ck)[a-z]*/i;

// Kop bisa menyebut pagi/buka (membuka shift) atau sore/tutup/akhir (menutup shift); tanpa penanda ditentukan dari keadaan shift.
export function countMode(text: string): 'open' | 'close' | null {
  const first = text.trim().split(/\r?\n/)[0] ?? '';
  const header = HEADER.exec(first)?.[0] ?? '';
  // Nama shift (pagi/sore/malam) hanya label. "buka" menyamakan stok awal; "tutup/akhir" memaksa laporan penutup.
  if (/\b(?:buka|awal|mulai)\b/i.test(header)) return 'open';
  if (/\b(?:tutup|akhir)\b/i.test(header)) return 'close';
  // Admin atau Uang keluar yang sudah terisi hanya ada pada laporan penutup shift.
  if (text.split(/\r?\n/).some(line => /^\s*(?:admin|uang\s+keluar|pengeluaran)(?:\s*[:=]\s*|\s+)(?:rp\.?\s*)?\d/i.test(line))) return 'close';
  return null;
}

// Nama shift dari kop ("Update stok malam" -> "malam"); dipakai sebagai label di laporan.
export function countShiftLabel(text: string): string | null {
  const first = text.trim().split(/\r?\n/)[0] ?? '';
  const header = HEADER.exec(first)?.[0] ?? '';
  const word = /\b(pagi|siang|sore|malam|begadang|bergadang|dini)\b/i.exec(header)?.[1]?.toLowerCase();
  return word ? (word === 'bergadang' ? 'begadang' : word) : null;
}

export function isCountMessage(text: string): boolean {
  const first = text.trim().split(/\r?\n/)[0] ?? '';
  return HEADER.test(first) && text.trim().split(/\r?\n/).length > 1 || (HEADER.test(first) && first.replace(HEADER, '').trim().length > 0);
}

// Angka kecil tanpa satuan pada isian uang ("Admin: 82", "Total: 34463") ditulis dalam ribuan oleh karyawan.
// Satuan eksplisit (rb, jt) dan angka bertitik ribuan dipakai apa adanya. Hasilnya selalu ditampilkan di draf untuk diperiksa.
export function hasExplicitUnit(raw: string): boolean {
  return /(?:rb|ribu|k|jt|juta)\b/i.test(raw) || /^\D*\d{1,3}(?:[.,]\d{3})+\D*$/.test(raw.trim());
}

// Saldo toko selalu jutaan. Catatan di bawah Rp 1 juta berasal dari angka ribuan yang dulu tersimpan mentah.
export const trueBalance = (stored: number) => stored > 0 && stored < 1_000_000 ? stored * 1000 : stored;

export function interpretMoney(raw: string, kind: 'admin' | 'total' | 'expense', reference: number | null = null): CountMoney {
  const text = raw.trim();
  // "6 juta 500" = 6.500.000. Ekor satu-dua angka tanpa satuan ("6 juta 5") ambigu, jadi ditanyakan.
  const compound = COMPOUND.exec(text);
  if (compound) {
    const rest = Number(compound[2].replace(/[.,]/g, '')), unit = !!compound[3];
    const tail = unit || rest < 1000 ? rest * 1000 : rest;
    const valid = (unit || compound[2].length >= 3) && tail < 1_000_000;
    return { raw: text, amount: valid ? Number(compound[1]) * 1_000_000 + tail : null, assumedThousands: false };
  }
  const explicit = parseAmount(text);
  const hasUnit = /(?:rb|ribu|k|jt|juta)\b/i.test(text) || /^\D*\d{1,3}(?:[.,]\d{3})+\D*$/.test(text);
  if (explicit === null) return { raw: text, amount: null, assumedThousands: false };
  // Total di bawah Rp 1 juta yang hanya bertitik ("41.985") tetap bisa berarti ribuan; satuan huruf (rb, jt) dipakai apa adanya.
  if (hasUnit && (kind !== 'total' || /[a-z]/i.test(text.replace(/^rp/i, '')) || explicit >= 1_000_000)) return { raw: text, amount: explicit, assumedThousands: false };
  const thousands = explicit * 1000;
  if (kind === 'total') {
    if (explicit >= 1_000_000) return { raw: text, amount: explicit, assumedThousands: false };
    // Bila saldo awal diketahui, pilih tafsiran yang masuk akal terhadapnya (0,2x-5x).
    if (reference && reference > 0) {
      const expected = trueBalance(reference);
      const plausible = (value: number) => value >= expected * 0.2 && value <= expected * 5;
      if (plausible(explicit)) return { raw: text, amount: explicit, assumedThousands: false };
      if (plausible(thousands)) return { raw: text, amount: thousands, assumedThousands: true };
      return { raw: text, amount: null, assumedThousands: false };
    }
    return explicit >= 1000 ? { raw: text, amount: thousands, assumedThousands: true } : { raw: text, amount: null, assumedThousands: false };
  }
  // Admin/pengeluaran per shift: di bawah Rp 1.000 pasti ribuan.
  return explicit < 1000 ? { raw: text, amount: thousands, assumedThousands: true } : { raw: text, amount: explicit, assumedThousands: false };
}

export function parseCountMessage(text: string, openingBalance: number | null = null): CountMessage | null {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length || !HEADER.test(lines[0])) return null;
  const rest = lines[0].replace(HEADER, '').trim();
  const body = rest ? [rest, ...lines.slice(1)] : lines.slice(1);
  const money: Partial<Record<'admin' | 'total' | 'expense', CountMoney>> = {};
  const stockLines: string[] = [], events: CashEvent[] = [], injectLines: string[] = [];
  for (const line of body) {
    const event = EVENT_LINE.exec(line);
    if (event) {
      const parts = AMOUNT_NOTE.exec(event[2]);
      const kind = eventKind(event[1]);
      events.push({ kind, money: interpretMoney(parts ? parts[1] : event[2], 'expense'), note: (parts?.[2] ?? '').trim().slice(0, 80) });
      continue;
    }
    if (FINANCE_EMPTY.test(line)) continue;
    const finance = FINANCE_LINE.exec(line);
    if (!finance) {
      if (INJECT_WORD.test(line)) injectLines.push(line.slice(0, 120));
      else stockLines.push(line);
      continue;
    }
    const key = /^admin/i.test(finance[1]) ? 'admin' : 'total';
    money[key] = interpretMoney(finance[2], key, key === 'total' ? openingBalance : null);
  }
  // Angka tanpa satuan 1.000-9.999 bisa berarti rupiah atau ribuan. Bila Total ditulis ribuan, berarti ribuan (1190 = 1.190.000);
  // bila Total ditulis penuh, ditanyakan. Angka 10.000 ke atas selalu rupiah ("82000" = Rp82.000).
  if (money.total && money.total.amount !== null) {
    const thousandsStyle = money.total.assumedThousands;
    const adjust = (entry: CountMoney): CountMoney => {
      if (entry.amount === null || entry.assumedThousands || hasExplicitUnit(entry.raw) || entry.amount < 1000 || entry.amount >= 10_000) return entry;
      return thousandsStyle ? { raw: entry.raw, amount: entry.amount * 1000, assumedThousands: true } : { raw: entry.raw, amount: null, assumedThousands: false };
    };
    if (money.admin) money.admin = adjust(money.admin);
    for (const event of events) event.money = adjust(event.money);
  }
  const outs = events.filter(event => event.kind === 'out' && event.money.amount !== null);
  if (outs.length) money.expense = { raw: outs.map(event => event.money.raw).join(' + '), amount: outs.reduce((sum, event) => sum + event.money.amount!, 0), assumedThousands: outs.some(event => event.money.assumedThousands) };
  const stock = stockLines.length ? parseStockList(stockLines.join('\n'), { lenient: true, tolerant: true }) : null;
  if (!stock && !money.admin && !money.total && !events.length && !injectLines.length) return null;
  return { items: stock?.items ?? [], skipped: stock?.skipped ?? [], invalid: stock?.invalid ?? [], admin: money.admin ?? null, total: money.total ?? null, expense: money.expense ?? null, events, ...(injectLines.length ? { injectLines } : {}) };
}

// ---------------------------------------------------------------------------------------------
// Dari hitungan stok ke barang laku
// ---------------------------------------------------------------------------------------------

export type CountProduct = { id: number; name: string; stock: number; sellPrice: bigint; validity: string | null; quota?: string | null };
export type CountSold = { productId: number; label: string; sold: number; counted: number; systemStock: number; price: bigint };

export function productLabel(product: Pick<CountProduct, 'name' | 'validity'>, duplicates: boolean): string {
  // Nama yang sama dipakai beberapa barang (mis. "Paket Data 10GB Three"): masa aktif membedakannya.
  return duplicates && product.validity && !product.name.toLowerCase().includes(product.validity.toLowerCase()) ? `${product.name} (${product.validity})` : product.name;
}

export type CountRaise = { productId: number; label: string; from: number; to: number };

export function soldFromCounts(
  counts: Array<{ item: StockListItem; product: CountProduct | null }>,
  catalog: CountProduct[],
): { sold: CountSold[]; unmatched: string[]; notes: string[]; same: number; raised: CountRaise[] } {
  const nameCount = new Map<string, number>();
  for (const product of catalog) nameCount.set(product.name.toLowerCase(), (nameCount.get(product.name.toLowerCase()) ?? 0) + 1);
  const sold = new Map<number, CountSold>(), unmatched: string[] = [], notes: string[] = [], raised: CountRaise[] = [];
  let same = 0;
  for (const { item, product } of counts) {
    if (!product) { unmatched.push(`${item.label} (${item.stock})`); continue; }
    const label = productLabel(product, (nameCount.get(product.name.toLowerCase()) ?? 0) > 1);
    if (item.stock === product.stock) { same++; continue; }
    if (item.stock > product.stock) { raised.push({ productId: product.id, label, from: product.stock, to: item.stock }); continue; }
    sold.set(product.id, { productId: product.id, label, sold: product.stock - item.stock, counted: item.stock, systemStock: product.stock, price: product.sellPrice });
  }
  return { sold: [...sold.values()], unmatched, notes, same, raised };
}

// Selisih uang yang setara dengan 1-3 pcs barang berharga jual tertentu: petunjuk salah hitung/barang keluar yang belum tercatat.
export function differenceHints(difference: bigint, products: Array<{ name: string; sellPrice: bigint }>): string[] {
  const abs = difference < 0n ? -difference : difference;
  if (abs <= 0n) return [];
  const hints: Array<{ text: string; qty: number }> = [];
  for (const product of products) {
    if (product.sellPrice <= 0n) continue;
    for (let qty = 1; qty <= 3; qty++) if (product.sellPrice * BigInt(qty) === abs) { hints.push({ text: `${qty} pcs ${product.name}`, qty }); break; }
  }
  return hints.sort((a, b) => a.qty - b.qty).slice(0, 3).map(hint => hint.text);
}

export function balanceExplanation(status: 'MATCH' | 'SHORT' | 'EXCESS', amount: string, hints: string[] = []): string {
  if (status === 'MATCH') return '';
  const hint = hints.length ? ` Selisih ini setara ${hints.join(' / ')}: mungkin salah hitung atau ada yang keluar belum tercatat.` : '';
  return status === 'EXCESS'
    ? `Uang lebih ${amount} dari perkiraan. Kemungkinan dari penjualan pertalite/aksesori yang tidak ikut dihitung, atau pembayaran bon. Kalau ada uang masuk lain (bayar utang, HP laku), tulis baris “Uang masuk: nominal keterangan”.${hint}`
    : `Uang kurang ${amount} dari perkiraan. Kemungkinan bon (belum dibayar), pengeluaran yang belum ditulis, atau barang keluar yang belum tercatat. Tulis dengan baris “Bon: nominal nama” atau “Uang keluar: nominal keterangan”.${hint}`;
}

// Dua baris hitungan yang cocok ke barang yang sama (mis. "IM3 4 GB 3 HARI" dan "IM3 10 GB 3 HARI", atau "Samsu Ketengan" dan
// "SAMSUE") tidak boleh saling menimpa: satu yang dipakai (yang kuotanya cocok, kalau tidak yang pertama), sisanya dianggap
// barang lain yang belum ada di katalog.
export function dedupeCounts<T extends { item: StockListItem; product: CountProduct | null }>(counts: T[]): { counts: T[]; notes: string[] } {
  const byProduct = new Map<number, number[]>();
  counts.forEach((entry, index) => { if (entry.product) byProduct.set(entry.product.id, [...(byProduct.get(entry.product.id) ?? []), index]); });
  const result = counts.map(entry => ({ ...entry })), notes: string[] = [];
  const quotaOf = (value: string) => [...value.matchAll(/(\d+(?:[.,]\d+)?)\s*gb/gi)].map(match => match[1].replace(',', '.'));
  for (const indexes of byProduct.values()) {
    if (indexes.length < 2) continue;
    const product = counts[indexes[0]].product!;
    const productQuota = product.quota ? quotaOf(product.quota) : [];
    const winner = indexes.find(index => productQuota.length && quotaOf(counts[index].item.label).some(q => productQuota.includes(q))) ?? indexes[0];
    const losers = indexes.filter(index => index !== winner);
    for (const index of losers) result[index].product = null;
    notes.push(`“${counts[winner].item.label}” dan “${losers.map(index => counts[index].item.label).join('”, “')}” sama-sama cocok ke ${product.name}. Yang dipakai: “${counts[winner].item.label}”; yang lain dianggap barang lain yang belum ada di katalog.`);
  }
  return { counts: result, notes };
}

const NEXT_SHIFT: Record<string, string> = { pagi: 'sore', siang: 'sore', sore: 'malam', malam: 'pagi', begadang: 'pagi', dini: 'pagi' };

// Satu laporan saat ganti shift menutup shift yang sedang berjalan dan memulai berikutnya. Nama di kop boleh nama shift yang
// selesai ("pagi" ditutup oleh pagi) atau nama shift yang masuk ("sore" melapor, berarti pagi selesai).
export function handoverLabels(runningLabel: string | null, messageLabel: string | null): { closing: string | null; next: string | null } {
  const running = runningLabel && runningLabel !== 'buka' ? runningLabel : null;
  const closing = running ?? messageLabel;
  const next = messageLabel && messageLabel !== closing ? messageLabel : closing ? NEXT_SHIFT[closing] ?? null : null;
  return { closing, next };
}
