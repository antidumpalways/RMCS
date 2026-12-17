import { isUncounted } from '@/lib/services/uncounted';
import { extraRacks, rackLabel } from '@/lib/services/rack';
import { prisma } from '@/lib/prisma';
import { computeCash } from '@/lib/automation';
import { withTelegramOwnerUser } from '@/lib/auth';
import { withAssistantAuthorization } from '@/lib/assistant-authorization';
import { applyAssistantDraft } from '@/lib/assistant-actions';
import { isAssistantAction, type AssistantAction, type AssistantDraft } from '@/lib/assistant-draft';
import { saleSnapshotSignature } from '@/lib/sale-chat';
import { analyzeCatalog, cleanupsForKinds, AUDIT_KINDS, type AuditKind } from '@/lib/catalog-audit';
import { jakartaTodayBounds } from '@/lib/sale-chat';
import { catalogQueryKey, catalogSearchTerms, rankCatalogProducts } from '@/lib/catalog-search';
import { respectsNumericAttributes, semanticCatalogSearch } from '@/lib/semantic-catalog';
import { answerTelegramCallback, sendTelegramMessage, type InlineKeyboard } from './client';
import { parseOwnerRupiah, telegramOwnerAuthorized, validateOwnerIntent, type OwnerIntent } from './owner-intent';
import { dailyRecapSummaries, formatRecapReport, parseBalanceTaskTarget, sumRecapReports } from './shift-summary';
import { setCombinedBalance } from '@/lib/services/combined-balance';
import { applySpecReplacement } from './spec-swap';
import { strictProductMatch } from './product-match';
import { matchLinesWithAi } from './stock-ai';
import { exactNameProduct, looseUnitConflict, voucherVariant } from './variant-guard';
import { handleNewProductList, isNewProductList } from './owner-new-items';
import { brandKnown, catalogTokens, isStarterPack, parseNewProductSpec, parsePriceReply, type NewProductSpec, type PendingPrice, type PriceReply } from './new-product';
import { parseUpdateList, type UpdateItem, type UpdateKind, type UpdateList } from './stock-list';
import { resolveInventoryProduct } from './inventory';
import { looksLikeCatalogQuestion, quickCatalogQuery } from './group-routing';
import { interpretItemQuestion, type ItemQuestion } from './item-question';
import { sendProductPhotos } from './product-reply';
import { loadPhotos } from '@/lib/services/product-photo';
import { parseDeleteStatement, parseEditStatements, parseOnlyStatement, parseProviderLists } from './provider-list-parser';
import { formatListPlan, planCatalogList, type ListItem } from './catalog-list';
import { formatPackagePlan, planProviderNormalize, planProviderPackages, type PackageInput } from './provider-packages';
import { loadQuotas, saveQuotas } from '@/lib/services/product-quota';
import { sendTelegramLongMessage } from './client';
import { applyUndo, formatUndoResult, latestUndoId, recordUndo, snapshotProducts } from '@/lib/services/owner-undo';
import { composeOwnerReply, interpretOwnerTurn, OwnerAgentUnavailable, planStockInPricing, type OwnerAgentAction, type OwnerBusinessKind, type OwnerChatMessage } from './owner-agent';

type OwnerMessage = { chat: { id: number; type: string }; from?: { id: number; first_name?: string; last_name?: string }; text?: string };
type OwnerCallback = { id: string; from: { id: number }; data?: string; message?: { chat: { id: number; type: string } }; quiet?: boolean };
export type CatalogProduct = {
  id: number; name: string; sku: string | null; provider: string | null; validity: string | null;
  stock: number; minStock: number; costPrice: bigint; sellPrice: bigint; locationId: number | null;
  updatedAt: Date; category: { name: string }; location: { name: string } | null;
  quota?: string | null; // kuota voucher hari ini (keterangan), dari tabel terpisah
};
type ExpectedProduct = { stock: number; costPrice: string; sellPrice: string; locationId: number | null; locationName: string | null; updatedAt: string };
type OwnerOperation = {
  version: 1; kind: 'STOCK_IN' | 'STOCK_ADJUST' | 'PRICE_UPDATE' | 'LOCATION_MOVE'; ownerId: string;
  productId: number; productName: string; expected: ExpectedProduct;
  proposed: { quantity?: number; unitCost?: string; supplier?: string | null; newStock?: number; reason?: string;
    field?: 'sellPrice' | 'costPrice'; amount?: string; targetLocationId?: number; targetLocationName?: string };
};
type OwnerSelection = { version: 1; intent: OwnerIntent; candidateIds: number[] };
type OwnerProductCreate = { version: 1; kind: 'PRODUCT_CREATE'; ownerId: string; name: string; categoryId: number; categoryName: string;
  subcategoryId: number | null; subcategoryName: string | null; sku: string | null; provider: string | null; validity: string | null;
  locationId: number | null; locationName: string | null; costPrice: string; sellPrice: string; stock: number; minStock: number };
type OwnerBatchOperation = OwnerOperation | OwnerProductCreate;
type OwnerBatch = { version: 2; ownerId: string; operations: OwnerBatchOperation[]; labels: string[] };
type OwnerChatState = { version: 1; ownerId: string; history: OwnerChatMessage[]; actions: OwnerAgentAction[]; menuFlow?: string | null;
  selected: Array<{ actionIndex: number; query: string; productId: number }>; pendingMatches: Array<{ actionIndex: number; query: string; candidateIds: number[] }>;
  proposalDraftId: string | null; preview: string | null;
  /** Barang baru yang dibuat dari Update stok dan masih menunggu modal + harga jual dari owner. */
  pricePending?: PendingPrice[] };
const DRAFT_TTL = 15 * 60_000;
const CHAT_TTL = 7 * 24 * 60 * 60_000;
const idr = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 });
const formatIdr = (value: bigint) => idr.format(value);

function logOwnerDiagnostic(stage: string, category: string, startedAt: number) {
  console.error(JSON.stringify({ event: 'owner_assistant_failure', stage, category, durationMs: Date.now() - startedAt }));
}

class OwnerAssistantDatabaseError extends Error {
  constructor(readonly stage: string) { super('OWNER_ASSISTANT_DATABASE_ERROR'); this.name = 'OwnerAssistantDatabaseError'; }
}

function expectedProduct(product: CatalogProduct): ExpectedProduct {
  return { stock: product.stock, costPrice: product.costPrice.toString(), sellPrice: product.sellPrice.toString(),
    locationId: product.locationId, locationName: product.location?.name ?? null, updatedAt: product.updatedAt.toISOString() };
}
function keyboard(rows: InlineKeyboard['inline_keyboard']): InlineKeyboard { return { inline_keyboard: rows }; }
const OWNER_MENU_PAGES = {
  home: { title: 'Menu Owner R-CELL', rows: [
    [{ text: '📊 Ringkasan', callback_data: 'rcms:owner:menu:summary' }, { text: '📦 Produk & Stok', callback_data: 'rcms:owner:menu:catalog' }],
    [{ text: '💰 Transaksi', callback_data: 'rcms:owner:menu:sales' }, { text: '🧾 Keuangan & Saldo', callback_data: 'rcms:owner:menu:finance' }],
    [{ text: '🕒 Shift & Opname', callback_data: 'rcms:owner:menu:shift' }, { text: '🧠 Aturan Toko', callback_data: 'rcms:owner:menu:memory' }],
    [{ text: '✅ Persetujuan', callback_data: 'rcms:owner:menu:approval' }],
  ] },
  summary: { title: 'Ringkasan', body: 'Lihat saldo, laporan/profit, nilai stok, piutang, dan stok menipis.' },
  catalog: { title: 'Produk & Stok', body: 'Cek dan kelola produk, harga, stok, lokasi, kategori, serta audit katalog.' },
  sales: { title: 'Transaksi & Piutang', body: 'Buat/koreksi/retur penjualan dan kelola bon.' },
  finance: { title: 'Keuangan & Saldo', body: 'Perbarui saldo gabungan kas + elektronik, catat pengeluaran dan biaya jasa, atau lihat laporan periode tertentu.' },
  shift: { title: 'Shift & Stock Opname', body: 'Tutup shift dan kelola hasil stock opname.' },
  memory: { title: 'Aturan Toko', body: 'Ajari asisten istilah/aturan toko atau minta ia melupakan aturan yang tersimpan.' },
  approval: { title: 'Persetujuan Owner', body: 'Berikut draf perubahan yang menunggu keputusan Owner.' },
};
type OwnerMenuPage = keyof typeof OWNER_MENU_PAGES;
const OWNER_MENU_ACTIONS: Partial<Record<OwnerMenuPage, Array<{ id: string; label: string; prompt: string }>>> = {
  summary: [
    { id: 'balance_read', label: 'Lihat saldo total', prompt: '' },
    { id: 'report_today', label: 'Laporan hari ini', prompt: '' },
    { id: 'inventory_value', label: 'Nilai inventory & modal', prompt: '' },
    { id: 'debt_report', label: 'Daftar piutang/bon', prompt: '' },
    { id: 'low_stock', label: 'Stok menipis', prompt: '' },
  ],
  catalog: [
    { id: 'product_info', label: 'Cek harga/stok barang', prompt: 'Barang mana yang ingin dicek? Sebut nama atau SKU-nya.' },
    { id: 'product_create', label: 'Tambah barang baru', prompt: 'Sebut nama dan kategori barang. Saya akan tanyakan harga, stok, dan informasi yang belum ada.' },
    { id: 'stock_in', label: 'Tambah stok', prompt: 'Sebut barang dan jumlah yang masuk. Tambahkan harga modal jika ada.' },
    { id: 'stock_adjust', label: 'Koreksi stok', prompt: 'Tulis barang dan jumlah stok fisiknya. Boleh banyak sekaligus, satu baris per barang. Di luar menu ini, awali pesan dengan "Update stok". Contoh:\nTelkomsel 3 hari : 52\nAxis 5 hari : 4' },
    { id: 'price_update', label: 'Ubah harga satu barang', prompt: 'Sebut nama barang, harga jual atau modal yang diubah, dan harga barunya.' },
    { id: 'price_bulk', label: 'Ubah harga massal', prompt: 'Sebut cakupan (semua barang/kategori/subkategori) dan persentase margin yang diinginkan.' },
    { id: 'location_move', label: 'Pindah lokasi barang', prompt: 'Sebut nama barang dan lokasi tujuan.' },
    { id: 'category_manage', label: 'Kategori & subkategori', prompt: 'Sebut tindakan (buat/ubah/hapus), nama kategori, dan nama baru jika mengubah.' },
    { id: 'catalog_update', label: 'Ubah informasi katalog', prompt: 'Sebut nama barang dan informasi yang ingin diubah, misalnya nama, SKU, provider, kategori, atau stok minimum.' },
    { id: 'catalog_delete', label: 'Hapus barang dari katalog', prompt: 'Sebut nama barang yang ingin dihapus. Saya akan memeriksa riwayatnya sebelum menyiapkan draf.' },
    { id: 'catalog_audit', label: 'Audit & rapikan katalog', prompt: 'Sebut kategori atau masalah katalog yang ingin diperiksa; jika tidak disebut, seluruh katalog akan ditinjau.' },
  ],
  sales: [
    { id: 'sale_create', label: 'Catat penjualan', prompt: 'Sebut barang dan jumlah yang terjual; jika ada beberapa, kirim semua rinciannya.' },
    { id: 'sale_edit', label: 'Koreksi penjualan', prompt: 'Sebut ID penjualan, barang, dan jumlah yang benar.' },
    { id: 'sale_return', label: 'Retur penjualan', prompt: 'Sebut ID penjualan, barang yang diretur, jumlah, dan alasan jika ada.' },
    { id: 'debt_create', label: 'Catat bon', prompt: 'Sebut nama pelanggan, nominal bon, dan keterangan barang jika ada.' },
    { id: 'debt_pay', label: 'Terima pembayaran bon', prompt: 'Sebut nama pelanggan dan jumlah pembayaran.' },
    { id: 'debt_delete', label: 'Hapus bon', prompt: 'Sebut nama pelanggan dan bon yang ingin dihapus.' },
  ],
  finance: [
    { id: 'balance_update', label: 'Perbarui saldo total', prompt: 'Berapa saldo aktual gabungan kas + elektronik sekarang? Contoh: 25 juta 168 ribu.' },
    { id: 'expense_create', label: 'Catat pengeluaran', prompt: 'Sebut nama pengeluaran dan nominalnya.' },
    { id: 'service_create', label: 'Catat biaya admin/jasa', prompt: 'Sebut jumlah layanan dan total biaya admin/jasa yang diterima.' },
    { id: 'report_period', label: 'Laporan periode tertentu', prompt: 'Sebut tanggal laporan, misalnya “laporan tanggal 28 Oktober 2026”.' },
  ],
  shift: [
    { id: 'shift_close', label: 'Tutup shift', prompt: 'Sebut shift yang ditutup dan saldo aktual untuk dicocokkan.' },
    { id: 'opname_record', label: 'Catat hasil opname', prompt: 'Sebut nama barang dan jumlah fisik hasil hitung.' },
    { id: 'opname_review', label: 'Tinjau hasil opname', prompt: 'Sebut barang yang hasil opname-nya ingin ditinjau.' },
    { id: 'opname_apply', label: 'Terapkan hasil opname', prompt: 'Sebut barang yang hasil opname-nya ingin diterapkan.' },
    { id: 'opname_delete', label: 'Hapus hasil opname', prompt: 'Sebut barang yang hasil opname-nya ingin dihapus.' },
  ],
  memory: [
    { id: 'memory_save', label: 'Ingat istilah/aturan', prompt: 'Kirim istilah atau aturan toko yang perlu saya ingat.' },
    { id: 'memory_forget', label: 'Lupakan istilah/aturan', prompt: 'Sebut istilah atau aturan yang ingin dilupakan.' },
  ],
  approval: [{ id: 'approval_help', label: 'Perbarui daftar persetujuan', prompt: '' }],
};
function ownerMenuKeyboard(page: OwnerMenuPage = 'home'): InlineKeyboard {
  if (page === 'home') return keyboard(OWNER_MENU_PAGES.home.rows);
  const actions = OWNER_MENU_ACTIONS[page] ?? [];
  const rows = actions.reduce<Array<Array<{ text: string; callback_data: string }>>>((result, action, index) => {
    if (index % 2 === 0) result.push([]);
    result[result.length - 1].push({ text: action.label, callback_data: 'rcms:owner:menu:do:' + action.id });
    return result;
  }, []);
  rows.push([{ text: '⬅️ Menu Owner', callback_data: 'rcms:owner:menu:home' }]);
  return keyboard(rows);
}
function ownerFlowKeyboard(): InlineKeyboard {
  return keyboard([[{ text: '✖️ Batal', callback_data: 'rcms:owner:menu:flow_cancel' }, { text: '⬅️ Menu Owner', callback_data: 'rcms:owner:menu:home' }]]);
}
async function showOwnerHome(chatId: bigint, ownerId: number) {
  const { rowId, state } = await getOwnerChatState(chatId, ownerId);
  if (state.menuFlow) {
    state.menuFlow = null; state.history = []; state.actions = []; state.selected = []; state.pendingMatches = [];
    await saveOwnerChatState(rowId, chatId, state);
  }
  return showOwnerMenu(chatId);
}
async function showOwnerMenu(chatId: bigint, page: OwnerMenuPage = 'home') {
  if (page === 'home') return sendTelegramMessage(chatId, OWNER_MENU_PAGES.home.title + '\nPilih kelompok fitur:', ownerMenuKeyboard(page));
  const content = OWNER_MENU_PAGES[page];
  return sendTelegramMessage(chatId, '【' + content.title + '】\n\n' + content.body + '\n\nPilih fitur:', ownerMenuKeyboard(page));
}
function ownerActionKeyboard(draftId: string): InlineKeyboard {
  return keyboard([[{ text: 'Ya, terapkan perubahan', callback_data: 'rcms:owner:confirm:' + draftId }],
    [{ text: 'Batal', callback_data: 'rcms:owner:cancel:' + draftId }]]);
}
function candidateKeyboard(draftId: string, products: CatalogProduct[]): InlineKeyboard {
  return keyboard(products.slice(0, 5).map(product => [{
    text: product.name.slice(0, 55) + ' · stok ' + product.stock,
    callback_data: 'rcms:owner:select:' + draftId + ':' + product.id,
  }]));
}
function agentCandidateKeyboard(ownerId: number, actionIndex: number, products: CatalogProduct[]): InlineKeyboard {
  return keyboard(products.slice(0, 5).map(product => [{
    text: product.name.slice(0, 48) + ' · stok ' + product.stock,
    callback_data: `rcms:owner:pick:${ownerId}:${actionIndex}:${product.id}`,
  }]));
}

export async function getCatalog(): Promise<CatalogProduct[]> {
  const startedAt = Date.now();
  try {
    const rows = await prisma.product.findMany({
      take: 3001, orderBy: { name: 'asc' },
      select: { id: true, name: true, sku: true, provider: true, validity: true, stock: true, minStock: true, updatedAt: true,
        costPrice: true, sellPrice: true, locationId: true, category: { select: { name: true } }, location: { select: { name: true } } },
    });
    const quotas = await loadQuotas();
    // Silikon bisa ada di beberapa rak: nama lokasinya digabung ("A1, A2").
    const extra = await extraRacks(prisma, rows.filter(row => isUncounted(row.name)).map(row => row.id));
    return rows.map(row => {
      const label = extra.has(row.id) ? rackLabel(row.locationId && row.location ? { id: row.locationId, name: row.location.name } : null, extra.get(row.id)) : null;
      return { ...row, location: label ? { name: label } : row.location, quota: quotas.get(row.id) ?? null };
    });
  } catch {
    logOwnerDiagnostic('product_catalog_lookup', 'database_error', startedAt);
    throw new OwnerAssistantDatabaseError('product_catalog_lookup');
  }
}

