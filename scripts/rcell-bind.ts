// Mendaftarkan atau mencabut identitas Site untuk satu akun owner, di luar jalur permintaan.
//   npx tsx scripts/rcell-bind.ts add --subject <id-site> --owner <username>
//   npx tsx scripts/rcell-bind.ts revoke --subject <id-site>
//   npx tsx scripts/rcell-bind.ts list
import { prisma } from '../src/lib/prisma';

async function main() {
  if (!['staging', 'production'].includes(process.env.RCELL_INTEGRATION_ENV ?? '')) throw new Error('Set RCELL_INTEGRATION_ENV=staging atau production.');
  const [command, ...rest] = process.argv.slice(2);
  const option = (name: string) => { const at = rest.indexOf('--' + name); return at >= 0 ? rest[at + 1] : undefined; };
  const storeId = process.env.RCELL_STORE_ID;
  if (command === 'list') {
    for (const row of await prisma.rcellBinding.findMany({ include: { user: { select: { username: true, role: true, active: true } } } })) {
      console.log(`${row.active ? 'aktif' : 'dicabut'}  ${row.subject}  -> ${row.user.username} (${row.user.role}${row.user.active ? '' : ', nonaktif'}) toko=${row.storeId} scope=${row.scopes.join(',')}`);
    }
    return;
  }
  const subject = option('subject');
  if (!subject || !/^[A-Za-z0-9._:|@-]{8,200}$/.test(subject)) throw new Error('--subject wajib (8-200 karakter).');
  if (command === 'revoke') {
    const result = await prisma.rcellBinding.updateMany({ where: { subject }, data: { active: false, revokedAt: new Date() } });
    console.log(result.count ? 'Binding dicabut.' : 'Binding tidak ditemukan.');
    return;
  }
  if (command !== 'add') throw new Error('Perintah: add | revoke | list');
  const username = option('owner');
  if (!username || !storeId) throw new Error('--owner dan RCELL_STORE_ID wajib.');
  const user = await prisma.user.findUnique({ where: { username } });
  if (!user || !user.active || user.role !== 'owner') throw new Error('User harus owner yang aktif.');
  await prisma.rcellBinding.upsert({ where: { subject }, create: { subject, userId: user.id, storeId, scopes: ['read'] },
    update: { userId: user.id, storeId, scopes: ['read'], active: true, revokedAt: null } });
  console.log(`Binding aktif: ${subject} -> ${username} (read-only).`);
}

main().catch(error => { console.error((error as Error).message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
