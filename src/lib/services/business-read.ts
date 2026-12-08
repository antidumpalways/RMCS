// get_business_summary: angka per sumber, tanpa menggabungkan dua cara pencatatan yang belum setara.
//   web_app        : SaleTransaction / ServiceTransaction / Expense (PWA dan asisten)
//   telegram_recap : TelegramShiftReport yang sudah dikonfirmasi karyawan
import { cashPosition, computeProductStats, computeTransactionStats, getLowStockProducts } from '@/lib/automation';
import type { Period, SummaryInput } from '@/lib/integrations/rcell/contracts';
import { SUMMARY_SECTIONS } from '@/lib/integrations/rcell/contracts';
import { RcellError } from '@/lib/integrations/rcell/errors';
import { rupiah, wibRange, wibToday, type ReadResult, type ReadTx } from '@/lib/integrations/rcell/read-context';
import { sumRecapReports } from '@/lib/telegram/shift-summary';
import { combinedBalanceFrom } from './combined-balance';

const REPORT_CAP = 2000;

export type Reconciliation = { status?: string; difference?: string; actualBalance?: string; expectedBalance?: string; itemSales?: string; adminAuto?: string };
export const reconciliationOf = (payload: unknown): Reconciliation | null =>
  payload && typeof payload === 'object' ? (payload as { balanceReconciliation?: Reconciliation }).balanceReconciliation ?? null : null;
export const digits = (value: unknown) => typeof value === 'string' && /^-?\d{1,16}$/.test(value) ? BigInt(value) : 0n;

async function recapReports(tx: ReadTx, start: Date, end: Date) {
  const rows = await tx.telegramShiftReport.findMany({ where: { confirmedAt: { gte: start, lt: end } }, orderBy: [{ confirmedAt: 'asc' }, { id: 'asc' }], take: REPORT_CAP + 1,
    select: { id: true, confirmedAt: true, shiftLabel: true, payload: true } });
  if (rows.length > REPORT_CAP) throw new RcellError('RESULT_TOO_LARGE');
  return rows;
}
type Reports = Awaited<ReturnType<typeof recapReports>>;

// Modal barang yang dikeluarkan lewat rekap, termasuk koreksi yang sudah disetujui.
async function recapItemCost(tx: ReadTx, reports: Reports) {
  const ids = reports.map(report => report.id);
  const [postings, corrections] = await Promise.all([
    tx.telegramInventoryPosting.findMany({ where: { reportId: { in: ids } }, select: { appliedQty: true, movement: { select: { costAtTime: true } } } }),
    tx.telegramReportCorrection.findMany({ where: { reportId: { in: ids }, status: 'APPROVED' }, select: { deltaQty: true, movement: { select: { costAtTime: true } } } }),
  ]);
  let cost = 0n, missing = 0;
  for (const posting of postings) {
    if (posting.appliedQty && !posting.movement) missing++;
    cost += BigInt(posting.appliedQty) * (posting.movement?.costAtTime ?? 0n);
  }
  for (const correction of corrections) cost += BigInt(correction.deltaQty) * (correction.movement?.costAtTime ?? 0n);
  return { cost, missing, corrections: corrections.length };
}

