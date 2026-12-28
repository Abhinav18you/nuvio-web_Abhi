param(
    [int]$Port = $(if ($env:NUVIO_COMPANION_PORT) { [int]$env:NUVIO_COMPANION_PORT } else { 11470 })
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not (Get-Command ffmpeg -ErrorAction SilentlyContinue) -or -not (Get-Command ffprobe -ErrorAction SilentlyContinue)) {
    Write-Host "Warning: ffmpeg/ffprobe not found in PATH." -ForegroundColor Yellow
    Write-Host "  Install on Windows: winget install Gyan.FFmpeg" -ForegroundColor Yellow
    Write-Host ""
}

if (Get-Command bun -ErrorAction SilentlyContinue) {
    bun run "$ScriptDir\server.ts" "$Port"
} elseif (Get-Command node -ErrorAction SilentlyContinue) {
    node --experimental-strip-types "$ScriptDir\server.ts" "$Port"
} else {
    Write-Host "Error: Bun or Node.js (22+) is required to run the companion server." -ForegroundColor Red
    Write-Host "  Install Bun: powershell -c \"irm bun.sh/install.ps1 | iex\""
    exit 1
}
