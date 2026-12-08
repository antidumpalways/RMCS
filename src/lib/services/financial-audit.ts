// get_financial_audit: hanya hal yang bisa ditunjuk pada catatan. "basis" membedakan angka tercatat dari turunan,
// dan tidak ada kesimpulan penyebab.
import { AUDIT_CHECKS, type AuditInput } from '@/lib/integrations/rcell/contracts';
import { RcellError } from '@/lib/integrations/rcell/errors';
import { clip, fingerprint, openCursor, rupiah, sealCursor, wibRange, type ReadResult, type ReadTx } from '@/lib/integrations/rcell/read-context';
import { digits, reconciliationOf } from './business-read';
import { isAfter, newestFirst } from './records-read';

type Finding = { id: string; at: Date; check: (typeof AUDIT_CHECKS)[number]; title: string; amount_rp?: string; basis: 'recorded' | 'derived'; refs: string[]; needs_review: boolean; shiftId?: string | null };
const SOURCE_CAP = 2000;
const TWO_HOURS = 2 * 3_600_000;

export async function getFinancialAudit(tx: ReadTx, input: AuditInput, cursorSecret: string): Promise<ReadResult> {
  const { start, end } = wibRange(input.period, 90);
  const checks = new Set(input.checks ?? AUDIT_CHECKS);
  const warnings: string[] = [], findings: Finding[] = [], coverage: Record<string, string> = {};
  const during = { gte: start, lt: end };
  const capped = <T>(rows: T[]) => { if (rows.length > SOURCE_CAP) throw new RcellError('RESULT_TOO_LARGE'); return rows; };

  const reports = capped(await tx.telegramShiftReport.findMany({ where: { confirmedAt: during }, take: SOURCE_CAP + 1, select: { id: true, confirmedAt: true, shiftLabel: true, payload: true } }));
  const closures = capped(await tx.shiftClosure.findMany({ where: { closedAt: during }, take: SOURCE_CAP + 1, select: { id: true, closedAt: true, shift: true, cashDifference: true, stockDiscrepancyCount: true } }));
  const shiftOf = (payload: unknown) => (payload as { shiftId?: string } | null)?.shiftId ?? null;

  for (const report of reports) {
    const check = reconciliationOf(report.payload), ref = 'recap:' + report.id, base = { at: report.confirmedAt, refs: [ref], shiftId: shiftOf(report.payload) };
    const label = report.shiftLabel ? ` shift ${report.shiftLabel}` : '';
    if (checks.has('cash') && check && (check.status === 'SHORT' || check.status === 'EXCESS')) {
      findings.push({ ...base, id: ref + ':balance', check: 'cash', title: `Rekap${label}: saldo gabungan ${check.status === 'SHORT' ? 'kurang' : 'lebih'} dari perkiraan`, amount_rp: check.difference, basis: 'recorded', needs_review: true });
    }
    if (checks.has('fees') && check?.adminAuto !== undefined) {
      findings.push({ ...base, id: ref + ':fee', check: 'fees', title: `Rekap${label}: admin tidak ditulis, dihitung dari sisa uang`, amount_rp: rupiah(digits(check.adminAuto)), basis: 'derived', needs_review: false });
    }
    const review = (report.payload as { closingStockReview?: { discrepancies?: Array<{ name: string; expectedQty: number; actualQty: number }> } } | null)?.closingStockReview;
    if (checks.has('stock') && review?.discrepancies?.length) {
      findings.push({ ...base, id: ref + ':stock', check: 'stock', title: `Rekap${label}: stok akhir berbeda (${review.discrepancies.slice(0, 5).map(item => `${item.name} ${item.expectedQty}→${item.actualQty}`).join(', ')})`, basis: 'recorded', needs_review: true });
    }
  }
  for (const closure of closures) {
    const ref = 'web:' + closure.id, base = { at: closure.closedAt, refs: [ref] };
    if (checks.has('cash') && closure.cashDifference) findings.push({ ...base, id: ref + ':cash', check: 'cash', title: `Tutup shift web ${closure.shift}: kas fisik berbeda`, amount_rp: rupiah(closure.cashDifference), basis: 'recorded', needs_review: true });
    if (checks.has('stock') && closure.stockDiscrepancyCount) findings.push({ ...base, id: ref + ':stock', check: 'stock', title: `Tutup shift web ${closure.shift}: ${closure.stockDiscrepancyCount} barang stoknya berbeda`, basis: 'recorded', needs_review: true });
  }
  if (checks.has('stock')) {
    const raised = capped(await tx.inventoryMovement.findMany({ where: { createdAt: during, type: 'ADJUST', note: { contains: 'hitungan lebih besar dari catatan' } }, take: SOURCE_CAP + 1, include: { product: { select: { name: true } } } }));
    for (const row of raised) findings.push({ id: 'movement:' + row.id, at: row.createdAt, check: 'stock', title: `Stok ${row.product.name} dinaikkan ${row.qty} karena hitungan lebih besar dari catatan`, basis: 'recorded', refs: ['inventory:' + row.id], needs_review: true });
    const pending = capped(await tx.stockOpname.findMany({ where: { createdAt: during, reviewStatus: 'PENDING', diff: { not: 0 } }, take: SOURCE_CAP + 1, include: { product: { select: { name: true } } } }));
    for (const row of pending) findings.push({ id: 'stocktake:' + row.id, at: row.createdAt, check: 'stock', title: `Opname ${row.product.name} belum ditinjau (selisih ${row.diff})`, basis: 'recorded', refs: ['stocktake:' + row.id], needs_review: true });
  }
  if (checks.has('duplicates')) {
    coverage.duplicates = 'Hanya memeriksa penutupan shift yang sama-sama tercatat di web dan Telegram dalam selang 2 jam. Kesamaan nominal tidak dipakai.';
    for (const closure of closures) {
      for (const report of reports.filter(item => Math.abs(item.confirmedAt.getTime() - closure.closedAt.getTime()) <= TWO_HOURS)) {
        findings.push({ id: `dup:web:${closure.id}:${report.id}`, at: closure.closedAt, check: 'duplicates', title: 'Ada tutup shift web dan rekap Telegram berdekatan; pastikan bukan shift yang sama', basis: 'derived', refs: ['web:' + closure.id, 'recap:' + report.id], needs_review: true });
      }
    }
  }
  if (checks.has('corrections')) {
    const corrections = capped(await tx.telegramReportCorrection.findMany({ where: { createdAt: during }, take: SOURCE_CAP + 1 }));
    for (const row of corrections) findings.push({ id: 'correction:' + row.id, at: row.createdAt, check: 'corrections', title: `Koreksi rekap ${row.previousQty} → ${row.requestedQty} (${row.status}): ${clip(row.reason, 120)}`, basis: 'recorded', refs: ['recap:' + row.reportId], needs_review: row.status === 'PENDING' });
    const returns = capped(await tx.saleTransaction.findMany({ where: { createdAt: during, kind: 'RETURN' }, take: SOURCE_CAP + 1 }));
    for (const row of returns) findings.push({ id: 'return:' + row.id, at: row.createdAt, check: 'corrections', title: 'Retur penjualan', amount_rp: rupiah(row.totalRevenue), basis: 'recorded', refs: ['sale:' + row.id, ...(row.returnOfId ? ['sale:' + row.returnOfId] : [])], needs_review: false });
    // Penyesuaian yang tidak berasal dari draf Telegram: diubah manual.
    const manual = capped(await tx.balanceAdjustment.findMany({ where: { createdAt: during, sourceDraftId: null, delta: { not: 0n } }, take: SOURCE_CAP + 1 }));
    for (const row of manual) findings.push({ id: 'adjustment:' + row.id, at: row.createdAt, check: 'corrections', title: `Penyesuaian saldo ${row.account}: ${clip(row.note, 120) ?? 'tanpa keterangan'}`, amount_rp: rupiah(row.delta), basis: 'recorded', refs: ['adjustment:' + row.id], needs_review: false });
  }
  if (checks.has('gaps')) {
    const abandoned = capped(await tx.telegramDraft.findMany({ where: { kind: 'SHIFT_OPENING', createdAt: during, payload: { path: ['autoClosed'], equals: true } }, take: SOURCE_CAP + 1, select: { id: true, createdAt: true } }));
    for (const row of abandoned) findings.push({ id: 'opening:' + row.id, at: row.createdAt, check: 'gaps', title: 'Shift dibuka lalu ditutup otomatis tanpa rekap; penjualannya tidak terhitung', basis: 'recorded', refs: ['shift:' + row.id], needs_review: true, shiftId: row.id });
    coverage.gaps = 'Shift lama yang sudah dibersihkan oleh retensi Telegram tidak terlihat.';
  }
  if (checks.has('electronic')) coverage.electronic = 'Belum bisa diaudit: RMCS tidak menyimpan hitungan fisik saldo elektronik terpisah dari kas.';

  const shift = input.shift_id?.replace(/^recap:/, '');
  const filtered = (shift ? findings.filter(item => item.shiftId === shift || item.refs.includes(input.shift_id!)) : findings).sort(newestFirst);
  const filter = fingerprint(['audit', input.period, input.shift_id ?? null, [...checks].sort()]);
  const after = openCursor(cursorSecret, filter, input.cursor), limit = input.limit ?? 20;
  const rest = after ? filtered.filter(item => isAfter(item, after)) : filtered;
  const page = rest.slice(0, limit), last = page[page.length - 1];
  const counts: Record<string, number> = {};
  for (const item of filtered) counts[item.check] = (counts[item.check] ?? 0) + 1;
  return {
    data: {
      total: filtered.length, counts_by_check: counts, coverage,
      findings: page.map(({ at, shiftId: _shiftId, ...item }) => ({ ...item, at: at.toISOString() })),
      next_cursor: rest.length > limit && last ? sealCursor(cursorSecret, filter, { t: last.at.toISOString(), id: last.id }) : null,
    },
    sources: ['telegram_recap', 'web_shift_closure', 'rmcs_ledger'], warnings, period: input.period,
  };
}
