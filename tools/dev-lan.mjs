/**
 * تشغيل بيئة التطوير للوصول من جهاز آخر على الشبكة المحلية.
 *
 *   npm.cmd run dev:lan
 *
 * يختار عنوان IPv4 خاصاً بالشبكة (يمكن تثبيته بـ LAN_IP)، ويشغّل:
 *   - Vite على 0.0.0.0 (كل الواجهات)
 *   - API مع APP_ORIGIN = http://<LAN_IP>:<WEB_PORT>
 *
 * هذا للشبكة المحلية فقط، وليس للنشر على الإنترنت.
 */

import { spawn } from 'node:child_process';
import { networkInterfaces } from 'node:os';

const webPort = Number(process.env.WEB_PORT ?? 5173);

function ipv4Candidates() {
  const result = [];
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      if (address.address.startsWith('169.254.')) continue;
      result.push({ name, address: address.address });
    }
  }
  return result;
}

const candidates = ipv4Candidates();
const requested = process.env.LAN_IP;

const preferred = requested
  ? candidates.find((c) => c.address === requested)
  : candidates.find((c) => /^192\.168\./.test(c.address) && !/wsl|hyper-v/i.test(c.name)) ??
    candidates.find((c) => /^10\./.test(c.address)) ??
    candidates.find((c) => /^172\.(1[6-9]|2\d|3[01])\./.test(c.address)) ??
    candidates[0];

if (!preferred) {
  console.error('✗ لم أجد عنوان IPv4 على الشبكة المحلية. اضبط LAN_IP يدوياً.');
  process.exit(1);
}

const origin = `http://${preferred.address}:${webPort}`;

console.log(`\n  الشبكة المحلية: ${origin}  (${preferred.name})`);
if (candidates.length > 1) {
  for (const c of candidates) {
    console.log(`    - http://${c.address}:${webPort}  (${c.name})`);
  }
  console.log('    استعمل LAN_IP=<العنوان> لتثبيت واجهة معينة.');
}
console.log('  للشبكة المحلية فقط — لا تفتحه للإنترنت.\n');

const args = ['run', 'dev'];
const npmCli = process.env.npm_execpath;
const child = npmCli
  ? spawn(process.execPath, [npmCli, ...args], {
      env: { ...process.env, VITE_HOST: '0.0.0.0', APP_ORIGIN: origin },
      stdio: 'inherit',
    })
  : spawn('npm', args, {
      env: { ...process.env, VITE_HOST: '0.0.0.0', APP_ORIGIN: origin },
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });

child.once('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!child.killed) child.kill(signal);
  });
}
