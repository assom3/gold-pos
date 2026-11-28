import type { FxCategory, FxRate } from '@prisma/client';
import { prisma } from '../db.js';
import { audit } from './audit.js';
import { badRequest, notFound } from './errors.js';
import { MAX_RATE, MIN_RATE } from './fulus.js';

/**
 * طبقة بيانات أسعار الصرف.
 * الفئات لا تُخلط أبداً:
 *   CASH   سعر الكاش (السوق الموازي) لـUSD وEUR
 *   BANK   شهادة مصرف محدد (USD) — «صك مصدق»
 *   CHEQUE سعر الصك المعتمد في الفواتير: مصرف مختار من BANK، أو قيمة يدوية
 * سعر USD:CASH النشط يُسجَّل أيضاً في PriceUpdate(FX) كي تبقى كل حسابات النظام الحالية (تسعير الذهب،
 * المشتريات، الفواتير، التقارير) تعمل كما هي دون أي تغيير.
 */

export const USD_CASH = 'USD:CASH';
export const EUR_CASH = 'EUR:CASH';
export const USD_CHEQUE = 'USD:CHEQUE';
export const bankKey = (slug: string) => `USD:BANK:${slug}`;

export type ActiveSource = 'FULUS' | 'MANUAL';

export interface ActiveRate {
  value: number;
  source: ActiveSource;
  /** وقت الإدخال اليدوي أو وقت جلب Fulus */
  at: string;
  /** وقت النشر عند المصدر (Fulus فقط) */
  sourceAt: string | null;
}

const num = (d: { toString(): string } | null | undefined): number | null =>
  d === null || d === undefined ? null : Number.parseFloat(d.toString());

function own(row: FxRate): ActiveRate | null {
  if (row.mode === 'MANUAL' && row.manualValue !== null && row.manualAt) {
    return { value: num(row.manualValue)!, source: 'MANUAL', at: row.manualAt.toISOString(), sourceAt: null };
  }
  if (row.mode === 'AUTO' && row.autoValue !== null && row.autoFetchedAt) {
    return {
      value: num(row.autoValue)!,
      source: 'FULUS',
      at: row.autoFetchedAt.toISOString(),
      sourceAt: row.autoSourceAt?.toISOString() ?? null,
    };
  }
  return null;
}

/** السعر النشط لصف؛ CHEQUE يُشتق من المصرف المختار إن لم يكن يدوياً */
export function activeRate(row: FxRate, byKey: Map<string, FxRate>): ActiveRate | null {
  if (row.category !== 'CHEQUE') return own(row);
  if (row.mode === 'MANUAL') return own(row);
  if (!row.bank) return null;
  const bankRow = byKey.get(bankKey(row.bank));
  return bankRow ? own(bankRow) : null;
}

export interface FxRateView {
  key: string;
  currency: string;
  category: FxCategory;
  bank: string | null;
  bankNameAr: string | null;
  bankNameEn: string | null;
  mode: 'AUTO' | 'MANUAL';
  active: ActiveRate | null;
  auto: { value: number; fetchedAt: string; sourceAt: string | null } | null;
  manual: { value: number; at: string } | null;
  unavailable: string | null;
}

function view(row: FxRate, byKey: Map<string, FxRate>): FxRateView {
  return {
    key: row.key,
    currency: row.currency,
    category: row.category,
    bank: row.bank,
    bankNameAr: row.bankNameAr,
    bankNameEn: row.bankNameEn,
    mode: row.mode,
    active: activeRate(row, byKey),
    auto:
      row.autoValue !== null && row.autoFetchedAt
        ? {
            value: num(row.autoValue)!,
            fetchedAt: row.autoFetchedAt.toISOString(),
            sourceAt: row.autoSourceAt?.toISOString() ?? null,
          }
        : null,
    manual:
      row.manualValue !== null && row.manualAt ? { value: num(row.manualValue)!, at: row.manualAt.toISOString() } : null,
    unavailable: row.unavailable,
  };
}

const ORDER: Record<string, number> = { [USD_CASH]: 0, [EUR_CASH]: 1, [USD_CHEQUE]: 2 };

export async function listFxRates(): Promise<FxRateView[]> {
  const rows = await prisma.fxRate.findMany();
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return rows
    .map((r) => view(r, byKey))
    .sort((a, b) => (ORDER[a.key] ?? 10) - (ORDER[b.key] ?? 10) || (a.bankNameAr ?? a.key).localeCompare(b.bankNameAr ?? b.key, 'ar'));
}

