param(
  [int]$Port = 30141,
  [string]$BindHost = "127.0.0.1",
  [switch]$Dev
)

$ErrorActionPreference = "Stop"
$WebDir = Join-Path $PSScriptRoot "web"
$env:PI_WEB_APP_NAME = "PCAgent"

Write-Host "Starting PCAgent Local Harness & Web GUI on http://${BindHost}:${Port} ..." -ForegroundColor Cyan
Set-Location $WebDir
if ($Dev) {
  npx next dev -H $BindHost -p $Port
} else {
  if (-not (Test-Path (Join-Path $WebDir ".next\BUILD_ID"))) {
    Write-Host "No production build found; building PCAgent Web GUI first..." -ForegroundColor Yellow
    npm run build
  }
  npx next start -H $BindHost -p $Port
}
