# ArdiSafe v3 - Script di avvio
# Uso: .\start.ps1

Write-Host "============================================" -ForegroundColor Cyan
Write-Host "       ArdiSafe v3 - Avvio sistema         " -ForegroundColor Cyan
Write-Host "============================================" -ForegroundColor Cyan
Write-Host ""

Write-Host "1. Caricamento driver ConBee II..." -ForegroundColor Yellow
wsl -d docker-desktop sh -c "modprobe cdc_acm"
Write-Host "   Fatto." -ForegroundColor Green

Write-Host ""
Write-Host "2. Connessione ConBee II (BUSID 2-2)..." -ForegroundColor Yellow
Write-Host "   (modifica 2-2 se il tuo BUSID e diverso: usbipd list)" -ForegroundColor Gray
usbipd attach --wsl --busid 2-2
Write-Host "   Fatto." -ForegroundColor Green

Write-Host ""
Write-Host "3. Avvio container Docker..." -ForegroundColor Yellow
docker compose up -d --build

Write-Host ""
Write-Host "============================================" -ForegroundColor Green
Write-Host "  ArdiSafe v3 avviato!"                      -ForegroundColor Green
Write-Host "============================================" -ForegroundColor Green
Write-Host "  Dashboard:    http://localhost:8088"        -ForegroundColor White
Write-Host "  Zigbee2MQTT:  http://localhost:8080"        -ForegroundColor White
Write-Host "  Auth API:     http://localhost:3010"        -ForegroundColor White
Write-Host "  Building API: http://localhost:3020"        -ForegroundColor White
Write-Host "  Sensori API:  http://localhost:3000"        -ForegroundColor White
Write-Host "  Pairing API:  http://localhost:3001"        -ForegroundColor White
Write-Host "--------------------------------------------" -ForegroundColor Yellow
Write-Host "  Login: admin / admin123"                    -ForegroundColor Yellow
Write-Host "============================================" -ForegroundColor Green