async function profitFor(tx: ReadTx, period: Period, warnings: string[]) {
  const { start, end } = wibRange(period, 366);
  const web = await computeTransactionStats(start, new Date(end.getTime() - 1), tx);
  const reports = await recapReports(tx, start, end);
  const recap = sumRecapReports(reports);
  const itemSales = reports.reduce((sum, report) => sum + digits(reconciliationOf(report.payload)?.itemSales), 0n);
  const derivedFee = reports.reduce((sum, report) => sum + digits(reconciliationOf(report.payload)?.adminAuto), 0n);
  const items = await recapItemCost(tx, reports);
  if (derivedFee > 0n) warnings.push('Sebagian admin rekap Telegram dihitung dari sisa uang (perkiraan), bukan dicatat per transaksi.');
  if (recap.sale > 0n) warnings.push('Ada penjualan rekap yang ditulis dalam rupiah tanpa rincian barang; modalnya tidak diketahui.');
  if (items.missing) warnings.push(`${items.missing} posting stok rekap tidak punya catatan modal.`);
  if (items.corrections) warnings.push('Ada koreksi rekap: modal sudah disesuaikan, nilai penjualan barang pada rekap lama tidak.');
  if (web.salesCount > 0 && reports.length > 0) warnings.push('Periode ini punya catatan web app DAN rekap Telegram. Jangan dijumlahkan sebelum dipastikan tidak mencatat penjualan yang sama.');
  return {
    web_app: { revenue_incl_fees_rp: rupiah(web.omzet), profit_incl_fees_rp: rupiah(web.profit), expense_rp: rupiah(web.totalExpense), sales_count: web.salesCount, fee_entries_count: web.servicesCount },
    telegram_recap: {
      report_count: recap.count, item_sales_rp: rupiah(itemSales), item_cost_rp: rupiah(items.cost), item_margin_rp: rupiah(itemSales - items.cost),
      other_sales_rp: rupiah(recap.sale), service_fee_rp: rupiah(recap.serviceFee), service_fee_derived_rp: rupiah(derivedFee), expense_rp: rupiah(recap.expense),
    },
    net_profit_rp: null,
    net_profit_reason: 'Definisi laba bersih gabungan belum disetujui owner (lihat keputusan terbuka). Gunakan komponen per sumber.',
  };
}

async function shiftsFor(tx: ReadTx, period: Period) {
  const { start, end } = wibRange(period, 366);
  const reports = await recapReports(tx, start, end);
  const byStatus = { MATCH: 0, SHORT: 0, EXCESS: 0, UNKNOWN: 0 };
  let short = 0n, excess = 0n;
  for (const report of reports) {
    const check = reconciliationOf(report.payload), status = check?.status;
    if (status === 'MATCH') byStatus.MATCH++;
    else if (status === 'SHORT') { byStatus.SHORT++; short -= digits(check?.difference); }
    else if (status === 'EXCESS') { byStatus.EXCESS++; excess += digits(check?.difference); }
    else byStatus.UNKNOWN++;
  }
  const closures = await tx.shiftClosure.aggregate({ where: { closedAt: { gte: start, lt: end } }, _count: { _all: true }, _sum: { cashDifference: true } });
  return {
    telegram_recap: { report_count: reports.length, by_status: byStatus, short_total_rp: rupiah(short), excess_total_rp: rupiah(excess) },
    web_shift_closure: { count: closures._count._all, cash_difference_total_rp: rupiah(closures._sum.cashDifference) },
  };
}

async function cashFor(tx: ReadTx, period: Period) {
  const { start, end } = wibRange(period, 366);
  const where = { createdAt: { gte: start, lt: end } };
  const [sales, fees, payments, expenses] = await Promise.all([
    tx.saleTransaction.aggregate({ where, _sum: { totalRevenue: true } }),
    tx.serviceTransaction.aggregate({ where, _sum: { profit: true } }),
    tx.debtPayment.aggregate({ where, _sum: { amount: true } }),
    tx.expense.aggregate({ where, _sum: { amount: true } }),
  ]);
  return {
    web_ledger: { sales_in_rp: rupiah(sales._sum.totalRevenue), fees_in_rp: rupiah(fees._sum.profit), debt_payments_in_rp: rupiah(payments._sum.amount), expenses_out_rp: rupiah(expenses._sum.amount) },
    note: 'Mutasi kas dari catatan web app saja. Uang pada rekap Telegram tercatat sebagai saldo gabungan (lihat balance dan shifts).',
  };
}

