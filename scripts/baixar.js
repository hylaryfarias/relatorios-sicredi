/* Robo que baixa os relatorios do portal Sicredi maquininhas.
 *
 * Para cada loja: entra com login e senha, pede o codigo por e-mail, le o
 * codigo sozinho, e baixa tres relatorios dos ultimos 7 dias — Vendas
 * (simplificado), Antecipacao detalhada e Antecipacao simplificada. Guarda na pasta
 * relatorios/.
 *
 * Dois modos:
 *   MODO=local  -> abre o navegador na sua frente. Se aparecer o "prove que
 *                  voce e humano" (CAPTCHA), ele PARA e espera VOCE resolver;
 *                  depois segue sozinho.
 *   MODO=ci     -> roda escondido no GitHub, sem ninguem. Se uma loja cair no
 *                  CAPTCHA, ele pula essa loja e anota na lista "faltaram
 *                  estas", para voce completar so as que faltaram.
 *
 * O robo NUNCA tenta resolver o CAPTCHA. Ou voce resolve (modo local), ou a
 * loja fica para depois (modo ci). */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { pegarCodigo } from './gmail.js';

const RAIZ = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PASTA = path.join(RAIZ, 'relatorios');
const PASTA_ERROS = path.join(RAIZ, 'erros');
const MODO = (process.env.MODO || 'local').toLowerCase();
const PORTAL = process.env.SICREDI_URL || 'https://www.maquinasicredi.com.br/Login';

/* -------- de onde vem a lista das lojas --------
   Aceita dois formatos:
   1) uma lista: [{nome, login, senha, email}, ...]
   2) senha/e-mail uma vez so (quando sao iguais em todas as lojas):
      { "senha": "...", "email": "...", "lojas": [{nome, login}, ...] }
   No formato 2, cada loja herda a senha e o e-mail comuns (mas pode ter os
   seus proprios, se um dia precisar). */
function normalizaContas(parsed) {
  if (Array.isArray(parsed)) return parsed;
  const { senha, email, lojas } = parsed || {};
  if (!Array.isArray(lojas)) {
    throw new Error('formato invalido: esperado uma lista, ou { senha, email, lojas: [...] }');
  }
  return lojas.map(l => ({ ...l, senha: l.senha || senha, email: l.email || email }));
}
function carregarContas() {
  if (process.env.SICREDI_CONTAS) {
    try { return normalizaContas(JSON.parse(process.env.SICREDI_CONTAS)); }
    catch (e) { throw new Error('SICREDI_CONTAS invalido: ' + e.message); }
  }
  const arq = path.join(RAIZ, 'contas.json');
  if (fs.existsSync(arq)) return normalizaContas(JSON.parse(fs.readFileSync(arq, 'utf8')));
  throw new Error(
    'Nao achei as lojas. No seu PC, crie o arquivo contas.json (veja o README). '
    + 'No GitHub, cadastre o segredo SICREDI_CONTAS.');
}

const VERSAO = 'v11.67 (padrao sem flags = vendas + recebimentos; antecipacao so com --antecipacao; --mes do mes corrente termina em hoje)';
const espera = (ms) => new Promise(r => setTimeout(r, ms));

/* Corre uma promessa contra um relogio: se passar de `ms`, rejeita com timeout.
   Serve pra blindar operacoes que podem travar numa pagina congelada do portal
   (page.evaluate/page.content nao tem timeout proprio e penduram pra sempre). */
function comTimeout(promise, ms, label = 'operacao') {
  let t;
  const relogio = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`timeout: ${label}`)), ms); });
  return Promise.race([Promise.resolve(promise).finally(() => clearTimeout(t)), relogio]);
}

/* Digita LETRA POR LETRA e ainda reforca com os eventos nativos que os portais
 * feitos em framework (React/OutSystems) escutam para habilitar o botao. So
 * "colar" o valor nao dispara esses eventos e o botao continua cinza. */
async function digitarReal(campo, valor) {
  await campo.click();
  await campo.fill('');
  await campo.pressSequentially(valor, { delay: 55 });
  await campo.evaluate((el, v) => {
    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const set = Object.getOwnPropertyDescriptor(proto, 'value').set;
    set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new Event('blur', { bubbles: true }));
  }, valor);
}
const hoje = () => new Date().toLocaleDateString('sv-SE'); // AAAA-MM-DD

/* nome de arquivo seguro a partir do nome da loja */
const limpo = (s) => String(s || 'loja').normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();

/* -------- deteccao do CAPTCHA -------- */
async function temCaptcha(page) {
  // o "prove que voce e humano" da Radware traz um h-captcha e o texto abaixo
  const marcas = ['.h-captcha', 'iframe[src*="hcaptcha"]', 'text=/make sure you.?re human/i',
                  'text=/prove que voc/i'];
  for (const m of marcas) {
    try { if (await page.locator(m).first().isVisible({ timeout: 800 })) return true; }
    catch { /* segue */ }
  }
  return false;
}

/* espera o humano resolver o CAPTCHA (so no modo local) */
async function esperarHumano(page, loja) {
  console.log(`\n  >>> ${loja}: apareceu o "prove que voce e humano".`);
  console.log('  >>> Resolva o quebra-cabeca na janela do navegador. Eu espero.\n');
  const ate = Date.now() + 5 * 60000; // 5 min
  while (Date.now() < ate) {
    if (!(await temCaptcha(page))) { console.log(`  >>> ${loja}: obrigado, segui.\n`); return true; }
    await espera(2000);
  }
  throw new Error('CAPTCHA nao resolvido em 5 minutos.');
}

async function lidarCaptcha(page, loja) {
  if (!(await temCaptcha(page))) return true;
  if (MODO === 'local') return esperarHumano(page, loja);
  throw new Error('CAPTCHA (modo automatico nao resolve — fica para voce completar).');
}

/* -------- clicar por texto, tolerante a variacoes -------- */
async function clicar(page, textos, { timeout = 15000 } = {}) {
  const lista = Array.isArray(textos) ? textos : [textos];
  const inicio = Date.now();
  while (Date.now() - inicio < timeout) {
    for (const t of lista) {
      const re = t instanceof RegExp ? t : new RegExp(`^\\s*${t}\\s*$`, 'i');
      // 1) botao pelo nome acessivel
      try { const b = page.getByRole('button', { name: t }).first();
            if (await b.isVisible({ timeout: 350 })) { await b.click(); return true; } } catch { /* segue */ }
      // 2) link pelo nome acessivel (menus do portal costumam ser links)
      try { const l = page.getByRole('link', { name: t }).first();
            if (await l.isVisible({ timeout: 350 })) { await l.click(); return true; } } catch { /* segue */ }
      // 3) qualquer elemento clicavel que contenha o texto (botao/link/div com papel)
      try {
        const c = page.locator('button, a, [role=button], input[type=submit], input[type=button]')
          .filter({ hasText: re }).first();
        if (await c.isVisible({ timeout: 350 })) { await c.click(); return true; }
      } catch { /* segue */ }
      // 4) ultimo recurso: o texto puro na tela
      try { const e = page.getByText(re).first();
            if (await e.isVisible({ timeout: 350 })) { await e.click(); return true; } } catch { /* segue */ }
    }
    await espera(500);
  }
  throw new Error(`Nao achei para clicar: ${lista.map(String).join(' / ')}`);
}

/* -------- login + codigo por e-mail -------- */
async function entrar(page, conta) {
  await page.goto(PORTAL, { waitUntil: 'domcontentloaded' });
  await espera(2500);
  await lidarCaptcha(page, conta.nome);

  // Digitar LETRA POR LETRA. O botao Entrar fica cinza (desabilitado) ate o
  // portal registrar a digitacao de verdade; um "colar" de uma vez nao liga o
  // botao. Por isso usamos pressSequentially (teclas reais), nao fill.
  const usuario = page.getByLabel(/CNPJ|CPF|usu/i).first();
  const senha = page.getByLabel(/senha/i).first();
  const campoUser = await usuario.isVisible({ timeout: 8000 }).catch(() => false)
    ? usuario : page.locator('input:not([type=password])').first();
  const campoSenha = await senha.isVisible({ timeout: 3000 }).catch(() => false)
    ? senha : page.locator('input[type=password]').first();

  await digitarReal(campoUser, conta.login);
  await digitarReal(campoSenha, conta.senha);
  await campoSenha.press('Tab'); // dispara a validacao que libera o botao
  await espera(800);

  const marcaTempo = Date.now(); // para so pegar o e-mail que chegar depois daqui
  // clicar Entrar. O click do Playwright ESPERA o botao ficar habilitado (verde)
  // antes de clicar; se por algum motivo nao achar, tenta os outros jeitos.
  const btnEntrar = page.getByRole('button', { name: /entrar/i }).first();
  try { await btnEntrar.click({ timeout: 12000 }); }
  catch { await clicar(page, ['Entrar', /^entrar$/i], { timeout: 8000 }); }
  await espera(2500);
  await lidarCaptcha(page, conta.nome);

  // escolher receber por e-mail
  await clicar(page, [/receber por e.?mail/i, /e.?mail/i], { timeout: 20000 });
  console.log(`  ${conta.nome}: pedi o codigo por e-mail, lendo a caixa...`);

  // ler o codigo e digitar
  const codigo = await pegarCodigo({ desde: marcaTempo, remetente: 'fiserv.com', timeoutSeg: 150 });
  console.log(`  ${conta.nome}: codigo ${codigo} recebido, preenchendo.`);
  // campo do token: seis quadradinhos (um digito cada) ou, as vezes, um so.
  // digitar com TECLAS REAIS, senao o botao Confirmar continua cinza.
  const boxes = page.locator('input[maxlength="1"], input[inputmode="numeric"], input[type="tel"]');
  const nb = await boxes.count();
  if (nb > 1) {
    for (let i = 0; i < Math.min(nb, codigo.length); i++) {
      await boxes.nth(i).click();
      await page.keyboard.type(codigo[i], { delay: 70 });
    }
  } else {
    const uni = page.getByLabel(/c[oó]digo|token/i).first();
    const campo = await uni.isVisible({ timeout: 2000 }).catch(() => false) ? uni : page.locator('input').last();
    await digitarReal(campo, codigo);
  }
  await espera(700);
  // Confirmar: o click espera o botao habilitar (ficar verde)
  const btnConf = page.getByRole('button', { name: /confirmar/i }).first();
  try { await btnConf.click({ timeout: 12000 }); }
  catch { await clicar(page, [/confirmar|continuar|acessar|validar/i], { timeout: 8000 }).catch(() => {}); }
  await espera(3500);
  await lidarCaptcha(page, conta.nome);
}

