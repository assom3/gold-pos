/**
 * Backup → restore round-trip test against an ISOLATED database.
 *
 * 1. Takes a CLI backup of DATABASE_URL (npm run db:backup logic).
 * 2. Restores it into RESTORE_DATABASE_URL using tools/restore-db.mjs --yes.
 * 3. Compares the row count of every table between source and restored DB.
 *
 * Safety: refuses to run unless RESTORE_DATABASE_URL is set AND points to a different
 * database whose name ends with `_restore_test`. The source database is only read.
 *
 * Run:  RESTORE_DATABASE_URL=mysql://user:pass@127.0.0.1:3306/gold_pos_restore_test npm run test:restore
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function readDatabaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const file = resolve(root, 'apps/api/.env');
  if (existsSync(file)) {
    const match = readFileSync(file, 'utf8').match(/^DATABASE_URL\s*=\s*(.*)$/m);
    if (match) return match[1].trim().replace(/^["']|["']$/g, '');
  }
  fail('DATABASE_URL غير موجود');
}

function parse(url) {
  const u = new URL(url);
  return {
    host: u.hostname || '127.0.0.1',
    port: u.port || '3306',
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.replace(/^\//, '').split('?')[0]),
  };
}

const sourceUrl = readDatabaseUrl();
const targetUrl = process.env.RESTORE_DATABASE_URL;
if (!targetUrl) fail('اضبط RESTORE_DATABASE_URL على قاعدة اختبار معزولة (اسمها ينتهي بـ _restore_test)');
const source = parse(sourceUrl);
const target = parse(targetUrl);
if (!target.database.endsWith('_restore_test')) fail(`اسم قاعدة الهدف يجب أن ينتهي بـ _restore_test (الحالي: ${target.database})`);
if (source.host === target.host && source.port === target.port && source.database === target.database) {
  fail('قاعدة الهدف هي نفسها قاعدة المصدر — مرفوض');
}

const mysqlBin = process.env.MYSQL_PATH || 'mysql';

function sql(db, query) {
  const r = spawnSync(
    mysqlBin,
    [`--host=${db.host}`, `--port=${db.port}`, `--user=${db.user}`, '--protocol=TCP', '-N', '-B', '-e', query, db.database],
    { env: { ...process.env, MYSQL_PWD: db.password }, encoding: 'utf8' },
  );
  if (r.error) fail(`تعذر تشغيل mysql: ${r.error.message}`);
  if (r.status !== 0) fail(`mysql: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

function tableCounts(db) {
  const tables = sql(db, 'SHOW TABLES').split(/\r?\n/).map((t) => t.trim()).filter(Boolean).sort();
  const counts = {};
  for (const t of tables) counts[t] = Number(sql(db, `SELECT COUNT(*) FROM \`${t}\``));
  return counts;
}

const work = mkdtempSync(join(tmpdir(), 'gold-restore-test-'));
let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${name} ${detail}`);
  }
};

try {
  console.log(`المصدر: ${source.database}@${source.host}:${source.port} → الهدف: ${target.database}@${target.host}:${target.port}`);

  // 1) نسخة احتياطية من المصدر
  const backup = spawnSync(process.execPath, [resolve(root, 'tools/backup-db.mjs')], {
    env: { ...process.env, DATABASE_URL: sourceUrl, BACKUP_DIR: work },
    encoding: 'utf8',
  });
  check('db:backup ينشئ نسخة', backup.status === 0, backup.stderr);
  const file = readdirSync(work).find((f) => /^gold_pos-\d{8}-\d{6}\.sql$/.test(f));
  check('ملف النسخة موجود', Boolean(file));
  if (!file) throw new Error('no backup file');

  const before = tableCounts(source);
  // Windows (lower_case_table_names=1) يُعيد أسماء الجداول صغيرة؛ Linux يُعيدها كما أنشأها Prisma.
  const sourceTables = Object.keys(before).map((t) => t.toLowerCase());
  check('المصدر يحوي جداول النظام', ['item', 'sale', 'user'].every((t) => sourceTables.includes(t)));

  // 2) الاستعادة إلى قاعدة الاختبار المعزولة (مع نسخة أمان تلقائية من الهدف)
  const restore = spawnSync(process.execPath, [resolve(root, 'tools/restore-db.mjs'), join(work, file), '--yes'], {
    env: { ...process.env, DATABASE_URL: targetUrl },
    encoding: 'utf8',
    cwd: root,
  });
  check('db:restore --yes ينجح', restore.status === 0, `${restore.stdout}\n${restore.stderr}`);

  // 3) مقارنة عدد الصفوف لكل جدول
  const after = tableCounts(target);
  check('نفس قائمة الجداول', JSON.stringify(Object.keys(after)) === JSON.stringify(Object.keys(before)));
  const mismatched = Object.keys(before).filter((t) => before[t] !== after[t]);
  check('نفس عدد الصفوف في كل جدول', mismatched.length === 0, mismatched.map((t) => `${t}: ${before[t]}≠${after[t]}`).join(', '));

  // عيّنة: مجموع الفواتير متطابق حتى آخر قرش
  const sumSrc = sql(source, 'SELECT COALESCE(SUM(total),0) FROM Sale');
  const sumDst = sql(target, 'SELECT COALESCE(SUM(total),0) FROM Sale');
  check(`مجموع الفواتير متطابق (${sumSrc})`, sumSrc === sumDst, `${sumSrc} ≠ ${sumDst}`);

  // نسخة الأمان قبل الاستعادة أُنشئت
  const safety = readdirSync(resolve(root, 'backups')).filter((f) => f.startsWith('pre-restore-'));
  check('نسخة الأمان pre-restore أُنشئت', safety.length > 0);
} catch (err) {
  failed += 1;
  console.error(`✗ ${err.message}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log(`\n=== فحص الاستعادة: passed=${passed} failed=${failed} → ${failed === 0 ? 'PASS' : 'FAIL'} ===`);
process.exit(failed === 0 ? 0 : 1);
