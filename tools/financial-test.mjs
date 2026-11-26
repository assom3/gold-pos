/**
 * Financial integrity & concurrency test — gold-pos.
 *
 * Covers the money-critical paths against a LIVE API backed by an ISOLATED test database:
 *   - decimal-exact invoice totals (unitPrice rounding, Σ lineTotal = total)
 *   - decimal-exact purchase cost (gram price × net weight)
 *   - concurrent sales of the same piece (no overselling)
 *   - concurrent sales against a multi-quantity item (stock never negative)
 *   - concurrent cancellation of the same sale (stock restored exactly once)
 *   - profit report uses the cost captured at sale time
 *   - dashboard weights account for quantity
 *   - origin guard rejects foreign origins on mutating requests
 *
 * Every row created uses the QA- prefix; run `npm run db:cleanup-qa` afterwards.
 *
 * Run:  npm run test:financial
 * Env:  API_BASE_URL (default http://localhost:4000/api)
 *       QA_OWNER_USERNAME / QA_OWNER_PASSWORD / QA_SELLER_USERNAME / QA_SELLER_PASSWORD
 */

const BASE = (process.env.API_BASE_URL || 'http://localhost:4000/api').replace(/\/+$/, '');
const COOKIE = 'gold_session';
const OWNER = {
  username: process.env.QA_OWNER_USERNAME || 'admin',
  password: process.env.QA_OWNER_PASSWORD || 'Admin@2026',
};
const SELLER = {
  username: process.env.QA_SELLER_USERNAME || 'seller',
  password: process.env.QA_SELLER_PASSWORD || 'Seller@2026',
};
const QA = `QA-FIN-${Date.now()}`;

let passed = 0;
let failed = 0;

async function api(path, { method = 'GET', token, body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(token ? { Cookie: `${COOKIE}=${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, data: json?.data, error: json?.error, headers: res.headers };
}

async function login({ username, password }) {
  const res = await fetch(`${BASE}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (res.status !== 200) throw new Error(`login ${username} → HTTP ${res.status}`);
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE}=`));
  return decodeURIComponent(cookie.split(';')[0].slice(COOKIE.length + 1));
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function eq(actual, expected, label) {
  if (!Object.is(actual, expected)) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}\n      ${err?.message ?? err}`);
  }
}

function pieceBody(name, extra = {}) {
  return {
    type: 'PIECE',
    name,
    karat: 21,
    totalWeight: 5,
    stoneWeight: 0,
    inlaysWeight: 0,
    quantity: 1,
    purchaseCurrency: 'LYD',
    purchaseGramPrice: 300,
    ...extra,
  };
}

async function createItem(owner, name, extra) {
  const res = await api('/items', { method: 'POST', token: owner, body: pieceBody(name, extra) });
  eq(res.status, 201, `create item ${name} (${res.error?.message ?? ''})`);
  return res.data;
}

