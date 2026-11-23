/* Robo do EXTRATO de uma DATA ESCOLHIDA — Sicredi Internet Banking PJ.
 *
 * Para os dias que o robo de ontem nao pega sozinho (ex.: feriado).
 * Pergunta a data (ou um periodo) e baixa o extrato de todas as contas,
 * salvando na mesma pasta do robo de ontem: "EXTRATOS ONTEM".
 *
 * Uso:
 *   node scripts/extrato-data.js                         -> pergunta as datas
 *   node scripts/extrato-data.js 19/11/2026              -> so esse dia
 *   node scripts/extrato-data.js 19/11/2026 22/11/2026   -> de 19 ate 22
 *   --mostrar  so mostra o periodo, nao baixa
 *   (--ofx e numeros de conta funcionam igual ao robo normal) */

import path from 'node:path';
import readline from 'node:readline/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RAIZ = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PASTA = 'EXTRATOS ONTEM';          // mesma pasta do robo de ontem
const PERFIL = 'perfil-chrome-ontem';    // mesmo navegador do robo de ontem
const dd2 = (n) => String(n).padStart(2, '0');
const br = (d) => `${dd2(d.getDate())}/${dd2(d.getMonth() + 1)}/${d.getFullYear()}`;
const NOMES = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];

/* aceita 19/11/2026, 19/11/26, 19/11 (ano atual), 19-11-2026 ou 2026-11-19 */
function lerData(s) {
  const t = String(s || '').trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  let d, mes, ano;
  if (m) { ano = +m[1]; mes = +m[2]; d = +m[3]; }
  else {
    m = t.match(/^(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{2}|\d{4}))?$/);
    if (!m) return null;
    d = +m[1]; mes = +m[2];
    ano = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : new Date().getFullYear();
  }
  const dt = new Date(ano, mes - 1, d);
  if (dt.getFullYear() !== ano || dt.getMonth() !== mes - 1 || dt.getDate() !== d) return null; // ex.: 31/02
  return dt;
}

/* le uma linha por vez numa fila (funciona digitando na janela e tambem
   com texto colado/redirecionado, que chega todo de uma vez) */
function leitorDeLinhas() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  const fila = [], esperando = [];
  let fechou = false;
  rl.on('line', (l) => { const w = esperando.shift(); if (w) w(l); else fila.push(l); });
  rl.on('close', () => { fechou = true; while (esperando.length) esperando.shift()(null); });
  return {
    question(txt) {
      process.stdout.write(txt);
      if (fila.length) { const l = fila.shift(); process.stdout.write(l + '\n'); return Promise.resolve(l); }
      if (fechou) return Promise.resolve(null);
      return new Promise(r => esperando.push(r));
    },
    close() { rl.close(); },
  };
}

async function perguntarDatas() {
  const rl0 = leitorDeLinhas();
  const rl = { close: () => rl0.close(), question: async (t) => {
    const r = await rl0.question(t);
    if (r === null) throw new Error('nenhuma data digitada');
    return r;
  } };
  try {
    let de = null;
    while (!de) {
      de = lerData(await rl.question('\nData do extrato (ex.: 19/11/2026): '));
      if (!de) console.log('  Data invalida. Digite no formato dia/mes/ano, ex.: 19/11/2026');
    }
    let ate = null;
    while (!ate) {
      const r = (await rl.question(`Ate que data? (Enter = so ${br(de)}): `)).trim();
      ate = r ? lerData(r) : de;
      if (!ate) console.log('  Data invalida. Digite no formato dia/mes/ano, ou so Enter.');
      else if (ate < de) { console.log('  A data final nao pode ser antes da inicial.'); ate = null; }
    }
    return { de, ate };
  } finally { rl.close(); }
}

async function main() {
  const args = process.argv.slice(2);
  const datas = [], repassar = [];
  let soMostrar = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i].toLowerCase();
    if (a === '--mostrar') soMostrar = true;
    else if (['--de', '--ate', '--até', '--mes', '--mês'].includes(a)) { i++; /* periodo e definido aqui */ }
    else if (/[\/-]/.test(args[i]) && lerData(args[i])) datas.push(lerData(args[i]));
    else repassar.push(args[i]);
  }

  let de, ate;
  if (datas.length) { [de, ate = datas[0]] = datas; }
  else ({ de, ate } = await perguntarDatas());
  if (ate < de) { console.error('A data final nao pode ser antes da inicial.'); process.exit(1); }

  const hoje = new Date(); hoje.setHours(0, 0, 0, 0);
  if (ate >= hoje) console.log('\nAtencao: o periodo inclui hoje ou o futuro — o extrato desses dias pode vir incompleto.');

  const texto = br(de) === br(ate)
    ? `${NOMES[de.getDay()]} ${br(de)}`
    : `${NOMES[de.getDay()]} ${br(de)} a ${NOMES[ate.getDay()]} ${br(ate)}`;
  console.log(`\n=== Extrato da data escolhida: ${texto} ===`);
  console.log(`Salvando na pasta "${PASTA}"`);
  if (soMostrar) return;

  const filho = spawn(process.execPath,
    [path.join(RAIZ, 'scripts', 'extrato-banco.js'), '--de', br(de), '--ate', br(ate), ...repassar],
    { stdio: 'inherit', cwd: RAIZ, env: { ...process.env, EXTRATO_PASTA: PASTA, EXTRATO_PERFIL: PERFIL } });
  filho.on('exit', (code) => process.exit(code ?? 1));
}

main().catch(e => { console.error('\nParou:', e.message, '\n'); process.exit(1); });
