import test from 'node:test';
import assert from 'node:assert/strict';
import { exactNameProduct, voucherVariant } from './variant-guard';

process.env.DATABASE_URL ??= 'postgresql://x:x@127.0.0.1:1/x';
const catalog = [
  { id: 1, name: 'Telkomsel 5 Hari', quota: '7GB' }, { id: 2, name: 'Telkomsel 5GB 5 Hari', quota: '5GB' },
  { id: 3, name: 'IM3 3 Hari', quota: '4GB' }, { id: 4, name: 'Axis 3 Hari', quota: null },
  { id: 5, name: 'Samsu Ketengan', quota: null }, { id: 6, name: 'Samsue', quota: null },
];

test('varian voucher dengan provider dan hari sama dibedakan lewat GB', () => {
  assert.equal(voucherVariant('TELKOMSEL 5GB 5 HARI', catalog)?.id, 2);
  assert.equal(voucherVariant('Telkomsel 5 hari 5 gb', catalog)?.id, 2);
  assert.equal(voucherVariant('TELKOMSEL 7 GB 5 HARI', catalog)?.id, 1);
  assert.equal(voucherVariant('TELKOMSEL 5 HARI', catalog)?.id, 1);
  // Kuota harian berubah: tetap ke voucher umum.
  assert.equal(voucherVariant('TELKOMSEL 8GB 5 HARI', catalog)?.id, 1);
  // Hanya satu barang untuk provider dan hari itu: pencocokan biasa yang memutuskan.
  assert.equal(voucherVariant('IM3 10GB 3 HARI', catalog), undefined);
  assert.equal(voucherVariant('AXIS 3 HARI', catalog), undefined);
  assert.equal(voucherVariant('SAMSUE', catalog), undefined);
});

test('varian yang semuanya bernama GB tidak ditebak', () => {
  const sized = [{ id: 1, name: 'By.U 9GB 3 Hari' }, { id: 2, name: 'By.U 5GB 3 Hari' }];
  assert.equal(voucherVariant('BY U 9GB 3 HARI', sized)?.id, 1);
  assert.equal(voucherVariant('BY U 3 HARI', sized), null);
});

test('nama persis menang atas kemiripan', () => {
  assert.equal(exactNameProduct('SAMSUE', catalog)?.id, 6);
  assert.equal(exactNameProduct('samsu ketengan', catalog)?.id, 5);
  assert.equal(exactNameProduct('samsu', catalog), null);
});

test('daftar "Barang baru" dibaca per baris dengan judul kategori', async () => {
  const { isNewProductList, parseNewProductList } = await import('./owner-new-items');
  const text = ['Barang baru:', 'Telkomsel 5GB 5 hari : modal 60rb jual 65rb stok 20', 'IM3 10GB 3 hari : jual 30rb modal 27rb stok 0', 'ROKOK :', 'Batangan OB : modal 1500 jual 2000 stok 4', 'Batangan PRG : jual 1.500', 'Samsue : modal 20rb'].join('\n');
  assert.ok(isNewProductList(text));
  const parsed = parseNewProductList(text);
  assert.deepEqual(parsed.items.map(item => [item.name, item.group, item.costPrice, item.sellPrice, item.stock]), [
    ['Telkomsel 5GB 5 Hari', null, 60_000, 65_000, 20], ['IM3 10GB 3 Hari', null, 27_000, 30_000, 0],
    ['Batangan OB', 'ROKOK', 1500, 2000, 4], ['Batangan PRG', 'ROKOK', null, 1500, null],
  ]);
  assert.equal(parsed.invalid.length, 1);
  assert.ok(!isNewProductList('tambah barang baru charger vivo'));
  assert.ok(!isNewProductList('Update harga:\nAxis 3 hari : 15rb'));
});
