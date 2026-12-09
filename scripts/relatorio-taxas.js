/* PLANILHA de TAXAS, TARIFAS e ESTORNOS do mes — a partir dos extratos.
 *
 * Le os extratos (.xls do Sicredi) de uma pasta, junta tudo por conta/empresa
 * (sem duplicar lancamentos que aparecem em mais de um arquivo) e monta:
 *
 *   - Resumo:    por empresa — quanto o banco COBROU (tarifas do banco e da
 *                maquininha), quanto DEVOLVEU (reembolso POS, estornos,
 *                ressarcimentos) e se houve ou nao estorno;
 *   - Cobrancas: cada tarifa/taxa debitada, e se teve estorno (e quando);
 *   - Estornos:  cada devolucao creditada, e a qual cobranca ela se liga;
 *   - Pendentes: tarifas que o banco marcou como "pendentes" (ainda vao cair);
 *   - Conferir:  debitos diferentes do comum, que nao reconheci — para olhar;
 *   - Como ler.
 *
 * So usa o que esta no extrato: a taxa de cada venda da maquininha NAO aparece
 * (as vendas ja entram liquidas).
 *
 * Uso:  node scripts/relatorio-taxas.js "EXTRATOS MES/2026-11" 2026-11
 *       (o mes e opcional; sem ele, usa todos os lancamentos da pasta) */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const RAIZ = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/* ---------------- leitura dos extratos ---------------- */

const semAcento = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
const num = (v) => {
  if (typeof v === 'number') return v;
  const t = String(v || '').trim();
  if (!t) return 0;
  // "1.234,56" ou "-138.5"
  const n = /,\d{1,2}$/.test(t) ? Number(t.replace(/\./g, '').replace(',', '.')) : Number(t);
  return Number.isFinite(n) ? n : 0;
};
const r2 = (n) => Math.round(n * 100) / 100;

export function lerExtratos(pastas, XLSX) {
  const vistos = new Set();
  const lancs = [];
  const contas = new Map(); // conta -> { conta, empresa, coop }
  let arquivos = 0;
  for (const pasta of pastas) {
    if (!fs.existsSync(pasta)) continue;
    for (const f of fs.readdirSync(pasta).filter(f => /\.xlsx?$/i.test(f) && !/^taxas-tarifas/i.test(f))) {
      let rows;
      try {
        const wb = XLSX.readFile(path.join(pasta, f));
        rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true, defval: '' });
      } catch { continue; }
      const campo = (rot) => String((rows.find(r => semAcento(r[0]).startsWith(rot)) || [])[1] || '').trim();
      const conta = campo('CONTA'), empresa = campo('ASSOCIADO'), coop = campo('COOPERATIVA');
      if (!conta) continue;
      arquivos++;
      if (!contas.has(conta)) contas.set(conta, { conta, empresa, coop });
      for (const r of rows) {
        const data = String(r[0]).trim();
        if (!/^\d{2}\/\d{2}\/\d{4}$/.test(data)) continue;
        const desc = String(r[1]).replace(/\s+/g, ' ').trim();
        const doc = String(r[2]).trim();
        const valor = num(r[3]);
        const saldo = String(r[4]).trim();
        const k = [conta, data, desc, doc, valor, saldo].join('|');
        if (vistos.has(k)) continue; // mesmo lancamento em dois arquivos
        vistos.add(k);
        const [d, m, a] = data.split('/').map(Number);
        lancs.push({ conta, empresa, data, dt: new Date(a, m - 1, d), ym: `${a}-${String(m).padStart(2, '0')}`, desc, doc, valor });
      }
    }
  }
  return { lancs, contas, arquivos };
}

/* ---------------- classificacao ---------------- */

