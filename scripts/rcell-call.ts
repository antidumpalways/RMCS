// Klien uji bertanda tangan untuk staging.
//   RCELL_BASE_URL RCELL_KEY_ID RCELL_KEY_SECRET RCELL_AUDIENCE RCELL_SUBJECT
//   npx tsx scripts/rcell-call.ts get_business_summary '{"sections":["balance"]}'
import { signedHeaders } from '../src/lib/integrations/rcell/signature';

async function main() {
  const need = (name: string) => { const value = process.env[name]; if (!value) throw new Error(name + ' belum diisi.'); return value; };
  const [operation, body = '{}'] = process.argv.slice(2);
  if (!operation) throw new Error('Pakai: rcell-call.ts <operasi> [json]');
  const base = new URL(need('RCELL_BASE_URL'));
  const path = `/api/integrations/rcell/v1/${operation}`;
  const started = Date.now();
  const response = await fetch(new URL(path, base), { method: 'POST', body,
    headers: await signedHeaders({ secret: need('RCELL_KEY_SECRET'), keyId: need('RCELL_KEY_ID'), audience: need('RCELL_AUDIENCE'), subject: need('RCELL_SUBJECT'), path, body }) });
  console.log(`HTTP ${response.status} dalam ${Date.now() - started} ms`);
  console.log(await response.text());
}

main().catch(error => { console.error((error as Error).message); process.exitCode = 1; });
