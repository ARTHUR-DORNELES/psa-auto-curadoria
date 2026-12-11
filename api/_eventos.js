import { redis, hs, ownersToken, stageCuradoria } from './_lib.js';

/* ── Avisos ao proprietário + painel de eventos (Renato, 11/12/2026) ─────────────────────
 * Seis eventos das empresas da Auto Curadoria:
 *   fora_faixa       cliente pediu cotação de um palestrante acima da faixa (Essencial)
 *   disp_pedido      pedido de disponibilidade (cliente ou equipe PSA em nome dele)
 *   disp_retorno     palestrante respondeu a disponibilidade
 *   curadoria_nova   curadoria nova
 *   quero_contratar  cliente escolheu palestrante ("Quero contratar")
 *   fechamento       cliente finalizou a demanda depois de escolher palestrante(s)
 *
 * Cada evento vai para a lista `ac:painel:eventos` (aba Eventos, todo mundo da equipe vê tudo)
 * e, se a empresa tem proprietário no painel (ac:painel:donos), vira e-mail para ele: grava no
 * NEGÓCIO DA CURADORIA `ac_aviso_titulo`, `ac_aviso_texto`, `ac_aviso_proprietario` (usuário do
 * HubSpot) e `ac_aviso_em`; o fluxo 1939797412 (ramo "Aviso ao proprietário", reinscrição por
 * ac_aviso_em) manda a notificação interna para o usuário em ac_aviso_proprietario.
 * Nunca lança: aviso falhando não pode travar a ação do cliente. */
export const K_EVENTOS = 'ac:painel:eventos';
const K_DONOS = 'ac:painel:donos';
const APP_URL = process.env.APP_URL || 'https://lps.profissionaissa.com/auto-curadoria-briefing';
const HS_DEAL = 'https://app.hubspot.com/contacts/49656171/record/0-3/';
export const TIPOS_EVENTO = {   // ordem do funil (Renato, 11/12/2026)
  empresa_nova: 'Nova empresa',
  curadoria_nova: 'Nova curadoria',
  fora_faixa: 'Fora da faixa',
  disp_pedido: 'Pedido de disponibilidade',
  disp_retorno: 'Retorno de disponibilidade',
  quero_contratar: 'Quero contratar',
  fechamento: 'Fechamento',
  cancelada: 'Cancelada',
};

async function donoDaEmpresa(reg) {
  try {
    const chaves = [reg.assinaturaDealId, reg.documento].map((v) => String(v || '')).filter(Boolean);
    for (const k of chaves) { const d = await redis().hget(K_DONOS, k); if (d) return d; }
  } catch (e) {}
  return '';
}

// e-mail da equipe -> id do usuário no HubSpot (cache de 1 dia)
async function ownerIdDoEmail(email) {
  const k = `ac:owner-id:${email}`;
  try { const c = await redis().get(k); if (c) return c === '-' ? '' : c; } catch (e) {}
  let id = '';
  try {
    const r = await hs(`/crm/v3/owners/?email=${encodeURIComponent(email)}&limit=1`, 'GET', undefined, await ownersToken());
    id = String(r.results?.[0]?.id || '');
  } catch (e) { console.error('OWNER_ID_FALHOU', email, String(e.message || e).slice(0, 160)); return ''; }
  try { await redis().set(k, id || '-', 'EX', 60 * 60 * 24); } catch (e) {}
  return id;
}

// Testes fora (Renato, 11/12/2026: "não tem que aparecer testes aqui"). Empresa é teste se o nome é de
// teste, ou se TODA curadoria dela foi criada por e-mail da PSA ou de teste. Empresa real atendida pela
// equipe (Softville, COCAPEC...) tem autor do cliente e continua aparecendo.
const RE_EMAIL_TESTE = /(@(profissionaissa\.com(\.br)?|psa\.com(\.br)?|example\.com)$)|teste|\+e2e/i;
const RE_NOME_TESTE = /\btestes?\b|^p+s+a+\b/i;
const autorDe = (reg) => String(reg.usuario?.email || reg.briefing?.email || '').trim().toLowerCase();
export function ehTeste(empresa, autores) {
  if (RE_NOME_TESTE.test(String(empresa || ''))) return true;
  const lista = [...autores].filter(Boolean);
  return lista.length > 0 && lista.every((e) => RE_EMAIL_TESTE.test(e));
}
const nomeEmpresa = (reg) => String(reg.briefing?.empresa || reg.empresa || reg.usuario?.nome || reg.briefing?.nome || 'Empresa sem nome').trim();
const tema = (reg) => [reg.briefing?.macroTema, reg.briefing?.microTema].filter(Boolean).join(' · ').replace(/^\d+\.\s*/, '');

