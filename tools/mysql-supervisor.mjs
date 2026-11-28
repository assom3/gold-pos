/**
 * مشرف MySQL — يبقي القاعدة تعمل دون أي فحص دوري.
 *
 * يُشغَّل من tools/ensure-db.mjs عبر WMI (Win32_Process.Create) حتى لا يكون
 * تابعاً لشجرة أوامر الطرفية؛ إغلاق الطرفية أو قتل شجرتها لا يمسّه.
 *
 * المنطق حدثي بالكامل: ينتظر انتهاء عملية mysqld، وإن انتهت بغير طلب إغلاق
 * يعيد تشغيلها بعد ثانيتين (ثم 5 ثم 10 عند تكرار الفشل السريع). لا مؤقت فحص.
 *
 * ملفات الحالة داخل tools/mysql (مستبعدة من git):
 *   .supervisor.json  معرّف العملية الحالية (لمنع التشغيل المزدوج)
 *   .supervisor.log   سجل مختصر لعمليات الإقلاع وإعادة التشغيل
 */

import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mysqlRoot = join(root, 'tools/mysql');
const pidFile = join(mysqlRoot, '.supervisor.json');
const logFile = join(mysqlRoot, '.supervisor.log');
const RESTART_DELAYS_MS = [2_000, 5_000, 10_000];
const MAX_RAPID_FAILURES = 5;
const STABLE_AFTER_MS = 60_000;

function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  try {
    appendFileSync(logFile, `${line}\n`, 'utf8');
  } catch {
    // لا نُفشل المشرف بسبب تعذر الكتابة في السجل.
  }
}

function fail(message) {
  log(`✗ ${message}`);
  console.error(`✗ ${message}`);
  process.exit(1);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** يحجز ملف المعرّف لعملية واحدة فقط؛ يعيد false إن كان مشرف آخر حياً. */
function claimPidFile() {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(pidFile, JSON.stringify({ pid: process.pid, at: Date.now() }), {
        encoding: 'utf8',
        flag: 'wx',
      });
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;

      let existing = null;
      try {
        existing = JSON.parse(readFileSync(pidFile, 'utf8'));
      } catch {
        existing = null;
      }

      if (existing?.pid && existing.pid !== process.pid && isAlive(existing.pid)) {
        return false;
      }

      // ملف قديم من عملية انتهت (أو ملف تالف): نحذفه ونحاول مرة أخرى.
      rmSync(pidFile, { force: true });
    }
  }
  return false;
}

function portOpen(timeoutMs = 800) {
  return new Promise((resolveResult) => {
    let settled = false;
    const socket = createConnection({ host: '127.0.0.1', port: 3306 });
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

if (!claimPidFile()) {
  log('مشرف آخر يعمل بالفعل — خروج.');
  process.exit(0);
}

let child = null;
let stopping = false;
let startedAt = 0;
let rapidFailures = 0;

function releasePidFile() {
  try {
    const current = JSON.parse(readFileSync(pidFile, 'utf8'));
    if (current?.pid === process.pid) rmSync(pidFile, { force: true });
  } catch {
    // لا شيء.
  }
}

function startMysqld(mysqld, args) {
  startedAt = Date.now();
  child = spawn(mysqld, args, { stdio: 'ignore', windowsHide: true });

  child.once('error', (err) => {
    log(`تعذر إطلاق mysqld: ${err.message}`);
  });

  child.once('exit', (code) => {
    child = null;
    if (stopping) return;

    void (async () => {
      // المقبس قد يبقى مفتوحاً لحظات بعد موت العملية (خصوصاً عند القتل بالقوة)،
      // فلا نعتبره «نسخة أخرى» إلا إن بقي مفتوحاً بعد مهلة كافية. بدون هذا يخرج المشرف
      // خطأً ويبقى MySQL متوقفاً.
      let otherInstance = false;
      for (let i = 0; i < 6; i += 1) {
        await new Promise((r) => setTimeout(r, 500));
        otherInstance = await portOpen();
        if (!otherInstance) break;
      }
      if (otherInstance) {
        log('المنفذ 3306 مفتوح من عملية أخرى — إنهاء المشرف.');
        releasePidFile();
        process.exit(0);
      }

      const ranFor = Date.now() - startedAt;
      if (ranFor >= STABLE_AFTER_MS) rapidFailures = 0;
      rapidFailures += 1;

      if (rapidFailures > MAX_RAPID_FAILURES) {
        log(`فشل متكرر (${rapidFailures - 1} مرات) — توقف المشرف. راجع mysql-error.log.`);
        releasePidFile();
        process.exit(1);
      }

      const delay = RESTART_DELAYS_MS[Math.min(rapidFailures - 1, RESTART_DELAYS_MS.length - 1)];
      log(`توقف mysqld (code=${code ?? 'null'}) — إعادة التشغيل خلال ${delay}ms.`);
      setTimeout(() => {
        if (!stopping) startMysqld(mysqld, args);
      }, delay);
    })();
  });
}

const mysqld = findMysqld();
if (!mysqld) fail('لم أجد mysqld داخل tools/mysql. شغّل tools/mysql-init.ps1 أولاً.');

const args = existsSync(join(mysqlRoot, 'my.ini'))
  ? [`--defaults-file=${join(mysqlRoot, 'my.ini')}`]
  : [];

const alreadyUp = await portOpen();
if (alreadyUp) {
  log('MySQL يعمل مسبقاً — المشرف يخرج.');
  releasePidFile();
  process.exit(0);
}

log(`بدء المشرف pid=${process.pid} → ${mysqld}`);
startMysqld(mysqld, args);

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    stopping = true;
    if (child && !child.killed) child.kill();
    releasePidFile();
    process.exit(0);
  });
}

process.on('exit', releasePidFile);
