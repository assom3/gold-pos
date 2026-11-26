# تشغيل نظام «ذهب» داخل GitHub Codespaces

هذا الدليل يشرح خطوة بخطوة كيف تفتح المشروع وتشغّله وتطوّره وتختبره **داخل GitHub Codespaces** مباشرة من المتصفح، دون تثبيت أي شيء على جهازك.

> **تنبيه مهم:** Codespaces **بيئة تطوير واختبار**، وليست استضافة إنتاج دائمة. الـCodespace يتوقف تلقائياً بعد فترة خمول (30 دقيقة افتراضياً)، وقد يُحذف بعد مدة طويلة من عدم الاستعمال حسب إعدادات حسابك. لا تعتمد عليه لتشغيل المحل الفعلي على مدار الساعة، ولا تضع فيه بيانات زبائن حقيقية.

---

## 1. ما الذي يُجهَّز تلقائياً؟

عند إنشاء الـCodespace تُبنى بيئة مكوّنة من حاويتين (ملفات `.devcontainer/`):

| الخدمة | الوصف | المنفذ |
|---|---|---|
| `app` | Node.js 22 + عميل MySQL 8.4 الرسمي (`mysql` و`mysqldump` و`mysqladmin`)؛ هنا يعمل VS Code والخادم والواجهة | — |
| `db` | **MySQL 8.4 LTS** (نفس إصدار التطوير على Windows)، والبيانات في volume دائم `gold-pos-mysql-data` | `3306` **داخلي فقط** |

ثم تُنفَّذ الخطوات التالية تلقائياً بالترتيب:

```
فتح Codespace
   ↓  بناء الحاويتين
   ↓  تشغيل MySQL وانتظار فحص الصحة (healthcheck)
   ↓  npm ci                         ← تثبيت الحزم
   ↓  tools/codespaces-setup.sh      ← إنشاء apps/api/.env مرة واحدة بسر جلسات عشوائي
   ↓                                  ← انتظار MySQL
   ↓                                  ← prisma generate + prisma db push (بدون حذف بيانات)
   ↓                                  ← seed (البيانات الأولية، لا يعدّل الموجود)
   ↓
جاهز: شغّل  npm run dev
```

- لا يُنفَّذ **أي أمر حذف** تلقائياً (لا `db:reset` ولا `--force-reset` ولا `--accept-data-loss`).
- عند كل تشغيل لاحق للـCodespace يُعاد تشغيل نفس السكربت بوضع `--on-start`: ينتظر MySQL ويزامن المخطط إن تغيّر، ولا يلمس `apps/api/.env` الموجود.

---

## 2. إنشاء الـCodespace

1. افتح صفحة المستودع على GitHub: `https://github.com/assom3/gold-pos`.
2. اضغط الزر الأخضر **Code** ← تبويب **Codespaces** ← **Create codespace on main**.
   - لاختيار حجم الجهاز: **Code ← Codespaces ← ⋯ ← New with options**. الحد الأدنى المطلوب 2 نواة و4GB ذاكرة (مضبوط في `hostRequirements`).
3. انتظر حتى يكتمل البناء (أول مرة قد تستغرق 3–6 دقائق). ستظهر نافذة الطرفية **postCreateCommand** وفي آخرها:

   ```
   ══════════ البيئة جاهزة ══════════
     شغّل التطبيق:      npm run dev
     الواجهة:           https://<اسم-الـcodespace>-5173.app.github.dev
     فحص صحة الخادم:    https://<اسم-الـcodespace>-4000.app.github.dev/api/health
   ```

> إن فشلت خطوة التهيئة لأي سبب، افتح طرفية جديدة وشغّل: `npm run codespaces:setup` — السكربت آمن للتكرار.

---

## 3. فتح الطرفية وتشغيل التطبيق

