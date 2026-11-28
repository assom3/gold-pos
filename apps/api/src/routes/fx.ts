import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../db.js';
import { ah, ok, paging, qInt } from '../lib/http.js';
import { badRequest } from '../lib/errors.js';
import { requireRole } from '../auth/middleware.js';
import { ensureBaseRows, listFxRates, setAuto, setChequeBank, setManual } from '../lib/fx.js';
import { getSyncStatus, runFxSync } from '../lib/fx-sync.js';
import { MAX_RATE, MIN_RATE } from '../lib/fulus.js';

export const fxRouter = Router();

const keySchema = z.string().regex(/^(USD|EUR):(CASH|CHEQUE|BANK:[a-z0-9_]+)$/, 'مفتاح سعر غير صالح');
const manualSchema = z.object({
  value: z
    .number({ error: 'أدخل السعر' })
    .min(MIN_RATE, `السعر يجب أن يكون بين ${MIN_RATE} و${MAX_RATE}`)
    .max(MAX_RATE, `السعر يجب أن يكون بين ${MIN_RATE} و${MAX_RATE}`),
});

/** كل الأسعار + حالة المزامنة (لا يحتوي أي سر؛ configured قيمة منطقية فقط) */
fxRouter.get(
  '/',
  ah(async (_req, res) => {
    await ensureBaseRows();
    const [rates, status] = await Promise.all([listFxRates(), getSyncStatus()]);
    return ok(res, { rates, status });
  }),
);

/** سجل الأسعار لمفتاح معيّن */
fxRouter.get(
  '/history',
  ah(async (req, res) => {
    const key = keySchema.parse(req.query.key);
    const { pageSize, skip, take } = paging(req);
    const where = { key };
    const [rows, total] = await Promise.all([
      prisma.fxRateHistory.findMany({ where, orderBy: { fetchedAt: 'desc' }, skip, take }),
      prisma.fxRateHistory.count({ where }),
    ]);
    return ok(res, { rows, total, page: qInt(req.query.page, 1, 1), pageSize });
  }),
);

/** مزامنة فورية من Fulus (تحترم الحصة اليومية وفاصلاً أدنى بين محاولتين) */
fxRouter.post(
  '/sync',
  requireRole('OWNER'),
  ah(async (_req, res) => {
    const summary = await runFxSync('manual');
    if (summary.skipped === 'not_configured') {
      throw badRequest('Fulus غير مفعّل: لم يُضبط FULUS_API_TOKEN على الخادم.');
    }
    if (summary.skipped === 'too_soon') {
      throw badRequest('تمت مزامنة قبل لحظات. انتظر دقيقة ثم أعد المحاولة.');
    }
    const status = await getSyncStatus();
    return ok(res, { summary, status });
  }),
);

/** المصرف الذي يُعتمد سعره كسعر «الصك المصدق» في الفواتير */
fxRouter.put(
  '/cheque/bank',
  requireRole('OWNER'),
  ah(async (req, res) => {
    const { bank } = z.object({ bank: z.string().regex(/^[a-z0-9_]+$/) }).parse(req.body);
    await setChequeBank(bank, req.user!.id);
    return ok(res, { rates: await listFxRates() });
  }),
);

/** إدخال سعر يدوي — يثبّت هذا السعر وحده على اليدوي */
fxRouter.put(
  '/:key/manual',
  requireRole('OWNER'),
  ah(async (req, res) => {
    const key = keySchema.parse(req.params.key);
    const { value } = manualSchema.parse(req.body);
    await setManual(key, value, req.user!.id);
    return ok(res, { rates: await listFxRates() });
  }),
);

/** العودة للتلقائي لهذا السعر (آخر قيمة Fulus صالحة تصبح نشطة فوراً) */
fxRouter.post(
  '/:key/auto',
  requireRole('OWNER'),
  ah(async (req, res) => {
    const key = keySchema.parse(req.params.key);
    const { hasAuto } = await setAuto(key, req.user!.id);
    return ok(res, { hasAuto, rates: await listFxRates() });
  }),
);