/* -------- baixar um relatorio (recebe as etapas de clique) -------- */
async function baixar(page, conta, { titulo, etapas, arquivoBase }) {
  console.log(`  ${conta.nome}: baixando ${titulo}...`);
  for (const etapa of etapas) {
    await clicar(page, etapa.textos, { timeout: etapa.timeout || 15000 });
    await espera(etapa.espera || 1200);
    await lidarCaptcha(page, conta.nome);
  }
  // o "Gerar arquivo" dispara o download. Relatorios detalhados de periodo
  // grande demoram a gerar (o botao fica com a rodinha) — espera ate 3 min.
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 180000 }),
    clicar(page, [/gerar arquivo/i], { timeout: 15000 }),
  ]);
  const sugerido = download.suggestedFilename() || `${arquivoBase}.xlsx`;
  const ext = path.extname(sugerido) || '.xlsx';
  const destino = path.join(PASTA, `${arquivoBase}_${hoje()}${ext}`);
  await download.saveAs(destino);
  console.log(`  ${conta.nome}: salvo ${path.basename(destino)}`);
  return destino;
}

/* Define o periodo "Outro periodo": preenche Data Inicial e Data Final e clica
   Aplicar. As datas sao <input type=date> (icone de calendario nativo), que o
   Playwright preenche em formato ISO (AAAA-MM-DD); se forem texto, usa DD/MM/AAAA. */
async function preencherData(campo, iso, br) {
  // 1) jeito normal: clicar e digitar (funciona no vendas). Se o campo estiver
  //    COBERTO por um overlay (caso da antecipacao), o clique falha — e ai cai
  //    pro modo 2.
  try {
    await campo.waitFor({ state: 'visible', timeout: 5000 });
    const tipo = (await campo.getAttribute('type').catch(() => '') || '').toLowerCase();
    if (tipo === 'date' && iso) {
      await campo.fill(iso); // input type=date: seta direto em ISO, sem digitar
    } else {
      await campo.click({ timeout: 4000 });
      await campo.fill('');
      await campo.pressSequentially(br, { delay: 60 });
    }
    await campo.evaluate(el => {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
    }).catch(() => {});
    await espera(400);
    return;
  } catch { /* cai pro modo 2 */ }

  // 2) modo a prova de overlay: seta a data DIRETO no motor do calendario
  //    (flatpickr.setDate) ou no valor do input, disparando os eventos nativos —
  //    nao depende de clicar no campo.
  await campo.evaluate((el, { iso, br }) => {
    const d = iso ? new Date(iso + 'T00:00:00') : null;
    const fp = el._flatpickr
      || (el.closest && el.closest('.flatpickr-wrapper') && el.closest('.flatpickr-wrapper')._flatpickr)
      || (el.parentElement && el.parentElement._flatpickr);
    if (fp && typeof fp.setDate === 'function') { fp.setDate(d || br, true); return; }
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, br);
    for (const t of ['input', 'change', 'blur']) el.dispatchEvent(new Event(t, { bubbles: true }));
  }, { iso, br }).catch(() => {});
  await espera(400);
}
/* Salva a PAGINA INTEIRA (pra eu ver tudo: campos, overlay e Aplicar no estado
   real). Guarda em erros/antecipacao_pagina_completa.html. */
async function dumpPaginaCompleta(page, nome = 'antecipacao_pagina_completa.html') {
  try {
    const html = await comTimeout(page.content(), 6000, 'dumpPaginaCompleta');
    fs.mkdirSync(PASTA_ERROS, { recursive: true });
    fs.writeFileSync(path.join(PASTA_ERROS, nome), html);
    console.log(`  (salvei a pagina inteira em erros\\${nome})`);
  } catch { /* */ }
}
/* acha os DOIS campos de data do popup (inicial e final), como elementos
   DISTINTOS. Tenta: 1) input[type=date]; 2) inputs cujo VALOR ja tem cara de
   data (os dois mostram "29/09/2026"); 3) por rotulo. */
async function acharCamposData(page) {
  const dd = page.locator('input[type="date"]');
  if (await dd.count().catch(() => 0) >= 2) return [dd.nth(0), dd.nth(1)];
  const all = page.locator('input');
  const n = await all.count().catch(() => 0);
  const idx = [];
  for (let i = 0; i < n && idx.length < 2; i++) {
    const v = await all.nth(i).inputValue().catch(() => '');
    if (/\d{1,2}\/\d{1,2}\/\d{4}/.test(v)) idx.push(i);
  }
  if (idx.length >= 2) return [all.nth(idx[0]), all.nth(idx[1])];
  return [page.getByLabel(/data inicial/i).first(), page.getByLabel(/data final/i).first()];
}
/* Antecipacao: o periodo fica num CARD no canto ("Período / Últimos 7 Dias" +
   icone de calendario). Clicar no TEXTO do card nao abre nada — o onclick esta
   no card (ou no botao do calendario). Aqui acho o rotulo "Período", subo ate o
   ancestral clicavel e clico nele; se nao der, clico no icone de calendario. */
/* O tooltip (osui-tooltip custom-range-picker) tem o conteudo VAZIO quando
   fechado e so o preenche (campos + Aplicar) ao abrir. Entao "conteudo com
   filhos" e o sinal certeiro de que abriu. */
async function popupPeriodoAberto(page) {
  /* O calendario e INLINE: os elementos ficam no HTML mesmo FECHADO, entao
     checar "existe" engana. Checo a VISIBILIDADE REAL do tooltip: nao pode estar
     display:none / visibility:hidden / opacity baixa, e precisa ter um box de
     tamanho de calendario NA TELA, com o botao Aplicar e os dias dentro. */
  // A classe osui-tooltip--is-open SO existe quando o calendario abre de verdade
  // (confirmado no HTML). Checar so isso e o sinal mais certeiro e rapido.
  return await comTimeout(page.evaluate(() =>
    !!document.querySelector('.osui-tooltip.custom-range-picker.osui-tooltip--is-open')
  ), 1500, 'popupPeriodoAberto').catch(() => false);
}
async function esperaPopup(page, ms = 5000) {
  const ate = Date.now() + ms;
  while (Date.now() < ate) {
    if (await popupPeriodoAberto(page)) return true;
    await espera(350);
  }
  return false;
}
/* Salva o HTML da regiao do periodo (pra eu ver a estrutura exata e acertar o
   clique sem chutar). Guarda em erros/antecipacao_periodo_dom.html. */
async function dumpPeriodoDOM(page) {
  try {
    const html = await comTimeout(page.evaluate(() => {
      const base = document.querySelector('[data-testid="generic-calendar-periodo-calendar"]')
        || document.querySelector('input[id$="FilterDateInit"]');
      let node = base;
      for (let i = 0; i < 7 && node && node.parentElement; i++) node = node.parentElement;
      return (node || document.body).outerHTML;
    }), 6000, 'dumpPeriodoDOM');
    fs.mkdirSync(PASTA_ERROS, { recursive: true });
    fs.writeFileSync(path.join(PASTA_ERROS, 'antecipacao_periodo_dom.html'), html);
    console.log('  (salvei o HTML da area de periodo em erros\\antecipacao_periodo_dom.html)');
  } catch { /* */ }
}
/* Parametros (o aluguel passa os seus):
     aberto(page)  diz se o popup abriu (padrao: tooltip do periodo por datas)
     icone         seletor da IMAGEM do calendario (padrao: calendar-trigger-icon)
     gatilho       seletor do elemento clicavel em volta do icone */