/* debitos do dia a dia (pagamentos, folha, PIX...) que NAO sao tarifa */
const COMUNS = /^(PAGAMENTO PIX|LIQUIDACAO BOLETO|DEB\. ?FOLHA|SAQUE|DEBITO CONVENIOS|INTEGR\.? ?CAPITAL|PLANO INT CAPITAL|DEVOLUCAO PIX|DEB\.? ?COB\.? ?ELETR|TED\b|PAGAMENTO|TRANSF|APLICACAO|RESGATE|DEBITO AUTOMATICO|DEB\.? ?AUTOM|COMPRA|DOC\b|PIX\b|BOLETO)/;

export function classificar(l) {
  const D = semAcento(l.desc);
  const v = l.valor;
  if (/TARIFAS? PENDENTE/.test(D)) return { tipo: 'pendente', cat: 'Tarifa pendente', grupo: 'tarifa' };
  /* PIX, boleto, TED, folha... sao movimento normal, mesmo que o NOME de quem
     recebe/paga tenha "servicos", "taxa", "POS"... — nunca sao tarifa */
  if (v < 0 && COMUNS.test(D)) return { tipo: 'outro' };
  if (v > 0 && /^(RECEBIMENTO PIX|RECEB\.? ?COB|TED\b|DEP\b|LIQ\.? ?COBRANCA|DEVOLUCAO PIX|TRANSF)/.test(D)) return { tipo: 'outro' };
  if (v > 0) {
    if (/^SICREDI (DEBITO|CREDITO|ANTEC|ANTECIPACAO)\b/.test(D)) return { tipo: 'receb', cat: 'Recebimento maquininha' };
    if (/DEVOLUCAO PIX/.test(D)) return { tipo: 'outro' };
    if (/REEMB.*\bPOS\b|\bPOS\b.*REEMB|(ESTORN|DEVOL|REEMB|RESSARC).*(MAQUIN|ALUG|LOCAC|TERMINAL)/.test(D))
      return { tipo: 'estorno', cat: 'Reembolso maquininha (POS)', grupo: 'maquininha' };
    if (/ESTORN|RESSARC|REEMB|DEVOL.*TAR|CANC.*TAR|BONIFIC.*TAR|ISENC/.test(D))
      return { tipo: 'estorno', cat: /RESSARC/.test(D) ? 'Ressarcimento' : 'Estorno / devolucao de tarifa', grupo: 'tarifa' };
    return { tipo: 'outro' };
  }
  if (v < 0) {
    if (/^SICREDI (DEBITO|CREDITO|ANTEC|ANTECIPACAO)\b|\bPOS\b|MAQUIN|ALUGUEL|ALUG\.|LOCACAO|TERMINAL|CREDENC|\bTEF\b|CHARGEBACK|CANCEL.*VENDA/.test(D))
      return { tipo: 'cobranca', cat: 'Maquininha (aluguel/ajuste)', grupo: 'maquininha' };
    if (/CESTA/.test(D)) return { tipo: 'cobranca', cat: 'Cesta de relacionamento', grupo: 'tarifa' };
    if (/TARIFA SERV\.? ?COBR|MANUTENCAO DE TITULOS|TARIFA.*COBR|BAIXA DE TITULO|PROTESTO/.test(D))
      return { tipo: 'cobranca', cat: 'Tarifa de cobranca (boletos)', grupo: 'tarifa' };
    if (/JUROS|IOF|ENCARGO|MORA|MULTA/.test(D)) return { tipo: 'cobranca', cat: 'Juros / IOF / encargos', grupo: 'tarifa' };
    if (/TARIFA|TAXA|ANUIDADE|MENSALIDADE|PACOTE|CUSTAS|EMISSAO|SERVICO|SERV\./.test(D))
      return { tipo: 'cobranca', cat: 'Outras tarifas', grupo: 'tarifa' };
    if (!COMUNS.test(D)) return { tipo: 'conferir', cat: 'Debito nao reconhecido' };
  }
  return { tipo: 'outro' };
}

/* liga cada estorno a uma cobranca da MESMA conta, de mesmo valor, feita antes
   (ou no mesmo dia). Preferencia: mesmo grupo (maquininha/tarifa), mais antiga. */
