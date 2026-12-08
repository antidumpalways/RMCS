// list_records: riwayat dengan keyset pagination (waktu, id) menurun. Tidak ada filter bebas.
import type { Prisma } from '@prisma/client';
import type { ListInput } from '@/lib/integrations/rcell/contracts';
import { RcellError } from '@/lib/integrations/rcell/errors';
import { clip, daysBefore, fingerprint, openCursor, rupiah, sealCursor, wibRange, wibToday, type Position, type ReadResult, type ReadTx } from '@/lib/integrations/rcell/read-context';
import { reportedRecapTotal } from '@/lib/telegram/shift-summary';
import { digits, reconciliationOf } from './business-read';

type Row = { id: string; at: Date; record: Record<string, unknown> };
type Query = { range: { start: Date; end: Date } | null; ids?: string[]; productId?: number; shiftId?: string; status?: string; after: Position | null; take: number };

// Filter yang berlaku per jenis; kombinasi lain ditolak, bukan diabaikan diam-diam.
const FILTERS: Record<string, Array<'product_id' | 'shift_id' | 'status'>> = {
  sales: ['product_id', 'status'], expenses: [], fees: [], debts: ['status'], inventory: ['product_id', 'status'],
  stocktakes: ['product_id', 'status'], shifts: ['shift_id'], adjustments: ['status'], approvals: ['status'],
};

const integerIds = (ids: string[]) => ids.map(id => {
  if (!/^\d{1,9}$/.test(id)) throw new RcellError('INVALID_REQUEST', 'ids untuk jenis ini berupa angka.');
  return Number(id);
});

/** Syarat "lebih lama dari posisi terakhir" untuk urutan (kolom waktu desc, id desc). */
function window(q: Query, column: 'createdAt' | 'closedAt' | 'confirmedAt', id: number | string | null) {
  const and: object[] = [];
  if (q.range) and.push({ [column]: { gte: q.range.start, lt: q.range.end } });
  if (q.after) {
    const at = new Date(q.after.t);
    and.push(id === null ? { [column]: { lte: at } } : { OR: [{ [column]: { lt: at } }, { [column]: at, id: { lt: id } }] });
  }
  return and;
}
const numberAfter = (q: Query) => q.after ? Number(q.after.id) : 0;
const order = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];
const actor = { select: { username: true } };

