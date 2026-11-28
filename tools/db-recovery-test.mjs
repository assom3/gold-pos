/**
 * اختبار تعافي قاعدة البيانات — يقتل mysqld فعلياً أثناء عمل الـAPI ويتحقق من:
 *   1) القراءة تنجح تلقائياً بعد عودة القاعدة (بدون خطأ للمستخدم)
 *   2) إنشاء فاتورة أثناء الانقطاع ينجح مرة واحدة فقط
 *   3) إعادة إرسال نفس الفاتورة (نفس requestId) لا تكرّرها ولا تنقص المخزون مرتين
 *   4) طلبات متزامنة بنفس المفتاح تنتج فاتورة واحدة
 *   5) المخزون = الكمية الأصلية − المباع، دون تناقض
 *
 * ⚠ يقتل MySQL ويُنشئ فواتير. شغّله على API موصول بقاعدة اختبار (لا الحقيقية):
 *   API_BASE_URL=http://localhost:4100/api node tools/db-recovery-test.mjs
 * يتطلب مشرف MySQL (tools/mysql-supervisor.mjs) أو خدمة Windows لإعادة التشغيل.
 */
import { spawnSync } from 'node:child_process';

const BASE = (process.env.API_BASE_URL || 'http://localhost:4100/api').replace(/\/+$/, '');
const USER = process.env.QA_OWNER_USERNAME || 'admin';
const PASS = process.env.QA_OWNER_PASSWORD || 'Admin@2026';
let cookie = '';
let failed = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (cond, msg) => {
  console.log(`${cond ? '✓' : '✗'} ${msg}`);
  if (!cond) failed += 1;
};

async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

function killMysql() {
  const r = spawnSync('taskkill', ['/F', '/IM', 'mysqld.exe'], { encoding: 'utf8' });
  return r.status === 0;
}

async function waitMysqlDown(ms = 10_000) {
  const { createConnection } = await import('node:net');
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const up = await new Promise((res) => {
      const s = createConnection({ host: '127.0.0.1', port: 3306 });
      s.once('connect', () => (s.destroy(), res(true)));
      s.once('error', () => res(false));
    });
    if (!up) return true;
    await sleep(100);
  }
  return false;
}

const login = await call('POST', '/auth/login', { username: USER, password: PASS });
ok(login.status === 200, `login (${login.status})`);

const lookups = await call('GET', '/lookups?kind=PAYMENT_METHOD');
const paymentMethodId = lookups.json?.data?.[0]?.id;
ok(Number.isInteger(paymentMethodId), 'قراءة طرق الدفع');

const items = await call('GET', '/items?status=AVAILABLE&pageSize=50');
const pool = (items.json?.data?.rows ?? []).filter((i) => i.quantity >= 3);
ok(pool.length >= 3, `أصناف متاحة للاختبار (${pool.length})`);
const [a, b, c] = pool;
const qty = (id) => call('GET', `/items/${id}`).then((r) => r.json?.data?.quantity);
const salesCount = () => call('GET', '/sales?pageSize=1').then((r) => r.json?.data?.total);

const sale = (item, requestId, n = 1) => ({
  items: [{ itemId: item.id, quantity: n, unitPrice: 1000 }],
  paymentMethodId,
  requestId,
});
const run = `rt${Date.now().toString(36)}`;

const base = { a: await qty(a.id), b: await qty(b.id), c: await qty(c.id), sales: await salesCount() };

// ── 1) نفس المفتاح مرتان = فاتورة واحدة ──
const s1 = await call('POST', '/sales', sale(a, `${run}-dup`));
const s2 = await call('POST', '/sales', sale(a, `${run}-dup`));
ok(s1.status === 201 && s2.status === 201, 'بيع + إعادة إرسال بنفس المفتاح');
ok(s1.json?.data?.invoiceNo === s2.json?.data?.invoiceNo, `نفس الفاتورة (${s1.json?.data?.invoiceNo})`);
ok((await qty(a.id)) === base.a - 1, 'المخزون نقص مرة واحدة فقط');

// ── 2) طلبات متزامنة بنفس المفتاح ──
const racers = await Promise.all(
  Array.from({ length: 5 }, () => call('POST', '/sales', sale(b, `${run}-race`))),
);
const nos = new Set(racers.map((r) => r.json?.data?.invoiceNo));
ok(racers.every((r) => r.status === 201) && nos.size === 1, `5 طلبات متزامنة → فاتورة واحدة (${[...nos].join(',')})`);
ok((await qty(b.id)) === base.b - 1, 'المخزون نقص مرة واحدة بعد السباق');

// ── 3) قتل MySQL: قراءة + بيع أثناء الانقطاع ──
ok(killMysql(), 'تم قتل mysqld بالقوة (kill -9)');
ok(await waitMysqlDown(), 'المنفذ 3306 أُغلق');

const t0 = Date.now();
const [readDuring, saleDuring] = await Promise.all([
  call('GET', '/items?pageSize=5'),
  call('POST', '/sales', sale(c, `${run}-outage`)),
]);
const secs = ((Date.now() - t0) / 1000).toFixed(1);
ok(readDuring.status === 200, `قراءة أثناء الانقطاع نجحت بعد ${secs}ث (${readDuring.status})`);
ok(saleDuring.status === 201, `بيع أثناء الانقطاع نجح (${saleDuring.status} ${saleDuring.json?.error?.code ?? ''})`);

// إعادة إرسال نفس بيع الانقطاع (كأن المستخدم ضغط مرة ثانية) لا يكرره
const again = await call('POST', '/sales', sale(c, `${run}-outage`));
ok(again.json?.data?.invoiceNo === saleDuring.json?.data?.invoiceNo, 'إعادة إرسال بيع الانقطاع لا تكرره');

// ── 4) الاتساق النهائي ──
ok((await qty(c.id)) === base.c - 1, 'مخزون صنف الانقطاع نقص مرة واحدة');
ok((await salesCount()) === base.sales + 3, `عدد الفواتير الجديد = 3 (${(await salesCount()) - base.sales})`);
const health = await call('GET', '/health/db');
ok(health.status === 200 && health.json?.data?.ok, 'فحص /health/db سليم بعد التعافي');

console.log(failed === 0 ? '\n✓ نجحت كل الفحوص' : `\n✗ فشل ${failed} فحص`);
process.exit(failed === 0 ? 0 : 1);