export async function findProductCandidates(query: string, catalog: CatalogProduct[]): Promise<CatalogProduct[]> {
  const cleanSkuQuery = query.trim().replace(/^(?:sku|kode(?:\s+barang)?)\s*[:#-]?\s*/i, '');
  const normalizedSkuQuery = cleanSkuQuery.toLocaleLowerCase('id-ID');
  const skuMatches = catalog.filter(product => product.sku?.toLocaleLowerCase('id-ID') === normalizedSkuQuery ||
    (normalizedSkuQuery.length >= 3 && product.sku?.toLocaleLowerCase('id-ID').includes(normalizedSkuQuery)));
  if (skuMatches.length) return skuMatches.slice(0, 5);
  const terms = catalogSearchTerms(query);
  const withQuota = (product: CatalogProduct) => [product.validity, product.quota].filter(Boolean).join(' ') || null;
  const ranked = rankCatalogProducts(catalog.map(product => ({ ...product, categoryName: product.category.name, validity: withQuota(product) })), terms);
  if (ranked.length) {
    const best = ranked[0];
    const threshold = Math.max(0.65, best.score * 0.72);
    const eligible = ranked.filter(item => item.score >= threshold && item.matched >= Math.min(2, terms.length) &&
      respectsNumericAttributes(query, { id: item.product.id, name: item.product.name, categoryName: item.product.categoryName,
        provider: item.product.provider, validity: item.product.validity })).slice(0, 5);
    if (eligible.length) return eligible.map(item => catalog.find(product => product.id === item.product.id)!).filter(Boolean);
    // Masa aktif ("5 hari") tidak tercatat pada beberapa barang lama. Bila hanya itu yang membuat tidak cocok dan tepat satu barang
    // tanpa masa aktif yang cocok dengan sisa katanya, pakai barang itu.
    const dayTerms = terms.filter(term => /^\d+hari$/.test(term));
    if (dayTerms.length) {
      const queryWithoutDays = terms.filter(term => !dayTerms.includes(term)).join(' ');
      const relaxed = ranked.filter(item => !item.product.validity && item.score >= threshold && item.matched >= Math.min(2, terms.length - dayTerms.length) &&
        respectsNumericAttributes(queryWithoutDays, { id: item.product.id, name: item.product.name, categoryName: item.product.categoryName,
          provider: item.product.provider, validity: item.product.validity }));
      if (relaxed.length === 1) { const found = catalog.find(product => product.id === relaxed[0].product.id); if (found) return [found]; }
    }
  }
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey || catalog.length > 3000) return [];
  try {
    const semantic = await semanticCatalogSearch(query, catalog.map(product => ({
      id: product.id, name: product.name, categoryName: product.category.name, provider: product.provider, validity: product.validity,
    })), apiKey);
    const ids = semantic.filter(match => match.confidence !== 'low').map(match => match.id).slice(0, 5);
    return ids.map(id => catalog.find(product => product.id === id)!).filter(Boolean);
  } catch { return []; }
}

function productDescription(product: CatalogProduct): string {
  const margin = product.sellPrice - product.costPrice;
  const marginPct = product.costPrice === 0n ? 'tidak tersedia (modal 0)' :
    ((Number(margin) / Number(product.costPrice)) * 100).toLocaleString('id-ID', { maximumFractionDigits: 1 }) + '%';
  return [
    '📦 ' + product.name + (product.sku ? ' · SKU ' + product.sku : ''),
    'Kategori: ' + product.category.name + (product.provider ? ' · ' + product.provider : '') + (product.validity ? ' · ' + product.validity : '') + (product.quota ? ' · kuota ' + product.quota : ''),
    (isUncounted(product.name) ? (product.location?.name ? 'Lokasi: ' + product.location.name : 'Lokasi belum diisi') : 'Stok: ' + product.stock + ' unit' + (product.location?.name ? ' · Lokasi: ' + product.location.name : '')),
    'Harga jual: ' + formatIdr(product.sellPrice),
    'Harga modal: ' + formatIdr(product.costPrice),
    'Margin kotor/unit: ' + formatIdr(margin) + ' (' + marginPct + ')',
  ].join('\n');
}

async function saveSelection(chatId: bigint, intent: OwnerIntent, products: CatalogProduct[], kind: string): Promise<string> {
  const draft = await prisma.telegramDraft.create({
    data: { chatId, kind, payload: { version: 1, intent, candidateIds: products.map(product => product.id) },
      status: 'PENDING', expiresAt: new Date(Date.now() + DRAFT_TTL) },
    select: { id: true },
  });
  return draft.id;
}

async function createOperationDraft(chatId: bigint, operation: OwnerOperation, preview: string) {
  const draft = await prisma.telegramDraft.create({
    data: { chatId, kind: 'OWNER_OPERATION', payload: operation as object, status: 'PENDING', expiresAt: new Date(Date.now() + DRAFT_TTL) },
    select: { id: true },
  });
  return sendTelegramMessage(chatId, preview + '\n\nBelum ada perubahan. Tekan tombol untuk menerapkan, berlaku 15 menit.', ownerActionKeyboard(draft.id));
}

async function prepareProductIntent(chatId: bigint, ownerId: bigint, intent: OwnerIntent, product: CatalogProduct) {
  if (intent.kind === 'product_info') return sendTelegramMessage(chatId, productDescription(product));
  if (intent.kind === 'stock_in') {
    if (!intent.quantity || intent.quantity < 1) return sendTelegramMessage(chatId, 'Berapa jumlah barang yang masuk? Tulis jumlahnya, misalnya: tambah 20 pcs.');
    const cost = parseOwnerRupiah(intent.unitCost);
    if (cost === null || cost <= 0n) return sendTelegramMessage(chatId, 'Harga modal per unit belum jelas. Tulis nominalnya, misalnya “modal 19rb”.');
    if (product.stock + intent.quantity > 1_000_000) return sendTelegramMessage(chatId, 'Jumlah stok setelah barang masuk melewati batas sistem. Periksa kembali jumlahnya.');
    const operation: OwnerOperation = { version: 1, kind: 'STOCK_IN', ownerId: ownerId.toString(), productId: product.id,
      productName: product.name, expected: expectedProduct(product), proposed: { quantity: intent.quantity, unitCost: cost.toString(), supplier: intent.supplier } };
    return createOperationDraft(chatId, operation,
      'Barang masuk — ' + product.name + '\nStok: ' + product.stock + ' → ' + (product.stock + intent.quantity) + '\nModal/unit: ' + formatIdr(product.costPrice) + ' → ' + formatIdr(cost) +
      (intent.supplier ? '\nPemasok: ' + intent.supplier : ''));
  }
  if (intent.kind === 'stock_adjust') {
    if (intent.newStock === null) return sendTelegramMessage(chatId, 'Jumlah stok fisik belum jelas. Sebutkan jumlah akhirnya, misalnya “jadi 35 pcs”.');
    if (!intent.reason?.trim()) return sendTelegramMessage(chatId, 'Koreksi stok perlu alasan. Contoh: “karena hasil opname”.');
    if (intent.newStock === product.stock) return sendTelegramMessage(chatId, product.name + ' sudah memiliki stok ' + product.stock + ' unit. Tidak ada perubahan.');
    const operation: OwnerOperation = { version: 1, kind: 'STOCK_ADJUST', ownerId: ownerId.toString(), productId: product.id,
      productName: product.name, expected: expectedProduct(product), proposed: { newStock: intent.newStock, reason: intent.reason } };
    return createOperationDraft(chatId, operation,
      'Koreksi stok — ' + product.name + '\nStok sistem: ' + product.stock + ' → stok fisik: ' + intent.newStock + '\nAlasan: ' + intent.reason);
  }
  if (intent.kind === 'price_update') {
    if (!intent.field) return sendTelegramMessage(chatId, 'Harga yang ingin diubah belum jelas. Tulis “harga jual” atau “harga modal”.');
    const amount = parseOwnerRupiah(intent.amount);
    if (amount === null) return sendTelegramMessage(chatId, 'Nominal harga belum jelas. Contoh: “jadi 35rb”.');
    const oldPrice = intent.field === 'sellPrice' ? product.sellPrice : product.costPrice;
    if (oldPrice === amount) return sendTelegramMessage(chatId, 'Harga ' + product.name + ' sudah ' + formatIdr(amount) + '. Tidak ada perubahan.');
    const operation: OwnerOperation = { version: 1, kind: 'PRICE_UPDATE', ownerId: ownerId.toString(), productId: product.id,
      productName: product.name, expected: expectedProduct(product), proposed: { field: intent.field, amount: amount.toString() } };
    return createOperationDraft(chatId, operation,
      'Perubahan harga — ' + product.name + '\n' + (intent.field === 'sellPrice' ? 'Harga jual' : 'Harga modal') + ': ' + formatIdr(oldPrice) + ' → ' + formatIdr(amount));
  }
  if (intent.kind === 'location_move') {
    if (!intent.targetLocation) return sendTelegramMessage(chatId, 'Sebutkan lokasi tujuan, misalnya “pindah ke Gudang”.');
    const matches = await prisma.location.findMany({ where: { name: { contains: intent.targetLocation, mode: 'insensitive' } }, orderBy: { name: 'asc' }, take: 6 });
    if (matches.length !== 1) return sendTelegramMessage(chatId, matches.length
      ? 'Ada beberapa lokasi yang cocok: ' + matches.map(location => location.name).join(', ') + '. Kirim nama lokasi yang persis.'
      : 'Lokasi “' + intent.targetLocation + '” tidak ditemukan. Saya tidak membuat lokasi baru dari chat.');
    const location = matches[0];
    if (location.id === product.locationId) return sendTelegramMessage(chatId, product.name + ' sudah berada di ' + location.name + '.');
    const operation: OwnerOperation = { version: 1, kind: 'LOCATION_MOVE', ownerId: ownerId.toString(), productId: product.id,
      productName: product.name, expected: expectedProduct(product), proposed: { targetLocationId: location.id, targetLocationName: location.name } };
    return createOperationDraft(chatId, operation,
      'Pindah lokasi produk — ' + product.name + '\nLokasi: ' + (product.location?.name ?? 'belum ditentukan') + ' → ' + location.name +
      '\nStok fisik di RMCS tetap ' + product.stock + ' unit; model RMCS menyimpan satu lokasi per produk.');
  }
}

async function showBusinessReport(requestedDate: string | null, shift: string | null): Promise<string> {
  const today = jakartaTodayBounds();
  const date = requestedDate ?? today.date;
  const start = requestedDate ? new Date(requestedDate + 'T00:00:00+07:00') : today.start;
  const end = new Date(start.getTime() + 86_400_000);
  const trendStart = new Date(start.getTime() - 6 * 86_400_000);
  const shiftWhere = shift ? { shiftLabel: { equals: shift, mode: 'insensitive' as const } } : {};
  // Web App sudah tidak dipakai: sumber utama adalah rekap shift Telegram yang sudah dikonfirmasi.
  const [recentReports, postings] = await Promise.all([
    prisma.telegramShiftReport.findMany({ where: { confirmedAt: { gte: trendStart, lt: end }, ...shiftWhere },
      select: { confirmedAt: true, shiftLabel: true, payload: true }, orderBy: { confirmedAt: 'asc' }, take: 500 }),
    prisma.telegramInventoryPosting.groupBy({ by: ['productId'],
      where: { report: { confirmedAt: { gte: start, lt: end }, ...shiftWhere } },
      _sum: { appliedQty: true }, orderBy: { _sum: { appliedQty: 'desc' } }, take: 8 }),
  ]);
  const todayReports = recentReports.filter(report => report.confirmedAt >= start && report.confirmedAt < end);
  const names = await prisma.product.findMany({ where: { id: { in: postings.map(row => row.productId) } }, select: { id: true, name: true } });
  const nameById = new Map(names.map(product => [product.id, product.name]));
  const topItems = postings.filter(row => (row._sum.appliedQty ?? 0) > 0)
    .map(row => '• ' + (nameById.get(row.productId) ?? 'Barang dihapus') + ': ' + (row._sum.appliedQty ?? 0) + ' unit');
  return formatRecapReport({
    dateLabel: date, shift, today: sumRecapReports(todayReports), recent: dailyRecapSummaries(recentReports),
    topItems, formatMoney: formatIdr,
  });
}
async function showInventoryValue(chatId: bigint) {
  const catalog = await getCatalog();
  if (catalog.length > 3000) return sendTelegramMessage(chatId, 'Katalog terlalu besar untuk menghitung nilai inventory dengan aman.');
  const modal = catalog.reduce((sum, product) => sum + product.costPrice * BigInt(product.stock), 0n);
  const retail = catalog.reduce((sum, product) => sum + product.sellPrice * BigInt(product.stock), 0n);
  return sendTelegramMessage(chatId, `Nilai inventory saat ini (${catalog.length} produk):\nTotal modal: ${formatIdr(modal)}\nNilai pada harga jual: ${formatIdr(retail)}\nSelisih: ${formatIdr(retail - modal)}`);
}
async function showLowStock(chatId: bigint) {
  const catalog = await getCatalog();
  if (catalog.length > 3000) return sendTelegramMessage(chatId, 'Katalog terlalu besar untuk memeriksa stok menipis dengan aman.');
  const items = catalog.filter(product => product.stock <= product.minStock && !isUncounted(product.name)).sort((a, b) => a.stock - b.stock);
  return sendTelegramMessage(chatId, items.length
    ? `Barang menipis/habis (${items.length}):\n${items.slice(0, 25).map(product => `• ${product.name}: ${product.stock} (minimum ${product.minStock})${product.location?.name ? ` · ${product.location.name}` : ''}`).join('\n')}${items.length > 25 ? `\n…dan ${items.length - 25} barang lainnya.` : ''}`
    : 'Tidak ada barang yang mencapai batas stok minimum saat ini.');
}
async function showDebtReport(chatId: bigint) {
  const debts = await prisma.debt.findMany({ where: { status: 'BELUM' }, orderBy: { createdAt: 'desc' }, take: 100,
    select: { id: true, customer: true, amount: true, paid: true, description: true, createdAt: true } });
  const open = debts.filter(debt => debt.amount > debt.paid);
  const total = open.reduce((sum, debt) => sum + debt.amount - debt.paid, 0n);
  return sendTelegramMessage(chatId, open.length
    ? `Piutang belum lunas (${open.length}${debts.length === 100 ? '+' : ''}) · total ${formatIdr(total)}:\n${open.slice(0, 25).map(debt => `• ${debt.customer}: ${formatIdr(debt.amount - debt.paid)}${debt.description ? ` · ${debt.description}` : ''}`).join('\n')}${open.length > 25 ? `\n…dan ${open.length - 25} bon lainnya.` : ''}`
    : 'Tidak ada piutang yang belum lunas.');
}

function isCombinedBalanceQuestion(text: string) {
  return /(?:\b(?:berapa|brp)\b.{0,40}\b(?:saldo|kas|cash|uang)\b|\b(?:saldo|cash|kas|uang)\b.{0,40}\b(?:berapa|brp)\b|\b(?:cek|lihat|tampilkan|posisi)\b.{0,20}\bsaldo\b)/i.test(text);
}
async function showCombinedBalance() {
  const settings = await prisma.settings.findUnique({ where: { id: 1 }, select: { balanceInitial: true } });
  const total = await computeCash() + (settings?.balanceInitial ?? 0n);
  return 'Saldo total kas + elektronik yang tercatat sekarang: ' + formatIdr(total) + '.';
}
async function showProductIntent(chatId: bigint, ownerId: number, intent: OwnerIntent) {
  if (intent.kind === 'low_stock') {
    const catalog = await getCatalog();
    if (catalog.length > 3000) return sendTelegramMessage(BigInt(ownerId), 'Katalog melebihi batas pemeriksaan stok minimum. Minta administrator meninjau laporan di Web App.');
    const products = catalog.filter(product => product.stock <= product.minStock && !isUncounted(product.name)).sort((a, b) => a.stock - b.stock);
    if (!products.length) return sendTelegramMessage(chatId, 'Tidak ada barang yang mencapai batas stok minimum saat ini.');
    return sendTelegramMessage(chatId, 'Barang dengan stok menipis/habis (' + products.length + '):\n' +
      products.slice(0, 25).map(product => '• ' + product.name.slice(0, 80) + ': ' + product.stock + ' (minimum ' + product.minStock + ')' +
        (product.location?.name ? ' · ' + product.location.name : '')).join('\n') +
      (products.length > 25 ? '\n…dan ' + (products.length - 25) + ' barang lainnya.' : ''));
  }
  if (intent.kind === 'inventory_value') {
    const products = await getCatalog();
    if (products.length > 3000) return sendTelegramMessage(chatId, 'Katalog melebihi batas kalkulasi laporan. Nilai persediaan belum dihitung.');
    const modal = products.reduce((sum, product) => sum + product.costPrice * BigInt(product.stock), 0n);
    const retail = products.reduce((sum, product) => sum + product.sellPrice * BigInt(product.stock), 0n);
    return sendTelegramMessage(chatId, 'Nilai persediaan saat ini (' + products.length + ' produk):\nTotal modal stok: ' + formatIdr(modal) +
      '\nNilai inventory pada harga jual: ' + formatIdr(retail) + '\nSelisih nilai jual dan modal: ' + formatIdr(retail - modal));
  }
  if (intent.kind === 'business_report_today') return sendTelegramMessage(BigInt(ownerId), await showBusinessReport(intent.date, intent.shift));
  if (intent.kind !== 'product_info' && intent.kind !== 'stock_in' && intent.kind !== 'stock_adjust' &&
      intent.kind !== 'price_update' && intent.kind !== 'location_move') {
    return sendTelegramMessage(BigInt(ownerId), 'Saya belum memahami maksudnya. Coba tanya stok/harga, barang masuk, koreksi stok beserta alasan, ubah harga, atau laporan hari ini.');
  }
  const catalog = await getCatalog();
  if (catalog.length > 3000) return sendTelegramMessage(BigInt(ownerId), 'Katalog melebihi batas pencarian. Minta administrator meninjau sebelum saya memilih barang.');
  const candidates = await findProductCandidates(intent.query, catalog);
  if (!candidates.length) return sendTelegramMessage(BigInt(ownerId), 'Saya belum menemukan barang yang cocok di katalog untuk “' + intent.query + '”. Saya tidak membuat barang atau memilih sendiri. Coba kirim nama, SKU, provider, atau kategori yang lebih spesifik.');
  if (candidates.length > 1) {
    const selectionKind = intent.kind === 'product_info' ? 'OWNER_SELECT_INFO' : 'OWNER_SELECT_WRITE';
    const draftId = await saveSelection(BigInt(ownerId), intent, candidates, selectionKind);
    return sendTelegramMessage(BigInt(ownerId), 'Saya menemukan beberapa barang yang mungkin cocok. Pilih barang yang tepat:', candidateKeyboard(draftId, candidates));
  }
  return prepareProductIntent(BigInt(ownerId), BigInt(ownerId), intent, candidates[0]);
}

async function claimPendingDraft(draftId: string, chatId: bigint, kind: string, now = new Date()) {
  return prisma.telegramDraft.updateMany({
    where: { id: draftId, chatId, kind, status: 'PENDING', expiresAt: { gt: now } },
    data: { status: 'PROCESSING' },
  });
}

function ownerConversationId(ownerId: number) { return 'owner-agent-' + ownerId; }
function parseOwnerChatState(value: unknown, ownerId: number): OwnerChatState | null {
  if (!value || typeof value !== 'object') return null;
  const state = value as Partial<OwnerChatState>;
  if (state.version !== 1 || state.ownerId !== String(ownerId) || !Array.isArray(state.history) ||
      !Array.isArray(state.actions) || !Array.isArray(state.selected)) return null;
  return { version: 1, ownerId: String(ownerId), history: state.history.slice(-12), actions: state.actions,
    selected: state.selected, pendingMatches: Array.isArray(state.pendingMatches) ? state.pendingMatches : [],
    proposalDraftId: typeof state.proposalDraftId === 'string' ? state.proposalDraftId : null,
    preview: typeof state.preview === 'string' ? state.preview : null,
    menuFlow: typeof state.menuFlow === 'string' ? state.menuFlow : null,
    pricePending: Array.isArray(state.pricePending) ? state.pricePending.filter((item): item is PendingPrice => !!item && Number.isSafeInteger(item.id) && typeof item.name === 'string').slice(0, 40) : undefined } as OwnerChatState;
}

async function getOwnerChatState(chatId: bigint, ownerId: number): Promise<{ rowId: string; state: OwnerChatState }> {
  const rowId = ownerConversationId(ownerId), now = new Date();
  const startedAt = Date.now();
  try {
    const existing = await prisma.telegramDraft.findUnique({ where: { id: rowId } });
    const saved = existing && existing.kind === 'OWNER_CONVERSATION' && existing.chatId === chatId &&
      ['PENDING', 'PROCESSING'].includes(existing.status) && existing.expiresAt > now ? parseOwnerChatState(existing.payload, ownerId) : null;
    if (saved) return { rowId, state: saved };
    const initial: OwnerChatState = { version: 1, ownerId: String(ownerId), history: [], actions: [], selected: [],
      pendingMatches: [], proposalDraftId: null, preview: null, menuFlow: null };
    await prisma.telegramDraft.upsert({ where: { id: rowId },
      create: { id: rowId, chatId, kind: 'OWNER_CONVERSATION', payload: initial as object, status: 'PENDING', expiresAt: new Date(Date.now() + CHAT_TTL) },
      update: { chatId, kind: 'OWNER_CONVERSATION', payload: initial as object, status: 'PENDING', expiresAt: new Date(Date.now() + CHAT_TTL), confirmedAt: null },
    });
    return { rowId, state: initial };
  } catch {
    logOwnerDiagnostic('conversation_state_read', 'database_error', startedAt);
    throw new OwnerAssistantDatabaseError('conversation_state_read');
  }
}

async function beginOwnerMenuFlow(chatId: bigint, ownerId: number, action: { id: string; label: string; prompt: string }) {
  const { rowId, state } = await getOwnerChatState(chatId, ownerId);
  const claimed = await prisma.telegramDraft.updateMany({ where: { id: rowId, kind: 'OWNER_CONVERSATION', status: 'PENDING', expiresAt: { gt: new Date() } }, data: { status: 'PROCESSING' } });
  if (claimed.count !== 1) return sendTelegramMessage(chatId, 'Saya sedang memproses pesan sebelumnya. Tunggu sebentar lalu pilih lagi.');
  try {
    const pending = state.proposalDraftId ? await prisma.telegramDraft.findUnique({ where: { id: state.proposalDraftId } }) : null;
    if (pending && ['OWNER_OPERATION', 'OWNER_ASSISTANT_ACTION'].includes(pending.kind) && pending.status === 'PENDING' && pending.expiresAt > new Date()) {
      await saveOwnerChatState(rowId, chatId, state);
      return sendTelegramMessage(chatId, 'Masih ada draf yang menunggu keputusan. Konfirmasikan/batalkan draf itu dulu, atau buka menu Persetujuan.');
    }
    state.history = [
      { role: 'user', content: `Saya memilih fitur Owner: ${action.label}.` },
      { role: 'assistant', content: action.prompt },
    ];
    state.actions = []; state.selected = []; state.pendingMatches = [];
    state.proposalDraftId = null; state.preview = null; state.menuFlow = action.id;
    await saveOwnerChatState(rowId, chatId, state);
    return sendTelegramMessage(chatId, action.prompt, ownerFlowKeyboard());
  } catch (error) {
    await prisma.telegramDraft.updateMany({ where: { id: rowId, kind: 'OWNER_CONVERSATION', status: 'PROCESSING' }, data: { status: 'PENDING' } });
    throw error;
  }
}

async function saveOwnerChatState(rowId: string, chatId: bigint, state: OwnerChatState, status: 'PENDING' | 'PROCESSING' = 'PENDING') {
  const startedAt = Date.now();
  try {
    await prisma.telegramDraft.update({ where: { id: rowId }, data: {
      chatId, kind: 'OWNER_CONVERSATION', payload: state as object, status, expiresAt: new Date(Date.now() + CHAT_TTL),
    } });
  } catch {
    logOwnerDiagnostic('conversation_state_write', 'database_error', startedAt);
    throw new OwnerAssistantDatabaseError('conversation_state_write');
  }
}

function actionQuery(action: OwnerAgentAction): string | null {
  return 'query' in action ? action.query : null;
}
function sameActions(left: OwnerAgentAction[], right: OwnerAgentAction[]) { return JSON.stringify(left) === JSON.stringify(right); }
function uniqueMessages(parts: Array<string | null | undefined>) {
  const seen = new Set<string>();
  return parts.map(part => part?.trim() ?? '').filter(part => {
    if (!part) return false;
    const key = part.toLocaleLowerCase('id-ID').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).join('\n\n');
}
function clarificationReply(content: string, clarification: string) {
  const details = uniqueMessages([content, clarification])
    .replace(/\bBelum ada perubahan\b[.!?]*/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return [details, 'Belum ada perubahan.'].filter(Boolean).join('\n\n');
}
function rememberOwnerReply(state: OwnerChatState, reply: string) {
  const assistantTurn = [...state.history].reverse().find(message => message.role === 'assistant');
  if (assistantTurn) assistantTurn.content = reply.slice(0, 1200);
}
function selectedProduct(state: OwnerChatState, index: number, query: string): number | null {
  return state.selected.find(item => item.actionIndex === index && item.query === query)?.productId ?? null;
}

function validateBatch(value: unknown): OwnerBatch | null {
  if (!value || typeof value !== 'object') return null;
  const batch = value as Partial<OwnerBatch>;
  if (batch.version !== 2 || !/^\d{1,20}$/.test(batch.ownerId ?? '') || !Array.isArray(batch.operations) ||
      !batch.operations.length || !Array.isArray(batch.labels) || batch.operations.length !== batch.labels.length ||
      !batch.operations.every(operation => parseBatchOperation(operation) !== null) || !batch.labels.every(label => typeof label === 'string')) return null;
  return batch as OwnerBatch;
}

function makeOwnerOperation(ownerId: number, kind: OwnerOperation['kind'], product: CatalogProduct,
  proposed: OwnerOperation['proposed']): OwnerOperation {
  return { version: 1, kind, ownerId: String(ownerId), productId: product.id, productName: product.name,
    expected: expectedProduct(product), proposed };
}

export async function planOwnerOperations(action: OwnerAgentAction, product: CatalogProduct, ownerId: number):
  Promise<{ operations: OwnerOperation[]; labels: string[]; clarification?: string }> {
  if (action.kind === 'propose_stock_in') {
    if (!action.quantity || action.quantity < 1) return { operations: [], labels: [], clarification: `Berapa unit ${product.name} yang masuk?` };
    const pricing = planStockInPricing(action), sell = pricing.sellPrice, margin = parseOwnerRupiah(action.margin);
    if (pricing.clarification) return { operations: [], labels: [], clarification: `${pricing.clarification} Tolong pastikan angkanya.` };
    // Modal tidak disebut: pakai modal yang sudah tercatat pada barang itu; hanya tanya bila barangnya belum punya modal.
    const reusedCost = pricing.unitCost === null && product.costPrice > 0n;
    const cost = pricing.unitCost ?? (product.costPrice > 0n ? product.costPrice : null);
    if (cost === null || cost <= 0n) return { operations: [], labels: [], clarification: `${product.name} belum punya modal tercatat. Sebutkan modal per unit, atau harga jual dan margin per unit agar saya hitung modalnya.` };
    if (product.stock + action.quantity > 1_000_000) return { operations: [], labels: [], clarification: `Stok ${product.name} melewati batas sistem. Periksa jumlahnya.` };
    const operations = [makeOwnerOperation(ownerId, 'STOCK_IN', product,
      { quantity: action.quantity, unitCost: cost.toString(), supplier: action.supplier })];
    const labels = [`Barang masuk ${action.quantity} unit; stok ${product.stock} → ${product.stock + action.quantity}; ${reusedCost ? `modal/unit tetap ${formatIdr(cost)} (sama seperti sebelumnya)` : `modal/unit ${formatIdr(product.costPrice)} → ${formatIdr(cost)}`}${pricing.derived ? ` (diturunkan dari jual ${formatIdr(sell!)} − margin ${formatIdr(margin!)})` : ''}`];
    if (sell !== null && sell !== product.sellPrice) {
      operations.push(makeOwnerOperation(ownerId, 'PRICE_UPDATE', product, { field: 'sellPrice', amount: sell.toString() }));
      labels.push(`Harga jual ${formatIdr(product.sellPrice)} → ${formatIdr(sell)}${margin !== null ? `; margin/unit ${formatIdr(margin)} dipertahankan` : ''}`);
    }
    return { operations, labels };
  }
  if (action.kind === 'propose_stock_adjustment') {
    // Alasan tidak wajib: owner cukup menyebut barang dan jumlah stok fisiknya.
    if (action.targetStock === null) return { operations: [], labels: [], clarification: `Berapa stok fisik ${product.name} sekarang?` };
    const reason = action.reason || 'Koreksi stok fisik oleh owner';
    if (action.targetStock === product.stock) return { operations: [], labels: [`Stok ${product.name} sudah ${product.stock}; tidak perlu diubah.`] };
    return { operations: [makeOwnerOperation(ownerId, 'STOCK_ADJUST', product, { newStock: action.targetStock, reason })],
      labels: [`Koreksi stok ${product.stock} → ${action.targetStock}${action.reason ? `; alasan: ${action.reason}` : ''}`] };
  }
  if (action.kind === 'propose_price_update') {
    const amount = parseOwnerRupiah(action.amount);
    if (amount === null || action.field === null) return { operations: [], labels: [], clarification: `Harga atau jenis perubahan untuk ${product.name} belum jelas.` };
    if (action.field === 'margin') {
      const sell = product.costPrice + amount;
      if (sell > 1_000_000_000_000n) return { operations: [], labels: [], clarification: `Hasil harga jual untuk ${product.name} melewati batas sistem.` };
      return { operations: [makeOwnerOperation(ownerId, 'PRICE_UPDATE', product, { field: 'sellPrice', amount: sell.toString() })],
        labels: [`Margin/unit ${formatIdr(product.sellPrice - product.costPrice)} → ${formatIdr(amount)}; harga jual ${formatIdr(product.sellPrice)} → ${formatIdr(sell)} (dihitung dari modal ${formatIdr(product.costPrice)} + margin)`] };
    }
    const current = action.field === 'sellPrice' ? product.sellPrice : product.costPrice;
    if (amount === current) return { operations: [], labels: [`${action.field === 'sellPrice' ? 'Harga jual' : 'Modal'} ${product.name} sudah ${formatIdr(amount)}.`] };
    return { operations: [makeOwnerOperation(ownerId, 'PRICE_UPDATE', product, { field: action.field, amount: amount.toString() })],
      labels: [`${action.field === 'sellPrice' ? 'Harga jual' : 'Modal'} ${formatIdr(current)} → ${formatIdr(amount)}`] };
  }
  if (action.kind === 'propose_location_change') {
    if (!action.location) return { operations: [], labels: [], clarification: `Lokasi tujuan ${product.name} belum disebutkan.` };
    const matches = await prisma.location.findMany({ where: { name: { contains: action.location, mode: 'insensitive' } }, orderBy: { name: 'asc' }, take: 6 });
    if (matches.length !== 1) return { operations: [], labels: [], clarification: matches.length
      ? `Saya menemukan beberapa lokasi untuk ${product.name}: ${matches.map(item => item.name).join(', ')}. Pilih satu nama lokasi.`
      : `Lokasi “${action.location}” belum ada. Bilang “buat lokasi ${action.location}” kalau mau saya buatkan dulu, lalu ulangi pemindahannya.` };
    const location = matches[0];
    if (location.id === product.locationId) return { operations: [], labels: [`${product.name} sudah berada di ${location.name}.`] };
    return { operations: [makeOwnerOperation(ownerId, 'LOCATION_MOVE', product,
      { targetLocationId: location.id, targetLocationName: location.name })],
      labels: [`Lokasi ${product.location?.name ?? 'belum ditentukan'} → ${location.name}; stok fisik ${product.stock} tetap.`] };
  }
  return { operations: [], labels: [] };
}

// "Buat produk X" padahal X sudah ada di katalog: perlakukan sebagai ubah/timpa harga dan stok, bukan membuat duplikat.
function numericTermsMatch(query: string, product: CatalogProduct): boolean {
  const tokens = new Set(catalogSearchTerms([product.name, product.provider, product.validity].filter(Boolean).join(' ')));
  const hasDayToken = [...tokens].some(token => /hari$/.test(token));
  return catalogSearchTerms(query).filter(term => /\d/.test(term)).every(term => (/hari$/.test(term) && !hasDayToken) || tokens.has(term));
}
async function existingProductForCreate(action: Extract<OwnerAgentAction, { kind: 'propose_product_create' }>, catalog: CatalogProduct[], latestOwnerText: string) {
  if (!action.name || !catalog.length || /\b(?:produk|barang)\s+baru\b/i.test(latestOwnerText)) return null;
  const matches = (await findProductCandidates(action.name, catalog)).filter(product => strictProductMatch(action.name!, product));
  if (!matches.length) return null;
  if (matches.length > 1) return { status: 'AMBIGUOUS' as const, names: matches.map(product => product.name) };
  const product = matches[0], query = product.name, actions: OwnerAgentAction[] = [];
  if (action.unitCost) actions.push({ kind: 'propose_price_update', query, field: 'costPrice', amount: action.unitCost });
  if (action.sellPrice) actions.push({ kind: 'propose_price_update', query, field: 'sellPrice', amount: action.sellPrice });
  if (action.quantity !== null) actions.push({ kind: 'propose_stock_adjustment', query, targetStock: action.quantity, reason: 'Disesuaikan pemilik lewat asisten' });
  return { status: 'EXISTING' as const, product, actions };
}

async function planProductCreate(action: Extract<OwnerAgentAction, { kind: 'propose_product_create' }>, ownerId: number) {
  const name = action.name?.trim();
  if (!name) return { clarification: 'Nama produk yang akan dibuat belum jelas. Sebutkan nama barangnya.' };
  if (!action.category?.trim()) return { clarification: `Kategori untuk “${name}” belum disebutkan. Sebutkan kategori yang sudah ada di katalog.` };
  if (!action.quantity || action.quantity < 1) return { clarification: `Berapa stok awal “${name}” yang ingin dimasukkan?` };
  if (action.quantity > 1_000_000) return { clarification: 'Stok awal melewati batas sistem. Periksa jumlahnya.' };
  const sellPrice = parseOwnerRupiah(action.sellPrice);
  const explicitCost = parseOwnerRupiah(action.unitCost);
  const margin = parseOwnerRupiah(action.margin);
  if (sellPrice === null || sellPrice <= 0n) return { clarification: `Harga jual “${name}” belum jelas. Sebutkan nominalnya.` };
  if (margin !== null && (margin <= 0n || margin >= sellPrice)) return { clarification: `Margin untuk “${name}” tidak cocok dengan harga jual. Pastikan kedua nominalnya.` };
  const derivedCost = margin === null ? null : sellPrice - margin;
  if (explicitCost !== null && derivedCost !== null && explicitCost !== derivedCost) {
    return { clarification: `Modal ${formatIdr(explicitCost)} tidak sama dengan harga jual dikurangi margin (${formatIdr(derivedCost)}). Mana yang benar?` };
  }
  const costPrice = explicitCost ?? derivedCost;
  if (costPrice === null || costPrice <= 0n) return { clarification: `Sebutkan modal per unit “${name}”, atau harga jual dan margin agar modalnya bisa dihitung.` };

  const category = await prisma.category.findFirst({ where: { name: { equals: action.category.trim(), mode: 'insensitive' } }, select: { id: true, name: true } });
  if (!category) {
    const categories = await prisma.category.findMany({ select: { name: true }, orderBy: { sortOrder: 'asc' }, take: 50 });
    return { clarification: `Kategori “${action.category}” belum ada di katalog. Kategori yang tersedia: ${categories.map(item => item.name).join(', ') || 'belum ada'}. Sebutkan salah satunya; saya tidak membuat kategori otomatis.` };
  }
  let subcategory: { id: number; name: string } | null = null;
  if (action.subcategory) {
    subcategory = await prisma.subcategory.findFirst({ where: { categoryId: category.id, name: { equals: action.subcategory, mode: 'insensitive' } }, select: { id: true, name: true } });
    if (!subcategory) {
      const available = await prisma.subcategory.findMany({ where: { categoryId: category.id }, select: { name: true }, orderBy: { name: 'asc' }, take: 50 });
      return { clarification: `Subkategori “${action.subcategory}” tidak ditemukan di ${category.name}. Pilihan yang tersedia: ${available.map(item => item.name).join(', ') || 'tidak ada'}.` };
    }
  }
  let location: { id: number; name: string } | null = null;
  if (action.location) {
    location = await prisma.location.findFirst({ where: { name: { equals: action.location, mode: 'insensitive' } }, select: { id: true, name: true } });
    if (!location) {
      const locations = await prisma.location.findMany({ select: { name: true }, orderBy: { name: 'asc' }, take: 50 });
      return { clarification: `Lokasi “${action.location}” belum ada. Pilihan: ${locations.map(item => item.name).join(', ') || 'belum ada'}.` };
    }
  }
  const duplicate = await prisma.product.findFirst({ where: { OR: [
    { categoryId: category.id, name: { equals: name, mode: 'insensitive' } }, ...(action.sku ? [{ sku: action.sku }] : [])] }, select: { id: true, name: true } });
  if (duplicate) return { clarification: `“${duplicate.name}” sudah ada di katalog. Saya tahan pembuatan agar tidak membuat barang ganda; kalau maksudnya menambah stok, kirim “tambah stok ${duplicate.name} ${action.quantity} pcs”.` };
  const minStock = action.minStock ?? 3;
  if (minStock > 1_000_000) return { clarification: 'Batas stok minimum melewati batas sistem.' };
  const operation: OwnerProductCreate = { version: 1, kind: 'PRODUCT_CREATE', ownerId: String(ownerId), name,
    categoryId: category.id, categoryName: category.name, subcategoryId: subcategory?.id ?? null,
    subcategoryName: subcategory?.name ?? null, sku: action.sku?.trim() || null, provider: action.provider?.trim() || null,
    validity: action.validity?.trim() || null, locationId: location?.id ?? null, locationName: location?.name ?? null,
    costPrice: costPrice.toString(), sellPrice: sellPrice.toString(), stock: action.quantity, minStock };
  const label = `Produk baru · ${category.name}${subcategory ? ` / ${subcategory.name}` : ''}; stok awal ${action.quantity}; minimum ${minStock}; modal ${formatIdr(costPrice)}/unit; harga jual ${formatIdr(sellPrice)}/unit${margin !== null ? `; margin ${formatIdr(margin)}/unit` : ''}${location ? `; lokasi ${location.name}` : ''}${operation.sku ? `; SKU ${operation.sku}` : ''}`;
  return { operation, label };
}

async function planOwnerBusinessAction(kind: OwnerBusinessKind, data: Record<string, unknown>, ownerId: number): Promise<{ draft?: AssistantDraft; clarification?: string }> {
  const text = (key: string, max = 160) => typeof data[key] === 'string' && (data[key] as string).trim() ? (data[key] as string).trim().slice(0, max) : null;
  const number = (key: string, min = 0) => Number.isSafeInteger(data[key]) && (data[key] as number) >= min ? data[key] as number : null;
  const amount = (key: string) => {
    const raw = data[key];
    return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : typeof raw === 'string' ? parseOwnerRupiah(raw) : null;
  };
  const product = async (name: string) => {
    const catalog = await getCatalog();
    const matches = await findProductCandidates(name, catalog);
    return { catalog, matches };
  };
  const chooseProduct = async (name: string) => {
    const { catalog, matches: found } = await product(name);
    // Nama persis sama dengan barang di katalog selalu menang atas pencarian kira-kira.
    const exactKey = (value: string) => value.toLocaleLowerCase('id-ID').replace(/[^a-z0-9]+/g, '');
    const exact = catalog.filter(item => exactKey(item.name) === exactKey(name));
    const matches = exact.length === 1 ? exact : found;
    if (matches.length !== 1) return { issue: matches.length ? `Nama “${name}” cocok ke beberapa barang: ${matches.map(item => item.name).join(', ')}. Sebutkan varian yang tepat.` : `Barang “${name}” belum ditemukan di katalog.` };
    return { product: matches[0] };
  };
  const build = (action: AssistantAction, title: string, lines: Array<{ label: string; value: string; emphasis?: boolean }>, payload: Record<string, unknown>) => ({ draft: { action, title, lines, payload } as AssistantDraft });

  if (kind === 'balance_update') {
    const actualBalance = amount('actualBalance');
    if (actualBalance === null) return { clarification: 'Sebutkan saldo total kas + elektronik yang benar sekarang, misalnya “saldo total 25 juta 168 ribu”.' };
    const settings = await prisma.settings.upsert({ where: { id: 1 }, update: {}, create: { id: 1, storeName: 'R CELL', cashInitial: 0n, balanceInitial: 0n } });
    const currentBalance = await computeCash() + settings.balanceInitial;
    const note = text('note', 240);
    return build('balance.update', 'Draf pembaruan saldo total', [
      { label: 'Saldo tercatat (kas + elektronik)', value: formatIdr(currentBalance) },
      { label: 'Saldo total aktual', value: formatIdr(actualBalance), emphasis: true },
      { label: 'Selisih penyesuaian', value: formatIdr(actualBalance - currentBalance), emphasis: true },
      ...(note ? [{ label: 'Catatan', value: note }] : []),
    ], { actualBalance: actualBalance.toString(), expectedBalance: currentBalance.toString(), ...(note ? { note } : {}) });
  }
  if (kind === 'sale_create' || kind === 'sale_edit' || kind === 'sale_return') {
    const saleId = number('saleId', 1);
    const rawItems = data.items;
    if (!Array.isArray(rawItems) || !rawItems.length || rawItems.length > 50 || !rawItems.every(item => item && typeof item === 'object')) return { clarification: 'Sebutkan barang dan jumlahnya dengan jelas.' };
    if (kind === 'sale_create') {
      const resolvedItems: Array<{ product: CatalogProduct; qty: number }> = [];
      for (const raw of rawItems as Array<Record<string, unknown>>) {
        const name = typeof raw.productName === 'string' ? raw.productName.trim() : '', qty = raw.qty;
        if (!name || !Number.isSafeInteger(qty) || (qty as number) <= 0) return { clarification: 'Penjualan perlu nama barang dan jumlah terjual yang jelas.' };
        const resolved = await chooseProduct(name); if (!resolved.product) return { clarification: resolved.issue };
        const prior = resolvedItems.find(item => item.product.id === resolved.product!.id);
        if (prior) prior.qty += qty as number; else resolvedItems.push({ product: resolved.product, qty: qty as number });
      }
      const short = resolvedItems.find(item => item.product.stock < item.qty);
      if (short) return { clarification: `Jumlah terjual ${short.qty} melebihi stok ${short.product.stock} untuk ${short.product.name}.` };
      const items = resolvedItems.map(item => ({ productId: item.product.id, qty: item.qty }));
      const expectedPrices = resolvedItems.map(item => ({ productId: item.product.id, sellPrice: item.product.sellPrice.toString() }));
      const lines = resolvedItems.map(item => ({ label: item.product.name, value: `${item.qty} unit × ${formatIdr(item.product.sellPrice)} (stok ${item.product.stock})`, emphasis: true }));
      return build('sale.create', 'Draf penjualan baru', lines, { items, expectedPrices });
    }
    if (!saleId) return { clarification: 'Sebutkan nomor penjualan yang ingin dikoreksi atau diretur.' };
    const sale = await prisma.saleTransaction.findUnique({ where: { id: saleId }, include: { items: { include: { product: true } } } });
    if (!sale || sale.kind !== 'SALE') return { clarification: `Penjualan #${saleId} tidak ditemukan.` };
    if (kind === 'sale_return') {
      const items: Array<{ productId: number; qty: number }> = [], lines: AssistantDraft['lines'] = [];
      for (const raw of rawItems as Array<Record<string, unknown>>) {
        const name = typeof raw.productName === 'string' ? raw.productName.trim().toLowerCase() : '', qty = raw.qty;
        const item = sale.items.find(row => row.product.name.toLowerCase() === name || row.product.name.toLowerCase().includes(name));
        if (!item || !Number.isSafeInteger(qty) || (qty as number) <= 0) return { clarification: `Barang retur “${name}” atau jumlahnya belum cocok dengan penjualan #${saleId}.` };
        items.push({ productId: item.productId, qty: qty as number }); lines.push({ label: item.product.name, value: `${qty} unit`, emphasis: true });
      }
      const reason = text('reason', 200);
      if (reason) lines.push({ label: 'Alasan', value: reason });
      return build('sale.return', `Draf retur penjualan #${saleId}`, lines, { saleId, items, reason });
    }
    const { start, end } = jakartaTodayBounds();
    if (sale.createdAt < start || sale.createdAt >= end) return { clarification: 'Koreksi lewat asisten hanya tersedia untuk penjualan hari ini; penjualan lama perlu ditinjau lewat Web App.' };
    const changed = new Map<number, number>();
    for (const raw of rawItems as Array<Record<string, unknown>>) {
      const name = typeof raw.productName === 'string' ? raw.productName.trim() : '', qty = raw.qty;
      if (!name || !Number.isSafeInteger(qty) || (qty as number) < 0) return { clarification: 'Koreksi perlu nama barang dan jumlah baru yang jelas.' };
      const existing = sale.items.filter(item => item.product.name.toLowerCase() === name.toLowerCase() || item.product.name.toLowerCase().includes(name.toLowerCase()));
      if (existing.length !== 1) return { clarification: `Barang “${name}” belum cocok ke satu baris di penjualan #${saleId}.` };
      changed.set(existing[0].productId, qty as number);
    }
    const merged = sale.items.filter(item => (changed.get(item.productId) ?? item.qty) > 0).map(item => ({ productId: item.productId, qty: changed.get(item.productId) ?? item.qty, expectedPrice: item.priceAtSale.toString() }));
    if (!merged.length) return { clarification: 'Koreksi tidak boleh menghapus seluruh barang dari penjualan.' };
    return build('sale.edit', `Draf koreksi penjualan #${saleId}`, merged.map(item => ({ label: sale.items.find(old => old.productId === item.productId)!.product.name, value: `${item.qty} unit` })), { saleId, expectedSignature: saleSnapshotSignature(sale), items: merged });
  }

  if (kind === 'debt_create') {
    const customer = text('customer', 80), total = amount('amount');
    if (!customer || !total || total <= 0n) return { clarification: 'Catat bon perlu nama pelanggan dan nominal yang jelas.' };
    return build('debt.create', 'Draf catat bon', [{ label: 'Pelanggan', value: customer, emphasis: true }, { label: 'Nominal', value: formatIdr(total), emphasis: true }, ...(text('description', 200) ? [{ label: 'Keterangan', value: text('description', 200)! }] : [])], { customer, amount: total.toString(), description: text('description', 200) });
  }
  if (kind === 'debt_pay' || kind === 'debt_delete') {
    const customer = text('customer', 80); if (!customer) return { clarification: 'Sebutkan nama pelanggan pemilik bon.' };
    const candidates = await prisma.debt.findMany({ where: { customer: { contains: customer, mode: 'insensitive' }, ...(kind === 'debt_pay' ? { status: 'BELUM' } : {}) }, orderBy: { createdAt: 'desc' }, take: 10 });
    if (candidates.length !== 1) return { clarification: candidates.length ? `Ada beberapa bon cocok: ${candidates.map(d => `${d.customer} #${d.id}`).join(', ')}. Sebutkan pelanggan/bon yang tepat.` : `Bon untuk ${customer} tidak ditemukan.` };
    const debt = candidates[0], remaining = debt.amount - debt.paid;
    if (kind === 'debt_delete') return build('debt.delete', 'Draf hapus bon', [{ label: 'Pelanggan', value: debt.customer, emphasis: true }, { label: 'Sisa bon', value: formatIdr(remaining) }], { debtId: debt.id });
    const paid = amount('amount'); if (!paid || paid <= 0n || paid > remaining) return { clarification: `Nominal pembayaran harus lebih dari 0 dan tidak melebihi sisa bon ${formatIdr(remaining)}.` };
    return build('debt.pay', 'Draf pembayaran bon', [{ label: 'Pelanggan', value: debt.customer, emphasis: true }, { label: 'Sisa bon', value: formatIdr(remaining) }, { label: 'Dibayar', value: formatIdr(paid), emphasis: true }], { debtId: debt.id, amount: paid.toString(), note: text('note', 200) });
  }
  if (kind === 'expense_create') {
    const name = text('name', 100), value = amount('amount'); if (!name || !value || value <= 0n) return { clarification: 'Pengeluaran perlu nama dan nominal positif yang jelas.' };
    return build('expense.create', 'Draf pengeluaran', [{ label: 'Pengeluaran', value: name }, { label: 'Nominal', value: formatIdr(value), emphasis: true }], { name, amount: value.toString() });
  }
  if (kind === 'service_create') {
    const count = number('count', 1), value = amount('profit'); if (!count || value === null) return { clarification: 'Biaya admin perlu jumlah transaksi dan total admin yang jelas.' };
    return build('service.create', 'Draf biaya admin/jasa', [{ label: 'Transaksi', value: String(count) }, { label: 'Total admin', value: formatIdr(value), emphasis: true }], { count, profit: value.toString() });
  }
  if (kind === 'shift_close') {
    const actualCash = amount('actualCash'); const note = text('note', 500);
    const lines: AssistantDraft['lines'] = [{ label: 'Kas fisik', value: actualCash === null ? 'Belum disebut' : formatIdr(actualCash), emphasis: actualCash !== null }];
    if (note) lines.push({ label: 'Catatan', value: note });
    return build('shift.close', 'Draf tutup shift', lines, { ...(actualCash === null ? {} : { actualCash: Number(actualCash) }), ...(note ? { note } : {}) });
  }
  if (kind.startsWith('opname_')) {
    const name = text('productName'); if (!name) return { clarification: 'Sebutkan nama barang untuk stock opname.' };
    const resolved = await chooseProduct(name); if (!resolved.product) return { clarification: resolved.issue };
    const p = resolved.product;
    if (kind === 'opname_record') {
      const physicalStock = number('physicalStock'); if (physicalStock === null) return { clarification: 'Sebutkan jumlah fisik hasil hitung.' };
      return build('opname.record', 'Draf catat stock opname', [{ label: 'Barang', value: p.name }, { label: 'Stok sistem', value: String(p.stock) }, { label: 'Stok fisik', value: String(physicalStock), emphasis: true }, { label: 'Selisih', value: String(physicalStock - p.stock) }], { productId: p.id, physicalStock, note: text('note', 200) });
    }
    const opname = await prisma.stockOpname.findFirst({ where: { productId: p.id, reviewStatus: 'PENDING' }, orderBy: { createdAt: 'desc' } });
    if (!opname) return { clarification: `Tidak ada hasil opname yang menunggu untuk ${p.name}.` };
    const action = kind === 'opname_apply' ? 'opname.apply' : kind === 'opname_review' ? 'opname.review' : 'opname.delete';
    return build(action, `Draf ${kind === 'opname_apply' ? 'terapkan' : kind === 'opname_review' ? 'tinjau' : 'hapus'} opname`, [{ label: 'Barang', value: p.name }, { label: 'Sistem → fisik', value: `${opname.systemStock} → ${opname.physicalStock}`, emphasis: true }, { label: 'Selisih', value: String(opname.diff) }], { opnameId: opname.id });
  }
  if (kind.startsWith('category_')) {
    const name = text('categoryName') ?? text('name'); if (!name) return { clarification: 'Sebutkan nama kategori.' };
    const category = await prisma.category.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } });
    if (kind === 'category_create') {
      if (category) return { clarification: `Kategori ${name} sudah ada.` };
      return build('category.create', 'Draf tambah kategori', [{ label: 'Kategori baru', value: name, emphasis: true }], { name });
    }
    if (!category) return { clarification: `Kategori ${name} tidak ditemukan.` };
    if (kind === 'category_delete') return build('category.delete', 'Draf hapus kategori', [{ label: 'Kategori', value: category.name, emphasis: true }, { label: 'Barang terkait', value: String(await prisma.product.count({ where: { categoryId: category.id } })) }], { categoryId: category.id });
    const newName = text('newName', 60); if (!newName) return { clarification: 'Sebutkan nama kategori yang baru.' };
    return build('category.rename', 'Draf ubah nama kategori', [{ label: 'Kategori', value: category.name }, { label: 'Nama baru', value: newName, emphasis: true }], { categoryId: category.id, name: newName });
  }
  if (kind.startsWith('subcategory_')) {
    const categoryName = text('categoryName', 60), subName = text('subcategoryName', 60); if (!categoryName || !subName) return { clarification: 'Sebutkan nama kategori dan subkategori.' };
    const category = await prisma.category.findFirst({ where: { name: { equals: categoryName, mode: 'insensitive' } } }); if (!category) return { clarification: `Kategori ${categoryName} tidak ditemukan.` };
    const sub = await prisma.subcategory.findFirst({ where: { categoryId: category.id, name: { equals: subName, mode: 'insensitive' } } });
    if (kind === 'subcategory_create') { if (sub) return { clarification: `Subkategori ${subName} sudah ada.` }; return build('subcategory.create', 'Draf tambah subkategori', [{ label: 'Kategori', value: category.name }, { label: 'Subkategori', value: subName, emphasis: true }], { categoryId: category.id, name: subName }); }
    if (!sub) return { clarification: `Subkategori ${subName} tidak ditemukan di ${category.name}.` };
    if (kind === 'subcategory_delete') return build('subcategory.delete', 'Draf hapus subkategori', [{ label: 'Kategori', value: category.name }, { label: 'Subkategori', value: sub.name, emphasis: true }], { subcategoryId: sub.id });
    const newName = text('newName', 60); if (!newName) return { clarification: 'Sebutkan nama subkategori yang baru.' };
    return build('subcategory.rename', 'Draf ubah nama subkategori', [{ label: 'Kategori', value: category.name }, { label: 'Subkategori', value: sub.name }, { label: 'Nama baru', value: newName, emphasis: true }], { subcategoryId: sub.id, name: newName });
  }
  if (kind === 'catalog_sync') {
    const rawItems = Array.isArray(data.items) ? data.items.slice(0, 80) : [];
    const scopeCategory = text('category', 60);
    if (!rawItems.length && !(data.missing === 'retire' && scopeCategory)) return { clarification: 'Sebutkan daftar barangnya: nama barang, dan harga atau stok yang mau diubah.' };
    const asText = (value: unknown) => typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null;
    const items: ListItem[] = [];
    const listWarnings: string[] = [];
    for (const raw of rawItems) {
      const entry = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      const name = asText(entry.name)?.trim();
      if (!name) { listWarnings.push('Ada baris tanpa nama barang (dilewati).'); continue; }
      const sellPrice = parseOwnerRupiah(asText(entry.sellPrice)), costPrice = parseOwnerRupiah(asText(entry.costPrice));
      if (sellPrice !== null && costPrice !== null && costPrice > 0n) {
        if (costPrice > sellPrice) listWarnings.push(`⚠️ ${name}: modal ${formatIdr(costPrice)} lebih besar dari harga jual ${formatIdr(sellPrice)} (diterapkan apa adanya; koreksi bila salah ketik).`);
        else if (costPrice * 5n < sellPrice) listWarnings.push(`⚠️ ${name}: modal ${formatIdr(costPrice)} tampak terlalu kecil dibanding harga jual ${formatIdr(sellPrice)} (diterapkan apa adanya; koreksi bila salah ketik).`);
      }
      items.push({ name, sellPrice, costPrice: costPrice !== null && costPrice > 0n ? costPrice : null,
        stock: typeof entry.stock === 'number' && Number.isSafeInteger(entry.stock) && entry.stock >= 0 && entry.stock <= 1_000_000 ? entry.stock : null,
        newName: asText(entry.newName)?.trim() || null, provider: asText(entry.provider)?.trim() || null, validity: asText(entry.validity)?.trim() || null,
        category: asText(entry.category)?.trim() || null });
    }
    const products = await prisma.product.findMany({ select: { id: true, name: true, provider: true, validity: true, sku: true, stock: true, costPrice: true, sellPrice: true, categoryId: true, subcategoryId: true, category: { select: { name: true } } } });
    const rows = products.map(product => ({ id: product.id, name: product.name, provider: product.provider, validity: product.validity, sku: product.sku, stock: product.stock,
      costPrice: product.costPrice, sellPrice: product.sellPrice, categoryId: product.categoryId, categoryName: product.category.name, subcategoryId: product.subcategoryId }));
    const replaceAll = data.missing === 'retire';
    const plan = planCatalogList(rows, items, { defaultCategory: scopeCategory, replaceAll, resolveAmbiguous: true });
    for (const problem of plan.invalid) listWarnings.push(`Dilewati: ${problem}.`);
    // Kategori barang baru: yang disebut, kalau tidak "Lainnya"; dibuat otomatis bila belum ada.
    for (const made of plan.creates) {
      if (made.categoryId !== null) continue;
      const category = made.category ? await prisma.category.findFirst({ where: { name: { equals: made.category, mode: 'insensitive' } }, select: { id: true } }) : null;
      made.categoryId = category?.id ?? null;
      made.category = made.category ?? 'Lainnya';
    }
    const changedUpdates = plan.updates.filter(update => update.changed);
    if (!changedUpdates.length && !plan.creates.length && !plan.retire.length) return { clarification: `Tidak ada yang berubah dari daftar itu. ${listWarnings.join(' ')}`.trim() };
    const zeroIds = data.missing === 'zero' ? plan.missing.filter(item => item.stock > 0).map(item => item.id) : [];
    const lines: Array<{ label: string; value: string; emphasis?: boolean }> = formatListPlan(plan, formatIdr).map(value => ({ label: '', value }));
    if (plan.retire.length) lines.push({ label: 'Diganti daftar ini (dihapus bila belum punya riwayat, kalau punya dinonaktifkan)', value: plan.retire.map(item => item.name).join(', ') });
    if (plan.missing.length) lines.push({ label: zeroIds.length ? 'Tidak ada di daftar (stok dinolkan)' : 'Tidak ada di daftar (dibiarkan)', value: plan.missing.map(item => item.name).slice(0, 15).join(', ') + (plan.missing.length > 15 ? ` …dan ${plan.missing.length - 15} lainnya` : '') });
    for (const made of plan.creates) if (made.priceMissing) listWarnings.push(`⚠️ ${made.name}: harga jual belum diisi. Isi dengan: ${made.name.toLocaleLowerCase('id-ID')} harga 12rb.`);
    for (const warning of listWarnings) lines.push({ label: '', value: warning });
    const validityById = new Map(rows.map(row => [row.id, row.validity]));
    return build(plan.retire.length ? 'catalog.replace' : 'catalog.sync', 'Draf daftar barang', lines, {
      provider: '',
      updates: changedUpdates.map(update => ({ id: update.id, name: update.to.name, validity: validityById.get(update.id) ?? null, sellPrice: update.to.sellPrice.toString(), costPrice: update.to.costPrice.toString(), stock: update.to.stock })),
      creates: plan.creates.map(made => ({ name: made.name, validity: made.validity, sellPrice: made.sellPrice.toString(), costPrice: made.costPrice.toString(), stock: made.stock,
        categoryId: made.categoryId, categoryName: made.category, subcategoryId: made.subcategoryId, provider: made.provider })),
      zeroIds, retireIds: plan.retire.map(item => item.id),
    });
  }
  if (kind === 'provider_sync') {
    const provider = text('provider', 60); if (!provider) return { clarification: 'Sebutkan provider-nya (mis. Axis, Telkomsel).' };
    const rawPackages = Array.isArray(data.packages) ? data.packages.slice(0, 40) : [];
    const normalizeOnly = data.normalize === true && !rawPackages.length;
    if (!rawPackages.length && !normalizeOnly) return { clarification: `Sebutkan daftar ${provider}: masa aktif (hari) dan harga jual tiap paket, contoh “3 hari 15rb, 5 hari 15rb”. Kuota tidak perlu.` };
    const packages: PackageInput[] = [];
    const warnings: string[] = [];
    for (const raw of rawPackages) {
      const entry = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      const asText = (value: unknown) => typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null;
      const validity = asText(entry.validity), quota = asText(entry.quota);
      const sellPrice = parseOwnerRupiah(asText(entry.sellPrice)), costPrice = parseOwnerRupiah(asText(entry.costPrice));
      if (!validity || (sellPrice !== null && sellPrice <= 0n) || (sellPrice === null && !quota)) { warnings.push(`Paket “${validity || quota || '?'}” dilewati: belum ada masa aktif atau harga jual.`); continue; }
      if (sellPrice !== null && costPrice !== null && costPrice > 0n) {
        if (costPrice > sellPrice) warnings.push(`⚠️ Paket ${validity}: modal ${formatIdr(costPrice)} lebih besar dari harga jual ${formatIdr(sellPrice)} (diterapkan apa adanya; koreksi bila salah ketik).`);
        else if (costPrice * 5n < sellPrice) warnings.push(`⚠️ Paket ${validity}: modal ${formatIdr(costPrice)} tampak terlalu kecil dibanding harga jual ${formatIdr(sellPrice)} (diterapkan apa adanya; koreksi bila salah ketik, mis. ${formatIdr(costPrice * 10n)}).`);
      }
      packages.push({ validity, quota, sellPrice, costPrice: costPrice !== null && costPrice > 0n ? costPrice : null,
        stock: typeof entry.stock === 'number' && Number.isSafeInteger(entry.stock) && entry.stock >= 0 && entry.stock <= 1_000_000 ? entry.stock : null });
    }
    const products = await prisma.product.findMany({ select: { id: true, name: true, provider: true, validity: true, stock: true, costPrice: true, sellPrice: true, categoryId: true, subcategoryId: true } });
    const replaceAll = data.missing === 'retire';
    const quotaNotes = await loadQuotas();
    const rows = products.map(product => ({ ...product, quota: quotaNotes.get(product.id) ?? null }));
    if (!packages.length && !normalizeOnly) return { clarification: `Tidak ada paket ${provider} yang bisa diproses: ${warnings.join(' ') || 'sebutkan hari dan harga jual.'}` };
    const plan = normalizeOnly ? planProviderNormalize(provider, rows) : planProviderPackages(provider, rows, packages, { replaceAll, resolveAmbiguous: true });
    for (const problem of plan.invalid) warnings.push(`Dilewati: ${problem}.`);
    if (plan.ambiguous.length) return { clarification: `Masa aktif yang sama punya beberapa produk di ${plan.provider}: ${plan.ambiguous.map(item => `${item.label} → ${item.names.join(' | ')}`).join('; ')}. Bilang “ganti semua” kalau semua yang lama diganti daftar ini (yang lama dihapus atau dinonaktifkan), atau sebutkan produk mana yang dimaksud.` };
    if (!plan.updates.length && !plan.creates.length) return { clarification: `Tidak ada paket yang bisa diproses untuk ${provider}. ${warnings.join(' ')}`.trim() };
    // Kategori paket baru: yang disebut owner, kalau tidak "Voucher"; dibuat otomatis bila belum ada.
    let fallbackCategoryId: number | null = null;
    const fallbackCategoryName = text('category', 60) ?? 'Voucher';
    if (plan.creates.some(made => made.categoryId === null)) {
      const category = await prisma.category.findFirst({ where: { name: { equals: fallbackCategoryName, mode: 'insensitive' } }, select: { id: true } });
      fallbackCategoryId = category?.id ?? null;
    }
    const zeroIds = data.missing === 'zero' ? plan.missing.filter(item => item.stock > 0).map(item => item.id) : [];
    const lines: Array<{ label: string; value: string; emphasis?: boolean }> = formatPackagePlan(plan, formatIdr).map(value => ({ label: '', value }));
    if (plan.retire.length) lines.push({ label: 'Diganti daftar ini (dihapus bila belum punya riwayat, kalau punya dinonaktifkan)', value: plan.retire.map(item => item.name).join(', ') });
    if (plan.missing.length) lines.push({ label: zeroIds.length ? 'Tidak ada di daftar (stok dinolkan)' : 'Tidak ada di daftar (dibiarkan)', value: plan.missing.map(item => item.name).join(', ') });
    for (const warning of warnings) lines.push({ label: '', value: warning });
    return build(plan.retire.length ? 'provider.replace' : 'provider.sync', `Draf daftar paket ${plan.provider}`, lines, {
      provider: plan.provider,
      updates: plan.updates.filter(update => update.kind !== 'SAME').map(update => ({ id: update.id, quota: update.quota, name: update.to.name, validity: update.to.validity, sellPrice: update.to.sellPrice.toString(), costPrice: update.to.costPrice.toString() })),
      creates: plan.creates.map(made => ({ quota: made.quota, name: made.name, validity: made.validity, sellPrice: made.sellPrice.toString(), costPrice: made.costPrice.toString(), stock: made.stock,
        categoryId: made.categoryId ?? fallbackCategoryId, categoryName: fallbackCategoryName, subcategoryId: made.subcategoryId, provider: made.provider })),
      zeroIds, retireIds: plan.retire.map(item => item.id),
    });
  }
  if (kind === 'location_create' || kind === 'location_rename') {
    const name = text('name', 60); if (!name) return { clarification: 'Sebutkan nama lokasinya.' };
    const existing = await prisma.location.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } });
    if (kind === 'location_create') {
      if (existing) return { clarification: `Lokasi ${existing.name} sudah ada.` };
      return build('location.create', 'Draf tambah lokasi', [{ label: 'Lokasi baru', value: name, emphasis: true }], { name });
    }
    if (!existing) return { clarification: `Lokasi ${name} tidak ditemukan.` };
    const newName = text('newName', 60); if (!newName) return { clarification: 'Sebutkan nama lokasi yang baru.' };
    return build('location.rename', 'Draf ubah nama lokasi', [{ label: 'Lokasi', value: existing.name }, { label: 'Nama baru', value: newName, emphasis: true }], { locationId: existing.id, name: newName });
  }
  if (kind === 'price_bulk') {
    const scope = data.scope === 'category' || data.scope === 'subcategory' ? data.scope : data.scope === 'all' ? 'all' : null;
    const marginPercent = typeof data.marginPercent === 'number' && Number.isFinite(data.marginPercent) && data.marginPercent >= 0 && data.marginPercent <= 1000 ? data.marginPercent : null;
    if (!scope || marginPercent === null) return { clarification: 'Sebutkan cakupan perubahan (semua barang/kategori/subkategori) dan persentase margin.' };
    const payload: Record<string, unknown> = { scope, marginPercent };
    let where: Record<string, unknown> = {};
    if (scope === 'category') { const name = text('categoryName', 60); const c = name && await prisma.category.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } }); if (!c) return { clarification: 'Kategori untuk ubah harga massal tidak ditemukan.' }; payload.categoryId = c.id; where = { categoryId: c.id }; }
    if (scope === 'subcategory') { const name = text('subcategoryName', 60); const sub = name && await prisma.subcategory.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } }); if (!sub) return { clarification: 'Subkategori untuk ubah harga massal tidak ditemukan.' }; payload.subcategoryId = sub.id; where = { subcategoryId: sub.id }; }
    const products = await prisma.product.findMany({ where, select: { name: true, costPrice: true, sellPrice: true }, take: 501 });
    if (!products.length || products.length > 500) return { clarification: products.length ? 'Cakupan lebih dari 500 produk; pecah perubahan agar aman.' : 'Tidak ada barang pada cakupan itu.' };
    return build('price.bulk', 'Draf ubah harga massal', [{ label: 'Cakupan', value: scope === 'all' ? 'Semua barang' : text(scope === 'category' ? 'categoryName' : 'subcategoryName')! }, { label: 'Produk terdampak', value: String(products.length), emphasis: true }, { label: 'Margin', value: `${marginPercent}%` }, { label: 'Contoh barang', value: products.slice(0, 5).map(p => `${p.name} (${formatIdr(p.sellPrice)})`).join(', ') }], payload);
  }
  if (kind === 'catalog_update') {
    const productName = text('productName'); if (!productName) return { clarification: 'Sebutkan nama produk yang ingin diubah.' };
    const resolved = await chooseProduct(productName); if (!resolved.product) return { clarification: resolved.issue };
    const p = resolved.product, payload: Record<string, unknown> = { productId: p.id }, changes: AssistantDraft['lines'] = [];
    const newName = text('name', 180); if (newName) { payload.name = newName; changes.push({ label: 'Nama', value: `${p.name} → ${newName}` }); }
    // "Ganti 10GB/3 hari jadi 8GB/3 hari": tukar bagian spesifikasi pada nama (dan masa aktif) produk yang sama.
    const replaceSpec = data.replace && typeof data.replace === 'object' && !Array.isArray(data.replace) ? data.replace as Record<string, unknown> : null;
    const replaceFrom = typeof replaceSpec?.from === 'string' ? replaceSpec.from.trim().slice(0, 80) : '', replaceTo = typeof replaceSpec?.to === 'string' ? replaceSpec.to.trim().slice(0, 80) : '';
    if (replaceFrom && replaceTo) {
      const swapped = applySpecReplacement({ name: p.name, validity: p.validity }, replaceFrom, replaceTo);
      const looksLikeFullName = replaceTo.split(/[^\p{L}]+/u).filter(word => word.length >= 3).length >= 2;
      if (!swapped.nameChanged && !swapped.validityChanged) {
        // Bagian lama tidak persis ada di nama katalog: bila tujuan jelas berupa nama lengkap, pakai itu sebagai nama baru produk yang sama.
        if (!looksLikeFullName) return { clarification: `Bagian “${replaceFrom}” tidak ditemukan pada nama atau masa aktif ${p.name}. Sebutkan nama baru lengkapnya, atau bagian yang mau diganti sesuai nama di katalog.` };
        payload.name = replaceTo; changes.push({ label: 'Nama', value: `${p.name} → ${replaceTo}` });
      }
      if (swapped.nameChanged) { payload.name = swapped.name; changes.push({ label: 'Nama', value: `${p.name} → ${swapped.name}` }); }
      if (swapped.validityChanged) { payload.validity = swapped.validity; changes.push({ label: 'Masa aktif', value: `${p.validity ?? '—'} → ${swapped.validity ?? 'dihapus'}` }); }
    }
    if (typeof data.categoryName === 'string') {
      const category = await prisma.category.findFirst({ where: { name: { equals: data.categoryName.trim(), mode: 'insensitive' } } });
      if (!category) return { clarification: `Kategori ${data.categoryName} tidak ditemukan.` };
      payload.categoryId = category.id; payload.subcategoryId = null; changes.push({ label: 'Kategori', value: `${p.category.name} → ${category.name}` });
    }
    if (typeof data.subcategoryName === 'string') {
      const sub = await prisma.subcategory.findFirst({ where: { name: { equals: data.subcategoryName.trim(), mode: 'insensitive' }, ...(typeof payload.categoryId === 'number' ? { categoryId: payload.categoryId } : { categoryId: (await prisma.product.findUnique({ where: { id: p.id }, select: { categoryId: true } }))!.categoryId }) } });
      if (!sub) return { clarification: `Subkategori ${data.subcategoryName} tidak ditemukan pada kategori tujuan.` };
      payload.subcategoryId = sub.id; changes.push({ label: 'Subkategori', value: sub.name });
    }
    for (const field of ['sku', 'provider', 'validity'] as const) {
      if (Object.prototype.hasOwnProperty.call(data, field)) {
        const value = text(field, field === 'sku' ? 80 : 100); payload[field] = value;
        changes.push({ label: field === 'sku' ? 'SKU' : field === 'provider' ? 'Provider' : 'Masa aktif', value: `${(p[field] ?? '—')} → ${value ?? 'dihapus'}` });
      }
    }
    if (Object.prototype.hasOwnProperty.call(data, 'minStock')) {
      const minStock = number('minStock'); if (minStock === null) return { clarification: 'Batas stok minimum harus angka bulat 0 atau lebih.' };
      payload.minStock = minStock; changes.push({ label: 'Stok minimum', value: `${p.minStock} → ${minStock}` });
    }
    if (!changes.length) return { clarification: 'Sebutkan bagian produk yang ingin diubah.' };
    return build('catalog.update', 'Draf ubah informasi produk', [{ label: 'Produk', value: p.name, emphasis: true }, ...changes], payload);
  }  if (kind === 'catalog_delete') {
    const name = text('productName'); if (!name) return { clarification: 'Sebutkan nama barang yang ingin dihapus.' };
    const resolved = await chooseProduct(name); if (!resolved.product) return { clarification: resolved.issue };
    return build('catalog.delete', 'Draf hapus barang', [{ label: 'Dihapus', value: resolved.product.name, emphasis: true }], { productId: resolved.product.id });
  }
  if (kind === 'catalog_audit') {
    const rawFocus = Array.isArray(data.focus) ? data.focus : [];
    const focus = rawFocus.filter((item): item is AuditKind => typeof item === 'string' && (AUDIT_KINDS as readonly string[]).includes(item));
    const categories = Array.isArray(data.categories) ? data.categories.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean).slice(0, 50) : [];
    const report = await analyzeCatalog({ categoryNames: categories }); const selected = focus.length ? focus : [...AUDIT_KINDS];
    const ops = cleanupsForKinds(report, selected).slice(0, 200);
    if (!ops.length) return { clarification: `Audit selesai: tidak ada perapian aman yang perlu diterapkan. Temuan total ${report.findings.length}; tidak ada perubahan dibuat.` };
    return build('catalog.cleanup', 'Draf perapian katalog', [{ label: 'Barang yang akan dirapikan', value: String(ops.length), emphasis: true }, { label: 'Cakupan', value: categories.length ? categories.join(', ') : 'Semua kategori' }, { label: 'Contoh ID barang', value: ops.slice(0, 8).map(op => String(op.productId)).join(', ') }], { operations: ops });
  }
  if (kind === 'memory_save') {
    const memoryKind = data.kind === 'SYNONYM' || data.kind === 'STYLE' || data.kind === 'PREFERENCE' ? data.kind : null;
    const content = text('content', 300), term = text('term', 80);
    if (!memoryKind || !content || (memoryKind === 'SYNONYM' && !term)) return { clarification: 'Sebutkan jenis memori, isi yang harus diingat, dan istilah bila itu sinonim.' };
    return build('memory.save', 'Draf simpan memori', [{ label: 'Jenis', value: memoryKind }, ...(term ? [{ label: 'Istilah', value: term }] : []), { label: 'Diingat', value: content, emphasis: true }], { kind: memoryKind, term, content });
  }
  if (kind === 'memory_forget') {
    const query = text('memory', 160); if (!query) return { clarification: 'Sebutkan istilah atau isi memori yang ingin dilupakan.' };
    const rows = await prisma.assistantMemory.findMany({ where: { active: true, OR: [{ term: { contains: query, mode: 'insensitive' } }, { content: { contains: query, mode: 'insensitive' } }] }, take: 6, orderBy: { id: 'desc' } });
    if (rows.length !== 1) return { clarification: rows.length ? `Ada beberapa memori yang cocok: ${rows.map(m => `#${m.id} ${m.term ?? m.content.slice(0, 40)}`).join('; ')}. Sebutkan yang tepat.` : 'Memori itu tidak ditemukan.' };
    const memory = rows[0]; return build('memory.forget', 'Draf lupakan memori', [{ label: 'Istilah', value: memory.term ?? '—' }, { label: 'Isi', value: memory.content, emphasis: true }], { memoryId: memory.id });
  }
  return { clarification: 'Jenis perubahan belum didukung atau rincian belum cukup. Belum ada perubahan.' };
}

