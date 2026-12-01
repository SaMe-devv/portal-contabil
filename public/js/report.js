// Relatório (cliente, resumo do mês, notas, ranking, gráfico e download dos XMLs). Usado por ADM e CLIENTE.
import { api } from './api.js';
import { sendNotes } from './envio.js';
import { readFiles, summarizeIgnored } from './parser.js';
import { $, $$, esc, brl, compact, int, percent, fmtDate, fmtDateTime, fmtDoc, icon } from './util.js';

const FILTER_IDS = ['op', 'tipo', 'sit', 'de', 'ate', 'uf', 'min', 'max', 'q'];
const OPS = { entrada: 'Entrada', saida: 'Saída' };
const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

// Textos que mudam conforme a operação escolhida.
const TEXTS = {
  entrada: {
    main: 'Relatório de entradas e compras', notes: 'Notas fiscais de entrada', rank: 'Maiores fornecedores',
    chart: 'Compras dia a dia', doc: 'CNPJ do emitente', nome: 'Emitente', party: 'Fornecedor',
  },
  saida: {
    main: 'Relatório de saídas e vendas', notes: 'Notas fiscais de saída', rank: 'Maiores clientes',
    chart: 'Vendas dia a dia', doc: 'CNPJ/CPF do destinatário', nome: 'Destinatário', party: 'Cliente',
  },
  todas: {
    main: 'Relatório de entradas e saídas', notes: 'Notas fiscais', rank: 'Maiores fornecedores e clientes',
    chart: 'Movimento dia a dia', doc: 'CNPJ/CPF', nome: 'Nome', party: 'Fornecedor ou cliente',
  },
};

// A "contraparte" é quem está do outro lado da nota: o emitente nas entradas e o destinatário nas saídas.
const counterparty = (n) => (n.op === 'entrada'
  ? { doc: n.eCnpj, nome: n.eNome, uf: n.eUF }
  : { doc: n.dCnpj, nome: n.dNome || 'Consumidor não identificado', uf: n.dUF });

const clock = (ms) => new Date(Number(ms)).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function saveBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}

const monthLabel = (m) => `${MONTHS[Number(m.slice(5)) - 1]} de ${m.slice(0, 4)}`;