export function ligarEstornos(cobrancas, estornos) {
  const porConta = new Map();
  for (const c of cobrancas) { c.estornadoPor = null; (porConta.get(c.conta) || porConta.set(c.conta, []).get(c.conta)).push(c); }
  for (const e of [...estornos].sort((a, b) => a.dt - b.dt)) {
    e.cobranca = null;
    const cands = (porConta.get(e.conta) || [])
      .filter(c => !c.estornadoPor && c.dt <= e.dt && Math.abs(Math.abs(c.valor) - e.valor) < 0.005)
      .sort((a, b) => (a.grupo === e.grupo ? 0 : 1) - (b.grupo === e.grupo ? 0 : 1) || a.dt - b.dt);
    if (cands.length) { e.cobranca = cands[0]; cands[0].estornadoPor = e; }
  }
}

export function situacao(cobrado, estornado) {
  cobrado = r2(cobrado); estornado = r2(estornado);
  if (!cobrado && !estornado) return 'Sem cobranca';
  if (!cobrado) return 'Estorno sem cobranca no mes';
  if (!estornado) return 'NAO estornado';
  if (estornado > cobrado) return 'Estornado (a maior)';
  if (estornado === cobrado) return 'Estornado';
  return 'Estornado parcial';
}

/* ---------------- montagem ---------------- */

export function montar({ lancs, contas }, ym) {
  const doMes = ym ? lancs.filter(l => l.ym === ym) : lancs;
  const cobrancas = [], estornos = [], pendentes = [], conferir = [];
  const receb = new Map();
  for (const l of doMes) {
    const c = classificar(l);
    Object.assign(l, c);
    if (c.tipo === 'cobranca') cobrancas.push(l);
    else if (c.tipo === 'estorno') estornos.push(l);
    else if (c.tipo === 'pendente') { l.valorPendente = Math.abs(num(l.doc)) || Math.abs(l.valor); pendentes.push(l); }
    else if (c.tipo === 'conferir') conferir.push(l);
    else if (c.tipo === 'receb') receb.set(l.conta, (receb.get(l.conta) || 0) + l.valor);
  }
  ligarEstornos(cobrancas, estornos);
  const ord = (a, b) => a.conta.localeCompare(b.conta) || a.dt - b.dt;
  [cobrancas, estornos, pendentes, conferir].forEach(x => x.sort(ord));

  const resumo = [...contas.values()].sort((a, b) => a.conta.localeCompare(b.conta)).map(ct => {
    const soma = (arr, f) => r2(arr.filter(x => x.conta === ct.conta && f(x)).reduce((s, x) => s + Math.abs(x.valor), 0));
    const cobTar = soma(cobrancas, x => x.grupo === 'tarifa');
    const cobMaq = soma(cobrancas, x => x.grupo === 'maquininha');
    const estMaq = soma(estornos, x => x.grupo === 'maquininha');
    const estTar = soma(estornos, x => x.grupo === 'tarifa');
    const pend = r2(pendentes.filter(x => x.conta === ct.conta).reduce((s, x) => s + x.valorPendente, 0));
    const naoEst = r2(cobrancas.filter(x => x.conta === ct.conta && !x.estornadoPor).reduce((s, x) => s + Math.abs(x.valor), 0));
    return {
      conta: ct.conta, empresa: ct.empresa, receb: r2(receb.get(ct.conta) || 0),
      cobTar, cobMaq, cob: r2(cobTar + cobMaq), estMaq, estTar, est: r2(estMaq + estTar),
      naoEst, pend,
      sitTar: situacao(cobTar, estTar), sitMaq: situacao(cobMaq, estMaq),
      situacao: situacao(cobTar + cobMaq, estMaq + estTar),
    };
  });
  const datas = doMes.map(l => l.dt).sort((a, b) => a - b);
  return { resumo, cobrancas, estornos, pendentes, conferir, de: datas[0], ate: datas[datas.length - 1], nLanc: doMes.length };
}

/* ---------------- planilha ---------------- */

