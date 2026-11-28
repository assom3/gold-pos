import { prisma } from '../db.js';
import { config } from '../config.js';
import {
  FulusError,
  fetchBankRates,
  fetchCashRate,
  fetchCurrencies,
  isFulusConfigured,
  redact,
} from './fulus.js';
import { EUR_CASH, USD_CASH, applyAutoRate, bankKey, ensureBaseRows, markUnavailable } from './fx.js';

/**
 * مزامنة أسعار الصرف من Fulus.ly (المزوّد الوحيد).
 *  - كل دورة: USD كاش + EUR كاش + كل شهادات المصارف (3 طلبات كحد أقصى)
 *  - تعمل في الخادم دون أي مستخدم، ولا تتداخل دورتان (قفل داخلي + nextAttemptAt في القاعدة)
 *  - الحصة اليومية مُراقَبة: الباقات Free=1 / Basic=24 / Pro=10000 طلب يومياً (https://fulus.ly/help)،
 *    ويتجدد العداد منتصف الليل بتوقيت UTC+2. لا نتجاوز الحصة أبداً؛ إن لم تكفِ نرفع الفاصل تلقائياً.
 */

const PLAN_LIMITS = { FREE: 1, BASIC: 24, PRO: 10_000 } as const;
type Plan = keyof typeof PLAN_LIMITS;

const DAY_OFFSET_MS = 2 * 3_600_000; // UTC+2

const dayOf = (t = Date.now()): string => new Date(t + DAY_OFFSET_MS).toISOString().slice(0, 10);
/** بداية اليوم التالي بتوقيت UTC+2 (لحظة تجدد الحصة) */
function nextMidnightMs(t = Date.now()): number {
  const d = new Date(t + DAY_OFFSET_MS);
  d.setUTCHours(24, 0, 30, 0); // 30 ثانية هامش
  return d.getTime() - DAY_OFFSET_MS;
}

function planFromCurrencies(codes: string[]): Plan {
  if (codes.length <= 1) return 'FREE';
  if (codes.length <= 3) return 'BASIC';
  return 'PRO';
}

export interface SyncSummary {
  ran: boolean;
  skipped?: 'not_configured' | 'busy' | 'not_due' | 'budget' | 'too_soon';
  ok: string[];
  failed: Array<{ what: string; kind: string }>;
  requests: number;
}

let inFlight = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let stopped = true;

async function loadSync() {
  return prisma.fxSync.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
}

export interface SyncPlanInfo {
  plan: Plan | null;
  dailyLimit: number | null;
  requestsPerCycle: number;
  intervalMinutes: number;
  cyclesPerDay: number | null;
}

/** حساب الفاصل الفعلي من الحصة اليومية: لا نخطط لأكثر مما تسمح به الباقة */
export function planInfo(plan: Plan | null, currencies: string[] | null): SyncPlanInfo {
  const limit = config.FULUS_DAILY_LIMIT ?? (plan ? PLAN_LIMITS[plan] : null);
  const hasEur = currencies ? currencies.includes('EUR') : true;
  const banks = plan !== 'FREE';
  const perCycle = 1 + (hasEur ? 1 : 0) + (banks ? 1 : 0);
  const configured = config.FULUS_REFRESH_MINUTES;

  if (limit === null) {
    return { plan, dailyLimit: null, requestsPerCycle: perCycle, intervalMinutes: configured, cyclesPerDay: null };
  }
  // نحجز طلباً واحداً يومياً لفحص الباقة (/currencies)
  const cycles = Math.max(1, Math.floor((limit - 1) / perCycle));
  const minInterval = Math.ceil(1440 / cycles);
  return {
    plan,
    dailyLimit: limit,
    requestsPerCycle: perCycle,
    intervalMinutes: Math.max(configured, minInterval),
    cyclesPerDay: Math.floor(1440 / Math.max(configured, minInterval)),
  };
}

function backoffMinutes(failures: number, intervalMinutes: number): number {
  // 1, 2, 4, 8, 16, 32 دقيقة… وبحد أقصى الفاصل العادي (أو ساعة)
  return Math.min(2 ** Math.max(0, failures - 1), 60, Math.max(1, intervalMinutes));
}

function safeMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return redact(text).slice(0, 240);
}

