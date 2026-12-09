/* Robo do EXTRATO do MES INTEIRO + planilha de taxas e tarifas.
 *
 * 1) Baixa o extrato do mes escolhido de TODAS as contas, numa pasta so do
 *    mes: "EXTRATOS MES/2026-11/".
 * 2) No fim, monta a planilha de taxas, tarifas e estornos do mes
 *    (scripts/relatorio-taxas.js) na mesma pasta.
 *
 * Se o mes ainda nao acabou, baixa do dia 1 ate ONTEM.
 *
 * Uso:
 *   node scripts/extrato-mes.js              -> pergunta o mes
 *   node scripts/extrato-mes.js 11/2026      -> novembro de 2026
 *   --mostrar   so mostra o periodo, nao baixa
 *   --so-planilha   nao baixa; so refaz a planilha com o que ja esta na pasta
 *   (--ofx e numeros de conta funcionam igual ao robo normal) */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RAIZ = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
/* navegador que o banco JA reconhece (o mesmo do robo dos 7 dias). O perfil
   separado "perfil-chrome-ontem" passou a ser barrado pelo Dispositivo de
   Seguranca. Consequencia: os robos de extrato rodam um de cada vez. */
const PERFIL = 'perfil-chrome';
const dd2 = (n) => String(n).padStart(2, '0');
const br = (d) => `${dd2(d.getDate())}/${dd2(d.getMonth() + 1)}/${d.getFullYear()}`;
const MESES = ['janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho', 'julho',
  'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

/* aceita 11/2026, 11-2026, 2026-11, 11/26 ou so 11 (ano atual) */
export function lerMes(s) {
  const t = String(s || '').trim();
  let m = t.match(/^(\d{4})[\/.-](\d{1,2})$/);
  let ano, mes;
  if (m) { ano = +m[1]; mes = +m[2]; }
  else if ((m = t.match(/^(\d{1,2})[\/.-](\d{2}|\d{4})$/))) { mes = +m[1]; ano = m[2].length === 2 ? 2000 + +m[2] : +m[2]; }
  else if ((m = t.match(/^(\d{1,2})$/))) { mes = +m[1]; ano = new Date().getFullYear(); }
  else return null;
  if (mes < 1 || mes > 12) return null;
  return { ano, mes };
}

/* mes sugerido: ate o dia 10, o mes passado (fechado); depois, o mes atual */
export function mesPadrao(hoje = new Date()) {
  const d = hoje.getDate() <= 10 ? new Date(hoje.getFullYear(), hoje.getMonth() - 1, 1) : hoje;
  return { ano: d.getFullYear(), mes: d.getMonth() + 1 };
}

/* periodo do mes: dia 1 ate o ultimo dia, ou ate ONTEM se o mes nao acabou */
export function periodoMes({ ano, mes }, hoje = new Date()) {
  const de = new Date(ano, mes - 1, 1);
  const fim = new Date(ano, mes, 0);
  const ontem = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate() - 1);
  if (de > ontem) return null; // mes futuro (ou que comeca hoje): nada para baixar
  const ate = fim > ontem ? ontem : fim;
  return { de, ate, completo: ate.getTime() === fim.getTime() };
}

const nomeMes = ({ ano, mes }) => `${MESES[mes - 1]} de ${ano}`;
export const pastaMes = ({ ano, mes }) => path.join('EXTRATOS MES', `${ano}-${dd2(mes)}`);

/* um leitor de linhas so, com fila (funciona digitando e com texto colado) */
let leitor = null;
function perguntar(txt) {
  if (!leitor) {
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    leitor = { rl, fila: [], esperando: [], fechou: false };
    rl.on('line', (l) => { const w = leitor.esperando.shift(); if (w) w(l); else leitor.fila.push(l); });
    rl.on('close', () => { leitor.fechou = true; while (leitor.esperando.length) leitor.esperando.shift()(null); });
  }
  process.stdout.write(txt);
  if (leitor.fila.length) { const l = leitor.fila.shift(); process.stdout.write(l + '\n'); return Promise.resolve(l); }
  if (leitor.fechou) return Promise.resolve(null);
  return new Promise((r) => leitor.esperando.push(r));
}
const fecharLeitor = () => { if (leitor) leitor.rl.close(); };

function rodar(script, args, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(RAIZ, 'scripts', script), ...args],
      { stdio: 'inherit', cwd: RAIZ, env: { ...process.env, ...env } });
    p.on('exit', (code) => resolve(code ?? 1));
  });
}

async function main() {
  const args = process.argv.slice(2);
  const repassar = [];
  let alvo = null, soMostrar = false, soPlanilha = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i].toLowerCase();
    if (a === '--mostrar') soMostrar = true;
    else if (a === '--so-planilha') soPlanilha = true;
    else if (['--de', '--ate', '--até', '--mes', '--mês'].includes(a)) { i++; /* periodo e definido aqui */ }
    else if (!alvo && lerMes(args[i]) && !/^\d{4,}-?\d$/.test(args[i])) alvo = lerMes(args[i]);
    else repassar.push(args[i]);
  }

  if (!alvo) {
    const pad = mesPadrao();
    for (;;) {
      const r = await perguntar(`\nQual mes? (ex.: ${dd2(pad.mes)}/${pad.ano} — Enter = ${dd2(pad.mes)}/${pad.ano}): `);
      if (r === null) { alvo = pad; break; }
      alvo = r.trim() ? lerMes(r) : pad;
      if (alvo) break;
      console.log('  Mes invalido. Digite como 11/2026.');
    }
    fecharLeitor(); // libera o teclado para o robo do banco
  }

  const per = periodoMes(alvo);
  if (!per) { console.log(`\n${nomeMes(alvo)} ainda nao comecou (ou comeca hoje): nada para baixar.\n`); return; }
  const pasta = pastaMes(alvo);
  console.log(`\n=== Extrato do mes: ${nomeMes(alvo)} — ${br(per.de)} a ${br(per.ate)} ===`);
  if (!per.completo) console.log('(o mes ainda nao acabou: baixo ate ontem. Rode de novo depois do dia 1 para o mes completo.)');
  console.log(`Salvando na pasta "${pasta}"`);
  if (soMostrar) return;

  if (!soPlanilha) {
    /* baixar de novo substitui o mes inteiro: tira os extratos antigos desta
       pasta para nao misturar um download parcial com o completo */
    const abs = path.join(RAIZ, pasta);
    if (fs.existsSync(abs)) {
      const velhos = fs.readdirSync(abs).filter(f => /^extrato_.*\.(xls|xlsx|ofx)$/i.test(f));
      if (velhos.length) {
        const bkp = path.join(abs, '_anterior');
        fs.rmSync(bkp, { recursive: true, force: true });
        fs.mkdirSync(bkp, { recursive: true });
        for (const f of velhos) fs.renameSync(path.join(abs, f), path.join(bkp, f));
        console.log(`(guardei os ${velhos.length} extratos do download anterior em "${pasta}${path.sep}_anterior")`);
      }
    }
    const code = await rodar('extrato-banco.js', ['--de', br(per.de), '--ate', br(per.ate), ...repassar],
      { EXTRATO_PASTA: pasta, EXTRATO_PERFIL: PERFIL });
    if (code !== 0) console.log('\n(o download nao terminou certinho — monto a planilha com o que foi baixado)');
  }

  console.log('\n=== Montando a planilha de taxas, tarifas e estornos ===');
  const code = await rodar('relatorio-taxas.js', [pasta, `${alvo.ano}-${dd2(alvo.mes)}`], {});
  process.exit(code);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error('\nParou:', e.message, '\n'); process.exit(1); });
}
