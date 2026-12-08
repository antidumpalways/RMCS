// search_products: pencocokan deterministik yang sama dengan bot (nama persis, varian GB, alias yang disetujui owner,
// pencocokan ketat, lalu kemiripan). Tidak memakai model apa pun.
import { catalogQueryKey, catalogSearchTerms, rankCatalogProducts } from '@/lib/catalog-search';
import type { SearchInput } from '@/lib/integrations/rcell/contracts';
import { RcellError } from '@/lib/integrations/rcell/errors';
import { rupiah, type ReadResult, type ReadTx } from '@/lib/integrations/rcell/read-context';
import { strictProductMatch } from '@/lib/telegram/product-match';
import { exactNameProduct, voucherVariant } from '@/lib/telegram/variant-guard';

const CATALOG_CAP = 3000;
type Match = 'id' | 'sku' | 'exact' | 'alias' | 'candidate';

export async function searchProducts(tx: ReadTx, input: SearchInput): Promise<ReadResult> {
  const include = new Set(input.include ?? []), limit = input.limit_per_query ?? 5;
  const rows = await tx.product.findMany({ take: CATALOG_CAP + 1, orderBy: { id: 'asc' },
    select: { id: true, name: true, sku: true, provider: true, validity: true, stock: true, minStock: true, sellPrice: true, costPrice: true, updatedAt: true,
      categoryId: true, category: { select: { name: true } }, location: { select: { name: true } } } });
  if (rows.length > CATALOG_CAP) throw new RcellError('RESULT_TOO_LARGE', 'Katalog melebihi batas pencarian.');
  const [quotas, aliases] = await Promise.all([
    tx.productQuota.findMany({ select: { productId: true, quota: true } }),
    tx.assistantFeedback.findMany({ where: { status: 'APPROVED', productId: { not: null } }, select: { queryKey: true, productId: true } }),
  ]);
  const quotaById = new Map(quotas.map(row => [row.productId, row.quota]));
  const catalog = rows.map(row => ({ ...row, quota: quotaById.get(row.id) ?? null, categoryName: row.category.name }));
  const same = (value: string | null, wanted: string) => (value ?? '').toLocaleLowerCase('id-ID').replace(/\s+/g, '') === wanted.toLocaleLowerCase('id-ID').replace(/\s+/g, '');

  const results = input.queries.map(query => {
    const pool = catalog.filter(product => (!query.provider || same(product.provider, query.provider)) && (!query.validity || same(product.validity, query.validity)) &&
      (!query.quota || same(product.quota, query.quota)) && (!query.category_id || product.categoryId === query.category_id));
    let matches: Array<{ product: (typeof catalog)[number]; match: Match }> = [];
    const pick = (list: typeof catalog, match: Match) => list.map(product => ({ product, match }));
    if (query.product_id) matches = pick(pool.filter(product => product.id === query.product_id), 'id');
    else if (query.sku) matches = pick(pool.filter(product => product.sku && same(product.sku, query.sku!)), 'sku');
    else if (query.query) {
      const exact = exactNameProduct(query.query, pool) ?? voucherVariant(query.query, pool);
      const aliasIds = new Set(aliases.filter(row => row.queryKey === catalogQueryKey(query.query!)).map(row => row.productId));
      const aliased = pool.filter(product => aliasIds.has(product.id));
      const strict = pool.filter(product => strictProductMatch(query.query!, product));
      if (exact) matches = pick([exact], 'exact');
      else if (aliased.length === 1) matches = pick(aliased, 'alias');
      // Beberapa barang memuat semua kata yang ditulis: tetap kandidat, bukan kepastian.
      else if (strict.length) matches = pick(strict, strict.length === 1 ? 'exact' : 'candidate');
      else matches = rankCatalogProducts(pool.map(product => ({ ...product, validity: [product.validity, product.quota].filter(Boolean).join(' ') || null })), catalogSearchTerms(query.query))
        .map(item => ({ product: pool.find(product => product.id === item.product.id)!, match: 'candidate' as const }));
    } else matches = pick(pool, 'candidate');
    return {
      criteria: query, total_matches: matches.length,
      products: matches.slice(0, limit).map(({ product, match }) => ({
        product_id: product.id, match, name: product.name, sku: product.sku, category: product.categoryName, category_id: product.categoryId,
        provider: product.provider, validity: product.validity, quota: product.quota, stock: product.stock, min_stock: product.minStock,
        sell_price_rp: rupiah(product.sellPrice), updated_at: product.updatedAt.toISOString(),
        ...(include.has('cost_price') ? { cost_price_rp: rupiah(product.costPrice) } : {}),
        ...(include.has('location') ? { location: product.location?.name ?? null } : {}),
      })),
    };
  });
  if (include.has('photo')) {
    const ids = results.flatMap(result => result.products.map(product => product.product_id));
    const photos = new Set((await tx.productPhoto.findMany({ where: { productId: { in: ids } }, select: { productId: true } })).map(row => row.productId));
    for (const result of results) for (const product of result.products as Array<{ product_id: number; has_photo?: boolean }>) product.has_photo = photos.has(product.product_id);
  }
  return { data: { results }, sources: ['catalog'], warnings: [] };
}