async function abrirPeriodoAntecipacao(page, aberto = popupPeriodoAberto,
  icone = '[data-testid="calendar-trigger-icon"]',
  gatilho = '[data-testid="generic-calendar-icon-calendar"] a') {
  /* Mesmo calendario do vendas; so muda a abertura (no vendas e o botao "Outro
     período", aqui e o ICONE de calendario que abre um osui-tooltip). Esse tooltip
     ALTERNA a cada clique — se eu clicar varias vezes rapido, abro e FECHO. Entao:
     UM metodo por vez, e depois ESPERO com paciencia (ate 6s) o tooltip abrir
     (classe osui-tooltip--is-open), sem clicar por cima. */
  /* Espera LEVE (sem estourar tempo): fim das requisicoes e o icone visivel.
     Esperas longas demais estouravam o limite e sobrava pouco pro clique. */
  await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
  await page.locator(icone).first()
    .waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
  await espera(1800);
  if (await aberto(page)) return true; // (abrindo o calendario)

  const centroIcone = async () => {
    const el = page.locator(icone).first();
    await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    const b = await el.boundingBox();
    if (!b) throw new Error('sem box da imagem do icone');
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  };
  /* Varios TIPOS de clique no icone (um deles e o que abre). Esse calendario
     ALTERNA a cada clique, entao faco UM tipo por vez, checo NA HORA e PARO
     assim que abrir. Ciclo os tipos ate 8 vezes. */
  const cliques = [
    // a) clique de mouse no centro exato da imagem (igual a pessoa)
    async () => { const { x, y } = await centroIcone(); await page.mouse.move(x, y, { steps: 4 }); await espera(120); await page.mouse.down(); await espera(70); await page.mouse.up(); },
    // b) clique forcado na imagem (Playwright)
    async () => page.locator(icone).first().click({ timeout: 2500, force: true }),
    // c) clique no link <a> do icone
    async () => page.locator(gatilho).first().click({ timeout: 2500, force: true }),
    // d) teclado: Enter no link
    async () => { const a = page.locator(gatilho).first(); await a.focus({ timeout: 2000 }); await a.press('Enter'); },
    // e) eventos de mouse via JS + API OutSystems (blindado)
    async () => comTimeout(page.evaluate(({ icone, gatilho }) => {
      const w = document.querySelector('.osui-tooltip.custom-range-picker');
      try { const O = window.OutSystems; const api = (O && O.OSUI && O.OSUI.Patterns && O.OSUI.Patterns.TooltipAPI) || (O && O.OSUI && O.OSUI.patterns && O.OSUI.patterns.TooltipAPI); if (api && api.Open && w) { try { api.Open(w.id); } catch {} try { api.Open(w.getAttribute('name')); } catch {} } } catch {}
      const t = document.querySelector(gatilho) || document.querySelector(icone);
      if (t) { try { t.scrollIntoView({ block: 'center' }); } catch {} for (const e of ['mouseenter', 'mouseover', 'mousedown', 'mouseup', 'click']) t.dispatchEvent(new MouseEvent(e, { bubbles: true, cancelable: true, view: window })); }
    }, { icone, gatilho }), 3000, 'abrir via JS'),
  ];
  for (let i = 0; i < 8; i++) {
    if (await aberto(page)) return true;
    try { await cliques[i % cliques.length](); } catch { /* */ }
    await espera(700);
    if (await aberto(page)) return true; // abriu? para na hora
  }
  return false;
}
/* Rede de seguranca: se o robo nao abrir o calendario da antecipacao sozinho,
   pede pra pessoa clicar (modo local) e detecta quando abrir — dai segue sozinho. */
async function esperarHumanoAbrirPeriodo(page, loja, oQue = 'o calendario da antecipacao', aberto = popupPeriodoAberto) {
  console.log(`\n  >>> ${loja}: nao consegui abrir ${oQue} sozinho.`);
  console.log('  >>> CLIQUE no icone de calendario do "Período" (canto direito da tela).');
  console.log('  >>> Assim que abrir, eu sigo sozinho. Esperando ate 90s...\n');
  const ate = Date.now() + 90000;
  while (Date.now() < ate) {
    if (await aberto(page)) { console.log(`  >>> ${loja}: abriu, obrigado! seguindo.\n`); return true; }
    await espera(1000);
  }
  return false;
}
/* Clica no "Aplicar" do seletor de periodo. O botao real (visto no HTML) e:
   <button class="btn-apply" data-testid="generic-calendar-button-aplicar">Aplicar</button>
   e fica no calendario flatpickr (fora do tooltip). Miro nele direto; se nao der
   por clique normal, aciono o clique no proprio motor (ignora overlay). */
async function aplicarPeriodo(page) {
  // Tambem o Aplicar do seletor de MES (aluguel): data-testid="button-apply-filter-month".
  const btn = page.locator('[data-testid="generic-calendar-button-aplicar"], [data-testid="button-apply-filter-month"], button.btn-apply').first();
  // O card invisivel (.data-range-picker-btn) pode ficar NA FRENTE do botao
  // Aplicar: um clique forcado "sem desligar" cai no card (nao no botao) e o
  // OutSystems ignora. Entao desligo o card, clico FORCADO no Aplicar (clique
  // real que cai no botao) e religo.
  const desliga = () => comTimeout(page.evaluate(() => {
    document.querySelectorAll('.data-range-picker-btn, [id$="data_range_picker_btn"], .month-picker-btn, [id$="mont_picker_btn"]').forEach(b => { b.style.pointerEvents = 'none'; });
    document.querySelectorAll('.flatpickr-calendar').forEach(c => { c.style.pointerEvents = 'auto'; });
  }), 2500, 'desliga card (aplicar)').catch(() => {});
  const religa = () => comTimeout(page.evaluate(() => {
    document.querySelectorAll('.data-range-picker-btn, [id$="data_range_picker_btn"], .month-picker-btn, [id$="mont_picker_btn"]').forEach(b => { b.style.pointerEvents = ''; });
  }), 2500, 'religa card (aplicar)').catch(() => {});

  await btn.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
  await desliga();
  await espera(150);
  let ok = false;
  try { await btn.click({ force: true, timeout: 4000 }); ok = true; } catch { /* */ }
  await religa();
  if (ok) return;
  // ultimo recurso (menos confiavel): clique no motor e por texto
  const okJs = await page.evaluate(() => {
    const b = document.querySelector('[data-testid="generic-calendar-button-aplicar"]') || document.querySelector('[data-testid="button-apply-filter-month"]') || document.querySelector('button.btn-apply');
    if (b) { b.click(); return true; }
    return false;
  }).catch(() => false);
  if (okJs) return;
  const porTexto = await clicar(page, [/^\s*aplicar\s*$/i, /aplicar/i], { timeout: 4000 }).then(() => true).catch(() => false);
  if (porTexto) return;
  await dumpPaginaCompleta(page);
  throw new Error('nao achei o botao Aplicar do periodo');
}
/* -------- selecao de dia no calendario flatpickr (jeito que o motor respeita) --
   Digitar no campo NAO muda a selecao interna do flatpickr; o Aplicar usa a
   selecao do calendario. Entao a gente CLICA no dia certo. aria-label e tipo
   "Outubro 1, 2026" (dia sem zero a esquerda). */
const MESES_PT = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
  'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