async function createBatchDraft(chatId: bigint, ownerId: number, operations: OwnerBatchOperation[], labels: string[]) {
  const batch: OwnerBatch = { version: 2, ownerId: String(ownerId), operations, labels };
  const row = await prisma.telegramDraft.create({ data: { chatId, kind: 'OWNER_OPERATION', payload: batch as object,
    status: 'PENDING', expiresAt: new Date(Date.now() + DRAFT_TTL) }, select: { id: true } });
  const preview = `Rencana perubahan (${operations.length} langkah):\n${operations.map((operation, index) =>
    `${index + 1}. ${isProductCreate(operation) ? operation.name : operation.productName} — ${labels[index]}`).join('\n')}\n\nBelum ada yang diubah. Tinjau semua rincian lalu tekan tombol konfirmasi untuk menerapkan semuanya sekaligus.`;
  return { draftId: row.id, preview };
}

function queryForAction(action: OwnerAgentAction): string | null {
  if ('query' in action) return action.query;
  return null;
}

// Perubahan yang dianggap aman langsung dijalankan tanpa tombol; hanya penghapusan dan perubahan massal tetap minta satu konfirmasi.
// Panggilan AI gagal sesaat (timeout/format) tidak boleh langsung berakhir "gangguan": coba sekali lagi.
async function interpretWithRetry(input: Parameters<typeof interpretOwnerTurn>[0]) {
  try { return await interpretOwnerTurn(input); }
  catch (error) {
    if (!(error instanceof OwnerAgentUnavailable) || error.diagnostics.category === 'missing_configuration') throw error;
    return interpretOwnerTurn(input);
  }
}
// OWNER_AUTO_APPLY=0 mematikan eksekusi otomatis (dipakai tes agar jalur draf + konfirmasi tetap teruji).
const ownerAutoApply = () => process.env.OWNER_AUTO_APPLY !== '0';
const OWNER_CONFIRM_LIST: string[] = ['catalog.delete', 'provider.replace', 'catalog.replace', 'category.delete', 'subcategory.delete', 'debt.delete', 'opname.delete', 'price.bulk', 'catalog.cleanup',
  // Menimpa saldo atau mengubah/membatalkan catatan penjualan dan opname: salah tafsir langsung berdampak ke uang, jadi tetap satu ketukan.
  'balance.update', 'sale.return', 'sale.edit', 'shift.close', 'opname.apply'];