export async function runFxSync(trigger: 'startup' | 'schedule' | 'manual'): Promise<SyncSummary> {
  const summary: SyncSummary = { ran: false, ok: [], failed: [], requests: 0 };
  if (!isFulusConfigured()) return { ...summary, skipped: 'not_configured' };
  if (inFlight) return { ...summary, skipped: 'busy' };
  inFlight = true;

  try {
    await ensureBaseRows();
    let sync = await loadSync();
    const now = Date.now();

    if (trigger === 'manual' && sync.lastAttemptAt && now - sync.lastAttemptAt.getTime() < config.FULUS_MANUAL_SYNC_GAP_MS) {
      return { ...summary, skipped: 'too_soon' };
    }
    if (trigger !== 'manual' && sync.nextAttemptAt && sync.nextAttemptAt.getTime() > now + 1000) {
      return { ...summary, skipped: 'not_due' };
    }

    // عداد اليوم (UTC+2)
    const today = dayOf();
    let usage = sync.usageDay === today ? sync.usageCount : 0;
    const knownCurrencies = sync.currencies ? sync.currencies.split(',').filter(Boolean) : null;
    let plan = (sync.plan as Plan | null) ?? null;
    let currencies = knownCurrencies;

    const limitNow = (): number | null => config.FULUS_DAILY_LIMIT ?? (plan ? PLAN_LIMITS[plan] : null);
    const hasBudget = (): boolean => {
      const l = limitNow();
      return l === null || usage < l;
    };
    const countRequest = async () => {
      usage += 1;
      summary.requests += 1;
      await prisma.fxSync.update({ where: { id: 1 }, data: { usageDay: today, usageCount: usage } });
    };

    summary.ran = true;
    await prisma.fxSync.update({ where: { id: 1 }, data: { lastAttemptAt: new Date(now) } });

    let rateLimited = false;
    let authBroken = false;
    let halted = false; // مهلة/شبكة/خطأ خادم: نوقف بقية الدورة بدل إغراق المزوّد وإهدار الحصة
    const fetchedAt = new Date();

    const attempt = async <T>(what: string, fn: () => Promise<T>): Promise<T | null> => {
      if (rateLimited || authBroken || halted) return null;
      if (!hasBudget()) {
        summary.failed.push({ what, kind: 'budget' });
        return null;
      }
      await countRequest();
      try {
        return await fn();
      } catch (err) {
        const kind = err instanceof FulusError ? err.kind : 'invalid';
        summary.failed.push({ what, kind });
        if (kind === 'rate_limit') rateLimited = true;
        if (kind === 'auth') authBroken = true;
        if (kind === 'timeout' || kind === 'network' || kind === 'server') halted = true;
        console.warn(`[fx] ${what}: ${safeMessage(err)}`);
        await prisma.fxSync
          .update({ where: { id: 1 }, data: { lastError: `${what}: ${safeMessage(err)}`.slice(0, 255), lastErrorKind: kind } })
          .catch(() => undefined);
        if (kind === 'forbidden') return 'FORBIDDEN' as unknown as T;
        return null;
      }
    };

    // 1) اكتشاف الباقة عند الجهل بها، ثم مرة يومياً (إلا Free: حصتها طلب واحد فلا نهدره)
    if (!plan || (plan !== 'FREE' && sync.usageDay !== today)) {
      const codes = await attempt('currencies', () => fetchCurrencies());
      if (Array.isArray(codes)) {
        currencies = codes;
        plan = planFromCurrencies(codes);
        await prisma.fxSync.update({ where: { id: 1 }, data: { plan, currencies: codes.join(',') } });
      }
    }
    sync = await loadSync();

    // 2) USD كاش
    const usd = await attempt('USD cash', () => fetchCashRate('USD'));
    if (usd && usd !== ('FORBIDDEN' as unknown)) {
      const r = usd as Awaited<ReturnType<typeof fetchCashRate>>;
      await applyAutoRate({ key: USD_CASH, currency: 'USD', category: 'CASH', value: r.rate, sourceAt: r.sourceAt, fetchedAt });
      summary.ok.push('USD cash');
    }

    // 3) EUR كاش (إن كانت ضمن الباقة)
    const eurBlocked = sync.eurBlockedDay === today || (currencies && !currencies.includes('EUR'));
    if (!eurBlocked) {
      const eur = await attempt('EUR cash', () => fetchCashRate('EUR'));
      if (eur === ('FORBIDDEN' as unknown)) {
        await prisma.fxSync.update({ where: { id: 1 }, data: { eurBlockedDay: today } });
        await markUnavailable(EUR_CASH, 'PLAN');
      } else if (eur) {
        const r = eur as Awaited<ReturnType<typeof fetchCashRate>>;
        await applyAutoRate({ key: EUR_CASH, currency: 'EUR', category: 'CASH', value: r.rate, sourceAt: r.sourceAt, fetchedAt });
        summary.ok.push('EUR cash');
      }
    } else {
      await markUnavailable(EUR_CASH, 'PLAN');
    }

    // 4) شهادات المصارف (طلب واحد لكل المصارف المسموحة في الباقة)
    if (sync.banksBlockedDay !== today && plan !== 'FREE') {
      const banks = await attempt('bank rates', () => fetchBankRates());
      if (banks === ('FORBIDDEN' as unknown)) {
        await prisma.fxSync.update({ where: { id: 1 }, data: { banksBlockedDay: today } });
      } else if (banks) {
        const b = banks as Awaited<ReturnType<typeof fetchBankRates>>;
        for (const row of b.rows) {
          await applyAutoRate({
            key: bankKey(row.bank),
            currency: 'USD',
            category: 'BANK',
            bank: row.bank,
            bankNameEn: row.bankNameEn,
            bankNameAr: row.bankNameAr,
            value: row.rate,
            sourceAt: row.sourceAt,
            fetchedAt,
          });
        }
        summary.ok.push(`bank rates (${b.rows.length})`);
        if (b.skipped > 0) console.warn(`[fx] تجاهل ${b.skipped} صف مصرف غير صالح`);
      }
    }

    // 5) نتيجة الدورة وموعد التالية
    const info = planInfo(plan, currencies);
    const anyOk = summary.ok.length > 0;
    const allFailed = !anyOk && summary.failed.length > 0;
    let nextMs = Date.now() + info.intervalMinutes * 60_000;
    let failures = sync.failures;

    if (anyOk) {
      failures = 0;
    } else if (allFailed) {
      failures += 1;
      nextMs = Date.now() + backoffMinutes(failures, info.intervalMinutes) * 60_000;
    }
    const limit = limitNow();
    const outOfBudget = limit !== null && usage >= limit;
    if (rateLimited || outOfBudget) nextMs = Math.max(nextMs, nextMidnightMs());
    if (authBroken) nextMs = Math.max(nextMs, Date.now() + 60 * 60_000); // لا نُلحّ بتوكن مرفوض

    await prisma.fxSync.update({
      where: { id: 1 },
      data: {
        nextAttemptAt: new Date(nextMs),
        failures,
        ...(anyOk ? { lastSuccessAt: new Date(), lastError: summary.failed.length ? undefined : null, lastErrorKind: summary.failed.length ? undefined : null } : {}),
      },
    });

    if (summary.ok.length > 0) {
      console.log(`[fx] ${trigger}: ${summary.ok.join(', ')} · طلبات اليوم ${usage}${limit ? `/${limit}` : ''}`);
    }
    return summary;
  } catch (err) {
    console.error('[fx] فشل غير متوقع في المزامنة:', safeMessage(err));
    summary.failed.push({ what: 'sync', kind: 'internal' });
    return summary;
  } finally {
    inFlight = false;
  }
}

