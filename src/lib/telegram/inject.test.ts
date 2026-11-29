import test from 'node:test';
import assert from 'node:assert/strict';
import { countMode, parseCountMessage } from './group-count';
import { isLikelySaleNote } from './item-line';
import { applyExtraction, emptyRecap } from './recap';

process.env.DATABASE_URL ??= 'postgresql://x:x@127.0.0.1:1/x';
const NL = String.fromCharCode(10);
const count = (...lines: string[]) => parseCountMessage(lines.join(NL), 34_000_000);

test('pesan inject dikenali, catatan uang dan laporan stok tidak', async () => {
  const { isInjectMessage, parseInjectMessage } = await import('./inject');
  for (const text of ['Inject Axis 3 hari : 10', 'injek axis 3 hari 10', 'sudah inject telkomsel 5 hari 5', ['Inject:', 'Axis 3 hari : 10'].join(NL)]) {
    assert.ok(isInjectMessage(text), text);
    assert.equal(isLikelySaleNote(text), false, text);
  }
  for (const text of ['Uang keluar: 120rb inject', 'sudah inject belum?', 'inject dulu ya', ['Update stok', 'Axis 3 hari : 3', 'Inject Axis 3 hari : 10'].join(NL), 'axis 3 hari 2 pcs']) {
    assert.equal(isInjectMessage(text), false, text);
  }
  const parsed = parseInjectMessage(['Inject voucher:', 'Axis 3 hari : 10', 'Telkomsel 5 hari : 5 bayar 68rb', 'XL 7 hari 2 (modal 30)'].join(NL));
  assert.deepEqual(parsed.items.map(item => [item.label, item.stock, item.paid]), [['Axis 3 hari', 10, null], ['Telkomsel 5 hari', 5, 68_000], ['XL 7 hari', 2, 30_000]]);
  assert.deepEqual(parseInjectMessage('inject voucher axis 3 hari 10').items.map(item => [item.label, item.stock]), [['axis 3 hari', 10]]);
  assert.equal(parseInjectMessage('Inject Axis 3 hari : 10 bayar 1190').items.length, 0);
});

test('angka admin dan uang keluar tidak lagi meleset seribu kali', () => {
  const thousands = count('Update stok', 'Admin: 82000', 'Uang keluar: 1190', 'Total: 34447');
  assert.deepEqual([thousands?.admin?.amount, thousands?.expense?.amount], [82_000, 1_190_000]);
  const full = count('Update stok', 'Uang keluar: 1190', 'Total: 34.447.000');
  assert.equal(full?.events[0].money.amount, null);
  assert.equal(count('Update stok', 'Uang keluar: 1.190.000', 'Total: 34.447.000')?.expense?.amount, 1_190_000);
  assert.equal(count('Update stok', 'Uang keluar: 15000', 'Total: 34.447.000')?.expense?.amount, 15_000);
});

test('Admin tanpa titik dua tetap terbaca, isian kosong bukan barang, baris inject dipisahkan', () => {
  const message = count('Update stok', 'Axis 3 hari : 3', 'Admin 82', 'Uang keluar 50rb parkir', 'Inject Axis 3 hari : 10', 'Total 34447');
  assert.deepEqual([message?.admin?.amount, message?.expense?.amount, message?.total?.amount], [82_000, 50_000, 34_447_000]);
  assert.deepEqual(message?.items.map(item => item.label), ['Axis 3 hari']);
  assert.deepEqual(message?.injectLines, ['Inject Axis 3 hari : 10']);
  const empty = count('Update stok', 'Axis 3 hari : 3', 'Admin:', 'Uang keluar:', 'Total: 34447');
  assert.deepEqual([empty?.admin, empty?.items.length, empty?.invalid.length], [null, 1, 0]);
  assert.equal(countMode(['Update stok', 'Admin 82'].join(NL)), 'close');
});

test('laporan hitung yang dikirim ulang menggantikan angka dan peringatan lama', () => {
  const first = applyExtraction(emptyRecap(), { replaceInventory: true, notes: ['n'], entries: [{ category: 'expense', label: 'pengeluaran', amount: '120000', operation: 'set' }], unresolved: ['hapus baris itu'] }, 'a');
  const second = applyExtraction(first, { replaceInventory: true, notes: ['n'], entries: [{ category: 'total_balance', label: 'saldo total', amount: '34447000', operation: 'set' }], unresolved: [] }, 'b');
  assert.deepEqual(second.entries.map(entry => entry.category), ['total_balance']);
  assert.deepEqual(second.unresolved, []);
});