const MOEDA = '"R$" #,##0.00;[Red]-"R$" #,##0.00;"-"';
const COR_SIT = {
  'NAO estornado': 'FFF8D7DA', 'Estornado parcial': 'FFFFF3CD', 'Estornado': 'FFD1E7DD',
  'Estornado (a maior)': 'FFD1E7DD', 'Estorno sem cobranca no mes': 'FFCFE2FF', 'Sem cobranca': 'FFF2F2F2',
};
const fmtData = (d) => d ? `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}` : '';

function aba(wb, nome, colunas, linhas, { total = [], cor } = {}) {
  const ws = wb.addWorksheet(nome, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = colunas.map(c => ({ header: c.t, key: c.k, width: c.w || 14, style: c.moeda ? { numFmt: MOEDA } : {} }));
  const cab = ws.getRow(1);
  cab.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  cab.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F5C3A' } };
  cab.alignment = { vertical: 'middle', wrapText: true };
  cab.height = 32;
  for (const l of linhas) {
    const row = ws.addRow(l);
    if (cor) { const c = cor(l); if (c) row.getCell(cor.col).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: c } }; }
  }
  if (linhas.length) {
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: linhas.length + 1, column: colunas.length } };
    if (total.length) {
      const n = linhas.length + 1;
      const tr = ws.addRow({});
      tr.getCell(1).value = 'TOTAL';
      for (const k of total) {
        const idx = colunas.findIndex(c => c.k === k) + 1;
        const L = ws.getColumn(idx).letter;
        tr.getCell(idx).value = { formula: `SUBTOTAL(9,${L}2:${L}${n})` };
        tr.getCell(idx).numFmt = MOEDA;
      }
      tr.font = { bold: true };
      tr.border = { top: { style: 'thin' } };
    }
  } else {
    ws.addRow({ [colunas[0].k]: '(nada neste periodo)' });
  }
  return ws;
}