// Otonom penuh: tidak ada konfirmasi kecuali OWNER_CONFIRM_DESTRUCTIVE=1 (jaring pengaman opsional).
const OWNER_CONFIRM_REQUIRED = new Set<string>(process.env.OWNER_CONFIRM_DESTRUCTIVE === '1' ? OWNER_CONFIRM_LIST : []);
// Produk apa saja yang disentuh draf ini (untuk jejak batal). null = jenis perubahan yang tidak bisa dibatalkan otomatis.
async function undoPlanFor(draftId: string): Promise<{ ids: number[]; created: Array<{ name: string; categoryId: number }> } | null> {
  const row = await prisma.telegramDraft.findUnique({ where: { id: draftId }, select: { kind: true, payload: true } });
  if (!row) return null;
  if (row.kind === 'OWNER_OPERATION') {
    const batch = validateBatch(row.payload);
    if (!batch) return null;
    return { ids: batch.operations.filter((operation): operation is OwnerOperation => !isProductCreate(operation)).map(operation => operation.productId),
      created: batch.operations.filter(isProductCreate).map(operation => ({ name: operation.name, categoryId: operation.categoryId })) };
  }
  if (row.kind === 'OWNER_ASSISTANT_ACTION') {
    const saved = row.payload as { action?: string; payload?: { productId?: unknown } };
    if (saved?.action === 'catalog.update' && typeof saved.payload?.productId === 'number') return { ids: [saved.payload.productId], created: [] };
    if (saved?.action === 'provider.sync' || saved?.action === 'catalog.sync') {
      const sync = saved.payload as { updates?: Array<{ id?: unknown }>; zeroIds?: unknown[]; creates?: Array<{ name?: unknown; categoryId?: unknown }> } | undefined;
      const ids = [...(sync?.updates ?? []).map(item => item.id), ...(sync?.zeroIds ?? [])].filter((id): id is number => Number.isSafeInteger(id));
      const created = (sync?.creates ?? []).flatMap(item => typeof item.name === 'string' && typeof item.categoryId === 'number' ? [{ name: item.name, categoryId: item.categoryId }] : []);
      return { ids, created };
    }
  }
  return null;
}
async function autoApplyDraft(chatId: bigint, ownerId: number, draftId: string, successText: string) {
  const plan = await undoPlanFor(draftId).catch(() => null);
  const startedAt = new Date();
  const before = plan ? await snapshotProducts(plan.ids).catch(() => []) : [];
  let failure: unknown = null;
  try {
    await confirmOperation({ id: '', from: { id: ownerId }, message: { chat: { id: Number(chatId), type: 'private' } }, quiet: true }, ownerId, draftId);
  } catch (error) { failure = error; }
  const row = await prisma.telegramDraft.findUnique({ where: { id: draftId }, select: { status: true, kind: true } });
  // Bila perubahan sudah tersimpan, jangan pernah melempar galat: pemilik bisa mengira belum jalan lalu mengirim ulang (penerapan ganda).
  if (row?.status === 'CONFIRMED') {
    let undoId: string | null = null;
    if (plan) { try { undoId = await recordUndo({ chatId, ownerId, label: successText.split('\n')[0].slice(0, 120), startedAt, before, created: plan.created }); } catch { undoId = null; } }
    try { await sendTelegramLongMessage(chatId, successText, undoId ? keyboard([[{ text: '↩️ Batalkan', callback_data: 'rcms:owner:undo:' + undoId }]]) : undefined); } catch { /* Perubahan sudah tersimpan; pesan hasil hanya pelengkap. */ }
    return;
  }
  if (failure) throw failure;
  if (row && row.kind === 'OWNER_OPERATION' && ['FAILED', 'PENDING', 'PROCESSING'].includes(row.status)) {
    return sendTelegramMessage(chatId, 'Perubahan belum diterapkan karena datanya berubah atau tidak valid. Tidak ada yang diubah; kirim ulang permintaannya.');
  }
}
async function undoLastChange(chatId: bigint, ownerId: number, undoId?: string) {
  const id = undoId ?? await latestUndoId(chatId);
  if (!id) return sendTelegramMessage(chatId, 'Tidak ada perubahan terakhir yang bisa dibatalkan (batasnya 60 menit setelah perubahan).');
  return sendTelegramMessage(chatId, formatUndoResult(await applyUndo(chatId, ownerId, id)));
}
async function renderOwnerActions(chatId: bigint, ownerId: number, rowId: string, state: OwnerChatState,
  reply: string, priorActions: OwnerAgentAction[]) {
  const previousDraftId = state.proposalDraftId;
  const existing = previousDraftId ? await prisma.telegramDraft.findUnique({ where: { id: previousDraftId } }) : null;
  if (sameActions(priorActions, state.actions) && ['OWNER_OPERATION', 'OWNER_ASSISTANT_ACTION'].includes(existing?.kind ?? '') && existing?.status === 'PENDING' && existing.expiresAt > new Date() && state.preview) {
    await saveOwnerChatState(rowId, chatId, state);
    return sendTelegramMessage(chatId, `${reply}\n\n${state.preview}`, ownerActionKeyboard(previousDraftId!));
  }
  state.proposalDraftId = null; state.preview = null; state.pendingMatches = [];
  const catalog = state.actions.some(action => 'query' in action || action.kind === 'get_low_stock' || action.kind === 'propose_product_create') ? await getCatalog() : [];
  if (catalog.length > 3000) {
    state.proposalDraftId = null;
    await saveOwnerChatState(rowId, chatId, state);
    if (previousDraftId) await cancelSupersededDraft(previousDraftId, chatId);
    return sendTelegramMessage(chatId, 'Katalog terlalu besar untuk ditinjau dengan aman sekarang. Belum ada perubahan data; coba pecah permintaan menjadi satu barang per pesan.');
  }
  const operations: OwnerBatchOperation[] = [], labels: string[] = [], responses: string[] = [];
  let clarification: string | null = null;
  let businessDraft: AssistantDraft | null = null;
  let weakMatch = false;
  const extraBusinessDrafts: AssistantDraft[] = [];
  for (let index = 0; index < state.actions.length; index++) {
    const action = state.actions[index];
    if (action.kind === 'propose_business_action') {
      if (operations.length) { clarification ??= 'Tinjau satu tindakan penting per pesan agar perubahan tetap jelas dan aman.'; continue; }
      const planned = await planOwnerBusinessAction(action.action, action.data, ownerId);
      if (planned.draft) { if (businessDraft) extraBusinessDrafts.push(planned.draft); else businessDraft = planned.draft; }
      clarification ??= planned.clarification ?? null; continue;
    }
    if (action.kind === 'request_clarification') { clarification ??= action.question; continue; }
    if (action.kind === 'get_business_report') { responses.push(await showBusinessReport(action.date, action.shift)); continue; }
    if (action.kind === 'get_low_stock') {
      const lowStock = catalog.filter(product => product.stock <= product.minStock && !isUncounted(product.name)).sort((a, b) => a.stock - b.stock);
      responses.push(lowStock.length
        ? `Barang yang perlu dicek stoknya (${lowStock.length}):\n${lowStock.slice(0, 25).map(product => `• ${product.name}: ${product.stock} (minimum ${product.minStock})${product.location?.name ? ` · ${product.location.name}` : ''}`).join('\n')}${lowStock.length > 25 ? `\n…dan ${lowStock.length - 25} barang lain.` : ''}`
        : 'Tidak ada barang yang mencapai batas stok minimum saat ini.');
      continue;
    }
    if (action.kind === 'get_inventory' && !action.query) {
      const modal = catalog.reduce((sum, product) => sum + product.costPrice * BigInt(product.stock), 0n);
      const retail = catalog.reduce((sum, product) => sum + product.sellPrice * BigInt(product.stock), 0n);
      responses.push(`Nilai stok dari katalog RMCS (${catalog.length} produk): modal ${formatIdr(modal)}; nilai jual ${formatIdr(retail)}.`);
      continue;
    }
    if (action.kind === 'propose_product_create') {
      const latestOwnerText = [...state.history].reverse().find(message => message.role === 'user')?.content ?? '';
      const existing = await existingProductForCreate(action, catalog, latestOwnerText);
      if (existing?.status === 'AMBIGUOUS') { clarification ??= `Ada beberapa produk yang mirip “${action.name}”: ${existing.names.slice(0, 5).join(' | ')}. Sebutkan yang mana, atau bilang “produk baru” kalau memang barang baru.`; continue; }
      if (existing?.status === 'EXISTING') {
        for (const synthetic of existing.actions) {
          const proposal = await planOwnerOperations(synthetic, existing.product, ownerId);
          if (proposal.operations.length) { operations.push(...proposal.operations); labels.push(...proposal.labels); }
          else responses.push(...proposal.labels);
          clarification ??= proposal.clarification ?? null;
        }
        continue;
      }
      const planned = await planProductCreate(action, ownerId);
      if (planned.clarification) clarification ??= planned.clarification;
      else if (planned.operation && planned.label) { operations.push(planned.operation); labels.push(planned.label); }
      continue;
    }
    const query = queryForAction(action);
    if (!query) { clarification ??= 'Barang yang dimaksud belum jelas. Sebutkan nama, SKU, atau ciri barangnya.'; continue; }
    if (action.kind === 'search_products' || action.kind === 'get_inventory') {
      // Nama kategori disebut (mis. "minyak"): tampilkan seluruh isinya, bukan hanya 5 teratas.
      const categoryKey = (value: string) => value.toLocaleLowerCase('id-ID').replace(/[^a-z0-9]+/g, '');
      const inCategory = catalog.filter(product => categoryKey(product.category.name) === categoryKey(query));
      if (inCategory.length) {
        const shown = inCategory.slice(0, 40).map(product => `• ${product.name}${product.quota ? ` (${product.quota})` : ''} · stok ${product.stock} · ${formatIdr(product.sellPrice)}`);
        responses.push(`Kategori ${inCategory[0].category.name} berisi ${inCategory.length} barang:\n${shown.join('\n')}${inCategory.length > 40 ? `\n…dan ${inCategory.length - 40} lainnya.` : ''}`);
        continue;
      }
    }
    let products: CatalogProduct[] = [];
    const selectedId = selectedProduct(state, index, query);
    if (selectedId) products = catalog.filter(product => product.id === selectedId);
    if (!products.length) products = await findProductCandidates(query, catalog);
    if (!products.length) {
      if (action.kind.startsWith('propose_')) clarification ??= `Saya belum menemukan “${query}” di katalog RMCS. Perubahan tetap ditahan; sebutkan nama atau SKU yang lebih tepat.`;
      else responses.push(`Saya belum menemukan barang “${query}” di katalog RMCS.`);
      continue;
    }
    if (products.length > 1 && action.kind.startsWith('propose_')) {
      // Otonom: pakai kecocokan terbaik dan sebut asumsinya, jangan bertanya.
      responses.push(`Memakai “${products[0].name}” untuk “${query}” (yang mirip: ${products.slice(1, 4).map(product => product.name).join(' | ')}).`);
      products = [products[0]];
    } else if (products.length > 1 && (action.kind === 'get_product_details' || action.kind === 'get_inventory')) {
      state.pendingMatches.push({ actionIndex: index, query, candidateIds: products.map(product => product.id) });
      continue;
    }
    if (action.kind === 'search_products') {
      responses.push(`Hasil katalog untuk “${query}”:\n${products.slice(0, 5).map(product => `• ${product.name}${product.quota ? ` (${product.quota})` : ''} · stok ${product.stock} · ${formatIdr(product.sellPrice)}`).join('\n')}`);
    } else if (action.kind === 'get_product_details' || action.kind === 'get_inventory') {
      responses.push(productDescription(products[0]));
    } else if (action.kind.startsWith('propose_')) {
      if (process.env.OWNER_CONFIRM_DESTRUCTIVE === '1' && !selectedId && !strictProductMatch(query, products[0])) weakMatch = true;
      const proposal = await planOwnerOperations(action, products[0], ownerId);
      if (proposal.operations.length) { operations.push(...proposal.operations); labels.push(...proposal.labels); }
      else responses.push(...proposal.labels);
      clarification ??= proposal.clarification ?? null;
    }
  }
  if (!clarification && extraBusinessDrafts.length && businessDraft && (!ownerAutoApply() || [businessDraft, ...extraBusinessDrafts].some(draft => OWNER_CONFIRM_REQUIRED.has(draft.action)))) {
    clarification = 'Tinjau satu tindakan penting per pesan agar perubahan tetap jelas dan aman.';
  }
  if (!clarification && businessDraft && operations.length) clarification = 'Pisahkan perubahan ini menjadi pesan terpisah agar satu konfirmasi hanya mengubah satu jenis data.';
  if (!clarification && operations.length > 1) {
    const seen = new Set<string>();
    for (const operation of operations.filter((item): item is OwnerOperation => !isProductCreate(item))) {
      const fields = operation.kind === 'STOCK_IN' ? ['stock', 'costPrice']
        : operation.kind === 'STOCK_ADJUST' ? ['stock']
          : operation.kind === 'LOCATION_MOVE' ? ['location'] : [operation.proposed.field ?? 'price'];
      for (const field of fields) {
        const key = `${operation.productId}:${field}`;
        if (seen.has(key)) { clarification = `Ada beberapa perubahan yang saling bertabrakan untuk ${operation.productName}. Pisahkan menjadi beberapa pesan agar setiap pratinjau jelas.`; break; }
        seen.add(key);
      }
      if (clarification) break;
    }
  }
  // Read-only tools run first; a second, bounded model turn can now answer from their actual RMCS evidence.
  // Mutations keep the application-authored preview and never rely on model-generated execution claims.
  let userFacingReply = reply;
  if (responses.length && !clarification && !state.actions.some(action => action.kind.startsWith('propose_'))) {
    const latestRequest = [...state.history].reverse().find(message => message.role === 'user')?.content ?? '';
    userFacingReply = await composeOwnerReply({ text: latestRequest, history: state.history.slice(0, -2), evidence: responses,
      apiKey: process.env.DEEPSEEK_API_KEY, model: process.env.DEEPSEEK_MODEL }) ?? reply;
  }
  const content = [userFacingReply, ...responses].filter(Boolean).join('\n\n');
  if (state.pendingMatches.length) {
    rememberOwnerReply(state, content);
    await saveOwnerChatState(rowId, chatId, state);
    if (previousDraftId) await cancelSupersededDraft(previousDraftId, chatId);
    for (const pending of state.pendingMatches) {
      const matches = catalog.filter(product => pending.candidateIds.includes(product.id));
      await sendTelegramMessage(chatId, `Saya menemukan beberapa barang untuk “${pending.query}”. Pilih yang tepat; rincian permintaan tetap tersimpan.`,
        agentCandidateKeyboard(ownerId, pending.actionIndex, matches));
    }
    if (content) await sendTelegramMessage(chatId, content);
    return;
  }
  if (clarification && !(businessDraft && extraBusinessDrafts.length)) {
    const clarificationResponse = clarificationReply(content, clarification);
    rememberOwnerReply(state, clarificationResponse);
    await saveOwnerChatState(rowId, chatId, state);
    if (previousDraftId) await cancelSupersededDraft(previousDraftId, chatId);
    return sendTelegramMessage(chatId, clarificationResponse);
  }
  if (businessDraft && extraBusinessDrafts.length) {
    // Beberapa perubahan katalog dalam satu pesan: dijalankan berurutan, hasilnya satu ringkasan.
    const results: string[] = [];
    for (const draft of [businessDraft, ...extraBusinessDrafts]) {
      const saved = await createAssistantActionDraft(chatId, ownerId, draft);
      await confirmOperation({ id: '', from: { id: ownerId }, message: { chat: { id: Number(chatId), type: 'private' } }, quiet: true }, ownerId, saved.draftId);
      const row = await prisma.telegramDraft.findUnique({ where: { id: saved.draftId }, select: { status: true } });
      const summary = draft.lines.map(line => (line.label ? `${line.label}: ${line.value}` : line.value)).join('; ');
      results.push(row?.status === 'CONFIRMED' ? `✅ ${summary}` : `⚠️ Gagal: ${summary}`);
    }
    if (clarification) results.push(`⚠️ ${clarification}`);
    const summaryText = results.join('\n');
    rememberOwnerReply(state, summaryText);
    state.actions = []; state.selected = []; state.pendingMatches = []; state.menuFlow = null; state.proposalDraftId = null; state.preview = null;
    await saveOwnerChatState(rowId, chatId, state);
    if (previousDraftId) await cancelSupersededDraft(previousDraftId, chatId);
    return sendTelegramLongMessage(chatId, summaryText);
  }
  if (businessDraft) {
    const saved = await createAssistantActionDraft(chatId, ownerId, businessDraft);
    state.proposalDraftId = saved.draftId; state.preview = saved.preview; state.menuFlow = null;
    rememberOwnerReply(state, [content, saved.preview].filter(Boolean).join('\n\n'));
    await saveOwnerChatState(rowId, chatId, state);
    if (previousDraftId) await cancelSupersededDraft(previousDraftId, chatId);
    if (ownerAutoApply() && !OWNER_CONFIRM_REQUIRED.has(businessDraft.action)) {
      return autoApplyDraft(chatId, ownerId, saved.draftId, '✅ ' + businessDraft.title.replace(/^Draf\s*/i, '') + ' sudah diterapkan.\n' + businessDraft.lines.map(line => (line.label ? `${line.label}: ${line.value}` : line.value)).join('\n'));
    }
    return sendTelegramLongMessage(chatId, [content, saved.preview].filter(Boolean).join('\n\n'), ownerActionKeyboard(saved.draftId));
  }
  if (operations.length) {
    const batch = await createBatchDraft(chatId, ownerId, operations, labels);
    state.proposalDraftId = batch.draftId; state.preview = batch.preview; state.menuFlow = null;
    rememberOwnerReply(state, [content, batch.preview].filter(Boolean).join('\n\n'));
    try { await saveOwnerChatState(rowId, chatId, state); }
    catch (error) {
      await cancelSupersededDraft(batch.draftId, chatId);
      throw error;
    }
    if (previousDraftId) await cancelSupersededDraft(previousDraftId, chatId);
    if (ownerAutoApply() && !weakMatch) return autoApplyDraft(chatId, ownerId, batch.draftId, '✅ Sudah diterapkan:\n' + operations.map((operation, index) => `• ${isProductCreate(operation) ? operation.name : operation.productName} — ${labels[index]}`).join('\n'));
    return sendTelegramLongMessage(chatId, [content, batch.preview].filter(Boolean).join('\n\n'), ownerActionKeyboard(batch.draftId));
  }
  // A completed read-only request should not be replayed as the next turn's proposal.
  rememberOwnerReply(state, content || 'Saya belum menangkap maksudnya. Coba ceritakan dengan kata-kata sendiri; kalau ada angka yang belum jelas, saya akan tanyakan.');
  state.actions = []; state.selected = []; state.pendingMatches = []; state.menuFlow = null;
  await saveOwnerChatState(rowId, chatId, state);
  if (previousDraftId) await cancelSupersededDraft(previousDraftId, chatId);
  return sendTelegramMessage(chatId, content || 'Saya belum menangkap maksudnya. Coba ceritakan dengan kata-kata sendiri; kalau ada angka yang belum jelas, saya akan tanyakan.');
}

