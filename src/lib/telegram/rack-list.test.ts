import test from 'node:test';
import assert from 'node:assert/strict';
import { namedProduct } from './group-routing';
import { parsePhotoCaption } from './photo-caption';
import { isRackList, parseRackList, parseRackView } from './rack-list';

test('daftar per rak: harga bersama berlaku untuk semua rak', () => {
  const text = 'Rak A1\nSilikon Vivo Y12 : 4\nSilikon Oppo A57: 3 pcs\n\nrak b-2:\nSilikon Redmi 12C = 5\nModal 5rb, jual 15rb';
  assert.equal(isRackList(text), true);
  const { items, errors } = parseRackList(text);
  assert.deepEqual(errors, []);
  assert.deepEqual(items.map(item => [item.rack, item.name, item.qty, item.costPrice, item.sellPrice]), [
    ['A1', 'Silikon Vivo Y12', null, 5000, 15000], ['A1', 'Silikon Oppo A57', null, 5000, 15000], ['B2', 'Silikon Redmi 12C', null, 5000, 15000]]);
});

test('harga per rak tidak menular, dan baris salah dilaporkan', () => {
  const { items, errors } = parseRackList('Rak A1\nSilikon A : 1\njual 15rb\nRak A2\nSilikon B : 2\njual 20.000\nRak A3\nSilikon C : 1\nSilikon D 3 pcs\nsilikon c : 2');
  assert.deepEqual(items.map(item => item.sellPrice), [15000, 20000, null]);
  assert.equal(errors.length, 2);
});

test('pesan lain tidak dianggap daftar rak', () => {
  for (const text of ['Rak HP : 5', 'Update stok\nSilikon A : 2', 'pindahkan Silikon A ke Rak A1', 'Rak A1']) assert.equal(isRackList(text), false, text);
});

test('"Rak A1" saja berarti melihat isi rak', () => {
  for (const [text, rack] of [['Rak A1', 'A1'], ['RAK a-1:', 'A1'], ['stok rak B2', 'B2']]) assert.equal(parseRackView(text), rack, text);
  for (const text of ['Rak HP', 'Rak A1\nSilikon A : 1', 'pindah ke Rak A1']) assert.equal(parseRackView(text), null, text);
});

test('nama barang saja di grup dikenali sebagai pertanyaan', () => {
  const names = ['Silikon Vivo Y20', 'Silikon Vivo Y20 Hitam'];
  for (const text of ['Silikon Vivo y20', 'silikon vivo y20?', ' SILIKON VIVO Y20 ?']) assert.equal(namedProduct(text, names), 'Silikon Vivo Y20', text);
  for (const text of ['silikon vivo y20 2 pcs', 'silikon vivo', 'tadi silikon vivo y20 laku', 'Silikon Vivo Y20\nSilikon Vivo Y20 Hitam']) assert.equal(namedProduct(text, names), null, text);
});

test('silikon ditulis tanpa jumlah, barang lain tetap wajib jumlah', () => {
  const text = 'Rak A1\nSilikon Vivo Y12\nSoftcase Oppo A57 : 9\nCharger Vivo : 2\njual 15rb';
  assert.equal(isRackList('Rak A1\nSilikon Vivo Y12'), true);
  const { items, errors } = parseRackList(text);
  assert.deepEqual(errors, []);
  assert.deepEqual(items.map(item => [item.name, item.qty]), [['Silikon Vivo Y12', null], ['Softcase Oppo A57', null], ['Charger Vivo', 2]]);
  assert.equal(parseRackList('Rak A1\nCharger Vivo\njual 15rb').errors.length, 1);
});

test('lokasi di keterangan foto', () => {
  assert.deepEqual(parsePhotoCaption('Tambah aksesoris\nCharger Vivo 18W\nJual: 35rb\nStok: 5\nLokasi: A1'),
    { kind: 'create', name: 'Charger Vivo 18W', category: 'aksesoris', costPrice: null, sellPrice: 35000, stock: 5, location: 'A1' });
  assert.deepEqual(parsePhotoCaption('Foto: Charger Vivo 18W\nLokasi: A1'), { kind: 'attach', name: 'Charger Vivo 18W', location: 'A1' });
  assert.deepEqual(parsePhotoCaption('Foto: Rak HP'), { kind: 'attach', name: 'Rak HP' });
});
