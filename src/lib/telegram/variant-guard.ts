// "BATANGAN FELOZ" (rokok eceran per batang) adalah barang lain dari "FELOZ" (bungkus). Baris yang menyebut eceran/batangan
// tidak boleh dicocokkan ke barang yang namanya tidak memuat kata itu, apa pun yang mencocokkannya (aturan, alias, AI).
const LOOSE = /\b(batangan|ketengan|eceran|ecer|satuan)\b/i;

export function looseUnitConflict(label: string, productName: string): boolean {
  const word = LOOSE.exec(label)?.[1];
  if (!word) return false;
  return !new RegExp(`\\b${word}\\b`, 'i').test(productName);
}

// ---------------------------------------------------------------------------------------------
// Dua voucher dengan provider dan masa aktif sama tetapi kuota beda (Telkomsel 5GB dan 7GB 5 hari) dibedakan lewat GB.
// ---------------------------------------------------------------------------------------------

type VariantProduct = { id: number; name: string; quota?: string | null };

const GB = /(\d+(?:[.,]\d+)?)\s*gb\b/gi;
const squash = (value: string) => value.toLocaleLowerCase('id-ID').replace(/(\d)\s*hr\b/g, '$1 hari').replace(/[^a-z0-9]+/g, '');
const gigabytes = (value: string) => [...value.matchAll(GB)].map(match => match[1].replace(',', '.'));
const withoutGb = (value: string) => value.replace(GB, ' ');

/** Barang yang namanya persis sama (spasi dan huruf besar diabaikan). null bila tidak ada atau lebih dari satu. */
export function exactNameProduct<T extends VariantProduct>(label: string, products: T[]): T | null {
  const found = products.filter(product => squash(product.name) === squash(label));
  return found.length === 1 ? found[0] : null;
}

/**
 * Memilih varian voucher. undefined: bukan urusan varian (hanya satu barang untuk provider dan masa aktif itu), pakai
 * pencocokan biasa. null: ada beberapa varian tetapi tidak bisa dipastikan, jangan ditebak.
 */
export function voucherVariant<T extends VariantProduct>(label: string, products: T[]): T | null | undefined {
  if (!/\d\s*(?:hari|hr)\b/i.test(label)) return undefined;
  const key = squash(withoutGb(label));
  const family = products.filter(product => squash(withoutGb(product.name)) === key);
  if (family.length < 2) return undefined;
  const asked = gigabytes(label);
  if (asked.length) {
    const same = family.filter(product => gigabytes(`${product.name} ${product.quota ?? ''}`).some(value => asked.includes(value)));
    if (same.length === 1) return same[0];
    if (same.length > 1) return null;
  }
  // Barang tanpa GB di namanya adalah voucher umum yang kuotanya bisa berubah.
  const general = family.filter(product => !gigabytes(product.name).length);
  return general.length === 1 ? general[0] : null;
}