async function cancelSupersededDraft(draftId: string, chatId: bigint) {
  await prisma.telegramDraft.updateMany({ where: { id: draftId, chatId, kind: { in: ['OWNER_OPERATION', 'OWNER_ASSISTANT_ACTION'] }, status: 'PENDING' },
    data: { status: 'CANCELLED' } });
}

function parseOperation(value: unknown): OwnerOperation | null {
  if (!value || typeof value !== 'object') return null;
  const operation = value as Partial<OwnerOperation>;
  if (operation.version !== 1 || !['STOCK_IN', 'STOCK_ADJUST', 'PRICE_UPDATE', 'LOCATION_MOVE'].includes(operation.kind ?? '') ||
      !Number.isSafeInteger(operation.productId) || !operation.expected || !operation.proposed || !/^\d{1,20}$/.test(operation.ownerId ?? '')) return null;
  return operation as OwnerOperation;
}

function parseOwnerProductCreate(value: unknown): OwnerProductCreate | null {
  if (!value || typeof value !== 'object') return null;
  const operation = value as Partial<OwnerProductCreate>;
  if (operation.version !== 1 || operation.kind !== 'PRODUCT_CREATE' || typeof operation.ownerId !== 'string' || !/^\d{1,20}$/.test(operation.ownerId) ||
      !Number.isSafeInteger(operation.categoryId) || (operation.categoryId ?? 0) <= 0 || typeof operation.categoryName !== 'string' || !operation.categoryName.trim() ||
      typeof operation.name !== 'string' || !operation.name.trim() || operation.name.length > 180 ||
      !(operation.subcategoryId === null || (typeof operation.subcategoryId === 'number' && Number.isSafeInteger(operation.subcategoryId) && operation.subcategoryId > 0)) ||
      !(operation.locationId === null || (typeof operation.locationId === 'number' && Number.isSafeInteger(operation.locationId) && operation.locationId > 0)) ||
      typeof operation.costPrice !== 'string' || !/^\d{1,13}$/.test(operation.costPrice) || BigInt(operation.costPrice) <= 0n || BigInt(operation.costPrice) > 1_000_000_000_000n ||
      typeof operation.sellPrice !== 'string' || !/^\d{1,13}$/.test(operation.sellPrice) || BigInt(operation.sellPrice) <= 0n || BigInt(operation.sellPrice) > 1_000_000_000_000n ||
      !Number.isSafeInteger(operation.stock) || (operation.stock ?? 0) <= 0 || (operation.stock ?? 1_000_001) > 1_000_000 ||
      !Number.isSafeInteger(operation.minStock) || (operation.minStock ?? -1) < 0 || (operation.minStock ?? 1_000_001) > 1_000_000 ||
      !(operation.sku === null || (typeof operation.sku === 'string' && operation.sku.length <= 80)) ||
      !(operation.provider === null || (typeof operation.provider === 'string' && operation.provider.length <= 80)) ||
      !(operation.validity === null || (typeof operation.validity === 'string' && operation.validity.length <= 80)) ||
      !(operation.subcategoryName === null || (typeof operation.subcategoryName === 'string' && operation.subcategoryName.length <= 100)) ||
      !(operation.locationName === null || (typeof operation.locationName === 'string' && operation.locationName.length <= 100)) ||
      (operation.subcategoryId === null && operation.subcategoryName !== null) || (operation.locationId === null && operation.locationName !== null)) return null;
  return operation as OwnerProductCreate;
}

function parseBatchOperation(value: unknown): OwnerBatchOperation | null {
  return parseOperation(value) ?? parseOwnerProductCreate(value);
}

function isProductCreate(operation: OwnerBatchOperation): operation is OwnerProductCreate {
  return operation.kind === 'PRODUCT_CREATE';
}

async function confirmBatchOperation(callback: OwnerCallback, ownerId: number, draftId: string, batch: OwnerBatch) {
  const chatId = BigInt(callback.message!.chat.id);
  if (batch.ownerId !== String(ownerId) || batch.operations.some(operation => operation.ownerId !== String(ownerId))) {
    return answerTelegramCallback(callback.id, 'Operasi tidak valid atau bukan milik akun ini.');
  }
  let result: 'APPLIED' | 'STALE' | 'USED' = 'USED';
  try {
    result = await prisma.$transaction(async tx => {
      const conversation = await tx.telegramDraft.findUnique({ where: { id: ownerConversationId(ownerId) } });
      const conversationState = conversation?.kind === 'OWNER_CONVERSATION' && conversation.chatId === chatId
        ? parseOwnerChatState(conversation.payload, ownerId) : null;
      if (conversationState?.proposalDraftId !== draftId) return 'USED';
      const claimed = await tx.telegramDraft.updateMany({
        where: { id: draftId, chatId, kind: 'OWNER_OPERATION', status: 'PENDING', expiresAt: { gt: new Date() } },
        data: { status: 'PROCESSING' },
      });
      if (claimed.count !== 1) return 'USED';
      const existingOperations = batch.operations.filter((operation): operation is OwnerOperation => !isProductCreate(operation));
      const productIds = [...new Set(existingOperations.map(operation => operation.productId))].sort((a, b) => a - b);
      for (const productId of productIds) await tx.$queryRawUnsafe('SELECT "id" FROM "Product" WHERE "id" = $1 FOR UPDATE', productId);
      const products = new Map<number, { id: number; name: string; stock: number; costPrice: bigint; sellPrice: bigint;
        locationId: number | null; updatedAt: Date; location: { name: string } | null }>();
      for (const productId of productIds) {
        const product = await tx.product.findUnique({ where: { id: productId }, include: { location: { select: { name: true } } } });
        if (product) products.set(productId, product);
      }
      for (const operation of batch.operations) {
        if (isProductCreate(operation)) {
          const category = await tx.category.findUnique({ where: { id: operation.categoryId }, select: { name: true } });
          const subcategory = operation.subcategoryId ? await tx.subcategory.findUnique({ where: { id: operation.subcategoryId }, select: { name: true, categoryId: true } }) : null;
          const location = operation.locationId ? await tx.location.findUnique({ where: { id: operation.locationId }, select: { name: true } }) : null;
          const duplicate = await tx.product.findFirst({ where: {
            OR: [{ categoryId: operation.categoryId, name: { equals: operation.name, mode: 'insensitive' } }, ...(operation.sku ? [{ sku: operation.sku }] : [])] }, select: { id: true } });
          if (!category || category.name !== operation.categoryName ||
              (operation.subcategoryId !== null && (!subcategory || subcategory.categoryId !== operation.categoryId || subcategory.name !== operation.subcategoryName)) ||
              (operation.locationId !== null && (!location || location.name !== operation.locationName)) || duplicate) {
            throw new Error('OWNER_DRAFT_INVALID');
          }
          continue;
        }
        const product = products.get(operation.productId);
        if (!product || product.name !== operation.productName || product.stock !== operation.expected.stock ||
            product.costPrice.toString() !== operation.expected.costPrice || product.sellPrice.toString() !== operation.expected.sellPrice ||
            product.locationId !== operation.expected.locationId || (product.location?.name ?? null) !== operation.expected.locationName ||
            product.updatedAt.toISOString() !== operation.expected.updatedAt) {
          await tx.telegramDraft.update({ where: { id: draftId }, data: { status: 'STALE' } });
          return 'STALE';
        }
      }
      for (const operation of batch.operations) {
        if (isProductCreate(operation)) {
          const product = await tx.product.create({ data: { name: operation.name, categoryId: operation.categoryId,
            subcategoryId: operation.subcategoryId, sku: operation.sku, provider: operation.provider, validity: operation.validity,
            locationId: operation.locationId, costPrice: BigInt(operation.costPrice), sellPrice: BigInt(operation.sellPrice),
            stock: operation.stock, minStock: operation.minStock } });
          await tx.inventoryMovement.create({ data: { productId: product.id, type: 'IN', qty: operation.stock,
            costAtTime: BigInt(operation.costPrice), note: 'Stok awal produk Telegram owner ' + ownerId, userId: null } });
          continue;
        }
        const product = products.get(operation.productId)!;
        if (operation.kind === 'STOCK_IN') {
          const quantity = operation.proposed.quantity, cost = operation.proposed.unitCost;
          if (!Number.isSafeInteger(quantity) || !quantity || quantity < 1 || quantity > 1_000_000 ||
              !cost || !/^\d{1,13}$/.test(cost) || BigInt(cost) <= 0n || product.stock + quantity > 1_000_000) throw new Error('OWNER_DRAFT_INVALID');
          await tx.product.update({ where: { id: product.id }, data: { stock: { increment: quantity }, costPrice: BigInt(cost) } });
          await tx.inventoryMovement.create({ data: { productId: product.id, type: 'IN', qty: quantity, costAtTime: BigInt(cost),
            supplier: operation.proposed.supplier?.trim() || null, note: 'Barang masuk Telegram owner ' + ownerId, userId: null } });
        } else if (operation.kind === 'STOCK_ADJUST') {
          const newStock = operation.proposed.newStock, reason = operation.proposed.reason?.trim();
          if (!Number.isSafeInteger(newStock) || newStock === undefined || newStock < 0 || newStock > 1_000_000 || !reason) throw new Error('OWNER_DRAFT_INVALID');
          const diff = newStock - product.stock;
          if (!diff) throw new Error('OWNER_DRAFT_INVALID');
          await tx.product.update({ where: { id: product.id }, data: { stock: newStock } });
          await tx.inventoryMovement.create({ data: { productId: product.id, type: 'ADJUST', qty: diff, costAtTime: product.costPrice,
            note: 'Koreksi Telegram owner ' + ownerId + ': ' + reason, userId: null } });
        } else if (operation.kind === 'PRICE_UPDATE') {
          const field = operation.proposed.field, amount = operation.proposed.amount;
          if ((field !== 'sellPrice' && field !== 'costPrice') || !amount || !/^\d{1,13}$/.test(amount) || BigInt(amount) > 1_000_000_000_000n) throw new Error('OWNER_DRAFT_INVALID');
          await tx.product.update({ where: { id: product.id }, data: field === 'sellPrice' ? { sellPrice: BigInt(amount) } : { costPrice: BigInt(amount) } });
        } else {
          const locationId = operation.proposed.targetLocationId;
          if (!Number.isSafeInteger(locationId) || !locationId || !operation.proposed.targetLocationName) throw new Error('OWNER_DRAFT_INVALID');
          const location = await tx.location.findUnique({ where: { id: locationId } });
          if (!location || location.name !== operation.proposed.targetLocationName) throw new Error('OWNER_LOCATION_STALE');
          await tx.product.update({ where: { id: product.id }, data: { locationId } });
          // Dipindahkan = satu rak saja: rak tambahan silikon dilepas.
          await tx.productRack.deleteMany({ where: { productId: product.id } });
          await tx.inventoryMovement.create({ data: { productId: product.id, type: 'LOCATION_TRANSFER', qty: 0, costAtTime: product.costPrice,
            note: 'Lokasi Telegram owner ' + ownerId + ': ' + (operation.expected.locationName ?? 'belum ditentukan') + ' → ' + location.name, userId: null } });
        }
      }
      await tx.telegramDraft.update({ where: { id: draftId }, data: { status: 'CONFIRMED', confirmedAt: new Date() } });
      if (conversationState?.proposalDraftId === draftId) {
        conversationState.actions = []; conversationState.selected = []; conversationState.pendingMatches = [];
        conversationState.proposalDraftId = null; conversationState.preview = null;
        conversationState.history = [...conversationState.history, { role: 'assistant' as const, content: 'Perubahan sudah diterapkan setelah konfirmasi owner.' }].slice(-12);
        await tx.telegramDraft.update({ where: { id: ownerConversationId(ownerId) }, data: { payload: conversationState as object } });
      }
      return 'APPLIED';
    }, { isolationLevel: 'Serializable', timeout: 30_000 });
  } catch (error) {
    const message = (error as Error).message;
    if (message === 'OWNER_DRAFT_INVALID' || message === 'OWNER_LOCATION_STALE' || ['P2002', 'P2034'].includes((error as { code?: string }).code ?? '')) {
      await prisma.telegramDraft.updateMany({ where: { id: draftId, chatId, status: { in: ['PENDING', 'PROCESSING'] } }, data: { status: 'FAILED' } });
      return answerTelegramCallback(callback.id, 'Rencana sudah tidak valid. Tidak ada perubahan diterapkan. Kirim ulang pesan untuk meninjau nilai terbaru.');
    }
    throw error;
  }
  if (result === 'APPLIED') {
    await answerTelegramCallback(callback.id, 'Semua perubahan berhasil diterapkan.');
    if (callback.quiet) return;
    const createdProducts = batch.operations.filter(isProductCreate);
    await sendTelegramMessage(chatId, createdProducts.length
      ? `✅ Produk ${createdProducts.map(product => `“${product.name}”`).join(', ')} berhasil ditambahkan ke katalog dengan stok awal ${createdProducts.map(product => product.stock).join(', ')} unit. Catatan stok awal sudah dibuat.`
      : `✅ ${batch.operations.length} perubahan diterapkan ke katalog RMCS. Perubahan stok memiliki catatan audit.`);
  } else if (result === 'STALE') {
    await answerTelegramCallback(callback.id, 'Data berubah; tidak ada perubahan diterapkan.');
    await sendTelegramMessage(chatId, 'Data barang berubah sejak pratinjau dibuat. Tidak ada perubahan diterapkan; kirim ulang permintaan agar data terbaru diperiksa.');
  } else await answerTelegramCallback(callback.id, 'Tombol ini sudah dipakai atau kedaluwarsa.');
}

function assistantDraftPreview(draft: AssistantDraft) {
  return `${draft.title}\n${draft.lines.map(line => (line.label ? `${line.label}: ${line.value}` : line.value)).join('\n')}\n\nBelum ada perubahan. Konfirmasi hanya jika rinciannya benar.`;
}

async function createAssistantActionDraft(chatId: bigint, ownerId: number, draft: AssistantDraft) {
  const payload = { version: 1, kind: 'OWNER_ASSISTANT_ACTION', ownerId: String(ownerId), action: draft.action, payload: JSON.parse(JSON.stringify(draft.payload)), preview: assistantDraftPreview(draft) };
  const row = await prisma.telegramDraft.create({ data: { chatId, kind: 'OWNER_ASSISTANT_ACTION', payload, status: 'PENDING', expiresAt: new Date(Date.now() + DRAFT_TTL) }, select: { id: true } });
  return { draftId: row.id, preview: payload.preview };
}

async function confirmAssistantAction(callback: OwnerCallback, ownerId: number, row: { id: string; chatId: bigint; payload: unknown }) {
  const saved = row.payload as { version?: number; kind?: string; ownerId?: string; action?: unknown; payload?: unknown; preview?: unknown };
  if (saved.version !== 1 || saved.kind !== 'OWNER_ASSISTANT_ACTION' || saved.ownerId !== String(ownerId) || !isAssistantAction(saved.action) || !saved.payload || typeof saved.payload !== 'object') {
    return answerTelegramCallback(callback.id, 'Draf perubahan tidak valid. Tidak ada yang dijalankan.');
  }
  const claimed = await prisma.telegramDraft.updateMany({ where: { id: row.id, chatId: row.chatId, kind: 'OWNER_ASSISTANT_ACTION', status: 'PENDING', expiresAt: { gt: new Date() } }, data: { status: 'PROCESSING' } });
  if (claimed.count !== 1) return answerTelegramCallback(callback.id, 'Konfirmasi ini sudah dipakai atau draf kedaluwarsa.');
  try {
    const linkedOwners = await prisma.user.findMany({ where: { role: 'owner', active: true }, select: { id: true, username: true, shift: true, telegramUserId: true }, take: 2 });
    const linked = linkedOwners.filter(user => user.telegramUserId === BigInt(ownerId));
    const owner = linked.length === 1 ? linked[0] : linkedOwners.length === 1 ? linkedOwners[0] : null;
    if (!owner) throw new Error('Akun owner RMCS belum dapat dipastikan. Hubungkan Telegram owner ke akun RMCS.');
    await withTelegramOwnerUser({ id: owner.id, username: owner.username, role: 'owner', shift: owner.shift }, () =>
      withAssistantAuthorization(() => applyAssistantDraft({ action: saved.action, payload: saved.payload, sourceDraftId: row.id })));
    await prisma.telegramDraft.update({ where: { id: row.id }, data: { status: 'CONFIRMED', confirmedAt: new Date() } });
    await answerTelegramCallback(callback.id, 'Perubahan berhasil diterapkan.');
    if (callback.quiet) return;
    return sendTelegramMessage(row.chatId, '✅ ' + (typeof saved.preview === 'string' ? saved.preview.split('\n')[0] : 'Perubahan') + ' berhasil diterapkan di RMCS.');
  } catch (error) {
    await prisma.telegramDraft.updateMany({ where: { id: row.id, status: 'PROCESSING' }, data: { status: 'FAILED' } });
    console.error(JSON.stringify({ event: 'telegram_owner_action_failed', action: saved.action, error: error instanceof Error ? error.message : 'unknown' }));
    await answerTelegramCallback(callback.id, 'Perubahan tidak dikonfirmasi sebagai berhasil. Periksa data RMCS sebelum mencoba ulang.');
    return sendTelegramMessage(row.chatId, `⚠️ ${error instanceof Error ? error.message : 'Perubahan gagal.'}\nDraf tidak dijalankan ulang otomatis.`);
  }
}