// Descompacta o XML (gzip em base64) no navegador.
async function gunzip(b64) {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

export async function mountReport(root, { clientId = null } = {}) {
  root.innerHTML = await (await fetch('partials/report.html')).text();
  const el = (id) => $(`#${id}`, root);
  let profile = null;
  let notes = [];
  let sync = null;
  let since = null; // notas incluídas depois do último acesso do cliente aparecem como "nova"
  let onlyNew = false;
  const isNew = (n) => since && Number(n.criado) > since;
  const extra = clientId ? { client: clientId } : {};
  const say = (target, text, kind = 'info') => {
    el(target).textContent = text;
    el(target).className = `aviso noprint ${kind}`;
    el(target).hidden = !text;
  };

  function filteredNotes() {
    const op = el('op').value;
    const tipo = el('tipo').value;
    const sit = el('sit').value;
    const from = el('de').value;
    const to = el('ate').value;
    const uf = el('uf').value;
    const min = parseFloat(el('min').value);
    const max = parseFloat(el('max').value);
    const query = el('q').value.toLowerCase().trim();
    const queryDoc = query.toUpperCase().replace(/[^0-9A-Z]/g, '') || '§';
    const queryNum = query.replace(/\D/g, '');

    return notes.filter((n) => {
      const p = counterparty(n);
      return (op === 'todas' || n.op === op) && (!tipo || n.tipo === tipo)
        && (!sit || (sit === 'validas' ? n.situacao === 'autorizada' : n.situacao === sit))
        && (!from || n.date >= from) && (!to || n.date <= to) && (!uf || p.uf === uf)
        && (Number.isNaN(min) || n.val >= min) && (Number.isNaN(max) || n.val <= max)
        && (!onlyNew || isNew(n))
        && (!query || p.nome.toLowerCase().includes(query) || String(p.doc).includes(queryDoc)
          || (queryNum && (String(n.nf) === queryNum.replace(/^0+/, '') || (queryNum.length >= 8 && n.chave.includes(queryNum)))));
    });
  }

  function drawProfile() {
    const p = profile;
    el('rNome').textContent = p.nome;
    el('rDoc').textContent = fmtDoc(p.doc);
    const address = [p.lgr, p.nro, p.cpl].filter(Boolean).join(', ');
    const fields = [
      ['Inscrição estadual', p.ie],
      ['Endereço', [address, p.bairro].filter(Boolean).join(' – ')],
      ['Município/UF', [p.mun, p.uf].filter(Boolean).join(' / ')],
      ['CEP', p.cep ? p.cep.replace(/(\d{5})(\d{3})/, '$1-$2') : ''],
      ['Telefone', p.fone],
    ];
    const visible = fields.filter(([, value]) => value);
    el('dest').hidden = !visible.length;
    el('dest').innerHTML = visible.map(([label, value]) => `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join('');

    const info = el('sincInfo').querySelector('span');
    if (sync?.canSearch && sync.lastRun) info.textContent = `Notas buscadas na SEFAZ às 6h e às 18h. Última busca: ${fmtDateTime(sync.lastRun)}.`;
    else if (sync?.canSearch) info.textContent = 'Notas buscadas na SEFAZ às 6h e às 18h.';
    else info.textContent = 'Notas enviadas pelo escritório.';
    drawSearchButton();
  }

  // Botão "Buscar notas agora": a SEFAZ aceita uma busca por hora por CNPJ.
  let searchTimer = null;
  function drawSearchButton() {
    const button = el('buscarAgora');
    const line = el('buscaInfo');
    clearTimeout(searchTimer);
    button.hidden = !sync?.canSearch;
    line.hidden = !sync?.canSearch;
    if (!sync?.canSearch) return;
    const wait = Number(sync.nextAt) - Date.now();
    button.disabled = wait > 0;
    button.lastElementChild.textContent = wait > 0 ? `Nova busca às ${clock(sync.nextAt)}` : 'Buscar notas agora';
    line.textContent = wait > 0
      ? `A SEFAZ aceita uma busca por hora. Precisa de uma nota antes disso? Use "Buscar pela chave de acesso", logo abaixo.`
      : 'Busque se uma nota acabou de ser emitida e ainda não aparece aqui.';
    if (wait > 0) searchTimer = setTimeout(drawSearchButton, Math.min(wait + 1000, 2 ** 31 - 1));
  }

  function drawNew() {
    const count = since ? notes.filter(isNew).length : 0;
    el('novasBox').hidden = !count;
    if (!count) {
      onlyNew = false;
      return;
    }
    el('novasTxt').textContent = `${count} nota(s) nova(s) desde o seu último acesso, em ${fmtDateTime(since)}.`;
    el('soNovas').setAttribute('aria-pressed', String(onlyNew));
    el('soNovas').textContent = onlyNew ? 'Ver todas' : 'Ver só as novas';
  }

  function drawTitles(text) {
    el('tMain').textContent = text.main;
    el('tNotes').textContent = text.notes;
    el('tRank').textContent = text.rank;
    el('tChart').textContent = text.chart;
    el('thDoc').textContent = text.doc;
    el('thNome').textContent = text.nome;
    el('thRankNome').textContent = text.party;
  }

  const xmlCell = (n) => (n.xml === 1 ? '<span class="xml-ok">Completo</span>'
    : n.xml === 0 ? '<span class="xml-res" title="A SEFAZ entregou só o resumo desta nota">Resumo</span>' : '<span class="xml-res">—</span>');

  const rowActions = (n) => {
    const out = [];
    if (n.xml >= 0) out.push(`<button class="btn-linha" type="button" data-xml="${esc(n.chave)}" aria-label="Baixar XML da nota ${esc(n.nf)}">${icon('i-download')}XML</button>`);
    if (n.xml === 0 && n.situacao === 'autorizada' && n.tipo === 'NF-e' && sync?.canSearch) {
      out.push(`<button class="btn-linha destaque" type="button" data-ciencia="${esc(n.chave)}" title="A SEFAZ entregou só o resumo. Clique para registrar a ciência e baixar o XML completo.">Liberar XML</button>`);
    }
    return out.join('');
  };

  function drawTable(rows, total) {
    el('rows').innerHTML = rows.length
      ? rows.map((n) => {
        const p = counterparty(n);
        const canc = n.situacao === 'cancelada';
        return `
          <tr class="${canc ? 'cancelada' : ''}${isNew(n) ? ' nova' : ''}">
            <td>${fmtDate(n.date)}</td>
            <td>${esc(n.nf)}${canc ? ' <span class="selo off">Cancelada</span>' : ''}${isNew(n) ? ' <span class="selo ok">Nova</span>' : ''}</td>
            <td>${esc(n.tipo)}</td>
            <td>${OPS[n.op]}</td>
            <td>${esc(fmtDoc(p.doc))}</td>
            <td class="nome">${esc(p.nome)}</td>
            <td>${esc(p.uf)}</td>
            <td class="num">${brl.format(n.val)}</td>
            <td class="noprint">${xmlCell(n)}</td>
            <td class="noprint"><div class="linha-acoes">${rowActions(n)}</div></td>
          </tr>`;
      }).join('')
      : `<tr><td colspan="10" class="vazio">${notes.length ? 'Nenhuma nota com esses filtros. Experimente “Tudo” no período ou “Limpar filtros”.' : 'Ainda não há notas para esta empresa. Se você já tem notas, use “Buscar pela chave de acesso” ou “Enviar XMLs”.'}</td></tr>`;
    el('foot').innerHTML = rows.length ? `<tr><td colspan="7">${int.format(rows.length)} nota(s)</td><td class="num">${brl.format(total)}</td><td class="noprint" colspan="2"></td></tr>` : '';
    el('notesCap').textContent = rows.length ? `${int.format(rows.length)} nota(s), total de ${brl.format(total)}.` : '';
  }

  function drawRanking(rows, total) {
    const byParty = new Map();
    for (const n of rows) {
      if (n.situacao === 'cancelada') continue;
      const p = counterparty(n);
      const key = p.doc || p.nome;
      const item = byParty.get(key) || { ...p, qtd: 0, total: 0 };
      item.qtd += 1;
      item.total += n.val;
      byParty.set(key, item);
    }
    const ranking = [...byParty.values()].sort((a, b) => b.total - a.total || b.qtd - a.qtd);
    const top = ranking[0]?.total || 1;

    el('rank').innerHTML = ranking.length
      ? ranking.map((s, i) => `
          <tr>
            <td class="num">${i + 1}</td>
            <td class="nome">${esc(s.nome)}</td>
            <td>${esc(fmtDoc(s.doc))}</td>
            <td>${esc(s.uf)}</td>
            <td class="num">${s.qtd}</td>
            <td class="num">${brl.format(s.total)}</td>
            <td><div class="part"><i data-w="${((s.total / top) * 100).toFixed(1)}"></i><span>${percent(total ? (s.total / total) * 100 : 0)}</span></div></td>
          </tr>`).join('')
      : '<tr><td colspan="7" class="vazio">Sem dados para o ranking.</td></tr>';
    // Larguras via CSSOM (permitido pela política de segurança, ao contrário de style="" no HTML).
    root.querySelectorAll('.part i').forEach((bar) => { bar.style.width = `${Math.max(Number(bar.dataset.w), 1) * 1.2}px`; });
  }

  function months() {
    return [...new Set(notes.map((n) => n.date.slice(0, 7)).filter(Boolean))].sort();
  }

  function drawSummary(month) {
    const inMonth = notes.filter((n) => n.date.startsWith(month));
    const valid = inMonth.filter((n) => n.situacao === 'autorizada');
    const sum = (op) => valid.filter((n) => n.op === op).reduce((s, n) => s + n.val, 0);
    const count = (op) => valid.filter((n) => n.op === op).length;
    const canceled = inMonth.filter((n) => n.situacao === 'cancelada').length;
    const items = [
      ['i-receipt', 'Compras', `${count('entrada')} nota(s) de entrada`, brl.format(sum('entrada')), false],
      ['i-chart', 'Vendas', `${count('saida')} nota(s) de saída`, brl.format(sum('saida')), false],
      ['i-doc', 'Canceladas', 'Fora dos totais', String(canceled), canceled > 0],
    ];
    el('resumo').innerHTML = month
      ? items.map(([ic, title, sub, value, hi]) => `
        <li><span class="ic-box">${icon(ic)}</span><div><strong>${title}</strong><small>${sub}</small></div>
        <span class="valor${hi ? ' destaque' : ''}">${value}</span></li>`).join('')
      : '<li><span class="ic-box">' + icon('i-doc') + '</span><div><strong>Sem notas ainda</strong><small>Assim que chegarem, o resumo aparece aqui.</small></div><span></span></li>';
  }

  function drawChart(rows, month) {
    if (!month) {
      el('chart').innerHTML = '<p class="vazio">Sem dados para o gráfico.</p>';
      el('chcap').textContent = '';
      return;
    }
    const daysInMonth = new Date(+month.slice(0, 4), +month.slice(5), 0).getDate();
    const perDay = Array(daysInMonth).fill(0);
    rows.filter((n) => n.date.startsWith(month) && n.situacao !== 'cancelada').forEach((n) => { perDay[+n.date.slice(8, 10) - 1] += n.val; });

    let running = 0;
    const cumulative = perDay.map((v) => (running += v));
    const total = running;
    const peak = Math.max(...perDay) || 1;

    const W = 900, H = 300, L = 62, R = 62, T = 14, B = 28;
    const plotW = W - L - R, plotH = H - T - B, slot = plotW / daysInMonth, baseline = T + plotH;

    let svg = `<svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Valor por dia e acumulado em ${monthLabel(month)}">`;
    for (let i = 0; i <= 4; i += 1) {
      const y = T + (plotH * i) / 4;
      svg += `<line class="gl" x1="${L}" x2="${W - R}" y1="${y}" y2="${y}"/>`
        + `<text x="${L - 6}" y="${y + 4}" text-anchor="end" fill="currentColor">${compact.format(peak * (1 - i / 4))}</text>`
        + `<text x="${W - R + 6}" y="${y + 4}" fill="currentColor">${compact.format(total * (1 - i / 4))}</text>`;
    }
    perDay.forEach((v, i) => {
      const x = L + i * slot;
      const h = (v / peak) * plotH;
      const day = String(i + 1).padStart(2, '0');
      svg += `<rect class="bb" rx="2" x="${x + slot * 0.18}" y="${baseline - h}" width="${slot * 0.64}" height="${h}">`
        + `<title>${day}/${month.slice(5)}: ${brl.format(v)}</title></rect>`
        + `<text x="${x + slot / 2}" y="${H - 10}" text-anchor="middle" fill="currentColor" font-size="10">${i + 1}</text>`;
    });
    const points = cumulative
      .map((v, i) => `${L + i * slot + slot / 2},${baseline - (total ? v / total : 0) * plotH}`)
      .join(' ');
    svg += `<polyline class="ln" points="${points}"/></svg>`;

    el('chart').innerHTML = svg;
    el('chcap').textContent = `${monthLabel(month)[0].toUpperCase()}${monthLabel(month).slice(1)}: ${brl.format(total)} nas notas filtradas. Eixo esquerdo: valor do dia; eixo direito: acumulado.`;
  }

  function draw() {
    const rows = filteredNotes();
    const total = rows.filter((n) => n.situacao !== 'cancelada').reduce((sum, n) => sum + n.val, 0);
    const month = el('mes').value;
    drawTitles(TEXTS[el('op').value]);
    drawNew();
    drawTable(rows, total);
    drawRanking(rows, total);
    drawSummary(month);
    drawChart(rows, month);
  }

  // Baixa os XMLs das notas filtradas num único .zip.
  async function downloadXmls() {
    const msg = el('xmlMsg');
    const button = el('baixarXml');
    const rows = filteredNotes().filter((n) => n.xml >= 0);
    if (!rows.length) {
      msg.textContent = 'Nenhuma nota filtrada tem XML guardado.';
      msg.hidden = false;
      return;
    }
    if (!window.JSZip || !window.DecompressionStream) {
      msg.textContent = 'Seu navegador não permite gerar o .zip. Atualize o navegador e tente de novo.';
      msg.hidden = false;
      return;
    }
    button.disabled = true;
    const zip = new window.JSZip();
    try {
      const keys = rows.map((n) => n.chave);
      for (let i = 0; i < keys.length; i += 300) {
        msg.textContent = `Preparando ${Math.min(i + 300, keys.length)} de ${keys.length} XMLs…`;
        msg.hidden = false;
        const { xmls } = await api('/api/xmls', {
          method: 'POST',
          body: { client: clientId, chaves: keys.slice(i, i + 300), first: i === 0, total: keys.length },
        });
        for (const x of xmls) zip.file(`${x.chave}${x.full ? '' : '-resumo'}.xml`, await gunzip(x.gz));
      }
      const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `XMLs-${String(profile.doc)}-${new Date().toISOString().slice(0, 10)}.zip`;
      document.body.append(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
      const resumos = rows.filter((n) => n.xml === 0).length;
      msg.textContent = `${keys.length} XML(s) baixado(s).${resumos ? ` ${resumos} são resumos: a SEFAZ libera o XML completo depois da ciência da operação.` : ''}`;
    } catch (error) {
      msg.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  }

  // Planilha (CSV para Excel, com ; e vírgula decimal) das notas filtradas.
  function exportCsv() {
    const rows = filteredNotes();
    if (!rows.length) {
      say('xmlMsg', 'Nenhuma nota com os filtros atuais.');
      return;
    }
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const head = ['Emissão', 'Número', 'Tipo', 'Operação', 'Situação', 'CNPJ/CPF', 'Nome', 'UF', 'Valor', 'Chave de acesso'];
    const lines = rows.map((n) => {
      const p = counterparty(n);
      return [fmtDate(n.date), n.nf, n.tipo, OPS[n.op], n.situacao, fmtDoc(p.doc), p.nome, p.uf,
        n.val.toFixed(2).replace('.', ','), `${n.chave}`].map(cell).join(';');
    });
    const csv = `\ufeff${head.map(cell).join(';')}\r\n${lines.join('\r\n')}`;
    saveBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `notas-${profile.doc}-${isoDay(new Date())}.csv`);
    say('xmlMsg', `Planilha com ${rows.length} nota(s) gerada. Abra no Excel ou no Google Planilhas.`, 'ok');
  }

  async function downloadOne(button) {
    const chave = button.dataset.xml;
    button.disabled = true;
    try {
      const { xmls } = await api('/api/xmls', { method: 'POST', body: { ...extra, chaves: [chave], first: true, total: 1 } });
      if (!xmls.length) throw new Error('XML não encontrado.');
      saveBlob(new Blob([await gunzip(xmls[0].gz)], { type: 'application/xml' }), `${chave}${xmls[0].full ? '' : '-resumo'}.xml`);
    } catch (error) {
      say('xmlMsg', error.message, 'erro');
    } finally {
      button.disabled = false;
    }
  }

  async function releaseFull(button) {
    if (!window.confirm('Liberar o XML completo registra na SEFAZ a "ciência da operação": a sua empresa informa que tomou conhecimento desta nota. Isso não aceita nem recusa a compra. Continuar?')) return;
    button.disabled = true;
    button.textContent = 'Liberando…';
    const r = await api('/api/notes/ciencia', { method: 'POST', body: { ...extra, chave: button.dataset.ciencia } }).catch((e) => ({ ok: false, message: e.message }));
    say('xmlMsg', r.message, r.ok ? 'ok' : 'erro');
    if (r.ok) await refresh();
    else {
      button.disabled = false;
      button.textContent = 'Liberar XML';
    }
  }

  async function searchNow() {
    const button = el('buscarAgora');
    button.disabled = true;
    button.lastElementChild.textContent = 'Buscando na SEFAZ…';
    say('xmlMsg', 'Consultando a SEFAZ. Isso pode levar até 1 minuto.');
    const r = await api('/api/sync', { method: 'POST', body: extra }).catch((e) => ({ ok: false, message: e.message }));
    if (r.nextAt) sync = { ...sync, nextAt: r.nextAt };
    await refresh();
    say('xmlMsg', r.message, r.ok ? (r.novas ? 'ok' : 'info') : 'alerta');
    if (r.novas && !el('xmlMsg').hidden) el('rows').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function lookup(event) {
    event.preventDefault();
    const input = el('chaveIn');
    const chave = input.value.replace(/\D/g, '');
    if (chave.length !== 44) {
      say('acharMsg', `A chave de acesso tem 44 números. Você digitou ${chave.length}.`, 'erro');
      input.focus();
      return;
    }
    const button = el('formChave').querySelector('button');
    button.disabled = true;
    say('acharMsg', 'Procurando a nota na SEFAZ…');
    const r = await api('/api/notes/chave', { method: 'POST', body: { ...extra, chave } }).catch((e) => ({ ok: false, message: e.message }));
    button.disabled = false;
    if (r.ok) {
      input.value = '';
      await refresh();
      showOnly(chave);
    }
    say('acharMsg', r.message, r.ok ? 'ok' : 'erro');
  }

  // Mostra na tabela só a nota informada (limpando os outros filtros).
  function showOnly(chave) {
    const note = notes.find((n) => n.chave === chave);
    if (!note) return;
    FILTER_IDS.forEach((id) => { el(id).value = id === 'sit' ? '' : id === 'op' ? note.op : ''; });
    el('q').value = chave;
    draw();
    el('notesCap').textContent = 'Mostrando só a nota buscada. Clique em “Limpar filtros” para ver todas.';
    el('rows').scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  async function uploadXmls(event) {
    const files = [...event.target.files];
    event.target.value = '';
    if (!files.length) return;
    say('acharMsg', 'Lendo arquivos…');
    try {
      const { notes: parsed, ignored } = await readFiles(files);
      if (!parsed.length) {
        say('acharMsg', `Nenhuma nota fiscal encontrada nos arquivos. ${summarizeIgnored(ignored).join('. ')}`.trim(), 'erro');
        return;
      }
      const t = await sendNotes('/api/notes', extra, parsed, (i, n) => say('acharMsg', `Enviando ${i} de ${n} notas…`));
      const parts = [`${t.novas} nota(s) incluída(s)`];
      if (t.repetidas) parts.push(`${t.repetidas} já estavam no portal`);
      if (t.outros) parts.push(`${t.outros} não são da sua empresa e foram ignoradas`);
      if (t.invalidas) parts.push(`${t.invalidas} com dados incompletos`);
      const ign = summarizeIgnored(ignored);
      await refresh();
      say('acharMsg', `${parts.join(', ')}.${ign.length ? ` ${ign.join('. ')}.` : ''}`, t.novas ? 'ok' : 'alerta');
    } catch (error) {
      say('acharMsg', error.message, 'erro');
    }
  }

  function setPeriod(kind) {
    const today = new Date();
    let from = '';
    let to = '';
    if (kind === 'mes') from = isoDay(new Date(today.getFullYear(), today.getMonth(), 1));
    if (kind === 'anterior') {
      from = isoDay(new Date(today.getFullYear(), today.getMonth() - 1, 1));
      to = isoDay(new Date(today.getFullYear(), today.getMonth(), 0));
    }
    if (kind === '90') from = isoDay(new Date(today.getTime() - 90 * 864e5));
    if (kind === 'ano') from = `${today.getFullYear()}-01-01`;
    el('de').value = from;
    el('ate').value = to;
    $$('.chip', root).forEach((c) => c.setAttribute('aria-pressed', String(c.dataset.per === kind)));
    draw();
  }

  async function refresh() {
    const data = await api(`/api/report${clientId ? `?client=${clientId}` : ''}`);
    render(data.profile, data.notes, data.sync, data.since, true);
  }

  FILTER_IDS.forEach((id) => el(id).addEventListener('input', draw));
  ['de', 'ate'].forEach((id) => el(id).addEventListener('input', () => $$('.chip', root).forEach((c) => c.setAttribute('aria-pressed', 'false'))));
  $$('.chip', root).forEach((c) => c.addEventListener('click', () => setPeriod(c.dataset.per)));
  el('soNovas').addEventListener('click', () => { onlyNew = !onlyNew; draw(); });
  el('buscarAgora').addEventListener('click', searchNow);
  el('formChave').addEventListener('submit', lookup);
  el('enviarXml').addEventListener('change', uploadXmls);
  el('planilha').addEventListener('click', exportCsv);
  el('rows').addEventListener('click', (event) => {
    const xml = event.target.closest('button[data-xml]');
    const ciencia = event.target.closest('button[data-ciencia]');
    if (xml) downloadOne(xml);
    if (ciencia) releaseFull(ciencia);
  });
  el('mes').addEventListener('change', draw);
  el('clear').addEventListener('click', () => {
    FILTER_IDS.filter((id) => id !== 'op').forEach((id) => { el(id).value = id === 'sit' ? 'validas' : ''; });
    draw();
  });
  el('print').addEventListener('click', () => window.print());
  el('baixarXml').addEventListener('click', downloadXmls);

  function render(newProfile, newNotes, newSync = null, newSince = null, keepFilters = false) {
    profile = newProfile;
    notes = newNotes;
    sync = newSync;
    since = newSince;

    // Abre em "Entradas" se houver; senão em "Saídas" (ex.: cliente que só emite NFC-e).
    if (!keepFilters) el('op').value = notes.some((n) => n.op === 'entrada') || !notes.length ? 'entrada' : 'saida';

    const ufs = [...new Set(notes.map((n) => counterparty(n).uf).filter(Boolean))].sort();
    const selected = el('uf').value;
    el('uf').innerHTML = `<option value="">Todas</option>${ufs.map((u) => `<option>${esc(u)}</option>`).join('')}`;
    if (ufs.includes(selected)) el('uf').value = selected;

    const list = months();
    const previous = el('mes').value;
    el('mes').innerHTML = list.slice().reverse().map((m) => `<option value="${m}">${monthLabel(m)}</option>`).join('');
    el('mes').value = list.includes(previous) ? previous : (list[list.length - 1] || '');
    el('mes').hidden = !list.length;

    drawProfile();
    draw();
  }

  return { render, refresh };
}