async function main() {
  console.log(`Financial test | ${BASE} | run=${QA}`);
  const owner = await login(OWNER);
  const seller = await login(SELLER);

  const methods = await api('/lookups?kind=PAYMENT_METHOD', { token: owner });
  const paymentMethodId = methods.data?.[0]?.id;
  assert(paymentMethodId, 'no PAYMENT_METHOD lookup — run db:seed first');

  // أسعار صالحة حتى تعمل لوحات التقييم
  await api('/prices', { method: 'POST', token: owner, body: { type: 'OUNCE', value: 2000 } });
  await api('/prices', { method: 'POST', token: owner, body: { type: 'FX', value: 6 } });

  const sale = (token, items, extra = {}) =>
    api('/sales', {
      method: 'POST',
      token,
      body: { items, paymentMethodId, customerName: `${QA}-sale`, profitMode: 'MANUAL', roundingStep: 0, ...extra },
    });

  console.log('\nالدقة المالية');

  await check('purchase cost: 80.25 × 1.14 g = 91.49 (not float 91.48)', async () => {
    const item = await createItem(owner, `${QA}-PURCHASE`, {
      totalWeight: 1.14,
      purchaseGramPrice: 80.25,
      purchaseCurrency: 'LYD',
    });
    eq(item.purchasePrice, 91.49, 'purchasePrice');
    eq(item.purchaseCostDinar, 91.49, 'purchaseCostDinar');
  });

  await check('purchase in USD: rounded total × fx', async () => {
    const item = await createItem(owner, `${QA}-PURCHASE-USD`, {
      totalWeight: 9,
      purchaseGramPrice: 65.5,
      purchaseCurrency: 'USD',
      purchaseFxRate: 7.123456,
    });
    eq(item.purchasePrice, 589.5, 'purchasePrice (USD)');
    eq(item.purchaseCostDinar, 4199.28, 'purchaseCostDinar (LYD)');
  });

  await check('invoice: unitPrice rounded to 2dp and total = Σ lineTotal', async () => {
    const a = await createItem(owner, `${QA}-INV-A`);
    const b = await createItem(owner, `${QA}-INV-B`, { quantity: 3, confirmSameWeight: true });
    const res = await sale(seller, [
      { itemId: a.id, quantity: 1, unitPrice: 1234.567 },
      { itemId: b.id, quantity: 3, unitPrice: 0.335 },
    ]);
    eq(res.status, 201, `create sale (${res.error?.message ?? ''})`);
    const byItem = new Map(res.data.items.map((l) => [l.itemId, l]));
    eq(byItem.get(a.id).unitPrice, 1234.57, 'line A unitPrice');
    eq(byItem.get(a.id).lineTotal, 1234.57, 'line A lineTotal');
    eq(byItem.get(b.id).unitPrice, 0.34, 'line B unitPrice');
    eq(byItem.get(b.id).lineTotal, 1.02, 'line B lineTotal');
    eq(res.data.total, 1235.59, 'invoice total');
  });

  await check('invoice: 1.005 → 1.01 (float Math.round gives 1.00)', async () => {
    const item = await createItem(owner, `${QA}-INV-HALF`);
    const res = await sale(seller, [{ itemId: item.id, quantity: 1, unitPrice: 1.005 }]);
    eq(res.status, 201, 'create sale');
    eq(res.data.total, 1.01, 'total');
  });

  await check('invoice: unitPrice that rounds to 0.00 is rejected', async () => {
    const item = await createItem(owner, `${QA}-INV-ZERO`);
    const res = await sale(seller, [{ itemId: item.id, quantity: 1, unitPrice: 0.004 }]);
    eq(res.status, 400, 'status');
    const detail = await api(`/items/${item.id}`, { token: owner });
    eq(detail.data.status, 'AVAILABLE', 'item untouched after rejected sale');
  });

  console.log('\nالتزامن');

  await check('20 concurrent sales of one piece → exactly 1 succeeds', async () => {
    const item = await createItem(owner, `${QA}-RACE-ONE`);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => sale(seller, [{ itemId: item.id, quantity: 1, unitPrice: 500 }])),
    );
    const ok = results.filter((r) => r.status === 201).length;
    const conflicts = results.filter((r) => r.status === 409).length;
    eq(ok, 1, 'successful sales');
    eq(conflicts, 19, '409 conflicts');
    const after = await api(`/items/${item.id}`, { token: owner });
    eq(after.data.quantity, 0, 'quantity');
    eq(after.data.status, 'SOLD', 'status');
  });

  await check('12 concurrent sales against quantity 5 → 5 succeed, stock 0', async () => {
    const item = await createItem(owner, `${QA}-RACE-QTY`, { quantity: 5, confirmSameWeight: true });
    const results = await Promise.all(
      Array.from({ length: 12 }, () => sale(seller, [{ itemId: item.id, quantity: 1, unitPrice: 400 }])),
    );
    eq(results.filter((r) => r.status === 201).length, 5, 'successful sales');
    const after = await api(`/items/${item.id}`, { token: owner });
    eq(after.data.quantity, 0, 'quantity never negative');
    eq(after.data.status, 'SOLD', 'status');
    const invoices = new Set(results.filter((r) => r.status === 201).map((r) => r.data.invoiceNo));
    eq(invoices.size, 5, 'unique invoice numbers');
  });

  await check('8 concurrent cancellations → 1 succeeds, stock restored once', async () => {
    const item = await createItem(owner, `${QA}-CANCEL`, { quantity: 2, confirmSameWeight: true });
    const created = await sale(seller, [{ itemId: item.id, quantity: 2, unitPrice: 300 }]);
    eq(created.status, 201, 'create sale');
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        api(`/sales/${created.data.id}/cancel`, { method: 'POST', token: owner, body: { reason: `${QA} race` } }),
      ),
    );
    eq(results.filter((r) => r.status === 200).length, 1, 'successful cancellations');
    eq(results.filter((r) => r.status === 400).length, 7, 'already-cancelled responses');
    const after = await api(`/items/${item.id}`, { token: owner });
    eq(after.data.quantity, 2, 'quantity restored exactly once');
    eq(after.data.status, 'AVAILABLE', 'status restored');
  });

  await check('seller cannot cancel a sale (403) and stock is untouched', async () => {
    const item = await createItem(owner, `${QA}-SELLER-CANCEL`);
    const created = await sale(seller, [{ itemId: item.id, quantity: 1, unitPrice: 300 }]);
    const res = await api(`/sales/${created.data.id}/cancel`, { method: 'POST', token: seller, body: { reason: 'nope nope' } });
    eq(res.status, 403, 'status');
    const after = await api(`/items/${item.id}`, { token: owner });
    eq(after.data.status, 'SOLD', 'still sold');
  });

  console.log('\nالسجل التاريخي والتقارير');

  await check('profit report keeps the cost captured at sale time', async () => {
    const item = await createItem(owner, `${QA}-SNAPSHOT`, {
      quantity: 3,
      confirmSameWeight: true,
      totalWeight: 2,
      purchaseGramPrice: 100, // تكلفة الوحدة 200.00
    });
    const created = await sale(seller, [{ itemId: item.id, quantity: 1, unitPrice: 500 }]);
    eq(created.status, 201, 'create sale');
    // تعديل سعر الشراء للقطع المتبقية بعد البيع
    const patch = await api(`/items/${item.id}`, {
      method: 'PATCH',
      token: owner,
      body: pieceBody(item.name, { quantity: 2, confirmSameWeight: true, totalWeight: 2, purchaseGramPrice: 150 }),
    });
    eq(patch.status, 200, `patch item (${patch.error?.message ?? ''})`);
    eq(patch.data.purchaseCostDinar, 300, 'new unit cost');
    const report = await api('/reports/profit', { token: owner });
    eq(report.status, 200, 'profit report');
    const row = report.data.rows.find((r) => r.invoiceNo === created.data.invoiceNo);
    assert(row, 'profit row missing');
    eq(row.cost, 200, 'row cost uses snapshot');
    eq(row.profit, 300, 'row profit');
  });

  await check('dashboard weights = Σ unit weight × quantity (matches inventory summary)', async () => {
    await createItem(owner, `${QA}-DASH-QTY`, { quantity: 4, confirmSameWeight: true, totalWeight: 3.333 });
    const [dash, inv] = await Promise.all([
      api('/dashboard', { token: owner }),
      api('/inventory/summary', { token: owner }),
    ]);
    eq(dash.status, 200, 'dashboard');
    eq(dash.data.inventory.totalWeight, inv.data.totals.totalWeight, 'dashboard totalWeight vs inventory');
    eq(dash.data.inventory.goldWeight, inv.data.totals.goldWeight, 'dashboard goldWeight vs inventory');
    eq(dash.data.inventory.units, inv.data.totals.units, 'dashboard units vs inventory');
  });

  console.log('\nالأمان');

  await check('mutating request from a foreign Origin is rejected', async () => {
    const res = await api('/prices', {
      method: 'POST',
      token: owner,
      body: { type: 'FX', value: 6 },
      headers: { Origin: 'https://evil.example.com' },
    });
    eq(res.status, 400, 'status');
  });

  await check('seller cannot set the ounce price (403)', async () => {
    const res = await api('/prices', { method: 'POST', token: seller, body: { type: 'OUNCE', value: 2100 } });
    eq(res.status, 403, 'status');
  });

  await check('unauthenticated access to sales is 401', async () => {
    const res = await api('/sales');
    eq(res.status, 401, 'status');
  });

  console.log(`\n=== Financial test: passed=${passed} failed=${failed} → ${failed === 0 ? 'PASS' : 'FAIL'} ===`);
  console.log('ℹ بيانات QA-FIN-* باقية في القاعدة؛ نظّفها بـ npm run db:cleanup-qa');
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('✗ fatal:', err?.message ?? err);
  process.exit(1);
});