async function confirmOperation(callback: OwnerCallback, ownerId: number, draftId: string) {
  const chatId = BigInt(callback.message!.chat.id);
  const row = await prisma.telegramDraft.findUnique({ where: { id: draftId } });
  if (!row || row.chatId !== chatId || !['OWNER_OPERATION', 'OWNER_ASSISTANT_ACTION'].includes(row.kind) || row.status !== 'PENDING' || row.expiresAt <= new Date()) {
    return answerTelegramCallback(callback.id, 'Draf tidak aktif. Tidak ada perubahan.');
  }
  if (row.kind === 'OWNER_ASSISTANT_ACTION') return confirmAssistantAction(callback, ownerId, row);
  const batch = validateBatch(row.payload);
  if (batch) return confirmBatchOperation(callback, ownerId, draftId, batch);
  const operation = parseOperation(row.payload);
  if (!operation || operation.ownerId !== String(ownerId)) return answerTelegramCallback(callback.id, 'Operasi tidak valid atau bukan milik akun ini.');
  let result: 'APPLIED' | 'STALE' | 'USED' = 'USED';
  try {
    result = await prisma.$transaction(async tx => {
      const claimed = await tx.telegramDraft.updateMany({
        where: { id: row.id, chatId, kind: 'OWNER_OPERATION', status: 'PENDING', expiresAt: { gt: new Date() } },
        data: { status: 'PROCESSING' },
      });
      if (claimed.count !== 1) return 'USED';
      await tx.$queryRawUnsafe('SELECT \"id\" FROM \"Product\" WHERE \"id\" = $1 FOR UPDATE', operation.productId);
      const product = await tx.product.findUnique({ where: { id: operation.productId }, include: { location: { select: { name: true } } } });
      if (!product || product.name !== operation.productName || product.stock !== operation.expected.stock ||
          product.costPrice.toString() !== operation.expected.costPrice || product.sellPrice.toString() !== operation.expected.sellPrice ||
          product.locationId !== operation.expected.locationId ||
          (product.location?.name ?? null) !== operation.expected.locationName ||
          product.updatedAt.toISOString() !== operation.expected.updatedAt) {
        await tx.telegramDraft.update({ where: { id: row.id }, data: { status: 'STALE' } });
        return 'STALE';
      }
      if (operation.kind === 'STOCK_IN') {
        const quantity = operation.proposed.quantity, cost = operation.proposed.unitCost;
        if (!Number.isSafeInteger(quantity) || !quantity || quantity < 1 || quantity > 1_000_000 ||
            !cost || !/^\d{1,13}$/.test(cost) || BigInt(cost) <= 0n || product.stock + quantity > 1_000_000) throw new Error('OWNER_DRAFT_INVALID');
        await tx.product.update({ where: { id: product.id }, data: { stock: { increment: quantity }, costPrice: BigInt(cost) } });
        await tx.inventoryMovement.create({ data: { productId: product.id, type: 'IN', qty: quantity, costAtTime: BigInt(cost),
          supplier: operation.proposed.supplier?.trim() || null, note: 'Barang masuk Telegram owner ' + ownerId, userId: null } });
      } else if (operation.kind === 'STOCK_ADJUST') {
        const newStock = operation.proposed.newStock, reason = operation.proposed.reason?.trim();
        if (!Number.isSafeInteger(newStock) || newStock === undefined || newStock < 0 || newStock > 1_000_000 || !reason) throw new Error('OWNER_DRAFT_INVALID');
        const diff = newStock - product.stock;
        if (!diff) throw new Error('OWNER_DRAFT_INVALID');
        await tx.product.update({ where: { id: product.id }, data: { stock: newStock } });
        await tx.inventoryMovement.create({ data: { productId: product.id, type: 'ADJUST', qty: diff, costAtTime: product.costPrice,
          note: 'Koreksi Telegram owner ' + ownerId + ': ' + reason, userId: null } });
      } else if (operation.kind === 'PRICE_UPDATE') {
        const field = operation.proposed.field, amount = operation.proposed.amount;
        if ((field !== 'sellPrice' && field !== 'costPrice') || !amount || !/^\d{1,13}$/.test(amount) || BigInt(amount) > 1_000_000_000_000n) throw new Error('OWNER_DRAFT_INVALID');
        if (field === 'sellPrice') await tx.product.update({ where: { id: product.id }, data: { sellPrice: BigInt(amount) } });
        else await tx.product.update({ where: { id: product.id }, data: { costPrice: BigInt(amount) } });
      } else {
        const locationId = operation.proposed.targetLocationId;
        if (!Number.isSafeInteger(locationId) || !locationId || !operation.proposed.targetLocationName) throw new Error('OWNER_DRAFT_INVALID');
        const location = await tx.location.findUnique({ where: { id: locationId } });
        if (!location || location.name !== operation.proposed.targetLocationName) throw new Error('OWNER_LOCATION_STALE');
        await tx.product.update({ where: { id: product.id }, data: { locationId } });
          // Dipindahkan = satu rak saja: rak tambahan silikon dilepas.
          await tx.productRack.deleteMany({ where: { productId: product.id } });
        await tx.inventoryMovement.create({ data: { productId: product.id, type: 'LOCATION_TRANSFER', qty: 0, costAtTime: product.costPrice,
          note: 'Lokasi Telegram owner ' + ownerId + ': ' + (operation.expected.locationName ?? 'belum ditentukan') + ' → ' + location.name, userId: null } });
      }
      await tx.telegramDraft.update({ where: { id: row.id }, data: { status: 'CONFIRMED', confirmedAt: new Date() } });
      const conversation = await tx.telegramDraft.findUnique({ where: { id: ownerConversationId(ownerId) } });
      const conversationState = conversation?.kind === 'OWNER_CONVERSATION' && conversation.chatId === chatId
        ? parseOwnerChatState(conversation.payload, ownerId) : null;
      if (conversationState?.proposalDraftId === draftId) {
        conversationState.actions = []; conversationState.selected = []; conversationState.pendingMatches = [];
        conversationState.proposalDraftId = null; conversationState.preview = null;
        conversationState.history = [...conversationState.history, { role: 'assistant' as const, content: 'Perubahan sudah diterapkan setelah konfirmasi owner.' }].slice(-12);
        await tx.telegramDraft.update({ where: { id: ownerConversationId(ownerId) }, data: { payload: conversationState as object } });
      }
      return 'APPLIED';
    }, { isolationLevel: 'Serializable', timeout: 30_000 });
  } catch (error) {
    const message = (error as Error).message;
    if (message === 'OWNER_DRAFT_INVALID' || message === 'OWNER_LOCATION_STALE') {
      await prisma.telegramDraft.updateMany({ where: { id: row.id, chatId, status: { in: ['PENDING', 'PROCESSING'] } }, data: { status: 'FAILED' } });
      return answerTelegramCallback(callback.id, 'Data tujuan sudah berubah atau draf tidak valid. Tidak ada perubahan tersimpan.');
    }
    throw error;
  }
  if (result === 'APPLIED') {
    await answerTelegramCallback(callback.id, 'Perubahan berhasil diterapkan.');
    await sendTelegramMessage(chatId, '✅ Perubahan ' + operation.productName + ' berhasil diterapkan di katalog RMCS.' +
      (operation.kind === 'STOCK_IN' || operation.kind === 'STOCK_ADJUST' ? ' Catatan audit stok sudah dibuat.' : ''));
  } else if (result === 'STALE') {
    await answerTelegramCallback(callback.id, 'Data barang berubah. Tidak ada perubahan diterapkan.');
    await sendTelegramMessage(chatId, operation.productName + ' berubah sejak draf dibuat. Periksa kembali data terbaru dan kirim permintaan baru.');
  } else await answerTelegramCallback(callback.id, 'Tombol ini sudah dipakai atau draf kedaluwarsa.');
}

async function selectCandidate(callback: OwnerCallback, ownerId: number, draftId: string, productId: number) {
  const chatId = BigInt(callback.message!.chat.id);
  const row = await prisma.telegramDraft.findUnique({ where: { id: draftId } });
  if (!row || row.chatId !== chatId || !['OWNER_SELECT_INFO', 'OWNER_SELECT_WRITE'].includes(row.kind) || row.status !== 'PENDING' || row.expiresAt <= new Date()) {
    return answerTelegramCallback(callback.id, 'Pilihan sudah kedaluwarsa.');
  }
  const selection = row.payload as unknown as OwnerSelection;
  if (selection.version !== 1 || !selection.candidateIds.includes(productId)) return answerTelegramCallback(callback.id, 'Pilihan barang tidak valid.');
  const claimed = await claimPendingDraft(row.id, chatId, row.kind);
  if (claimed.count !== 1) return answerTelegramCallback(callback.id, 'Pilihan ini sudah diproses.');
  await prisma.telegramDraft.update({ where: { id: row.id }, data: { status: 'CONFIRMED', confirmedAt: new Date() } });
  const product = await prisma.product.findUnique({ where: { id: productId }, include: { category: { select: { name: true } }, location: { select: { name: true } } } });
  if (!product) return answerTelegramCallback(callback.id, 'Barang sudah tidak tersedia.');
  await answerTelegramCallback(callback.id, 'Barang dipilih.');
  if (row.kind === 'OWNER_SELECT_INFO') return sendTelegramMessage(chatId, productDescription(product));
  return prepareProductIntent(chatId, BigInt(ownerId), validateOwnerIntent(selection.intent), product);
}

async function selectAgentCandidate(callback: OwnerCallback, ownerId: number, actionIndex: number, productId: number) {
  const chatId = BigInt(callback.message!.chat.id), rowId = ownerConversationId(ownerId);
  const row = await prisma.telegramDraft.findUnique({ where: { id: rowId } });
  const state = row?.kind === 'OWNER_CONVERSATION' && row.chatId === chatId && row.status === 'PENDING'
    ? parseOwnerChatState(row.payload, ownerId) : null;
  const pending = state?.pendingMatches.find(match => match.actionIndex === actionIndex);
  if (!state || !pending || !pending.candidateIds.includes(productId)) return answerTelegramCallback(callback.id, 'Pilihan barang sudah kedaluwarsa atau tidak cocok.');
  const claimed = await prisma.telegramDraft.updateMany({ where: { id: rowId, chatId, kind: 'OWNER_CONVERSATION', status: 'PENDING', expiresAt: { gt: new Date() } },
    data: { status: 'PROCESSING' } });
  if (claimed.count !== 1) return answerTelegramCallback(callback.id, 'Pesan sebelumnya masih diproses. Pilihan ini belum diterapkan; coba lagi sebentar.');
  const query = queryForAction(state.actions[actionIndex]);
  if (!query || query !== pending.query) {
    await saveOwnerChatState(rowId, chatId, state);
    return answerTelegramCallback(callback.id, 'Konteks pilihan sudah berubah. Kirim ulang permintaan.');
  }
  state.selected = state.selected.filter(item => item.actionIndex !== actionIndex);
  state.selected.push({ actionIndex, query, productId });
  state.pendingMatches = state.pendingMatches.filter(item => item.actionIndex !== actionIndex);
  await saveOwnerChatState(rowId, chatId, state);
  await recordOwnerAlias(query, productId);
  await answerTelegramCallback(callback.id, 'Barang dipilih. Saya meninjau ulang seluruh rencana.');
  return renderOwnerActions(chatId, ownerId, rowId, state, 'Saya sudah memilih barang yang Anda maksud.', state.actions);
}

function ownerDraftOwnerId(row: { kind: string; payload: unknown }): string | null {
  if (!row.payload || typeof row.payload !== 'object') return null;
  const payload = row.payload as Record<string, unknown>;
  return typeof payload.ownerId === 'string' ? payload.ownerId : null;
}
function ownerDraftDescription(row: { kind: string; payload: unknown }): string | null {
  if (!row.payload || typeof row.payload !== 'object') return null;
  const payload = row.payload as Record<string, unknown>;
  if (row.kind === 'OWNER_ASSISTANT_ACTION' && typeof payload.preview === 'string') return payload.preview;
  const batch = row.kind === 'OWNER_OPERATION' ? validateBatch(payload) : null;
  if (batch) return `Rencana perubahan (${batch.operations.length} langkah):\n${batch.operations.map((operation, index) => `${index + 1}. ${isProductCreate(operation) ? operation.name : operation.productName} — ${batch.labels[index]}`).join('\n')}`;
  const operation = row.kind === 'OWNER_OPERATION' ? parseOperation(payload) : null;
  if (operation) {
    const proposed = operation.proposed;
    const money = (value: unknown) => typeof value === 'string' && /^\d{1,20}$/.test(value) ? formatIdr(BigInt(value)) : '—';
    const details = operation.kind === 'STOCK_IN' ? `Stok: ${operation.expected.stock} → ${operation.expected.stock + (proposed.quantity ?? 0)}; modal/unit: ${money(proposed.unitCost)}`
      : operation.kind === 'STOCK_ADJUST' ? `Stok: ${operation.expected.stock} → ${proposed.newStock ?? operation.expected.stock}; alasan: ${proposed.reason ?? '—'}`
        : operation.kind === 'PRICE_UPDATE' ? `Harga: ${money(proposed.field === 'sellPrice' ? operation.expected.sellPrice : operation.expected.costPrice)} → ${money(proposed.amount)}`
          : `Lokasi: ${operation.expected.locationName ?? '—'} → ${proposed.targetLocationName ?? '—'}`;
    return `Draf perubahan — ${operation.productName}\n${details}`;
  }
  const product = row.kind === 'OWNER_OPERATION' ? parseOwnerProductCreate(payload) : null;
  if (product) return `Draf barang baru — ${product.name}\nKategori: ${product.categoryName}${product.subcategoryName ? ' / ' + product.subcategoryName : ''}\nStok awal: ${product.stock}\nModal/unit: ${formatIdr(BigInt(product.costPrice))}\nHarga jual: ${formatIdr(BigInt(product.sellPrice))}`;
  return null;
}
async function reviewTaskDescription(task: { kind: string; payload: unknown }) {
  const payload = task.payload && typeof task.payload === 'object' ? task.payload as Record<string, unknown> : {};
  const titles: Record<string, string> = { BALANCE_DISCREPANCY: 'Selisih saldo shift', STOCK_OPENING_DISCREPANCY: 'Selisih stok awal shift', STOCK_CLOSING_DISCREPANCY: 'Selisih stok akhir shift', LATE_ENTRY: 'Susulan setelah rekap ditutup' };
  const details = typeof payload.summary === 'string' ? payload.summary : JSON.stringify(payload, null, 2);
  return (titles[task.kind] ?? 'Tinjauan shift') + '\n\n' + details;
}
async function showReviewTask(callback: OwnerCallback, ownerId: number, taskId: string) {
  const task = await prisma.telegramOwnerReviewTask.findUnique({ where: { id: taskId } });
  if (!task || task.status !== 'PENDING') return answerTelegramCallback(callback.id, 'Tugas tinjauan sudah diproses atau tidak ditemukan.');
  await answerTelegramCallback(callback.id, 'Tinjauan dibuka.');
  const rows: InlineKeyboard['inline_keyboard'] = [];
  const target = task.kind === 'BALANCE_DISCREPANCY' ? parseBalanceTaskTarget(task.payload) : null;
  if (target) rows.push([{ text: '💰 Terima hitungan karyawan jadi saldo RMCS', callback_data: 'rcms:owner:reviewtaskaccept:' + task.id }]);
  rows.push([{ text: '✅ Tandai sudah ditinjau (saldo tidak diubah)', callback_data: 'rcms:owner:reviewtaskdone:' + task.id }], [{ text: '⬅️ Persetujuan', callback_data: 'rcms:owner:menu:approval' }]);
  const hint = target
    ? '\n\nJika hitungan fisik karyawan benar, tekan "Terima hitungan" agar saldo RMCS dan saldo awal shift berikutnya memakai angka itu (' + formatIdr(target.actual) + '). Jika belum yakin, periksa fisik dulu.'
    : '\n\nTandai selesai hanya setelah diperiksa secara fisik.';
  return sendTelegramMessage(BigInt(ownerId), await reviewTaskDescription(task) + hint, keyboard(rows));
}
// Menjadikan hitungan karyawan sebagai saldo RMCS agar selisih tidak terbawa ke shift berikutnya.
async function acceptReviewTaskBalance(callback: OwnerCallback, ownerId: number, taskId: string) {
  const task = await prisma.telegramOwnerReviewTask.findUnique({ where: { id: taskId } });
  if (!task || task.status !== 'PENDING' || task.kind !== 'BALANCE_DISCREPANCY') return answerTelegramCallback(callback.id, 'Tugas sudah diproses atau bukan selisih saldo.');
  const target = parseBalanceTaskTarget(task.payload);
  if (!target) return answerTelegramCallback(callback.id, 'Data selisih tidak lengkap. Gunakan menu saldo untuk menyesuaikan.');
  const report = task.reportId ? await prisma.telegramShiftReport.findUnique({ where: { id: task.reportId }, select: { confirmedAt: true } }) : null;
  const since = report?.confirmedAt ?? task.createdAt;
  const [laterReports, laterAdjustments, activeShifts] = await Promise.all([
    prisma.telegramShiftReport.count({ where: { confirmedAt: { gt: since } } }),
    prisma.balanceAdjustment.count({ where: { createdAt: { gt: task.createdAt } } }),
    prisma.telegramShiftRegister.count({ where: { activeShiftId: { not: null } } }),
  ]);
  const blocked = laterReports > 0 ? 'Sudah ada rekap shift yang lebih baru. Periksa saldo lewat menu saldo, bukan dari tugas lama ini.'
    : laterAdjustments > 0 ? 'Saldo sudah pernah disesuaikan setelah selisih ini. Periksa saldo terbaru dulu.'
    : activeShifts > 0 ? 'Ada shift yang sedang berjalan dengan saldo awal lama. Tunggu rekap shift itu selesai, lalu terima hitungan.' : null;
  if (blocked) {
    await answerTelegramCallback(callback.id, 'Belum bisa diterima.');
    return sendTelegramMessage(BigInt(ownerId), blocked);
  }
  const owner = await prisma.user.findUnique({ where: { telegramUserId: BigInt(ownerId) }, select: { id: true } });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const result = await prisma.$transaction(async tx => {
        const claimed = await tx.telegramOwnerReviewTask.updateMany({ where: { id: taskId, status: 'PENDING' },
          data: { status: 'REVIEWED', reviewedByTelegramUserId: BigInt(ownerId), reviewedAt: new Date() } });
        if (claimed.count !== 1) throw new Error('TASK_ALREADY_REVIEWED');
        return setCombinedBalance(tx, { targetBalance: target.actual, createdById: owner?.id ?? null,
          note: 'Hitungan karyawan diterima owner dari selisih rekap shift (tugas ' + task.id + ').' });
      }, { isolationLevel: 'Serializable', timeout: 30_000 });
      await answerTelegramCallback(callback.id, 'Saldo diperbarui.');
      return sendTelegramMessage(BigInt(ownerId), 'Saldo RMCS diperbarui dari ' + formatIdr(result.previousBalance) + ' menjadi ' + formatIdr(result.newBalance) +
        ' (selisih ' + formatIdr(result.delta) + ' tercatat di riwayat penyesuaian). Shift berikutnya akan mulai dari angka ini.', ownerMenuKeyboard('home'));
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'P2034' && attempt === 0) continue;
      if ((error as Error).message === 'TASK_ALREADY_REVIEWED') return answerTelegramCallback(callback.id, 'Tugas sudah diproses.');
      throw error;
    }
  }
}
async function completeReviewTask(callback: OwnerCallback, ownerId: number, taskId: string) {
  const result = await prisma.telegramOwnerReviewTask.updateMany({ where: { id: taskId, status: 'PENDING' }, data: { status: 'REVIEWED', reviewedByTelegramUserId: BigInt(ownerId), reviewedAt: new Date() } });
  await answerTelegramCallback(callback.id, result.count ? 'Ditandai sudah ditinjau.' : 'Tugas sudah diproses.');
  return sendTelegramMessage(BigInt(ownerId), result.count ? 'Tinjauan dicatat. Nilai saldo/stok tidak diubah otomatis.' : 'Tugas ini sudah tidak menunggu tinjauan.', ownerMenuKeyboard('home'));
}
async function showPendingOwnerApprovals(chatId: bigint, ownerId: number) {
  const [rows, tasks] = await Promise.all([
    prisma.telegramDraft.findMany({ where: { chatId, kind: { in: ['OWNER_OPERATION', 'OWNER_ASSISTANT_ACTION'] }, status: 'PENDING', expiresAt: { gt: new Date() } }, orderBy: { createdAt: 'desc' }, take: 50 }),
    prisma.telegramOwnerReviewTask.findMany({ where: { status: 'PENDING' }, orderBy: { createdAt: 'desc' }, take: 50 }),
  ]);
  const { state } = await getOwnerChatState(chatId, ownerId);
  const pending = rows.filter(row => ownerDraftOwnerId(row) === String(ownerId) && ownerDraftDescription(row) &&
    (!validateBatch(row.payload) || state.proposalDraftId === row.id));
  if (!pending.length && !tasks.length) return sendTelegramMessage(chatId, 'Tidak ada draf atau tinjauan shift yang menunggu.', ownerMenuKeyboard('home'));
  const visible = pending.slice(0, 20), visibleTasks = tasks.slice(0, 20);
  const rowsKeyboard = visible.map(row => [{ text: `Tinjau draf ${row.id.slice(-6)}`, callback_data: 'rcms:owner:review:' + row.id }]);
  for (const task of visibleTasks) rowsKeyboard.push([{ text: `Tinjau shift ${task.id.slice(-6)}`, callback_data: 'rcms:owner:reviewtask:' + task.id }]);
  rowsKeyboard.push([{ text: '⬅️ Menu Owner', callback_data: 'rcms:owner:menu:home' }]);
  const lines = [...visible.map(row => `• Draf ${row.id.slice(-6)} · ${row.createdAt.toLocaleString('id-ID')}`), ...visibleTasks.map(task => `• ${task.kind.toLocaleLowerCase('id-ID').replaceAll('_', ' ')} ${task.id.slice(-6)} · ${task.createdAt.toLocaleString('id-ID')}`)];
  return sendTelegramMessage(chatId, `Menunggu persetujuan/tinjauan (${pending.length + tasks.length}):\n${lines.join('\n')}${pending.length > 20 || tasks.length > 20 ? '\nMasing-masing daftar dibatasi 20 item terbaru.' : ''}`, keyboard(rowsKeyboard));
}
async function reviewOwnerDraft(callback: OwnerCallback, ownerId: number, draftId: string) {
  const chatId = BigInt(ownerId);
  const row = await prisma.telegramDraft.findUnique({ where: { id: draftId } });
  if (!row || row.chatId !== chatId || !['OWNER_OPERATION', 'OWNER_ASSISTANT_ACTION'].includes(row.kind) || row.status !== 'PENDING' || row.expiresAt <= new Date() || ownerDraftOwnerId(row) !== String(ownerId)) {
    return answerTelegramCallback(callback.id, 'Draf tidak ditemukan, kedaluwarsa, atau bukan milik Owner ini.');
  }
  const description = ownerDraftDescription(row);
  if (!description) return answerTelegramCallback(callback.id, 'Pratinjau draf tidak dapat dibaca.');
  await answerTelegramCallback(callback.id, 'Draf siap ditinjau.');
  return sendTelegramMessage(chatId, description + '\n\nBelum ada perubahan. Konfirmasi hanya jika rinciannya benar.', ownerActionKeyboard(row.id));
}

export async function handleOwnerCallback(callback: OwnerCallback, ownerId: number) {
  const chat = callback.message?.chat;
  if (!telegramOwnerAuthorized(callback.from.id) || callback.from.id !== ownerId || !chat || chat.type !== 'private' || chat.id !== ownerId) {
    return answerTelegramCallback(callback.id, 'Akses ditolak.');
  }
  const data = callback.data ?? '';
  if (data === 'rcms:owner:menu:flow_cancel') {
    const { rowId, state } = await getOwnerChatState(BigInt(chat.id), ownerId);
    state.menuFlow = null; state.actions = []; state.selected = []; state.pendingMatches = [];
    state.history = [{ role: 'user', content: 'Owner membatalkan alur menu.' }, { role: 'assistant', content: 'Alur dibatalkan; data RMCS tidak berubah.' }];
    await saveOwnerChatState(rowId, BigInt(chat.id), state);
    await answerTelegramCallback(callback.id, 'Alur dibatalkan.');
    return showOwnerMenu(BigInt(chat.id));
  }
  const undo = /^rcms:owner:undo:([A-Za-z0-9_-]{10,40})$/.exec(data);
  if (undo) { await answerTelegramCallback(callback.id, 'Membatalkan…'); return undoLastChange(BigInt(chat.id), ownerId, undo[1]); }
  const reviewTask = /^rcms:owner:reviewtask:([A-Za-z0-9_-]{10,40})$/.exec(data);
  if (reviewTask) return showReviewTask(callback, ownerId, reviewTask[1]);
  const completeTask = /^rcms:owner:reviewtaskdone:([A-Za-z0-9_-]{10,40})$/.exec(data);
  if (completeTask) return completeReviewTask(callback, ownerId, completeTask[1]);
  const acceptTask = /^rcms:owner:reviewtaskaccept:([A-Za-z0-9_-]{10,40})$/.exec(data);
  if (acceptTask) return acceptReviewTaskBalance(callback, ownerId, acceptTask[1]);
  const review = /^rcms:owner:review:([A-Za-z0-9_-]{10,40})$/.exec(data);
  if (review) return reviewOwnerDraft(callback, ownerId, review[1]);
  const menuAction = /^rcms:owner:menu:do:([a-z_]+)$/.exec(data);
  if (menuAction) {
    const item = Object.values(OWNER_MENU_ACTIONS).flatMap(actions => actions ?? []).find(action => action.id === menuAction[1]);
    if (!item) return answerTelegramCallback(callback.id, 'Tombol tidak dikenal.');
    await answerTelegramCallback(callback.id, 'Siap.');
    if (menuAction[1] === 'balance_read') return sendTelegramMessage(BigInt(chat.id), await showCombinedBalance());
    if (menuAction[1] === 'report_today') return sendTelegramMessage(BigInt(chat.id), await showBusinessReport(null, null));
    if (menuAction[1] === 'inventory_value') return showInventoryValue(BigInt(chat.id));
    if (menuAction[1] === 'debt_report') return showDebtReport(BigInt(chat.id));
    if (menuAction[1] === 'low_stock') return showLowStock(BigInt(chat.id));
    return beginOwnerMenuFlow(BigInt(chat.id), ownerId, item);
  }
  const menu = /^rcms:owner:menu:(home|summary|catalog|sales|finance|shift|memory|approval)$/.exec(data);
  if (menu) {
    const page = menu[1] as OwnerMenuPage;
    await answerTelegramCallback(callback.id, page === 'home' ? 'Menu Owner' : 'Membuka ' + OWNER_MENU_PAGES[page].title);
    if (page === 'home') return showOwnerHome(BigInt(chat.id), ownerId);
    if (page === 'approval') return showPendingOwnerApprovals(BigInt(chat.id), ownerId);
    return showOwnerMenu(BigInt(chat.id), page);
  }
  const pick = /^rcms:owner:pick:(\d{1,20}):(\d{1,2}):(\d{1,10})$/.exec(data);
  if (pick) {
    if (pick[1] !== String(ownerId) || Number(pick[1]) !== callback.from.id) return answerTelegramCallback(callback.id, 'Akses ditolak.');
    return selectAgentCandidate(callback, ownerId, Number(pick[2]), Number(pick[3]));
  }
  const select = /^rcms:owner:select:([A-Za-z0-9_-]{10,40}):(\d{1,10})$/.exec(data);
  const action = /^rcms:owner:(confirm|cancel):([A-Za-z0-9_-]{10,40})$/.exec(data);
  if (select) return selectCandidate(callback, ownerId, select[1], Number(select[2]));
  if (!action) return answerTelegramCallback(callback.id, 'Tombol tidak dikenali.');
  const draftId = action[2], chatId = BigInt(chat.id);
  if (action[1] === 'cancel') {
    const changed = await prisma.telegramDraft.updateMany({ where: { id: draftId, chatId, kind: { in: ['OWNER_OPERATION', 'OWNER_ASSISTANT_ACTION'] }, status: 'PENDING' }, data: { status: 'CANCELLED' } });
    if (changed.count) {
      const stateId = ownerConversationId(ownerId), stateRow = await prisma.telegramDraft.findUnique({ where: { id: stateId } });
      const state = stateRow?.kind === 'OWNER_CONVERSATION' && stateRow.chatId === chatId ? parseOwnerChatState(stateRow.payload, ownerId) : null;
      if (state?.proposalDraftId === draftId) {
        state.actions = []; state.selected = []; state.pendingMatches = []; state.proposalDraftId = null; state.preview = null; state.menuFlow = null;
        state.history = [...state.history, { role: 'assistant' as const, content: 'Rencana dibatalkan; jangan jalankan ulang tanpa permintaan baru.' }].slice(-12);
        await saveOwnerChatState(stateId, chatId, state);
      }
    }
    return answerTelegramCallback(callback.id, changed.count ? 'Perubahan dibatalkan; data tetap sama.' : 'Draf sudah diproses atau kedaluwarsa.');
  }
  return confirmOperation(callback, ownerId, draftId);
}

