/**
 * اختبار تكامل أسعار الصرف (Fulus) — يشغّل خادم Fulus التجريبي (tools/fulus-mock.mjs) وAPI منفصلاً
 * على قاعدة اختبار، ثم يتحقق من: الجلب، الفئات، التجاوز اليدوي، الأعطال والتعافي، الحصة اليومية،
 * الجدولة التلقائية، عدم التداخل، السرية، والاستمرارية، وعدم كسر حسابات الأسعار.
 *
 *   FX_TEST_DATABASE_URL="mysql://user:pw@127.0.0.1:3306/gold_pos_fx_test" node tools/fx-integration-test.mjs
 * ⚠ لا تُشغّله على القاعدة الحقيقية: يُنشئ أسعاراً ويعدّل حالة المزامنة.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const apiDir = resolve(root, 'apps/api');
const DB = process.env.FX_TEST_DATABASE_URL;
if (!DB || /\/gold_pos(\?|$)/.test(DB)) {
  console.error('✗ حدّد FX_TEST_DATABASE_URL لقاعدة اختبار (ليست gold_pos الحقيقية).');
  process.exit(2);
}

const require = createRequire(resolve(apiDir, 'package.json'));
const { PrismaClient } = require('@prisma/client');
const db = new PrismaClient({ datasources: { db: { url: DB } } });

const MOCK_PORT = 4590;
const API_PORT = 4100;
const API = `http://127.0.0.1:${API_PORT}/api`;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const TOKEN = 'test-token-SECRET-123';
const USER = process.env.QA_OWNER_USERNAME || 'admin';
const PASS = process.env.QA_OWNER_PASSWORD || 'Admin@2026';
const SELLER = { u: process.env.QA_SELLER_USERNAME || 'seller', p: process.env.QA_SELLER_PASSWORD || 'Seller@2026' };

let pass = 0;
let fail = 0;
const ok = (cond, msg, extra) => {
  if (cond) pass += 1;
  else fail += 1;
  console.log(`${cond ? '  ✓' : '  ✗'} ${msg}${!cond && extra !== undefined ? `  → ${JSON.stringify(extra)}` : ''}`);
};
const section = (t) => console.log(`\n▸ ${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

let mockProc = null;
let apiProc = null;
let apiLog = '';

function startMock() {
  mockProc = spawn(process.execPath, [resolve(root, 'tools/fulus-mock.mjs'), String(MOCK_PORT)], {
    env: { ...process.env, MOCK_TOKEN: TOKEN },
    stdio: 'ignore',
  });
}

async function startApi(extraEnv = {}) {
  apiLog = '';
  const tsx = resolve(root, 'node_modules/tsx/dist/cli.mjs');
  apiProc = spawn(process.execPath, [tsx, 'src/index.ts'], {
    cwd: apiDir,
    env: {
      ...process.env,
      DATABASE_URL: DB,
      PORT: String(API_PORT),
      NODE_ENV: 'development',
      BACKUP_SCHEDULER: 'off',
      GOLD_PRICE_PROVIDER: 'manual',
      FULUS_BASE_URL: `${MOCK}/api/v1`,
      FULUS_API_TOKEN: TOKEN,
      FULUS_REFRESH_MINUTES: '10',
      FULUS_TIMEOUT_MS: '3000',
      FULUS_MANUAL_SYNC_GAP_MS: '0',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  apiProc.stdout.on('data', (d) => (apiLog += d));
  apiProc.stderr.on('data', (d) => (apiLog += d));
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`${API}/health`);
      if (r.ok) return;
    } catch {
      /* ينتظر */
    }
    await sleep(500);
  }
  throw new Error('API لم يبدأ');
}

async function stopApi() {
  if (!apiProc) return;
  apiProc.kill();
  await sleep(800);
  apiProc = null;
}

