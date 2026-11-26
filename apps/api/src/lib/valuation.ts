import {
  Decimal,
  computeSetValue,
  computeWeights,
  gramPriceForKarat,
  toMoney,
  toWeight,
  type WeightBasis,
} from '@gold/pricing';

export interface ValuatableComponent {
  karat: number;
  weight: unknown;
  stoneWeight: unknown;
  inlaysWeight: unknown;
  stonePrice: unknown;
}

export interface ValuatableItem {
  id: number;
  code: string;
  name: string;
  type: 'PIECE' | 'SET';
  karat: number;
  totalWeight: unknown;
  stoneWeight: unknown;
  stonePrice: unknown;
  inlaysWeight: unknown;
  netGoldWeight: unknown;
  quantity: number;
  purchaseCostDinar: unknown;
  weightBasis: WeightBasis | null;
  components?: ValuatableComponent[];
}

const n = (v: unknown): number => {
  if (v === null || v === undefined) return 0;
  const parsed = typeof v === 'number' ? v : Number.parseFloat(String(v));
  return Number.isFinite(parsed) ? parsed : 0;
};

export interface ItemValuation {
  goldValue: number;
  stoneValue: number;
  value: number;
  basisWeight: number;
  netGoldWeight: number;
}

/**
 * قيمة الصنف الحالية بسعر اللحظة.
 * - القطعة: وزن أساس الاحتساب × سعر غرام عيارها
 * - الطقم: مجموع المكونات، كل مكوّن بعياره ووزنه (قسم 4.4)
 */
export function valueItem(
  item: ValuatableItem,
  ounceUsd: number,
  fxRate: number,
  settingBasis: WeightBasis,
): ItemValuation {
  const basis = item.weightBasis ?? settingBasis;

  if (item.type === 'SET' && item.components && item.components.length > 0) {
    // كل مكوّن بعياره ووزن أساسه، بحساب عشري دقيق (نفس دالة معاينة الواجهة)
    const set = computeSetValue(
      item.components.map((c) => ({
        karat: c.karat,
        weight: n(c.weight),
        stoneWeight: n(c.stoneWeight),
        inlaysWeight: n(c.inlaysWeight),
        stonePrice: c.stonePrice === null || c.stonePrice === undefined ? null : n(c.stonePrice),
      })),
      ounceUsd,
      fxRate,
      basis,
    );
    return {
      goldValue: toMoney(set.goldValue),
      stoneValue: toMoney(set.stoneValue),
      value: toMoney(set.goldValue.plus(set.stoneValue)),
      basisWeight: toWeight(set.basisWeight),
      netGoldWeight: toWeight(set.netGoldWeight),
    };
  }

  const stonePrice = item.stonePrice === null || item.stonePrice === undefined ? null : n(item.stonePrice);
  const hasPrice = stonePrice !== null && stonePrice > 0;
  const w = computeWeights({
    totalWeight: n(item.totalWeight),
    stoneWeight: n(item.stoneWeight),
    inlaysWeight: n(item.inlaysWeight),
    basis,
    stoneHasPrice: hasPrice,
  });
  const gold = new Decimal(w.basisWeight).times(gramPriceForKarat(ounceUsd, fxRate, item.karat));
  // نفس منطق computeItemPrice: السعر الخاص يُضاف فقط إذا كان موجباً
  const stone = new Decimal(hasPrice ? stonePrice! : 0);

  return {
    goldValue: toMoney(gold),
    stoneValue: toMoney(stone),
    value: toMoney(gold.plus(stone)),
    basisWeight: w.basisWeight,
    netGoldWeight: w.netGold,
  };
}

export function round2(v: number): number {
  return Math.round(v * 100) / 100;
}
export function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}