const normalizeGroup = (value: string) => value.toLocaleLowerCase('id-ID').replace(/[^a-z0-9]+/g, '');

// Pilihan owner untuk menyamakan tulisannya dengan satu barang dicatat sebagai alias yang disetujui,
// sehingga penulisan yang sama dikenali otomatis lain kali (rekap karyawan juga memakai alias ini).
async function recordOwnerAlias(query: string, productId: number) {
  try {
    const queryKey = catalogQueryKey(query);
    if (!queryKey) return;
    const owner = await prisma.user.findFirst({ where: { role: 'owner', active: true }, select: { id: true }, orderBy: { id: 'asc' } });
    if (!owner) return;
    const existing = await prisma.assistantFeedback.findFirst({ where: { queryKey, productId, status: 'APPROVED' }, select: { id: true } });
    if (existing) return;
    await prisma.assistantFeedback.create({ data: { query: query.slice(0, 200), queryKey, productId, note: 'Dipilih owner lewat Telegram', status: 'APPROVED',
      userId: owner.id, reviewedById: owner.id, reviewedAt: new Date() } });
  } catch { /* Alias hanya pelengkap; pilihan tetap diterapkan. */ }
}

// Balasan modal + harga jual untuk barang baru yang menunggu harga.
async function applyOwnerPriceReplies(chatId: bigint, ownerId: number, rowId: string, state: OwnerChatState, replies: PriceReply[], text: string) {
  const catalog = await getCatalog();
  const byId = new Map(catalog.map(product => [product.id, product]));
  const operations: OwnerBatchOperation[] = [], labels: string[] = [], lines: string[] = [], warnings: string[] = [], done = new Set<number>();
  for (const reply of replies) {
    const product = byId.get(reply.id);
    if (!product) continue;
    const cost = await planOwnerOperations({ kind: 'propose_price_update', query: product.name, field: 'costPrice', amount: String(reply.costPrice) }, product, ownerId);
    const sell = await planOwnerOperations({ kind: 'propose_price_update', query: product.name, field: 'sellPrice', amount: String(reply.sellPrice) }, product, ownerId);
    operations.push(...cost.operations, ...sell.operations);
    labels.push(...cost.operations.map(() => `modal ${formatIdr(product.costPrice)} → ${formatIdr(BigInt(reply.costPrice))}`), ...sell.operations.map(() => `harga jual ${formatIdr(product.sellPrice)} → ${formatIdr(BigInt(reply.sellPrice))}`));
    lines.push(`• ${fullNameOf(product)}: modal ${formatIdr(BigInt(reply.costPrice))}, jual ${formatIdr(BigInt(reply.sellPrice))}`);
    if (reply.warning) warnings.push(reply.warning);
    done.add(reply.id);
  }
  const remaining = (state.pricePending ?? []).filter(item => !done.has(item.id));
  // Pilihan barang yang masih menunggu tidak boleh hilang karena owner mengisi harga lebih dulu.
  const keep = { actions: state.actions, selected: state.selected, pendingMatches: state.pendingMatches };
  const previousDraftId = state.proposalDraftId;
  state.history = [...state.history, { role: 'user' as const, content: text.slice(0, 1000) }, { role: 'assistant' as const, content: 'Harga barang baru diproses.' }].slice(-12);
  state.menuFlow = null; state.proposalDraftId = null; state.preview = null; state.pricePending = remaining;
  if (!operations.length) {
    await saveOwnerChatState(rowId, chatId, state);
    return sendTelegramMessage(chatId, 'Barang yang menunggu harga tidak ditemukan lagi di katalog.');
  }
  const batch = await createBatchDraft(chatId, ownerId, operations, labels);
  const success = [`✅ Harga barang baru diisi:${String.fromCharCode(10)}${lines.join(String.fromCharCode(10))}`, warnings.map(line => '⚠️ ' + line).join(String.fromCharCode(10)),
    remaining.length ? `Masih menunggu harga: ${remaining.map(item => item.name).join(', ')}` : ''].filter(Boolean).join(String.fromCharCode(10, 10));
  state.proposalDraftId = batch.draftId; state.preview = batch.preview;
  rememberOwnerReply(state, success);
  await saveOwnerChatState(rowId, chatId, state);
  if (previousDraftId) await cancelSupersededDraft(previousDraftId, chatId);
  if (!ownerAutoApply()) return sendTelegramLongMessage(chatId, batch.preview, ownerActionKeyboard(batch.draftId));
  await autoApplyDraft(chatId, ownerId, batch.draftId, success);
  try {
    // Penerapan batch mengosongkan keadaan percakapan; tulis ulang daftar yang masih menunggu harga.
    const fresh = await getOwnerChatState(chatId, ownerId);
    fresh.state.pricePending = remaining;
    fresh.state.actions = keep.actions; fresh.state.selected = keep.selected; fresh.state.pendingMatches = keep.pendingMatches;
    await saveOwnerChatState(fresh.rowId, chatId, fresh.state);
  } catch { /* Pelengkap. */ }
}

function fullNameOf(product: CatalogProduct) {
  return `${product.name}${product.validity && !product.name.toLowerCase().includes(product.validity.toLowerCase()) ? ` (${product.validity})` : ''}`;
}

// Kata merek di awal baris ("BY U 10 GB 5 hari" -> by, u): dipakai agar pilihan hanya memuat barang bermerek sama.
function brandWordsOf(label: string): string[] {
  const words: string[] = [];
  for (const word of label.toLocaleLowerCase('id-ID').split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
    if (/^\d+(?:gb|mb|hari)?$/.test(word) || /^(?:gb|mb|hari|hr)$/.test(word)) break;
    words.push(word);
  }
  return words;
}
const hasBrand = (product: CatalogProduct, brand: string[]) => {
  const tokens = catalogTokens([product.name, product.provider ?? '']);
  return brand.length > 0 && brand.every(word => tokens.has(word));
};

// Kandidat untuk tombol pilihan: hasil pencarian katalog biasa, dengan barang bermerek sama didahulukan (bukan tebakan).
function findCandidatesForPick(label: string, catalog: CatalogProduct[]): CatalogProduct[] {
  const terms = catalogSearchTerms(label);
  const ranked = rankCatalogProducts(catalog.map(product => ({ ...product, categoryName: product.category.name, validity: [product.validity, product.quota].filter(Boolean).join(' ') || null })), terms)
    .map(item => catalog.find(product => product.id === item.product.id)).filter((product): product is CatalogProduct => !!product);
  const brand = brandWordsOf(label);
  // Baris voucher (ada masa aktif): kartu perdana tidak ditawarkan sebagai pilihan.
  const voucherLine = /\d\s*hari\b/i.test(label);
  const sameBrand = ranked.filter(product => hasBrand(product, brand) && !(voucherLine && isStarterPack({ name: product.name, category: product.category.name })));
  // Kartu perdana ("SP ...") ikut bila merek sama; bila ada barang bermerek sama, yang lain tidak ditampilkan.
  return (sameBrand.length ? sameBrand : ranked).slice(0, 5);
}

// Menerapkan daftar "Update stok / harga / modal / margin" sekaligus: yang cocok pasti langsung diubah, sisanya dilaporkan tanpa menebak.
async function applyOwnerUpdateList(chatId: bigint, ownerId: number, rowId: string, state: OwnerChatState, list: UpdateList, text: string) {
  const catalog = await getCatalog();
  const searchable = catalog.map(product => ({ id: product.id, name: product.name, sku: product.sku, provider: product.provider,
    validity: [product.validity, product.quota].filter(Boolean).join(' ') || null, categoryName: product.category.name, stock: product.stock, locationId: product.locationId }));
  const byId = new Map(catalog.map(product => [product.id, product]));
  const aliasRows = await prisma.assistantFeedback.findMany({ where: { status: 'APPROVED', productId: { not: null } }, select: { queryKey: true, productId: true } }).catch(() => [] as Array<{ queryKey: string; productId: number | null }>);
  const targets = new Map<number, Partial<Record<UpdateKind, number>>>(), unclear: string[] = [];
  const pending: Array<{ item: UpdateItem; label: string; similar: string[] }> = [], aiNotes: string[] = [];
  const toCreate: Array<{ spec: NewProductSpec; stock: number; category: { id: number; name: string } }> = [];
  const ambiguous: Array<{ item: UpdateItem; label: string; similar: string[] }> = [];
  // Nama lengkap untuk laporan: voucher sering bernama sama dan hanya dibedakan masa aktif/kuota.
  const fullName = (product: CatalogProduct) => `${product.name}${product.validity && !product.name.toLowerCase().includes(product.validity.toLowerCase()) ? ` (${product.validity})` : ''}${product.quota && !product.name.toLowerCase().includes(product.quota.toLowerCase()) ? ` ${product.quota}` : ''}`;
  const want = (productId: number, item: UpdateItem) => {
    // Dua baris yang cocok ke barang yang sama (mis. "FELOZ" dan "BATANGAN FELOZ") tidak boleh saling menimpa.
    const existing = targets.get(productId)?.[item.kind];
    if (existing !== undefined && existing !== item.value) {
      unclear.push(`${item.label} (${shown(item)}) — sama-sama cocok ke ${byId.get(productId)?.name ?? 'barang yang sama'} dengan baris lain; hanya baris pertama yang dipakai. Kalau ini barang lain, tambahkan dulu ke katalog.`);
      return;
    }
    targets.set(productId, { ...targets.get(productId), [item.kind]: item.value });
  };
  const shown = (item: UpdateItem) => item.kind === 'stock' ? String(item.value) : formatIdr(BigInt(item.value));
  for (const item of list.items) {
    // Voucher dikelola per provider per hari: kuota dan angka lepas tidak ikut mencocokkan.
    const hasDay = /\d\s*hari\b/i.test(item.label);
    const label = hasDay ? item.label.replace(/\b\d+(?:[.,]\d+)?\s*(?:gb|mb)\b/gi, ' ').replace(/(^|\s)\d+(?:[.,]\d+)?(?=\s|$)(?!\s*hari)/gi, ' ').replace(/\s+/g, ' ').trim() : item.label;
    const inGroup = item.group ? searchable.filter(product => normalizeGroup(product.categoryName).includes(normalizeGroup(item.group!))) : [];
    // Nama persis sama menang; lalu varian voucher (provider dan hari sama) dibedakan lewat GB.
    const variant = exactNameProduct(item.label, catalog) ?? voucherVariant(item.label, catalog);
    if (variant) { want(variant.id, item); continue; }
    if (variant === null) { unclear.push(`${item.label} (${shown(item)}) — ada beberapa varian; tulis GB-nya persis seperti nama barang di katalog.`); continue; }
    // Penulisan yang pernah dipilih owner (alias disetujui) langsung dikenali.
    const aliasIds = [...new Set(aliasRows.filter(row => row.queryKey === catalogQueryKey(item.label) && row.productId !== null && byId.has(row.productId)).map(row => row.productId!))];
    if (aliasIds.length === 1) { want(aliasIds[0], item); continue; }
    let found = inGroup.length ? resolveInventoryProduct(label, inGroup) : resolveInventoryProduct(label, searchable);
    if (found.status !== 'MATCHED' && inGroup.length) found = resolveInventoryProduct(label, searchable);
    if (found.status === 'MATCHED' && found.productId && !looseUnitConflict(item.label, byId.get(found.productId)?.name ?? '')) { want(found.productId, item); continue; }
    // "ONBOLD KECIL" untuk "On Bold Kecil": sama persis bila spasi diabaikan.
    const squashed = searchable.filter(product => normalizeGroup(product.name) === normalizeGroup(label));
    if (squashed.length === 1) { want(squashed[0].id, item); continue; }
    pending.push({ item, label, similar: found.candidateProductIds.map(id => byId.get(id)).filter((product): product is CatalogProduct => !!product).slice(0, 4).map(fullName) });
  }
  // Baris yang tidak pasti diserahkan ke AI: ia hanya boleh memilih dari katalog dan hanya dipakai bila yakin.
  if (pending.length) {
    const aiLines = pending.map((entry, index) => ({ index, label: entry.item.label, group: entry.item.group }));
    const aiCatalog = catalog.map(product => ({ id: product.id, name: product.name, category: product.category.name, provider: product.provider, validity: product.validity, quota: product.quota ?? null }));
    const matched = new Map((await matchLinesWithAi(aiLines, aiCatalog)).map(match => [match.index, match.productId]));
    const knownWords = catalogTokens(catalog.flatMap(product => [product.name, product.provider ?? '', product.category.name]));
    // Untuk baris voucher, hanya voucher yang dihitung: kartu perdana "SP IM3" tidak membuat voucher IM3 dianggap sudah ada.
    const knownVoucherWords = catalogTokens(catalog.filter(product => !isStarterPack({ name: product.name, category: product.category.name }) && (product.provider || product.validity))
      .flatMap(product => [product.name, product.provider ?? '']));
    // Kategori voucher: yang dipakai barang berpenyedia + masa aktif terbanyak.
    const categories = await prisma.category.findMany({ select: { id: true, name: true } });
    const voucherCategory = (() => {
      const counts = new Map<string, number>();
      for (const product of catalog) if (product.provider && product.validity) counts.set(product.category.name, (counts.get(product.category.name) ?? 0) + 1);
      const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
      return top ? categories.find(item => item.name === top[0]) ?? null : null;
    })();
    for (const [index, entry] of pending.entries()) {
      const productId = matched.get(index);
      if (productId !== undefined && byId.has(productId)) { want(productId, entry.item); aiNotes.push(`${entry.item.label} → ${fullName(byId.get(productId)!)}`); continue; }
      // Barang yang merek/namanya belum dikenal katalog sama sekali: buat barang baru (harga ditanyakan sesudahnya).
      const spec = entry.item.kind === 'stock' && entry.item.value > 0 ? parseNewProductSpec(entry.item.label, entry.item.group) : null;
      if (spec && !brandKnown(entry.item.label, spec.voucher ? knownVoucherWords : knownWords)) {
        const category = spec.voucher ? voucherCategory ?? categories.find(item => normalizeGroup(item.name) === 'voucher') ?? null
          : spec.group ? categories.find(item => normalizeGroup(item.name) === normalizeGroup(spec.group!) || normalizeGroup(item.name).includes(normalizeGroup(spec.group!)) || normalizeGroup(spec.group!).includes(normalizeGroup(item.name))) ?? null : null;
        if (category) { toCreate.push({ spec, stock: entry.item.value, category: { id: category.id, name: category.name } }); continue; }
        unclear.push(`${entry.item.label} (${shown(entry.item)}) — barang baru, tapi kategorinya belum jelas. Tulis di bawah judul kategori, mis. “ROKOK :”.`);
        continue;
      }
      unclear.push(`${entry.item.label} (${shown(entry.item)})${entry.similar.length ? ` — pilihan: ${entry.similar.join(' | ')}` : ' — tidak ada di katalog'}`);
      if (entry.similar.length) ambiguous.push(entry);
    }
  }
  const operations: OwnerBatchOperation[] = [], labels: string[] = [], same: string[] = [], warnings: string[] = [];
  const add = async (action: OwnerAgentAction, product: CatalogProduct, label: string) => {
    const planned = await planOwnerOperations(action, product, ownerId);
    if (planned.operations.length) { operations.push(...planned.operations); labels.push(label); return true; }
    return false;
  };
  for (const [productId, wanted] of targets) {
    const product = byId.get(productId)!;
    let changed = false;
    if (wanted.stock !== undefined) changed = await add({ kind: 'propose_stock_adjustment', query: product.name, targetStock: wanted.stock, reason: 'Update stok fisik oleh owner' }, product, `stok ${product.stock} → ${wanted.stock}`) || changed;
    const newCost = wanted.costPrice !== undefined ? BigInt(wanted.costPrice) : product.costPrice;
    if (wanted.costPrice !== undefined) changed = await add({ kind: 'propose_price_update', query: product.name, field: 'costPrice', amount: String(wanted.costPrice) }, product, `modal ${formatIdr(product.costPrice)} → ${formatIdr(newCost)}`) || changed;
    // Harga jual yang ditulis langsung menang atas margin; margin dihitung dari modal (yang baru bila ikut diubah).
    let newSell: bigint | null = wanted.sellPrice !== undefined ? BigInt(wanted.sellPrice) : null;
    if (newSell === null && wanted.margin !== undefined) {
      if (newCost <= 0n) warnings.push(`${product.name}: margin belum bisa dihitung karena modalnya belum tercatat. Isi dulu lewat "Update modal".`);
      else newSell = newCost + BigInt(wanted.margin);
    } else if (newSell !== null && wanted.margin !== undefined) warnings.push(`${product.name}: harga jual dan margin sama-sama ditulis; saya pakai harga jualnya.`);
    if (newSell !== null) {
      const margin = newCost > 0n ? ` (margin ${formatIdr(newSell - newCost)})` : '';
      if (newCost > 0n && newSell < newCost) warnings.push(`${product.name}: harga jual ${formatIdr(newSell)} di bawah modal ${formatIdr(newCost)}.`);
      changed = await add({ kind: 'propose_price_update', query: product.name, field: 'sellPrice', amount: newSell.toString() }, product, `harga jual ${formatIdr(product.sellPrice)} → ${formatIdr(newSell)}${margin}`) || changed;
    }
    if (!changed) same.push(product.name);
  }
  // Barang yang memang belum ada: dibuat langsung (harga Rp 0), lalu modal + harga jual ditanyakan.
  const createdProducts: PendingPrice[] = [], createdNotes: string[] = [];
  for (const made of toCreate) {
    try {
      const duplicate = await prisma.product.findFirst({ where: { categoryId: made.category.id, name: { equals: made.spec.name, mode: 'insensitive' } }, select: { id: true } });
      if (duplicate) { unclear.push(`${made.spec.name} (${made.stock}) — namanya sudah dipakai barang lain (mungkin nonaktif); cek lewat “cek ${made.spec.name}”.`); continue; }
      const product = await prisma.product.create({ data: { name: made.spec.name, categoryId: made.category.id, provider: made.spec.provider, validity: made.spec.validity,
        costPrice: 0n, sellPrice: 0n, stock: made.stock, minStock: 3 }, select: { id: true } });
      await prisma.inventoryMovement.create({ data: { productId: product.id, type: 'IN', qty: made.stock, costAtTime: 0n, note: 'Stok awal produk baru dari Update stok Telegram owner ' + ownerId, userId: null } });
      if (made.spec.quota) await saveQuotas([{ productId: product.id, quota: made.spec.quota }]);
      createdProducts.push({ id: product.id, name: made.spec.name });
      createdNotes.push(`${made.spec.name}${made.spec.quota ? ` (${made.spec.quota})` : ''} · ${made.category.name} · stok ${made.stock}`);
    } catch { unclear.push(`${made.spec.name} (${made.stock}) — gagal dibuat; coba lagi.`); }
  }
  const notes = [
    createdNotes.length ? `🆕 Barang baru dibuat (harga masih Rp 0, bisa dihapus dengan “hapus <nama>”):\n${createdNotes.map(line => '• ' + line).join('\n')}` : '',
    warnings.length ? warnings.map(line => '⚠️ ' + line).join('\n') : '',
    aiNotes.length ? `🤖 Dicocokkan AI (periksa; bisa dibatalkan):\n${aiNotes.map(line => '• ' + line).join('\n')}` : '',
    same.length ? `Sudah sesuai, tidak diubah: ${same.join(', ')}` : '',
    unclear.length ? `⚠️ Belum diubah karena nama kurang jelas atau barangnya belum ada:\n${unclear.map(line => '• ' + line).join('\n')}\nKalau barangnya sudah ada, tulis lebih lengkap (mis. tambahkan kuota: “Telkomsel 5 hari 7gb : 28”). Kalau belum ada, tambahkan dulu, mis.: “tambah produk IM3 4GB 3 hari harga 15rb modal 13rb stok 3”.` : '',
    list.invalid.length ? `⚠️ Belum diubah karena angkanya kurang jelas (tulis lengkap, mis. 15rb atau 15.000): ${list.invalid.join(', ')}` : '',
    list.skipped.length ? `Dilewati (angka kosong): ${list.skipped.join(', ')}` : '',
  ].filter(Boolean).join('\n\n');
  const previousDraftId = state.proposalDraftId;
  state.history = [...state.history, { role: 'user' as const, content: text.slice(0, 1000) }, { role: 'assistant' as const, content: 'Daftar update diproses.' }].slice(-12);
  state.actions = []; state.selected = []; state.pendingMatches = []; state.menuFlow = null; state.proposalDraftId = null; state.preview = null;
  // Tindak lanjut setelah balasan terkirim: simpan pertanyaan harga + pilihan barang, lalu kirim pertanyaannya.
  const followUps = async () => {
    const actions: OwnerAgentAction[] = [], matches: OwnerChatState['pendingMatches'] = [];
    for (const entry of ambiguous) {
      const item = entry.item;
      const action: OwnerAgentAction = item.kind === 'stock' ? { kind: 'propose_stock_adjustment', query: item.label, targetStock: item.value, reason: null }
        : { kind: 'propose_price_update', query: item.label, field: item.kind, amount: String(item.value) };
      const candidates = findCandidatesForPick(item.label, catalog);
      if (!candidates.length) continue;
      matches.push({ actionIndex: actions.length, query: item.label, candidateIds: candidates.map(product => product.id) });
      actions.push(action);
    }
    if (!actions.length && !createdProducts.length) return;
    try {
      const fresh = await getOwnerChatState(chatId, ownerId);
      fresh.state.actions = actions; fresh.state.selected = []; fresh.state.pendingMatches = matches;
      fresh.state.pricePending = [...(fresh.state.pricePending ?? []).filter(old => !createdProducts.some(made => made.id === old.id)), ...createdProducts].slice(-40);
      await saveOwnerChatState(fresh.rowId, chatId, fresh.state);
    } catch { /* Pertanyaan tindak lanjut hanya pelengkap; perubahan utama sudah tersimpan. */ }
    if (createdProducts.length) {
      await sendTelegramMessage(chatId, `Barang baru tadi belum punya harga. Berapa modal dan harga jualnya?\n${createdProducts.map(item => '• ' + item.name).join('\n')}\n\nBalas satu baris untuk semuanya, mis.: modal 13rb jual 15rb\nAtau per barang:\n${createdProducts.slice(0, 3).map(item => `${item.name} : 13rb 15rb`).join('\n')}\n(urutan: modal lalu jual)`);
    }
    for (const [index, pick] of matches.entries()) {
      const products = catalog.filter(product => pick.candidateIds.includes(product.id));
      const first = products[0];
      await sendTelegramMessage(chatId, `Maksud “${pick.query}” yang mana? Pilih barang di katalog supaya perubahannya diterapkan dan pilihanmu saya ingat untuk lain kali.${first && hasBrand(first, brandWordsOf(pick.query)) ? `\nKalau nama di katalog yang perlu diganti, kirim: Ganti ${first.name} jadi ${pick.query}` : ''}`,
        agentCandidateKeyboard(ownerId, index, products));
    }
  };
  if (!operations.length) {
    const reply = [targets.size ? 'Tidak ada yang perlu diubah; semuanya sudah sesuai.' : 'Belum ada yang bisa saya ubah dari daftar itu.', notes].filter(Boolean).join('\n\n');
    rememberOwnerReply(state, reply);
    await saveOwnerChatState(rowId, chatId, state);
    if (previousDraftId) await cancelSupersededDraft(previousDraftId, chatId);
    await sendTelegramLongMessage(chatId, reply);
    return followUps();
  }
  const batch = await createBatchDraft(chatId, ownerId, operations, labels);
  const changed = operations.map((operation, index) => `• ${isProductCreate(operation) ? operation.name : fullName(byId.get(operation.productId) ?? ({ name: operation.productName } as CatalogProduct))}: ${labels[index]}`).join('\n');
  const success = [`✅ Diperbarui (${operations.length} perubahan):\n${changed}`, notes].filter(Boolean).join('\n\n');
  // Penerapan batch memeriksa bahwa draf ini adalah usulan aktif percakapan, jadi harus dicatat dulu (juga saat jalan-otomatis).
  state.proposalDraftId = batch.draftId; state.preview = batch.preview;
  rememberOwnerReply(state, success);
  try { await saveOwnerChatState(rowId, chatId, state); }
  catch (error) { await cancelSupersededDraft(batch.draftId, chatId); throw error; }
  if (previousDraftId) await cancelSupersededDraft(previousDraftId, chatId);
  if (ownerAutoApply()) { await autoApplyDraft(chatId, ownerId, batch.draftId, success); return followUps(); }
  await sendTelegramLongMessage(chatId, [batch.preview, notes].filter(Boolean).join('\n\n'), ownerActionKeyboard(batch.draftId));
  return followUps();
}

