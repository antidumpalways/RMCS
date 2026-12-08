// Data SINTETIS untuk staging RCELL. Menolak berjalan bila database sudah berisi barang atau user.
//   npx tsx scripts/rcell-seed-staging.ts
import { prisma } from '../src/lib/prisma';

async function main() {
  if (process.env.RCELL_INTEGRATION_ENV !== 'staging') throw new Error('Hanya untuk staging: set RCELL_INTEGRATION_ENV=staging.');
  if (await prisma.product.count() || await prisma.user.count()) throw new Error('Database tidak kosong. Seed sintetis hanya untuk database staging baru.');
  const at = (daysAgo: number, hour = 10) => new Date(Date.now() - daysAgo * 86_400_000 - (24 - hour) * 60_000);
  await prisma.settings.upsert({ where: { id: 1 }, update: {}, create: { id: 1, storeName: 'TOKO UJI', cashInitial: 1_000_000n, balanceInitial: 5_000_000n } });
  const owner = await prisma.user.create({ data: { username: 'owner-uji', pin: 'tidak-dipakai', role: 'owner' } });
  const staff = await prisma.user.create({ data: { username: 'karyawan-uji', pin: 'tidak-dipakai', role: 'karyawan' } });
  const voucher = await prisma.category.create({ data: { name: 'Voucher' } }), accessory = await prisma.category.create({ data: { name: 'Aksesoris' } });
  const product = (name: string, categoryId: number, stock: number, cost: bigint, sell: bigint, extra: object = {}) =>
    prisma.product.create({ data: { name, categoryId, stock, costPrice: cost, sellPrice: sell, minStock: 3, ...extra } });
  const axis = await product('Axis 3 Hari', voucher.id, 12, 12_000n, 15_000n, { provider: 'Axis', validity: '3 hari' });
  await product('Telkomsel 5 Hari', voucher.id, 2, 16_000n, 20_000n, { provider: 'Telkomsel', validity: '5 hari' });
  await product('Telkomsel 5GB 5 Hari', voucher.id, 9, 15_000n, 18_000n, { provider: 'Telkomsel', validity: '5 hari' });
  const charger = await product('Charger Uji 18W', accessory.id, 0, 20_000n, 35_000n);
  await prisma.saleTransaction.create({ data: { userId: staff.id, totalRevenue: 30_000n, totalProfit: 6_000n, createdAt: at(1),
    items: { create: [{ productId: axis.id, qty: 2, priceAtSale: 15_000n, costAtSale: 12_000n, revenue: 30_000n, profit: 6_000n }] } } });
  await prisma.serviceTransaction.create({ data: { userId: staff.id, count: 3, profit: 15_000n, createdAt: at(1) } });
  await prisma.expense.create({ data: { userId: staff.id, name: 'Parkir uji', amount: 5_000n, createdAt: at(1) } });
  const debt = await prisma.debt.create({ data: { customer: 'Pelanggan Uji', amount: 50_000n, paid: 20_000n, createdAt: at(2) } });
  await prisma.debtPayment.create({ data: { debtId: debt.id, amount: 20_000n, createdAt: at(1) } });
  await prisma.inventoryMovement.create({ data: { productId: charger.id, type: 'IN', qty: 5, costAtTime: 20_000n, createdAt: at(3) } });
  console.log(`Seed sintetis selesai. Owner uji: ${owner.username}. Daftarkan binding dengan scripts/rcell-bind.ts.`);
}

main().catch(error => { console.error((error as Error).message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
