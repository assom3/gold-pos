import { prisma } from '../db.js';
import { getCheque, getEur, usdCashRow, type ActiveRate } from './fx.js';

export interface PriceSnapshot {
  value: number;
  at: string;
  source: 'MANUAL' | 'API';
  userId: number;
  userName: string;
}

export interface CurrentPrices {
  ounce: PriceSnapshot | null;
  fx: PriceSnapshot | null;
  /** وضع سعر الدولار الكاش: تلقائي (Fulus) أو يدوي */
  fxMode: 'AUTO' | 'MANUAL';
  /** سعر اليورو كاش (إن توفر) */
  fxEur: ActiveRate | null;
  /** سعر الصك المصدق المعتمد (مصرف مختار أو يدوي) — منفصل تماماً عن الكاش */
  fxCheque: { value: number; source: 'FULUS' | 'MANUAL'; at: string; bank: string | null; bankNameAr: string | null } | null;
  /** هل الأسعار متقادمة حسب إعداد المحل (BR-15) */
  stale: boolean;
  staleHours: number;
  /** أقدم سعر مستعمل، بالساعات */
  ageHours: number | null;
  ready: boolean;
}

async function latest(type: 'OUNCE' | 'FX'): Promise<PriceSnapshot | null> {
  const row = await prisma.priceUpdate.findFirst({
    where: { type },
    orderBy: { createdAt: 'desc' },
    include: { user: { select: { name: true } } },
  });
  if (!row) return null;
  return {
    value: Number.parseFloat(row.value.toString()),
    at: row.createdAt.toISOString(),
    source: row.source,
    userId: row.userId,
    userName: row.user.name,
  };
}

export async function getCurrentPrices(): Promise<CurrentPrices> {
  const [ounce, fxBase, setting, usdRow, fxEur, fxCheque] = await Promise.all([
    latest('OUNCE'),
    latest('FX'),
    prisma.setting.findUnique({ where: { id: 1 } }),
    usdCashRow(),
    getEur(),
    getCheque(),
  ]);

  // في الوضع التلقائي لا يُسجَّل تحديث جديد إن لم يتغير السعر؛ نعتمد وقت آخر جلب ناجح كي لا يبدو السعر متقادماً
  let fx = fxBase;
  const fxMode = usdRow?.mode ?? 'MANUAL';
  if (fx && usdRow?.mode === 'AUTO' && usdRow.autoFetchedAt && usdRow.autoFetchedAt.getTime() > new Date(fx.at).getTime()) {
    fx = { ...fx, at: usdRow.autoFetchedAt.toISOString() };
  }

  const staleHours = setting?.priceStaleHours ?? 2;
  const ages: number[] = [];
  for (const p of [ounce, fx]) {
    if (p) ages.push((Date.now() - new Date(p.at).getTime()) / 3_600_000);
  }
  const ageHours = ages.length > 0 ? Math.max(...ages) : null;
  const stale = ageHours === null ? false : ageHours > staleHours;

  return {
    ounce,
    fx,
    fxMode,
    fxEur,
    fxCheque,
    stale,
    staleHours,
    ageHours: ageHours === null ? null : Math.round(ageHours * 100) / 100,
    ready: Boolean(ounce && fx),
  };
}
