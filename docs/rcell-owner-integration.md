# Integrasi owner RCELL AI Dot — tahap 1 (staging read-only)

Acuan: `RMCS-Blueprint-Produksi.md`. Baseline kode: `6f4293e` (sama dengan HEAD saat mulai, tidak ada perbedaan).
Branch: `rcell-staging-readonly`. Belum di-push, merge, deploy, atau menyentuh database mana pun selain database uji lokal.

## 1. Matriks route – service – model – test

| Operasi | Service | Model dibaca | Logika lama yang dipakai ulang | Test | Status |
|---|---|---|---|---|---|
| `get_business_summary` | `services/business-read.ts` | Settings, SaleTransaction, ServiceTransaction, Expense, Debt, DebtPayment, Product, BalanceAdjustment, TelegramShiftReport, TelegramInventoryPosting, TelegramReportCorrection, ShiftClosure | `computeTransactionStats`, `computeProductStats`, `getLowStockProducts`, `cashPosition`, `combinedBalanceFrom`, `sumRecapReports` | parity + database kosong | Jalan |
| `search_products` | `services/catalog-read.ts` | Product, Category, Location, ProductQuota, ProductPhoto, AssistantFeedback | `exactNameProduct`, `voucherVariant`, `strictProductMatch`, `rankCatalogProducts` | pencarian | Jalan |
| `list_records` | `services/records-read.ts` | per `kind` | `reportedRecapTotal` | pagination + filter | Jalan; `incomes` dimatikan |
| `get_financial_audit` | `services/financial-audit.ts` | rekap, tutup shift web, mutasi stok, opname, koreksi, retur, penyesuaian, draf shift | — | audit | Jalan; saldo elektronik belum bisa diaudit |
| `prepare/commit/status/cancel` | — | tidak ada | — | ditolak tanpa mutasi | Dimatikan |

Semua lewat `app/api/integrations/rcell/v1/[operation]/route.ts` → `lib/integrations/rcell/handler.ts`.

Perubahan pada kode lama (perilaku tetap, hanya agar bisa dibaca tanpa menulis):
`automation.ts` — `computeProductStats`, `getLowStockProducts`, `computeTransactionStats` menerima client; rumus kas
dipindah ke `cashPosition`. `services/combined-balance.ts` — rumus dipindah ke `combinedBalanceFrom`.

## 2. Fungsi owner aktif vs alur karyawan

**Owner (target digantikan Dot, masih hidup di Telegram):** ringkasan/laporan, nilai stok, stok menipis, piutang, saldo,
update stok/harga/modal/margin, barang baru + foto, koreksi katalog, tambah/koreksi stok, penjualan/retur/bon,
pengeluaran/fee, tutup shift web, opname, tinjau selisih/persetujuan, aturan toko (memori/alias), undo, owner digest.

**Karyawan (tidak diubah):** rekap/serah terima "Update stok", barang masuk, inject voucher, uang masuk/keluar/bon,
susulan, cek harga dan tanya barang di grup.

Tahap 1 hanya mencakup sisi **baca** dari daftar owner. Belum setara: persetujuan, aturan/memori toko, digest, undo,
dan semua penulisan.

## 3. Perbedaan yang harus dipahami (dibekukan di tes)

- **Dua sumber penjualan.** PWA membuat `SaleTransaction` dengan modal/harga snapshot. Rekap Telegram membuat
  `TelegramShiftReport` + posting stok; tidak membuat `SaleTransaction`. Nilai jual barang rekap hanya total
  (`balanceReconciliation.itemSales`), modalnya dari `InventoryMovement.costAtTime`.
- **Admin.** PWA: `ServiceTransaction.profit`. Rekap: `totals.service_fee`; bila tidak ditulis, dihitung dari sisa uang
  (`adminAuto`) dan ikut masuk `service_fee`.
- **Saldo.** Rekap Telegram hanya mencatat saldo **gabungan**. Kas dan elektronik fisik tidak terpisah.
- **Piutang** bukan pendapatan saat dibuat; pembayaran menambah kas.
- **Inject voucher** mengubah saldo menjadi stok lewat `BalanceAdjustment` + mutasi `IN`; bukan pengeluaran.
- **Penutupan shift.** `ShiftClosure` (web) dan `TelegramShiftReport` (grup) tidak punya ID bersama; audit hanya
  menandai yang berdekatan.
- **Waktu.** Disimpan UTC, periode dihitung per tanggal WIB `[mulai, akhir)`. Shift yang melewati tengah malam masuk
  tanggal saat rekapnya dikonfirmasi.

## 4. Autentikasi

HMAC-SHA256 (`signature.ts`), skew ±60 detik, nonce unik di tabel `RcellNonce` (anti-replay lintas instance dan batas
60/menit), binding `RcellBinding` → user owner aktif dan toko yang sama, diperiksa setiap permintaan. Cookie PWA dan
konteks Telegram tidak dipakai. Rotasi: `RCELL_KEYS` boleh berisi dua kunci. Cabut: `rcell-bind.ts revoke`.
Integrasi mati kecuali `RCELL_INTEGRATION_ENABLED=true` **dan** `RCELL_INTEGRATION_ENV` bernilai `staging` atau `production`
(keduanya hanya baca).

