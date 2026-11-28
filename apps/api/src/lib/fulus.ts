import { z } from 'zod';
import { config } from '../config.js';

/**
 * عميل Fulus.ly — مبني على المواصفة الرسمية https://fulus.ly/fulus-openapi-en.yaml
 *  GET /rates/current?currency=USD|EUR|…&rate_type=cash|bank&bank=<slug>   → { data: { currency, rate, timestamp, … } }
 *  GET /rates/banks?currency=USD                                           → { data: [ { currency, bank, bank_name, bank_name_ar, rate, rate_type, timestamp } ] }
 *  GET /currencies                                                         → { currencies: [ { code, … } ], total }
 * المصادقة: Authorization: Bearer <token>. الأخطاء: 401 توكن، 403 باقة/اشتراك، 404 لا بيانات،
 * 429 حد يومي (يتجدد منتصف الليل UTC+2).
 */

export type FulusErrorKind =
  | 'not_configured'
  | 'auth'
  | 'forbidden'
  | 'rate_limit'
  | 'not_found'
  | 'bad_request'
  | 'timeout'
  | 'network'
  | 'server'
  | 'invalid';

export class FulusError extends Error {
  constructor(
    readonly kind: FulusErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'FulusError';
  }
}

export function isFulusConfigured(): boolean {
  return Boolean(config.FULUS_API_TOKEN?.trim());
}

/** حدود منطقية لسعر دينار/عملة أجنبية — ما خرج عنها يُرفض كبيانات تالفة */
export const MIN_RATE = 1;
export const MAX_RATE = 100;

const rateNumber = z
  .union([z.number(), z.string()])
  .transform((v) => (typeof v === 'string' ? Number(v) : v))
  .refine((v) => Number.isFinite(v) && v >= MIN_RATE && v <= MAX_RATE, 'rate out of range');

const timestamp = z
  .string()
  .refine((s) => !Number.isNaN(Date.parse(s)), 'bad timestamp')
  .refine((s) => Date.parse(s) <= Date.now() + 24 * 3_600_000, 'timestamp in the future');

const currentSchema = z.object({
  data: z.object({
    currency: z.string(),
    rate: rateNumber,
    timestamp,
    rate_type: z.string().optional(),
  }),
});

const bankRowSchema = z.object({
  currency: z.string(),
  bank: z.string().min(1).max(40),
  bank_name: z.string().max(120).optional(),
  bank_name_ar: z.string().max(120).optional(),
  rate: rateNumber,
  rate_type: z.string().optional(),
  timestamp,
});

const banksSchema = z.object({ data: z.array(z.unknown()) });
const currenciesSchema = z.object({
  currencies: z.array(z.object({ code: z.string() })),
});

export interface CashRate {
  currency: string;
  rate: number;
  sourceAt: Date;
}
export interface BankRate extends CashRate {
  bank: string;
  bankNameEn: string | null;
  bankNameAr: string | null;
}

/** يمنع تسرب التوكن في أي نص يُسجَّل أو يُعاد */
export function redact(text: string): string {
  const token = config.FULUS_API_TOKEN?.trim();
  let out = token ? text.split(token).join('[redacted]') : text;
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-|]+/gi, 'Bearer [redacted]');
  return out;
}

function baseUrl(): string {
  const raw = config.FULUS_BASE_URL.replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FulusError('not_configured', 'FULUS_BASE_URL غير صالح');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  // التوكن لا يُرسل أبداً عبر اتصال غير مشفّر إلا على الجهاز نفسه (اختبارات التطوير)
  if (url.protocol !== 'https:' && !(local && !config.isProd)) {
    throw new FulusError('not_configured', 'FULUS_BASE_URL يجب أن يكون https');
  }
  return raw;
}