function montar(tipo, reg, d) {
  const emp = nomeEmpresa(reg);
  const nomes = (d.palestrantes || []).join(', ');
  const titulos = {
    fora_faixa: `Fora da faixa: ${emp} pediu cotação de ${nomes}`,
    disp_pedido: `Pedido de disponibilidade: ${emp} · ${nomes}`,
    disp_retorno: `Retorno de disponibilidade: ${d.resumo || nomes} · ${emp}`,
    curadoria_nova: `Nova curadoria: ${emp}${tema(reg) ? ` · ${tema(reg)}` : ''}`,
    quero_contratar: `Quero contratar: ${emp} escolheu ${nomes}`,
    fechamento: `Fechamento: ${emp} finalizou a demanda${nomes ? ` com ${nomes}` : ''}`,
    cancelada: `Cancelada: ${emp} cancelou a curadoria${tema(reg) ? ` · ${tema(reg)}` : ''}`,
  };
  return titulos[tipo] || `${TIPOS_EVENTO[tipo] || tipo}: ${emp}`;
}

/**
 * registrarEvento('disp_pedido', reg, { palestrantes, quem, curadoriaId, detalhe })
 * reg = registro da curadoria no Redis (precisa de hubspot.negocioId para o e-mail).
 */
export async function registrarEvento(tipo, reg = {}, d = {}) {
  try {
    if (!TIPOS_EVENTO[tipo]) return;
    const curadoriaId = d.curadoriaId || reg.id || '';
    const dealId = String(reg.hubspot?.negocioId || '');
    const dono = await donoDaEmpresa(reg);
    const titulo = montar(tipo, reg, d).slice(0, 250);
    const ev = {
      id: Math.random().toString(36).slice(2, 10), em: new Date().toISOString(), tipo, titulo,
      empresa: nomeEmpresa(reg), doc: reg.documento || '', dono, dealId, curadoriaId,
      palestrantes: (d.palestrantes || []).slice(0, 10), quem: d.quem || '', detalhe: String(d.detalhe || '').slice(0, 500),
      produto: reg.briefing?.produto || '', origem: reg.origem || '', autor: autorDe(reg),
    };
    await redis().lpush(K_EVENTOS, JSON.stringify(ev));
    await redis().ltrim(K_EVENTOS, 0, 2999);
    console.log('EVENTO_AC', tipo, ev.empresa, dono || '(sem proprietário)', dealId);
    if (!dono || !dealId || ehTeste(ev.empresa, [ev.autor])) return;
    const ownerId = await ownerIdDoEmail(dono);
    if (!ownerId) return;
    const texto = [
      titulo,
      ev.detalhe,
      ev.quem ? `Quem: ${ev.quem}` : '',
      reg.briefing?.data ? `Data do evento: ${reg.briefing.data.split('-').reverse().join('/')}` : (reg.briefing?.periodo ? `Período: ${reg.briefing.periodo}` : ''),
      curadoriaId ? `Curadoria: ${APP_URL}?id=${curadoriaId}` : '',
      `Negócio no HubSpot: ${HS_DEAL}${dealId}`,
      `Painel de eventos: ${APP_URL} (aba Eventos)`,
    ].filter(Boolean).join('\n');
    await hs(`/crm/v3/objects/deals/${dealId}`, 'PATCH', { properties: {
      ac_aviso_titulo: titulo, ac_aviso_texto: texto.slice(0, 4000), ac_aviso_proprietario: ownerId, ac_aviso_em: new Date().toISOString(),
    } });
  } catch (e) { console.error('EVENTO_AC_FALHOU', tipo, String(e.message || e).slice(0, 200)); }
}

