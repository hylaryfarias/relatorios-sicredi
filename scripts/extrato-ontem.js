/* Robo do EXTRATO de ONTEM (com fim de semana na segunda) — Sicredi IB PJ.
 *
 * Regra simples, sem olhar feriado:
 *   - SEGUNDA: baixa sexta, sabado e domingo juntos (de sexta ate domingo);
 *   - TERCA a SEXTA: baixa so o dia anterior (ontem);
 *   - SABADO e DOMINGO: nao baixa nada (a segunda ja traz o fim de semana).
 *
 * Como funciona: calcula o periodo e chama o extrato-banco.js com
 * --de INICIO --ate FIM. Login, contas, "pular", download — tudo igual.
 *
 * Uso:
 *   node scripts/extrato-ontem.js                     -> periodo de hoje (regra acima)
 *   node scripts/extrato-ontem.js --hoje 16/11/2026   -> calcula como se hoje fosse essa data
 *   node scripts/extrato-ontem.js --mostrar           -> so mostra o periodo, nao baixa
 *   (--ofx e numeros de conta funcionam igual ao robo normal) */

import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RAIZ = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
/* pasta PROPRIA deste robo, separada da "extratos" dos outros */
const PASTA_ONTEM = 'EXTRATOS ONTEM';
/* navegador que o banco JA reconhece (o mesmo do robo dos 7 dias). O perfil
   separado "perfil-chrome-ontem" passou a ser barrado pelo Dispositivo de
   Seguranca. Consequencia: os robos de extrato rodam um de cada vez. */
const PERFIL_ONTEM = 'perfil-chrome';
const dd2 = (n) => String(n).padStart(2, '0');
const br = (d) => `${dd2(d.getDate())}/${dd2(d.getMonth() + 1)}/${d.getFullYear()}`;
const somaDias = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const NOMES = ['domingo', 'segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado'];

/* aceita "2026-11-16" ou "16/11/2026" */
function lerData(s) {
  const t = String(s).trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
  m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) return new Date(+m[3], +m[2] - 1, +m[1]);
  return null;
}

/* segunda -> { de: sexta, ate: domingo }; terca a sexta -> { de: ontem, ate: ontem };
   sabado/domingo -> null (nao baixa: a segunda ja traz o fim de semana) */
export function periodoOntem(hoje = new Date()) {
  const dow = hoje.getDay();
  if (dow === 0 || dow === 6) return null;
  const ontem = somaDias(hoje, -1);
  if (dow === 1) return { de: somaDias(hoje, -3), ate: ontem };
  return { de: ontem, ate: ontem };
}

function main() {
  const args = process.argv.slice(2);
  const repassar = [];
  let hoje = new Date(), soMostrar = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i].toLowerCase();
    if (a === '--hoje') {
      hoje = lerData(args[++i] || '');
      if (!hoje) { console.error('Data invalida em --hoje. Use 16/11/2026 ou 2026-11-16.'); process.exit(1); }
    }
    else if (a === '--mostrar') soMostrar = true;
    else if (['--de', '--ate', '--até', '--mes', '--mês'].includes(a)) { i++; /* periodo e definido aqui */ }
    else repassar.push(args[i]);
  }

  const periodo = periodoOntem(hoje);
  if (!periodo) {
    console.log(`\nHoje e ${NOMES[hoje.getDay()]}: nada para baixar. Na segunda o robo traz sexta, sabado e domingo.\n`);
    return;
  }
  const { de, ate } = periodo;
  const texto = br(de) === br(ate)
    ? `${NOMES[de.getDay()]} ${br(de)}`
    : `${NOMES[de.getDay()]} ${br(de)} a ${NOMES[ate.getDay()]} ${br(ate)}`;
  console.log(`\n=== Extrato de ontem / fim de semana: ${texto} ===`);
  console.log(`Salvando na pasta "${PASTA_ONTEM}"`);
  if (soMostrar) return;

  const filho = spawn(process.execPath,
    [path.join(RAIZ, 'scripts', 'extrato-banco.js'), '--de', br(de), '--ate', br(ate), ...repassar],
    { stdio: 'inherit', cwd: RAIZ, env: { ...process.env, EXTRATO_PASTA: PASTA_ONTEM, EXTRATO_PERFIL: PERFIL_ONTEM } });
  filho.on('exit', (code) => process.exit(code ?? 1));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
