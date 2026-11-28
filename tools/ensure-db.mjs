/**
 * يضمن أن قاعدة البيانات متاحة قبل تشغيل التطبيق.
 *
 * يُستدعى تلقائياً قبل `npm run dev` (عبر predev)، ويمكن تشغيله يدوياً:
 *   npm.cmd run db:ensure
 *
 * على Windows:
 *   1) إن كان المنفذ 3306 مفتوحاً يخرج فوراً.
 *   2) إن كان مشرف MySQL (tools/mysql-supervisor.mjs) حياً ينتظر عودته.
 *   3) وإلا يبدأ المشرف عبر WMI (Win32_Process.Create) كي لا يكون تابعاً
 *      لشجرة أوامر الطرفية؛ إغلاق الطرفية لا يوقفه.
 *   4) المشرف يعيد تشغيل mysqld فوراً إذا توقف — دون أي فحص دوري.
 *
 * على Linux/Codespaces: يتحقق فقط ويعطي تعليمات واضحة.
 *
 * السكربت idempotent: إن كان المنفذ مفتوحاً يخرج فوراً دون أي تغيير.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mysqlRoot = resolve(root, 'tools/mysql');
const supervisor = join(root, 'tools/mysql-supervisor.mjs');
const supervisorPidFile = join(mysqlRoot, '.supervisor.json');
const supervisorLog = join(mysqlRoot, '.supervisor.log');
const START_TIMEOUT_MS = 30_000;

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

function readPid(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))?.pid ?? null;
  } catch {
    return null;
  }
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function tail(file, lines) {
  try {
    return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-lines).join('\n');
  } catch {
    return '';
  }
}

const psQuote = (value) => `'${value.replace(/'/g, "''")}'`;

const MYSQL_SERVICE = 'GoldPOSMySQL';

/** null = الخدمة غير مثبّتة، وإلا 'running' أو 'stopped'. */
function serviceState() {
  const result = spawnSync('sc.exe', ['query', MYSQL_SERVICE], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.status !== 0) return null;

  const text = result.stdout ?? '';
  if (/STATE\s*:\s*\d+\s+RUNNING/i.test(text)) return 'running';
  if (/STATE\s*:\s*\d+\s+(STOPPED|START_PENDING|STOP_PENDING|PAUSED)/i.test(text)) return 'stopped';
  return 'unknown';
}

/**
 * يبدأ المشرف عبر WMI ليكون أبوه WmiPrvSE (عملية نظام دائمة) لا هذه الجلسة.
 * يعيد true إن أُنشئت العملية.
 */
function startSupervisorViaWmi() {
  const commandLine = `"${process.execPath}" "${supervisor}"`;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{',
    `  CommandLine = ${psQuote(commandLine)}`,
    `  CurrentDirectory = ${psQuote(root)}`,
    '}',
    'if ($result.ReturnValue -ne 0) { exit 1 }',
  ].join('\n');

  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { encoding: 'utf8', timeout: 20_000, windowsHide: true },
  );

  return result.status === 0;
}

function startSupervisorFallback() {
  const child = spawn(process.execPath, [supervisor], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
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

// 1) خدمة Windows إن كانت مثبّتة: هي المسؤولة عن التشغيل وإعادة التشغيل تلقائياً.
const service = serviceState();
if (service) {
  if (service !== 'running') {
    console.log(`… تشغيل خدمة ${MYSQL_SERVICE}`);
    const start = spawnSync('sc.exe', ['start', MYSQL_SERVICE], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const output = `${start.stdout ?? ''}${start.stderr ?? ''}`;
    const alreadyRunning = /1056/.test(output) || /already been started/i.test(output);
    if (start.status !== 0 && !alreadyRunning) {
      fail(
        `تعذر تشغيل خدمة ${MYSQL_SERVICE} (رمز ${start.status}).\n` +
          '  شغّل مرة واحدة كمسؤول: powershell -ExecutionPolicy Bypass -File .\\tools\\mysql-service.ps1',
      );
    }
  }

  if (await waitForPort(host, db.port, 40_000)) {
    console.log(`✓ MySQL جاهز عبر خدمة ${MYSQL_SERVICE} على ${host}:${db.port} (${db.database})`);
    process.exit(0);
  }

  fail(
    `خدمة ${MYSQL_SERVICE} تعمل لكن المنفذ ${db.port} لم يُفتح خلال 40 ثانية.\n` +
      '  راجع tools/mysql/data/mysql-error.log',
  );
}

// 2) لا خدمة: مشرف داخل الريبو يعيد تشغيل MySQL فور توقفه.
if (!existsSync(supervisor)) {
  fail(`ملف المشرف غير موجود: ${supervisor}`);
}

const supervisorPid = readPid(supervisorPidFile);
let supervisorRunning = false;

if (isAlive(supervisorPid)) {
  console.log(`… مشرف MySQL يعمل (pid ${supervisorPid})، بانتظار جاهزية القاعدة`);
  supervisorRunning = await waitForPort(host, db.port, 12_000);
  if (!supervisorRunning) {
    // معرّف قديم أُعيد استخدامه من عملية أخرى: نتجاوزه ونبدأ مشرفاً جديداً.
    console.log('… المشرف لا يستجيب، أبدأ مشرفاً جديداً');
    rmSync(supervisorPidFile, { force: true });
  }
}

if (!supervisorRunning) {
  console.log('… تشغيل MySQL عبر المشرف');
  const startedViaWmi = startSupervisorViaWmi();
  if (!startedViaWmi) {
    console.log('… تعذر البدء عبر WMI، أستخدم التشغيل المنفصل');
    startSupervisorFallback();
  }
}

if (!(await waitForPort(host, db.port, START_TIMEOUT_MS))) {
  const supervisorTail = tail(supervisorLog, 8);
  const errorTail = tail(resolve(mysqlRoot, 'data/mysql-error.log'), 12);
  const reason = [
    `لم يستجب المنفذ ${db.port} خلال ${START_TIMEOUT_MS / 1000} ثانية.`,
    '  تحقق من tools/mysql/.supervisor.log و tools/mysql/data/mysql-error.log',
    supervisorTail && `\nآخر سجل المشرف:\n${supervisorTail}`,
    errorTail && `\nآخر سجل MySQL:\n${errorTail}`,
  ]
    .filter(Boolean)
    .join('\n');
  fail(reason);
}

// ملف قفل قديم من إصدار سابق (لم يعد مستخدماً).
rmSync(join(mysqlRoot, '.ensure-db.lock'), { force: true });

console.log(`✓ MySQL جاهز على ${host}:${db.port} (${db.database})`);
