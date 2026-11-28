# خدمة Windows لـ MySQL المحمول داخل الريبو — الحل النهائي لضمان بقاء القاعدة تعمل.
#
#   تشغيل كمسؤول (مرة واحدة):
#     powershell -ExecutionPolicy Bypass -File .\tools\mysql-service.ps1
#
#   أوامر أخرى (كمسؤول أيضاً):
#     ... -Action status   عرض الحالة
#     ... -Action remove   إزالة الخدمة (يبقى مجلد البيانات كما هو)
#
# ما تفعله الخدمة:
#   - تبدأ تلقائياً مع تشغيل Windows (start= auto)
#   - عند توقف العملية فجأة يعيدها مدير الخدمات تلقائياً (restart/5000ms...)
#   - مستقلة تماماً عن أي طرفية أو جلسة OpenCode؛ إغلاقها لا يمسّ MySQL
#   - لا فحص دوري ولا مهام مجدولة

param(
    [ValidateSet('install', 'remove', 'status')]
    [string]$Action = 'install'
)

$ErrorActionPreference = 'Stop'
$ServiceName = 'GoldPOSMySQL'
$root        = Join-Path $PSScriptRoot 'mysql'
$myini       = Join-Path $root 'my.ini'
$mysqlBase   = Join-Path $root 'mysql-8.4.0-winx64\bin'
$mysqld      = Join-Path $mysqlBase 'mysqld.exe'
$mysqladmin  = Join-Path $mysqlBase 'mysqladmin.exe'
$pidFile     = Join-Path $root '.supervisor.json'

function Test-Administrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Test-ServiceExists {
    $output = & sc.exe query $ServiceName 2>$null
    return ($LASTEXITCODE -eq 0) -and ($output -match 'SERVICE_NAME')
}

function Wait-Port([int]$TimeoutSeconds = 40) {
    for ($i = 0; $i -lt ($TimeoutSeconds * 2); $i++) {
        if (Get-NetTCPConnection -State Listen -LocalPort 3306 -ErrorAction SilentlyContinue) {
            return $true
        }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Stop-ManualInstance {
    if (Test-Path $pidFile) {
        try {
            $supervisorPid = (Get-Content -Raw $pidFile | ConvertFrom-Json).pid
            if ($supervisorPid) {
                Stop-Process -Id $supervisorPid -Force -ErrorAction SilentlyContinue
            }
        } catch { }
        Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 300
    }

    if (Get-NetTCPConnection -State Listen -LocalPort 3306 -ErrorAction SilentlyContinue) {
        & $mysqladmin --defaults-file="$myini" -u root --skip-password shutdown 2>$null | Out-Null
        for ($i = 0; $i -lt 20; $i++) {
            if (-not (Get-NetTCPConnection -State Listen -LocalPort 3306 -ErrorAction SilentlyContinue)) {
                return
            }
            Start-Sleep -Milliseconds 500
        }
        throw 'تعذر إيقاف نسخة MySQL اليدوية قبل تثبيت الخدمة.'
    }
}

if (-not (Test-Administrator)) {
    Write-Host '✗ هذا السكربت يحتاج صلاحيات مدير. شغّله من نافذة PowerShell كمسؤول.' -ForegroundColor Red
    exit 1
}

if (-not (Test-Path $mysqld)) {
    Write-Host "✗ لم أجد mysqld في $mysqlBase — شغّل tools/mysql-init.ps1 أولاً." -ForegroundColor Red
    exit 1
}

switch ($Action) {
    'status' {
        if (-not (Test-ServiceExists)) {
            Write-Host "الخدمة $ServiceName غير مثبّتة." -ForegroundColor DarkGray
            exit 0
        }
        & sc.exe query $ServiceName
        & sc.exe qc $ServiceName
        exit 0
    }

    'remove' {
        if (-not (Test-ServiceExists)) {
            Write-Host "الخدمة $ServiceName غير مثبّتة أصلاً." -ForegroundColor DarkGray
            exit 0
        }
        & sc.exe stop $ServiceName 2>$null | Out-Null
        Start-Sleep -Seconds 2
        & $mysqld --remove $ServiceName | Out-Null
        Write-Host "✓ أُزيلت الخدمة $ServiceName (مجلد البيانات لم يُمسّ)." -ForegroundColor Green
        exit 0
    }

    'install' {
        Write-Host '… إيقاف أي نسخة MySQL يدوية أو مشرف سابق'
        Stop-ManualInstance

        if (-not (Test-ServiceExists)) {
            Write-Host "… تثبيت الخدمة $ServiceName"
            & $mysqld --install $ServiceName --defaults-file="$myini" | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'فشل تثبيت خدمة MySQL.' }
        } else {
            Write-Host "… الخدمة $ServiceName مثبّتة مسبقاً، أُحدّث إعداداتها"
        }

        & sc.exe config $ServiceName start= auto | Out-Null
        & sc.exe description $ServiceName 'Gold POS portable MySQL (repo-managed, auto-restart on failure)' | Out-Null
        # إعادة تشغيل تلقائية عند التوقف غير المتوقع: 5 ثم 10 ثم 30 ثانية، وإعادة ضبط العد بعد يوم.
        & sc.exe failure $ServiceName reset= 86400 actions= restart/5000/restart/10000/restart/30000 | Out-Null

        Write-Host "… تشغيل الخدمة $ServiceName"
        & sc.exe start $ServiceName | Out-Null

        if (-not (Wait-Port 40)) {
            throw 'الخدمة لم تفتح المنفذ 3306 خلال 40 ثانية. راجع tools/mysql/data/mysql-error.log'
        }

        Write-Host "✓ خدمة $ServiceName تعمل على 127.0.0.1:3306" -ForegroundColor Green
        Write-Host '  تبدأ مع Windows، ويعيدها مدير الخدمات تلقائياً عند أي توقف.' -ForegroundColor DarkGray
        exit 0
    }
}
