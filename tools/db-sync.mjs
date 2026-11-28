/**
 * مزامنة مخطط قاعدة البيانات تلقائياً (بدل تشغيل `db:push` يدوياً على كل جهاز).
 * يُستدعى بعد ensure-db ضمن predev، ويمكن تشغيله يدوياً: npm run db:sync
 *
 * القاعدة الأمنية: لا يُطبَّق إلا التغيير «الإضافي» (CREATE TABLE / ADD COLUMN /
 * CREATE INDEX). إن احتاج الفرق حذفاً أو تعديل نوع عمود أو حذف جدول فيتوقف السكربت
 * ويطلب قراراً يدوياً، ولا يمسّ البيانات. قبل أي تطبيق تؤخذ نسخة احتياطية.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const apiDir = resolve(root, 'apps/api');
const prismaCli = resolve(apiDir, 'node_modules/prisma/build/index.js');
const rootPrismaCli = resolve(root, 'node_modules/prisma/build/index.js');
const cli = existsSync(prismaCli) ? prismaCli : rootPrismaCli;

function readDatabaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const file = resolve(apiDir, '.env');
  if (existsSync(file)) {
    const m = readFileSync(file, 'utf8').match(/^DATABASE_URL\s*=\s*(.*)$/m);
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
  }
  return null;
}

function stop(message, code = 1) {
  console.error(`✗ db-sync: ${message}`);
  process.exit(code);
}

const url = readDatabaseUrl();
if (!url) stop('لم أجد DATABASE_URL في apps/api/.env.');
if (!existsSync(cli)) stop('Prisma غير مثبّت. شغّل npm install أولاً.');

const prisma = (args) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd: apiDir,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
  });

const diff = prisma([
  'migrate', 'diff',
  '--from-url', url,
  '--to-schema-datamodel', 'prisma/schema.prisma',
  '--script',
]);
if (diff.status !== 0) {
  stop(`تعذر مقارنة المخطط:\n${(diff.stderr || diff.stdout).trim().split('\n').slice(-6).join('\n')}`);
}

const sql = diff.stdout
  .split('\n')
  .filter((l) => l.trim() && !l.trim().startsWith('--'))
  .join('\n');

if (!sql.trim()) {
  console.log('✓ مخطط القاعدة محدّث');
  process.exit(0);
}

// أي شيء غير إضافي يحتاج قراراً بشرياً.
const destructive = /\bDROP\b|\bMODIFY\b|\bRENAME\b|\bDELETE\b|\bTRUNCATE\b|ALTER\s+TABLE[^;]*\bCHANGE\b/i;
if (destructive.test(sql)) {
  console.error('✗ db-sync: الفرق بين المخطط والقاعدة يتضمن تعديلاً غير إضافي (حذف/تغيير نوع)، لن أطبّقه تلقائياً:\n');
  console.error(sql);
  console.error('\n  راجعه ثم نفّذ يدوياً بعد نسخة احتياطية: npm run db:push');
  process.exit(1);
}

console.log('… تغيير إضافي في المخطط، أخذ نسخة احتياطية ثم التطبيق');
const backup = spawnSync(process.execPath, [resolve(root, 'tools/backup-db.mjs')], { encoding: 'utf8' });
if (backup.status !== 0) {
  stop(`فشلت النسخة الاحتياطية، لن أغيّر القاعدة:\n${(backup.stderr || backup.stdout).trim()}`);
}

// الفرق إضافي فقط، لذا تجاوز تحذير «فقدان بيانات» العام (مثل قيد UNIQUE على عمود جديد) آمن.
const push = prisma(['db', 'push', '--accept-data-loss', '--skip-generate']);
if (push.status !== 0) stop(`فشل db push:\n${(push.stderr || push.stdout).trim()}`);

const gen = prisma(['generate']);
if (gen.status !== 0) {
  console.warn('⚠ db-sync: طُبّق المخطط لكن تعذر توليد Prisma Client (قد يكون الـAPI يعمل). شغّل: npm run db:generate');
}

console.log('✓ طُبّق تحديث المخطط:');
console.log(sql.split('\n').map((l) => `    ${l}`).join('\n'));
