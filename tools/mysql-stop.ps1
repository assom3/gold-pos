# Stop portable MySQL cleanly (Windows service if installed, otherwise supervisor + mysqld)
$root       = Join-Path $PSScriptRoot "mysql"
$myini      = Join-Path $root "my.ini"
$mysqladmin = Join-Path $root "mysql-8.4.0-winx64\bin\mysqladmin.exe"
$pidFile    = Join-Path $root ".supervisor.json"
$service    = 'GoldPOSMySQL'

& sc.exe query $service 2>$null | Out-Null
$serviceExists = ($LASTEXITCODE -eq 0)

if ($serviceExists) {
    & sc.exe stop $service | Out-Null
    for ($i = 0; $i -lt 40; $i++) {
        if (-not (Get-NetTCPConnection -State Listen -LocalPort 3306 -ErrorAction SilentlyContinue)) {
            Write-Host "OK: MySQL service stopped (recovery restart is disabled for a clean stop)." -ForegroundColor Green
            exit 0
        }
        Start-Sleep -Milliseconds 500
    }
    Write-Host "ERROR: MySQL service did not stop. Run PowerShell as Administrator." -ForegroundColor Red
    exit 1
}

if (Test-Path $pidFile) {
    try {
        $supervisorPid = (Get-Content -Raw $pidFile | ConvertFrom-Json).pid
        if ($supervisorPid) {
            Stop-Process -Id $supervisorPid -Force -ErrorAction SilentlyContinue
            Write-Host "Stopped MySQL supervisor (pid $supervisorPid)" -ForegroundColor DarkGray
        }
    } catch {
        Write-Host "Supervisor pid file was unreadable; removing it." -ForegroundColor DarkYellow
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 300
}

if (-not (Get-NetTCPConnection -State Listen -LocalPort 3306 -ErrorAction SilentlyContinue)) {
    Write-Host "MySQL already stopped." -ForegroundColor DarkGray
    exit 0
}

& $mysqladmin --defaults-file="$myini" -u root --skip-password shutdown
for ($i = 0; $i -lt 20; $i++) {
    if (-not (Get-NetTCPConnection -State Listen -LocalPort 3306 -ErrorAction SilentlyContinue)) {
        Write-Host "OK: MySQL stopped" -ForegroundColor Green
        exit 0
    }
    Start-Sleep -Milliseconds 500
}
Write-Host "ERROR: MySQL did not stop - see tools/mysql/data/mysql-error.log" -ForegroundColor Red
exit 1