export async function getBusinessSummary(tx: ReadTx, input: SummaryInput, now = new Date()): Promise<ReadResult> {
  const period = input.period ?? { from_date: wibToday(now), to_date: wibToday(now) };
  wibRange(period, 366);
  const sections = new Set(input.sections ?? SUMMARY_SECTIONS);
  const warnings: string[] = [], data: Record<string, unknown> = {};
  const settings = await tx.settings.findUnique({ where: { id: 1 } }) ?? { cashInitial: 0n, balanceInitial: 0n };

  if (sections.has('dashboard')) {
    const stats = await computeProductStats(tx);
    data.dashboard = { as_of: 'now', product_count: stats.totalProducts, stock_units: stats.totalStockUnits, stock_value_at_cost_rp: rupiah(stats.totalModal), stock_value_at_sell_rp: rupiah(stats.inventoryValue) };
  }
  if (sections.has('profit')) data.profit = await profitFor(tx, period, warnings);
  if (sections.has('balance')) {
    const [combined, cash, last] = await Promise.all([
      combinedBalanceFrom(tx, settings, now),
      cashPosition(tx, settings.cashInitial),
      tx.telegramShiftReport.findFirst({ orderBy: [{ confirmedAt: 'desc' }, { id: 'desc' }], select: { id: true, confirmedAt: true, payload: true } }),
    ]);
    const check = last ? reconciliationOf(last.payload) : null;
    data.balance = {
      as_of: 'now', system_combined_rp: rupiah(combined), web_ledger_cash_rp: rupiah(cash),
      last_reported_physical: last && check?.actualBalance ? { report_id: 'recap:' + last.id, reported_at: last.confirmedAt.toISOString(), combined_rp: check.actualBalance,
        system_expected_then_rp: check.expectedBalance ?? null, difference_then_rp: check.difference ?? null } : null,
      note: 'Saldo gabungan = kas + elektronik. RMCS belum menyimpan hitungan fisik terpisah untuk kas dan elektronik pada rekap Telegram.',
    };
  }
  if (sections.has('cash')) data.cash = await cashFor(tx, period);
  if (sections.has('low_stock')) {
    const low = await getLowStockProducts(tx);
    data.low_stock = { as_of: 'now', total_low: low.length, total_out: low.filter(product => product.stock === 0).length,
      products: low.slice(0, 50).map(product => ({ product_id: product.id, name: product.name, stock: product.stock, min_stock: product.minStock })) };
    if (low.length > 50) warnings.push('Daftar stok menipis dipotong pada 50 barang.');
  }
  if (sections.has('debts')) {
    const open = await tx.debt.findMany({ where: { status: 'BELUM' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 500, select: { id: true, customer: true, amount: true, paid: true } });
    const owing = open.filter(debt => debt.amount > debt.paid);
    data.debts = { as_of: 'now', open_count: owing.length, outstanding_rp: rupiah(owing.reduce((sum, debt) => sum + debt.amount - debt.paid, 0n)),
      largest: [...owing].sort((a, b) => Number((b.amount - b.paid) - (a.amount - a.paid))).slice(0, 10).map(debt => ({ id: String(debt.id), customer: debt.customer.slice(0, 80), outstanding_rp: rupiah(debt.amount - debt.paid) })) };
    if (open.length === 500) warnings.push('Hanya 500 bon terbaru yang dihitung.');
  }
  if (sections.has('shifts')) data.shifts = await shiftsFor(tx, period);

  if (input.compare_period) {
    wibRange(input.compare_period, 366);
    const compare: Record<string, unknown> = { period: input.compare_period };
    if (sections.has('profit')) compare.profit = await profitFor(tx, input.compare_period, warnings);
    if (sections.has('cash')) compare.cash = await cashFor(tx, input.compare_period);
    if (sections.has('shifts')) compare.shifts = await shiftsFor(tx, input.compare_period);
    data.compare = compare;
  }
  return { data, sources: ['web_app', 'telegram_recap', 'catalog'], warnings: [...new Set(warnings)], period };
}
