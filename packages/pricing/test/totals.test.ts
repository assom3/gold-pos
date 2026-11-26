import { describe, expect, it } from 'vitest';
import {
  computeInvoiceTotals,
  computeSetValue,
  convertToLocal,
  gramPriceForKarat,
  PricingError,
  purchaseFromGramPrice,
  sumComponentWeights,
} from '../src/index.js';

describe('الشراء بسعر الغرام — بلا أخطاء الفاصلة العائمة', () => {
  it('80.25 × 1.14 = 91.485 → 91.49 (الحساب العائم يعطي 91.48)', () => {
    // تأكيد أن المشكلة حقيقية في JavaScript العادي
    expect(Math.round(80.25 * 1.14 * 100) / 100).toBe(91.48);
    const r = purchaseFromGramPrice(80.25, 1.14, 1);
    expect(r.total).toBe(91.49);
    expect(r.costLocal).toBe(91.49);
  });

  it('يقرّب الإجمالي بعملة الشراء أولاً ثم يحوّل بسعر الصرف', () => {
    // 65.5 × 9 = 589.50 دولار ، × 7.123456 = 4199.277312 → 4199.28
    const r = purchaseFromGramPrice(65.5, 9, 7.123456);
    expect(r.total).toBe(589.5);
    expect(r.costLocal).toBe(4199.28);
  });

  it('العملة المحلية بسعر صرف 1', () => {
    const r = purchaseFromGramPrice(420.125, 2.5, 1);
    expect(r.total).toBe(1050.31);
    expect(r.costLocal).toBe(1050.31);
  });

  it('يرفض القيم السالبة وسعر صرف صفر', () => {
    expect(() => purchaseFromGramPrice(-1, 1, 1)).toThrow(PricingError);
    expect(() => purchaseFromGramPrice(1, -1, 1)).toThrow(PricingError);
    expect(() => purchaseFromGramPrice(1, 1, 0)).toThrow(PricingError);
  });

  it('convertToLocal مقرّب نصف لأعلى', () => {
    expect(convertToLocal(1.005, 1)).toBe(1.01);
    expect(convertToLocal(100, 6.789)).toBe(678.9);
  });
});

describe('إجماليات الفاتورة', () => {
  it('الإجمالي = مجموع السطور المقرّبة، وسعر الوحدة يُقرَّب لخانتين', () => {
    const r = computeInvoiceTotals([
      { unitPrice: 1234.567, quantity: 1 },
      { unitPrice: 0.335, quantity: 3 },
    ]);
    expect(r.lines[0]).toEqual({ unitPrice: 1234.57, quantity: 1, lineTotal: 1234.57 });
    expect(r.lines[1]).toEqual({ unitPrice: 0.34, quantity: 3, lineTotal: 1.02 });
    expect(r.total).toBe(1235.59);
  });

  it('لا انحراف عائم في مجموع كثير من السطور', () => {
    const lines = Array.from({ length: 10 }, () => ({ unitPrice: 0.1, quantity: 1 }));
    expect(computeInvoiceTotals(lines).total).toBe(1);
    // المقارنة مع الجمع العائم المباشر
    expect(lines.reduce((s, l) => s + l.unitPrice, 0)).not.toBe(1);
  });

  it('1.005 × 1 → 1.01 (Math.round العائم يعطي 1.00)', () => {
    expect(Math.round(1.005 * 100) / 100).toBe(1);
    expect(computeInvoiceTotals([{ unitPrice: 1.005, quantity: 1 }]).total).toBe(1.01);
  });

  it('يرفض كمية غير صحيحة', () => {
    expect(() => computeInvoiceTotals([{ unitPrice: 10, quantity: 1.5 }])).toThrow(PricingError);
    expect(() => computeInvoiceTotals([{ unitPrice: 10, quantity: 0 }])).toThrow(PricingError);
  });
});

describe('الأطقم', () => {
  it('تجميع الأوزان بدقة ثلاث خانات', () => {
    const t = sumComponentWeights([
      { weight: 0.1, stoneWeight: 0.01, inlaysWeight: 0 },
      { weight: 0.2, stoneWeight: 0.02, inlaysWeight: 0.003 },
    ]);
    expect(t).toEqual({ totalWeight: 0.3, stoneWeight: 0.03, inlaysWeight: 0.003, netGoldWeight: 0.267 });
  });

  it('قيمة الطقم = مجموع المكونات كلٌّ بعياره + الأحجار الخاصة (BR-10 لكل مكوّن)', () => {
    const v = computeSetValue(
      [
        { karat: 21, weight: 10, stoneWeight: 0.8, inlaysWeight: 0.2, stonePrice: null },
        { karat: 18, weight: 5, stoneWeight: 0.5, inlaysWeight: 0, stonePrice: 150 },
        { karat: 24, weight: 0, stoneWeight: 0, inlaysWeight: 0 }, // يُتجاهل
      ],
      2000,
      6,
      'TOTAL',
    );
    // المكوّن 1 (TOTAL): 10غ ؛ المكوّن 2: حجر بسعر ⇒ يُخصم (BR-10) ⇒ 4.5غ
    expect(v.basisWeight.toNumber()).toBe(14.5);
    expect(v.pieceCount).toBe(2);
    expect(v.stoneValue.toNumber()).toBe(150);
    const expectedGold = gramPriceForKarat(2000, 6, 21)
      .times(10)
      .plus(gramPriceForKarat(2000, 6, 18).times(4.5));
    expect(v.goldValue.equals(expectedGold)).toBe(true);
    expect(v.netGoldWeight.toNumber()).toBe(13.5);
  });
});
