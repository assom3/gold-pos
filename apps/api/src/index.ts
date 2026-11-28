import { createApp } from './app.js';
import { codespacesOrigin, config } from './config.js';
import { isConnectionError, markDbUnhealthy, prisma, waitForDb } from './db.js';
import { startPriceScheduler, stopPriceScheduler } from './lib/price-scheduler.js';
import { startFxScheduler, stopFxScheduler } from './lib/fx-sync.js';
import { startBackupScheduler, stopBackupScheduler } from './lib/backup.js';

import { findAccountsWithDefaultPasswords } from './lib/default-credentials.js';

/**
 * حماية من نقل بيانات التطوير إلى الإنتاج: إن بقيت كلمات المرور الافتراضية صالحة
 * نرفض التشغيل في الإنتاج، ونطبع تحذيراً واضحاً في التطوير.
 */
async function checkDefaultCredentials(): Promise<void> {
  let weak: string[] = [];
  try {
    weak = await findAccountsWithDefaultPasswords();
  } catch {
    return; // القاعدة غير جاهزة بعد — سيظهر الخطأ عند أول طلب برسالة عربية واضحة
  }
  if (weak.length === 0) return;
  const list = weak.join('، ');
  if (config.isProd) {
    console.error(`✗ الحسابات (${list}) ما زالت بكلمة مرور التطوير الافتراضية. غيّرها قبل التشغيل في الإنتاج.`);
    process.exit(1);
  }
  console.warn(`  ⚠ الحسابات (${list}) تستعمل كلمة مرور التطوير الافتراضية — للتطوير فقط. غيّرها من «المستخدمون» قبل أي بيانات حقيقية.`);
}

// ننتظر القاعدة قليلاً عند الإقلاع (قد يبدأ الـAPI قبل MySQL مباشرة)
if (!(await waitForDb(30_000))) {
  console.warn('⚠ قاعدة البيانات غير متاحة بعد 30 ثانية — الـAPI يعمل وسيعيد الاتصال تلقائياً عند عودتها.');
}

await checkDefaultCredentials();

const app = createApp();

const server = app.listen(config.PORT, () => {
  console.log(`\n  ⚜  Gold API شغال على http://localhost:${config.PORT}`);
  const cs = codespacesOrigin(config.PORT);
  if (cs) console.log(`     Codespaces: ${cs}/api/health`);
  console.log(`     البيئة: ${config.NODE_ENV}`);
  console.log(`     العملة المحلية: ${config.LOCAL_CURRENCY}\n`);
  startPriceScheduler();
  startFxScheduler();
  void startBackupScheduler();
});

async function shutdown(signal: string) {
  console.log(`\n${signal} — إغلاق...`);
  stopPriceScheduler();
  stopFxScheduler();
  stopBackupScheduler();
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 8000).unref();
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
  if (isConnectionError(reason)) markDbUnhealthy(reason);
  console.error('[unhandledRejection]', reason);
});

// انقطاع القاعدة لا يُسقط الخادم؛ أي استثناء آخر غير متوقع يُسجَّل ثم نُغلق بأمان.
process.on('uncaughtException', (err) => {
  if (isConnectionError(err)) {
    markDbUnhealthy(err);
    console.error('[uncaughtException:db]', err.message);
    return;
  }
  console.error('[uncaughtException]', err);
  void shutdown('uncaughtException');
});