export async function gerarPlanilha(r, destino, ExcelJS, titulo) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Robo extrato Sicredi';
  wb.calcProperties.fullCalcOnLoad = true; // Excel calcula os totais ao abrir

  const ws0 = aba(wb, 'Resumo', [
    { k: 'conta', t: 'Conta', w: 11 }, { k: 'empresa', t: 'Empresa', w: 38 },
    { k: 'receb', t: 'Recebido maquininha (liquido)', w: 18, moeda: 1 },
    { k: 'cobTar', t: 'Tarifas do banco', moeda: 1 }, { k: 'estTar', t: 'Estorno / ressarcimento de tarifas', w: 16, moeda: 1 },
    { k: 'sitTar', t: 'Tarifas: houve estorno?', w: 22 },
    { k: 'cobMaq', t: 'Cobrancas da maquininha', moeda: 1 }, { k: 'estMaq', t: 'Reembolso maquininha (POS)', moeda: 1 },
    { k: 'sitMaq', t: 'Maquininha: houve estorno?', w: 24 },
    { k: 'cob', t: 'TOTAL COBRADO', moeda: 1 }, { k: 'est', t: 'TOTAL ESTORNADO', moeda: 1 },
    { k: 'naoEst', t: 'Cobrado SEM estorno', moeda: 1 },
    { k: 'pend', t: 'Tarifas pendentes (ainda vao cair)', w: 16, moeda: 1 },
  ], r.resumo, { total: ['receb', 'cobTar', 'estTar', 'cobMaq', 'estMaq', 'cob', 'est', 'naoEst', 'pend'] });
  /* pinta as duas colunas de situacao */
  r.resumo.forEach((l, i) => {
    for (const k of ['sitTar', 'sitMaq']) {
      const c = COR_SIT[l[k]];
      if (c) ws0.getRow(i + 2).getCell(k).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: c } };
    }
  });

  const corEst = (l) => (l.estornado === 'Sim' ? 'FFD1E7DD' : 'FFF8D7DA');
  corEst.col = 'estornado';
  aba(wb, 'Cobrancas', [
    { k: 'conta', t: 'Conta', w: 11 }, { k: 'empresa', t: 'Empresa', w: 34 }, { k: 'data', t: 'Data', w: 11 },
    { k: 'desc', t: 'Descricao no extrato', w: 40 }, { k: 'cat', t: 'Tipo', w: 28 },
    { k: 'valor', t: 'Valor cobrado', moeda: 1 }, { k: 'estornado', t: 'Estornado?', w: 11 },
    { k: 'dataEst', t: 'Data do estorno', w: 12 }, { k: 'descEst', t: 'Estorno no extrato', w: 32 },
  ], r.cobrancas.map(c => ({
    conta: c.conta, empresa: c.empresa, data: c.data, desc: c.desc, cat: c.cat, valor: Math.abs(c.valor),
    estornado: c.estornadoPor ? 'Sim' : 'Nao', dataEst: c.estornadoPor?.data || '', descEst: c.estornadoPor?.desc || '',
  })), { total: ['valor'], cor: corEst });

  aba(wb, 'Estornos', [
    { k: 'conta', t: 'Conta', w: 11 }, { k: 'empresa', t: 'Empresa', w: 34 }, { k: 'data', t: 'Data', w: 11 },
    { k: 'desc', t: 'Descricao no extrato', w: 34 }, { k: 'cat', t: 'Tipo', w: 28 }, { k: 'valor', t: 'Valor estornado', moeda: 1 },
    { k: 'ref', t: 'Cobranca correspondente', w: 46 },
  ], r.estornos.map(e => ({
    conta: e.conta, empresa: e.empresa, data: e.data, desc: e.desc, cat: e.cat, valor: e.valor,
    ref: e.cobranca ? `${e.cobranca.data} — ${e.cobranca.desc}` : 'Sem cobranca do mesmo valor no extrato do mes',
  })), { total: ['valor'] });

  aba(wb, 'Pendentes', [
    { k: 'conta', t: 'Conta', w: 11 }, { k: 'empresa', t: 'Empresa', w: 34 }, { k: 'data', t: 'Data', w: 11 },
    { k: 'desc', t: 'Descricao no extrato', w: 30 }, { k: 'valor', t: 'Valor pendente', moeda: 1 },
  ], r.pendentes.map(p => ({ conta: p.conta, empresa: p.empresa, data: p.data, desc: p.desc, valor: p.valorPendente })), { total: ['valor'] });

  aba(wb, 'Conferir', [
    { k: 'conta', t: 'Conta', w: 11 }, { k: 'empresa', t: 'Empresa', w: 34 }, { k: 'data', t: 'Data', w: 11 },
    { k: 'desc', t: 'Descricao no extrato', w: 46 }, { k: 'doc', t: 'Documento', w: 14 }, { k: 'valor', t: 'Valor', moeda: 1 },
  ], r.conferir.map(c => ({ conta: c.conta, empresa: c.empresa, data: c.data, desc: c.desc, doc: c.doc, valor: c.valor })));

  const ws = wb.addWorksheet('Como ler');
  ws.getColumn(1).width = 110;
  [
    [titulo, true],
    [`Periodo dos lancamentos: ${fmtData(r.de)} a ${fmtData(r.ate)} — ${r.nLanc} lancamentos lidos.`],
    [''],
    ['O QUE E CADA ABA', true],
    ['Resumo: uma linha por conta/empresa. Mostra quanto o banco cobrou, quanto devolveu e se houve estorno — separado em tarifas do banco e maquininha.'],
    ['Cobrancas: cada tarifa ou cobranca debitada. "Estornado? = Sim" quando achei um credito de estorno do MESMO valor, na mesma conta, no mesmo dia ou depois.'],
    ['Estornos: cada devolucao creditada pelo banco e a cobranca a que ela corresponde (quando existe).'],
    ['Pendentes: tarifas que o extrato marca como "TARIFAS PENDENTES" — ainda nao foram debitadas.'],
    ['Conferir: debitos que nao sao pagamento/PIX/folha/boleto e que eu nao reconheci como tarifa. Vale olhar: pode ser uma tarifa com nome novo.'],
    [''],
    ['"HOUVE ESTORNO?" NO RESUMO', true],
    ['NAO estornado = teve cobranca e nenhum estorno.   Estornado parcial = estornou menos do que cobrou.   Estornado = estornou tudo.'],
    ['Estorno sem cobranca no mes = o banco devolveu algo cobrado em outro mes ou cobrado por fora do extrato (ex.: aluguel da maquininha descontado do repasse das vendas).'],
    [''],
    ['LIMITES', true],
    ['So usa o extrato bancario. A taxa de cada venda da maquininha nao aparece no extrato (as vendas entram ja liquidas), entao nao esta aqui.'],
    ['O extrato traz a conta e o nome da empresa (Associado), nao o CNPJ.'],
    ['A ligacao estorno x cobranca e pelo valor igual. Estorno de varias tarifas juntas (valor somado) aparece como "sem cobranca do mesmo valor" — confira na aba Estornos.'],
  ].forEach(([t, neg]) => { const row = ws.addRow([t]); if (neg) row.font = { bold: true, size: neg && t === titulo ? 14 : 11 }; row.alignment = { wrapText: true }; });

  wb.views = [{ activeTab: 0 }];
  try { await wb.xlsx.writeFile(destino); return destino; }
  catch (e) {
    if (!/EBUSY|EPERM/.test(String(e.code || e.message))) throw e;
    const alt = destino.replace(/\.xlsx$/i, `_${Date.now().toString().slice(-6)}.xlsx`);
    console.log(`(a planilha anterior esta aberta no Excel — salvei com outro nome)`);
    await wb.xlsx.writeFile(alt);
    return alt;
  }
}

