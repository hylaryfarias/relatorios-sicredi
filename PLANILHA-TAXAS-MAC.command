#!/bin/bash
# ============================================================
#  Refazer so a PLANILHA de taxas e tarifas do mes (sem baixar) - Sicredi — clique 2 vezes
# ============================================================
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo " Falta instalar o Node.js uma unica vez."
  echo " Abra:  https://nodejs.org  e instale a versao \"LTS\"."
  echo " Depois clique aqui de novo."
  echo ""
  read -p "Aperte Enter para fechar."
  exit 0
fi

if [ ! -d node_modules ]; then
  echo "Preparando pela primeira vez, pode demorar alguns minutos..."
  npm install
  npx playwright install chromium
fi

if [ ! -d node_modules/exceljs ]; then
  echo "Instalando o gerador de planilhas, so desta vez..."
  npm install
fi

if [ ! -f banco.json ]; then
  echo ""
  echo " Falta o arquivo \"banco.json\" com o acesso do Sicredi."
  echo " Copie o \"banco-EXEMPLO.json\", renomeie para \"banco.json\""
  echo " e preencha cnpj, login e senha. Ele fica so neste PC."
  echo ""
  read -p "Aperte Enter para fechar."
  exit 0
fi

node scripts/extrato-mes.js --so-planilha

echo ""
echo " Terminou. Pronto: veja a pasta \"EXTRATOS MES\"."
echo ""
read -p "Aperte Enter para fechar."