async function scheduleNext(): Promise<void> {
  if (stopped) return;
  let delay = config.FULUS_REFRESH_MINUTES * 60_000;
  try {
    const sync = await loadSync();
    if (sync.nextAttemptAt) delay = sync.nextAttemptAt.getTime() - Date.now();
  } catch {
    // القاعدة غير متاحة الآن: نعيد المحاولة بعد الفاصل الاعتيادي
  }
  delay = Math.min(Math.max(delay, 15_000), 6 * 3_600_000);
  timer = setTimeout(() => {
    void runFxSync('schedule')
      .catch(() => undefined)
      .finally(() => void scheduleNext());
  }, delay);
  timer.unref?.();
}

export function startFxScheduler(): void {
  if (!isFulusConfigured()) {
    console.log('[fx] Fulus غير مفعّل (FULUS_API_TOKEN غير مضبوط) — الأسعار يدوية فقط');
    return;
  }
  stopped = false;
  console.log(`[fx] المزامنة التلقائية من Fulus مفعّلة (كل ${config.FULUS_REFRESH_MINUTES} دقيقة كحد أدنى، وتُرفع تلقائياً إن لم تكفِ الحصة)`);
  const first = setTimeout(() => {
    void runFxSync('startup')
      .catch(() => undefined)
      .finally(() => void scheduleNext());
  }, 5_000);
  first.unref?.();
  timer = first;
}

export function stopFxScheduler(): void {
  stopped = true;
  if (timer) clearTimeout(timer);
  timer = null;
}

export async function getSyncStatus() {
  const sync = await loadSync();
  const codes = sync.currencies ? sync.currencies.split(',').filter(Boolean) : null;
  const info = planInfo((sync.plan as Plan | null) ?? null, codes);
  const today = dayOf();
  const setting = await prisma.setting.findUnique({ where: { id: 1 } });
  const staleHours = setting?.priceStaleHours ?? 2;
  const last = sync.lastSuccessAt;
  const stale = isFulusConfigured() && (!last || Date.now() - last.getTime() > staleHours * 3_600_000);

  return {
    configured: isFulusConfigured(),
    plan: sync.plan,
    currencies: codes,
    dailyLimit: info.dailyLimit,
    requestsToday: sync.usageDay === today ? sync.usageCount : 0,
    requestsPerCycle: info.requestsPerCycle,
    configuredIntervalMinutes: config.FULUS_REFRESH_MINUTES,
    effectiveIntervalMinutes: info.intervalMinutes,
    supportsConfiguredInterval: info.intervalMinutes <= config.FULUS_REFRESH_MINUTES,
    lastAttemptAt: sync.lastAttemptAt?.toISOString() ?? null,
    lastSuccessAt: last?.toISOString() ?? null,
    lastError: sync.lastError,
    lastErrorKind: sync.lastErrorKind,
    failures: sync.failures,
    nextAttemptAt: sync.nextAttemptAt?.toISOString() ?? null,
    staleHours,
    stale,
  };
}