async function load(tx: ReadTx, kind: ListInput['kind'], q: Query): Promise<Row[]> {
  const numeric = q.ids && kind !== 'shifts' && kind !== 'approvals' ? integerIds(q.ids) : undefined;
  const base = (extra: object[] = []) => ({ AND: [...window(q, 'createdAt', numberAfter(q)), ...(numeric ? [{ id: { in: numeric } }] : []), ...extra] });
  switch (kind) {
    case 'sales': {
      const rows = await tx.saleTransaction.findMany({ where: base([...(q.status ? [{ kind: q.status }] : []), ...(q.productId ? [{ items: { some: { productId: q.productId } } }] : [])]) as Prisma.SaleTransactionWhereInput,
        orderBy: order, take: q.take, include: { user: actor, items: { include: { product: { select: { name: true } } } } } });
      return rows.map(row => ({ id: String(row.id), at: row.createdAt, record: { kind: row.kind, revenue_rp: rupiah(row.totalRevenue), profit_rp: rupiah(row.totalProfit), return_of: row.returnOfId === null ? null : String(row.returnOfId), by: row.user?.username ?? null,
        items: row.items.map(item => ({ sale_item_id: String(item.id), product_id: item.productId, name: item.product.name, qty: item.qty, price_rp: rupiah(item.priceAtSale), cost_rp: rupiah(item.costAtSale) })) } }));
    }
    case 'expenses': {
      const rows = await tx.expense.findMany({ where: base() as Prisma.ExpenseWhereInput, orderBy: order, take: q.take, include: { user: actor } });
      return rows.map(row => ({ id: String(row.id), at: row.createdAt, record: { name: clip(row.name), amount_rp: rupiah(row.amount), by: row.user?.username ?? null } }));
    }
    case 'fees': {
      const rows = await tx.serviceTransaction.findMany({ where: base() as Prisma.ServiceTransactionWhereInput, orderBy: order, take: q.take, include: { user: actor } });
      return rows.map(row => ({ id: String(row.id), at: row.createdAt, record: { transaction_count: row.count, fee_rp: rupiah(row.profit), by: row.user?.username ?? null } }));
    }
    case 'debts': {
      const rows = await tx.debt.findMany({ where: base(q.status ? [{ status: q.status }] : []) as Prisma.DebtWhereInput, orderBy: order, take: q.take,
        include: { payments: { orderBy: { createdAt: 'asc' }, take: 100 } } });
      return rows.map(row => ({ id: String(row.id), at: row.createdAt, record: { customer: clip(row.customer, 80), amount_rp: rupiah(row.amount), paid_rp: rupiah(row.paid), outstanding_rp: rupiah(row.amount - row.paid), status: row.status, description: clip(row.description),
        payments: row.payments.map(payment => ({ payment_id: String(payment.id), amount_rp: rupiah(payment.amount), at: payment.createdAt.toISOString() })) } }));
    }
    case 'inventory': {
      const rows = await tx.inventoryMovement.findMany({ where: base([...(q.status ? [{ type: q.status }] : []), ...(q.productId ? [{ productId: q.productId }] : [])]) as Prisma.InventoryMovementWhereInput, orderBy: order, take: q.take,
        include: { product: { select: { name: true } } } });
      return rows.map(row => ({ id: String(row.id), at: row.createdAt, record: { type: row.type, product_id: row.productId, name: row.product.name, qty: row.qty, unit_cost_rp: rupiah(row.costAtTime), note: clip(row.note) } }));
    }
    case 'stocktakes': {
      const rows = await tx.stockOpname.findMany({ where: base([...(q.status ? [{ reviewStatus: q.status }] : []), ...(q.productId ? [{ productId: q.productId }] : [])]) as Prisma.StockOpnameWhereInput, orderBy: order, take: q.take,
        include: { product: { select: { name: true } }, user: actor } });
      return rows.map(row => ({ id: String(row.id), at: row.createdAt, record: { product_id: row.productId, name: row.product.name, system_stock: row.systemStock, physical_stock: row.physicalStock, difference: row.diff, status: row.reviewStatus, note: clip(row.note), by: row.user?.username ?? null } }));
    }
    case 'adjustments': {
      const rows = await tx.balanceAdjustment.findMany({ where: base(q.status ? [{ account: q.status }] : []) as Prisma.BalanceAdjustmentWhereInput, orderBy: order, take: q.take, include: { createdBy: actor } });
      return rows.map(row => ({ id: String(row.id), at: row.createdAt, record: { account: row.account, previous_rp: rupiah(row.previousBalance), new_rp: rupiah(row.newBalance), delta_rp: rupiah(row.delta), note: clip(row.note), by: row.createdBy?.username ?? null } }));
    }
    case 'approvals': {
      const where = { AND: [...window(q, 'createdAt', q.after?.id ?? ''), ...(q.ids ? [{ id: { in: q.ids } }] : []), ...(q.status ? [{ status: q.status }] : [])] };
      const rows = await tx.telegramOwnerReviewTask.findMany({ where: where as Prisma.TelegramOwnerReviewTaskWhereInput, orderBy: order, take: q.take });
      return rows.map(row => ({ id: row.id, at: row.createdAt, record: { kind: row.kind, status: row.status, report_id: row.reportId ? 'recap:' + row.reportId : null, summary: clip((row.payload as { summary?: string } | null)?.summary, 600), reviewed_at: row.reviewedAt?.toISOString() ?? null } }));
    }
    case 'shifts': return loadShifts(tx, q);
    default: throw new RcellError('FEATURE_DISABLED');
  }
}