let cookie = '';
async function call(method, path, body, useCookie = cookie) {
  const res = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', ...(useCookie ? { cookie: useCookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const set = res.headers.get('set-cookie');
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* غير JSON */
  }
  return { status: res.status, json, text, set };
}
async function login(username, password) {
  const r = await call('POST', '/auth/login', { username, password }, '');
  return r.set ? r.set.split(';')[0] : '';
}
const ctl = (patch) => fetch(`${MOCK}/__control`, { method: 'POST', body: JSON.stringify(patch) });
const stats = async () => (await fetch(`${MOCK}/__stats`)).json();
const fxAll = async () => (await call('GET', '/fx')).json.data;
const rateOf = (all, key) => all.rates.find((r) => r.key === key);
const sync = async () => (await call('POST', '/fx/sync')).json?.data;
const current = async () => (await call('GET', '/prices/current')).json.data;
const resetSync = (data = {}) =>
  db.fxSync.upsert({
    where: { id: 1 },
    update: { plan: null, currencies: null, usageDay: null, usageCount: 0, eurBlockedDay: null, banksBlockedDay: null, nextAttemptAt: null, failures: 0, lastError: null, lastErrorKind: null, ...data },
    create: { id: 1, ...data },
  });
const usd = (all) => rateOf(all, 'USD:CASH');