async function main() {
  const [pastaArg, ym] = process.argv.slice(2);
  if (!pastaArg) { console.error('Uso: node scripts/relatorio-taxas.js "<pasta dos extratos>" [AAAA-MM]'); process.exit(1); }
  const pasta = path.resolve(RAIZ, pastaArg);
  let XLSX, ExcelJS;
  try { XLSX = require('xlsx'); ExcelJS = require('exceljs'); }
  catch { console.error('\nFaltam programas da planilha. Rode uma vez:  npm install\n'); process.exit(1); }

  const dados = lerExtratos([pasta], XLSX);
  if (!dados.arquivos) { console.error(`\nNenhum extrato (.xls) encontrado em "${pastaArg}".\n`); process.exit(1); }
  const r = montar(dados, ym);
  if (!r.nLanc) { console.error(`\nOs extratos de "${pastaArg}" nao tem lancamentos de ${ym}.\n`); process.exit(1); }

  const titulo = `Taxas, tarifas e estornos — ${ym || 'periodo'} — Sicredi`;
  const destino = path.join(pasta, `taxas-tarifas_${ym || 'periodo'}.xlsx`);
  const salvo = await gerarPlanilha(r, destino, ExcelJS, titulo);

  const t = (k) => r.resumo.reduce((s, x) => s + x[k], 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  console.log(`\nContas: ${r.resumo.length}  |  lancamentos lidos: ${r.nLanc} (${fmtData(r.de)} a ${fmtData(r.ate)})`);
  console.log(`Cobrado pelo banco: ${t('cob')}  |  Estornado: ${t('est')}  |  Cobrado sem estorno: ${t('naoEst')}`);
  const nao = r.resumo.filter(x => [x.sitTar, x.sitMaq].some(s => s === 'NAO estornado' || s === 'Estornado parcial'));
  if (nao.length) console.log(`Contas com cobranca sem estorno (total ou parcial): ${nao.length}`);
  if (r.conferir.length) console.log(`Debitos para conferir (nao reconhecidos): ${r.conferir.length} — aba "Conferir"`);
  console.log(`\nPlanilha: ${path.relative(RAIZ, salvo)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error('\nParou:', e.message, '\n'); process.exit(1); });
}