// Histórico (Renato, 11/12/2026: "tem que aparecer de todas as empresas"): o que aconteceu ANTES
// da lista ao vivo existir sai dos registros de curadoria do Redis (90 dias): criação e as ações
// gravadas em reg.acoes. Retorno de disponibilidade e fechamento antigos não têm data guardada,
// então só entram a partir de agora. Cache de 5 min (varre todas as curadorias).
const INICIO_AO_VIVO = Date.parse('2026-12-11T15:00:00Z');
const RE_CUR = /^autocuradoria:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const K_HIST = 'ac:painel:eventos:hist';
const ACAO_TIPO = { disponibilidade: 'disp_pedido', cotacao: 'fora_faixa', escolher: 'quero_contratar' };
async function historico() {
  const r = redis();
  try { const c = await r.get(K_HIST); if (c) return JSON.parse(c); } catch (e) {}
  const donos = (await r.hgetall(K_DONOS).catch(() => null)) || {};
  const chaves = []; let cursor = '0';
  do { const [c, ks] = await r.scan(cursor, 'MATCH', 'autocuradoria:*', 'COUNT', 1000); cursor = c; for (const k of ks) if (RE_CUR.test(k)) chaves.push(k); } while (cursor !== '0');
  const out = []; const comPedido = []; const comNegocio = [];
  for (let i = 0; i < chaves.length; i += 200) {
    const vals = await r.mget(...chaves.slice(i, i + 200));
    for (const v of vals) {
      let reg; try { reg = JSON.parse(v || 'null'); } catch (e) { continue; }
      if (!reg || !reg.id) continue;
      const base = {
        empresa: nomeEmpresa(reg), doc: reg.documento || '', dono: donos[String(reg.assinaturaDealId || '')] || donos[String(reg.documento || '')] || '',
        dealId: String(reg.hubspot?.negocioId || ''), curadoriaId: reg.id, produto: reg.briefing?.produto || '', origem: reg.origem || '', historico: true, autor: autorDe(reg),
      };
      const ev = (tipo, em, d = {}) => {
        const t = Date.parse(em || ''); if (!t || t >= INICIO_AO_VIVO) return;
        out.push({ ...base, id: `h-${reg.id.slice(0, 8)}-${tipo}-${t}`, em: new Date(t).toISOString(), tipo, titulo: montar(tipo, reg, d).slice(0, 250), palestrantes: (d.palestrantes || []).slice(0, 10), quem: d.quem || '', detalhe: d.detalhe || '' });
      };
      ev('curadoria_nova', reg.criadoEm, { quem: reg.usuario?.email || '' });
      if ((reg.disponibilidade?.palestrantes || []).length && base.dealId) comPedido.push({ reg, base, ev });
      if (base.dealId) comNegocio.push({ reg, ev });
      for (const a of reg.acoes || []) {
        const tipo = ACAO_TIPO[a.acao]; if (!tipo) continue;
        const pal = a.palestrantes || (a.palestrante ? [a.palestrante] : []);
        ev(tipo, a.em, { palestrantes: pal, quem: a.pelaPSA ? `${a.pelaPSA} (equipe PSA)` : (reg.usuario?.email || ''), detalhe: a.datas ? `Datas: ${a.datas}` : '' });
      }
    }
  }
  try { await etapasAntigas(comNegocio); } catch (e) { console.error('HIST_ETAPAS_FALHOU', String(e.message || e).slice(0, 200)); }
  try { await retornosAntigos(comPedido); } catch (e) { console.error('HIST_RETORNOS_FALHOU', String(e.message || e).slice(0, 200)); }
  out.sort((a, b) => (a.em < b.em ? 1 : -1));
  try { await r.set(K_HIST, JSON.stringify(out), 'EX', 300); } catch (e) {}
  return out;
}

// Canceladas e fechamentos antigos: a etapa ATUAL do negócio da curadoria e quando entrou nela.
// "Negócio perdido" = cliente cancelou (arquivar); "Curadorias finalizadas" com palestrante escolhido = fechamento.
async function etapasAntigas(lista) {
  const [perdido, finalizada] = await Promise.all([stageCuradoria('perdido'), stageCuradoria('finalizada')]);
  if (!perdido && !finalizada) return;
  for (let i = 0; i < lista.length; i += 50) {
    const lote = lista.slice(i, i + 50);
    const resp = await hs('/crm/v3/objects/deals/batch/read', 'POST', {
      inputs: [...new Set(lote.map((x) => String(x.reg.hubspot.negocioId)))].map((id) => ({ id })), properties: ['dealstage'], propertiesWithHistory: ['dealstage'],
    });
    const porId = {}; for (const d of resp.results || []) porId[String(d.id)] = d;
    for (const { reg, ev } of lote) {
      const d = porId[String(reg.hubspot.negocioId)]; if (!d) continue;
      const atual = String(d.properties?.dealstage || '');
      const entrou = (d.propertiesWithHistory?.dealstage || []).filter((h) => String(h.value) === atual).map((h) => h.timestamp).sort().pop();
      if (!entrou) continue;
      const escolhidos = Object.keys(reg.escolhidos || {});
      if (atual === perdido) ev('cancelada', entrou, {});
      else if (atual === finalizada && escolhidos.length) ev('fechamento', entrou, { palestrantes: escolhidos });
    }
  }
}

