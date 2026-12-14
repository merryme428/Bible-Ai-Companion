# Sheep's development launcher.
#
# Starts the FastAPI app with auto-reload and leaves the browser opening to
# VS Code's `serverReadyAction` (see .vscode/tasks.json). If the app is
# already listening on port 8000, this only opens it.

$ErrorActionPreference = "Stop"

$projectRoot = Split-Path -Parent $PSScriptRoot
$port = 8000
$url = "http://127.0.0.1:$port/#/home"
$python = Join-Path $projectRoot ".venv\Scripts\python.exe"

$listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
    Select-Object -First 1

if ($listener) {
    try {
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 3
    }
    catch {
        Write-Host "Port $port is in use by another program. Stop it or change the port." -ForegroundColor Red
        exit 1
    }

    if ($health.status -eq "healthy") {
        Write-Host "Sheep's is already running at $url"
        Start-Process $url
        exit 0
    }

    Write-Host "Port $port answered, but it is not a healthy Sheep's API." -ForegroundColor Red
    exit 1
}

if (-not (Test-Path $python)) {
    Write-Host "Python environment not found at $python" -ForegroundColor Red
    Write-Host "Create it with: python -m venv .venv"
    Write-Host "Then install dependencies: .\.venv\Scripts\python.exe -m pip install -r backend\requirements.txt"
    exit 1
}

Set-Location $projectRoot

& $python -m uvicorn backend.main:app --reload --host 127.0.0.1 --port $port

#.\.venv\Scripts\python.exe -m uvicorn backend.main:app --reload --host 127.0.0.1 --port 8000