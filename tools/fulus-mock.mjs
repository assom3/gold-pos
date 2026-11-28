/**
 * خادم Fulus تجريبي يطبّق المواصفة الرسمية (https://fulus.ly/fulus-openapi-en.yaml) لاختبار التكامل
 * دون توكن حقيقي: المصادقة Bearer، /rates/current، /rates/banks، /currencies، وأخطاء 401/403/404/429/5xx.
 *
 *   node tools/fulus-mock.mjs [port=4590]
 * التحكم أثناء الاختبار:  POST /__control  { mode, plan, usd, eur, banks }
 *   mode: ok | auth | forbidden | ratelimit | timeout | invalid | garbage | server | notfound | badrate
 *   plan: free | basic | pro   (يحدد العملات والمصارف المتاحة كما في الباقات الحقيقية)
 * الإحصاء:  GET /__stats  →  عدد الطلبات لكل مسار
 */
import { createServer } from 'node:http';

const PORT = Number(process.argv[2] ?? 4590);
const TOKEN = process.env.MOCK_TOKEN ?? 'test-token';

const BANKS = {
  ncb: ['National Commercial Bank', 'المصرف التجاري الوطني', 8.15],
  aman: ['Aman Bank', 'مصرف الأمان', 8.18],
  sahara: ['Sahara Bank', 'مصرف الصحارى', 8.2],
  alwaha: ['Al Waha Bank', 'مصرف الواحة', 8.25],
  wahda: ['Wahda Bank', 'مصرف الوحدة', 8.3],
};

const state = {
  mode: 'ok',
  plan: 'pro',
  usd: 10.15,
  eur: 11.9,
  banks: Object.fromEntries(Object.entries(BANKS).map(([k, v]) => [k, v[2]])),
  stats: {},
};

const PLAN_CURRENCIES = { free: ['USD'], basic: ['USD', 'EUR', 'GBP'], pro: ['USD', 'EUR', 'GBP', 'TRY', 'EGP', 'TND', 'SAR', 'AED'] };
const PLAN_BANKS = { free: [], basic: ['ncb', 'aman', 'sahara'], pro: Object.keys(BANKS) };

const now = () => new Date().toISOString().replace('Z', '+00:00');
const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;

  if (path === '/__control' && req.method === 'POST') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const patch = JSON.parse(raw || '{}');
      if (patch.banks) patch.banks = { ...state.banks, ...patch.banks };
      Object.assign(state, patch);
      send(res, 200, { ok: true, mode: state.mode, plan: state.plan });
    });
    return;
  }
  if (path === '/__stats') return send(res, 200, state.stats);

  const key = path + (url.search ? '?' + url.searchParams.get('currency') + ':' + (url.searchParams.get('rate_type') ?? '') : '');
  state.stats[path] = (state.stats[path] ?? 0) + 1;
  state.stats.total = (state.stats.total ?? 0) + 1;
  void key;

  if (!path.startsWith('/api/v1/')) return send(res, 404, { error: 'not found' });

  const auth = req.headers.authorization ?? '';
  if (state.mode === 'auth' || auth !== `Bearer ${TOKEN}`) return send(res, 401, { message: 'Unauthenticated.' });
  if (state.mode === 'ratelimit') return send(res, 429, { error: 'Rate limit exceeded. Please try again later.' });
  if (state.mode === 'server') return send(res, 503, { error: 'unavailable' });
  if (state.mode === 'timeout') return; // لا رد أبداً
  if (state.mode === 'garbage') return send(res, 200, '<html>not json</html>');
  if (state.mode === 'forbidden') return send(res, 403, { error: 'No active subscription' });

  const currencies = PLAN_CURRENCIES[state.plan];
  const allowedBanks = PLAN_BANKS[state.plan];

  if (path === '/api/v1/currencies') {
    return send(res, 200, { currencies: currencies.map((c) => ({ code: c, name: c, symbol: c, pair: `${c}/LYD` })), total: currencies.length });
  }

  if (path === '/api/v1/rates/current') {
    const currency = (url.searchParams.get('currency') ?? 'USD').toUpperCase();
    const type = url.searchParams.get('rate_type') ?? 'cash';
    if (!currencies.includes(currency)) return send(res, 403, { error: 'This currency is not available on your plan' });
    if (state.mode === 'notfound') return send(res, 404, { error: 'No rate data found' });
    if (state.mode === 'invalid') return send(res, 200, { data: { currency, rate: 'abc', timestamp: now() } });
    if (state.mode === 'badrate') return send(res, 200, { data: { currency, rate: 0, timestamp: now() } });
    if (type === 'cash') {
      const rate = currency === 'USD' ? state.usd : currency === 'EUR' ? state.eur : 7;
      return send(res, 200, { data: { currency, rate, timestamp: now() } });
    }
    return send(res, 400, { error: 'use /rates/banks' });
  }

  if (path === '/api/v1/rates/banks') {
    if (allowedBanks.length === 0) return send(res, 403, { error: 'This resource is not available on your plan' });
    if (state.mode === 'notfound') return send(res, 404, { error: 'No rate data found' });
    if (state.mode === 'invalid') return send(res, 200, { data: [{ currency: 'USD', bank: 'ncb', rate: 'x', timestamp: now() }] });
    const rows = allowedBanks.map((slug) => ({
      currency: 'USD',
      bank: slug,
      bank_name: BANKS[slug][0],
      bank_name_ar: BANKS[slug][1],
      rate: state.mode === 'badrate' ? 0 : state.banks[slug],
      rate_type: 'bank',
      timestamp: now(),
    }));
    // صف تالف مع الصفوف الصالحة: يجب أن يُتجاهل دون إسقاط الباقي
    if (state.mode === 'ok' && state.badRow) rows.push({ currency: 'USD', bank: 'bad', rate: -5, timestamp: now() });
    return send(res, 200, { data: rows });
  }

  return send(res, 404, { error: 'not found' });
}).listen(PORT, '127.0.0.1', () => console.log(`fulus-mock on ${PORT}`));