function ariaDia(br) {
  const [d, m, y] = String(br).split('/').map(n => parseInt(n, 10));
  return `${MESES_PT[m - 1]} ${d}, ${y}`;
}
/* navega o calendario (setas prev/next) ate o mes/ano do 'br' aparecer */
async function navegarCalendario(page, br) {
  const [, m, y] = String(br).split('/').map(n => parseInt(n, 10));
  const alvo = y * 12 + (m - 1);
  for (let i = 0; i < 24; i++) {
    const atual = await comTimeout(page.evaluate(() => {
      const cal = document.querySelector('.flatpickr-calendar.open') || document.querySelector('.flatpickr-calendar');
      if (!cal) return null;
      const sel = cal.querySelector('.flatpickr-monthDropdown-months');
      const ano = cal.querySelector('input.cur-year');
      if (!sel || !ano) return null;
      return parseInt(ano.value, 10) * 12 + sel.selectedIndex;
    }), 2500, 'navegar mes').catch(() => null);
    if (atual === null || atual === alvo) return;
    const btn = atual < alvo ? '.flatpickr-calendar .flatpickr-next-month' : '.flatpickr-calendar .flatpickr-prev-month';
    await page.locator(btn).first().click({ timeout: 2000 }).catch(() => {});
    await espera(250);
  }
}
async function clicarDiaCalendario(page, br) {
  await navegarCalendario(page, br);
  const lbl = ariaDia(br);
  // O card do periodo (.data-range-picker-btn) fica NA FRENTE do calendario e
  // rouba o clique do dia. Desligo o pointer-events do card SO durante o clique e
  // RELIGO logo em seguida — senao o icone que abre o calendario (que fica dentro
  // do card) fica desligado e a proxima tentativa nao abre (foi o que travou).
  const desliga = () => comTimeout(page.evaluate(() => {
    document.querySelectorAll('.data-range-picker-btn, [id$="data_range_picker_btn"], .month-picker-btn, [id$="mont_picker_btn"]').forEach(b => { b.style.pointerEvents = 'none'; });
    document.querySelectorAll('.flatpickr-calendar').forEach(c => { c.style.pointerEvents = 'auto'; });
  }), 2500, 'desliga card').catch(() => {});
  const religa = () => comTimeout(page.evaluate(() => {
    document.querySelectorAll('.data-range-picker-btn, [id$="data_range_picker_btn"], .month-picker-btn, [id$="mont_picker_btn"]').forEach(b => { b.style.pointerEvents = ''; });
  }), 2500, 'religa card').catch(() => {});

  const dia = page.locator(`.flatpickr-day[aria-label="${lbl}"]:not(.prevMonthDay):not(.nextMonthDay):not(.flatpickr-disabled)`).first();
  // CHECA RAPIDO se o dia existe (senao, nao pendura 30s esperando por ele)
  const existe = await dia.count().catch(() => 0);
  if (!existe) { console.log(`      (dia "${lbl}" nao encontrado no calendario)`); return; }
  await desliga();
  await espera(120); // deixa o pointer-events aplicar antes de clicar
  await dia.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
  let ok = false;
  try {
    // FORCE: clique de mouse REAL (confiavel) no dia, com o card desligado.
    await dia.click({ force: true, timeout: 2500 }); ok = true;
  } catch { /* cai pro JS */ }
  if (!ok) {
    await comTimeout(dia.evaluate(el => { for (const t of ['mousedown', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); }), 2500, 'clique dia JS').catch(() => {});
  }
  await religa();   // IMPORTANTE: religa o card pra nao travar o abrir na proxima
  await espera(350);
}
/* Seta a faixa [de, ate] direto na instancia do flatpickr (modo range), que e o
   que o Aplicar usa. Procura a instancia em qualquer elemento (._flatpickr). */
async function selecionarRangeFlatpickr(page, de, ate) {
  return await page.evaluate(({ de, ate }) => {
    const toDate = (s) => { const [d, m, y] = String(s).split('/').map(n => parseInt(n, 10)); return new Date(y, m - 1, d); };
    const inicio = toDate(de), fim = toDate(ate);
    let inst = null, instRange = null;
    for (const el of document.querySelectorAll('*')) {
      if (el._flatpickr) {
        inst = el._flatpickr;
        if (el._flatpickr.config && el._flatpickr.config.mode === 'range') { instRange = el._flatpickr; break; }
      }
    }
    const fp = instRange || inst;
    if (!fp || typeof fp.setDate !== 'function') return false;
    try { fp.setDate([inicio, fim], true); return true; } catch { return false; }
  }, { de, ate }).catch(() => false);
}
/* Le o periodo que ficou aplicado no card ("Período / 01/10/2026 - 07/10/2026"
   ou "Últimos 7 Dias"). Serve pra CONFERIR antes de exportar. */
async function lerPeriodoAplicado(page) {
  const sels = [
    '[data-testid="generic-calendar-periodo-calendar"]',
    '[id$="data_range_picker_btn_labels_label"]',
    '[id$="data_range_picker_btn_labels"]',
    '[id$="month_picker_btn_labels_label"]', // seletor de MES (aluguel): "Novembro / 2026"
  ];
  for (const s of sels) {
    const t = await page.locator(s).first().innerText({ timeout: 1500 }).catch(() => '');
    if (t && t.trim()) return t.replace(/\s+/g, ' ').trim();
  }
  return '';
}
/* tipo: 'vendas' (tem botao "Outro período") ou 'antecipacao' (abre pelo icone
   de calendario). Decidido por QUEM chama — nao por adivinhacao de tela. */
async function definirPeriodo(page, conta, opt, tipo = 'vendas') {
  if (tipo === 'antecipacao') {
    /* Portal instavel: as vezes o dia nao seleciona, as vezes o Aplicar nao cola.
       Entao CONFERE cada passo e repete so o que faltou:
       1) abre; 2) clica os dias e confere que os CAMPOS viraram de/ate (re-clica
       ate 3x); 3) Aplica e confere o CARD (re-aplica ate 4x, reabrindo se fechou).
       So baixa quando o card mostra o periodo pedido. */
    const valInit = () => page.locator('input[id$="FilterDateInit"]').first().inputValue({ timeout: 1500 }).catch(() => '');
    const valEnd = () => page.locator('input[id$="FilterDateEnd"]').first().inputValue({ timeout: 1500 }).catch(() => '');
    const camposOk = async () => (await valInit()) === opt.de && (await valEnd()) === opt.ate;
    // DIGITA a data no campo (com teclas de verdade, igual a pessoa faz).
    const digitar = async (idSuffix, br) => {
      const campo = page.locator(`input[id$="${idSuffix}"]`).first();
      if (!(await campo.count().catch(() => 0))) return;
      try {
        await campo.click({ timeout: 2500 });
        await page.keyboard.press('Control+A');
        await page.keyboard.press('Delete');
        await page.keyboard.type(br, { delay: 60 }); // teclas reais -> OutSystems registra
        await page.keyboard.press('Enter');
      } catch { /* */ }
      await espera(300);
    };
    const selecionar = async () => {
      for (let s = 1; s <= 3 && !(await camposOk()); s++) {
        // 1) DIGITAR a data (jeito da pessoa)
        await digitar('FilterDateInit', opt.de);
        await digitar('FilterDateEnd', opt.ate);
        await espera(300);
        if (await camposOk()) break;
        // 2) reforco: clicar os dias no calendario
        try { await clicarDiaCalendario(page, opt.de); await clicarDiaCalendario(page, opt.ate); } catch { /* */ }
        await espera(300);
      }
      return camposOk();
    };

    const aberto = await abrirPeriodoAntecipacao(page);
    if (!aberto) { await dumpPaginaCompleta(page); throw new Error('nao abriu o calendario'); }
    await espera(500);
    if (!(await selecionar())) {
      await dumpPaginaCompleta(page);
      throw new Error(`os dias nao ficaram ${opt.de}-${opt.ate} (ficou ${await valInit()}-${await valEnd()})`);
    }

    let aplicado = false;
    for (let a = 1; a <= 4 && !aplicado; a++) {
      await aplicarPeriodo(page);
      await espera(2200);
      const lbl = await lerPeriodoAplicado(page);
      if (lbl.includes(opt.de) && lbl.includes(opt.ate)) { aplicado = true; break; }
      if (!(await popupPeriodoAberto(page))) {      // tooltip fechou: reabre e re-seleciona
        if (!(await abrirPeriodoAntecipacao(page))) break;
        await espera(400);
        await selecionar();
      }
    }
    if (!aplicado) {
      await dumpPaginaCompleta(page);
      throw new Error(`o periodo aplicado nao ficou ${opt.de} a ${opt.ate} (nao vou baixar arquivo errado)`);
    }
    console.log(`  ${conta.nome}: periodo aplicado -> ${opt.de} a ${opt.ate}`);
    return;
  }

  // ===== VENDAS: o botao "Outro período" revela os campos (input type=date). =====
  await clicar(page, [/outro per[ií]odo/i], { timeout: 8000 }).catch(() => {});
  await espera(1500);
  const [ini, fim] = await acharCamposData(page);
  await preencherData(ini, opt.deISO, opt.de);
  await preencherData(fim, opt.ateISO, opt.ate);
  try {
    fs.mkdirSync(PASTA_ERROS, { recursive: true });
    await page.screenshot({ path: path.join(PASTA_ERROS, `periodo_${limpo(conta.nome)}_${hoje()}.png`), fullPage: true });
    const vi = await ini.inputValue().catch(() => '?'); const vf = await fim.inputValue().catch(() => '?');
    console.log(`  ${conta.nome}: periodo preenchido -> inicial="${vi}" final="${vf}"`);
  } catch { /* */ }
  await aplicarPeriodo(page);
  await espera(2000);
}

/* -------- uma loja, inteira -------- */
/* PORTAO DO LOGIN — trava que deixa SO UMA loja por vez pedir+ler o codigo do
 * e-mail. Como todas as lojas usam a MESMA caixa, dois codigos no ar ao mesmo
 * tempo se cruzariam (o robo nao sabe de qual loja e cada codigo). Entao, mesmo
 * rodando varias lojas em paralelo, a parte "pedir codigo -> ler -> digitar"
 * passa uma de cada vez por aqui. Assim que a loja loga, solta o portao (a
 * proxima ja comeca a logar) e ela segue baixando os relatorios em paralelo. */
let _filaLogin = Promise.resolve();
function comPortaoLogin(fn) {
  const anterior = _filaLogin;
  let liberar;
  _filaLogin = new Promise((r) => { liberar = r; });
  return anterior.then(fn).finally(() => liberar());
}

/* -------- ALUGUEL DE MAQUINAS: Recebimentos > Debitos e ajustes --------
   Tela diferente das outras: o periodo e MENSAL (seletor de mes, nao intervalo
   de datas) e o Tipo de ajuste e "Aluguel". O Exportar abre o MESMO modal dos
   outros relatorios (Tipo de arquivo = Excel -> "Gerar arquivo" baixa), entao a
   descida do download reaproveita baixar().

   Seletores VISTOS no HTML real da tela (erros\aluguel_pagina_completa_01_t2.html):
     card do periodo .......... .month-picker-btn  (rotulo [id$="month_picker_btn_labels_label"] = "Novembro / 2026")
     icone que abre o seletor .. img[data-testid="calendar-trigger-icon-month"], dentro de .osui-tooltip__content[role=tooltip]
     seletor de mes ........... .osui-monthpicker (flatpickr monthSelect, INLINE dentro do balao do tooltip)
       ano ...................... input.cur-year   |  setas: .flatpickr-prev-month / .flatpickr-next-month
       meses .................... span.flatpickr-monthSelect-month  aria-label="Dezembro 1, 2026"  texto "Dez"
     Aplicar .................. button[data-testid="button-apply-filter-month"]
     Tipo de ajuste ........... [data-testid="simple-dropdown-select--text-selected"] (valor) e
                                [data-testid="simple-dropdown-select--item-aluguel"] (opcao)
     Exportar ................. button[data-testid="botao-exportar-alugueis-debitos"] */
const MESES_CURTO = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];
const MESES_LONGO = ['Janeiro', 'Fevereiro', 'Marco', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];
const ICONE_MES = '[data-testid="calendar-trigger-icon-month"]';
const GATILHO_MES = `.osui-tooltip__content:has(${ICONE_MES})`;
const BOTAO_MES = '.flatpickr-monthSelect-month';

/* O seletor de MES esta aberto DE VERDADE? Os botoes Jan..Dez existem no HTML
   mesmo fechado (calendario inline dentro do balao do tooltip), e o portal
   esconde o balao de um jeito que "tem tamanho na tela" NAO pega — o robo
   achava que estava aberto e a pessoa via fechado. Sinais confirmados nos HTMLs
   salvos: fechado = balao com aria-hidden="true" e tooltip SEM a classe
   osui-tooltip--is-open. Entao: aberto = tooltip DO ICONE DO MES com a classe
   osui-tooltip--is-open, OU balao com aria-hidden="false" e visivel de fato
   (olhando display/visibility/opacity dele E dos pais). */
async function seletorMesAberto(page) {
  return await comTimeout(page.evaluate(({ icone }) => {
    const img = document.querySelector(icone);
    const tip = img && img.closest('.osui-tooltip');
    if (tip && tip.classList.contains('osui-tooltip--is-open')) return true;
    const cont = tip && tip.querySelector('.osui-tooltip__content');
    const idBalao = cont && (cont.getAttribute('describedby') || cont.getAttribute('aria-describedby'));
    const balao = (idBalao && document.getElementById(idBalao))
      || document.querySelector('.osui-tooltip__balloon-wrapper:has(.osui-monthpicker)')
      || (document.querySelector('.osui-monthpicker') && document.querySelector('.osui-monthpicker').closest('.osui-tooltip__balloon-wrapper'));
    if (!balao) return false;
    if (balao.getAttribute('aria-hidden') === 'true') return false;
    for (let el = balao; el && el !== document.body; el = el.parentElement) {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05) return false;
    }
    const r = balao.getBoundingClientRect();
    return r.width >= 50 && r.height >= 50;
  }, { icone: ICONE_MES }), 2500, 'seletorMesAberto').catch(() => false);
}
/* LE o que o seletor mostra: o ano (input cur-year; senao o ano do aria-label
   dos botoes, "Dezembro 1, 2026") e o mes marcado (.selected). */
