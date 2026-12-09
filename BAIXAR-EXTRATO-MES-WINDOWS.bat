@echo off
REM ============================================================
REM  Baixar EXTRATO do MES INTEIRO + planilha de taxas e tarifas - Sicredi — clique 2 vezes
REM ============================================================
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Falta instalar o Node.js uma unica vez.
  echo  Abra:  https://nodejs.org  e instale a versao "LTS".
  echo  Depois clique aqui de novo.
  echo.
  pause
  exit /b
)

if not exist node_modules (
  echo Preparando pela primeira vez, pode demorar alguns minutos...
  call npm install
  call npx playwright install chromium
)

if not exist node_modules\exceljs (
  echo Instalando o gerador de planilhas, so desta vez...
  call npm install
)

if not exist banco.json (
  echo.
  echo  Falta o arquivo "banco.json" com o acesso do Sicredi.
  echo  Copie o "banco-EXEMPLO.json", renomeie para "banco.json"
  echo  e preencha cnpj, login e senha. Ele fica so neste PC.
  echo.
  pause
  exit /b
)

node scripts\extrato-mes.js

echo.
echo  Terminou. Os extratos e a planilha estao na pasta "EXTRATOS MES".
echo.
pause
