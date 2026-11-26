import { createApp } from './app.js';
import { codespacesOrigin, config } from './config.js';
import { prisma } from './db.js';
import { startPriceScheduler, stopPriceScheduler } from './lib/price-scheduler.js';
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

await checkDefaultCredentials();

const app = createApp();

const server = app.listen(config.PORT, () => {
  console.log(`\n  ⚜  Gold API شغال على http://localhost:${config.PORT}`);
  const cs = codespacesOrigin(config.PORT);
  if (cs) console.log(`     Codespaces: ${cs}/api/health`);
  console.log(`     البيئة: ${config.NODE_ENV}`);
  console.log(`     العملة المحلية: ${config.LOCAL_CURRENCY}\n`);
  startPriceScheduler();
  void startBackupScheduler();
});

async function shutdown(signal: string) {
  console.log(`\n${signal} — إغلاق...`);
  stopPriceScheduler();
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
  console.error('[unhandledRejection]', reason);
});