async function lerSeletorMes(page) {
  return await comTimeout(page.evaluate((sel) => {
    const cal = document.querySelector('.osui-monthpicker') || document;
    let ano = null;
    const inp = cal.querySelector('input.cur-year');
    if (inp && inp.value) ano = parseInt(inp.value, 10);
    const bts = [...cal.querySelectorAll(sel)];
    if (!ano) for (const b of bts) { const m = (b.getAttribute('aria-label') || '').match(/(19|20)\d{2}/); if (m) { ano = parseInt(m[0], 10); break; } }
    const s = bts.find(b => b.classList.contains('selected'));
    const vis = (el) => {
      const r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) return false;
      for (let e = el; e && e !== document.body; e = e.parentElement) { const st = getComputedStyle(e); if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') < 0.05 || e.getAttribute('aria-hidden') === 'true') return false; }
      return true;
    };
    // o que o MOTOR tem selecionado (fonte da verdade) e o que esta nos inputs
    let fp = null;
    for (const el of cal.querySelectorAll('input')) if (el._flatpickr) { fp = el._flatpickr; break; }
    const d = fp && fp.selectedDates && fp.selectedDates[0];
    const motor = d ? `${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}` : '';
    const oculto = (cal.querySelector('input[type=hidden]') || {}).value || '';
    const visivel = (cal.querySelector('input[type=text]') || {}).value || '';
    return { ano, mesMarcado: s ? (s.textContent || '').trim() : '', visiveis: bts.filter(vis).length, motor, oculto, visivel, temFp: !!fp };
  }, BOTAO_MES), 2500, 'lerSeletorMes').catch(() => ({ ano: null, mesMarcado: '', visiveis: 0, motor: '', oculto: '', visivel: '', temFp: false }));
}
/* Clique "a prova de card": o card .month-picker-btn pode ficar NA FRENTE do
   balao (igual ao Aplicar da antecipacao). Desligo o card, clico forcado, religo.
   Se o clique real nao der, clica no motor (JS). */
async function clicarNoSeletor(page, loc) {
  const desliga = () => comTimeout(page.evaluate(() => {
    document.querySelectorAll('.month-picker-btn, [id$="mont_picker_btn"]').forEach(b => { b.style.pointerEvents = 'none'; });
    document.querySelectorAll('.flatpickr-calendar, .osui-tooltip__balloon-wrapper').forEach(c => { c.style.pointerEvents = 'auto'; });
  }), 2500, 'desliga card (mes)').catch(() => {});
  const religa = () => comTimeout(page.evaluate(() => {
    document.querySelectorAll('.month-picker-btn, [id$="mont_picker_btn"]').forEach(b => { b.style.pointerEvents = ''; });
  }), 2500, 'religa card (mes)').catch(() => {});
  await desliga();
  await espera(120);
  let ok = false;
  try { await loc.click({ timeout: 2500, force: true }); ok = true; } catch { /* */ }
  await religa();
  if (ok) return true;
  try { await loc.evaluate(el => el.click()); return true; } catch { return false; }
}
async function clicarSetaAno(page, prev) {
  const cls = prev ? '.flatpickr-prev-month' : '.flatpickr-next-month';
  const sels = [`.osui-monthpicker ${cls}`, `.flatpickr-calendar ${cls}`,
    prev ? '[aria-label*="anter" i], [aria-label*="prev" i]' : '[aria-label*="prox" i], [aria-label*="próx" i], [aria-label*="next" i]'];
  for (const sel of sels) {
    const b = page.locator(sel).first();
    if (!(await b.count().catch(() => 0))) continue;
    if (await clicarNoSeletor(page, b)) return true;
  }
  return false;
}
/* Aplicar do seletor de MES, em cascata e CONFERINDO: depois de cada jeito, le
   o rotulo do card e se o balao fechou. Se fechou e o rotulo nao mudou, o
   Aplicar rodou mas o portal ainda tinha o valor antigo (problema de evento,
   nao de clique) — devolve pra rodada seguinte tentar gerar o evento. */
async function aplicarMes(page, conta, rotuloOk, lerRotulo) {
  const btn = page.locator('[data-testid="button-apply-filter-month"], .custom-month-picker-controls-btns button.btn-apply, button.btn-apply').first();
  if (!(await btn.count().catch(() => 0))) { console.log(`  ${conta.nome}: nao achei o botao Aplicar do seletor de mes.`); return { lbl: await lerRotulo(), fechou: false }; }
  // Avisa o OutSystems do valor dos campos (input/change/blur), caso ele escute
  // o evento do campo e nao o do motor.
  await comTimeout(page.evaluate(() => {
    const cal = document.querySelector('.osui-monthpicker') || document;
    for (const el of cal.querySelectorAll('input')) for (const t of ['input', 'change', 'blur']) el.dispatchEvent(new Event(t, { bubbles: true }));
  }), 2500, 'eventos do campo').catch(() => {});
  await espera(300);
  const jeitos = [
    ['clique real', async () => { await clicarNoSeletor(page, btn); }],
    ['click() no botao', async () => { await btn.evaluate(el => el.click()); }],
    ['eventos de mouse', async () => { await btn.evaluate(el => { for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); }); }],
  ];
  let lbl = '', fechou = false;
  for (const [nome, fazer] of jeitos) {
    try { await fazer(); } catch (e) { console.log(`  ${conta.nome}: (Aplicar por ${nome} falhou: ${e.message.split('\n')[0]})`); }
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    await espera(1500);
    lbl = await lerRotulo();
    fechou = !(await seletorMesAberto(page));
    if (rotuloOk(lbl)) { console.log(`  ${conta.nome}: Aplicar (${nome}) -> "${lbl}".`); return { lbl, fechou }; }
    console.log(`  ${conta.nome}: Aplicar (${nome}) -> rotulo "${lbl || '?'}", seletor ${fechou ? 'FECHOU' : 'segue aberto'}.`);
    if (fechou) break; // aplicou de verdade e nao mudou: clicar de novo nao resolve
  }
  return { lbl, fechou };
}
async function definirMesAluguel(page, conta, ano, mesIdx) {
  const curto = MESES_CURTO[mesIdx];
  const longo = MESES_LONGO[mesIdx];
  const mm = String(mesIdx + 1).padStart(2, '0');
  // Rotulo do card: "Dezembro / 2026". Aceito tambem "dez/2026", "12/2026",
  // "Dezembro de 2026", e "Marco" com ou sem cedilha.
  const nomeRe = MESES_PT[mesIdx].replace('ç', '[cç]');
  const reMes = new RegExp(`(${nomeRe}|\\b${curto}\\b)`, 'i');
  const reNum = new RegExp(`(?<!\\d)${mm}\\s*/\\s*${ano}(?!\\d)`);
  const rotuloOk = (lbl) => !!lbl && ((reMes.test(lbl) && lbl.includes(String(ano))) || reNum.test(lbl));
  const lerRotulo = async () => (await lerPeriodoAplicado(page)).replace(/\s+/g, ' ').trim();

  let lbl = await lerRotulo();
  console.log(`  ${conta.nome}: periodo mostrado antes: "${lbl || '(nao li)'}"`);
  if (rotuloOk(lbl)) { console.log(`  ${conta.nome}: periodo ja em ${longo}/${ano}.`); return; }

  for (let rodada = 1; rodada <= 3; rodada++) {
    // 1) ABRE o seletor de mes (abridor da antecipacao, com o icone DESSA tela:
    //    um clique por vez, conferindo — o icone ALTERNA, clicar sem olhar fecha).
    let aberto = await seletorMesAberto(page);
    //    Sem ajuda de pessoa: se nao abrir sozinho, falha, tira print e segue.
    if (!aberto) aberto = await abrirPeriodoAntecipacao(page, seletorMesAberto, ICONE_MES, GATILHO_MES);
    if (!aberto) {
      await dumpPaginaCompleta(page, `aluguel_seletor_mes_${limpo(conta.nome)}.html`);
      throw new Error('nao abriu o seletor de mes do aluguel (icone calendar-trigger-icon-month)');
    }
    await espera(600);

    // 2) LE o seletor e ajusta o ANO pelas setas ‹ › (quase sempre ja e o ano).
    let info = await lerSeletorMes(page);
    console.log(`  ${conta.nome}: seletor aberto — ano ${info.ano || '?'}, mes marcado "${info.mesMarcado || '?'}", ${info.visiveis} botoes de mes visiveis.`);
    for (let p = 0; p < 14 && info.ano && info.ano !== ano; p++) {
      if (!(await clicarSetaAno(page, info.ano > ano))) { console.log(`  ${conta.nome}: nao achei a seta de ano (estou em ${info.ano}, quero ${ano}).`); break; }
      await espera(450);
      info = await lerSeletorMes(page);
    }
    if (info.ano && info.ano !== ano) console.log(`  ${conta.nome}: ATENCAO: o ano do seletor ficou ${info.ano}, nao ${ano}.`);

    // 3) SELECIONA o mes. O clique real forcado NAO foi aceito pelo motor no
    //    teste (marcado seguia "Nov"), entao e uma CASCATA: a cada jeito,
    //    confere no motor se o mes virou; para no primeiro que funcionar.
    const porAria = page.locator(`${BOTAO_MES}[aria-label^="${MESES_PT[mesIdx]} 1, ${ano}"]`).first();
    const porTexto = page.locator(BOTAO_MES).filter({ hasText: new RegExp(`^\\s*${curto}\\s*$`, 'i') }).first();
    const alvo = (await porAria.count().catch(() => 0)) ? porAria : porTexto;
    if (!(await alvo.count().catch(() => 0))) {
      await dumpPaginaCompleta(page, `aluguel_seletor_mes_${limpo(conta.nome)}.html`);
      throw new Error(`nao achei o botao do mes "${curto}" no seletor`);
    }
    const mesOk = (i) => i.motor === `${mm}/${ano}` || (new RegExp(`^\\s*${curto}\\s*$`, 'i')).test(i.mesMarcado) || i.oculto === `${mm}/${ano}` || i.visivel === `${mm}/${ano}`;
    const jeitos = [
      ['clique real', async () => { await clicarNoSeletor(page, alvo); }],
      ['click() no elemento', async () => { await alvo.evaluate(el => el.click()); }],
      ['eventos de mouse', async () => { await alvo.evaluate(el => { for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); }); }],
      ['API do flatpickr (setDate)', async () => { await page.evaluate(({ ano, mesIdx }) => {
        const cal = document.querySelector('.osui-monthpicker') || document;
        for (const el of cal.querySelectorAll('input')) if (el._flatpickr && el._flatpickr.setDate) { el._flatpickr.setDate(new Date(ano, mesIdx, 1), true); return; }
      }, { ano, mesIdx }); }],
      ['digitar MM/AAAA no campo', async () => {
        const inp = page.locator('.osui-monthpicker input[type=text]').first();
        await inp.click({ timeout: 2000, force: true }).catch(() => {});
        await page.keyboard.press('Control+A'); await page.keyboard.press('Delete');
        await page.keyboard.type(`${mm}/${ano}`, { delay: 60 }); await page.keyboard.press('Enter');
      }],
    ];
    let comoFoi = '';
    for (const [nome, fazer] of jeitos) {
      try { await fazer(); } catch (e) { console.log(`  ${conta.nome}: (${nome} falhou: ${e.message.split('\n')[0]})`); }
      await espera(450);
      info = await lerSeletorMes(page);
      if (mesOk(info)) { comoFoi = nome; break; }
      console.log(`  ${conta.nome}: ${nome} -> motor "${info.motor || '?'}", marcado "${info.mesMarcado || '?'}", campo "${info.visivel || info.oculto || '?'}" (nao virou ${curto}).`);
    }
    if (!comoFoi) {
      await dumpPaginaCompleta(page, `aluguel_seletor_mes_${limpo(conta.nome)}.html`);
      throw new Error(`nenhum jeito de clicar selecionou "${curto}" no seletor (motor "${info.motor || '?'}", flatpickr ${info.temFp ? 'achado' : 'NAO achado'})`);
    }
    console.log(`  ${conta.nome}: mes ${curto}/${ano} selecionado (${comoFoi}) — motor "${info.motor || '?'}", marcado "${info.mesMarcado || '?'}", campo "${info.visivel || info.oculto || '?'}".`);

    // 3b) Rodadas 2 e 3: o mes JA estava selecionado e mesmo assim o Aplicar
    //     nao colou — entao o portal nao recebeu o EVENTO da troca. Forco um:
    //     rodada 2 = clica OUTRO mes e volta pro certo (click() no elemento);
    //     rodada 3 = digita MM/AAAA no campo com teclas reais + Enter + Tab.
    if (rodada === 2) {
      const outro = (mesIdx + 11) % 12;
      const bOutro = page.locator(`${BOTAO_MES}[aria-label^="${MESES_PT[outro]} 1, ${ano}"]`).first();
      if (await bOutro.count().catch(() => 0)) {
        await bOutro.evaluate(el => el.click()).catch(() => {}); await espera(500);
        await alvo.evaluate(el => el.click()).catch(() => {}); await espera(500);
        info = await lerSeletorMes(page);
        console.log(`  ${conta.nome}: troquei ${MESES_CURTO[outro]} -> ${curto} pra gerar o evento — motor "${info.motor || '?'}", campo "${info.visivel || info.oculto || '?'}".`);
      }
    } else if (rodada === 3) {
      const inp = page.locator('.osui-monthpicker input[type=text]').first();
      if (await inp.count().catch(() => 0)) {
        try {
          await inp.click({ timeout: 2000, force: true });
          await page.keyboard.press('Control+A'); await page.keyboard.press('Delete');
          await page.keyboard.type(`${mm}/${ano}`, { delay: 70 });
          await page.keyboard.press('Enter'); await espera(300); await page.keyboard.press('Tab');
        } catch (e) { console.log(`  ${conta.nome}: (digitar no campo falhou: ${e.message.split('\n')[0]})`); }
        await espera(500);
        info = await lerSeletorMes(page);
        console.log(`  ${conta.nome}: digitei ${mm}/${ano} no campo — motor "${info.motor || '?'}", campo "${info.visivel || info.oculto || '?'}".`);
      }
    }

    // 4) APLICA em cascata (conferindo) e CONFERE o rotulo do card.
    if (await seletorMesAberto(page)) {
      const r = await aplicarMes(page, conta, rotuloOk, lerRotulo);
      lbl = r.lbl;
    } else {
      await espera(1500);
      lbl = await lerRotulo();
    }
    console.log(`  ${conta.nome}: periodo mostrado depois: "${lbl || '(nao li)'}"`);
    if (rotuloOk(lbl)) { console.log(`  ${conta.nome}: periodo aplicado -> ${longo}/${ano}`); return; }
    console.log(`  ${conta.nome}: o periodo nao ficou ${longo}/${ano} (rodada ${rodada}), tentando de novo...`);
    await espera(800);
  }
  await dumpPaginaCompleta(page, `aluguel_seletor_mes_${limpo(conta.nome)}.html`);
  throw new Error(`o periodo do aluguel nao ficou ${longo}/${ano} (nao vou baixar arquivo do mes errado)`);
}

