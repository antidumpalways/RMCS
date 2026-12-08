import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { middleware } from './middleware';

const status = (path: string) => middleware(new NextRequest('https://toko.test' + path)).status;

test('web ditutup; jalur mesin tetap dilayani', () => {
  delete process.env.WEB_ENABLED;
  for (const path of ['/', '/login', '/inventory', '/api/assistant', '/api/backup/download', '/api/export/excel', '/api/products/search?q=a', '/api/telegram/webhook/lain', '/manifest.json']) {
    assert.equal(status(path), 410, path);
  }
  for (const path of ['/api/telegram/webhook', '/api/cron/owner-digest', '/api/cron/telegram-cleanup', '/api/integrations/rcell/v1/search_products']) {
    assert.equal(status(path), 200, path);
  }
});
