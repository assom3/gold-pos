import {
  Decimal,
  computeItemPrice,
  computeSetValue,
  gramPrice24,
  PricingError,
  roundToStep,
  toMoney,
  toWeight,
  type WeightBasis,
} from '@gold/pricing';
import type { FixedBasis, ProfitMode } from './types';

export interface PreviewComponent {
  karat: number;
  weight: number;
  stoneWeight: number;
  stonePrice: number | null;
  inlaysWeight: number;
}

export interface PreviewInput {
  type: 'PIECE' | 'SET';
  karat: number;
  totalWeight: number;
  stoneWeight: number;
  stonePrice: number | null;
  inlaysWeight: number;
  components: PreviewComponent[];
}

export interface ItemPricePreview {
  gram24: number;
  gramKarat: number | null;
  karatFactor: number | null;
  basisWeight: number;
  goldValue: number;
  stoneValue: number;
  subtotal: number;
  profitMode: ProfitMode;
  /** أساس الربح الثابت المستعمل في المعاينة */
  fixedBasis: FixedBasis;
  /** عدد الوحدات اللي ضُرب فالربح الثابت (قطع أو غرامات) */
  profitUnits: number;
  profitInput: number;
  profitAmount: number;
  beforeRounding: number;
  roundingStep: number;
  finalPrice: number;
  belowCost: boolean;
  margin: number | null;
}

export function basisFromSettings(deductStone: boolean, deductInlays: boolean): WeightBasis {
  if (deductStone && deductInlays) return 'NET_GOLD';
  if (deductStone) return 'MINUS_STONE';
  if (deductInlays) return 'MINUS_INLAYS';
  return 'TOTAL';
}


/**
 * معاينة سعر الصنف قبل الحفظ.
 * - القطعة: عبر محرك التسعير الكامل computeItemPrice
 * - الطقم: تجميع قيمة كل مكوّن بعياره ثم إضافة الربح والتقريب
 * ملاحظة: هذه معاينة استرشادية فقط؛ سعر البيع الفعلي يُدخل عند الفاتورة.
 */
export function buildItemPreview(
  input: PreviewInput,
  ounceUsd: number,
  fxRate: number,
  basis: WeightBasis,
  profitMode: ProfitMode,
  profitValue: number,
  roundingStep: number,
  cost: number | null = null,
  fixedBasis: FixedBasis = 'PIECE',
): ItemPricePreview | null {
  if (!(ounceUsd > 0) || !(fxRate > 0)) return null;

  const effectiveMode: ProfitMode = profitMode;
  const modeForCalc: ProfitMode = profitMode === 'MANUAL' ? 'PERCENT' : profitMode;
  const valueForCalc = profitMode === 'MANUAL' ? 0 : profitValue;

  try {
    if (input.type === 'PIECE') {
      if (!(input.totalWeight > 0)) return null;
      const r = computeItemPrice({
        ounceUsd,
        fxRate,
        karat: input.karat,
        totalWeight: input.totalWeight,
        stoneWeight: input.stoneWeight,
        inlaysWeight: input.inlaysWeight,
        stonePrice: input.stonePrice,
        basis,
        profitMode: modeForCalc,
        profitValue: valueForCalc,
        roundingStep,
        cost,
        fixedBasis,
        pieceCount: 1,
      });

      return {
        gram24: r.gramPrice24,
        gramKarat: r.gramPriceKarat,
        karatFactor: r.karatFactor,
        basisWeight: r.weights.basisWeight,
        goldValue: r.goldValue,
        stoneValue: r.stoneValue,
        subtotal: r.subtotal,
        profitMode: effectiveMode,
        fixedBasis,
        profitUnits: r.profit.units,
        profitInput: valueForCalc,
        profitAmount: r.profit.amount,
        beforeRounding: r.beforeRounding,
        roundingStep: r.roundingStep,
        finalPrice: r.finalPrice,
        belowCost: r.belowCost,
        margin: r.margin,
      };
    }

    const components = input.components.filter((c) => c.weight > 0);
    if (components.length === 0) return null;

    // الطقم: حساب عشري دقيق (نفس دالة تقييم المخزون في الخادم)
    const set = computeSetValue(components, ounceUsd, fxRate, basis);
    const subtotal = set.goldValue.plus(set.stoneValue);
    // كل مكوّن يُحصى قطعة، والأساس GRAM يستعمل مجموع أوزان الأساس للمكوّنات
    const componentCount = Math.max(1, set.pieceCount);
    const profitUnits =
      profitMode === 'FIXED' ? (fixedBasis === 'GRAM' ? toWeight(set.basisWeight) : componentCount) : 1;
    const value = new Decimal(profitValue || 0);
    const profitAmount =
      profitMode === 'PERCENT'
        ? subtotal.times(value).dividedBy(100)
        : profitMode === 'FIXED'
          ? fixedBasis === 'GRAM'
            ? value.times(set.basisWeight)
            : value.times(componentCount)
          : new Decimal(0);
    const before = subtotal.plus(profitAmount);
    const final = roundToStep(before, roundingStep).toNumber();

    return {
      gram24: toMoney(gramPrice24(ounceUsd, fxRate)),
      gramKarat: null,
      karatFactor: null,
      basisWeight: toWeight(set.basisWeight),
      goldValue: toMoney(set.goldValue),
      stoneValue: toMoney(set.stoneValue),
      subtotal: toMoney(subtotal),
      profitMode: effectiveMode,
      fixedBasis,
      profitUnits,
      profitInput: valueForCalc,
      profitAmount: toMoney(profitAmount),
      beforeRounding: toMoney(before),
      roundingStep,
      finalPrice: final,
      belowCost: cost !== null && final < cost,
      margin: cost === null ? null : toMoney(new Decimal(final).minus(cost)),
    };
  } catch (err) {
    if (err instanceof PricingError) return null;
    return null;
  }
}