## 4b. Keputusan owner sesudah tahap 1

- Dot akan menjadi satu-satunya alat, untuk owner **dan** karyawan; web dan bot Telegram ditinggalkan.
- Web sudah ditutup lewat `src/middleware.ts` (hanya webhook, cron, integrasi yang dilayani).
- Laporan diinginkan dikirim ke email.
- Konsekuensi yang belum dikerjakan: akses karyawan (binding sekarang hanya owner), operasi tulis dan persetujuannya,
  alur shift/inject/barang masuk, foto produk (masih tersimpan sebagai file Telegram; jangan hapus bot sebelum dipindah),
  dan ringkasan harian.

## 4c. Menyalakan di database asli (baca saja)

1. Isi di Vercel: `RCELL_INTEGRATION_ENABLED=true`, `RCELL_INTEGRATION_ENV=production`, `RCELL_KEYS`, `RCELL_AUDIENCE`,
   `RCELL_STORE_ID`, `RCELL_CURSOR_SECRET`, lalu redeploy.
2. Daftarkan ID pengguna Sites milik owner lewat SQL editor database:

```sql
INSERT INTO "RcellBinding" (id, subject, "userId", "storeId", scopes)
SELECT 'owner-dot-1', '<ID_DARI_DOT>', id, '<RCELL_STORE_ID>', ARRAY['read']
FROM "User" WHERE role = 'owner' AND active ORDER BY id LIMIT 1;
```

3. Cabut kapan saja: `UPDATE "RcellBinding" SET active = false, "revokedAt" = now();`

Batas yang diketahui: permintaan dengan tanda tangan salah tidak dibatasi lajunya oleh aplikasi (andalkan platform);
`list_records` jenis `shifts` mengambil cadangan 50 baris per sumber untuk penggabungan.

Approval proof spike (langkah 5 prompt) **belum dilakukan**: butuh Dot dan Site staging.

## 5. Skema dan deploy

Migrasi tambahan: `prisma/migrations/20261208000000_rcell_owner_integration/` (hanya `RcellBinding`, `RcellNonce`).

**Peringatan:** `.github/workflows/sync-schema.yml` menjalankan `prisma db push` ke `DATABASE_URL` produksi setiap ada
push ke `main` yang mengubah `prisma/schema.prisma`. **Merge branch ini ke `main` = mengubah skema produksi** (dua tabel
kosong). Jangan merge tanpa keputusan terpisah.

Temuan audit migrasi: `ProductQuota` dan `ProductPhoto` ada di skema tetapi tidak punya file migrasi.

## 6. Menjalankan staging

Butuh database Postgres **baru dan kosong** serta deployment terpisah dari produksi.

```
DATABASE_URL=<staging> npx prisma db push
RCELL_INTEGRATION_ENV=staging DATABASE_URL=<staging> npx tsx scripts/rcell-seed-staging.ts
RCELL_INTEGRATION_ENV=staging RCELL_STORE_ID=<toko> DATABASE_URL=<staging> npx tsx scripts/rcell-bind.ts add --subject <id-site> --owner owner-uji
```

Isi `RCELL_*` (lihat `.env.example`) di environment staging, lalu uji:
`npx tsx scripts/rcell-call.ts get_business_summary '{}'`.

## 7. Cara tes

```
npm run test:rcell                       # tanpa database
DATABASE_URL=<postgres lokal sekali pakai> npx prisma db push --skip-generate
DATABASE_URL=<sama> npm run test:rcell:db   # menolak database non-lokal; mengosongkan tabel
npm run test:telegram && npm run test:assistant && npm run typecheck
```

## 8. Hasil uji tahap 1

- `typecheck` bersih; `test:rcell` 5/5; `test:rcell:db` 9/9 (Postgres tiruan di memori, PGlite); `test:telegram` 223/223;
  `test:assistant` 7/7.
- **Tidak diuji:** `next build` (gagal karena disk mesin penuh, bukan galat kompilasi yang teramati), panggilan HTTP
  lewat server Next, Postgres sungguhan, beban/latensi, query plan, adapter Sites, Dot desktop/HP.

## 9. Fallback, flag, rollback

- Matikan: kosongkan `RCELL_INTEGRATION_ENABLED` (semua operasi menjadi 404). Cabut identitas: `rcell-bind.ts revoke`.
- PWA dan Telegram tidak bergantung pada integrasi ini.
- Rollback kode: tidak merge, atau revert commit. Dua tabel tambahan boleh dibiarkan; jangan drop otomatis.
- Backup/restore produksi belum dilatih; wajib sebelum tahap 3.

## 10. Keputusan owner yang masih dibutuhkan

1. Izin membuat deployment dan database **staging** terpisah.
2. Definisi laba bersih gabungan, dan apakah web app masih dipakai mencatat.
3. Kategori "pendapatan lain" (saat ini `incomes` dimatikan).
4. Kas dan elektronik: apakah akan dihitung terpisah saat serah terima.
5. Kebijakan approval/idempotensi dan ambang step-up (sebelum tahap tulis).
6. ID shift kanonis antara web dan Telegram.
7. Cakupan audit dan retensinya.