// Dua sumber penutupan shift digabung menurut waktu, tetap berlabel sumbernya. Belum ada ID shift kanonis.
async function loadShifts(tx: ReadTx, q: Query): Promise<Row[]> {
  const wanted = q.ids ?? (q.shiftId ? [q.shiftId] : null);
  const recapIds = wanted?.filter(id => id.startsWith('recap:')).map(id => id.slice(6));
  const webIds = wanted?.filter(id => /^web:\d{1,9}$/.test(id)).map(id => Number(id.slice(4)));
  const recapWhere: object[] = [...window(q, 'confirmedAt', null)];
  if (wanted) recapWhere.push({ OR: [{ id: { in: recapIds } }, ...wanted.map(id => ({ payload: { path: ['shiftId'], equals: id.replace(/^recap:/, '') } }))] });
  const [reports, closures] = await Promise.all([
    tx.telegramShiftReport.findMany({ where: { AND: recapWhere } as Prisma.TelegramShiftReportWhereInput, orderBy: [{ confirmedAt: 'desc' }, { id: 'desc' }], take: q.take + 50,
      include: { telegramIdentity: { select: { displayName: true } } } }),
    tx.shiftClosure.findMany({ where: { AND: [...window(q, 'closedAt', null), ...(wanted ? [{ id: { in: webIds } }] : [])] } as Prisma.ShiftClosureWhereInput, orderBy: [{ closedAt: 'desc' }, { id: 'desc' }], take: q.take + 50, include: { user: actor } }),
  ]);
  const rows: Row[] = [
    ...reports.map(report => {
      const check = reconciliationOf(report.payload), payload = report.payload as { shiftId?: string };
      return { id: 'recap:' + report.id, at: report.confirmedAt, record: { source: 'telegram_recap', shift_id: payload?.shiftId ?? null, label: report.shiftLabel, by: report.telegramIdentity?.displayName ?? null,
        other_sales_rp: rupiah(reportedRecapTotal(report.payload, 'sale')), item_sales_rp: check?.itemSales ?? '0', service_fee_rp: rupiah(reportedRecapTotal(report.payload, 'service_fee')),
        service_fee_derived_rp: rupiah(digits(check?.adminAuto)), expense_rp: rupiah(reportedRecapTotal(report.payload, 'expense')),
        balance: check ? { status: check.status ?? null, expected_rp: check.expectedBalance ?? null, reported_rp: check.actualBalance ?? null, difference_rp: check.difference ?? null } : null } };
    }),
    ...closures.map(row => ({ id: 'web:' + row.id, at: row.closedAt, record: { source: 'web_shift_closure', label: row.shift, by: row.user.username, sales_revenue_rp: rupiah(row.salesRevenue), sales_profit_rp: rupiah(row.salesProfit),
      service_fee_rp: rupiah(row.servicesProfit), expense_rp: rupiah(row.expensesTotal), cash: { opening_rp: rupiah(row.openingCash), expected_rp: rupiah(row.expectedCash), actual_rp: row.actualCash === null ? null : rupiah(row.actualCash), difference_rp: row.cashDifference === null ? null : rupiah(row.cashDifference) },
      stock_discrepancies: row.stockDiscrepancyCount, note: clip(row.note) } })),
  ].sort(newestFirst);
  return rows.filter(row => !q.after || isAfter(row, q.after)).slice(0, q.take);
}

export const newestFirst = (a: { at: Date; id: string }, b: { at: Date; id: string }) => b.at.getTime() - a.at.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
export const isAfter = (row: { at: Date; id: string }, position: Position) => row.at.toISOString() < position.t || (row.at.toISOString() === position.t && row.id < position.id);

export async function listRecords(tx: ReadTx, input: ListInput, cursorSecret: string, now = new Date()): Promise<ReadResult> {
  if (input.kind === 'incomes') throw new RcellError('FEATURE_DISABLED');
  for (const name of ['product_id', 'shift_id', 'status'] as const) {
    if (input[name] !== undefined && !FILTERS[input.kind].includes(name)) throw new RcellError('INVALID_REQUEST', `Filter ${name} tidak berlaku untuk ${input.kind}.`);
  }
  // Pencarian lewat ID atau shift tidak dibatasi tanggal; selain itu default 30 hari terakhir, maksimal 90 hari.
  const byKey = !!input.ids || !!input.shift_id;
  const period = input.period ?? (byKey ? undefined : { from_date: daysBefore(wibToday(now), 29), to_date: wibToday(now) });
  const range = period ? wibRange(period, 90) : null;
  const limit = input.limit ?? 20;
  const filter = fingerprint([input.kind, period ?? null, input.ids ?? null, input.product_id ?? null, input.shift_id ?? null, input.status ?? null]);
  const rows = await load(tx, input.kind, { range, ids: input.ids, productId: input.product_id, shiftId: input.shift_id, status: input.status, after: openCursor(cursorSecret, filter, input.cursor), take: limit + 1 });
  const page = rows.slice(0, limit), last = page[page.length - 1];
  return {
    data: { kind: input.kind, items: page.map(row => ({ id: row.id, at: row.at.toISOString(), ...row.record })),
      next_cursor: rows.length > limit && last ? sealCursor(cursorSecret, filter, { t: last.at.toISOString(), id: last.id }) : null },
    sources: input.kind === 'shifts' ? ['telegram_recap', 'web_shift_closure'] : [input.kind === 'approvals' ? 'telegram_recap' : 'rmcs_ledger'],
    warnings: input.kind === 'expenses' || input.kind === 'fees' ? ['Pengeluaran dan admin dari rekap Telegram tidak ada di daftar ini; lihat kind=shifts.'] : [],
    period,
  };
}