// Retornos antigos: o histórico da propriedade respostas_disponibilidade do negócio diz QUANDO cada
// resposta chegou ({ <id_contato>: {d,v,o} } por versão). Só conta quem foi pedido nesta curadoria
// (casado pelo id_contato da indicação ou pelo nome), como o card do cliente faz.
const _norm = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const _st = (r) => { const d = String(r?.d || '').toLowerCase(); return d === 'disponivel' ? 'disponível' : d === 'indisponivel' ? 'indisponível' : 'respondeu'; };
async function retornosAntigos(lista) {
  for (let i = 0; i < lista.length; i += 50) {
    const lote = lista.slice(i, i + 50);
    const resp = await hs('/crm/v3/objects/deals/batch/read', 'POST', {
      inputs: [...new Set(lote.map((x) => x.base.dealId))].map((id) => ({ id })), properties: ['dealname'], propertiesWithHistory: ['respostas_disponibilidade'],
    });
    const hist = {};
    for (const d of resp.results || []) hist[String(d.id)] = d.propertiesWithHistory?.respostas_disponibilidade || [];
    for (const { reg, ev } of lote) {
      const pedidos = reg.disponibilidade.palestrantes;
      const inds = (reg.resultado?.indicacoes || []).filter((x) => pedidos.includes(x.nome));
      const porId = Object.fromEntries(inds.filter((x) => x.id_contato).map((x) => [String(x.id_contato), x.nome]));
      const versoes = [...(hist[String(reg.hubspot.negocioId)] || [])].sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1));
      let antes = {}; const pedidoEm = Date.parse(reg.disponibilidade.em || '') || 0;
      const nomeDoId = {};   // id sem casamento direto: tenta pelo nome do contato só uma vez (lote)
      for (const v of versoes) {
        let mapa; try { mapa = JSON.parse(v.value || '{}') || {}; } catch (e) { continue; }
        const novos = [];
        for (const [cid, r] of Object.entries(mapa)) {
          if (JSON.stringify(antes[cid] || null) === JSON.stringify(r)) continue;
          if (!String(r?.d || r?.o || '').trim()) continue;
          const nome = porId[cid] || nomeDoId[cid];
          if (nome) novos.push(`${nome}: ${_st(r)}`); else novos.push({ cid, r });
        }
        antes = mapa;
        const t = Date.parse(v.timestamp);
        if (!novos.length || (pedidoEm && t < pedidoEm - 60000)) continue;
        // ids que não bateram com a indicação: casa pelo nome do contato (caso Cristiano Machado)
        const soltos = novos.filter((x) => typeof x !== 'string');
        if (soltos.length) {
          try {
            const c = await hs('/crm/v3/objects/contacts/batch/read', 'POST', { inputs: soltos.map((x) => ({ id: x.cid })), properties: ['firstname', 'lastname'] });
            for (const ct of c.results || []) {
              const nm = _norm(`${ct.properties?.firstname || ''} ${ct.properties?.lastname || ''}`);
              const ind = inds.find((x) => _norm(x.nome) === nm);
              if (ind) nomeDoId[String(ct.id)] = ind.nome;
            }
          } catch (e) {}
        }
        const linhas = novos.map((x) => (typeof x === 'string' ? x : (nomeDoId[x.cid] ? `${nomeDoId[x.cid]}: ${_st(x.r)}` : ''))).filter(Boolean);
        if (!linhas.length) continue;
        ev('disp_retorno', v.timestamp, { palestrantes: linhas.map((l) => l.split(':')[0]), resumo: linhas.join(' · '), detalhe: linhas.join('\n') });
      }
    }
  }
}