try {
  startMock();
  await sleep(700);

  // ═══════════════ 0) بدون توكن ═══════════════
  section('0) Fulus غير مُفعّل (بدون FULUS_API_TOKEN)');
  await startApi({ FULUS_API_TOKEN: '' });
  cookie = await login(USER, PASS);
  ok(Boolean(cookie), 'تسجيل دخول المالك');
  let all = await fxAll();
  ok(all.status.configured === false, 'الحالة: configured=false');
  const noTok = await call('POST', '/fx/sync');
  ok(noTok.status === 400, 'المزامنة اليدوية مرفوضة برسالة واضحة', noTok.status);
  const man0 = await call('PUT', '/fx/USD:CASH/manual', { value: 9.5 });
  ok(man0.status === 200, 'الإدخال اليدوي يعمل بدون Fulus');
  const c0 = await current();
  ok(near(c0.fx.value, 9.5) && c0.fxMode === 'MANUAL', 'سعر USD الأساسي = اليدوي (9.5) والوضع يدوي', c0.fx);
  await stopApi();
  await db.fxRate.deleteMany();
  await db.fxRateHistory.deleteMany();

  // ═══════════════ 1) باقة Pro: كل الفئات ═══════════════
  section('1) جلب USD / EUR / شهادات المصارف (باقة Pro)');
  await resetSync();
  await ctl({ mode: 'ok', plan: 'pro', usd: 10.15, eur: 11.9, badRow: true });
  await startApi();
  cookie = await login(USER, PASS);
  const s1 = await sync();
  ok(s1.summary.ok.includes('USD cash') && s1.summary.ok.includes('EUR cash'), 'USD وEUR كاش نجحا', s1.summary);
  ok(s1.summary.ok.some((x) => x.startsWith('bank rates (5)')), 'تم جلب 5 مصارف وتجاهل الصف التالف', s1.summary.ok);
  all = await fxAll();
  ok(near(usd(all).active.value, 10.15) && usd(all).active.source === 'FULUS', 'USD كاش = 10.15 من FULUS');
  ok(near(rateOf(all, 'EUR:CASH').active.value, 11.9), 'EUR كاش = 11.9');
  const ncb = rateOf(all, 'USD:BANK:ncb');
  ok(ncb && near(ncb.active.value, 8.15) && ncb.bankNameAr === 'المصرف التجاري الوطني', 'مصرف ncb بالاسم العربي وسعره 8.15', ncb);
  ok(!rateOf(all, 'USD:BANK:bad'), 'الصف التالف لم يُحفظ');
  ok(all.status.plan === 'PRO' && all.status.dailyLimit === 10000, 'الباقة PRO والحد اليومي 10000');
  ok(all.status.effectiveIntervalMinutes === 10 && all.status.supportsConfiguredInterval, 'تحديث كل 10 دقائق مدعوم');
  ok(all.status.requestsToday === 4, `طلبات الدورة الأولى = 4 (currencies+3)`, all.status.requestsToday);
  let c = await current();
  ok(near(c.fx.value, 10.15) && c.fxMode === 'AUTO', 'prices/current.fx = 10.15 (تلقائي) — حسابات النظام تقرأ نفس القيمة');
  ok(c.fxCheque === null, 'سعر الصك غير معيَّن قبل اختيار مصرف (لا يُفترض أنه يساوي الكاش)');

  section('1b) فصل الكاش عن الصك المصدق');
  const pick = await call('PUT', '/fx/cheque/bank', { bank: 'ncb' });
  ok(pick.status === 200, 'اختيار مصرف الصك');
  c = await current();
  ok(c.fxCheque && near(c.fxCheque.value, 8.15) && c.fxCheque.bank === 'ncb' && c.fxCheque.source === 'FULUS', 'سعر الصك = 8.15 (مصرف ncb)', c.fxCheque);
  ok(!near(c.fxCheque.value, c.fx.value), 'سعر الصك ≠ سعر الكاش');
  const badBank = await call('PUT', '/fx/cheque/bank', { bank: 'nope' });
  ok(badBank.status === 400, 'مصرف غير موجود مرفوض');

  section('2) تغيّر السعر وتسجيله');
  await ctl({ usd: 10.3 });
  await sync();
  c = await current();
  ok(near(c.fx.value, 10.3), 'السعر الجديد 10.3 صار نشطاً');
  const h1 = (await call('GET', '/prices/history?type=FX')).json.data.total;
  await sync();
  const h2 = (await call('GET', '/prices/history?type=FX')).json.data.total;
  ok(h1 === h2, 'نفس السعر لا يُنشئ سجلاً مكرراً في PriceUpdate', [h1, h2]);
  const hist = (await call('GET', '/fx/history?key=USD:CASH')).json.data;
  ok(hist.total >= 2, 'السجل يحفظ القيم التاريخية', hist.total);

  // ═══════════════ 3) اليدوي ═══════════════
  section('3) الإدخال اليدوي وعدم الكتابة فوقه');
  const m = await call('PUT', '/fx/USD:CASH/manual', { value: 9.9 });
  ok(m.status === 200, 'إدخال USD يدوي 9.9 (عشري)');
  await ctl({ usd: 10.5, eur: 12.1 });
  await sync();
  all = await fxAll();
  ok(near(usd(all).active.value, 9.9) && usd(all).active.source === 'MANUAL', 'بعد المزامنة ما زال USD يدوياً 9.9');
  ok(usd(all).auto && near(usd(all).auto.value, 10.5), 'القيمة التلقائية تُحدَّث بالخلفية (10.5) دون تفعيلها');
  ok(near(rateOf(all, 'EUR:CASH').active.value, 12.1), 'EUR تلقائي يتحدث رغم أن USD يدوي (تجاوز لكل فئة)');
  c = await current();
  ok(near(c.fx.value, 9.9) && c.fxMode === 'MANUAL', 'حسابات النظام (prices/current) تستعمل اليدوي 9.9');
  const back = await call('POST', '/fx/USD:CASH/auto');
  ok(back.status === 200, 'العودة للتلقائي');
  c = await current();
  ok(near(c.fx.value, 10.5) && c.fxMode === 'AUTO', 'آخر سعر Fulus (10.5) صار نشطاً فوراً', c.fx);

  const mc = await call('PUT', '/fx/USD:CHEQUE/manual', { value: 8.4 });
  c = await current();
  ok(mc.status === 200 && near(c.fxCheque.value, 8.4) && c.fxCheque.source === 'MANUAL', 'سعر الصك يدوي 8.4');
  await ctl({ banks: { ncb: 8.2 } });
  await sync();
  c = await current();
  ok(near(c.fxCheque.value, 8.4), 'الصك اليدوي لا تكتب فوقه المزامنة');
  await call('POST', '/fx/USD:CHEQUE/auto');
  c = await current();
  ok(near(c.fxCheque.value, 8.2) && c.fxCheque.source === 'FULUS', 'العودة لتلقائي الصك = سعر المصرف المختار (8.2)', c.fxCheque);

  await call('PUT', '/fx/USD:BANK:aman/manual', { value: 8.5 });
  await ctl({ banks: { aman: 8.19 } });
  await sync();
  all = await fxAll();
  ok(near(rateOf(all, 'USD:BANK:aman').active.value, 8.5) && near(rateOf(all, 'USD:BANK:aman').auto.value, 8.19), 'سعر مصرف يدوي محفوظ، والتلقائي يتحدث خلفه');

  section('3b) التحقق من المدخلات والصلاحيات');
  ok((await call('PUT', '/fx/USD:CASH/manual', { value: 0 })).status === 422, 'صفر مرفوض');
  ok((await call('PUT', '/fx/USD:CASH/manual', { value: 5000 })).status === 422, 'قيمة خارج النطاق مرفوضة');
  ok((await call('PUT', '/fx/USD:CASH/manual', { value: 'abc' })).status === 422, 'نص مرفوض');
  ok((await call('PUT', '/fx/XYZ:CASH/manual', { value: 9 })).status === 422, 'مفتاح غير صالح مرفوض');
  const sellerCookie = await login(SELLER.u, SELLER.p);
  ok((await call('PUT', '/fx/USD:CASH/manual', { value: 9 }, sellerCookie)).status === 403, 'البائع لا يضبط الأسعار (403)');
  ok((await call('GET', '/fx', undefined, sellerCookie)).status === 200, 'البائع يقرأ الأسعار');
  ok((await call('GET', '/fx', undefined, '')).status === 401, 'بدون دخول 401');

  // ═══════════════ 4) الأعطال والتعافي ═══════════════
  section('4) الأعطال: القيم الصالحة تبقى، لا أصفار، وتعافٍ تلقائي');
  await call('POST', '/fx/USD:CASH/auto');
  await ctl({ mode: 'ok', usd: 10.6 });
  await sync();
  const before = await fxAll();
  const keep = near(usd(before).active.value, 10.6);
  ok(keep, 'خط أساس: USD = 10.6');

  const failCases = [
    ['auth', 'auth', 'توكن مرفوض 401'],
    ['ratelimit', 'rate_limit', 'تجاوز الحد 429'],
    ['server', 'server', 'خطأ خادم 503'],
    ['garbage', 'invalid', 'رد ليس JSON'],
    ['invalid', 'invalid', 'قيمة rate غير رقمية'],
    ['badrate', 'invalid', 'قيمة 0'],
  ];
  for (const [mode, kind, label] of failCases) {
    await ctl({ mode });
    const r = await sync();
    const a = await fxAll();
    const kinds = r.summary.failed.map((f) => f.kind);
    ok(kinds.includes(kind), `${label}: الخطأ مصنّف ${kind}`, kinds);
    ok(near(usd(a).active.value, 10.6) && near(rateOf(a, 'EUR:CASH').active.value, 12.1), `${label}: القيم الصالحة بقيت (لا صفر)`);
    ok(!JSON.stringify(a).includes(TOKEN), `${label}: التوكن غير ظاهر في استجابة الـAPI`);
    ok(a.status.lastError && !a.status.lastError.includes(TOKEN), `${label}: lastError مسجّل بلا توكن`, a.status.lastError);
  }

  await ctl({ mode: 'timeout' });
  const t0 = Date.now();
  const rt = await sync();
  const tms = Date.now() - t0;
  ok(rt.summary.failed.some((f) => f.kind === 'timeout'), `مهلة منتهية مصنّفة timeout (بعد ${tms}ms)`);
  ok(tms < 6000, `توقفت الدورة بعد أول مهلة (لا تتراكم مهل: ${tms}ms)`);
  ok((await call('GET', '/health')).status === 200, 'الـAPI ما زال يستجيب أثناء عطل Fulus');

  await ctl({ mode: 'auth' });
  await sync();
  const sAuth = (await fxAll()).status;
  const waitMin = (new Date(sAuth.nextAttemptAt).getTime() - Date.now()) / 60000;
  ok(waitMin >= 55, `بعد رفض التوكن لا نُلحّ: المحاولة التالية بعد ~${Math.round(waitMin)} دقيقة`);
  ok(sAuth.failures >= 1, 'عدّاد الإخفاق يزيد', sAuth.failures);

  await ctl({ mode: 'ratelimit' });
  await db.fxSync.update({ where: { id: 1 }, data: { nextAttemptAt: null } });
  await sync();
  const sRl = (await fxAll()).status;
  const waitRl = (new Date(sRl.nextAttemptAt).getTime() - Date.now()) / 3600000;
  ok(waitRl > 0 && waitRl <= 24.1, `بعد 429 المحاولة التالية عند تجدد الحصة (بعد ~${waitRl.toFixed(1)} ساعة)`);

  await ctl({ mode: 'ok', usd: 10.7 });
  const rec = await sync();
  const aRec = await fxAll();
  ok(rec.summary.ok.includes('USD cash') && near(usd(aRec).active.value, 10.7), 'التعافي: عاد Fulus فتحدّث السعر 10.7');
  ok(aRec.status.failures === 0 && aRec.status.lastError === null, 'التعافي يصفّر العدّاد والخطأ');

  // ═══════════════ 5) الباقات والحصة اليومية ═══════════════
  section('5) الحصة اليومية حسب الباقة (Free=1 / Basic=24 / Pro=10000)');
  await ctl({ mode: 'ok', plan: 'basic' });
  await resetSync();
  await db.fxRate.updateMany({ data: { unavailable: null } });
  await sync();
  let st = (await fxAll()).status;
  ok(st.plan === 'BASIC' && st.dailyLimit === 24, 'اكتشاف Basic (3 عملات) والحد 24');
  ok(st.effectiveIntervalMinutes > 10 && !st.supportsConfiguredInterval, `Basic لا تدعم 10 دقائق: الفاصل الفعلي ${st.effectiveIntervalMinutes} دقيقة`, st.effectiveIntervalMinutes);
  all = await fxAll();
  ok(all.rates.filter((r) => r.category === 'BANK' && r.auto).length >= 3, 'Basic: مصارف متاحة');

  await ctl({ plan: 'free' });
  await resetSync();
  const reqBefore = (await stats()).total;
  await sync();
  st = (await fxAll()).status;
  ok(st.plan === 'FREE' && st.dailyLimit === 1, 'اكتشاف Free والحد 1');
  const second = await sync();
  const reqAfter = (await stats()).total;
  ok(second.summary.requests === 0, 'Free: الحصة (1) استُهلكت فلا طلب جديداً يخرج', second.summary);
  ok(reqAfter - reqBefore <= 1 + 1, 'لم تُرسل طلبات تتجاوز الحصة', reqAfter - reqBefore);
  all = await fxAll();
  ok(rateOf(all, 'EUR:CASH').unavailable === 'PLAN', 'EUR غير متاح في باقة Free ويُعلَّم unavailable=PLAN', rateOf(all, 'EUR:CASH').unavailable);

  // ═══════════════ 6) عدم التداخل ═══════════════
  section('6) عدم تداخل دورتين');
  await ctl({ mode: 'ok', plan: 'pro' });
  await resetSync();
  const pre = (await stats()).total;
  const results = await Promise.all(Array.from({ length: 6 }, () => call('POST', '/fx/sync')));
  const post = (await stats()).total;
  const ran = results.filter((r) => r.json?.data?.summary?.ran).length;
  const busy = results.filter((r) => r.json?.data?.summary?.skipped === 'busy').length;
  ok(ran === 1 && busy === 5, `6 طلبات متزامنة → دورة واحدة فقط (ran=${ran}, busy=${busy})`);
  ok(post - pre <= 4, `طلبات Fulus لا تتضاعف (${post - pre})`);

  // ═══════════════ 7) الاستمرارية ═══════════════
  section('7) الاستمرارية بعد إعادة التشغيل');
  await call('PUT', '/fx/EUR:CASH/manual', { value: 12.34 });
  const snap = await fxAll();
  await stopApi();
  await startApi();
  cookie = await login(USER, PASS);
  const after = await fxAll();
  ok(near(rateOf(after, 'EUR:CASH').active.value, 12.34) && rateOf(after, 'EUR:CASH').mode === 'MANUAL', 'اليدوي محفوظ بعد إعادة التشغيل');
  ok(after.rates.length === snap.rates.length, 'كل الأسعار محفوظة في القاعدة');

  // ═══════════════ 8) الجدولة التلقائية ═══════════════
  section('8) الجدولة التلقائية في الخادم (بدون أي مستخدم)');
  await stopApi();
  await call('POST', '/auth/logout').catch(() => undefined);
  await resetSync();
  await ctl({ mode: 'ok', plan: 'pro', usd: 11.0 });
  const sched0 = (await stats()).total;
  await startApi({ FULUS_REFRESH_MINUTES: '1' }); // أدنى فاصل مسموح للاختبار
  await sleep(12000);
  const sched1 = (await stats()).total;
  ok(sched1 - sched0 >= 3, `الدورة الأولى تلقائية عند الإقلاع (طلبات: ${sched1 - sched0}) دون تسجيل دخول`);
  const stA = await db.fxSync.findUnique({ where: { id: 1 } });
  const gapMin = (stA.nextAttemptAt.getTime() - stA.lastAttemptAt.getTime()) / 60000;
  ok(gapMin >= 0.9 && gapMin <= 1.2, `الموعد التالي بعد الفاصل المضبوط (${gapMin.toFixed(2)} دقيقة)`);
  console.log('    … انتظار الدورة التلقائية الثانية (~65 ثانية)');
  await ctl({ usd: 11.1 });
  await sleep(66000);
  const sched2 = (await stats()).total;
  ok(sched2 - sched1 >= 3, `الدورة الثانية جرت تلقائياً (طلبات: ${sched2 - sched1})`);
  cookie = await login(USER, PASS);
  ok(near((await current()).fx.value, 11.1), 'والسعر الجديد 11.1 ظهر في النظام تلقائياً');
  await stopApi();

  // ═══════════════ 9) خادم Fulus الحقيقي: التوثيق ═══════════════
  section('9) خادم Fulus الحقيقي (بتوكن غير صالح): رفض المصادقة');
  await resetSync();
  await startApi({ FULUS_BASE_URL: 'https://fulus.ly/api/v1', FULUS_API_TOKEN: 'invalid-token-for-test' });
  cookie = await login(USER, PASS);
  const real = await sync();
  ok(real.summary.failed.some((f) => f.kind === 'auth'), 'fulus.ly الحقيقي رفض التوكن (401) وصُنّف auth', real.summary);
  ok(real.summary.ok.length === 0, 'لم يُحفظ شيء من رد خطأ');
  ok(!apiLog.includes('invalid-token-for-test'), 'التوكن لا يظهر في سجلات الخادم');
  await stopApi();

  // ═══════════════ 10) حسابات التسعير ═══════════════
  section('10) حسابات التسعير الحالية لم تتأثر');
  await resetSync();
  await ctl({ mode: 'ok', plan: 'pro', usd: 10.0 });
  await startApi();
  cookie = await login(USER, PASS);
  await call('POST', '/prices', { type: 'OUNCE', value: 3000 });
  await call('PUT', '/fx/USD:CASH/manual', { value: 10 });
  const tbl = (await call('GET', '/prices/table')).json.data;
  const row21 = tbl.table.rows.find((r) => r.karat === 21);
  const expected = (3000 * 10 * (21 / 24)) / 31.1034768;
  ok(row21 && Math.abs(row21.pricePerGramRaw - expected) < 0.05, `سعر غرام 21 = ${row21?.pricePerGramRaw?.toFixed(3)} (المتوقع ${expected.toFixed(3)})`);
  const oldFx = await call('POST', '/prices', { type: 'FX', value: 9.7 });
  const a10 = await fxAll();
  ok(oldFx.status === 201 && usd(a10).mode === 'MANUAL' && near(usd(a10).active.value, 9.7), 'الإدخال اليدوي القديم (شاشة الأسعار) يثبّت USD على اليدوي ولا تكتب فوقه المزامنة');
} catch (err) {
  fail += 1;
  console.error('\n✗ خطأ غير متوقع في الاختبار:', err);
} finally {
  await stopApi();
  mockProc?.kill();
  await db.$disconnect();
  console.log(`\n${fail === 0 ? '✓' : '✗'} النتيجة: ${pass} نجحت، ${fail} فشلت`);
  process.exit(fail === 0 ? 0 : 1);
}
