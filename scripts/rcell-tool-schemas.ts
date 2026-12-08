// Membangkitkan integrations/rcell-sites-adapter/tools.json dari kontrak. Jangan sunting tools.json dengan tangan.
import { writeFileSync } from 'node:fs';
import { toolSchemas } from '../src/lib/integrations/rcell/contracts';

writeFileSync('integrations/rcell-sites-adapter/tools.json', JSON.stringify({ version: 'v1', tools: toolSchemas() }, null, 2) + '\n');
console.log('tools.json diperbarui.');