// lista para o painel (equipe PSA): ao vivo + histórico de todas as empresas; filtros no navegador
export async function listarEventos(limite = 3000) {
  const vivo = ((await redis().lrange(K_EVENTOS, 0, Math.min(limite, 3000) - 1)) || [])
    .map((v) => { try { return JSON.parse(v); } catch (e) { return null; } }).filter(Boolean);
  let hist = [];
  try { hist = await historico(); } catch (e) { console.error('HISTORICO_EVENTOS_FALHOU', e.message); }
  // empresas novas: os avisos que a aba Empresas já guarda (compra, teste grátis, cadastro pela PSA)
  let novas = [];
  try {
    const donos = (await redis().hgetall(K_DONOS).catch(() => null)) || {};
    const nomePorDoc = {}; for (const e of [...vivo, ...hist]) if (e.doc && e.empresa && !nomePorDoc[e.doc]) nomePorDoc[e.doc] = e.empresa;
    const ORIG = { compra: 'Compra', teste: 'Teste grátis', painel: 'Cadastro pela equipe PSA' };
    novas = ((await redis().lrange('ac:painel:avisos', 0, 199)) || []).map((v) => { try { return JSON.parse(v); } catch (e) { return null; } }).filter(Boolean).map((a) => {
      const empresa = String(a.empresa || nomePorDoc[a.doc] || a.nome || a.email || 'Empresa sem nome').trim();
      return { id: `emp-${a.id}`, em: a.em, tipo: 'empresa_nova', titulo: `Nova empresa: ${empresa}`, empresa, doc: a.doc || '', dono: donos[String(a.dealId || '')] || donos[String(a.doc || '')] || '',
        dealId: String(a.dealId || ''), curadoriaId: '', palestrantes: [], quem: a.por || a.email || '', autor: String(a.email || '').toLowerCase(),
        detalhe: [ORIG[a.origem] || a.origem, a.nome && a.nome !== empresa ? `Contato: ${a.nome}` : '', a.email || ''].filter(Boolean).join(' · ') };
    });
  } catch (e) { console.error('EVENTOS_EMPRESAS_NOVAS', e.message); }
  const todos = [...vivo, ...hist, ...novas];
  const autores = new Map();   // doc (ou empresa) -> e-mails de quem criou curadoria
  const chaveEmp = (e) => e.doc || e.empresa;
  for (const e of todos) { const k = chaveEmp(e); if (!autores.has(k)) autores.set(k, new Set()); const a = e.autor || (String(e.quem || '').match(/[^\s,()]+@[^\s,()]+/) || [''])[0].toLowerCase(); if (a) autores.get(k).add(a); }
  const eventos = todos.filter((e) => !ehTeste(e.empresa, autores.get(chaveEmp(e)) || [])).sort((a, b) => (a.em < b.em ? 1 : -1));
  return { ok: true, eventos, tipos: TIPOS_EVENTO };
}

// Aviso de ACESSO ao proprietário da empresa (Márcio, 11/12/2026: o farmer precisa saber quando o cliente
// não acessa a plataforma, ou volta a acessar). Grava ac_aviso_* no NEGÓCIO DA ASSINATURA, e o mesmo fluxo
// 1939797412 manda a notificação. Nunca lança.
export async function avisarDonoDaEmpresa({ dealId, empresa, doc, titulo, linhas = [] }) {
  try {
    if (!dealId) return false;
    const dono = (await redis().hget(K_DONOS, String(dealId))) || (doc ? await redis().hget(K_DONOS, String(doc)) : '') || '';
    if (!dono || ehTeste(empresa, [])) { console.log('AVISO_ACESSO_SEM_DONO', empresa, dealId); return false; }
    const ownerId = await ownerIdDoEmail(dono);
    if (!ownerId) return false;
    const texto = [titulo, ...linhas, `Negócio no HubSpot: ${HS_DEAL}${dealId}`, `Painel: ${APP_URL} (aba Empresas)`].filter(Boolean).join('\n');
    await hs(`/crm/v3/objects/deals/${dealId}`, 'PATCH', { properties: {
      ac_aviso_titulo: titulo.slice(0, 250), ac_aviso_texto: texto.slice(0, 4000), ac_aviso_proprietario: ownerId, ac_aviso_em: new Date().toISOString(),
    } });
    console.log('AVISO_ACESSO', titulo, dono, dealId);
    return true;
  } catch (e) { console.error('AVISO_ACESSO_FALHOU', String(e.message || e).slice(0, 200)); return false; }
}

// id do usuário do HubSpot do proprietário da empresa (o da ferramenta). '' se não tem.
export async function ownerIdDaEmpresa(reg) {
  try { const dono = await donoDaEmpresa(reg); return dono ? await ownerIdDoEmail(dono) : ''; } catch (e) { return ''; }
}