1. افتح طرفية: القائمة **Terminal ← New Terminal** (أو `` Ctrl+` ``).
2. شغّل:

   ```bash
   npm run dev
   ```

   يعمل الخادم (`api` على المنفذ 4000) والواجهة (`web` على المنفذ 5173) معاً مع إعادة تحميل تلقائي عند تعديل الكود.

3. ستفتح الواجهة تلقائياً في تبويب جديد أول مرة. إن لم تفتح: تبويب **PORTS** أسفل VS Code ← السطر **Gold POS — الواجهة (5173)** ← أيقونة الكرة الأرضية **Open in Browser**.

### بيانات الدخول في بيئة التطوير

| الدور | اسم الدخول | كلمة المرور |
|---|---|---|
| مالك | `admin` | `Admin@2026` |
| بائع | `seller` | `Seller@2026` |

هذه كلمات **تطوير فقط**. الخادم يطبع تحذيراً عند الإقلاع ما دامت صالحة، و**يرفض التشغيل بـ`NODE_ENV=production`** إن بقيت صالحة. لاستعمال كلمات أخرى منذ البداية، أنشئ سرَّي Codespaces باسم `SEED_OWNER_PASSWORD` و`SEED_SELLER_PASSWORD` **قبل** إنشاء الـCodespace (راجع القسم 7).

### إيقاف التطبيق

- في الطرفية التي يعمل فيها `npm run dev` اضغط **Ctrl+C**. هذا يوقف الخادم والواجهة فقط؛ MySQL يبقى يعمل في الخلفية وبياناته محفوظة.

---

## 4. عناوين الواجهة والخادم

كل منفذ يُعاد توجيهه إلى عنوان HTTPS بالصيغة:

```
https://<اسم-الـcodespace>-<المنفذ>.app.github.dev
```

| ماذا | العنوان |
|---|---|
| الواجهة | `https://<اسم-الـcodespace>-5173.app.github.dev` |
| فحص صحة الخادم مباشرة | `https://<اسم-الـcodespace>-4000.app.github.dev/api/health` |
| فحص الصحة عبر الواجهة (نفس الخادم) | `https://<اسم-الـcodespace>-5173.app.github.dev/api/health` |

- اسم الـCodespace موجود في المتغير `$CODESPACE_NAME`؛ للحصول على العنوان الكامل من الطرفية:

  ```bash
  echo "https://${CODESPACE_NAME}-5173.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}"
  ```

- من داخل الطرفية نفسها يمكنك دائماً استعمال `http://localhost:4000/api/health`:

  ```bash
  curl -s http://localhost:4000/api/health
  ```

### كيف تعمل الواجهة مع الخادم؟

- الواجهة لا تستعمل أي عنوان `localhost` ثابت؛ كل الطلبات تذهب إلى المسار النسبي `/api`، ويقوم **Vite proxy** بتمريرها إلى الخادم على `127.0.0.1:4000` داخل الـCodespace.
- لذلك المتصفح يرى أصلاً واحداً فقط (المنفذ 5173): كوكي الجلسة `gold_session` (httpOnly، SameSite=Lax) يعمل دون أي إعداد CORS خاص.
- الخادم يتعرّف تلقائياً على عنوان Codespaces (من `CODESPACE_NAME` و`GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN`) ويضيفه إلى الأصول المسموحة في CORS وفي حماية الأصل (`originGuard`)، **في وضع التطوير فقط**.
- Vite يقبل ترويسة `Host` من نطاق `*.app.github.dev` فقط عند العمل داخل Codespaces، ويُبقي حماية DNS rebinding لأي نطاق آخر.

---

## 5. خصوصية المنافذ (Port visibility)

| المنفذ | الافتراضي | ملاحظة |
|---|---|---|
| 5173 الواجهة | **Private** | يفتحه حسابك على GitHub فقط |
| 4000 الخادم | **Private** | لاختبار الـAPI مباشرة |
| 3306 MySQL | **غير مُعاد توجيهه إطلاقاً** | يستمع على `127.0.0.1` داخل الحاوية فقط |

**Private** يعني أن GitHub يطلب تسجيل دخولك قبل الوصول، ولا يستطيع غيرك فتح الرابط.

### تغيير خصوصية منفذ (عند الحاجة فقط)

1. تبويب **PORTS** ← زر الفأرة الأيمن على المنفذ ← **Port Visibility**.
2. اختر:
   - **Private** (الافتراضي والموصى به).
   - **Private to Organization**: لأعضاء المنظمة فقط.
   - **Public**: أي شخص لديه الرابط — **لا تستعمله** مع بيانات حقيقية، ولا تجعل المنفذ 4000 عاماً أبداً.

أو من الطرفية بأداة GitHub CLI:

```bash
gh codespace ports visibility 5173:private -c "$CODESPACE_NAME"
```

> لا تُعِد توجيه المنفذ 3306 ولا تجعله عاماً. للوصول إلى القاعدة استعمل الطرفية (`mysql`) أو Prisma Studio (القسم 8).

---

## 6. حفظ البيانات وإعادة التشغيل

| الحدث | بيانات MySQL | الكود و`apps/api/.env` و`backups/` |
|---|---|---|
| إيقاف `npm run dev` (Ctrl+C) | محفوظة | محفوظة |
| إيقاف الـCodespace (Stop) أو توقفه تلقائياً بعد الخمول | **محفوظة** (volume) | محفوظة |
| إعادة تشغيل الـCodespace | محفوظة | محفوظة |
| **Rebuild Container** | غالباً محفوظة (volume)، لكن **خذ نسخة احتياطية قبلها** | محفوظة (`/workspaces`) |
| **Full Rebuild** أو **حذف الـCodespace** | **تُفقد** | تُفقد عند الحذف (ما لم تُدفع إلى git) |

### إيقاف الـCodespace وإعادة تشغيله

- **إيقاف:** من `https://github.com/codespaces` ← ⋯ بجانب الـCodespace ← **Stop codespace**. أو من VS Code: لوحة الأوامر (F1) ← **Codespaces: Stop Current Codespace**.
- **إعادة التشغيل:** افتحه من نفس الصفحة. تُشغَّل خدمة MySQL تلقائياً ثم سكربت `--on-start`. بعدها شغّل `npm run dev` من جديد.

### نسخة احتياطية قبل أي عملية خطرة

```bash
npm run db:backup          # ينشئ backups/gold_pos-YYYYMMDD-HHMMSS.sql
```

مجلد `backups/` داخل `/workspaces` فيبقى بعد Rebuild، ومستثنى من git. لتنزيل النسخة إلى جهازك: زر الفأرة الأيمن على الملف في مستكشف الملفات ← **Download**. ويمكن أيضاً النسخ والتنزيل من صفحة **النسخ الاحتياطي** داخل التطبيق (للمالك).

### الاستعادة

```bash
# أوقف npm run dev أولاً (Ctrl+C)
npm run db:restore -- backups/gold_pos-YYYYMMDD-HHMMSS.sql --yes
```

يُنشئ الأمر نسخة أمان `backups/pre-restore-*.sql.gz` قبل الاستبدال. النسخ المأخوذة في Codespaces متوافقة مع MySQL على Windows والعكس (نفس عميل MySQL 8.4).

---

## 7. متغيرات البيئة

يُنشأ `apps/api/.env` تلقائياً **مرة واحدة** بصلاحيات `600` وهو مستثنى من git. يمكنك تعديله يدوياً ثم إعادة تشغيل `npm run dev`.

| المتغير | القيمة في Codespaces | الوصف |
|---|---|---|
| `DATABASE_URL` | `mysql://gold:…@127.0.0.1:3306/gold_pos` | اتصال Prisma بقاعدة MySQL داخل الـCodespace |
| `PORT` | `4000` | منفذ الخادم |
| `NODE_ENV` | `development` | لا تستعمل `production` في Codespaces |
| `SESSION_SECRET` | عشوائي 64 حرفاً | مطلوب (16 حرفاً على الأقل). الإنتاج يرفض قيم المثال مثل `change-me…` |
| `SESSION_DAYS` | `7` | مدة صلاحية الجلسة بالأيام |
| `APP_ORIGIN` | `https://<اسم>-5173.app.github.dev` | أصل الواجهة؛ في التطوير يُضاف عنوان Codespaces تلقائياً حتى لو تغيّر هذا |
| `TRUST_PROXY` | غير مضبوط (`0`) | اتركه 0؛ Vite proxy محلي ولا حاجة للثقة بـ`X-Forwarded-For` |
| `GOLD_PRICE_PROVIDER` | `manual` | `api` لتفعيل الجلب من goldapi.dev |
| `GOLD_PRICE_API_URL` | `https://goldapi.dev/api/v1` | عنوان المزوّد |
| `GOLD_PRICE_API_KEY` | — | **سر**: ضعه كسر Codespaces (أدناه) لا في الملف إن أمكن. يبقى في الخادم فقط ولا يصل للمتصفح |
| `GOLD_PRICE_REFRESH_MINUTES` | `10` | فاصل التحديث التلقائي (0 = تعطيل) |
| `FX_PROVIDER` | `manual` | سعر الصرف يُدخل يدوياً |
| `LOCAL_CURRENCY` | `LYD` | للعرض في سجل الإقلاع؛ العملة الفعلية من الإعدادات |
| `BACKUP_SCHEDULER` | `on` | `off` يعطّل النسخ المجدول (اليدوي يبقى) |
| `BACKUP_DIR` | غير مضبوط ⇒ `backups/` | مجلد النسخ |
| `BACKUP_COPY_DIR` | — | مجلد إضافي لنسخة ثانية |
| `BACKUP_MYSQLDUMP_PATH` | — | غير مطلوب: `mysqldump` موجود في PATH |

متغيرات تقرأها أدوات Codespaces/Linux (اختيارية):

| المتغير | الاستعمال |
|---|---|
| `GOLD_DB_PASSWORD` / `GOLD_DB_ROOT_PASSWORD` | كلمتا مرور MySQL للتطوير (الافتراضي `gold-codespaces-dev` / `gold-codespaces-root`، داخلية فقط). لتغييرهما ضعهما في `.devcontainer/.env` (مستثنى من git) **قبل أول بناء**؛ MySQL يطبّقهما عند تهيئة volume البيانات لأول مرة فقط |
| `GOLD_TZ` (في `.devcontainer/.env`) | المنطقة الزمنية للخادم (الافتراضي `Africa/Tripoli`)؛ تحدد «مبيعات اليوم» ووقت النسخ اليومي |
| `SEED_OWNER_PASSWORD` / `SEED_SELLER_PASSWORD` | كلمات مرور المستخدمَين عند أول seed (إلزامية في الإنتاج) |
| `API_PORT` / `WEB_PORT` / `VITE_API_TARGET` | تغيير منفذ الخادم الذي يوجّه إليه Vite، أو منفذ الواجهة |
| `QA_OWNER_PASSWORD` / `QA_SELLER_PASSWORD` (و`*_USERNAME`) | لأدوات الاختبار إن غيّرت كلمات المرور |
| `RESTORE_DATABASE_URL` | قاعدة معزولة لفحص الاستعادة (`npm run test:restore`) |

### أسرار Codespaces (للمفاتيح وكلمات المرور)

1. GitHub ← **Settings** ← **Codespaces** ← **Secrets** ← **New secret**.
2. أنشئ مثلاً `GOLD_PRICE_API_KEY` واختر المستودع `assom3/gold-pos`.
3. أعد تشغيل الـCodespace. الأسرار تصل كمتغيرات بيئة، و`dotenv` لا يستبدل متغيراً موجوداً، فتُستعمل تلقائياً. ثم ضع `GOLD_PRICE_PROVIDER=api` في `apps/api/.env`.

> لا تكتب مفاتيح حقيقية في أي ملف متتبَّع في git، ولا تدفع `apps/api/.env`.

---

## 8. أوامر مفيدة داخل Codespaces

| الأمر | الوظيفة |
|---|---|
| `npm run dev` | الخادم والواجهة معاً |
| `npm run codespaces:setup` | إعادة التهيئة الآمنة (بعد `git pull` يغيّر المخطط مثلاً) |
| `npm test` | اختبارات محرك التسعير |
| `npm run typecheck` | فحص الأنواع |
| `npm run build` | بناء الخادم والواجهة |
| `npm run test:integration` | فحص تكاملي على خادم حي (يتطلب `npm run dev`) |
| `npm run test:financial` | الدقة المالية والتزامن على خادم حي |
| `npm run test:backup` | النسخ الاحتياطي على خادم حي |
| `npm run test:stress` | فحص الحِمل |
| `npm run db:cleanup-qa` | حذف بيانات الاختبار `QA-` بعد الفحوص |
| `npm run db:studio` | Prisma Studio (يفتح المنفذ 5555 بشكل خاص) |
| `mysql -h 127.0.0.1 -u gold -p gold_pos` | طرفية MySQL (كلمة المرور `gold-codespaces-dev` ما لم تغيّرها) |

### اختبارات على قاعدة معزولة (موصى به)

الاختبارات التكاملية تُنشئ بيانات `QA-` وتعدّل بعض الإعدادات. لتشغيلها دون لمس قاعدة التطوير `gold_pos`، استعمل القاعدة المعزولة `gold_pos_test` الموجودة مسبقاً:

```bash
# طرفية 1: خادم على القاعدة المعزولة ومنفذ مختلف
DATABASE_URL="mysql://gold:gold-codespaces-dev@127.0.0.1:3306/gold_pos_test" npm run db:push -w @gold/api -- --skip-generate
DATABASE_URL="mysql://gold:gold-codespaces-dev@127.0.0.1:3306/gold_pos_test" npm run db:seed
DATABASE_URL="mysql://gold:gold-codespaces-dev@127.0.0.1:3306/gold_pos_test" PORT=4100 BACKUP_SCHEDULER=off npm run dev:api

# طرفية 2
export API_BASE_URL=http://localhost:4100/api
npm run test:integration && npm run test:financial && npm run test:backup

# فحص النسخ والاستعادة إلى قاعدة الاستعادة المعزولة
DATABASE_URL="mysql://gold:gold-codespaces-dev@127.0.0.1:3306/gold_pos_test" \
RESTORE_DATABASE_URL="mysql://gold:gold-codespaces-dev@127.0.0.1:3306/gold_pos_restore_test" \
npm run test:restore
```

> `test:restore` يرفض العمل إلا إذا كان اسم قاعدة الهدف ينتهي بـ`_restore_test`.

---

## 9. الفروقات بين Windows و Codespaces

| الموضوع | Windows (البيئة الحالية) | Codespaces / Linux |
|---|---|---|
| تشغيل MySQL | `tools/mysql-init.ps1` و`mysql-start.ps1` (MySQL محمول في `tools/mysql/`) | خدمة `db` في Docker تبدأ تلقائياً؛ لا حاجة لسكربتات PowerShell |
| إيقاف MySQL | `tools/mysql-stop.ps1` | يتوقف مع الـCodespace |
| أمر npm | `npm.cmd` (سياسة تنفيذ PowerShell) | `npm` |
| ملف البيئة | يُنسخ يدوياً من `.env.example` | يُنشأ تلقائياً بسر عشوائي |
| كلمة مرور MySQL | `Gold@Dev2026` (محلية) | `gold-codespaces-dev` (داخلية) |
| مكان `mysqldump` | يُكتشف داخل `tools/mysql/mysql-*/bin` | `/usr/local/bin/mysqldump` (MySQL 8.4 الرسمي) |
| عناوين الوصول | `http://localhost:5173` | `https://<اسم>-5173.app.github.dev` |
| المنطقة الزمنية | توقيت الجهاز | `GOLD_TZ` (الافتراضي `Africa/Tripoli`) |
| توليد PDF للوثائق | Edge | Chromium (اضبط `PDF_BROWSER` إن لزم) |

سكربتات PowerShell صارت تعتمد على مسارها (`$PSScriptRoot`) بدل المسار الثابت `C:\Users\D047\Gold`، فتعمل كما هي على نفس الجهاز ومن أي مجلد آخر.

---

## 10. حل المشاكل

| المشكلة | الحل |
|---|---|
| `postCreateCommand` فشل | افتح طرفية وشغّل `npm run codespaces:setup` واقرأ آخر رسالة |
| «MySQL لم يصبح جاهزاً» | F1 ← **Codespaces: Rebuild Container** (البيانات في volume). خذ `npm run db:backup` أولاً إن أمكن |
| الصفحة تعرض «Blocked request. This host is not allowed» | تأكد أنك داخل Codespaces (المتغير `CODESPACES=true`) وأعد تشغيل `npm run dev` |
| «أصل الطلب غير مسموح» عند الحفظ | افتح الواجهة من رابط المنفذ **5173** وليس 4000؛ أو اضبط `APP_ORIGIN` على رابط الواجهة |
| تسجيل الدخول لا يثبت | امسح كوكيز النطاق `app.github.dev` وافتح الرابط من جديد |
| `npm run dev` يقول المنفذ مستعمل | يوجد تشغيل سابق: أغلق الطرفية القديمة أو `kill` العملية من تبويب PORTS |
| `db push` يرفض بسبب «data loss» | هذا مقصود لحماية البيانات. خذ نسخة احتياطية، ثم راجع التغيير في `schema.prisma` قبل أي قرار |
| أريد البدء من الصفر | **يحذف كل البيانات:** خذ نسخة أولاً، ثم `npm run db:reset` |