async function request(path: string, params: Record<string, string> = {}): Promise<unknown> {
  const token = config.FULUS_API_TOKEN?.trim();
  if (!token) throw new FulusError('not_configured', 'FULUS_API_TOKEN غير مضبوط');

  const qs = new URLSearchParams(params).toString();
  const url = `${baseUrl()}${path}${qs ? `?${qs}` : ''}`;

  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(config.FULUS_TIMEOUT_MS),
      redirect: 'error', // لا نتبع التحويلات حتى لا يصل التوكن لمضيف آخر
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new FulusError('timeout', `انتهت مهلة Fulus (${config.FULUS_TIMEOUT_MS}ms)`);
    }
    throw new FulusError('network', 'تعذر الاتصال بـFulus');
  }

  if (res.status === 401) throw new FulusError('auth', 'التوكن مرفوض (401)', 401);
  if (res.status === 403) throw new FulusError('forbidden', 'غير متاح في الباقة أو الاشتراك منتهٍ (403)', 403);
  if (res.status === 404) throw new FulusError('not_found', 'لا توجد بيانات (404)', 404);
  if (res.status === 429) throw new FulusError('rate_limit', 'تجاوز الحد اليومي للطلبات (429)', 429);
  if (res.status === 400 || res.status === 422) {
    throw new FulusError('bad_request', `طلب غير صالح (${res.status})`, res.status);
  }
  if (res.status >= 500) throw new FulusError('server', `خطأ في خادم Fulus (${res.status})`, res.status);
  if (!res.ok) throw new FulusError('invalid', `استجابة غير متوقعة (${res.status})`, res.status);

  try {
    return await res.json();
  } catch {
    throw new FulusError('invalid', 'استجابة Fulus ليست JSON صالحاً');
  }
}

function invalid(what: string): FulusError {
  return new FulusError('invalid', `استجابة غير صالحة من Fulus (${what})`);
}

/** سعر الكاش لعملة (USD / EUR) */
export async function fetchCashRate(currency: string): Promise<CashRate> {
  const json = await request('/rates/current', { currency, rate_type: 'cash' });
  const parsed = currentSchema.safeParse(json);
  if (!parsed.success) throw invalid(`cash ${currency}`);
  const d = parsed.data.data;
  if (d.currency.toUpperCase() !== currency) throw invalid(`cash ${currency}: عملة مختلفة`);
  // لا نقبل سعر مصرف على أنه كاش
  if (d.rate_type && d.rate_type !== 'cash') throw invalid(`cash ${currency}: rate_type=${d.rate_type}`);
  return { currency, rate: d.rate, sourceAt: new Date(d.timestamp) };
}

/** كل أسعار شهادات المصارف (USD) في طلب واحد؛ الصفوف التالفة تُتجاهل ولا تُسقط الباقي */
export async function fetchBankRates(): Promise<{ rows: BankRate[]; skipped: number }> {
  const json = await request('/rates/banks', { currency: 'USD' });
  const parsed = banksSchema.safeParse(json);
  if (!parsed.success) throw invalid('banks');

  const rows: BankRate[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const item of parsed.data.data) {
    const row = bankRowSchema.safeParse(item);
    if (
      !row.success ||
      row.data.currency.toUpperCase() !== 'USD' ||
      (row.data.rate_type && row.data.rate_type !== 'bank')
    ) {
      skipped += 1;
      continue;
    }
    const slug = row.data.bank.toLowerCase();
    if (!/^[a-z0-9_]+$/.test(slug) || seen.has(slug)) {
      skipped += 1;
      continue;
    }
    seen.add(slug);
    rows.push({
      currency: 'USD',
      bank: slug,
      bankNameEn: row.data.bank_name ?? null,
      bankNameAr: row.data.bank_name_ar ?? null,
      rate: row.data.rate,
      sourceAt: new Date(row.data.timestamp),
    });
  }
  if (rows.length === 0 && parsed.data.data.length > 0) throw invalid('banks: لا صف صالح');
  return { rows, skipped };
}

/** العملات المتاحة للباقة — تُستعمل لاستنتاج الباقة (Free=1, Basic=3, Pro=8) */
export async function fetchCurrencies(): Promise<string[]> {
  const json = await request('/currencies');
  const parsed = currenciesSchema.safeParse(json);
  if (!parsed.success) throw invalid('currencies');
  return parsed.data.currencies.map((c) => c.code.toUpperCase());
}
