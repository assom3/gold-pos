/**
 * يضمن أن قاعدة البيانات متاحة قبل تشغيل التطبيق.
 *
 * يُستدعى تلقائياً قبل `npm run dev` (عبر predev)، ويمكن تشغيله يدوياً:
 *   npm.cmd run db:ensure
 *
 * على Windows: يشغّل MySQL المحمول داخل tools/mysql كعملية منفصلة (detached)
 * حتى لا تتأثر بجلسة الطرفية التي أطلقتها، ثم ينتظر المنفذ.
 * على Linux/Codespaces: لا يحاول إدارة خدمة النظام؛ يتحقق فقط ويعطي تعليمات واضحة.
 *
 * السكربت idempotent: إن كان المنفذ مفتوحاً يخرج فوراً دون أي تغيير.
 */

import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mysqlRoot = resolve(root, 'tools/mysql');
const lockFile = join(mysqlRoot, '.ensure-db.lock');
const START_TIMEOUT_MS = 30_000;
const LOCK_STALE_MS = 60_000;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function readDatabaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;

  for (const file of [resolve(root, 'apps/api/.env'), resolve(root, '.env')]) {
    if (!existsSync(file)) continue;
    const match = readFileSync(file, 'utf8').match(/^DATABASE_URL\s*=\s*(.*)$/m);
    if (match) return match[1].trim().replace(/^["']|["']$/g, '');
  }

  fail('لم أجد DATABASE_URL في متغيرات البيئة أو apps/api/.env');
}

function parseDatabaseUrl(url) {
  const u = new URL(url);
  return {
    host: u.hostname || '127.0.0.1',
    port: Number(u.port || 3306),
    database: decodeURIComponent(u.pathname.replace(/^\//, '').split('?')[0]),
  };
}

function portOpen(host, port, timeoutMs = 800) {
  return new Promise((resolveResult) => {
    let settled = false;
    const socket = createConnection({ host, port });
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveResult(value);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function waitForPort(host, port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  do {
    if (await portOpen(host, port)) return true;
    await delay(500);
  } while (Date.now() < deadline);
  return false;
}

function findMysqld() {
  const exe = process.platform === 'win32' ? 'mysqld.exe' : 'mysqld';
  if (!existsSync(mysqlRoot)) return null;

  for (const entry of readdirSync(mysqlRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('mysql-')) continue;
    const candidate = join(mysqlRoot, entry.name, 'bin', exe);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function acquireLock() {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }), {
        encoding: 'utf8',
        flag: 'wx',
      });
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;

      // قفل قديم من عملية انتهت فجأة: لا نعطّل التشغيل للأبد.
      try {
        if (Date.now() - statSync(lockFile).mtimeMs > LOCK_STALE_MS) {
          rmSync(lockFile, { force: true });
          continue; // نحاول الكتابة مرة أخرى بعد حذف القفل القديم.
        }
      } catch {
        // اختفى القفل بين الفحص والحذف؛ نحاول مرة أخرى.
        continue;
      }
      return false;
    }
  }
  return false;
}

function errorLogTail() {
  const file = resolve(mysqlRoot, 'data/mysql-error.log');
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-12).join('\n');
  } catch {
    return '';
  }
}

const db = parseDatabaseUrl(readDatabaseUrl());
const host = db.host === 'localhost' ? '127.0.0.1' : db.host;

if (await portOpen(host, db.port)) {
  console.log(`✓ MySQL يعمل على ${host}:${db.port} (${db.database})`);
  process.exit(0);
}

if (process.platform !== 'win32') {
  // خدمة MySQL في Linux/Codespaces قد تكون في طور الإقلاع بعد فتح الحاوية.
  if (await waitForPort(host, db.port, 10_000)) {
    console.log(`✓ MySQL جاهز على ${host}:${db.port} (${db.database})`);
    process.exit(0);
  }
  fail(
    `MySQL غير متاح على ${host}:${db.port}.\n` +
      '  شغّل خدمة MySQL (أو npm run codespaces:setup في Codespaces) ثم أعد المحاولة.',
  );
}

const mysqld = findMysqld();
if (!mysqld) {
  fail(
    'لم أجد MySQL المحمول داخل tools/mysql.\n' +
      '  شغّل مرة واحدة: powershell -ExecutionPolicy Bypass -File .\\tools\\mysql-init.ps1',
  );
}

const gotLock = acquireLock();
if (!gotLock) {
  console.log('… عملية أخرى تشغّل MySQL، أنتظر جاهزيته');
  if (await waitForPort(host, db.port, START_TIMEOUT_MS)) {
    console.log(`✓ MySQL جاهز على ${host}:${db.port}`);
    process.exit(0);
  }
  fail(
    `MySQL لم يصبح جاهزاً خلال ${START_TIMEOUT_MS / 1000} ثانية.\n` +
      `  إن لم تكن هناك عملية أخرى تعمل، احذف: ${lockFile}`,
  );
}

let started = false;
let spawnError = null;
let exitCode = null;

try {
  // مهلة قصيرة: قد يكون MySQL بدأ للتو من مهمة تسجيل الدخول.
  if (await waitForPort(host, db.port, 2_500)) {
    started = true;
  } else {
    const args = existsSync(join(mysqlRoot, 'my.ini'))
      ? [`--defaults-file=${join(mysqlRoot, 'my.ini')}`]
      : [];

    console.log(`… تشغيل MySQL على ${host}:${db.port}`);
    const child = spawn(mysqld, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.once('error', (err) => {
      spawnError = err;
    });
    child.once('exit', (code) => {
      exitCode = code;
    });
    child.unref();

    started = await waitForPort(host, db.port, START_TIMEOUT_MS);
  }
} finally {
  rmSync(lockFile, { force: true });
}

if (!started) {
  const reason = spawnError
    ? `تعذر تشغيل mysqld: ${spawnError.message}`
    : exitCode !== null
      ? `mysqld خرج بالرمز ${exitCode}`
      : `لم يستجب المنفذ خلال ${START_TIMEOUT_MS / 1000} ثانية`;
  const tail = errorLogTail();
  fail(`فشل تشغيل MySQL: ${reason}${tail ? `\n\nآخر سجل MySQL:\n${tail}` : ''}`);
}

console.log(`✓ MySQL جاهز على ${host}:${db.port} (${db.database})`);
