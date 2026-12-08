import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

process.env.DATABASE_URL ??= 'postgresql://x:x@127.0.0.1:1/x';
const root = resolve(__dirname, '../../../..');
const base = { RCELL_INTEGRATION_ENABLED: 'true', RCELL_INTEGRATION_ENV: 'staging', RCELL_KEYS: 'k1:' + 'a'.repeat(32), RCELL_AUDIENCE: 'aud', RCELL_STORE_ID: 'toko', RCELL_CURSOR_SECRET: 'c'.repeat(32) };

test('integrasi mati secara bawaan dan menolak lingkungan yang tidak disebut jelas', async () => {
  const { rcellConfig } = await import('./auth');
  assert.equal(rcellConfig({} as NodeJS.ProcessEnv), null);
  assert.ok(rcellConfig(base as unknown as NodeJS.ProcessEnv));
  for (const change of [{ RCELL_INTEGRATION_ENV: 'prod' }, { RCELL_INTEGRATION_ENV: '' }, { RCELL_INTEGRATION_ENABLED: '1' }, { RCELL_KEYS: 'k1:pendek' }, { RCELL_CURSOR_SECRET: '' }]) {
    assert.equal(rcellConfig({ ...base, ...change } as unknown as NodeJS.ProcessEnv), null, JSON.stringify(change));
  }
});

test('kontrak ketat: field tak dikenal, batas, dan tanggal mustahil ditolak', async () => {
  const c = await import('./contracts');
  assert.ok(c.getBusinessSummaryInput.safeParse({}).success);
  assert.ok(!c.getBusinessSummaryInput.safeParse({ user_id: 1 }).success);
  assert.ok(!c.getBusinessSummaryInput.safeParse({ period: { from_date: '2026-02-30', to_date: '2026-03-01' } }).success);
  assert.ok(!c.searchProductsInput.safeParse({ queries: [{}] }).success);
  assert.ok(!c.searchProductsInput.safeParse({ queries: Array.from({ length: 11 }, () => ({ query: 'a' })) }).success);
  assert.ok(!c.listRecordsInput.safeParse({ kind: 'sales', limit: 51 }).success);
  assert.ok(!c.listRecordsInput.safeParse({ kind: 'sales', where: {} }).success);
  assert.ok(!c.getFinancialAuditInput.safeParse({}).success);
});

test('periode WIB menjadi rentang UTC dan cursor tidak bisa dipalsukan', async () => {
  const { wibRange, wibToday, sealCursor, openCursor } = await import('./read-context');
  const range = wibRange({ from_date: '2026-12-08', to_date: '2026-12-08' }, 90);
  assert.deepEqual([range.start.toISOString(), range.end.toISOString()], ['2026-12-07T17:00:00.000Z', '2026-12-08T17:00:00.000Z']);
  assert.equal(wibToday(new Date('2026-12-07T18:30:00Z')), '2026-12-08');
  assert.throws(() => wibRange({ from_date: '2026-01-01', to_date: '2026-12-01' }, 90));
  assert.throws(() => wibRange({ from_date: '2026-02-02', to_date: '2026-02-01' }, 90));
  const sealed = sealCursor('s'.repeat(32), 'f', { t: '2026-01-01T00:00:00.000Z', id: '5' });
  assert.deepEqual(openCursor('s'.repeat(32), 'f', sealed), { t: '2026-01-01T00:00:00.000Z', id: '5' });
  assert.throws(() => openCursor('x'.repeat(32), 'f', sealed));
  assert.throws(() => openCursor('s'.repeat(32), 'lain', sealed));
});

test('jalur RCELL tidak mengimpor model AI, asisten, atau pencarian semantik', () => {
  const seen = new Set<string>(), external = new Set<string>();
  const find = (path: string) => [path, path + '.ts', path + '.tsx', join(path, 'index.ts')].find(candidate => /\.tsx?$/.test(candidate) && existsSync(candidate));
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const match of readFileSync(file, 'utf8').matchAll(/^[ \t]*(?:import[ \t]+['"]([^'"]+)['"]|(?:import|export)\b(?!\s+type\b)[^'"=;]*?\bfrom\s+['"]([^'"]+)['"])/gm)) {
      const target = match[1] ?? match[2];
      if (target.startsWith('.') || target.startsWith('@/')) {
        const found = find(target.startsWith('@/') ? join(root, 'src', target.slice(2)) : resolve(dirname(file), target));
        assert.ok(found, `${file}: ${target}`);
        walk(found);
      } else external.add(target);
    }
  };
  walk(join(root, 'src/app/api/integrations/rcell/v1/[operation]/route.ts'));
  assert.ok(seen.size > 8);
  for (const file of seen) {
    assert.doesNotMatch(file.replace(/\\/g, '/'), /semantic-catalog|owner-agent|owner-assistant|vision|assistant|product-image|stock-ai|item-question|shift-intent|telegram\/bot|telegram\/client/);
    assert.doesNotMatch(readFileSync(file, 'utf8'), /api\.deepseek\.com|DEEPSEEK_|\/api\/assistant/);
  }
  for (const name of external) assert.match(name, /^(node:|@prisma\/client|zod\/v4|clsx|tailwind-merge)/, name);
});

test('tools.json untuk adapter sama dengan kontrak', async () => {
  const { toolSchemas } = await import('./contracts');
  const saved = JSON.parse(readFileSync(join(root, 'integrations/rcell-sites-adapter/tools.json'), 'utf8'));
  assert.deepEqual(saved.tools, JSON.parse(JSON.stringify(toolSchemas())), 'jalankan: npx tsx scripts/rcell-tool-schemas.ts');
});
