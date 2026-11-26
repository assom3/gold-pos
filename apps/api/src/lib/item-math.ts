import {
  computeWeights,
  convertToLocal,
  purchaseFromGramPrice,
  sumComponentWeights,
  type WeightBasis,
} from '@gold/pricing';

/** استنتاج أساس الاحتساب من خانتَي إعداد المحل (D-08) */
export function basisFromSettings(deductStone: boolean, deductInlays: boolean): WeightBasis {
  if (deductStone && deductInlays) return 'NET_GOLD';
  if (deductStone) return 'MINUS_STONE';
  if (deductInlays) return 'MINUS_INLAYS';
  return 'TOTAL';
}

export interface ComponentInput {
  weight: number;
  stoneWeight?: number;
  inlaysWeight?: number;
}

export interface Totals {
  totalWeight: number;
  stoneWeight: number;
  inlaysWeight: number;
  netGoldWeight: number;
}

/** تجميع أوزان الطقم من مكوناته (D-10) — بحساب عشري دقيق */
export function aggregateComponents(components: ComponentInput[]): Totals {
  return sumComponentWeights(components);
}

/** وزن الذهب الصافي لقطعة واحدة — مع التحقق من صحة الأوزان */
export function pieceNetGold(totalWeight: number, stoneWeight = 0, inlaysWeight = 0): number {
  return computeWeights({ totalWeight, stoneWeight, inlaysWeight, basis: 'NET_GOLD' }).netGold;
}

/** سعر الشراء موحّد بالعملة المحلية (D-05) */
export function purchaseCostDinar(
  price: number,
  currency: string,
  fxRate: number,
  localCurrency: string,
): number {
  return convertToLocal(price, currency === localCurrency ? 1 : fxRate);
}

export interface GramPurchaseTotals {
  /** إجمالي القطعة بعملة الشراء = سعر الغرام × وزن الذهب الصافي */
  total: number;
  /** سعر الصرف المستعمل (1 للعملة المحلية) */
  fxRate: number;
  /** الإجمالي بالعملة المحلية */
  costDinar: number;
}

/** حساب الشراء من سعر الغرام — الطريقة المعتمدة عند الشراء من محلات الجملة */
export function purchaseFromGram(
  gramPrice: number,
  netGoldWeight: number,
  currency: string,
  fxRate: number,
  localCurrency: string,
): GramPurchaseTotals {
  const rate = currency === localCurrency ? 1 : Number(fxRate);
  const calc = purchaseFromGramPrice(gramPrice, netGoldWeight, rate);
  return { total: calc.total, fxRate: rate, costDinar: calc.costLocal };
}
