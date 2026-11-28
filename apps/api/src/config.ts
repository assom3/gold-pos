import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),

  DATABASE_URL: z.string().min(1),
  SESSION_SECRET: z.string().min(16, 'SESSION_SECRET قصير جداً'),
  SESSION_DAYS: z.coerce.number().int().positive().default(7),
  /** عدد الوكلاء (proxies) الموثوقين أمام التطبيق. 0 = التطبيق مكشوف مباشرة.
   *  لا ترفعه إلا إذا كان هناك وكيل حقيقي يعيد كتابة X-Forwarded-For. */
  TRUST_PROXY: z.coerce.number().int().min(0).max(10).default(0),
  APP_ORIGIN: z.string().default('http://localhost:5173'),

  GOLD_PRICE_PROVIDER: z.enum(['manual', 'api']).default('manual'),
  GOLD_PRICE_API_URL: z.string().default('https://goldapi.dev/api/v1'),
  GOLD_PRICE_API_KEY: z.string().optional(),
  /** فاصل التحديث التلقائي لسعر الأونصة بالدقائق — 0 يعطّل التحديث التلقائي */
  GOLD_PRICE_REFRESH_MINUTES: z.coerce.number().int().min(0).max(1440).default(10),

  FX_PROVIDER: z.enum(['manual', 'api']).default('manual'),
  FX_API_URL: z.string().optional(),
  FX_API_KEY: z.string().optional(),

  LOCAL_CURRENCY: z.string().default('LYD'),

  /** Fulus.ly — المزوّد الوحيد لأسعار الصرف (كاش USD/EUR + شهادات المصارف). التوثيق: https://fulus.ly/docs */
  FULUS_BASE_URL: z.string().default('https://fulus.ly/api/v1'),
  /** التوكن يبقى في الخادم فقط. بدونه يتعطل الجلب التلقائي وتبقى الإدخالات اليدوية. */
  FULUS_API_TOKEN: z.string().optional(),
  /** فاصل المزامنة بالدقائق (الأدنى 1). يُرفع تلقائياً إن لم تكفِ حصة الباقة اليومية. */
  FULUS_REFRESH_MINUTES: z.coerce.number().int().min(1).max(1440).default(10),
  /** حد الطلبات اليومي (يتجاوز المستنتَج من الباقة): Free=1, Basic=24, Pro=10000 */
  FULUS_DAILY_LIMIT: z.coerce.number().int().min(1).optional(),
  FULUS_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(10000),
  /** أدنى فاصل بين مزامنتين يدويتين (حماية الحصة) */
  FULUS_MANUAL_SYNC_GAP_MS: z.coerce.number().int().min(0).default(60000),

  /** مجلد النسخ الاحتياطية (افتراضياً backups/ في جذر المشروع) */
  BACKUP_DIR: z.string().optional(),
  /** مجلد إضافي تُنسخ إليه كل نسخة (قرص خارجي / مجلد سحابي) — اختياري */
  BACKUP_COPY_DIR: z.string().optional(),
  /** مسار mysqldump إن لم يُعثر عليه تلقائياً */
  BACKUP_MYSQLDUMP_PATH: z.string().optional(),
  /** off = تعطيل المجدول من البيئة (النسخ اليدوي يبقى متاحاً) */
  BACKUP_SCHEDULER: z.enum(['on', 'off']).default('on'),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error('✗ إعدادات البيئة غير صالحة:');
  for (const issue of parsed.error.issues) {
    console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

const isProd = parsed.data.NODE_ENV === 'production';

// قيم المثال الموثّقة لا تصلح للإنتاج — نرفض التشغيل بدل العمل بإعداد غير آمن
const PLACEHOLDER_SECRETS = ['change-me', 'replace-with', 'your-secret', 'codespaces-dev-only'];
if (isProd && PLACEHOLDER_SECRETS.some((p) => parsed.data.SESSION_SECRET.toLowerCase().includes(p))) {
  console.error('✗ SESSION_SECRET ما زال قيمة المثال. ضع قيمة عشوائية طويلة قبل التشغيل في الإنتاج.');
  process.exit(1);
}

/**
 * عناوين GitHub Codespaces المُعاد توجيهها (https://<name>-<port>.<domain>).
 * تُضاف تلقائياً في بيئة التطوير فقط عندما تكون متغيرات Codespaces موجودة.
 */
export function codespacesOrigin(port: number | string, env: NodeJS.ProcessEnv = process.env): string | null {
  const name = env.CODESPACE_NAME;
  const domain = env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN;
  if (!name || !domain) return null;
  return `https://${name}-${port}.${domain}`;
}

/** الأصول المسموح لها بالطلبات المعدِّلة وبـ CORS مع الكوكي — مصدر واحد للتطبيق كله */
function buildAllowedOrigins(): string[] {
  if (isProd) return [parsed.data!.APP_ORIGIN];
  const port = parsed.data!.PORT;
  const webPort = process.env.WEB_PORT ?? '5173';
  return [
    ...new Set(
      [
        parsed.data!.APP_ORIGIN,
        `http://localhost:${webPort}`,
        `http://127.0.0.1:${webPort}`,
        `http://localhost:${port}`,
        `http://127.0.0.1:${port}`,
        codespacesOrigin(webPort),
        codespacesOrigin(port),
      ].filter((o): o is string => Boolean(o)),
    ),
  ];
}

export const config = {
  ...parsed.data,
  isProd,
  allowedOrigins: buildAllowedOrigins(),
};
