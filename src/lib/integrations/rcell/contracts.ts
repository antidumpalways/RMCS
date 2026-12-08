// Satu-satunya sumber kontrak tool RCELL AI Dot. Skema tools.json untuk adapter Sites dibangkitkan dari file ini
// (scripts/rcell-tool-schemas.ts), jadi bentuk payload tidak dipelihara dua kali.
import { z } from 'zod/v4';

const wibDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Tanggal WIB berformat YYYY-MM-DD')
  .refine(value => !Number.isNaN(Date.parse(value + 'T00:00:00+07:00')) && new Date(Date.parse(value + 'T00:00:00+07:00') + 7 * 3_600_000).toISOString().slice(0, 10) === value, 'Tanggal tidak ada di kalender');
export const periodSchema = z.strictObject({ from_date: wibDate, to_date: wibDate });
const cursor = z.string().min(10).max(600);
const limit = z.int().min(1).max(50);

export const SUMMARY_SECTIONS = ['dashboard', 'profit', 'balance', 'cash', 'low_stock', 'debts', 'shifts'] as const;
export const RECORD_KINDS = ['sales', 'expenses', 'fees', 'incomes', 'debts', 'inventory', 'stocktakes', 'shifts', 'adjustments', 'approvals'] as const;
export const AUDIT_CHECKS = ['cash', 'electronic', 'fees', 'stock', 'duplicates', 'corrections', 'gaps'] as const;

export const getBusinessSummaryInput = z.strictObject({
  period: periodSchema.optional(),
  sections: z.array(z.enum(SUMMARY_SECTIONS)).min(1).max(SUMMARY_SECTIONS.length).optional(),
  compare_period: periodSchema.optional(),
});

const productQuery = z.strictObject({
  query: z.string().trim().min(1).max(120).optional(),
  sku: z.string().trim().min(1).max(64).optional(),
  product_id: z.int().positive().optional(),
  provider: z.string().trim().min(1).max(60).optional(),
  validity: z.string().trim().min(1).max(40).optional(),
  quota: z.string().trim().min(1).max(40).optional(),
  category_id: z.int().positive().optional(),
}).refine(value => Object.values(value).some(entry => entry !== undefined), 'Isi minimal satu kriteria');

export const searchProductsInput = z.strictObject({
  queries: z.array(productQuery).min(1).max(10),
  include: z.array(z.enum(['cost_price', 'location', 'photo'])).max(3).optional(),
  limit_per_query: z.int().min(1).max(20).optional(),
});

export const listRecordsInput = z.strictObject({
  kind: z.enum(RECORD_KINDS),
  period: periodSchema.optional(),
  ids: z.array(z.string().regex(/^[A-Za-z0-9:_-]{1,64}$/)).min(1).max(50).optional(),
  product_id: z.int().positive().optional(),
  shift_id: z.string().regex(/^[A-Za-z0-9:_-]{1,64}$/).optional(),
  status: z.string().regex(/^[A-Z_]{2,40}$/).optional(),
  cursor: cursor.optional(),
  limit: limit.optional(),
});

export const getFinancialAuditInput = z.strictObject({
  period: periodSchema,
  shift_id: z.string().regex(/^[A-Za-z0-9:_-]{1,64}$/).optional(),
  checks: z.array(z.enum(AUDIT_CHECKS)).min(1).max(AUDIT_CHECKS.length).optional(),
  cursor: cursor.optional(),
  limit: limit.optional(),
});

export const READ_TOOLS = {
  get_business_summary: { input: getBusinessSummaryInput, description: 'Ringkasan angka toko dari RMCS per sumber (web app dan rekap shift Telegram), saldo, stok menipis, piutang, dan shift. Rupiah berupa string digit; tanggal WIB.' },
  search_products: { input: searchProductsInput, description: 'Cari beberapa barang sekaligus. Hanya match "exact", "alias", atau "id" yang boleh dianggap pasti; "candidate" harus dikonfirmasi pengguna.' },
  list_records: { input: listRecordsInput, description: 'Riwayat catatan (penjualan, pengeluaran, fee, piutang, stok, opname, shift, penyesuaian, persetujuan) dengan cursor.' },
  get_financial_audit: { input: getFinancialAuditInput, description: 'Selisih dan kejanggalan yang tercatat pada periode, beserta referensinya. Tidak menyimpulkan penyebab.' },
} as const;
export type ReadTool = keyof typeof READ_TOOLS;

// Tool tulis ada di kontrak v1, tetapi pada tahap staging read-only selalu ditolak tanpa menyentuh data.
export const DISABLED_TOOLS = ['prepare_operation', 'commit_operation', 'get_operation_status', 'cancel_operation'] as const;

export type Period = z.infer<typeof periodSchema>;
export type SummaryInput = z.infer<typeof getBusinessSummaryInput>;
export type SearchInput = z.infer<typeof searchProductsInput>;
export type ListInput = z.infer<typeof listRecordsInput>;
export type AuditInput = z.infer<typeof getFinancialAuditInput>;

export function toolSchemas() {
  return Object.entries(READ_TOOLS).map(([name, tool]) => ({ name, description: tool.description,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }, inputSchema: z.toJSONSchema(tool.input) }));
}
