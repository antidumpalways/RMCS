// Satu pintu untuk semua operasi RCELL: allowlist eksplisit, autentikasi, validasi ketat, baca dalam transaksi read-only.
import { randomUUID } from 'node:crypto';
import { getBusinessSummary } from '@/lib/services/business-read';
import { searchProducts } from '@/lib/services/catalog-read';
import { getFinancialAudit } from '@/lib/services/financial-audit';
import { listRecords } from '@/lib/services/records-read';
import { authenticate, MAX_BODY_BYTES, rcellConfig, type RcellConfig } from './auth';
import { DISABLED_TOOLS, getBusinessSummaryInput, getFinancialAuditInput, listRecordsInput, READ_TOOLS, searchProductsInput, type ReadTool } from './contracts';
import { errorResponse, RcellError } from './errors';
import { readOnly, type ReadResult, type ReadTx } from './read-context';

type Run = (tx: ReadTx, input: unknown, config: RcellConfig) => Promise<ReadResult>;
const RUN: Record<ReadTool, Run> = {
  get_business_summary: (tx, input) => getBusinessSummary(tx, getBusinessSummaryInput.parse(input)),
  search_products: (tx, input) => searchProducts(tx, searchProductsInput.parse(input)),
  list_records: (tx, input, config) => listRecords(tx, listRecordsInput.parse(input), config.cursorSecret),
  get_financial_audit: (tx, input, config) => getFinancialAudit(tx, getFinancialAuditInput.parse(input), config.cursorSecret),
};

export async function handleRcellRequest(request: Request, operation: string): Promise<Response> {
  const traceId = randomUUID(), started = Date.now();
  const done = (response: Response, code: string) => {
    console.info(JSON.stringify({ event: 'rcell_request', trace_id: traceId, operation: operation.slice(0, 40), status: response.status, code, ms: Date.now() - started }));
    return response;
  };
  const fail = (code: Parameters<typeof errorResponse>[0], detail?: string) => done(errorResponse(code, traceId, detail), code);
  try {
    const config = rcellConfig();
    if (!config) return fail('NOT_FOUND');
    const isRead = Object.hasOwn(READ_TOOLS, operation), isWrite = (DISABLED_TOOLS as readonly string[]).includes(operation);
    if (!isRead && !isWrite) return fail('NOT_FOUND');
    if (request.method !== 'POST') return fail('METHOD_NOT_ALLOWED');
    if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY_BYTES) return fail('PAYLOAD_TOO_LARGE');
    const body = await request.text();
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) return fail('PAYLOAD_TOO_LARGE');
    await authenticate(request, body, config);
    // Penulisan ditolak setelah autentikasi, sebelum isi permintaan dibaca: tidak ada draf maupun data yang dibuat.
    if (isWrite) return fail('WRITE_DISABLED');
    let input: unknown;
    try { input = JSON.parse(body || '{}'); } catch { return fail('INVALID_REQUEST', 'Isi bukan JSON.'); }
    const result = await readOnly(tx => RUN[operation as ReadTool](tx, input, config));
    return done(Response.json({ ok: true, trace_id: traceId, data: result.data,
      meta: { data_as_of: new Date().toISOString(), timezone: 'Asia/Jakarta', currency: 'IDR', period: result.period ?? null, sources: result.sources, warnings: result.warnings } },
      { headers: { 'cache-control': 'no-store' } }), 'OK');
  } catch (error) {
    if (error instanceof RcellError) return fail(error.code, error.detail);
    if (error && typeof error === 'object' && (error as { name?: string }).name?.endsWith('ZodError')) {
      const issues = (error as { issues?: Array<{ path: unknown[]; message: string }> }).issues ?? [];
      return fail('INVALID_REQUEST', issues.slice(0, 3).map(issue => `${issue.path.join('.') || '(akar)'}: ${issue.message}`).join('; '));
    }
    // Isi galat tidak dicatat agar data dan rahasia tidak masuk log; hanya jenisnya.
    console.error(JSON.stringify({ event: 'rcell_failure', trace_id: traceId, kind: (error as { name?: string; code?: string })?.code ?? (error as { name?: string })?.name ?? 'unknown' }));
    return fail('INTERNAL');
  }
}