// "harga charger vivo?" / "foto charger vivo" dari owner. Hanya dijawab di sini bila ada barang berfoto yang cocok persis;
// pesan yang mengubah data (ada nominal atau kata ubah) tetap diproses asisten biasa.
async function answerOwnerPhotoSearch(chatId: bigint, text: string): Promise<boolean> {
  if (/\b(?:jadi|ubah|ganti|set|update|tambah(?:kan)?|kurangi|hapus|pindah|modal|naik|turun|laku|terjual)\b|\d+\s*(?:rb|ribu|k|jt|juta)\b|\d{4,}/i.test(text)) return false;
  const query = quickCatalogQuery(text);
  if (!query) return false;
  const matches = (await getCatalog()).filter(product => strictProductMatch(query, product));
  if (!matches.length) return false;
  const photos = await loadPhotos(matches.map(product => product.id));
  const shown = matches.filter(product => photos.has(product.id));
  if (!shown.length) return false;
  const line = (product: CatalogProduct) => `${product.name}\nHarga jual: ${formatIdr(product.sellPrice)}\nModal: ${formatIdr(product.costPrice)}\nStok: ${product.stock}`;
  const failed = await sendProductPhotos(chatId, shown.slice(0, 5), line);
  const others = [...failed, ...shown.slice(5), ...matches.filter(product => !photos.has(product.id))];
  if (others.length) await sendTelegramMessage(chatId, 'Juga cocok:\n' + others.slice(0, 15).map(product => `• ${product.name} — ${formatIdr(product.sellPrice)}${isUncounted(product.name) ? '' : ` · stok ${product.stock}`}`).join('\n'));
  return true;
}

export async function handleOwnerMessage(message: OwnerMessage, ownerId: number) {
  const chatId = BigInt(message.chat.id);
  if (!message.from || !telegramOwnerAuthorized(message.from.id) || message.from.id !== ownerId ||
      message.chat.type !== 'private' || message.chat.id !== ownerId) {
    return sendTelegramMessage(chatId, 'Asisten administrasi hanya tersedia untuk owner yang telah diotorisasi.');
  }
  const text = message.text?.trim() ?? '';
  if (!text) return sendTelegramMessage(chatId, 'Kirim pertanyaan atau perintah dalam bentuk teks.');
  const command = /^\/([a-z]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
  if (command?.[1].toLowerCase() === 'menu' || command?.[1].toLowerCase() === 'fitur') return showOwnerHome(chatId, ownerId);
  if (command?.[1].toLowerCase() === 'start' || command?.[1].toLowerCase() === 'help') {
    return sendTelegramMessage(chatId, 'Hai, saya asisten owner R-CELL. Buka /menu untuk memilih fitur. Anda juga bisa bertanya dengan kata-kata sendiri. ' + (ownerAutoApply() ? 'Perubahan langsung saya jalankan dan bisa dibatalkan lewat tombol ↩️ Batalkan (60 menit); hapus barang dan ubah saldo tetap meminta konfirmasi.' : 'Setiap perubahan menunggu konfirmasi sebelum diterapkan.') + ' /whoami menampilkan ID Telegram Anda.', ownerMenuKeyboard());
  }
  const startedAt = Date.now();
  try {
    if (/^(?:(?:tolong\s+)?batal(?:kan)?\s+(?:yang\s+)?(?:tadi|terakhir|barusan)|undo|kembalikan\s+(?:yang\s+)?(?:tadi|terakhir|barusan))\s*[.!]*$/i.test(text)) return undoLastChange(chatId, ownerId);
    if (isCombinedBalanceQuestion(text)) return sendTelegramMessage(chatId, await showCombinedBalance());
    // "Barang baru:" satu barang per baris dibuat langsung, tanpa AI, supaya nama dan GB-nya persis.
    if (isNewProductList(text)) return await handleNewProductList(chatId, ownerId, text);
    // Hanya pelengkap: bila gagal, pesan tetap diproses asisten seperti biasa.
    if (await answerOwnerPhotoSearch(chatId, text).catch(() => false)) return;
    const { rowId, state } = await getOwnerChatState(chatId, ownerId);
    const claimed = await prisma.telegramDraft.updateMany({ where: { id: rowId, kind: 'OWNER_CONVERSATION', status: 'PENDING', expiresAt: { gt: new Date() } }, data: { status: 'PROCESSING' } });
    if (claimed.count !== 1) return sendTelegramMessage(chatId, 'Saya sedang menyusun pesan sebelumnya. Tunggu sebentar lalu kirim lagi; belum ada perubahan yang diterapkan.');
    try {
      if (command?.[1].toLowerCase() === 'batal') {
        if (state.proposalDraftId) await prisma.telegramDraft.updateMany({ where: { id: state.proposalDraftId, chatId, kind: { in: ['OWNER_OPERATION', 'OWNER_ASSISTANT_ACTION'] }, status: 'PENDING' }, data: { status: 'CANCELLED' } });
        state.actions = []; state.selected = []; state.pendingMatches = []; state.proposalDraftId = null; state.preview = null; state.menuFlow = null;
        state.history = [...state.history, { role: 'user' as const, content: text }, { role: 'assistant' as const, content: 'Rencana dibatalkan.' }].slice(-12);
        await saveOwnerChatState(rowId, chatId, state);
        return sendTelegramMessage(chatId, 'Rencana dibatalkan. Data RMCS tidak berubah.');
      }
      const priorActions = state.actions;
      // Only pass actions back as an active draft while a real, unexpired confirmation draft exists.
      // Clarification context remains available in the saved conversation history.
      const activeDraft = state.proposalDraftId
        ? await prisma.telegramDraft.findUnique({ where: { id: state.proposalDraftId } }) : null;
      const hasActiveProposal = ['OWNER_OPERATION', 'OWNER_ASSISTANT_ACTION'].includes(activeDraft?.kind ?? '') && activeDraft?.status === 'PENDING' && activeDraft.expiresAt > new Date();
      const lastAssistantMessage = state.history.at(-1)?.role === 'assistant' ? state.history.at(-1)?.content ?? '' : '';
      const awaitingBalanceClarification = !state.proposalDraftId &&
        state.actions.some(action => action.kind === 'propose_business_action' && action.action === 'balance_update') &&
        /saldo|cash|kas|elektronik|akun|pecah|pisah|nominal/i.test(lastAssistantMessage);
      const currentProposal = hasActiveProposal || awaitingBalanceClarification ? state.actions : [];
      const pendingTotalBalance = currentProposal.find((action): action is Extract<OwnerAgentAction, { kind: 'propose_business_action' }> => action.kind === 'propose_business_action' && action.action === 'balance_update');
      const aggregateBalanceFollowUp = /dianggap\s+satu|satu\s+(?:aja|saja)|jangan\s+(?:dibeda|dipisah|dipecah)|gabung(?:an)?|pecah.+terserah|terserah/i.test(text)
        && !/\d/.test(text);
      if (pendingTotalBalance && aggregateBalanceFollowUp) {
        state.actions = [pendingTotalBalance];
        state.selected = [];
        state.pendingMatches = [];
        const followUpReply = 'Siap, saya pertahankan sebagai satu saldo gabungan kas + elektronik. Tidak perlu memilih akun atau membagi nominal.';
        state.history = [...state.history, { role: 'user' as const, content: text }, { role: 'assistant' as const, content: followUpReply }].slice(-12);
        return await renderOwnerActions(chatId, ownerId, rowId, state, followUpReply, priorActions);
      }
      // Daftar yang diawali "Update stok / harga / modal / margin" (atau stok setelah menu Koreksi stok) diproses langsung tanpa AI.
      // Balasan modal + harga jual untuk barang baru yang tadi dibuat dari Update stok.
      if (state.pricePending?.length) {
        const priceReplies = parsePriceReply(text, state.pricePending);
        if (priceReplies) return await applyOwnerPriceReplies(chatId, ownerId, rowId, state, priceReplies, text);
      }
      const updateList = parseUpdateList(text, { lenient: state.menuFlow === 'stock_adjust' });
      if (updateList) return await applyOwnerUpdateList(chatId, ownerId, rowId, state, updateList, text);
      const memories = await prisma.assistantMemory.findMany({ where: { active: true }, orderBy: { id: 'desc' }, take: 30, select: { kind: true, term: true, content: true } });
      const memoryContext = memories.map(memory => JSON.stringify({ kind: memory.kind, term: memory.term, content: memory.content })).join(' ');
      // Daftar voucher per provider yang teratur dibaca langsung tanpa AI (cepat dan pasti); sisanya ditafsirkan AI.
      const quickLists = parseProviderLists(text);
      const quickOnly = quickLists ? null : parseOnlyStatement(text);
      const quickDelete = quickLists || quickOnly ? null : parseDeleteStatement(text);
      const quickEdit = quickLists || quickOnly || quickDelete ? null : parseEditStatements(text);
      const turn: Awaited<ReturnType<typeof interpretOwnerTurn>> = quickEdit
        ? { reply: 'Siap, langsung saya ubah.', clarification: null, actions: quickEdit.map(edit => edit.kind === 'rename'
            ? { kind: 'propose_business_action' as const, action: 'catalog_update' as const, data: { productName: edit.from, name: edit.to } }
            : { kind: 'propose_business_action' as const, action: 'catalog_sync' as const, data: { items: [{ name: edit.name, [edit.field]: edit.amount }] } }) }
        : quickDelete
        ? { reply: 'Siap, langsung saya hapus.', clarification: null, actions: quickDelete.category
            ? [{ kind: 'propose_business_action' as const, action: 'catalog_sync' as const, data: { category: quickDelete.category, items: [], missing: 'retire' } }]
            : quickDelete.names.map(name => ({ kind: 'propose_business_action' as const, action: 'catalog_delete' as const, data: { productName: name } })) }
        : quickOnly
        ? { reply: 'Siap, kategori itu saya rapikan.', clarification: null, actions: [{ kind: 'propose_business_action' as const, action: 'catalog_sync' as const,
            data: { category: quickOnly.category, items: quickOnly.items, missing: 'retire' } }] }
        : quickLists
        ? { reply: 'Siap, langsung saya jalankan.', clarification: null, actions: quickLists.map(list => ({ kind: 'propose_business_action' as const, action: 'provider_sync' as const,
            data: { provider: list.provider, packages: list.packages, ...(list.replaceAll ? { missing: 'retire' } : {}) } })) }
        : await interpretWithRetry({ text, history: state.history, currentActions: currentProposal, memoryContext,
          apiKey: process.env.DEEPSEEK_API_KEY, model: process.env.DEEPSEEK_MODEL });
      const ownerEvidence = [...state.history.filter(message => message.role === 'user').map(message => message.content), text]
        .join(' ').toLocaleLowerCase('id-ID').replace(/\s+/g, ' ');
      const validatedActions = turn.actions.map(action => action.kind === 'propose_stock_adjustment' && action.reason &&
        !ownerEvidence.includes(action.reason.toLocaleLowerCase('id-ID').replace(/\s+/g, ' ')) ? { ...action, reason: null } : action);
      state.actions = turn.clarification && !validatedActions.some(action => action.kind === 'request_clarification')
        ? [...validatedActions, { kind: 'request_clarification', question: turn.clarification }] : validatedActions;
      state.selected = state.selected.filter(item => queryForAction(state.actions[item.actionIndex]) === item.query);
      const reply = uniqueMessages([turn.reply, turn.clarification]);
      const hasBalanceAction = state.actions.some(action => action.kind === 'propose_business_action' && action.action === 'balance_update');
      const historyReply = state.actions.length && !hasBalanceAction ? (ownerAutoApply() ? 'Saya sudah menjalankan permintaan.' : 'Saya sudah meninjau permintaan. Rencana perubahan hanya akan diterapkan setelah tombol konfirmasi ditekan.') : reply;
      state.history = [...state.history, { role: 'user' as const, content: text }, { role: 'assistant' as const, content: historyReply }].slice(-12);
      return await renderOwnerActions(chatId, ownerId, rowId, state, reply, priorActions);
    } catch (error) {
      if (!(error instanceof OwnerAgentUnavailable) && !(error instanceof OwnerAssistantDatabaseError)) {
        logOwnerDiagnostic('owner_action_processing', 'operation_error', startedAt);
      }
      try {
        await prisma.telegramDraft.updateMany({ where: { id: rowId, kind: 'OWNER_CONVERSATION', status: 'PROCESSING' },
          data: { status: 'PENDING' } });
      } catch {
        console.error(JSON.stringify({ event: 'owner_assistant_failure', stage: 'conversation_recovery', category: 'state_release_error' }));
      }
      const unavailable = error instanceof OwnerAgentUnavailable;
      return await sendTelegramMessage(chatId, unavailable
        ? 'Maaf, asisten AI sedang mengalami gangguan sementara. Rencana sebelumnya tetap tersimpan dan belum ada perubahan usaha yang diterapkan. Coba lagi sebentar.'
        : 'Maaf, saya belum berhasil memeriksa permintaan itu. Rencana sebelumnya tetap tersimpan dan belum ada perubahan usaha yang diterapkan. Coba kirim ulang sebentar lagi.');
    }
  } catch (error) {
    if (!(error instanceof OwnerAssistantDatabaseError)) logOwnerDiagnostic('conversation_state_read', 'state_access_error', startedAt);
    return sendTelegramMessage(chatId, 'Maaf, saya belum bisa memeriksa data toko sekarang. Tidak ada perubahan yang diterapkan; coba lagi sebentar.');
  }
}


type GroupAssistantState = { version: 1; history: OwnerChatMessage[]; lastReply?: string; processedUpdateIds?: string[] };
type GroupReadAction = Extract<OwnerAgentAction, { kind: 'search_products' | 'get_product_details' | 'get_inventory' | 'get_low_stock' }>;
function isGroupReadAction(action: OwnerAgentAction): action is GroupReadAction {
  return action.kind === 'search_products' || action.kind === 'get_product_details' || action.kind === 'get_inventory' || action.kind === 'get_low_stock';
}
const GROUP_ASSISTANT_TTL = 7 * 24 * 60 * 60_000;
function groupAssistantId(chatId: bigint, identityId: string) { return `group-assistant-${chatId}-${identityId}`; }
function groupProductLine(product: CatalogProduct) {
  return `• ${product.name}${product.sku ? ` · SKU ${product.sku}` : ''} · ${product.category.name}${product.provider ? ` · ${product.provider}` : ''}${product.validity ? ` · ${product.validity}` : ''}${product.quota ? ` · kuota ${product.quota}` : ''} ${isUncounted(product.name) ? '' : ` · stok ${product.stock} unit`} · harga jual ${formatIdr(product.sellPrice)}${product.location?.name ? ` · ${product.location.name}` : ''}`;
}

// Keterangan foto di grup: tanpa harga modal.
function groupPhotoCaption(product: CatalogProduct) {
  return `${product.name}${product.quota ? ` (kuota ${product.quota})` : ''}\nHarga: ${formatIdr(product.sellPrice)}${isUncounted(product.name) ? '' : product.stock > 0 ? `\nStok: ${product.stock}` : '\nStok HABIS'}${product.location?.name ? `\nLokasi: ${product.location.name}` : ''}`;
}

export const groupTextLine = (product: CatalogProduct) => `• ${product.name}${product.quota ? ` (kuota ${product.quota})` : ''} — ${formatIdr(product.sellPrice)}${isUncounted(product.name) ? '' : product.stock > 0 ? ` · stok ${product.stock}` : ' · HABIS'}${product.location?.name ? ` · Lokasi: ${product.location.name}` : ''}`;

// Kalimat pembuka + barang yang dimaksud. Foto dikirim untuk yang punya foto, sisanya sebagai teks.
function itemAnswer(found: ItemQuestion, catalog: CatalogProduct[]): { intro: string; products: CatalogProduct[] } {
  const pick = (ids: number[]) => ids.flatMap(id => catalog.filter(product => product.id === id));
  const named = found.wanted ? ` “${found.wanted}”` : '';
  const sure = pick(found.sure), maybe = pick(found.maybe), similar = pick(found.similar);
  if (sure.length) {
    const products = [...sure, ...maybe].slice(0, 5);
    return { intro: sure.every(product => product.stock <= 0 && !isUncounted(product.name)) ? 'Barangnya ada di katalog, tapi stoknya habis:' : sure.length === 1 && !maybe.length ? 'Ada, ini barangnya:' : 'Ada, ini pilihannya:', products };
  }
  if (maybe.length) return { intro: `Mungkin ini yang dimaksud${named}? Cek dulu ya:`, products: [...maybe, ...similar].slice(0, 5) };
  if (similar.length) return { intro: `Yang persis${named} belum ada. Yang mirip (tipe/ukurannya beda):`, products: similar };
  return { intro: found.wanted ? `Belum ada${named} di katalog.` : 'Barang yang mana? Sebut nama atau cirinya, misalnya “ada charger type C?”.', products: [] };
}

async function sendItemAnswer(chatId: bigint, intro: string, products: CatalogProduct[]) {
  let introduced = false;
  const rest = await sendProductPhotos(chatId, products, product => {
    const caption = (introduced || !intro ? '' : intro + '\n\n') + groupPhotoCaption(product);
    introduced = true;
    return caption;
  });
  if (rest.length === products.length) return sendTelegramMessage(chatId, [intro, rest.map(groupTextLine).join('\n')].filter(Boolean).join('\n'));
  if (rest.length) return sendTelegramMessage(chatId, rest.map(groupTextLine).join('\n'));
}

/** Read-only group assistant; catalog changes and financial reports remain owner-only. */
export async function handleGroupAssistantMessage(input: { chatId: bigint; identityId: string; text: string; updateId: string; implicit?: boolean }) {
  const id = groupAssistantId(input.chatId, input.identityId), now = new Date();
  const initial: GroupAssistantState = { version: 1, history: [], processedUpdateIds: [] };
  let existing = await prisma.telegramDraft.findUnique({ where: { id } });
  if (!existing) {
    try {
      existing = await prisma.telegramDraft.create({ data: { id, chatId: input.chatId, telegramIdentityId: input.identityId,
        kind: 'GROUP_ASSISTANT', payload: initial as object, status: 'PENDING', expiresAt: new Date(Date.now() + GROUP_ASSISTANT_TTL) } });
    } catch (error) { if ((error as { code?: string }).code !== 'P2002') throw error; }
  }
  let claimed = await prisma.telegramDraft.updateMany({ where: { id, chatId: input.chatId, kind: 'GROUP_ASSISTANT', status: 'PENDING' },
    data: { status: 'PROCESSING' } });
  // Proses yang mati di tengah jalan tidak boleh mengunci karyawan selamanya: ambil alih kunci yang lebih tua dari 2 menit.
  if (claimed.count !== 1) claimed = await prisma.telegramDraft.updateMany({ where: { id, chatId: input.chatId, kind: 'GROUP_ASSISTANT', status: 'PROCESSING', updatedAt: { lt: new Date(Date.now() - 120_000) } },
    data: { status: 'PROCESSING' } });
  if (claimed.count !== 1) return sendTelegramMessage(input.chatId, 'Saya sedang memeriksa pertanyaan sebelumnya. Coba kirim lagi sebentar.');
  const claimedRow = await prisma.telegramDraft.findUnique({ where: { id } });
  const payload = claimedRow?.payload;
  const state: GroupAssistantState = claimedRow?.expiresAt && claimedRow.expiresAt > now && payload && typeof payload === 'object' &&
    (payload as GroupAssistantState).version === 1 && Array.isArray((payload as GroupAssistantState).history)
      ? { ...initial, ...(payload as GroupAssistantState), history: (payload as GroupAssistantState).history.slice(-12),
          processedUpdateIds: Array.isArray((payload as GroupAssistantState).processedUpdateIds) ? (payload as GroupAssistantState).processedUpdateIds!.slice(-80) : [] }
      : initial;
  if (state.processedUpdateIds?.includes(input.updateId)) {
    await prisma.telegramDraft.update({ where: { id }, data: { status: 'PENDING' } });
    return;
  }
  try {
    // Urutan: nama cocok persis dijawab langsung; selain itu AI memahami maksud pertanyaan; pencocokan longgar jadi cadangan.
    const quickQuery = quickCatalogQuery(input.text);
    if (quickQuery || looksLikeCatalogQuestion(input.text)) {
      const catalog = await getCatalog();
      const answer = async (intro: string, products: CatalogProduct[]) => {
        const response = [intro, ...products.map(groupTextLine)].filter(Boolean).join('\n');
        state.history = [...state.history, { role: 'user' as const, content: input.text.slice(0, 1000) }, { role: 'assistant' as const, content: response.slice(0, 1200) }].slice(-12);
        state.lastReply = response;
        state.processedUpdateIds = [...(state.processedUpdateIds ?? []), input.updateId].slice(-80);
        await prisma.telegramDraft.update({ where: { id }, data: { payload: state as object, status: 'PENDING', expiresAt: new Date(Date.now() + GROUP_ASSISTANT_TTL) } });
        return sendItemAnswer(input.chatId, intro, products);
      };
      const exact = quickQuery ? catalog.filter(product => strictProductMatch(quickQuery, product)) : [];
      if (exact.length >= 1 && exact.length <= 5) return await answer('', exact);
      // Daftar umum ("stok apa yang menipis?") tetap ditangani asisten biasa.
      const understood = /\b(?:menipis|habis|semua|daftar)\b/i.test(input.text) ? null : await interpretItemQuestion({ text: input.text, history: state.history,
        products: catalog.map(product => ({ id: product.id, name: product.name, categoryName: product.category.name, provider: product.provider, validity: product.validity })),
        apiKey: process.env.DEEPSEEK_API_KEY, model: process.env.DEEPSEEK_MODEL });
      if (understood?.asking) {
        const reply = itemAnswer(understood, catalog);
        return await answer(reply.intro, reply.products);
      }
      if (understood && input.implicit) {
        await prisma.telegramDraft.update({ where: { id }, data: { status: 'PENDING' } });
        return;
      }
      if (!understood && quickQuery) {
        const loose = await findProductCandidates(quickQuery, catalog);
        if (loose.length >= 1 && loose.length <= 5) return await answer('', loose);
      }
    }
    const turn = await interpretOwnerTurn({ text: input.text, history: state.history, currentActions: [],
      apiKey: process.env.DEEPSEEK_API_KEY, model: process.env.DEEPSEEK_MODEL });
    // Pertanyaan tanpa tag bot: bila ternyata bukan soal harga/stok barang, diam saja agar obrolan grup tidak terganggu.
    if (input.implicit && (!turn.actions.length || turn.actions.some(action => !isGroupReadAction(action)))) {
      await prisma.telegramDraft.update({ where: { id }, data: { status: 'PENDING' } });
      return;
    }
    let reply = '';
    const found = new Map<number, CatalogProduct>();
    if (turn.actions.some(action => !isGroupReadAction(action))) {
      reply = 'Di grup saya hanya bisa membantu cek informasi barang. Untuk menambah atau mengubah katalog, harga, dan stok, minta owner melakukannya lewat chat pribadi. Untuk mencatat penjualan atau rekap shift, kirim /rekap lalu tulis barangnya.';
    } else if (turn.clarification) {
      reply = turn.clarification;
    } else if (!turn.actions.length) {
      reply = 'Saya bisa bantu cek harga dan stok barang di grup. Untuk menambah atau mengubah produk, stok, harga, atau lokasi, minta owner lewat chat pribadi. Untuk mencatat penjualan atau rekap shift, kirim /rekap lalu tulis barangnya.';
    } else {
      const catalog = await getCatalog();
      const evidence: string[] = [];
      for (const action of turn.actions.filter(isGroupReadAction)) {
        if (action.kind === 'get_low_stock') {
          const low = catalog.filter(product => product.stock <= product.minStock && !isUncounted(product.name)).slice(0, 15);
          evidence.push(low.length ? 'Barang yang perlu diperhatikan: ' + low.map(product => `${product.name}: ${product.stock} unit (batas ${product.minStock})`).join('; ')
            : 'Tidak ada barang yang berada pada atau di bawah batas stok minimum.');
          continue;
        }
        const query = action.query;
        if (!query) { evidence.push('Sebutkan nama barang yang ingin dicek stoknya.'); continue; }
        const matches = await findProductCandidates(query, catalog);
        if (!matches.length) { evidence.push(`Saya belum menemukan barang “${query}” di katalog RMCS.`); continue; }
        if (matches.length > 1 && action.kind !== 'search_products') {
          evidence.push(`Ada beberapa barang yang cocok dengan “${query}”: ${matches.slice(0, 5).map(groupProductLine).join(' | ')}. Sebutkan nama atau variannya supaya saya bisa memastikan.`);
          continue;
        }
        for (const product of matches.slice(0, 5)) found.set(product.id, product);
        evidence.push((action.kind === 'search_products' ? 'Hasil pencarian: ' : 'Data barang: ') + matches.slice(0, 5).map(groupProductLine).join('\n'));
      }
      reply = await composeOwnerReply({ text: input.text, history: state.history, evidence,
        apiKey: process.env.DEEPSEEK_API_KEY, model: process.env.DEEPSEEK_MODEL }) ?? evidence.join('\n');
    }
    const response = reply.slice(0, 3500);
    const nextHistory: OwnerChatMessage[] = [...state.history, { role: 'user', content: input.text.slice(0, 1000) },
      { role: 'assistant', content: response.slice(0, 1200) }];
    state.history = nextHistory.slice(-12);
    state.lastReply = response;
    state.processedUpdateIds = [...(state.processedUpdateIds ?? []), input.updateId].slice(-80);
    await prisma.telegramDraft.update({ where: { id }, data: { payload: state as object, status: 'PENDING', expiresAt: new Date(Date.now() + GROUP_ASSISTANT_TTL) } });
    const sentReply = await sendTelegramMessage(input.chatId, response);
    if (found.size) await sendProductPhotos(input.chatId, [...found.values()], groupPhotoCaption);
    return sentReply;
  } catch (error) {
    await prisma.telegramDraft.updateMany({ where: { id, kind: 'GROUP_ASSISTANT', status: 'PROCESSING' },
      data: { status: 'PENDING', expiresAt: new Date(Date.now() + GROUP_ASSISTANT_TTL) } });
    if (error instanceof OwnerAgentUnavailable) return input.implicit ? undefined : sendTelegramMessage(input.chatId, 'Maaf, saya belum berhasil memahami pertanyaan itu. Coba sebutkan nama barang dan apakah ingin cek harga atau stok.');
    throw error;
  }
}