async function baixarAluguel(page, conta, opt) {
  const ano = opt.aluguelAno, mesIdx = opt.aluguelMesIdx;
  console.log(`  ${conta.nome}: Recebimentos > Debitos e ajustes (aluguel ${MESES_LONGO[mesIdx]}/${ano})...`);
  await clicar(page, ['Recebimentos', /recebimentos/i], { timeout: 20000 });
  await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
  await espera(1500);
  // Aba "Debitos e ajustes": <div id="RecebimentoDebitos"><button role=tab aria-selected=...>.
  // No teste, na 2a tentativa o clique nao pegou e o robo ficou na aba Pagos.
  // Entao clico e CONFIRO (aria-selected=true e o card do mes na tela), ate 3x.
  const abaAtiva = async () => (await page.locator('#RecebimentoDebitos button[aria-selected="true"]').count().catch(() => 0)) > 0
    && await page.locator('.month-picker-btn').first().isVisible({ timeout: 1500 }).catch(() => false);
  for (let t = 1; t <= 3 && !(await abaAtiva()); t++) {
    const aba = page.locator('#RecebimentoDebitos button[role="tab"]').first();
    if (await aba.count().catch(() => 0)) await aba.click({ timeout: 5000 }).catch(() => clicar(page, [/d[ée]bitos e ajustes/i], { timeout: 8000 }));
    else await clicar(page, [/d[ée]bitos e ajustes/i], { timeout: 12000 });
    await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
    await espera(1800);
  }
  if (!(await abaAtiva())) throw new Error('a aba "Debitos e ajustes" nao ficou ativa');

  // Tipo de ajuste: LE o valor selecionado; so mexe se NAO for Aluguel.
  const tipoSel = page.locator('[data-testid="simple-dropdown-select--text-selected"]').first();
  const tipo = (await tipoSel.innerText({ timeout: 4000 }).catch(() => '')).trim();
  if (/aluguel/i.test(tipo)) console.log(`  ${conta.nome}: tipo de ajuste ja e "${tipo}".`);
  else {
    console.log(`  ${conta.nome}: tipo de ajuste esta "${tipo || '?'}", trocando para Aluguel...`);
    try {
      await tipoSel.click({ timeout: 3000 }).catch(() => clicar(page, [/tipo de ajuste/i], { timeout: 3000 }));
      await espera(600);
      const item = page.locator('[data-testid="simple-dropdown-select--item-aluguel"]').first();
      if (await item.count().catch(() => 0)) await item.click({ timeout: 3000, force: true });
      else await clicar(page, [/^\s*aluguel\s*$/i], { timeout: 4000 });
      await espera(1000);
    } catch (e) { console.log(`  ${conta.nome}: nao consegui trocar o tipo de ajuste (${e.message}); sigo com "${tipo}".`); }
  }

  await definirMesAluguel(page, conta, ano, mesIdx);
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  await espera(2500);

  // Exportar (botao exato dessa tela; senao por texto) -> modal -> baixar()
  // clica "Gerar arquivo" e espera o download.
  const btnExp = page.locator('[data-testid="botao-exportar-alugueis-debitos"]').first();
  if (await btnExp.isVisible({ timeout: 3000 }).catch(() => false)) await btnExp.click({ timeout: 5000 });
  else await clicar(page, [/^\s*exportar\s*$/i, /exportar/i], { timeout: 25000 });
  await espera(1500);
  await lidarCaptcha(page, conta.nome);
  return baixar(page, conta, {
    titulo: `Aluguel de maquinas (${MESES_LONGO[mesIdx]}/${ano})`,
    arquivoBase: `aluguel_${limpo(conta.nome)}_${ano}${String(mesIdx + 1).padStart(2, '0')}`,
    etapas: [],
  });
}

