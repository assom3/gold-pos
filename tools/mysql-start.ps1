# Start portable MySQL (through the repo supervisor, so it restarts if it stops)
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
    $node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
}
if (-not (Test-Path $node)) {
    Write-Host "ERROR: node.exe not found. Install Node.js or run through npm." -ForegroundColor Red
    exit 1
}

& $node (Join-Path $PSScriptRoot 'ensure-db.mjs')
exit $LASTEXITCODE