/** سعر الصك المعتمد + سعر EUR للاستعمال داخل CurrentPrices (الفواتير والواجهة) */
export async function getCheque(): Promise<{
  value: number;
  source: ActiveSource;
  at: string;
  bank: string | null;
  bankNameAr: string | null;
} | null> {
  const rows = await prisma.fxRate.findMany({ where: { OR: [{ category: 'CHEQUE' }, { category: 'BANK' }] } });
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const cheque = byKey.get(USD_CHEQUE);
  if (!cheque) return null;
  const a = activeRate(cheque, byKey);
  if (!a) return null;
  const bankRow = cheque.bank ? byKey.get(bankKey(cheque.bank)) : undefined;
  return {
    ...a,
    bank: cheque.mode === 'MANUAL' ? null : cheque.bank,
    bankNameAr: cheque.mode === 'MANUAL' ? null : (bankRow?.bankNameAr ?? null),
  };
}

export async function getEur(): Promise<ActiveRate | null> {
  const row = await prisma.fxRate.findUnique({ where: { key: EUR_CASH } });
  return row ? own(row) : null;
}

/** صف USD:CASH — وضعه يحدد هل سعر الصرف الأساسي تلقائي أم يدوي */
export async function usdCashRow(): Promise<FxRate | null> {
  return prisma.fxRate.findUnique({ where: { key: USD_CASH } });
}

async function ownerId(): Promise<number | null> {
  const owner = await prisma.user.findFirst({ where: { role: 'OWNER', active: true }, orderBy: { id: 'asc' } });
  return owner?.id ?? null;
}

/** يضمن وجود صفوف الأساس حتى بدون Fulus (إدخال يدوي ممكن دائماً) */
export async function ensureBaseRows(): Promise<void> {
  const base: Array<{ key: string; currency: string; category: FxCategory }> = [
    { key: USD_CASH, currency: 'USD', category: 'CASH' },
    { key: EUR_CASH, currency: 'EUR', category: 'CASH' },
    { key: USD_CHEQUE, currency: 'USD', category: 'CHEQUE' },
  ];
  for (const b of base) {
    await prisma.fxRate.upsert({ where: { key: b.key }, update: {}, create: b });
  }

  // ترحيل آمن: إن كان آخر سعر صرف في النظام مُدخلاً يدوياً قبل تفعيل Fulus فيبقى يدوياً ولا تستبدله المزامنة
  const usd = await prisma.fxRate.findUnique({ where: { key: USD_CASH } });
  if (usd && usd.autoValue === null && usd.manualValue === null) {
    const last = await prisma.priceUpdate.findFirst({ where: { type: 'FX' }, orderBy: { createdAt: 'desc' } });
    if (last?.source === 'MANUAL') {
      await prisma.fxRate.update({
        where: { key: USD_CASH },
        data: { mode: 'MANUAL', manualValue: last.value, manualAt: last.createdAt, manualById: last.userId },
      });
    }
  }
}

/** يسجّل سعر USD الكاش النشط في PriceUpdate(FX) كي تعمل كل الحسابات الحالية على نفس القيمة */
async function pushUsdCashToPriceUpdate(value: number, source: 'API' | 'MANUAL', userId: number | null): Promise<void> {
  const uid = userId ?? (await ownerId());
  if (!uid) return; // لا مستخدم لتسجيل التحديث باسمه
  const last = await prisma.priceUpdate.findFirst({ where: { type: 'FX' }, orderBy: { createdAt: 'desc' } });
  if (last && Math.abs(Number.parseFloat(last.value.toString()) - value) < 1e-9 && last.source === source) return;
  await prisma.priceUpdate.create({ data: { type: 'FX', value, source, userId: uid } });
}

/** إدخال USD يدوي عبر شاشة الأسعار القديمة: يثبّت USD كاش على اليدوي كي لا تكتب فوقه المزامنة */
export async function holdUsdCashManual(value: number, userId: number): Promise<void> {
  await ensureBaseRows();
  const now = new Date();
  await prisma.fxRate.update({
    where: { key: USD_CASH },
    data: { mode: 'MANUAL', manualValue: value, manualAt: now, manualById: userId },
  });
  await prisma.fxRateHistory.create({ data: { key: USD_CASH, value, source: 'MANUAL', fetchedAt: now, userId } });
}

export interface AutoInput {
  key: string;
  currency: string;
  category: FxCategory;
  bank?: string | null;
  bankNameEn?: string | null;
  bankNameAr?: string | null;
  value: number;
  sourceAt: Date;
  fetchedAt: Date;
}