async function processarConta(browser, conta, opt = {}) {
  const ctx = await browser.newContext({ acceptDownloads: true });
  const page = await ctx.newPage();
  const feitos = [];
  const periodoCustom = !!(opt.de && opt.ate);
  const sufixo = periodoCustom ? `_${opt.de.replace(/\//g, '')}-${opt.ate.replace(/\//g, '')}` : '';
  const quais = opt.quais || { vendas: true, antecip: false, receb: true };
  try {
    // LOGIN + CODIGO: passa pelo portao (uma loja por vez), pra nao cruzar os
    // codigos do e-mail. Depois de logada, solta o portao e segue em paralelo.
    await comPortaoLogin(async () => {
      await entrar(page, conta);
      await espera(1500); // deixa o fluxo do codigo assentar antes de liberar a proxima
    });

    // VENDAS — Relatorio DETALHADO. Periodo: custom (ex. agosto) ou 7 dias.
    if (quais.vendas) {
      await clicar(page, ['Vendas', /^vendas/i], { timeout: 20000 });
      await espera(1500);
      await clicar(page, [/relat[oó]rio de vendas/i], { timeout: 8000 }).catch(() => {});
      await espera(1500);
      if (periodoCustom) await definirPeriodo(page, conta, opt, 'vendas');
      feitos.push(await baixar(page, conta, {
        titulo: periodoCustom ? `Vendas detalhado (${opt.de} a ${opt.ate})` : 'Vendas detalhado (7 dias)',
        arquivoBase: `vendas_detalhado_${limpo(conta.nome)}${sufixo}`,
        etapas: [
          ...(periodoCustom ? [] : [{ textos: [/ltimos 7 dias/i], espera: 1500 }]),
          { textos: [/exportar relat[oó]rio|exportar/i], espera: 1500 },
          { textos: [/relat[oó]rio detalhado/i], espera: 800 },
        ],
      }));
    }

    // ANTECIPACAO — Relatorio DETALHADO (so esse). As vezes a pagina demora a
    // carregar; tenta de novo uma vez. Se nao vier, marca para refazer (o Vendas
    // ja esta salvo) — nao some sem avisar.
    let faltouAntecip = false;
    for (let tentativa = 1; quais.antecip && tentativa <= 2; tentativa++) {
      try {
        console.log(`  ${conta.nome}: abrindo a tela de antecipacao... (tentativa ${tentativa})`);
        await clicar(page, ['Antecipação', /antecipa/i], { timeout: 15000 });
        await espera(2000);
        await clicar(page, [/relat[oó]rio de antecipa/i], { timeout: 12000 });
        await espera(1800);
        /* periodo: mesmo do vendas (datas) quando --de/--ate; senao, Ultimos 7 dias.
           A tela de antecipacao pode ter o seletor DIFERENTE do vendas; se o periodo
           por datas nao for aceito, NAO trava — baixa em 7 dias e avisa. */
        if (periodoCustom) {
          try { await comTimeout(definirPeriodo(page, conta, opt, 'antecipacao'), 50000, 'definir periodo antecipacao'); }
          catch (e) {
            try {
              fs.mkdirSync(PASTA_ERROS, { recursive: true });
              await page.screenshot({ path: path.join(PASTA_ERROS, `antecipacao_periodo_${limpo(conta.nome)}_${hoje()}.png`), fullPage: true });
            } catch { /* */ }
            console.log(`  ${conta.nome}: a antecipacao NAO aceitou o periodo ${opt.de} a ${opt.ate} (${e.message}). NAO vou baixar com periodo errado — marcada para refazer.`);
            throw e; // joga pro catch de fora: nao baixa arquivo mislabeled; marca faltouAntecip
          }
        } else await clicar(page, [/ltimos 7 dias/i], { timeout: 8000 });
        await espera(1500);
        // antecipacao DETALHADO (so esse)
        feitos.push(await baixar(page, conta, {
          titulo: periodoCustom ? `Antecipacao detalhado (${opt.de} a ${opt.ate})` : 'Antecipacao detalhado (por arranjo)',
          arquivoBase: `antecipacao_detalhado_${limpo(conta.nome)}${sufixo}`,
          etapas: [
            { textos: [/exportar/i], espera: 1500 },
            { textos: [/relat[oó]rio detalhado/i], espera: 800 },
          ],
        }));
        faltouAntecip = false;
        break;
      } catch (e) {
        faltouAntecip = true;
        if (tentativa === 1) {
          console.log(`  ${conta.nome}: antecipacao nao veio completa, tentando de novo...`);
          await espera(1500);
        } else {
          console.log(`  ${conta.nome}: faltou algum relatorio de antecipacao — marcada para refazer.`);
        }
      }
    }

    // RECEBIMENTOS (aba Pagos) — Relatorio DETALHADO. Periodo: datas (custom) ou
    // "Essa Semana" (sem data). Mesmo calendario da antecipacao.
    let faltouReceb = false;
    let semReceb = false;
    for (let tentativa = 1; quais.receb && tentativa <= 2; tentativa++) {
      try {
        console.log(`  ${conta.nome}: abrindo Recebimentos...`);
        await clicar(page, ['Recebimentos', /recebimentos/i], { timeout: 20000 });
        await page.waitForLoadState('networkidle', { timeout: 6000 }).catch(() => {});
        await espera(1500);
        await clicar(page, [/^\s*pagos\s*$/i], { timeout: 6000 }).catch(() => {}); // aba Pagos (ja e o padrao)
        await espera(1200);
        if (periodoCustom) {
          await definirPeriodo(page, conta, opt, 'antecipacao'); // abre o calendario, digita as datas e confere
        } else {
          if (!(await abrirPeriodoAntecipacao(page))) throw new Error('nao abriu o calendario de recebimentos');
          await espera(400);
          await clicar(page, [/essa semana/i], { timeout: 6000 });
          await espera(500);
          await aplicarPeriodo(page);
        }
        await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
        await espera(2500); // deixa a lista/Exportar carregar com o periodo
        // NAO decidimos "vazio" pelo texto aqui: a mensagem "sem recebimentos"
        // aparecia na tela mesmo QUANDO HAVIA dado (e enquanto a lista carregava),
        // e o robo baixava vazio. Em vez disso TENTAMOS exportar direto — se tem
        // recebimento, o botao Exportar funciona e baixa. So no catch, se a
        // exportacao falhar E a tela mostrar "sem recebimentos", ai sim e vazio de
        // verdade (sem dado no periodo) e nao erro.
        feitos.push(await baixar(page, conta, {
          titulo: periodoCustom ? `Recebimentos pagos detalhado (${opt.de} a ${opt.ate})` : 'Recebimentos pagos detalhado (essa semana)',
          arquivoBase: `recebimentos_detalhado_${limpo(conta.nome)}${sufixo}`,
          etapas: [
            { textos: [/exportar/i], espera: 1500, timeout: 25000 },
            { textos: [/relat[oó]rio detalhado/i], espera: 800 },
          ],
        }));
        faltouReceb = false;
        break;
      } catch (e) {
        // A exportacao falhou: pode ser VAZIO de verdade (sem pagamento no
        // periodo, tela "sem recebimentos") ou falha real de carregamento. So
        // tratamos como vazio quando a mensagem esta mesmo visivel; nesse caso
        // guardamos um print pra conferir que nao havia dado.
        const vazio = await page.getByText(/sem recebimentos/i).first().isVisible({ timeout: 2000 }).catch(() => false);
        if (vazio) {
          try {
            fs.mkdirSync(PASTA_ERROS, { recursive: true });
            await page.screenshot({ path: path.join(PASTA_ERROS, `recebimentos_vazio_${limpo(conta.nome)}_${hoje()}.png`), fullPage: true });
          } catch { /* sem print */ }
          console.log(`  ${conta.nome}: sem recebimentos pagos no periodo — nada a baixar. (print em erros\\ pra conferir)`);
          semReceb = true; faltouReceb = false; break;
        }
        faltouReceb = true;
        if (tentativa === 1) { console.log(`  ${conta.nome}: recebimentos nao veio, tentando de novo... (${e.message})`); await espera(1500); }
        else { console.log(`  ${conta.nome}: faltou o recebimentos — marcado para refazer.`); }
      }
    }

    // ALUGUEL DE MAQUINAS (Recebimentos > Debitos e ajustes). So com --aluguel.
    // Periodo mensal. Duas tentativas; a cada falha tira print + salva o HTML em erros\\.
    let faltouAluguel = false;
    for (let tentativa = 1; quais.aluguel && tentativa <= 2; tentativa++) {
      try {
        feitos.push(await baixarAluguel(page, conta, opt));
        faltouAluguel = false;
        break;
      } catch (e) {
        faltouAluguel = true;
        // Print + HTML da tela NO MOMENTO do erro (o catch de fora nao roda, porque
        // a loja segue "ok"). E por esse print que a gente acerta os seletores.
        try {
          fs.mkdirSync(PASTA_ERROS, { recursive: true });
          await page.screenshot({ path: path.join(PASTA_ERROS, `aluguel_${limpo(conta.nome)}_${hoje()}_t${tentativa}.png`), fullPage: true });
          console.log(`  ${conta.nome}: print do aluguel em erros\\aluguel_${limpo(conta.nome)}_${hoje()}_t${tentativa}.png`);
        } catch { /* sem print */ }
        await dumpPaginaCompleta(page, `aluguel_pagina_completa_${limpo(conta.nome)}_t${tentativa}.html`);
        if (tentativa === 1) { console.log(`  ${conta.nome}: aluguel nao veio, tentando de novo... (${e.message})`); await espera(1500); }
        else { console.log(`  ${conta.nome}: faltou o aluguel — marcado para refazer. (${e.message})`); }
      }
    }

    await ctx.close();
    const faltou = [faltouAntecip && 'antecipacao', faltouReceb && 'recebimentos', faltouAluguel && 'aluguel'].filter(Boolean);
    return { conta: conta.nome, ok: true, faltou, faltouAntecip: faltou.length > 0, arquivos: feitos };
  } catch (e) {
    // print da tela para entender o que travou
    try {
      fs.mkdirSync(PASTA_ERROS, { recursive: true });
      await page.screenshot({ path: path.join(PASTA_ERROS, `${limpo(conta.nome)}_${hoje()}.png`), fullPage: true });
    } catch { /* sem print */ }
    await ctx.close();
    const captcha = /CAPTCHA/i.test(e.message);
    return { conta: conta.nome, ok: false, captcha, erro: e.message, arquivos: feitos };
  }
}

