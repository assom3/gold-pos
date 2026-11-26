#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# تهيئة بيئة التطوير على Linux / GitHub Codespaces — آمنة وقابلة للتكرار.
#
#   npm run codespaces:setup            تهيئة كاملة (أول مرة أو بعد سحب تغييرات)
#   bash tools/codespaces-setup.sh --on-start   (يستدعيها Codespaces عند كل تشغيل)
#
# ما تفعله:
#   1) تثبيت الحزم إن لم تكن مثبتة
#   2) إنشاء apps/api/.env مرة واحدة (سر جلسات عشوائي) — لا تستبدل ملفاً موجوداً أبداً
#   3) انتظار MySQL حتى يصبح جاهزاً
#   4) prisma generate ثم prisma db push (بدون --accept-data-loss: أي تغيير يحذف بيانات يُرفض)
#   5) البيانات الأولية (seed) — upsert لا يعدّل شيئاً موجوداً
#
# لا تشغّل db:reset ولا أي أمر حذف.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
ROOT="$(pwd)"
MODE="${1:-full}"
ENV_FILE="apps/api/.env"

step() { printf '\n\033[1;33m▶ %s\033[0m\n' "$*"; }
ok() { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;31m⚠ %s\033[0m\n' "$*"; }

# ── 1) الحزم ────────────────────────────────────────────────────────────────
if [ ! -d node_modules/.bin ] || [ ! -e node_modules/@gold/pricing ]; then
  step "تثبيت الحزم (npm ci)"
  npm ci
else
  ok "الحزم مثبتة"
fi

# ── 2) ملف البيئة ───────────────────────────────────────────────────────────
codespace_origin() {
  local port="$1"
  if [ -n "${CODESPACE_NAME:-}" ] && [ -n "${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-}" ]; then
    echo "https://${CODESPACE_NAME}-${port}.${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN}"
  else
    echo "http://localhost:${port}"
  fi
}

if [ ! -f "$ENV_FILE" ]; then
  step "إنشاء $ENV_FILE (مرة واحدة)"
  DB_HOST="${GOLD_DB_HOST:-127.0.0.1}"
  DB_PORT="${GOLD_DB_PORT:-3306}"
  DB_USER="${GOLD_DB_USER:-gold}"
  DB_PASSWORD="${GOLD_DB_PASSWORD:-gold-codespaces-dev}"
  DB_NAME="${GOLD_DB_NAME:-gold_pos}"
  ENC_PASSWORD="$(node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$DB_PASSWORD")"
  SECRET="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(48).toString("base64url"))')"
  WEB_ORIGIN="$(codespace_origin 5173)"

  umask 077
  cat > "$ENV_FILE" <<EOF
# أُنشئ تلقائياً بواسطة tools/codespaces-setup.sh — للتطوير فقط، غير مُتتبَّع في git.
DATABASE_URL="mysql://${DB_USER}:${ENC_PASSWORD}@${DB_HOST}:${DB_PORT}/${DB_NAME}"
PORT=4000
NODE_ENV=development
SESSION_SECRET="${SECRET}"
SESSION_DAYS=7
# عنوان الواجهة؛ داخل Codespaces يُضاف عنوان المنفذ 5173 المُعاد توجيهه تلقائياً أيضاً
APP_ORIGIN="${WEB_ORIGIN}"

# سعر الأونصة: manual افتراضياً. للتحديث التلقائي ضع GOLD_PRICE_PROVIDER=api
# والمفتاح في سر Codespaces باسم GOLD_PRICE_API_KEY (لا تكتبه هنا إن أمكن).
GOLD_PRICE_PROVIDER=manual
GOLD_PRICE_API_URL=https://goldapi.dev/api/v1
GOLD_PRICE_REFRESH_MINUTES=10

FX_PROVIDER=manual
LOCAL_CURRENCY=LYD

# النسخ الاحتياطي: backups/ داخل المشروع (/workspaces محفوظ عبر إيقاف/تشغيل الـCodespace)
BACKUP_SCHEDULER=on
EOF
  ok "تم إنشاء $ENV_FILE (صلاحيات 600)"
else
  ok "$ENV_FILE موجود — لم يُعدَّل"
fi

# قراءة DATABASE_URL من الملف لانتظار القاعدة بنفس الإعدادات التي سيستعملها الخادم
read -r DB_HOST DB_PORT DB_USER DB_PASSWORD DB_NAME < <(node -e '
  const fs = require("node:fs");
  const m = fs.readFileSync(process.argv[1], "utf8").match(/^DATABASE_URL\s*=\s*"?([^"\n]+)"?/m);
  if (!m) { console.error("DATABASE_URL غير موجود في " + process.argv[1]); process.exit(1); }
  const u = new URL(m[1]);
  console.log([u.hostname, u.port || "3306", decodeURIComponent(u.username), decodeURIComponent(u.password), u.pathname.slice(1).split("?")[0]].join(" "));
' "$ENV_FILE")

# ── 3) انتظار MySQL ─────────────────────────────────────────────────────────
step "انتظار MySQL على ${DB_HOST}:${DB_PORT}"
ready=0
for i in $(seq 1 90); do
  if MYSQL_PWD="$DB_PASSWORD" mysqladmin ping --host="$DB_HOST" --port="$DB_PORT" --user="$DB_USER" --protocol=TCP --silent >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 2
done
if [ "$ready" != 1 ]; then
  warn "MySQL لم يصبح جاهزاً خلال 3 دقائق. راجع: docker logs (خدمة db) أو أعد بناء الحاوية."
  exit 1
fi
ok "MySQL جاهز"

# ── 4) Prisma ───────────────────────────────────────────────────────────────
step "توليد Prisma Client"
npm run db:generate --silent

step "مزامنة مخطط القاعدة (prisma db push — يرفض أي تغيير يحذف بيانات)"
if ! npm run db:push --silent -w @gold/api -- --skip-generate; then
  warn "تعذرت مزامنة المخطط. إن كان السبب «data loss» فخذ نسخة احتياطية أولاً (npm run db:backup) وراجع docs/CODESPACES.md."
  exit 1
fi

# ── 5) البيانات الأولية ─────────────────────────────────────────────────────
step "البيانات الأولية (seed — لا يعدّل الموجود)"
npm run db:seed --silent

# ── ملخص ───────────────────────────────────────────────────────────────────
WEB_URL="$(codespace_origin 5173)"
API_URL="$(codespace_origin 4000)"
printf '\n\033[1;32m══════════ البيئة جاهزة ══════════\033[0m\n'
echo "  شغّل التطبيق:      npm run dev"
echo "  الواجهة:           ${WEB_URL}"
echo "  فحص صحة الخادم:    ${API_URL}/api/health"
echo "  الدليل:            docs/CODESPACES.md"
if [ "$MODE" = "--on-start" ]; then
  echo "  (تشغيل تلقائي عند بدء الـCodespace — البيانات محفوظة)"
fi