/** يخزّن القيمة التلقائية الصالحة. لا يلمس القيمة اليدوية ولا الوضع اليدوي أبداً. */
export async function applyAutoRate(input: AutoInput): Promise<{ changed: boolean }> {
  if (!(input.value >= MIN_RATE && input.value <= MAX_RATE)) return { changed: false };

  const prev = await prisma.fxRate.findUnique({ where: { key: input.key } });
  const prevValue = prev?.autoValue ? num(prev.autoValue) : null;
  const prevSourceAt = prev?.autoSourceAt?.getTime() ?? null;
  const changed = prevValue === null || Math.abs(prevValue - input.value) > 1e-9 || prevSourceAt !== input.sourceAt.getTime();

  const row = await prisma.fxRate.upsert({
    where: { key: input.key },
    update: {
      autoValue: input.value,
      autoSourceAt: input.sourceAt,
      autoFetchedAt: input.fetchedAt,
      unavailable: null,
      ...(input.bankNameEn !== undefined ? { bankNameEn: input.bankNameEn } : {}),
      ...(input.bankNameAr !== undefined ? { bankNameAr: input.bankNameAr } : {}),
    },
    create: {
      key: input.key,
      currency: input.currency,
      category: input.category,
      bank: input.bank ?? null,
      bankNameEn: input.bankNameEn ?? null,
      bankNameAr: input.bankNameAr ?? null,
      autoValue: input.value,
      autoSourceAt: input.sourceAt,
      autoFetchedAt: input.fetchedAt,
    },
  });

  if (changed) {
    await prisma.fxRateHistory.create({
      data: { key: input.key, value: input.value, source: 'FULUS', sourceAt: input.sourceAt, fetchedAt: input.fetchedAt },
    });
  }

  if (input.key === USD_CASH && row.mode === 'AUTO' && changed) {
    await pushUsdCashToPriceUpdate(input.value, 'API', null);
  }
  return { changed };
}

export async function markUnavailable(key: string, reason: string | null): Promise<void> {
  await prisma.fxRate.updateMany({ where: { key }, data: { unavailable: reason } });
}

function checkValue(value: number): void {
  if (!Number.isFinite(value) || value < MIN_RATE || value > MAX_RATE) {
    throw badRequest(`السعر يجب أن يكون بين ${MIN_RATE} و${MAX_RATE}`);
  }
}

/** إدخال يدوي: يحوّل هذا السعر وحده إلى الوضع اليدوي، فلا تكتب فوقه المزامنة */
export async function setManual(key: string, value: number, userId: number): Promise<void> {
  checkValue(value);
  await ensureBaseRows();
  const row = await prisma.fxRate.findUnique({ where: { key } });
  if (!row) throw notFound('السعر غير موجود');
  const now = new Date();

  await prisma.fxRate.update({
    where: { key },
    data: { mode: 'MANUAL', manualValue: value, manualAt: now, manualById: userId },
  });
  await prisma.fxRateHistory.create({ data: { key, value, source: 'MANUAL', fetchedAt: now, userId } });
  if (key === USD_CASH) await pushUsdCashToPriceUpdate(value, 'MANUAL', userId);

  await audit({
    userId,
    action: 'FX_MANUAL',
    entity: 'fx',
    entityId: key,
    oldValue: { mode: row.mode, manual: num(row.manualValue) },
    newValue: { mode: 'MANUAL', value },
  });
}

/** العودة للتلقائي: آخر قيمة Fulus صالحة تصبح نشطة فوراً */
export async function setAuto(key: string, userId: number): Promise<{ hasAuto: boolean }> {
  await ensureBaseRows();
  const row = await prisma.fxRate.findUnique({ where: { key } });
  if (!row) throw notFound('السعر غير موجود');

  await prisma.fxRate.update({ where: { key }, data: { mode: 'AUTO' } });
  const auto = num(row.autoValue);
  if (key === USD_CASH && auto !== null) await pushUsdCashToPriceUpdate(auto, 'API', userId);

  await audit({
    userId,
    action: 'FX_AUTO',
    entity: 'fx',
    entityId: key,
    oldValue: { mode: row.mode },
    newValue: { mode: 'AUTO', value: auto },
  });
  return { hasAuto: auto !== null || row.category === 'CHEQUE' };
}

/** اختيار المصرف الذي يُعتمد سعره كسعر الصك المصدق (يعيد الصك للوضع التلقائي) */
export async function setChequeBank(bank: string, userId: number): Promise<void> {
  const target = await prisma.fxRate.findUnique({ where: { key: bankKey(bank) } });
  if (!target) throw badRequest('المصرف غير موجود في الأسعار المتاحة');
  await ensureBaseRows();
  await prisma.fxRate.update({ where: { key: USD_CHEQUE }, data: { bank, mode: 'AUTO' } });
  await audit({ userId, action: 'FX_CHEQUE_BANK', entity: 'fx', entityId: USD_CHEQUE, newValue: { bank } });
}