/* -------- roda tudo -------- */
async function main() {
  let contas = carregarContas();
  /* Argumentos da linha de comando:
       --vendas / --antecipacao / --recebimentos   escolhe QUAIS relatorios baixar
         (pode combinar: "--vendas --recebimentos"). Sem nenhum, baixa VENDAS +
         RECEBIMENTOS (a antecipacao so com --antecipacao).
       --aluguel              aluguel de maquinas (Recebimentos > Debitos e ajustes).
                              Periodo MENSAL: use --mes 2026-12 (sem --mes, mes atual).
       --so-vendas            atalho para so vendas
       --mes 2026-08 (ou 08)  periodo = o mes inteiro (ex.: agosto)
       --de 01/08/2026 --ate 31/08/2026   periodo por datas
       --lotes N              quantas lojas em paralelo ao mesmo tempo (padrao 4).
                              O LOGIN continua 1 por vez (fila), pra nao cruzar o
                              codigo do e-mail; so os downloads e que correm juntos.
       nomes/logins soltos    roda SO essas lojas (ex.: 02 isa02)
     Sem nada: 7 dias, vendas + recebimentos detalhados, todas as lojas, 4 em paralelo. */
  const rawArgs = process.argv.slice(2);
  const opt = { de: null, ate: null, deISO: null, ateISO: null, quais: { vendas: false, antecip: false, receb: false, aluguel: false } };
  let escolheu = false;
  const filtro = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i].toLowerCase();
    if (a === '--vendas' || a === '--venda') { opt.quais.vendas = true; escolheu = true; }
    else if (a === '--so-vendas' || a === '--somente-vendas') { opt.quais.vendas = true; escolheu = true; }
    else if (a === '--antecipacao' || a === '--antecipação' || a === '--antecip' || a === '--antecipacoes') { opt.quais.antecip = true; escolheu = true; }
    else if (a === '--recebimentos' || a === '--recebimento' || a === '--receb') { opt.quais.receb = true; escolheu = true; }
    else if (a === '--aluguel' || a === '--alugueis' || a === '--aluguéis') { opt.quais.aluguel = true; escolheu = true; }
    else if (a === '--de') opt.de = rawArgs[++i];
    else if (a === '--ate' || a === '--até') opt.ate = rawArgs[++i];
    else if (a === '--mes' || a === '--mês') opt.mes = rawArgs[++i];
    else if (a === '--lotes' || a === '--lote' || a === '--paralelo') opt.lotes = parseInt(rawArgs[++i], 10) || null;
    else if (a.startsWith('--')) { /* flag desconhecida: ignora */ }
    else filtro.push(a);
  }
  // sem escolha explicita: vendas + recebimentos (padrao pedido em 29/12/2026)
  if (!escolheu) opt.quais = { vendas: true, antecip: false, receb: true };
  const dd = n => String(n).padStart(2, '0');
  if (opt.mes) {
    const m = String(opt.mes).match(/(\d{4})[-/.](\d{1,2})/) || String(opt.mes).match(/^(\d{1,2})$/);
    let ano, mes;
    if (m && m.length === 3) { ano = +m[1]; mes = +m[2]; } else if (m) { ano = new Date().getFullYear(); mes = +m[1]; }
    if (ano && mes >= 1 && mes <= 12) {
      let ultimo = new Date(ano, mes, 0).getDate();
      /* mes CORRENTE: o portal recusa data final no futuro ("Selecione um periodo
         entre ... e <hoje+2>"), entao a data final vira HOJE. */
      const h = new Date();
      if (ano === h.getFullYear() && mes === h.getMonth() + 1 && h.getDate() < ultimo) ultimo = h.getDate();
      opt.de = `${dd(1)}/${dd(mes)}/${ano}`; opt.ate = `${dd(ultimo)}/${dd(mes)}/${ano}`;
    }
  }
  /* versao ISO (AAAA-MM-DD) para preencher <input type=date> */
  const paraISO = (br) => { const p = String(br).match(/(\d{2})\/(\d{2})\/(\d{4})/); return p ? `${p[3]}-${p[2]}-${p[1]}` : null; };
  if (opt.de && opt.ate) { opt.deISO = paraISO(opt.de); opt.ateISO = paraISO(opt.ate); }

  /* Aluguel usa SELETOR DE MES (nao intervalo). O mes vem do --mes; senao do mes
     de --de; senao o mes corrente. Guardo ano + indice (0-11) pro seletor. */
  if (opt.quais.aluguel) {
    let am = null;
    if (opt.mes) {
      const mm = String(opt.mes).match(/(\d{4})[-/.](\d{1,2})/) || String(opt.mes).match(/^(\d{1,2})$/);
      if (mm && mm.length === 3) am = { ano: +mm[1], mes: +mm[2] };
      else if (mm) am = { ano: new Date().getFullYear(), mes: +mm[1] };
    }
    if (!am && opt.de) { const p = String(opt.de).match(/(\d{2})\/(\d{2})\/(\d{4})/); if (p) am = { ano: +p[3], mes: +p[2] }; }
    if (!am) { const d = new Date(); am = { ano: d.getFullYear(), mes: d.getMonth() + 1 }; }
    opt.aluguelAno = am.ano; opt.aluguelMesIdx = am.mes - 1;
  }

  if (filtro.length) {
    contas = contas.filter(c => filtro.includes(String(c.nome).toLowerCase())
                             || filtro.includes(String(c.login).toLowerCase()));
    if (!contas.length) { console.error(`\nNenhuma loja bateu com: ${filtro.join(', ')}\n`); process.exit(1); }
  }
  fs.mkdirSync(PASTA, { recursive: true });
  console.log(`\n=== Robo Sicredi ${VERSAO} ===`);
  console.log(`Modo: ${MODO} | Lojas: ${contas.length}`
    + (filtro.length ? ` (so: ${contas.map(c => c.nome).join(', ')})` : ''));
  const quaisNomes = [opt.quais.vendas && 'vendas', opt.quais.antecip && 'antecipacao', opt.quais.receb && 'recebimentos', opt.quais.aluguel && `aluguel (${MESES_LONGO[opt.aluguelMesIdx]}/${opt.aluguelAno})`].filter(Boolean).join(' + ');
  console.log(`Relatorios: ${quaisNomes} (detalhados)`
    + ` | Periodo: ${opt.de && opt.ate ? `${opt.de} a ${opt.ate}` : (opt.quais.receb ? 'Ultimos 7 dias / Essa Semana' : 'Ultimos 7 dias')}\n`);

  const browser = await chromium.launch({
    headless: MODO === 'ci',
    slowMo: MODO === 'local' ? 120 : 0,
  });

  // Quantas lojas em paralelo. O LOGIN de cada uma passa pelo portao (1 por vez),
  // entao NAO ha risco de cruzar o codigo do e-mail; o que corre junto sao os
  // downloads (a parte lenta). Regule com --lotes N; padrao 4.
  const LOTES = Math.max(1, Math.min(opt.lotes || 4, contas.length));
  console.log(`Paralelo: ate ${LOTES} loja(s) ao mesmo tempo (login em fila, 1 por vez).\n`);

  const fila = contas.slice();
  const resultados = [];
  const total = contas.length;
  const emAndamento = new Set(); // lojas rodando AGORA (o "lote" do momento)
  const lote = () => `rodando agora (${emAndamento.size}): ${[...emAndamento].join(', ') || '—'}`;
  async function trabalhador(n) {
    await espera(n * 900); // comeca escalonado, pra nao baterem todas no portao de uma vez
    while (fila.length) {
      const conta = fila.shift();
      if (!conta) break;
      if (!conta.login || !conta.senha) {
        resultados.push({ conta: conta.nome || '(sem nome)', ok: false, erro: 'faltou login ou senha' });
        continue;
      }
      emAndamento.add(conta.nome);
      console.log(`\n== ${conta.nome} == entrou  |  ${lote()}  |  na fila: ${fila.length}`);
      const r = await processarConta(browser, conta, opt);
      resultados.push(r);
      emAndamento.delete(conta.nome);
      const marca = !r.ok ? (r.captcha ? 'CAPTCHA' : 'FALHOU')
        : (r.faltou && r.faltou.length ? `FALTOU ${r.faltou.join('+')}` : 'OK');
      console.log(`-- ${conta.nome}: ${marca} (${resultados.length}/${total} prontas)  |  ${lote()}`);
    }
  }
  await Promise.all(Array.from({ length: LOTES }, (_, n) => trabalhador(n)));
  await browser.close();

  // resumo final
  const ok = resultados.filter(r => r.ok);                         // logou e terminou
  const completas = ok.filter(r => !(r.faltou && r.faltou.length)); // baixou TUDO que pediu
  const incompletas = ok.filter(r => r.faltou && r.faltou.length);  // logou, mas faltou relatorio
  const captcha = resultados.filter(r => !r.ok && r.captcha);
  const falhou = resultados.filter(r => !r.ok && !r.captcha);
  console.log('\n=================== RESUMO ===================');
  console.log(`Baixaram tudo certo: ${completas.length} de ${resultados.length}`);
  if (incompletas.length) {
    // agrupa por relatorio que faltou: "Faltou aluguel (rode de novo so essas): 04"
    const porRel = {};
    for (const r of incompletas) for (const f of r.faltou) (porRel[f] = porRel[f] || []).push(r.conta);
    for (const [rel, lojas] of Object.entries(porRel)) console.log(`Faltou ${rel} (rode de novo so essas): ${lojas.join(', ')}`);
  }
  if (captcha.length) console.log(`Faltaram (CAPTCHA, complete voce): ${captcha.map(r => r.conta).join(', ')}`);
  if (falhou.length) falhou.forEach(r => console.log(`Erro em ${r.conta}: ${r.erro}`));
  console.log('=============================================\n');

  fs.writeFileSync(path.join(PASTA, '_ultima-execucao.json'),
    JSON.stringify({ quando: new Date().toISOString(), modo: MODO, resultados }, null, 2));

  // no GitHub, falha o passo so se NINGUEM baixou (para aparecer o aviso)
  if (MODO === 'ci' && ok.length === 0) process.exit(1);
}

main().catch(e => { console.error('\nParou:', e.message, '\n'); process.exit(1); });
