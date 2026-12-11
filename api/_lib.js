import Redis from 'ioredis';
import { MACRO } from './_enums.js';

// canoniza o macro tema pela lista oficial, casando pelo número ("19." -> "19. LIDERANÇA").
// Conserta mojibake gravado (ex.: "19. LIDERAN�A") sem depender do texto corrompido.
const _canonMacro = (v) => {
  const s = String(v || '').trim();
  const n = (s.match(/^\s*(\d+)\s*\./) || [])[1];
  if (n) { const hit = MACRO.find((m) => (String(m).match(/^\s*(\d+)\s*\./) || [])[1] === n); if (hit) return hit; }
  return s;
};

// R$ 197, 100% creditável no cachê. Escolhido para ficar ≤4% do cachê em todas as
// faixas onde está 80% do casting (cachê mediano R$ 6.186). Ainda não validado —
// ver scripts/preco-conversao.mjs e a instrumentação do funil.
export const PRECO_CENTAVOS = Number(process.env.PRECO_CENTAVOS || 19700);
export const CHECKOUT_URL = process.env.CHECKOUT_URL || '';

// Funil de Vendas B2B. Atenção: este funil remapeou os rótulos dos ids internos —
// `closedwon` aqui é "Proposta enviada" e `closedlost` é "Em negociação".
// A etapa de entrada é decisionmakerboughtin ("Reunião agendada / Qualificado").
const PIPELINE = 'default';
const STAGE_NOVO = 'decisionmakerboughtin';

// Pipeline "Auto Curadoria" (paywall). A compra pelo checkout cai em "Pago"; ao gerar
// a curadoria, o negócio vira "Utilizado" e não pode mais liberar acesso.
const PIPE_AUTOCURADORIA = '928503985';
const STAGE_PAGO = '1423408703';
const STAGE_UTILIZADO = '1423413584';

const HS = 'https://api.hubapi.com';

/* ── Produto: Auto Curadoria (completa) x Auto Curadoria Essencial ─────────────────────
 * Mesmo app, mesmo login, mesma pipeline. O que define o produto é o negócio "Pago" da
 * assinatura: `descricao_do_produto` (gravada pelo checkout) ou `auto_curadoria_produto` com "essencial", OU nome do negócio com
 * "essencial" (o checkout novo cria o negócio). Na Essencial, a curadoria só indica
 * palestrantes de PERMUTA ou com cachê até TETO_CACHE_ESSENCIAL: a ferramenta escreve o
 * marcador `TETO_CACHE: <valor> | PERMUTA_LIVRE` na observação e o n8n filtra o pool. */
export const PROP_PRODUTO = process.env.PROP_PRODUTO || 'auto_curadoria_produto';
// o checkout grava o nome do produto comprado aqui (hoje 'Auto curadoria'); 'essencial' no texto = Essencial
export const PROP_DESC_PRODUTO = process.env.PROP_DESC_PRODUTO || 'descricao_do_produto';
// 01/12/2026 (Renato): teto da Essencial subiu de 5 mil para 10 mil. Fixo no código (a env antiga
// TETO_CACHE_ESSENCIAL podia estar em 5000 na Vercel e seguraria o valor velho).
export const TETO_CACHE_ESSENCIAL = 10000;
export const NOME_PRODUTO = { completa: 'Auto Curadoria', essencial: 'Auto Curadoria Essencial' };
export function produtoDaAssinatura(a) {
  const p = (a && a.props) || {};
  // escolhido no painel de empresas (super admin): vale sobre o resto
  const fixo = String(p[PROP_PRODUTO] || '').toLowerCase();
  if (fixo === 'completa' || fixo === 'essencial') return fixo;
  return [p[PROP_PRODUTO], p[PROP_DESC_PRODUTO], p.dealname].some((v) => /essencial/i.test(String(v || '')))
    ? 'essencial' : 'completa';
}
// Produto da empresa (documento), com cache de 1h no Redis p/ não bater no HubSpot a cada
// leitura de sessão. As rotas que criam curadoria usam produtoDaAssinatura direto (sem cache).
const kProduto = (doc) => `ac:org:${doc}:produto`;
export async function produtoDaEmpresa(bruto) {
  // conta provisória da LP: o produto escolhido na capa do chat (Grátis = completa, Essencial); antiga = essencial
  if (/^lp-[a-z]{12,}$/.test(String(bruto || ''))) { try { const c = await redis().get(kProduto(bruto)); if (c === 'completa' || c === 'essencial') return c; } catch (e) {} return 'essencial'; }
  const doc = normalizaDocumento(bruto);
  if (!doc) return 'completa';
  try { const c = await redis().get(kProduto(doc.valor)); if (c) return c; } catch (e) {}
  let prod = 'completa';
  try { prod = produtoDaAssinatura(await assinaturaAtivaPorDocumento(bruto)); } catch (e) { return prod; }
  try { await redis().set(kProduto(doc.valor), prod, 'EX', 3600); } catch (e) {}
  return prod;
}
// marcador que o Prep Match (n8n) lê na observação
// (Márcio, 10/12/2026) a LP grátis pergunta quanto a pessoa pode investir: b.tetoCache (até o teto da Essencial)
const tetoDoBriefing = (b) => { const t = Math.round(Number(b && b.tetoCache) || 0); return t >= 1000 && t <= TETO_CACHE_ESSENCIAL ? t : TETO_CACHE_ESSENCIAL; };
export const marcadorProduto = (b) => (b && b.produto === 'essencial'
  ? `TETO_CACHE: ${tetoDoBriefing(b)} | MOSTRAR_CACHE` : '');

let _redis;
export function redis() {
  if (!_redis) _redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 3 });
  return _redis;
}

// ── Ajustes aprovados pela equipe (aba Melhorias, 07/12/2026) ──
// A IA só PROPÕE (api/_melhorias.js); o que foi aprovado e aplicado mora aqui, no Redis:
//   ac:config     hash chave -> número (só as chaves de CONFIG_EDITAVEL, dentro dos limites)
//   ac:ia:regras  hash persona ('marcio' | 'santiago') -> JSON [{id, texto, em, por}]
// Leitura com memória de 60s por instância: o chat não paga um GET a cada turno.
export const CONFIG_EDITAVEL = {
  teste_dias: { rotulo: 'Dias de acesso do teste da Essencial', padrao: () => Number(process.env.TESTE_DIAS || 60), min: 7, max: 120 },
  disp_pendente_dias: { rotulo: 'Dias até um pedido de disponibilidade sem resposta liberar a vaga', padrao: () => Number(process.env.DISP_PENDENTE_DIAS || 7), min: 2, max: 30 },
};
let _cfgMemo = { em: 0, v: {} }, _regrasMemo = { em: 0, v: {} };
export async function configAtual(forcar = false) {
  if (forcar || Date.now() - _cfgMemo.em > 60_000) {
    try { _cfgMemo = { em: Date.now(), v: (await redis().hgetall('ac:config')) || {} }; } catch (e) { _cfgMemo.em = Date.now(); }
  }
  const out = {};
  for (const [k, d] of Object.entries(CONFIG_EDITAVEL)) {
    const n = Number(_cfgMemo.v[k]);
    out[k] = Number.isFinite(n) && n >= d.min && n <= d.max ? n : d.padrao();
  }
  return out;
}
export async function cfgNum(k) { return (await configAtual())[k]; }
export async function regrasAprovadas(persona, forcar = false) {
  if (forcar || Date.now() - _regrasMemo.em > 60_000) {
    try { _regrasMemo = { em: Date.now(), v: (await redis().hgetall('ac:ia:regras')) || {} }; } catch (e) { _regrasMemo.em = Date.now(); }
  }
  try { const l = JSON.parse(_regrasMemo.v[persona] || '[]'); return Array.isArray(l) ? l : []; } catch (e) { return []; }
}

export const chave = id => `autocuradoria:${id}`;
// vínculo negócio -> id da curadoria, para o gate reencontrar a curadoria pelo CPF/CNPJ
// (sem depender de o cliente ter guardado o link). Mesma validade do registro: 90 dias.
export const chaveDeal = dealId => `autocuradoria:deal:${dealId}`;
// projeto = evento com vários palestrantes: agrupa 1 curadoria por macro tema (mesmo briefing).
export const chaveProjeto = pid => `autocuradoria:projeto:${pid}`;

// ── normalização ───────────────────────────────────────────────────────────
const semAcento = s => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();


/**
 * Rede de segurança: o prompt proíbe cifra e contagem, mas modelo escorrega.
 * Nada de valor em reais nem de contagem de contratos chega ao cliente.
 */
// Vocabulário de bastidor: como o nome entrou na lista é decisão comercial da PSA.
// "Permuta" entrega que não pagamos cachê àquele palestrante; "matriz" e "casting"
// expõem como a base é organizada. Nada disso é assunto do cliente.
const INTERNOS = /\b(permutas?|matriz(es)?|casting( pr[óo]prio)?|cota de permuta|banco interno)\b/gi;

export function semTermosInternos(texto) {
  return String(texto || '')
    .replace(/\b(indicad[oa]|selecionad[oa]|escolhid[oa])\s+(por|via|como|de)\s+(permutas?|matriz(es)?)\b/gi, 'indicado pela curadoria PSA')
    .replace(INTERNOS, 'nosso portfólio')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function semNumerosInternos(texto) {
  return String(texto || '')
    // o número não pode terminar em separador, senão o filtro come a pontuação da frase
    .replace(/R\$\s?\d[\d.]*(?:,\d+)?(?:\s?(?:mil|k|milh(?:ão|ões)))?/gi, 'valor sob proposta')
    // \w não cobre acento em JS: "contratações" quebrava o filtro por causa do "ç"
    // (QA Manu 09/12/2026) "3.000 palestras" virava "3.diversas palestras": o número inteiro (com milhar) sai, e o "mais de" junto
    .replace(/(?:\bmais de\s+)?(?<![\d.,])(?:\d{1,3}(?:\.\d{3})+|\d{2,})\+?\s+(contrata\p{L}*|eventos?|palestras?|fechad\p{L}*|deals?)/giu, (m, w) => { const d = /^(eventos?|fechados?|deals?)$/i.test(w) ? 'diversos' : 'diversas'; return (/^M/.test(m) ? d[0].toUpperCase() + d.slice(1) : d) + ' ' + w; })
    .replace(/(?:\bmais de\s+)?(?<![\d.,])\d{1,3}(?:\.\d{3})+\+?\s+(?=pessoas|participantes)/giu, 'milhares de ')
    .replace(/(?:\bmais de\s+)?(?<![\d.,])\d{2,}\+?\s+(?=pessoas|participantes)/giu, 'centenas de ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Renato não quer travessão no meio da frase (acha que denuncia texto de IA).
// Troca o traço cercado por espaco (— – ou -) por virgula; hifen de palavra
// composta ("bem-estar") nao tem espaco em volta, entao e preservado.
export function semTravessao(texto) {
  return String(texto || '')
    .replace(/\s+[—–-]\s+/g, ', ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
}


// ── HubSpot ────────────────────────────────────────────────────────────────
// Token principal reserva (19/11/2026: o HUBSPOT_TOKEN da Vercel foi revogado e a Vercel é do
// Arthur). Se houver um token guardado no Redis, ele vale no lugar da env; sem ele, usa a env.
// Gravado por super admin em /api/owners-token {principal:true}. Cache de 60s por instância.
export const CHAVE_HS_PRINCIPAL = 'ac:hs_token_principal';
let _princ = { v: '', em: 0 };
export async function tokenPrincipal() {
  if (Date.now() - _princ.em > 60000) {
    let v = '';
    try { v = (await redis().get(CHAVE_HS_PRINCIPAL)) || ''; } catch (e) { v = _princ.v; }
    _princ = { v, em: Date.now() };
  }
  return _princ.v || process.env.HUBSPOT_TOKEN;
}
export async function hs(caminho, metodo, corpo, token) {
  // 429 = limite de chamadas do HubSpot (a busca aceita poucas por segundo): espera e tenta de novo
  let r;
  const tok = token || await tokenPrincipal();
  for (let tentativa = 0; tentativa < 4; tentativa++) {
    r = await fetch(`${HS}${caminho}`, {
      method: metodo,
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: corpo ? JSON.stringify(corpo) : undefined,
    });
    if (r.status !== 429 || tentativa === 3) break;
    const espera = Math.min(Number(r.headers.get('retry-after')) * 1000 || 0, 3000) || 700 * (tentativa + 1);
    await new Promise((ok) => setTimeout(ok, espera));
  }
  const texto = await r.text();
  if (!r.ok) throw new Error(`HubSpot ${r.status} ${caminho}: ${texto}`);
  return texto ? JSON.parse(texto) : {};
}

// Token dedicado p/ ler owners (usuários do HubSpot), sem mexer no token principal.
// Ordem: variável de ambiente HUBSPOT_OWNERS_TOKEN > valor guardado no Redis > null (cai no padrão).
// Cacheado ~60s p/ não bater no Redis a cada request.
export const CHAVE_OWNERS_TOKEN = 'aprov:owners_token';
let _ownersTok = { v: undefined, em: 0 };
export async function ownersToken() {
  if (process.env.HUBSPOT_OWNERS_TOKEN) return process.env.HUBSPOT_OWNERS_TOKEN;
  if (Date.now() - _ownersTok.em < 60000) return _ownersTok.v || undefined;
  let v = '';
  try { v = (await redis().get(CHAVE_OWNERS_TOKEN)) || ''; } catch (e) { v = ''; }
  _ownersTok = { v, em: Date.now() };
  return v || undefined;
}

/**
 * HubSpot rejeita o contato inteiro se o telefone não estiver em E.164.
 * Número irreconhecível vira campo vazio — perder o telefone é melhor que perder o lead.
 */
export function telefoneE164(bruto) {
  const d = String(bruto || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('55') && (d.length === 12 || d.length === 13)) return `+${d}`;
  if (d.length === 10 || d.length === 11) return `+55${d}`;          // DDD + número
  if (d.length === 8 || d.length === 9) return '';                    // sem DDD, não dá para inferir
  return d.length > 8 ? `+${d}` : '';                                 // internacional já com DDI
}

/** Cria/atualiza o contato e abre o negócio no funil da plataforma. */
export async function registrarNoHubspot(briefing, resultado, id) {
  const [primeiro, ...resto] = (briefing.nome || '').trim().split(/\s+/);

  const props = {
    email: briefing.email,
    firstname: primeiro || '',
    lastname: resto.join(' '),
    phone: telefoneE164(briefing.telefone),
    company: briefing.empresa || '',
  };

  let contatoId;
  try {
    contatoId = (await hs('/crm/v3/objects/contacts', 'POST', { properties: props })).id;
  } catch (e) {
    if (!/409|already exists/i.test(e.message)) throw e;
    const existente = e.message.match(/Existing ID:\s*(\d+)/)?.[1];
    contatoId = existente;
    if (contatoId) await hs(`/crm/v3/objects/contacts/${contatoId}`, 'PATCH', { properties: props });
  }

  const negocio = await criarNegocio({
      // padrão do funil B2B ("Nome - Empresa - data") com marcador de origem,
      // no mesmo formato do prefixo "CURADORIA |" que o time já usa
      dealname: [
        'AUTO CURADORIA |',
        [primeiro, briefing.empresa, dataBR(briefing.data)].filter(Boolean).join(' - '),
      ].join(' ').slice(0, 240),
      pipeline: PIPELINE,
      dealstage: STAGE_NOVO,
      macro_tema: briefing.macroTema || undefined,
      micro_tema: briefing.microTema || undefined,
      janeiro___orcamento: briefing.orcamento || undefined,
      formato_evento: briefing.formato || undefined,
      estado_negocio: briefing.local || undefined,
      local_evento: briefing.localEvento || undefined,
      cidade: briefing.cidade || undefined,
      perfil_do_publico_participante__ganho_: briefing.publicoAlvo || undefined,
      horario_da_palestra_do_1o_palestrante: briefing.horario || undefined,
      duracao_do_evento: briefing.duracao || undefined,
      evento_com_venda_de_ingresso_: briefing.vendaIngresso || undefined,
      // o time preenche este campo com narrativa, não com rótulo — então entrega
      // as três respostas de objetivo juntas, no formato que eles já leem
      objetivos_do_evento: [
        briefing.motivacao && `Motivo da busca: ${briefing.motivacao}.`,
        briefing.sentimento && `Como o público deve sair: ${briefing.sentimento}.`,
        briefing.briefing?.trim() && `Contexto do cliente: ${briefing.briefing.trim()}`,
      ].filter(Boolean).join(' ').slice(0, 4000) || undefined,
      // propriedade de data no HubSpot só aceita meia-noite UTC exata
      data_da_palestra_do_1o_palestrante: briefing.data ? Date.parse(`${briefing.data}T00:00:00Z`) : undefined,
      descreva_o_macro_tema: briefing.briefing?.slice(0, 4000) || undefined,
  }, contatoId);

  await nota(negocio.id, notaDoBriefing(briefing, resultado, id));

  return { contatoId, negocioId: negocio.id };
}

/**
 * Fluxo unificado (paywall): em vez de abrir um negócio novo no B2B, joga o briefing no
 * PRÓPRIO negócio "Pago" da Auto Curadoria — o que liberou o acesso. Atualiza as props do
 * briefing + o nome, MANTÉM a etapa (segue "Pago" até a geração consumir para "Utilizado")
 * e adiciona a observação, que é o que dispara a automação (o webhook lê as notas do
 * negócio). Tolera prop recusada igual ao criarNegocio: enum inválido não trava o fluxo.
 */
// Monta as propriedades do negócio a partir do briefing (mesmo mapa usado ao anexar
// no negócio existente e ao criar um negócio por curadoria).
function _propsBriefing(briefing) {
  const [primeiro] = (briefing.nome || '').trim().split(/\s+/);
  const props = {
    dealname: [briefing.produto === 'essencial' ? 'AUTO CURADORIA ESSENCIAL |' : 'AUTO CURADORIA |', [primeiro, briefing.empresa, dataBR(briefing.data)].filter(Boolean).join(' - ')].join(' ').slice(0, 240),
    macro_tema: briefing.macroTema || undefined,
    micro_tema: briefing.microTema || undefined,
    janeiro___orcamento: briefing.orcamento || undefined,
    formato_evento: briefing.formato || undefined,
    estado_negocio: briefing.local || undefined,
    local_evento: briefing.localEvento || undefined,
    cidade: briefing.cidade || undefined,
    perfil_do_publico_participante__ganho_: briefing.publicoAlvo || undefined,
    horario_da_palestra_do_1o_palestrante: briefing.horario || undefined,
    duracao_do_evento: briefing.duracao || undefined,
    evento_com_venda_de_ingresso_: briefing.vendaIngresso || undefined,
    objetivos_do_evento: [
      briefing.motivacao && `Motivo da busca: ${briefing.motivacao}.`,
      briefing.sentimento && `Como o público deve sair: ${briefing.sentimento}.`,
      briefing.briefing?.trim() && `Contexto do cliente: ${briefing.briefing.trim()}`,
    ].filter(Boolean).join(' ').slice(0, 4000) || undefined,
    data_da_palestra_do_1o_palestrante: briefing.data ? Date.parse(`${briefing.data}T00:00:00Z`) : undefined,
    descreva_o_macro_tema: briefing.briefing?.slice(0, 4000) || undefined,
  };
  for (const k of Object.keys(props)) if (props[k] === undefined) delete props[k];
  return props;
}

/* Cotação acima do teto (Renato, 19/11/2026): na Essencial, o nome pedido pelo cliente que passa
 * de R$ 10 mil não entra na curadoria. O botão "Quero uma cotação" abre um negócio NOVO no funil
 * B2B, origem "Auto Curadoria Essencial", com o briefing, ligado ao contato e à empresa do
 * negócio da curadoria. O DONO vem da distribuição do SAL (psa-ia-board /api/dist-recomenda,
 * Renato 19/11): por isso nasce em "Reunião agendada / Qualificado", já que a etapa "Aguardando
 * Farmer/SDR Finalizar" está em etapasIgnoradas e a distribuição pularia o negócio. Abrir negócio B2B tira o contato da
 * campanha Essencial Gratuita (lista-trava), que é o esperado. */
export const PIPE_B2B = process.env.PIPE_B2B || 'default';
export const STAGE_COTACAO = process.env.STAGE_COTACAO || 'decisionmakerboughtin';
const DIST_URL = process.env.DIST_URL || 'https://psa-ia-board.vercel.app/api/dist-recomenda';
// distribuição do SAL: escolhe e grava o dono (distribuirAuto). Nunca derruba a cotação.
// segredo: env DIST_SECRET ou, se faltar (a Vercel de produção é do Arthur), a reserva no Redis
export const CHAVE_DIST_SECRET = 'ac:dist_secret';
async function distSecret() {
  if (process.env.DIST_SECRET) return process.env.DIST_SECRET;
  try { return (await redis().get(CHAVE_DIST_SECRET)) || ''; } catch (e) { return ''; }
}
async function distribuirPeloSAL(dealId) {
  const segredo = await distSecret();
  if (!segredo) { console.error('COTACAO_DIST: DIST_SECRET ausente'); return null; }
  try {
    const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 25000);
    const r = await fetch(DIST_URL, { method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${segredo}` }, body: JSON.stringify({ dealId: String(dealId) }), signal: ctl.signal });
    clearTimeout(tm);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { console.error('COTACAO_DIST', r.status, JSON.stringify(j).slice(0, 200)); return null; }
    return j;
  } catch (e) { console.error('COTACAO_DIST falhou:', e.message); return null; }
}
export async function criarCotacaoB2B(curadoriaDealId, briefing, nomePalestrante, urlCuradoria) {
  const assoc = async (tipo) => {
    try {
      const j = await hs(`/crm/v4/objects/deals/${curadoriaDealId}/associations/${tipo}`);
      return (j.results || []).map((r) => String(r.toObjectId));
    } catch { return []; }
  };
  const [contatos, empresas] = await Promise.all([assoc('contacts'), assoc('companies')]);
  const props = _propsBriefing(briefing || {});
  const emp = (briefing && (briefing.empresaPalestra || briefing.empresa)) || '';
  props.dealname = `COTAÇÃO ESSENCIAL | ${nomePalestrante}${emp ? ` | ${emp}` : ''}`.slice(0, 240);
  props.pipeline = PIPE_B2B;
  props.dealstage = STAGE_COTACAO;
  props.origem_do_lead = 'Auto Curadoria Essencial';
  props.description = `Cliente da Auto Curadoria Essencial pediu cotação de ${nomePalestrante}, que está acima da faixa de R$ 10 mil da Essencial. Curadoria: ${urlCuradoria}`.slice(0, 4000);
  const associations = [
    ...contatos.map((id) => ({ to: { id }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 3 }] })),
    ...empresas.map((id) => ({ to: { id }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 5 }] })),
  ];
  let deal;
  for (let tentativa = 0; tentativa < 6; tentativa++) {
    try { deal = await hs('/crm/v3/objects/deals', 'POST', { properties: props, associations }); break; }
    catch (e) {
      const recusadas = [...e.message.matchAll(/"name\\?":\\?"([a-z0-9_]+)\\?"/g)].map((m) => m[1])
        .filter((k) => k in props && !['dealname', 'pipeline', 'dealstage'].includes(k));
      if (!recusadas.length) throw e;
      for (const k of recusadas) delete props[k];
      console.error('COTACAO_PROP_RECUSADA', recusadas.join(','), '— criando sem ela');
    }
  }
  try {
    await nota(deal.id, `<p><strong>Pedido de cotação pela Auto Curadoria Essencial</strong></p><p>O cliente quer uma proposta para <strong>${nomePalestrante}</strong>, que ficou fora da curadoria por estar acima de R$ 10 mil.</p><p>Curadoria: <a href="${urlCuradoria}">${urlCuradoria}</a></p>`);
  } catch (e) { console.error('nota da cotação falhou:', e.message); }
  const dist = await distribuirPeloSAL(deal.id);
  return { negocioId: deal.id, dono: dist?.primary || null, distribuicao: dist ? (dist.skip || dist.papel || 'ok') : 'falhou' };
}

export async function anexarBriefingAoNegocio(dealId, briefing, id) {
  await atualizarPropsBriefing(dealId, briefing);
  // a observação dispara a automação (o workflow enrola o negócio com nota conhecida)
  await nota(dealId, notaDoBriefing(briefing, null, id));
  return { negocioId: dealId };
}

// Só regrava as propriedades do briefing no negócio, SEM nota (a nota re-dispara a automação).
export async function atualizarPropsBriefing(dealId, briefing) {
  let props = _propsBriefing(briefing);

  // PATCH tolerando prop recusada — nunca mexe em pipeline/dealstage (segue "Pago").
  for (let tentativa = 0; tentativa < 6; tentativa++) {
    try {
      await hs(`/crm/v3/objects/deals/${dealId}`, 'PATCH', { properties: props });
      break;
    } catch (e) {
      const recusadas = [...e.message.matchAll(/"name\\?":\\?"([a-z0-9_]+)\\?"/g)].map((m) => m[1])
        .filter((p) => p in props && p !== 'dealname');
      if (!recusadas.length) throw e;
      for (const p of recusadas) delete props[p];
      console.error('BRIEFING_PROP_RECUSADA', recusadas.join(','), '— seguindo sem ela');
    }
  }

}

const dataBR = iso => (iso && /^\d{4}-\d{2}-\d{2}$/.test(iso) ? iso.split('-').reverse().join('/') : '');

/**
 * Cria o negócio tolerando propriedade recusada.
 * Sem negócio não existe curadoria (é a observação que dispara a automação), então
 * uma opção de enum que mudou no HubSpot não pode custar o lead: a propriedade
 * problemática é descartada e o valor continua na observação, que leva tudo.
 */
async function criarNegocio(properties, contatoId) {
  const associations = contatoId ? [{
    to: { id: contatoId },
    types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 3 }],
  }] : undefined;

  let props = { ...properties };
  for (let tentativa = 0; tentativa < 6; tentativa++) {
    try {
      return await hs('/crm/v3/objects/deals', 'POST', { properties: props, associations });
    } catch (e) {
      const recusadas = [...e.message.matchAll(/"name\\?":\\?"([a-z0-9_]+)\\?"/g)].map(m => m[1])
        .filter(p => p in props && !['dealname', 'pipeline', 'dealstage'].includes(p));
      if (!recusadas.length) throw e;
      for (const p of recusadas) delete props[p];
      console.error('NEGOCIO_PROP_RECUSADA', recusadas.join(','), '— criando sem ela');
    }
  }
  throw new Error('negócio recusado mesmo após descartar propriedades');
}

// ── Demandas gratuitas ────────────────────────────────────────────────────────
// Briefing completo preenchido pela PSA vira um negócio na pipeline "Demandas gratuitas"
// (etapa Novo), com nome "<empresa do evento> | <data>". NÃO passa pela IA Curadoria: a
// observação usa outro cabeçalho, para não casar com o gatilho da automação.
const PIPE_GRATUITAS = process.env.PIPE_DEMANDAS_GRATUITAS || '883258246';
const STAGE_GRATUITAS_NOVO = process.env.STAGE_DEMANDAS_GRATUITAS_NOVO || '1326633119';
// Palestras gratuitas da pipeline + candidatos (objeto "Candidatos Ecossistema", 2-58134668,
// associado ao negócio pela plataforma quando o palestrante se candidata).
const OBJ_CANDIDATOS = process.env.OBJ_CANDIDATOS || '2-58134668';
// soIds = negócios da empresa (null = a pipeline inteira, só para o suporte PSA)
export async function listarPalestrasGratuitas(soIds = null) {
  const PROPS = ['dealname', 'dealstage', 'createdate', 'nome_do_evento', 'titulo_da_oportunidade', 'data_prevista_do_evento',
    'cidade', 'presencial_ou_online_', 'quantidade_de_espectadores_new', 'macro_tema', 'auto_curadoria_usuario', 'formato_evento'];
  const [busca, pipe] = await Promise.all([
    soIds
      ? (soIds.length ? hs('/crm/v3/objects/deals/batch/read', 'POST', { inputs: soIds.slice(0, 100).map((id) => ({ id: String(id) })), properties: [...PROPS, 'pipeline'] }) : { results: [] })
      : hs('/crm/v3/objects/deals/search', 'POST', {
        // só as criadas pela Auto Curadoria (têm quem criou); as do site/automação antiga ficam de fora
        filterGroups: [{ filters: [{ propertyName: 'pipeline', operator: 'EQ', value: PIPE_GRATUITAS },
          { propertyName: process.env.PROP_AUTOR || 'auto_curadoria_usuario', operator: 'HAS_PROPERTY' }] }],
        sorts: [{ propertyName: 'createdate', direction: 'DESCENDING' }], properties: PROPS, limit: 100,
      }),
    hs(`/crm/v3/pipelines/deals/${PIPE_GRATUITAS}`, 'GET').catch(() => ({ stages: [] })),
  ]);
  const etapa = Object.fromEntries((pipe.stages || []).map((s) => [s.id, s.label]));
  // da empresa: só os que continuam na pipeline de gratuitas, mais novos primeiro
  const deals = (busca.results || [])
    .filter((d) => !soIds || d.properties.pipeline === PIPE_GRATUITAS)
    .sort((a, b) => String(b.properties.createdate || '').localeCompare(String(a.properties.createdate || '')));
  // negócio -> ids dos candidatos (associações em lote)
  const porDeal = {};
  let erroCandidatos = '', erroDetalhe = '';
  // candidatos são objeto personalizado: se o token principal não tiver o escopo, tenta o
  // token extra (o mesmo de ler owners, guardado no Redis/env), quando existir
  let tokCand;
  const comToken = async (fn) => {
    try { return await fn(tokCand); }
    catch (e) {
      if (tokCand !== undefined || !/HubSpot 40[13]/.test(e.message)) throw e;
      tokCand = (await ownersToken().catch(() => null)) || null;
      if (!tokCand) throw e;
      return fn(tokCand);
    }
  };
  try {
    for (let i = 0; i < deals.length; i += 100) {
      const a = await comToken((t) => hs(`/crm/v4/associations/deals/${OBJ_CANDIDATOS}/batch/read`, 'POST', { inputs: deals.slice(i, i + 100).map((d) => ({ id: d.id })) }, t || undefined));
      for (const r of a.results || []) porDeal[String(r.from.id)] = (r.to || []).map((t) => String(t.toObjectId));
    }
  } catch (e) { erroCandidatos = /HubSpot 403/.test(e.message) ? 'sem permissão para ler os candidatos no HubSpot' : 'não consegui ler os candidatos'; erroDetalhe = e.message.slice(0, 300); console.error('GRATUITAS_ASSOC', e.message.slice(0, 300)); }
  const ids = [...new Set(Object.values(porDeal).flat())];
  const cand = {};
  try {
    for (let i = 0; i < ids.length; i += 100) {
      const r = await comToken((t) => hs(`/crm/v3/objects/${OBJ_CANDIDATOS}/batch/read`, 'POST', {
        inputs: ids.slice(i, i + 100).map((id) => ({ id })),
        properties: ['nome_do_palestrante', 'link_do_perfil_do_palestrante', 'argumentacao', 'resposta_ao_palestrante', PROP_MSG_CANDIDATO, 'email', 'hs_createdate'],   // sem cachê: palestra gratuita
      }, t || undefined));
      for (const c of r.results || []) cand[c.id] = { id: c.id, ...c.properties };
    }
  } catch (e) {
    erroCandidatos = erroCandidatos || (/HubSpot 403/.test(e.message) ? 'sem permissão para ler os candidatos no HubSpot' : 'não consegui ler os candidatos');
    erroDetalhe = erroDetalhe || e.message.slice(0, 300); console.error('GRATUITAS_CAND', e.message.slice(0, 300));
  }
  const palestras = deals.map((d) => ({
    id: d.id, ...d.properties, etapa: etapa[d.properties.dealstage] || d.properties.dealstage,
    candidatos: (porDeal[d.id] || []).map((id) => cand[id]).filter(Boolean)
      .sort((x, y) => String(y.hs_createdate || '').localeCompare(String(x.hs_createdate || ''))),
  }));
  return { palestras, erroCandidatos, erroDetalhe };
}

// Foto e wiki dos candidatos (só quando a lista de uma palestra é aberta):
// - foto: og:image do perfil público na plataforma (cache de 7 dias no Redis);
// - wiki: do contato do palestrante no HubSpot, achado pelo e-mail (apresentação > interna).
async function _fotoDoPerfil(url) {
  if (!/^https:\/\/palestrantes\.profissionaissa\.com\.br\//i.test(url || '')) return '';
  const k = `ac:fotoperfil:${url}`;
  try { const c = await redis().get(k); if (c !== null) return c; } catch (e) {}
  let foto = '';
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 5000);
    const html = await (await fetch(url, { signal: ctl.signal })).text();
    clearTimeout(t);
    foto = (html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) || [])[1] || '';
    if (!_ehImagem(foto) && !/^https:\/\//i.test(foto)) foto = '';
  } catch (e) { return ''; }
  try { await redis().set(k, foto, 'EX', 7 * 24 * 3600); } catch (e) {}
  return foto;
}
export async function enriquecerCandidatos(cands) {
  const emails = [...new Set(cands.map((c) => String(c.email || '').trim().toLowerCase()).filter((e) => e.includes('@')))];
  const porEmail = {};
  if (emails.length) {
    try {
      const r = await hs('/crm/v3/objects/contacts/batch/read', 'POST', {
        idProperty: 'email', inputs: emails.slice(0, 100).map((id) => ({ id })),
        properties: ['email', 'hs_additional_emails', 'palestrante_wiki_url', 'palestrante_wiki_apresentacao_url', 'mande_uma_foto_bem_bonita_pra_gente_', 'mobilephone', 'phone', 'whatsapp'],
      });
      for (const c of r.results || []) {
        const p = c.properties || {};
        for (const e of [p.email, ...String(p.hs_additional_emails || '').split(';')]) if (e) porEmail[e.trim().toLowerCase()] = p;
      }
    } catch (e) { console.error('GRATUITAS_CONTATOS', e.message.slice(0, 200)); }
  }
  await Promise.all(cands.map(async (c) => {
    const p = porEmail[String(c.email || '').trim().toLowerCase()] || {};
    // só a wiki de APRESENTAÇÃO (peça para o cliente); a interna nunca vai para a empresa
    const wiki = String(p.palestrante_wiki_apresentacao_url || '').trim();
    if (/^https?:\/\//i.test(wiki)) c.wiki = wiki;
    c.foto = await _fotoDoPerfil(c.link_do_perfil_do_palestrante);
    if (!c.foto) { const d = String(p.mande_uma_foto_bem_bonita_pra_gente_ || '').trim(); if (_ehImagem(d)) c.foto = d; }
  }));
  return cands;
}

// Decisão sobre o candidato da palestra gratuita: "Aprovado" ou "Reprovado" em
// "Resposta ao palestrante" + texto livre opcional em "Mensagem ao palestrante".
export const PROP_MSG_CANDIDATO = process.env.PROP_MSG_CANDIDATO || 'mensagem_ao_palestrante';
// Etapas da pipeline de gratuitas (ids fixos, sobrescrevíveis por env)
export const ETAPAS_GRAT = {
  novo: STAGE_GRATUITAS_NOVO,
  selecionado: process.env.STAGE_GRAT_SELECIONADO || '1326633123',
  fechado: process.env.STAGE_GRAT_FECHADO || '1326633124',
  perdido: process.env.STAGE_GRAT_PERDIDO || '1326633125',
};
export const moverGratuita = (dealId, etapa) => hs(`/crm/v3/objects/deals/${dealId}`, 'PATCH', { properties: { dealstage: etapa } });
// Diagnóstico (só suporte PSA): qual app do HubSpot está por trás de cada token e quais escopos tem.
// Nunca devolve o token, só o id do app e os escopos.
export async function infoTokensHS() {
  const info = async (tok) => {
    if (!tok) return null;
    try {
      const r = await fetch(`${HS}/oauth/v2/private-apps/get/access-token-info`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tokenKey: tok }) });
      const j = await r.json();
      return { appId: j.appId || null, custom: (j.scopes || []).filter((s) => /custom/.test(s)) };
    } catch (e) { return { erro: e.message.slice(0, 80) }; }
  };
  return { principal: await info(await tokenPrincipal()), extra: await info(await ownersToken().catch(() => null)) };
}
export async function responderCandidatoHS(candidatoId, resposta, mensagem) {
  const corpo = { properties: { resposta_ao_palestrante: resposta, [PROP_MSG_CANDIDATO]: mensagem || '' } };
  const caminho = `/crm/v3/objects/${OBJ_CANDIDATOS}/${candidatoId}`;
  try { return await hs(caminho, 'PATCH', corpo); }
  catch (e) {
    // o token principal não tem o escopo do objeto personalizado: usa o token extra
    if (!/HubSpot 40[13]/.test(e.message)) throw e;
    const t = await ownersToken().catch(() => null);
    if (!t) throw e;
    return hs(caminho, 'PATCH', corpo, t);
  }
}

// 3 porquês do candidato para a palestra gratuita: a conta é do psa-ia-board (rota do gerador
// de propostas, liberada para negócios da pipeline de gratuitas). Fatos só da wiki; resultado
// guardado lá por negócio + palestrante. Falhou -> [] (a tela segue sem os porquês).
const PORQUES_URL = process.env.PORQUES_URL || 'https://psa-ia-board.vercel.app/api/proposta/porques';
// `email` pode ser o objeto do palestrante já montado ({ hubspotId, nome } no curador humano).
export async function porquesDoPalestrante(dealId, email, nome, espera = 110000) {
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), espera);
    const quem = typeof email === 'object' && email ? email : { email, nome };
    const r = await fetch(PORQUES_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: ctl.signal,
      body: JSON.stringify({ dealId: String(dealId), palestrantes: [quem] }) });
    clearTimeout(t);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { console.error('PORQUES', r.status, JSON.stringify(j).slice(0, 200)); return []; }
    const p = (j.palestrantes || [])[0] || {};
    return (p.args || []).map((x) => String(x).trim()).filter(Boolean).slice(0, 3);
  } catch (e) { console.error('PORQUES falhou:', e.message); return []; }
}

export async function criarDemandaGratuita(briefing, usuario) {
  const [primeiro, ...resto] = (briefing.nome || '').trim().split(/\s+/);
  const pc = { email: briefing.email, firstname: primeiro || '', lastname: resto.join(' '), phone: telefoneE164(briefing.telefone), company: briefing.empresa || '' };
  let contatoId = '';
  try { contatoId = (await hs('/crm/v3/objects/contacts', 'POST', { properties: pc })).id; }
  catch (e) {
    if (!/409|already exists/i.test(e.message)) throw e;
    contatoId = e.message.match(/Existing ID:\s*(\d+)/)?.[1] || '';
    if (contatoId) await hs(`/crm/v3/objects/contacts/${contatoId}`, 'PATCH', { properties: pc }).catch(() => {});
  }
  const empresaEvento = String(briefing.empresaPalestra || briefing.empresa || '').trim();
  const props = _propsBriefing(briefing);
  props.dealname = `${empresaEvento} | ${dataBR(briefing.data) || 'data a definir'}`.slice(0, 240);
  // mesmas propriedades que a automação "Cria demandas Oportunidades Gratuitas" usa
  delete props.janeiro___orcamento;
  props.budget_evento = 'Gratuito';   // texto livre (o enum de faixas não tem "Gratuito")
  const online = /online/i.test(String(briefing.formato || '')) || briefing.local === 'Online';
  props.presencial_ou_online_ = online ? 'Online' : 'Presencial';
  if (briefing.data) props.data_prevista_do_evento = Date.parse(`${briefing.data}T00:00:00Z`);
  if (!online && briefing.cidade) props.cidade = `${briefing.cidade}, ${briefing.local}`;
  if (briefing.nomeEvento) props.nome_do_evento = briefing.nomeEvento;
  if (briefing.qtdEspectadores) props.quantidade_de_espectadores_new = briefing.qtdEspectadores;
  if (usuario?.email) props[process.env.PROP_AUTOR || 'auto_curadoria_usuario'] = [usuario.nome, `<${usuario.email}>`].filter(Boolean).join(' ');
  // "Objetivos do evento" é obrigatório na palestra gratuita: sem ele, nem cria
  if (!String(props.objetivos_do_evento || '').trim()) throw new Error('Faltou o objetivo do evento (motivo, como o público deve sair e contexto).');
  const deal = await criarNegocio({ ...props, pipeline: PIPE_GRATUITAS, dealstage: STAGE_GRATUITAS_NOVO }, contatoId);
  // confere no HubSpot que ficou gravado (o criarNegocio descarta propriedade recusada)
  try {
    const lido = await hs(`/crm/v3/objects/deals/${deal.id}?properties=objetivos_do_evento`, 'GET');
    if (!String(lido.properties?.objetivos_do_evento || '').trim()) {
      await hs(`/crm/v3/objects/deals/${deal.id}`, 'PATCH', { properties: { objetivos_do_evento: props.objetivos_do_evento } });
    }
  } catch (e) { console.error('GRATUITA_OBJETIVOS', deal.id, e.message); }
  const texto = notaDoBriefing(briefing, null, '')
    .replace('AUTO CURADORIA — BRIEFING DO CLIENTE', 'DEMANDA GRATUITA — BRIEFING')
    .replace(/^id: .*\n/m, usuario?.email ? `Registrado por: ${usuario.nome || ''} <${usuario.email}>\n` : '')
    .replace('— EVENTO —', `— EVENTO —\nNome do evento: ${briefing.nomeEvento || 'não informado'}\nQuantidade de espectadores: ${briefing.qtdEspectadores || 'não informado'}`);
  await nota(deal.id, texto).catch((e) => console.error('nota da demanda gratuita falhou:', e.message));
  return { negocioId: deal.id, dealname: props.dealname };
}

// Etapas da pipeline Auto Curadoria resolvidas PELO NOME (label), em runtime e em cache.
// Assim o time cria "Curadorias criadas"/"Curadorias finalizadas" no HubSpot sem eu
// precisar caçar ids — o código acha pelo nome. Devolve null se a etapa ainda não existe
// (o negócio então cai na etapa padrão da pipeline, sem quebrar).
const NOME_STAGE = { criada: 'Curadorias criadas', finalizada: 'Curadorias finalizadas', perdido: 'Negócio perdido' };
let _stagesCache = null;
export async function stageCuradoria(qual) { return stageIdPorNome(NOME_STAGE[qual]); }
async function stageIdPorNome(nome) {
  try {
    if (!_stagesCache) {
      const p = await hs(`/crm/v3/pipelines/deals/${PIPE_AUTOCURADORIA}`, 'GET');
      _stagesCache = {};
      for (const s of (p.stages || [])) _stagesCache[String(s.label || '').trim().toLowerCase()] = s.id;
    }
    return _stagesCache[String(nome).trim().toLowerCase()] || null;
  } catch (e) { console.error('stageIdPorNome falhou:', e.message); return null; }
}

// Cria um NEGÓCIO NOVO por curadoria (etapa "Curadorias criadas"), associado ao contato
// assinante, com o briefing e a observação que dispara a automação. É o negócio onde a
// curadoria daquela solicitação vai viver (substitui reaproveitar o negócio da assinatura).
// Dono do negócio da Auto Curadoria: revezamento só entre Katyeli e Maria Eduarda (Renato,
// 03/12/2026). Lista no Redis (`ac:donos`, ids separados por vírgula) para trocar sem deploy;
// sem ela, vale a padrão. Contador `ac:donos:vez` alterna um por um.
export const CHAVE_DONOS_AC = 'ac:donos';
const DONOS_AC_PADRAO = ['80454582', '89632472'];   // Katyeli Ceroni Madril, Maria Eduarda Porto Guimaraes
export async function proximoDonoAC() {
  try {
    const cfg = String((await redis().get(CHAVE_DONOS_AC)) || process.env.DONOS_AC || '').split(',').map(x => x.trim()).filter(x => /^\d+$/.test(x));
    const donos = cfg.length ? cfg : DONOS_AC_PADRAO;
    const vez = await redis().incr(`${CHAVE_DONOS_AC}:vez`);
    return donos[(vez - 1) % donos.length];
  } catch (e) { console.error('revezamento de dono falhou:', e.message); return DONOS_AC_PADRAO[Date.now() % 2]; }
}

export async function criarNegocioCuradoria(contatoId, briefing, id, notaExtra = '', usuario = null) {
  const props = _propsBriefing(briefing);
  props.hubspot_owner_id = await proximoDonoAC();
  // quem da empresa criou (usuários por empresa). Propriedade recusada é descartada sem quebrar.
  if (usuario?.email) props[process.env.PROP_AUTOR || 'auto_curadoria_usuario'] = [usuario.nome, `<${usuario.email}>`].filter(Boolean).join(' ');
  const criada = await stageIdPorNome(NOME_STAGE.criada);
  if (!criada) console.error('etapa "Curadorias criadas" não encontrada na pipeline — negócio criado na etapa padrão');
  const deal = await criarNegocio(
    { ...props, pipeline: PIPE_AUTOCURADORIA, ...(criada ? { dealstage: criada } : {}) },
    contatoId,
  );
  // a observação dispara a automação. Na refação, `notaExtra` traz o bloco NAO_REPETIR.
  await nota(deal.id, notaDoBriefing(briefing, null, id) + (notaExtra ? '\n\n' + notaExtra : ''));
  return { negocioId: deal.id };
}

// Aciona a automação da IA Curadoria DIRETO pelo webhook de produção do n8n, com o negócio.
// Usado na REFAÇÃO: uma 2ª observação no mesmo negócio não re-dispara o gatilho do HubSpot,
// então a ferramenta chama o webhook na mão (mesmo payload do gatilho: { hs_object_id }).
// Assim a refação regenera no MESMO negócio, sem criar um segundo. Nunca lança.
const N8N_WEBHOOK_CURADORIA = process.env.N8N_WEBHOOK_CURADORIA
  || 'https://n8n.profissionaissa.tchat.telnet23.com.br/webhook/39000a02-7787-4f11-a722-93a3575c1667';
export async function dispararWebhookCuradoria(dealId) {
  if (!dealId) return false;
  try {
    await fetch(N8N_WEBHOOK_CURADORIA, {
      method: 'POST',
      // (QA 3, 08/12/2026) o endereço já está no histórico do repo público: o n8n deve exigir este header
      headers: { 'Content-Type': 'application/json', ...(process.env.N8N_WEBHOOK_SECRET ? { 'x-psa-secret': process.env.N8N_WEBHOOK_SECRET } : {}) },
      body: JSON.stringify({ hs_object_id: String(dealId) }),
    });
    return true;
  } catch (e) { console.error('dispararWebhookCuradoria falhou:', e.message); return false; }
}

// etapas de um pipeline de negócios (cache em memória de 1 h)
const _stPipe = {};
export async function stagesDoPipeline(pipe) {
  const c = _stPipe[pipe];
  if (c && Date.now() - c.em < 3600000) return c.ids;
  try {
    const p = await hs(`/crm/v3/pipelines/deals/${pipe}`, 'GET');
    const ids = (p.stages || []).map((s) => String(s.id));
    _stPipe[pipe] = { ids, em: Date.now() };
    return ids;
  } catch (e) { console.error('stagesDoPipeline falhou:', pipe, e.message); return c?.ids || []; }
}
// Fechamento na ferramenta (Renato, 11/12/2026): o negócio da curadoria vai para o Funil de Vendas B2B,
// etapa "Negociação avançada". O proprietário do negócio não muda (é o do negócio da curadoria). Nunca lança.
export const STAGE_B2B_FECHAMENTO = process.env.STAGE_B2B_FECHAMENTO || '1167445770';
export async function moverFechamentoParaB2B(dealId, ownerId) {
  if (!dealId) return false;
  try {
    await hs(`/crm/v3/objects/deals/${dealId}`, 'PATCH', { properties: { pipeline: PIPE_B2B, dealstage: STAGE_B2B_FECHAMENTO, ...(ownerId ? { hubspot_owner_id: String(ownerId) } : {}) } });
    console.log('FECHAMENTO_B2B', dealId, ownerId || '(sem dono)');
    return true;
  } catch (e) { console.error('FECHAMENTO_B2B_FALHOU', dealId, e.message); return false; }
}

// Move o negócio da curadoria para "Curadorias finalizadas" (após a refação). Nunca lança.
export async function finalizarCuradoria(dealId) {
  if (!dealId) return false;
  try {
    const fin = await stageIdPorNome(NOME_STAGE.finalizada);
    if (!fin) { console.error('etapa "Curadorias finalizadas" não encontrada — negócio não movido'); return false; }
    await hs(`/crm/v3/objects/deals/${dealId}`, 'PATCH', { properties: { dealstage: fin } });
    return true;
  } catch (e) { console.error('finalizarCuradoria falhou:', e.message); return false; }
}

// "Deletar" na visão do cliente = ARQUIVAR: move o negócio para "Negócio perdido" e ele some
// da lista (a lista só olha criadas/finalizadas). Reversível — o negócio continua no HubSpot.
// Nunca lança.
export async function arquivarCuradoria(dealId) {
  if (!dealId) return false;
  try {
    const perdido = await stageIdPorNome(NOME_STAGE.perdido);
    if (!perdido) { console.error('etapa "Negócio perdido" não encontrada — negócio não arquivado'); return false; }
    await hs(`/crm/v3/objects/deals/${dealId}`, 'PATCH', { properties: { dealstage: perdido } });
    return true;
  } catch (e) { console.error('arquivarCuradoria falhou:', e.message); return false; }
}

// Salva os palestrantes que o cliente PEDIU e que NÃO existem na base (lista fechada). É demanda:
// nomes que a PSA poderia passar a representar. Guarda em dois lugares: nota no negócio (o time vê
// na hora) e um acumulador central no Redis (ranking de demanda por nome). Nunca lança.
export async function registrarNomesNaoEncontrados(dealId, nomes, meta = {}) {
  const lista = [...new Set((nomes || []).map((n) => String(n || '').replace(/\s+/g, ' ').trim()).filter(Boolean))];
  if (!lista.length) return;
  const em = new Date().toISOString();
  // acumulador: ZINCRBY conta quantas vezes cada nome foi pedido; hash guarda o último contexto
  try {
    for (const nome of lista) {
      await redis().zincrby('auto-curadoria:nao-encontrados', 1, nome);
      await redis().hset('auto-curadoria:nao-encontrados:meta', nome.toLowerCase(),
        JSON.stringify({ nome, ultimaEmpresa: meta.empresa || '', em, curadoria: meta.curadoria || '' }));
    }
  } catch (e) { console.error('acumulador nao-encontrados falhou:', e.message); }
  // nota no negócio
  try {
    if (dealId) {
      await nota(dealId, [
        'AUTO CURADORIA — palestrante(s) solicitado(s) pelo cliente e NÃO encontrado(s) na base:',
        ...lista.map((n) => `- ${n}`),
        meta.empresa ? `Evento para: ${meta.empresa}.` : '',
        'Avaliar cadastro/representação desses nomes.',
      ].filter(Boolean).join('\n'));
    }
  } catch (e) { console.error('nota nao-encontrados falhou:', e.message); }
}

// Ação do cliente sobre UMA curadoria da lista dele (finalizar/arquivar), com checagem de dono:
// o CPF/CNPJ informado tem de bater com o contato que criou a curadoria. Nunca lança.
// `sess` = sessão validada em _auth.js ({ doc, email, papel }). Admin mexe em qualquer
// curadoria da empresa; usuário só nas que ele criou.
// Dono da curadoria: mesma empresa (documento) E (admin OU quem criou). Curadorias de antes
// dos usuários (sem `usuario`) ficam só com os admins.
export function podeVerCuradoria(sess, reg) {
  if (!sess?.doc || !reg || String(reg.documento || '') !== String(sess.doc)) return false;
  if (sess.papel === 'admin') return true;
  return !!reg.usuario?.email && reg.usuario.email === sess.email;
}

export async function acaoCuradoria(sess, uuid, acao) {
  if (!sess?.doc) return { ok: false, erro: 'sessão inválida' };
  if (!uuid || !['finalizar', 'arquivar'].includes(acao)) return { ok: false, erro: 'ação inválida' };
  try {
    const cru = await redis().get(chave(uuid));
    if (!cru) return { ok: false, erro: 'curadoria não encontrada' };
    let reg; try { reg = JSON.parse(cru); } catch (e) { return { ok: false, erro: 'curadoria corrompida' }; }
    const dealId = reg?.hubspot?.negocioId;
    if (!dealId) return { ok: false, erro: 'curadoria sem negócio associado' };
    if (!podeVerCuradoria(sess, reg)) return { ok: false, erro: 'sem permissão' };
    const ok = acao === 'finalizar' ? await finalizarCuradoria(dealId) : await arquivarCuradoria(dealId);
    return { ok };
  } catch (e) { console.error('acaoCuradoria falhou:', e.message); return { ok: false, erro: 'falha ao processar' }; }
}

/**
 * Tudo o que o lead preencheu, em texto, dentro do negócio.
 * É desta nota que a automação de curadoria vai ler o briefing.
 */
// (QA 3, 08/12/2026) campos digitados pelo cliente entram na nota que o n8n lê: sem HTML e sem os marcadores
// de controle (TETO_CACHE, RESTRICAO_OBRIGATORIA, NAO_REPETIR...), que só o servidor escreve
const MARCADORES = /\b(TETO_CACHE|MOSTRAR_CACHE|PERMUTA_LIVRE|RESTRICAO_OBRIGATORIA|NAO_REPETIR|TEMA_SECUNDARIO)\b/gi;
const limpaTextoNota = (v) => String(v).replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(MARCADORES, (m) => m.replace(/_/g, ' ').toLowerCase());
function briefingParaNota(b = {}) {
  const out = {};
  for (const [k, v] of Object.entries(b)) out[k] = typeof v === 'string' ? limpaTextoNota(v) : v;
  if (b.utm && typeof b.utm === 'object') {
    out.utm = Object.fromEntries(Object.entries(b.utm).slice(0, 12).map(([k, v]) => [limpaTextoNota(String(k).slice(0, 40)), limpaTextoNota(String(v ?? '').slice(0, 200))]));
  }
  return out;
}
export function notaDoBriefing(bOrig, resultado, id) {
  const b = briefingParaNota(bOrig);
  const linhas = [
    'AUTO CURADORIA — BRIEFING DO CLIENTE',
    `id: ${id}`,
    '',
    '— CONTATO —',
    `Responsável: ${b.nome}`,
    `Empresa: ${b.empresa}`,
    `E-mail: ${b.email}`,
    `Telefone: ${b.telefone || 'não informado'}`,
    '',
    '— EVENTO —',
    `Tema: ${b.macroTema || 'não informado'}`,
    ...(b.macroTemaSecundario ? [`TEMA_SECUNDARIO: [${b.macroTemaSecundario}]`] : []),
    `Recorte do tema: ${b.microTema || 'não informado'}`,
    `Empresa da palestra: ${b.empresaPalestra || 'não informado'}`,
    `Público-alvo: ${b.publicoAlvo || 'não informado'}`,
    `Formato: ${b.formato || 'não informado'}`,
    `Data: ${dataBR(b.data) || (b.periodo ? `em planejamento, previsto para ${b.periodo}` : 'a definir')}`,
    `Horário: ${b.horario || 'não informado'}`,
    `Duração do evento: ${b.duracao || 'não informado'}`,
    `Local do evento: ${b.localEvento || 'não informado'}`,
    `Cidade: ${b.cidade || 'não informado'}`,
    `Estado: ${b.local || 'não informado'}`,
    `Orçamento: ${b.orcamento || 'não informado'}`,
    `Evento com venda de ingresso: ${b.vendaIngresso || 'não informado'}`,
    '',
    '— OBJETIVO —',
    `O que motivou a busca: ${b.motivacao || 'não informado'}`,
    `Como o público deve sair: ${b.sentimento || 'não informado'}`,
    `Palestrante desejado pelo cliente: ${b.palestranteDesejado || 'sem preferência informada'}`,
    `Contexto adicional: ${b.briefing?.trim() || '(não preencheu)'}`,
    // Essencial: só permuta ou cachê até o teto (o n8n filtra o pool por este marcador)
    ...(marcadorProduto(b) ? ['', marcadorProduto(b)] : []),
    // tema feminino: só mulheres (a automação lê este marcador; o app também filtra no resultado)
    ...(temaFeminino(b) ? ['', 'RESTRICAO_OBRIGATORIA: indicar SOMENTE palestrantes MULHERES (tema feminino no briefing). Não indicar nenhum homem.'] : []),
  ];

  if (b.utm && Object.keys(b.utm).length) {
    linhas.push('', '— ORIGEM —', ...Object.entries(b.utm).map(([k, v]) => `${k}: ${v}`));
  }

  if (resultado?.indicacoes?.length) {
    linhas.push('', '— INDICAÇÕES GERADAS —', `Leitura: ${resultado.leitura}`, '');
    resultado.indicacoes.forEach((i, n) => {
      linhas.push(
        `${n + 1}. ${i.nome} (${i.aderencia})`,
        ...i.porque.map(p => `   · ${p}`),
        `   Atenção: ${i.atencao}`,
        i.dados ? `   [interno] ${i.dados.deals} contratações · ${i.dados.ganhos} fechadas · ticket médio R$ ${(i.dados.ticket || 0).toLocaleString('pt-BR')} · plateia mediana ${i.dados.publicoMediano || 'n/i'}` : '',
        '',
      );
    });
  }

  return linhas.filter(l => l !== undefined).join('\n');
}

/** Anota no negócio. Usado para o resultado da curadoria e para cada ação do cliente. */
export async function nota(negocioId, texto) {
  const n = await hs('/crm/v3/objects/notes', 'POST', {
    properties: { hs_note_body: texto.replace(/\n/g, '<br>'), hs_timestamp: Date.now() },
  });
  await hs(`/crm/v4/objects/notes/${n.id}/associations/deals/${negocioId}`, 'PUT', [
    { associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 214 },
  ]);
  return n.id;
}

/**
 * A página vive num domínio da PSA no HubSpot e a curadoria roda aqui.
 * Libera só os domínios da PSA (mais ORIGENS_EXTRA por env) — nada de '*',
 * porque estes endpoints leem e escrevem no CRM.
 */
const ORIGENS = [
  /^https:\/\/([a-z0-9-]+\.)*profissionaissa\.com(\.br)?$/,
  /^https:\/\/([a-z0-9-]+\.)*psapalestras\.com\.br$/,
  /^https:\/\/([a-z0-9-]+\.)*hs-sites\.com$/,          // preview de landing page do HubSpot
  /^https:\/\/psa-auto-curadoria[a-z0-9-]*\.vercel\.app$/,
  /^https:\/\/psasite\.vercel\.app$/,
];

export function cors(req, res) {
  const origem = req.headers.origin || '';
  const extra = (process.env.ORIGENS_EXTRA || '').split(',').map(s => s.trim()).filter(Boolean);
  if (ORIGENS.some(r => r.test(origem)) || extra.includes(origem)) {
    res.setHeader('Access-Control-Allow-Origin', origem);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');   // sendBeacon manda com credenciais
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'content-type, x-sessao');
  res.setHeader('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') { res.status(204).end(); return true; }
  return false;
}

// Quantas indicações vão para o cliente. Tunável por env sem mexer no código.
export const N_INDICACOES = Number(process.env.N_INDICACOES || 5);

/**
 * Escolhe as indicações que vão para o cliente a partir do arquivo da IA Curadoria.
 * No máximo UM nome PEDIDO pelo cliente (categoria 'pedido') entra, na frente. Depois vem
 * a curadoria: N=5 na mistura 1 permuta + 2 matriz + 2 melhor geral (sem permuta, 2 matriz
 * + 2 melhores, completando o que faltar na ordem melhores → matriz → permuta).
 * Total = até 1 pedido + até N. Devolver o máximo importa mais que a proporção exata.
 */
/* Tema feminino (Renato, 02/12/2026): briefing com Protagonismo Feminino (principal OU secundário),
 * Empoderamento/Empreendedorismo Feminino, Mulheres no Agronegócio, Dia da Mulher, ou que peça
 * "só mulheres" no texto -> a curadoria mostra SÓ palestrantes mulheres. Caso que motivou:
 * Agronegócio + Protagonismo Feminino voltou com 3 homens em 5. Nome pedido pelo cliente fica. */
const _semAcento = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const RE_TEMA_FEMININO = /protagonismo feminino|empoderamento feminino|empreendedorismo feminino|lideranca feminina|mulheres no agro|dia da mulher|mes da mulher/;
const RE_PEDE_MULHER = /\b(so|somente|apenas|exclusivamente)\s+(com\s+)?(palestrantes?\s+)?mulher(es)?\b|\bpalestrantes?\s+mulher(es)?\b|\bpalestrantes?\s+do\s+sexo\s+feminino\b/;
export function temaFeminino(b) {
  if (!b) return false;
  const temas = _semAcento([b.macroTema, b.macroTemaSecundario, b.microTema].join(' | '));
  if (RE_TEMA_FEMININO.test(temas)) return true;
  return RE_PEDE_MULHER.test(_semAcento([b.briefing, b.palestranteDesejado, b.motivacao].join(' | ')));
}

// gênero pelo texto que a própria automação escreveu sobre a pessoa ("ela entrega", "ele fala")
function _generoPeloTexto(n) {
  const t = ' ' + _semAcento([n.perfil, ...(n.porque || []), n.atencao].join(' ')).replace(/[^a-z]+/g, ' ') + ' ';
  const ela = (t.match(/ (ela|dela|especialista e mae|a palestrante|a autora|a fundadora|a ceo) /g) || []).length;
  const ele = (t.match(/ (ele|dele|o palestrante|o autor|o fundador|o ceo) /g) || []).length;
  if (ela > ele) return 'F';
  if (ele > ela) return 'M';
  return '';
}

/** Marca `genero` ('F' | 'M' | '') em cada nome: autodeclarado no HubSpot (palestrante_genero),
 *  senão o pronome do texto da automação. Nunca lança. */
export async function anexarGenero(lista) {
  const ids = [...new Set(lista.map(n => n.id_contato).filter(Boolean))];
  const doHs = new Map();
  try {
    for (let i = 0; i < ids.length; i += 100) {
      const r = await hs('/crm/v3/objects/contacts/batch/read', 'POST', { inputs: ids.slice(i, i + 100).map(id => ({ id })), properties: ['palestrante_genero'] });
      for (const c of r.results || []) {
        const g = _semAcento(c.properties?.palestrante_genero);
        if (/^mulher/.test(g)) doHs.set(String(c.id), 'F');
        else if (/^homem/.test(g)) doHs.set(String(c.id), 'M');
      }
    }
  } catch (e) { console.error('GENERO_HS_FALHOU', e.message); }
  for (const n of lista) n.genero = doHs.get(n.id_contato) || _generoPeloTexto(n);
  return lista;
}

/** Tema feminino: tira os homens (pedido do cliente fica) e põe quem não deu para saber no fim. */
export async function filtrarTemaFeminino(lista, briefing) {
  if (!temaFeminino(briefing) || !lista.length) return lista;
  await anexarGenero(lista);
  const fica = lista.filter(n => n.categoria === 'pedido' || n.genero !== 'M');
  console.log('TEMA_FEMININO', lista.length, '->', fica.length, lista.map(n => `${n.nome}:${n.genero || '?'}`).join(', '));
  return [...fica.filter(n => n.genero === 'F' || n.categoria === 'pedido'), ...fica.filter(n => !n.genero && n.categoria !== 'pedido')];
}

export function escolherIndicacoes(lista, n = N_INDICACOES) {
  const porCategoria = cat => lista.filter(x => x.categoria === cat);
  const pedidos = porCategoria('pedido').slice(0, 1);   // só um pedido do cliente
  const permuta = porCategoria('permuta');
  const matriz = porCategoria('matriz');
  const melhores = porCategoria('melhores');

  const cota = permuta.length
    ? { permuta: 1, matriz: 2, melhores: 2 }
    : { permuta: 0, matriz: 2, melhores: 2 };

  const mix = [
    ...permuta.slice(0, cota.permuta),
    ...matriz.slice(0, cota.matriz),
    ...melhores.slice(0, cota.melhores),
  ];
  // completa a mistura até N com o que sobrou, sem repetir
  if (mix.length < n) {
    const sobra = [...melhores, ...matriz, ...permuta].filter(x => !mix.includes(x));
    mix.push(...sobra.slice(0, n - mix.length));
  }

  // pedidos (todos) na frente, depois a mistura (até N); dedup por nome
  const vistos = new Set();
  const out = [];
  for (const x of [...pedidos, ...mix.slice(0, n)]) {
    const k = String(x.nome || '').toLowerCase();
    if (vistos.has(k)) continue;
    vistos.add(k);
    out.push(x);
  }
  return out;
}

/**
 * Anexa a foto de cada palestrante (por id_contato). Ordem: a propriedade
 * `mande_uma_foto_bem_bonita_pra_gente_` (URL limpa) e, se não houver, a 1ª imagem
 * da wiki do palestrante (a foto de perfil). Sem foto -> `foto` fica vazio (o front
 * mostra uma silhueta). Nunca lança: foto é enfeite, não pode derrubar o resultado.
 */
// URL que serve imagem direta. Exclui favicons, SVG e os redirects do HubSpot
// (signed-url-redirect/form-integrations devolvem HTML, não a imagem).
const _ehImagem = u => /^https?:\/\//i.test(u)
  && !/favicons|google\.com\/s2|\.svg(\?|$)|signed-url-redirect|form-integrations/i.test(u);

// redes sociais que extraímos do verbete (ordem de exibição no card fica no front)
const _REDES = [
  ['instagram', /https?:\/\/(?:www\.)?instagram\.com\/[^"'\s?<>]+/ig],
  ['linkedin', /https?:\/\/(?:[a-z]{2,3}\.)?linkedin\.com\/[^"'\s?<>]+/ig],
  ['youtube', /https?:\/\/(?:www\.)?(?:youtube\.com|youtu\.be)\/[^"'\s?<>]+/ig],
  ['facebook', /https?:\/\/(?:www\.)?facebook\.com\/[^"'\s?<>]+/ig],
  ['tiktok', /https?:\/\/(?:www\.)?tiktok\.com\/[^"'\s?<>]+/ig],
];
// exclui as redes da PRÓPRIA PSA (se aparecerem em header/footer do verbete)
const _ehRedePSA = u => /psa\.talk|profissionais-sa|profissionaissa|thebestspeaker/i.test(u);

// lê o verbete UMA vez: foto de perfil (1ª imagem) + redes sociais do palestrante
async function _dadosDaWiki(url) {
  const out = { foto: '', redes: {} };
  if (!/^https?:\/\//i.test(url)) return out;
  try {
    const html = await fetch(url, { signal: AbortSignal.timeout(4500) }).then(r => (r.ok ? r.text() : ''));
    out.foto = [...html.matchAll(/<img[^>]+src="([^"]+)"/gi)].map(m => m[1]).find(_ehImagem) || '';
    for (const [rede, re] of _REDES) {
      const hit = (html.match(re) || []).find(u => !_ehRedePSA(u));
      if (hit) out.redes[rede] = hit;
    }
  } catch (e) { /* verbete off/erro -> sem foto/redes */ }
  return out;
}

export async function anexarFotos(indicacoes) {
  const ids = [...new Set((indicacoes || []).map(i => String(i.id_contato || '').trim()).filter(x => /^\d+$/.test(x)))];
  if (!ids.length) return indicacoes;

  const byId = {};
  try {
    const r = await hs('/crm/v3/objects/contacts/batch/read', 'POST', {
      properties: ['mande_uma_foto_bem_bonita_pra_gente_', 'palestrante_wiki_url', 'palestrante_wiki_apresentacao_url'],
      inputs: ids.map(id => ({ id })),
    });
    for (const c of (r.results || [])) byId[c.id] = c.properties || {};
  } catch (e) { console.error('batch de contatos p/ foto falhou:', e.message); }

  await Promise.all((indicacoes || []).map(async (ind) => {
    const p = byId[String(ind.id_contato || '')] || {};
    // verbete: foto de perfil + redes sociais (uma busca só)
    const wiki = await _dadosDaWiki(String(p.palestrante_wiki_url || '').trim());
    // 1) foto da WIKI (curada e confiável); 2) fallback: foto do cadastro (URL de imagem direta)
    if (wiki.foto) ind.foto = wiki.foto;
    else { const direta = String(p.mande_uma_foto_bem_bonita_pra_gente_ || '').trim(); if (_ehImagem(direta)) ind.foto = direta; }
    // redes sociais do palestrante (só as que o verbete tem)
    if (wiki.redes && Object.keys(wiki.redes).length) ind.redes = wiki.redes;
    // link da wiki (badge "W." no card): prefere a versão de APRESENTAÇÃO (peça limpa
    // pro cliente); cai na wiki interna só se não houver apresentação.
    const _wikiLink = String(p.palestrante_wiki_apresentacao_url || '').trim() || String(p.palestrante_wiki_url || '').trim();
    if (/^https?:\/\//i.test(_wikiLink)) ind.wiki = _wikiLink;
  }));
  return indicacoes;
}

// Enriquecimento LEVE: só o link da wiki (badge "W."), sem re-baixar o verbete.
// Usado pra curadorias já geradas (antes do campo `wiki` existir): busca só as duas
// propriedades por id, num batch. Prefere a apresentação; cai na wiki interna.
export async function anexarWikiLinks(indicacoes) {
  const pendentes = (indicacoes || []).filter(i => !i.wiki);
  const ids = [...new Set(pendentes.map(i => String(i.id_contato || '').trim()).filter(x => /^\d+$/.test(x)))];
  if (!ids.length) return indicacoes;
  const byId = {};
  try {
    const r = await hs('/crm/v3/objects/contacts/batch/read', 'POST', {
      properties: ['palestrante_wiki_url', 'palestrante_wiki_apresentacao_url'],
      inputs: ids.map(id => ({ id })),
    });
    for (const c of (r.results || [])) byId[c.id] = c.properties || {};
  } catch (e) { console.error('batch de wiki-links falhou:', e.message); }
  for (const ind of pendentes) {
    const p = byId[String(ind.id_contato || '')] || {};
    const link = String(p.palestrante_wiki_apresentacao_url || '').trim() || String(p.palestrante_wiki_url || '').trim();
    if (/^https?:\/\//i.test(link)) ind.wiki = link;
  }
  return indicacoes;
}

// Status de DOCUMENTAÇÃO (selo verde/vermelho no card): lido FRESCO a cada load,
// NÃO cacheado, porque muda no HubSpot ao longo do tempo. Propriedade booleana
// `palestrante_documentacao_disponivel` (marcado/true/sim = disponível).
// No mesmo batch também marca CONTATO DE TESTE (slug começando com "teste") em
// `ind._teste`, pra o resultado filtrar (contato de teste não pode vazar pro cliente).
export async function anexarDocStatus(indicacoes) {
  for (const ind of (indicacoes || [])) { ind.docDisponivel = false; ind._teste = false; ind.nps = null; ind.depoimentos = []; }
  const ids = [...new Set((indicacoes || []).map(i => String(i.id_contato || '').trim()).filter(x => /^\d+$/.test(x)))];
  if (!ids.length) return indicacoes;
  const byId = {};
  try {
    const r = await hs('/crm/v3/objects/contacts/batch/read', 'POST', {
      properties: ['palestrante_documentacao_disponivel', 'slug', 'palestrante_nps', 'palestrante_depoimentos'],
      inputs: ids.map(id => ({ id })),
    });
    for (const c of (r.results || [])) byId[c.id] = c.properties || {};
  } catch (e) { console.error('batch de doc-status falhou:', e.message); }
  for (const ind of (indicacoes || [])) {
    const p = byId[String(ind.id_contato || '')] || {};
    const v = String(p.palestrante_documentacao_disponivel || '').trim().toLowerCase();
    ind.docDisponivel = /^(true|sim|yes|1|dispon)/.test(v);
    ind._teste = /^teste[-_ ]/i.test(String(p.slug || '').trim());
    const nps = String(p.palestrante_nps == null ? '' : p.palestrante_nps).trim();
    ind.nps = nps !== '' ? nps : null;
    // Até 5 depoimentos, gravados pelo workflow "Roster NPS" do n8n. Vêm por
    // aqui, e não pelo Redis, porque o Redis da LP é outro: a chave do arquivo
    // central (pcur:pal:*) não existe nele. O HubSpot é o que os dois lados veem.
    ind.depoimentos = [];
    try {
      const lista = JSON.parse(p.palestrante_depoimentos || '[]');
      if (Array.isArray(lista)) {
        ind.depoimentos = lista
          .filter((x) => x && String(x.texto || '').trim())
          .map((x) => ({
            texto: String(x.texto).trim(),
            autor: x.autor || null,
            cargo: x.cargo || null,
            empresa: x.empresa || null,
            origem: x.origem === 'contratante' ? 'contratante' : 'plateia',
            data: x.data || null,
          }));
      }
    } catch (e) { /* campo com lixo: segue sem depoimento, não derruba o card */ }
  }
  return indicacoes;
}

// Propriedade de negócio onde a automação grava os 5 nomes da IA Curadoria.
// Nome configurável para não travar o produto numa escolha minha.
export const PROP_NOMES = process.env.PROP_CURADORIA_NOMES || 'ia_curadoria_nomes';

// Limpa os nomes já publicados no negócio (antes de uma REFAÇÃO): sem isso, um nome que
// sobrou da rodada anterior (a automação grava ~6, mostramos 5) apareceria na hora como se
// fosse a refação, antes de o n8n regenerar. Zera para a tela esperar os nomes novos. Nunca lança.
export async function limparNomesDoNegocio(dealId) {
  if (!dealId) return false;
  try {
    await hs(`/crm/v3/objects/deals/${dealId}`, 'PATCH', { properties: { [PROP_NOMES]: '' } });
    return true;
  } catch (e) { console.error('limparNomesDoNegocio falhou:', e.message); return false; }
}

/**
 * Lê do negócio o que a automação da IA Curadoria deixou.
 * `nomes` é a fonte da verdade; o link fica só como referência interna.
 */
export async function curadoriaDoNegocio(negocioId) {
  const d = await hs(`/crm/v3/objects/deals/${negocioId}?properties=ia_curadoria_link,${PROP_NOMES}`, 'GET');
  return {
    link: d.properties?.ia_curadoria_link || null,
    nomesBruto: d.properties?.[PROP_NOMES] || null,
  };
}

/**
 * Interpreta o conteúdo da propriedade. Aceita JSON (formato preferido) e,
 * como rede, texto em linhas "categoria: nome" — automação que escreve texto
 * puro não pode derrubar a entrega.
 */
export function lerNomes(bruto) {
  if (!bruto || !String(bruto).trim()) return [];
  const texto = String(bruto).trim();

  // Ponto único de entrada do texto da automação: tudo que vem daqui é lavado
  // antes de existir no sistema. O nome do palestrante é o único campo intocado.
  const limpar = t => semTravessao(semTermosInternos(semNumerosInternos(t)));

  const normalizar = n => {
    const cru = [n.valor, n.cache, n.cachê, n.perfil, n.atencao, n.atenção,
      Array.isArray(n.porque) ? n.porque.join(' ') : n.porque, n.justificativa]
      .filter(Boolean).join(' ');
    return {
      nome: String(n.nome || n.name || n.palestrante || '').trim(),
      categoria: categoriaCanonica(n.categoria || n.tipo || n.origem || ''),
      // extraído ANTES de limpar: o filtro de cifras apagaria o número
      faixa: faixaDeValor(valorEmReais(cru)),
      // valor de venda EXATO da automação (mostrado ao cliente por decisão do time).
      // Não passa pelo semNumerosInternos; troca o traço do intervalo por "a".
      valorVenda: String(n.valor_venda ?? n.valorVenda ?? n.valor_de_venda ?? '')
        .replace(/\s*[–—-]\s*/, ' a ').replace(/\s{2,}/g, ' ').trim()
        .replace(/^(.+?) a \1$/, '$1'),   // Essencial: mínimo = máximo (cachê) -> um valor só
      perfil: limpar(n.perfil),
      porque: comFaixa(
        (Array.isArray(n.porque) ? n.porque.filter(Boolean).map(String)
          : String(n.porque || n.justificativa || '').split('\n'))
          .map(s => limpar(s)).filter(Boolean),
        faixaDeValor(valorEmReais(cru)),
      ),
      atencao: limpar(n.atencao || n.atenção),
      aderencia: String(n.aderencia || '').trim(),
      // Caminho A: a IA Curadoria entrega o id do contato no HubSpot junto do nome.
      // O disparo de disponibilidade usa isso para achar o contato certo sem casar por
      // nome (que é furado: no HubSpot o Drauzio é firstname "Dr" / lastname "Drauzio
      // Varella"). Nunca vai para o cliente — paraCliente() o remove.
      id_contato: String(n.id_contato ?? n.idContato ?? n.contactId ?? '').trim(),
    };
  };

  try {
    const j = JSON.parse(texto);
    const lista = Array.isArray(j) ? j : (j.nomes || j.palestrantes || j.indicacoes || []);
    return lista.map(normalizar).filter(n => n.nome);
  } catch {
    return lerTextoDaAutomacao(texto, normalizar);
  }
}

// Formato que a automação de fato escreve:
//   Permuta: Fulano de Tal
//     - motivo
//     - motivo
//   Melhor geral: Beltrano
//     - motivo
// A categoria pode ter mais de uma palavra ("Melhor geral"), e os motivos vêm
// como marcadores nas linhas seguintes até o próximo cabeçalho.
const RE_CABECALHO = /^\s*(pedido(?:\s+do\s+cliente)?|permutas?|matriz(?:es)?|melhor(?:es)?(?:\s+geral)?|top(?:\s+\w+)?)\s*[:\-—]\s*(.+?)\s*$/i;
const RE_MOTIVO = /^\s*[-–—•*]\s+(.+?)\s*$/;

function lerTextoDaAutomacao(texto, normalizar) {
  const blocos = [];
  let atual = null;

  for (const linha of texto.split('\n')) {
    // Caminho A no formato texto: id do contato opcional no fim do cabeçalho,
    // ex. "Permuta: Fulano de Tal [id:140227412350]". Extraído antes de casar a
    // categoria para não sujar o nome; retrocompatível (linha sem id continua valendo).
    let idContato = '';
    const semId = linha.replace(/\s*\[id:\s*(\d+)\s*\]\s*$/i, (_m, g) => { idContato = g; return ''; });
    const cab = semId.match(RE_CABECALHO);
    if (cab) {
      if (atual) blocos.push(atual);
      atual = { categoria: cab[1], nome: cab[2], id_contato: idContato, porque: [] };
      continue;
    }
    // linha "Valor de venda: R$ X – R$ Y" (vem logo abaixo do cabeçalho)
    const vv = linha.match(/^\s*valor\s+de\s+venda\s*[:\-]\s*(.+?)\s*$/i);
    if (vv && atual) { atual.valor_venda = vv[1]; continue; }
    const motivo = linha.match(RE_MOTIVO);
    if (motivo && atual) atual.porque.push(motivo[1]);
  }
  if (atual) blocos.push(atual);

  return blocos
    .map(b => normalizar({ ...b, porque: b.porque.join('\n') }))
    .filter(n => n.nome && n.categoria);
}

/**
 * Ajusta os motivos agora que a faixa aparece no card.
 * O filtro de cifras deixa "valor sob proposta" no meio da frase; com a faixa
 * disponível, ela entra no lugar. Motivo que só falava do preço é descartado —
 * repetir o que o card já mostra rouba espaço de argumento de verdade.
 */
function comFaixa(motivos, faixa) {
  return motivos
    .map(m => (faixa ? m.replace(/valor sob proposta/gi, faixa) : m))
    .filter(m => {
      if (!faixa) return true;
      const semValor = m.replace(faixa, '').replace(/[^\wÀ-ÿ]/g, ' ').trim();
      return semValor.split(/\s+/).filter(p => p.length > 2).length >= 3;
    });
}

/**
 * Primeiro valor em reais encontrado no texto da automação.
 * Aceita "R$ 8.500", "R$ 8.500,00", "R$ 12 mil", "R$ 1,2 milhão".
 */
export function valorEmReais(texto) {
  // "milh..." antes de "mil": na alternância o primeiro que casa vence, e "mil"
  // é prefixo de "milhão" — invertido, R$ 1,2 milhão viraria R$ 1.200.
  const m = String(texto || '').match(/R\$\s?(\d[\d.]*(?:,\d+)?)\s*(milh(?:ão|ões)|mil|k)?/i);
  if (!m) return null;
  const numero = parseFloat(m[1].replace(/\./g, '').replace(',', '.'));
  if (!Number.isFinite(numero)) return null;
  const escala = /^(mil|k)$/i.test(m[2] || '') ? 1000 : /milh/i.test(m[2] || '') ? 1e6 : 1;
  return Math.round(numero * escala);
}

/**
 * Converte o cachê numa faixa. O cliente se localiza sem que a PSA entregue o
 * valor exato — que é a posição de negociação dela.
 */
export function faixaDeValor(reais) {
  if (!reais || reais <= 0) return null;
  if (reais <= 5000) return 'até R$ 5 mil';
  if (reais <= 10000) return 'entre R$ 5 e 10 mil';
  if (reais <= 20000) return 'entre R$ 10 e 20 mil';
  if (reais <= 50000) return 'entre R$ 20 e 50 mil';
  if (reais <= 100000) return 'entre R$ 50 e 100 mil';
  return 'acima de R$ 100 mil';
}

const categoriaCanonica = v => {
  const s = String(v).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  if (s.startsWith('pedido')) return 'pedido';   // nome que o cliente pediu explicitamente
  if (s.startsWith('permut')) return 'permuta';
  if (s.startsWith('matriz')) return 'matriz';
  if (s.startsWith('melhor') || s.startsWith('top')) return 'melhores';
  return s;
};

export function lerCorpo(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  return new Promise((ok, falha) => {
    let s = '';
    req.on('data', d => { s += d; if (s.length > 1e6) falha(new Error('corpo grande demais')); });
    req.on('end', () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { falha(e); } });
  });
}

/**
 * Versão do resultado que pode sair para o cliente.
 * `dados` guarda o registro bruto do palestrante (contratações, ticket, plateia) —
 * serve para a nota interna no HubSpot e para auditoria, e não pode ir no JSON da
 * resposta, senão vaza no devtools mesmo sem aparecer na tela.
 */
export function paraCliente(resultado) {
  return {
    leitura: resultado.leitura,
    incompleto: resultado.incompleto || false,   // veio com menos de 3 (curador completa)
    // `categoria` diz se o nome veio de permuta — saber que a PSA não paga cachê
    // àquele palestrante é informação comercial nossa, não do cliente.
    indicacoes: resultado.indicacoes.map(({ dados, id, categoria, id_contato, lineItemId, porqueIA, porqueTentadoEm, ...visivel }) => visivel),
  };
}

/** O que o cliente vê antes de pagar: perfil e primeira linha, o resto fica no cofre. */
export function teaser(resultado) {
  return {
    leitura: resultado.leitura,
    indicacoes: resultado.indicacoes.map(i => ({
      perfil: i.perfil,
      aderencia: i.aderencia,
      primeiroMotivo: i.porque[0],
      motivosOcultos: i.porque.length - 1,
    })),
  };
}

/**
 * Palestrante não é registro próprio no CRM: é opção do dropdown do negócio, e no
 * comercial existe como PRODUTO — os 32 mil itens de linha do portal todos carregam
 * hs_product_id. Para criar item de linha da Auto Curadoria, então, é preciso achar
 * o produto do nome indicado.
 *
 * Resolvido em runtime, e não num mapa gerado no build, porque a base de produtos é
 * feita à mão e muda todo dia (3.579 produtos para ~590 palestrantes do roster, com
 * "TANIA GENGO", "Kátia Stocco Smole" e "Danilo" convivendo). Mapa gerado nasceria
 * velho; busca por nome erra igual, mas erra na hora e dá para avisar.
 *
 * Quando não resolve — zero resultado ou mais de um — devolve null em vez de chutar:
 * vincular o palestrante errado faz o time pesquisar disponibilidade de outra pessoa.
 */
// Chave de comparação de nome: reusa semAcento e ainda achata pontuação e espaço
// repetido, para "Maria  De Souza-Lima" e "maria de souza lima" caírem no mesmo lugar.
export const chaveDeNome = s => semAcento(String(s || '')).replace(/[^a-z0-9]+/g, ' ').trim();

const CHAVE_INDICE = 'auto-curadoria:produtos';

/**
 * Índice chaveDeNome -> ids de produto, para a segunda tentativa do match.
 * Existe porque o nome que a curadoria mostra vem do slug do dropdown de negócio, e o
 * slug perdeu o acento — `build-dataset.mjs` documenta isso ("Giovane Gavio",
 * "Joao Kepler"). O EQ da API compara o valor gravado, então acento faltando derruba
 * boa parte da base; comparar sem acento resolve a classe inteira de uma vez.
 *
 * Cacheado 24h no Redis que o app já usa: montar custa ~36 páginas e só vale uma vez
 * por dia. Índice incompleto NÃO é cacheado — 24h com metade dos produtos faria o
 * match falhar para nome que existe, e ninguém entenderia por quê.
 */
async function indiceDeProdutos() {
  const cache = await redis().get(CHAVE_INDICE);
  if (cache) return JSON.parse(cache);

  const idx = {};
  let after, paginas = 0, completo = false;
  const limite = Date.now() + 8000;          // a requisição do cliente não pode expirar aqui
  do {
    const r = await hs(`/crm/v3/objects/products?limit=100&properties=name${after ? `&after=${after}` : ''}`, 'GET');
    for (const p of r.results || []) {
      const k = chaveDeNome(p.properties?.name);
      if (k) (idx[k] = idx[k] || []).push(p.id);
    }
    after = r.paging?.next?.after;
    if (!after) completo = true;
  } while (after && ++paginas < 60 && Date.now() < limite);

  if (completo) await redis().set(CHAVE_INDICE, JSON.stringify(idx), 'EX', 60 * 60 * 24);
  return idx;
}

export async function produtoPorNome(nome) {
  const busca = String(nome || '').trim();
  if (!busca) return null;

  // 1ª tentativa: nome exato. Resolve a maioria numa chamada, sem montar índice.
  const r = await hs('/crm/v3/objects/products/search', 'POST', {
    filterGroups: [{ filters: [{ propertyName: 'name', operator: 'EQ', value: busca }] }],
    properties: ['name'],
    limit: 2,
  });
  if (r.total === 1) return r.results[0].id;

  // 2ª tentativa: sem acento e sem pontuação, contra o índice.
  const ids = (await indiceDeProdutos())[chaveDeNome(busca)] || [];
  return ids.length === 1 ? ids[0] : null;
}

/**
 * Cria um item de linha por palestrante selecionado, associado ao negócio.
 * Sem preço: ao vincular hs_product_id o HubSpot copia o cachê do produto, que é
 * como o time já faz. Quantidade 1, igual ao padrão do portal.
 *
 * Nunca lança: o pedido do cliente não pode falhar porque a base de produtos está
 * suja. Devolve o que vinculou e o que não, para a nota dizer ao time o que sobrou
 * para vincular à mão.
 */
// Produto pelo SLUG do contato (03/12/2026, caso COCAPEC): o nome falha quando há produto
// duplicado ("Fabiano Salgado" tem 4, "Emanuel Curi" 2) ou com nome diferente (Jairo
// Martiniano é o produto "Jairo"). O slug do contato é o mesmo do produto certo.
// Mais de um produto com o mesmo slug: fica o mais antigo (o original; os outros são cópias).
async function produtoPorContato(idContato) {
  if (!/^\d+$/.test(String(idContato || ''))) return null;
  const c = await hs(`/crm/v3/objects/contacts/${idContato}?properties=slug`, 'GET');
  const slug = String(c.properties?.slug || '').trim();
  if (!slug) return null;
  const r = await hs('/crm/v3/objects/products/search', 'POST', {
    filterGroups: [{ filters: [{ propertyName: 'slug', operator: 'EQ', value: slug }] }],
    properties: ['slug'], sorts: [{ propertyName: 'createdate', direction: 'ASCENDING' }], limit: 1,
  });
  return r.results?.[0]?.id || null;
}

// `nomes`: lista de nomes OU de indicações ({ nome, id_contato }). Com id_contato tenta o slug primeiro.
export async function criarItensDeLinha(negocioId, nomes) {
  const vinculados = [], semProduto = [], ids = [];
  // produto que já é item de linha no negócio não ganha outro (clique duplo, pedido repetido)
  const jaNoNegocio = new Set();
  try {
    const assoc = await hs(`/crm/v4/objects/deals/${negocioId}/associations/line_items?limit=100`, 'GET');
    const lis = (assoc.results || []).map(r => ({ id: String(r.toObjectId) }));
    if (lis.length) {
      const r = await hs('/crm/v3/objects/line_items/batch/read', 'POST', { properties: ['hs_product_id'], inputs: lis });
      for (const li of (r.results || [])) if (li.properties?.hs_product_id) jaNoNegocio.add(String(li.properties.hs_product_id));
    }
  } catch (e) { console.error('leitura dos itens de linha do negócio falhou:', e.message); }
  for (const item of nomes) {
    const nome = typeof item === 'string' ? item : item.nome;
    try {
      let produtoId = null;
      if (typeof item === 'object') {
        try { produtoId = await produtoPorContato(item.id_contato); }
        catch (e) { console.error(`produto de ${nome} pelo slug falhou:`, e.message); }
      }
      if (!produtoId) produtoId = await produtoPorNome(nome);
      if (!produtoId) { semProduto.push(nome); continue; }
      if (jaNoNegocio.has(String(produtoId))) { vinculados.push(nome); continue; }
      jaNoNegocio.add(String(produtoId));
      const criado = await hs('/crm/v3/objects/line_items', 'POST', {
        properties: { hs_product_id: produtoId, quantity: '1' },
        associations: [{
          to: { id: String(negocioId) },
          types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 20 }],
        }],
      });
      vinculados.push(nome);
      if (criado?.id) ids.push(String(criado.id));
    } catch (e) {
      console.error(`item de linha de ${nome} falhou:`, e.message);
      semProduto.push(nome);
    }
  }
  // `ids`: itens que a PRÓPRIA ferramenta criou. O curador humano ignora esses (não viram card).
  return { vinculados, semProduto, ids };
}

/* ── Curador humano (03/12/2026, pedido do Renato) ──────────────────────────
 * O vendedor põe no negócio da Auto Curadoria, como ITEM DE LINHA, um palestrante que a
 * IA não trouxe. Na próxima abertura o cliente vê esse nome como card, depois dos nomes
 * da IA, com o selo "Um curador humano da PSA te ajudou aqui".
 *
 * - Texto do card = descrição do item de linha, uma ideia por linha (vazia = só o selo).
 * - Produto -> contato pelo `slug` (produto e contato têm o mesmo); sem slug, pelo nome,
 *   e só quando a busca devolve UM palestrante (vincular errado dispara WhatsApp pra outro).
 * - Faixa de valor pelo preço do item (nunca o valor exato: é o cachê).
 * - Ignora o que já está na lista: itens que a ferramenta criou, mesmo contato ou mesmo
 *   nome de uma indicação da IA, e nomes que o cliente descartou na refação.
 *
 * Devolve null se a leitura falhar (quem chama não mexe na lista), senão a lista de
 * indicações humanas encontradas, cada uma com `lineItemId`.
 */
const _titulo = s => (s === s.toUpperCase()
  ? s.toLowerCase().replace(/(^|\s)(\p{L})/gu, (_m, a, b) => a + b.toUpperCase()).replace(/\b(De|Da|Do|Das|Dos|E)\b/g, p => p.toLowerCase())
  : s);

export async function curadoresHumanos(negocioId, excluir = {}) {
  const exIds = excluir.ids || new Set(), exNomes = excluir.nomes || new Set(), exItens = excluir.itens || new Set();
  let itens;
  try {
    const assoc = await hs(`/crm/v4/objects/deals/${negocioId}/associations/line_items?limit=100`, 'GET');
    const ids = (assoc.results || []).map(r => String(r.toObjectId)).filter(i => !exItens.has(i));
    if (!ids.length) return [];
    const r = await hs('/crm/v3/objects/line_items/batch/read', 'POST', {
      properties: ['name', 'description', 'hs_product_id', 'price', 'createdate', 'id_da_proposta'],
      inputs: ids.map(id => ({ id })),
    });
    // item com id_da_proposta nasceu do gerador de proposta (prévia/final automática), não
    // de um vendedor: nunca vira card de curador humano (caso Softville 69018072690, 04/12/2026)
    itens = (r.results || [])
      .map(li => ({ id: String(li.id), ...(li.properties || {}) }))
      .filter(li => li.hs_product_id && !String(li.id_da_proposta || '').trim() && !exNomes.has(chaveDeNome(li.name)))
      .sort((a, b) => String(a.createdate || '').localeCompare(String(b.createdate || '')));
  } catch (e) { console.error('curador humano: leitura dos itens de linha falhou:', e.message); return null; }
  if (!itens.length) return [];

  // produto -> slug (+ preço de reserva, se o item vier sem)
  const prod = {};
  try {
    const r = await hs('/crm/v3/objects/products/batch/read', 'POST', {
      properties: ['name', 'slug', 'price'],
      inputs: [...new Set(itens.map(li => String(li.hs_product_id)))].map(id => ({ id })),
    });
    for (const p of (r.results || [])) prod[String(p.id)] = p.properties || {};
  } catch (e) { console.error('curador humano: leitura dos produtos falhou:', e.message); return null; }

  // slug -> contato (uma busca para todos)
  const slugs = [...new Set(itens.map(li => String(prod[li.hs_product_id]?.slug || '').trim()).filter(Boolean))];
  const porSlug = {};
  if (slugs.length) {
    try {
      const r = await hs('/crm/v3/objects/contacts/search', 'POST', {
        filterGroups: [{ filters: [{ propertyName: 'slug', operator: 'IN', values: slugs }] }],
        properties: ['slug'], limit: 100,
      });
      for (const c of (r.results || [])) {
        const s = String(c.properties?.slug || '').trim();
        porSlug[s] = porSlug[s] ? 'DUPLICADO' : String(c.id);
      }
    } catch (e) { console.error('curador humano: busca por slug falhou:', e.message); return null; }
  }

  const limpar = t => semTravessao(semTermosInternos(semNumerosInternos(t)));
  const saida = [];
  for (const li of itens) {
    const p = prod[li.hs_product_id] || {};
    const nome = _titulo(String(li.name || p.name || '').trim());
    if (!nome) continue;
    let idContato = porSlug[String(p.slug || '').trim()];
    if (idContato === 'DUPLICADO') idContato = '';
    if (!idContato) {
      // sem slug no produto: tenta pelo nome, aceitando só um palestrante (contato com slug)
      try {
        const r = await hs('/crm/v3/objects/contacts/search', 'POST', {
          query: nome, properties: ['slug'], limit: 5,
          filterGroups: [{ filters: [{ propertyName: 'slug', operator: 'HAS_PROPERTY' }] }],
        });
        const comSlug = (r.results || []).filter(c => String(c.properties?.slug || '').trim());
        if (comSlug.length === 1) idContato = String(comSlug[0].id);
      } catch (e) { console.error(`curador humano: busca de ${nome} pelo nome falhou:`, e.message); }
    }
    if (!idContato) { console.error(`curador humano: ${nome} (item ${li.id}) sem contato; não vira card`); continue; }
    if (exIds.has(idContato)) continue;   // a IA já trouxe essa pessoa
    const porque = String(li.description || '')
      .replace(/<br\s*\/?>|<\/p>|<\/li>/gi, '\n').replace(/<[^>]+>/g, '')
      .split('\n').map(s => limpar(s.replace(/^\s*[-–—•*]\s*/, ''))).filter(Boolean);
    const preco = Number(li.price || p.price || 0);
    saida.push({
      nome, categoria: 'humano', curadorHumano: true, lineItemId: li.id,
      id_contato: idContato, perfil: '', aderencia: 'alta', porque,
      faixa: faixaDeValor(preco), valorVenda: '',
    });
  }
  return saida;
}

/**
 * Aprendizado da IA: guarda cada nome que o humano trouxe e a IA não. Lista no Redis
 * (`ac:curador-humano:log`, para medir a acurácia da curadoria) + nota no negócio.
 * Nunca lança.
 */
export async function registrarCuradorHumano({ curadoria, negocioId, produto, nomesIA, humanos }) {
  const em = new Date().toISOString();
  for (const h of humanos) {
    try {
      await redis().lpush('ac:curador-humano:log', JSON.stringify({
        em, curadoria, negocioId, produto: produto || null,
        nome: h.nome, id_contato: h.id_contato, lineItemId: h.lineItemId, nomesIA,
      }));
    } catch (e) { console.error('log do curador humano falhou:', e.message); }
  }
  if (negocioId && humanos.length) {
    try {
      await nota(negocioId, [
        'AUTO CURADORIA | CURADOR HUMANO',
        `Entrou na curadoria do cliente, com o selo de curador humano: ${humanos.map(h => h.nome).join(', ')}.`,
        `A IA não tinha trazido. Nomes da IA: ${nomesIA.join(', ') || '(nenhum)'}.`,
        `Curadoria: ${curadoria}`,
      ].join('\n'));
    } catch (e) { console.error('nota do curador humano falhou:', e.message); }
  }
}

/* ── Disparo da pesquisa de disponibilidade (WhatsApp) ──────────────────────
 * Reaproveita o pipeline do palestrantes-app: grava os campos pesq_* + o gatilho
 * pesq_disparar=true NO CONTATO do palestrante; o workflow "disparo whats palestrante"
 * (HubSpot) espera ~5min, envia o WhatsApp e cria o tíquete. Aqui NÃO criamos tíquete
 * nem enviamos WhatsApp — só fazemos o staging.
 *
 * A identidade vem do id_contato que a IA Curadoria grava junto do nome (Caminho A),
 * então não há casamento de nome no HubSpot.
 */
const CONTACT_TRIGGER = 'pesq_disparar';

const _fmtDataBR = v => {
  const s = String(v || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s.split('-').reverse().join('/') : (s || '-');
};

// controle de duplicidade, no MESMO formato do palestrantes-app ("dealId=assinatura")
function _parseSigs(text) {
  const map = {};
  String(text || '').split('\n').forEach(l => {
    const i = l.indexOf('=');
    if (i > 0) map[l.slice(0, i).trim()] = l.slice(i + 1).trim();
  });
  return map;
}
const _serializeSigs = map => Object.keys(map).map(k => `${k}=${map[k]}`).join('\n');

// para E.164 (+55…); vazio quando não dá para inferir — igual à filosofia do resto do app
function _normalizePhone(v) {
  let s = String(v || '').trim();
  if (s.startsWith('+')) return '+' + s.slice(1).replace(/\D/g, '');
  s = s.replace(/\D/g, '');
  if (!s) return '';
  if (s.startsWith('55') && (s.length === 12 || s.length === 13)) return `+${s}`;
  if (s.length === 10 || s.length === 11) return `+55${s}`;
  return `+${s}`;
}

/**
 * Dispara a pesquisa de disponibilidade para cada palestrante escolhido.
 * `indicacoes` são os objetos escolhidos (têm nome + id_contato). Nunca lança:
 * o pedido do cliente não pode falhar por causa do disparo. Devolve o que disparou,
 * o que não tinha contato e o que já estava disparado (dedup).
 */
export async function dispararDisponibilidade(negocioId, indicacoes, briefing, datas) {
  const disparados = [], semContato = [], semTelefone = [], jaDisparado = [], falhas = [];

  // dados do evento — iguais para todos os palestrantes deste negócio, montados uma vez
  const local = [
    briefing.localEvento,
    [briefing.cidade, briefing.local].filter(Boolean).join('/'), // briefing.local = ESTADO
  ].filter(Boolean).join(' — ');
  // o macro tema vem com a numeração da lista do HubSpot ("16. VENDAS"); no tíquete e na
  // mensagem ao palestrante vai só o nome (Renato, 04/12/2026)
  const _semNumero = (t) => String(t || '').replace(/^\s*\d+\s*[.)\-–—]\s*/, '').trim();
  const tema = [briefing.macroTema, briefing.microTema].map(_semNumero).filter(Boolean).join(' — ');
  // o palestrante precisa saber PARA QUAL empresa é a palestra (empresaPalestra); só se
  // o cliente não informou, cai na empresa que fez o briefing (a compradora).
  const empresaCliente = (briefing.empresaPalestra || briefing.empresa || '').trim();
  const obs = [
    datas ? `Datas desejadas: ${datas}.` : '',
    `Solicitado por ${empresaCliente} via Auto Curadoria.`.replace(/\s+/g, ' ').trim(),
  ].filter(Boolean).join(' ');

  // a data do evento pode não estar no briefing ("a definir"); nesse caso usamos a data
  // que o cliente informou ao solicitar disponibilidade (datas, já em DD/MM/AAAA).
  const _dataEvento = _fmtDataBR(briefing.data);
  const ev = {
    // pesq_cliente só entra no NOME do tíquete (fluxo 1838778628: "tipo - palestrante - pesq_cliente");
    // a mensagem ao palestrante usa o pesq_resumo. Essencial ganha a marca para a agenda (Gabriela
    // Miranda) separar os pedidos (Renato, 04/12/2026).
    pesq_cliente: (empresaCliente || '-') + (briefing.produto === 'essencial' ? ' | Auto Curadoria Essencial' : ''),
    // nome limpo: o fluxo de tíquetes do HubSpot (não corta texto) remonta o nome do tíquete
    // Essencial como "AUTO CURADORIA ESSENCIAL | Disponibilidade - palestrante - empresa"
    pesq_cliente_empresa: empresaCliente || '-',
    pesq_formato: briefing.formato || '-',
    pesq_tema: tema || '-',
    pesq_publico: briefing.publicoAlvo || '-',
    pesq_data: (_dataEvento && _dataEvento !== '-') ? _dataEvento : (String(datas || '').trim() || '-'),
    pesq_horario: briefing.horario || '-',
    pesq_local: local || '-',
    pesq_duracao: briefing.duracao || '-',
    pesq_ingresso: briefing.vendaIngresso || '-',
    pesq_obs: obs || '-',
  };
  const resumo = [
    `🤝 Cliente: ${empresaCliente || '-'}`,   // sem a marca Essencial: isto vai ao palestrante
    `🎟️ Formato do evento: ${ev.pesq_formato}`,
    `🎯 Tema: ${ev.pesq_tema}`,
    `👥 Perfil do público: ${ev.pesq_publico}`,
    `📅 Data: ${ev.pesq_data}`,
    `🕐 Horário: ${ev.pesq_horario}`,
    `📍 Local: ${ev.pesq_local}`,
    `⏱️ Duração: ${ev.pesq_duracao}`,
    `🎫 Venda de ingresso: ${ev.pesq_ingresso}`,
    `📝 Observações: ${ev.pesq_obs}`,
  ].join('\n');
  const sig = `${ev.pesq_data}||${ev.pesq_local}`;

  // dono do negócio → o workflow copia para dono_negocio do tíquete (opcional)
  let dealOwner = '';
  try {
    const d = await hs(`/crm/v3/objects/deals/${negocioId}?properties=hubspot_owner_id`, 'GET');
    dealOwner = String(d.properties?.hubspot_owner_id || '').trim();
  } catch (e) { console.error('leitura do dono do negócio falhou:', e.message); }

  for (const ind of indicacoes) {
    const contatoId = String(ind.id_contato || '').trim();
    if (!/^\d+$/.test(contatoId)) { semContato.push(ind.nome); continue; }
    try {
      // lê estado atual: assinaturas (dedup) + telefone do próprio contato do palestrante
      let atual = {};
      try {
        const c = await hs(
          `/crm/v3/objects/contacts/${contatoId}?properties=pesq_assinaturas,phone,hs_whatsapp_phone_number,pesq_disparar`,
          'GET',
        );
        atual = c.properties || {};
      } catch (e) { console.error(`leitura do contato ${contatoId} falhou:`, e.message); }

      const sigs = _parseSigs(atual.pesq_assinaturas || '');
      // dedup: mesma data+local já disparada para este palestrante+negócio? não repete
      if (sigs[String(negocioId)] === sig) { jaDisparado.push(ind.nome); continue; }

      const phone = _normalizePhone(atual.phone);
      const temWhats = String(atual.hs_whatsapp_phone_number || '').trim();
      if (!phone && !temWhats) { semTelefone.push(ind.nome); continue; }

      const props = {
        ...ev,
        pesq_deal_id: String(negocioId),
        pesq_resumo: resumo,
        pesq_assinaturas: _serializeSigs({ ...sigs, [String(negocioId)]: sig }),
        // o workflow 1838778628 passou a ramificar pelo tipo (Disponibilidade / Reserva de data /
        // Pré-briefing / Negociação de cachê); sem ele o pedido caía em "Nenhum encontrado" e
        // não mandava nada ao palestrante (COCAPEC, 02/12/2026)
        pesq__tipo_de_solicitacao: 'Disponibilidade',
        [CONTACT_TRIGGER]: 'true',
      };
      // reescreve phone (E.164) p/ o fluxo de correção do número rodar antes do envio,
      // como o card faz; só quando há telefone no contato
      if (phone) props.phone = phone;
      // sempre grava, mesmo vazio: o campo fica no contato do palestrante e, sem isso, o tíquete
      // herdava o dono do ÚLTIMO negócio que consultou esse palestrante (Neyfson saiu com o Dani,
      // Emanuel com o João, na COCAPEC sem dono, 03/12/2026)
      props.pesq_deal_owner = dealOwner;

      // gatilho ainda "Sim" (pedido anterior que não terminou o fluxo): gravar "Sim" de novo não
      // é mudança e o HubSpot não reinscreve. Apaga antes para o novo pedido entrar no fluxo.
      if (String(atual.pesq_disparar || '') === 'true') {
        try { await hs(`/crm/v3/objects/contacts/${contatoId}`, 'PATCH', { properties: { [CONTACT_TRIGGER]: '' } }); }
        catch (e) { console.error(`limpar gatilho de ${contatoId} falhou:`, e.message); }
      }

      // PATCH tolerante: se o HubSpot recusar alguma propriedade (ex.: pesq_deal_owner é
      // um select SEM opções e rejeita qualquer valor -> 400 derrubava o disparo inteiro
      // em negócios com dono), descarta a recusada e reenvia. NUNCA dropa o gatilho.
      for (let tentativa = 0; tentativa < 6; tentativa++) {
        try {
          await hs(`/crm/v3/objects/contacts/${contatoId}`, 'PATCH', { properties: props });
          break;
        } catch (err) {
          const recusadas = [...err.message.matchAll(/"name\\?":\\?"([a-z0-9_]+)\\?"/g)].map(m => m[1])
            .filter(p => p in props && p !== CONTACT_TRIGGER && p !== 'pesq__tipo_de_solicitacao');
          if (!recusadas.length) throw err;
          for (const p of recusadas) delete props[p];
          console.error('PESQ_PROP_RECUSADA', recusadas.join(','), '— disparo segue sem ela');
        }
      }
      disparados.push(ind.nome);
    } catch (e) {
      console.error(`disparo de disponibilidade de ${ind.nome} (${contatoId}) falhou:`, e.message);
      falhas.push(ind.nome);
    }
  }

  return { disparados, semContato, semTelefone, jaDisparado, falhas };
}

// valor numérico do tíquete -> "R$ 15.000" (0/inválido -> vazio)
const _valorBRL = v => { const n = Math.round(Number(v)); return (!n || isNaN(n)) ? '' : 'R$ ' + n.toLocaleString('pt-BR'); };

/* Respostas de disponibilidade dos palestrantes, para mostrar no card do cliente.
 * Lê a propriedade `respostas_disponibilidade` do PRÓPRIO negócio (o tool já lê
 * negócio — sem depender de escopo de tickets). A automação do HubSpot, quando o
 * palestrante responde no tíquete, grava lá um JSON { <id_contato>: {d,v,o} }
 * (d=disponibilidade, v=valor_total, o=observação). Por-negócio: sem staleness.
 * Nunca lança — a resposta é enfeite do card, não pode derrubar o resultado. */
// Preço de venda das respostas: o palestrante responde com o CACHÊ dele, mas o cliente vê o
// valor de venda pela regra da curadoria (meio entre mínimo e máximo). A conta mora no
// psa-ia-board (/api/precificar-disp); aqui só lemos o número pronto. Falhou -> {} e o
// valor fica "a confirmar" (nunca mostra o cachê cru ao cliente).
const PRECIFICAR_DISP = process.env.PRECIFICAR_DISP_URL || 'https://psa-ia-board.vercel.app/api/precificar-disp';
async function precosDeVendaDisp(negocioId) {
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 6000);
    const r = await fetch(PRECIFICAR_DISP, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dealId: String(negocioId) }), signal: ctl.signal });
    clearTimeout(t);
    const j = await r.json().catch(() => ({}));
    if (!j.ok) { console.error('PRECIFICAR_DISP', r.status, j.erro || ''); return {}; }
    return j.precos || {};
  } catch (e) { console.error('PRECIFICAR_DISP falhou:', e.message); return {}; }
}

export async function respostasDisponibilidade(negocioId) {
  const out = {};   // { <id_contato>: { disponivel, valor, valorBruto, obs } }
  if (!negocioId) return out;
  try {
    const d = await hs(`/crm/v3/objects/deals/${negocioId}?properties=respostas_disponibilidade`, 'GET');
    const raw = String(d.properties?.respostas_disponibilidade || '').trim();
    if (!raw) return out;
    let mapa;
    try { mapa = JSON.parse(raw); } catch (e) { return out; }
    const temValor = Object.values(mapa || {}).some((r) => Number(r?.v) > 0);
    const precos = temValor ? await precosDeVendaDisp(negocioId) : {};
    for (const [cid, r] of Object.entries(mapa || {})) {
      const disp = String(r?.d || '').trim().toLowerCase();
      const obs = String(r?.o || '').trim();
      if (!disp && !obs) continue;
      out[String(cid)] = {
        disponivel: disp === 'disponivel' ? true : (disp === 'indisponivel' ? false : null),
        valor: _valorBRL(precos[String(cid)]),   // valor de VENDA (regra da curadoria)
        valorBruto: _valorBRL(r?.v),              // cachê pedido: só p/ controle interno, nunca na tela
        obs,
      };
    }
  } catch (e) { console.error('respostasDisponibilidade falhou:', e.message); }
  return out;
}

/* Qual chave de `respostas` (id do contato) vale para cada indicação: { nome -> id }.
 * Primeiro o id_contato que a curadoria gravou. Se ele não tem resposta e sobrou resposta
 * de um contato que nenhuma indicação reconhece, casa pelo NOME do contato. Caso Cristiano
 * Machado (Shopping Pelotas, 08/12/2026): a curadoria guardou um contato e o tíquete foi
 * respondido em outro (há 5 "Cristiano Machado" no HubSpot), e a resposta nunca aparecia. */
const _nomeNorm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
export async function idsDasRespostas(respostas, indicacoes) {
  const idPorNome = {};
  for (const i of indicacoes || []) idPorNome[i.nome] = String(i.id_contato || '');
  const usados = new Set(Object.values(idPorNome).filter((id) => respostas[id]));
  const semResp = (indicacoes || []).filter((i) => !respostas[idPorNome[i.nome]]);
  const sobras = Object.keys(respostas || {}).filter((k) => !usados.has(k) && /^\d+$/.test(k));
  if (!semResp.length || !sobras.length) return idPorNome;
  try {
    const r = await hs('/crm/v3/objects/contacts/batch/read', 'POST', {
      inputs: sobras.slice(0, 100).map((id) => ({ id })), properties: ['firstname', 'lastname'],
    });
    const porNome = {};
    for (const c of r.results || []) {
      const n = _nomeNorm(`${c.properties?.firstname || ''} ${c.properties?.lastname || ''}`);
      if (n) (porNome[n] = porNome[n] || []).push(String(c.id));
    }
    for (const i of semResp) {
      const ids = porNome[_nomeNorm(i.nome)] || [];
      if (ids.length === 1) idPorNome[i.nome] = ids[0];   // só casa sem ambiguidade
    }
  } catch (e) { console.error('idsDasRespostas falhou:', e.message); }
  return idPorNome;
}

/* ── Paywall por CPF/CNPJ ────────────────────────────────────────────────────
 * Acesso à Auto Curadoria é liberado só para quem tem um negócio "Pago" na pipeline
 * Auto Curadoria. O CPF/CNPJ (informado na entrada) casa com o contato comprador
 * (propriedades `cpf`/`cnpj`), e o negócio "Pago" associado é o crédito. Ao gerar a
 * curadoria, esse negócio vira "Utilizado".
 */

// só dígitos -> {tipo:'cpf'|'cnpj', valor} ou null. 11 díg = CPF, 14 = CNPJ.
export function normalizaDocumento(bruto) {
  const d = String(bruto || '').replace(/\D/g, '');
  if (d.length === 11) return { tipo: 'cpf', valor: d };
  if (d.length === 14) return { tipo: 'cnpj', valor: d };
  return null;
}

// A busca do HubSpot é EXATA: se o CNPJ/CPF foi salvo com máscara (ponto/barra/traço),
// o EQ por dígitos não casa. Gera as variantes de formato conhecidas p/ buscar com IN,
// tolerando cadastro salvo com "." "/" "-" além de só dígitos.
export function docVariantes(doc) {
  if (!doc) return [];
  const d = doc.valor;
  const out = new Set([d]);
  if (doc.tipo === 'cnpj' && d.length === 14) {
    out.add(d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5')); // 12.345.678/0001-99
    out.add(d.replace(/^(\d{8})(\d{4})(\d{2})$/, '$1/$2-$3'));                     // 12345678/0001-99
    out.add(d.replace(/^(\d{8})(\d{4})(\d{2})$/, '$1/$2$3'));                      // 12345678/000199
  } else if (doc.tipo === 'cpf' && d.length === 11) {
    out.add(d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4'));           // 000.000.000-00
  }
  return [...out];
}

/**
 * Acha o negócio "Pago" MAIS ANTIGO (fila) na pipeline Auto Curadoria para um CPF/CNPJ.
 * Casa o documento no contato (cpf ou cnpj), depois busca o negócio Pago associado.
 * Devolve { dealId, contatoId, doc } ou null (sem compra liberada).
 */
// Base compartilhada: acha o negócio da pipeline Auto Curadoria numa etapa, casado pelo
// CPF/CNPJ (no contato) e associado a ele. `direction` escolhe o mais antigo/recente.
// Quem é dono de um CPF/CNPJ no CRM: contatos com a propriedade cpf/cnpj e, para CNPJ,
// também as EMPRESAS com aquele cnpj (venda manual costuma ter o CNPJ só na empresa).
async function _idsPorDocumento(doc) {
  const contatos = await hs('/crm/v3/objects/contacts/search', 'POST', {
    filterGroups: [{ filters: [{ propertyName: doc.tipo, operator: 'IN', values: docVariantes(doc) }] }],
    properties: [doc.tipo], limit: 100,
  });
  let empresas = [];
  if (doc.tipo === 'cnpj') {
    try {
      const e = await hs('/crm/v3/objects/companies/search', 'POST', {
        filterGroups: [{ filters: [{ propertyName: 'cnpj', operator: 'IN', values: docVariantes(doc) }] }],
        properties: ['cnpj'], limit: 100,
      });
      empresas = (e.results || []).map((x) => x.id);
    } catch (err) { console.error('busca de empresa por CNPJ falhou:', err.message); }
  }
  return { contatos: (contatos.results || []).map((c) => c.id), empresas };
}

// filterGroups (OR) de negócio por contato e por empresa; o HubSpot aceita até 5 grupos
function _gruposPorDono({ contatos, empresas }, filtrosBase) {
  const grupos = [
    ...contatos.map((id) => ({ filters: [...filtrosBase, { propertyName: 'associations.contact', operator: 'EQ', value: id }] })),
    ...empresas.map((id) => ({ filters: [...filtrosBase, { propertyName: 'associations.company', operator: 'EQ', value: id }] })),
  ];
  // garante ao menos uma empresa na janela de 5 quando houver contatos demais
  if (grupos.length > 5 && empresas.length) return [...grupos.slice(0, 4), grupos[contatos.length]];
  return grupos.slice(0, 5);
}

// primeiro contato associado ao negócio (o comprador)
async function _contatoDoNegocio(dealId) {
  try {
    const a = await hs(`/crm/v4/objects/deals/${dealId}/associations/contacts`, 'GET');
    return String((a.results || [])[0]?.toObjectId || '');
  } catch (e) { return ''; }
}

async function _negocioAutoCuradoriaPorDoc(bruto, stage, direction, extraProps = []) {
  const doc = normalizaDocumento(bruto);
  if (!doc) return null;

  // 1) contatos e empresas com esse cpf/cnpj (o checkout grava só dígitos, ex.: "00000000000")
  const donos = await _idsPorDocumento(doc);
  if (!donos.contatos.length && !donos.empresas.length) return null;

  // 2) negócio na etapa pedida, associado a esses contatos ou empresas (OR, até 5 grupos)
  const deals = await hs('/crm/v3/objects/deals/search', 'POST', {
    filterGroups: _gruposPorDono(donos, [
      { propertyName: 'pipeline', operator: 'EQ', value: PIPE_AUTOCURADORIA },
      { propertyName: 'dealstage', operator: 'EQ', value: stage },
    ]),
    sorts: [{ propertyName: 'createdate', direction }],
    properties: ['dealname', 'dealstage', 'createdate', ...extraProps],
    limit: 1,
  });
  const d = (deals.results || [])[0];
  if (!d) return null;
  // comprador = contato do próprio negócio (achado pela empresa, o contato pode não ter CNPJ)
  const contatoId = (await _contatoDoNegocio(d.id)) || donos.contatos[0] || '';
  return { dealId: d.id, contatoId, doc, props: d.properties || {} };
}

// Negócio "Pago" MAIS ANTIGO (fila): libera o acesso e é o crédito que a geração consome.
export async function creditoPagoPorDocumento(bruto) {
  return _negocioAutoCuradoriaPorDoc(bruto, STAGE_PAGO, 'ASCENDING');
}

// Assinatura: o negócio "Pago" vale como acesso por 1 ANO a partir da data de pagamento
// (usa `closedate`; cai no `createdate` se vazio). Ativa => curadorias ILIMITADAS. Passado
// 1 ano e ainda "Pago", expira preguiçoso (move p/ "Utilizado"). Nunca lança.
const ANO_MS = 365 * 24 * 60 * 60 * 1000;
/* Acesso de TESTE (19/11/2026): cadastro self-service cria um negócio "Pago" da Essencial
 * marcado com `auto_curadoria_teste` = true (ou "| TESTE |" no nome). Vale TESTE_DIAS a
 * partir do closedate e expira sozinho como a assinatura. O prazo nunca aparece pro cliente. */
export const PROP_TESTE = process.env.PROP_TESTE || 'auto_curadoria_teste';
export const TESTE_DIAS = Number(process.env.TESTE_DIAS || 60);
export const ehTeste = (a) => { const p = (a && a.props) || {}; return String(p[PROP_TESTE]) === 'true' || /\|\s*TESTE\s*\|/i.test(String(p.dealname || '')); };
export const STAGE_PAGO_AC = STAGE_PAGO;
export const PIPE_AC = PIPE_AUTOCURADORIA;
// A busca do HubSpot leva alguns segundos para enxergar o CPF/CNPJ recém-gravado no contato:
// logo após o cadastro de teste ela não acha o negócio. O cadastro guarda o id do negócio em
// `ac:teste:doc:<doc>`; aqui ele é lido direto (vale só se ainda estiver "Pago" nesta pipeline).
async function _negocioDoTeste(bruto, extraProps) {
  const doc = normalizaDocumento(bruto);
  if (!doc) return null;
  try {
    const id = await redis().get(`ac:teste:doc:${doc.valor}`);
    if (!id || !/^\d+$/.test(id)) return null;
    const d = await hs(`/crm/v3/objects/deals/${id}?properties=${['pipeline', 'dealstage', 'dealname', 'createdate', ...extraProps].join(',')}`, 'GET');
    const p = d.properties || {};
    if (String(p.pipeline) !== PIPE_AUTOCURADORIA || String(p.dealstage) !== STAGE_PAGO) return null;
    return { dealId: d.id, contatoId: await _contatoDoNegocio(d.id), doc, props: p };
  } catch (e) { return null; }
}
export async function assinaturaAtivaPorDocumento(bruto) {
  // quantidade_usuarios = quantos acessos a empresa comprou (lido em _auth.js)
  const extra = ['closedate', process.env.PROP_QTD_USUARIOS || 'quantidade_usuarios', PROP_PRODUTO, PROP_DESC_PRODUTO, PROP_TESTE];
  const found = (await _negocioAutoCuradoriaPorDoc(bruto, STAGE_PAGO, 'DESCENDING', extra)) || (await _negocioDoTeste(bruto, extra));
  if (!found) return null;
  const dataPag = found.props.closedate || found.props.createdate || '';
  // HubSpot devolve datas como epoch em ms (string só de dígitos); Date.parse disso dá NaN.
  const raw = String(dataPag).trim();
  const ts = /^\d{10,}$/.test(raw) ? Number(raw) : Date.parse(raw);
  // sem data legível -> considera ativa (não travar acesso por falta de campo)
  const teste = ehTeste(found);
  const dur = teste ? (await cfgNum('teste_dias')) * 24 * 60 * 60 * 1000 : ANO_MS;   // aba Melhorias pode ajustar
  const ativa = Number.isFinite(ts) ? (Date.now() - ts) < dur : true;
  const vence = Number.isFinite(ts) ? new Date(ts + dur).toISOString() : null;
  if (!ativa) {
    try { await hs(`/crm/v3/objects/deals/${found.dealId}`, 'PATCH', { properties: { dealstage: STAGE_UTILIZADO } }); }
    catch (e) { console.error('expiração da assinatura falhou:', e.message); }
  }
  return { dealId: found.dealId, contatoId: found.contatoId, doc: found.doc, ativa, vence, teste, props: found.props };
}

/**
 * Decisão do gate a partir do CPF/CNPJ (o CPF vira a chave da curadoria):
 *  - 'novo'     : tem compra "Pago" -> briefing novo
 *  - 'retomar'  : só "Utilizado", mas a curadoria ainda tem refação -> retomar (devolve id)
 *  - 'esgotado' : "Utilizado" sem refação, ou a curadoria expirou -> checkout
 *  - 'nenhum'   : nada -> checkout
 *  - 'invalido' : documento mal formado
 */
// dados do contato comprador (já temos no HubSpot) p/ pré-preencher o briefing
export async function dadosContato(contatoId) {
  if (!contatoId) return {};
  try {
    const c = await hs(`/crm/v3/objects/contacts/${contatoId}?properties=firstname,lastname,email,phone,company`, 'GET');
    const p = c.properties || {};
    const nome = [p.firstname, p.lastname].filter(Boolean).join(' ').trim();
    return { nome, empresa: (p.company || '').trim(), email: (p.email || '').trim(), telefone: (p.phone || '').trim() };
  } catch (e) {
    console.error('dadosContato falhou:', e.message);
    return {};
  }
}

/**
 * Lista TODAS as curadorias visíveis de um CPF/CNPJ (negócios "Utilizado" da pipeline
 * Auto Curadoria com a sessão viva no Redis), da mais recente pra mais antiga. Cada item
 * traz { id, label } para o cliente escolher qual ver. Nunca lança.
 */
export async function listarCuradorias(bruto) {
  const doc = normalizaDocumento(bruto);
  if (!doc) return [];
  try {
    const donos = await _idsPorDocumento(doc);
    // as curadorias ficam associadas ao CONTATO comprador; quando o CNPJ está só na empresa,
    // o comprador é o contato dos negócios da empresa nesta pipeline
    const ids = [...donos.contatos];
    if (donos.empresas.length) {
      try {
        const dEmp = await hs('/crm/v3/objects/deals/search', 'POST', {
          filterGroups: donos.empresas.slice(0, 5).map((id) => ({ filters: [
            { propertyName: 'pipeline', operator: 'EQ', value: PIPE_AUTOCURADORIA },
            { propertyName: 'associations.company', operator: 'EQ', value: id },
          ] })),
          properties: ['dealname'], limit: 10,
        });
        for (const x of dEmp.results || []) { const c = await _contatoDoNegocio(x.id); if (c && !ids.includes(c)) ids.unshift(c); }
      } catch (e) { console.error('contatos dos negócios da empresa falhou:', e.message); }
    }
    if (!ids.length) return [];
    // curadorias = negócios nas etapas "Curadorias criadas"/"Curadorias finalizadas" (por nome).
    // Se as etapas ainda não existem, cai no legado "Utilizado" (compat. com curadorias antigas).
    const [stCriada, stFinal] = await Promise.all([
      stageIdPorNome(NOME_STAGE.criada), stageIdPorNome(NOME_STAGE.finalizada),
    ]);
    const stagesCuradoria = [stCriada, stFinal].filter(Boolean);
    // (11/12/2026) curadoria com fechamento vai para o Funil de Vendas B2B: a lista também procura lá
    // (só entra o negócio que é de uma curadoria, pelo vínculo negócio -> curadoria no Redis)
    const stB2B = stagesCuradoria.length ? await stagesDoPipeline(PIPE_B2B) : [];
    const stageFiltro = stagesCuradoria.length
      ? { propertyName: 'dealstage', operator: 'IN', values: [...stagesCuradoria, ...stB2B] }
      : { propertyName: 'dealstage', operator: 'EQ', value: STAGE_UTILIZADO };
    const deals = await hs('/crm/v3/objects/deals/search', 'POST', {
      filterGroups: ids.slice(0, 5).map((cid) => ({
        filters: [
          { propertyName: 'pipeline', operator: 'IN', values: stB2B.length ? [PIPE_AUTOCURADORIA, PIPE_B2B] : [PIPE_AUTOCURADORIA] },
          stageFiltro,
          { propertyName: 'associations.contact', operator: 'EQ', value: cid },
        ],
      })),
      sorts: [{ propertyName: 'createdate', direction: 'DESCENDING' }],
      properties: ['dealname', 'createdate', 'dealstage', 'pipeline', 'respostas_disponibilidade'],
      limit: 100,
    });
    const out = [];
    const vistos = new Set();
    for (const d of (deals.results || [])) {
      const uuid = await redis().get(chaveDeal(d.id));
      if (!uuid || vistos.has(uuid)) continue;
      const bruto2 = await redis().get(chave(uuid));
      if (!bruto2) continue;
      let reg; try { reg = JSON.parse(bruto2); } catch (e) { continue; }
      vistos.add(uuid);
      const b = reg.briefing || {};
      // rótulo = empresa do evento + data do evento (a definir quando o briefing não teve data).
      const empresa = String(b.empresaPalestra || b.empresa || '').trim();
      const nome = String(b.nome || '').trim();
      const label = [empresa || nome || 'Curadoria', dataBR(b.data) ? `evento ${dataBR(b.data)}` : 'evento a definir'].join(' · ');
      const finalizada = (!!stFinal && String(d.properties?.dealstage) === String(stFinal)) || String(d.properties?.pipeline) === String(PIPE_B2B);
      const jornada = jornadaDaCuradoria(reg, d.properties?.respostas_disponibilidade);
      out.push({ id: uuid, label, criadoEm: reg.criadoEm || null, finalizada, autor: reg.usuario || null, jornada });
    }
    return out;
  } catch (e) { console.error('listarCuradorias falhou:', e.message); return []; }
}

// Em que etapa a demanda está (barra "próximos passos" no card, pedido da Katyeli em
// 02/12/2026: cliente terminava o briefing e perguntava "eu fiz, e agora?"). Usa só o
// registro do Redis + a propriedade respostas_disponibilidade que a busca da lista já
// traz, sem chamada extra ao HubSpot. Mesma regra de "respondeu" de respostasDisponibilidade.
export function jornadaDaCuradoria(reg, respostasRaw) {
  const pedidos = (reg && reg.disponibilidade && reg.disponibilidade.palestrantes) || [];
  let mapa = {};
  try { mapa = JSON.parse(String(respostasRaw || '').trim() || '{}') || {}; } catch (e) { mapa = {}; }
  const idPorNome = {};
  for (const i of (reg && reg.resultado && reg.resultado.indicacoes) || []) idPorNome[i.nome] = String(i.id_contato || '');
  let respondidos = 0, disponiveis = 0;
  for (const n of pedidos) {
    const r = mapa[idPorNome[n]];
    if (!r) continue;
    const disp = String(r.d || '').trim().toLowerCase();
    if (!disp && !String(r.o || '').trim()) continue;
    respondidos++;
    if (disp === 'disponivel') disponiveis++;
  }
  return {
    pronta: !!(reg && reg.resultado && (reg.resultado.indicacoes || []).length),
    pedidos: pedidos.length, respondidos, disponiveis,
    pedidoEm: (reg && reg.disponibilidade && reg.disponibilidade.em) || null,
  };
}

/* ── Limite de disponibilidade em aberto (regra do Marcio, 06/11/2026) ─────────────
 * Cada USUÁRIO pode ter no máximo LIMITE_DISP_PENDENTES palestrantes aguardando resposta
 * de disponibilidade. Conta quem pediu (sessão logada); sem sessão, o autor da curadoria;
 * curadoria antiga sem autor cai na empresa. A vaga libera quando o palestrante responde
 * (disponível OU indisponível). Pedido sem resposta há mais de DISP_PENDENTE_DIAS deixa de
 * contar, para um palestrante que nunca responde não travar ninguém para sempre.
 * Índice no Redis: hash ac:disp:u:<email> (ou ac:disp:<doc>) com campo
 * "<curadoria>|<palestrante>" = data do pedido. Na 1ª consulta é montado a partir das
 * curadorias que a pessoa criou. */
export const LIMITE_DISP = Number(process.env.LIMITE_DISP_PENDENTES || 5);
const DIAS_DISP = Number(process.env.DISP_PENDENTE_DIAS || 7);
// limite próprio da empresa (editado pelo suporte PSA na aba Empresas); vazio = LIMITE_DISP
const kLimDisp = (doc) => `ac:org:${doc}:limdisp`;
export async function limiteDispDaEmpresa(doc) {
  if (!doc) return LIMITE_DISP;
  const n = Number(await redis().get(kLimDisp(doc)).catch(() => null));
  return Number.isInteger(n) && n > 0 ? n : LIMITE_DISP;
}
export async function gravarLimiteDisp(doc, n) {
  if (n === LIMITE_DISP) await redis().del(kLimDisp(doc)); else await redis().set(kLimDisp(doc), String(n));
}
// dono = { doc, email }: com e-mail, o limite é da pessoa; sem, da empresa (legado)
const kDisp = (dono) => (dono.email ? `ac:disp:u:${String(dono.email).toLowerCase()}` : `ac:disp:${dono.doc}`);
export const donoDoPedido = (reg, sess) => ({
  doc: reg.documento || '',
  email: (sess && sess.doc === reg.documento && sess.email) || reg.usuario?.email || '',
});

async function semearPedidosDisp(dono) {
  const campos = { _: '1' };   // marcador: o índice existe mesmo sem pedidos
  try {
    for (const c of await listarCuradorias(dono.doc)) {
      if (dono.email && c.autor?.email !== dono.email) continue;
      const bruto = await redis().get(chave(c.id));
      if (!bruto) continue;
      const reg = JSON.parse(bruto);
      for (const a of reg.acoes || []) {
        if (a.acao !== 'disponibilidade') continue;
        for (const n of a.palestrantes || []) campos[`${c.id}|${n}`] = a.em || reg.disponibilidade?.em || new Date().toISOString();
      }
    }
  } catch (e) { console.error('semearPedidosDisp falhou:', e.message); }
  await redis().hset(kDisp(dono), campos);
}

export async function registrarPedidosDisp(dono, curadoriaId, nomes, em) {
  if ((!dono.email && !dono.doc) || !nomes.length) return;
  if (!(await redis().exists(kDisp(dono)))) await semearPedidosDisp(dono);
  await redis().hset(kDisp(dono), Object.fromEntries(nomes.map((n) => [`${curadoriaId}|${n}`, em])));
}

// { limite, pendentes: [{ curadoria, nome, em }] } — limpa do índice o que já foi respondido
export async function pedidosDispEmAberto(dono) {
  const out = { limite: await limiteDispDaEmpresa(dono.doc), pendentes: [] };
  if (!dono.email && !dono.doc) return out;
  const k = kDisp(dono);
  if (!(await redis().exists(k))) await semearPedidosDisp(dono);
  const mapa = (await redis().hgetall(k)) || {};
  const porCuradoria = {};
  for (const [campo, em] of Object.entries(mapa)) {
    if (campo === '_') continue;
    const i = campo.indexOf('|');
    (porCuradoria[campo.slice(0, i)] ||= []).push({ nome: campo.slice(i + 1), em });
  }
  const remover = [];
  const diasDisp = await cfgNum('disp_pendente_dias');   // aba Melhorias pode ajustar
  for (const [id, itens] of Object.entries(porCuradoria)) {
    const bruto = await redis().get(chave(id));
    if (!bruto) { remover.push(...itens.map((it) => `${id}|${it.nome}`)); continue; }
    const reg = JSON.parse(bruto);
    const respostas = reg.hubspot?.negocioId ? await respostasDisponibilidade(reg.hubspot.negocioId) : {};
    const idPorNome = await idsDasRespostas(respostas, reg.resultado?.indicacoes || []);
    for (const it of itens) {
      const vencido = Date.now() - Date.parse(it.em) > diasDisp * 864e5;
      if (respostas[idPorNome[it.nome]] || vencido) remover.push(`${id}|${it.nome}`);
      else {
        const b = reg.briefing || {};
        const evento = [String(b.empresaPalestra || b.empresa || '').trim(), dataBR(b.data) ? `evento ${dataBR(b.data)}` : ''].filter(Boolean).join(' · ');
        out.pendentes.push({ curadoria: id, nome: it.nome, em: it.em, evento });
      }
    }
  }
  if (remover.length) await redis().hdel(k, ...remover);
  return out;
}

// ── Painel de suporte (super admin) ────────────────────────────────────────────
// Negócios "Pago" da pipeline Auto Curadoria (as empresas com assinatura).
export async function negociosPagos() {
  const r = await hs('/crm/v3/objects/deals/search', 'POST', {
    filterGroups: [{ filters: [
      { propertyName: 'pipeline', operator: 'EQ', value: PIPE_AUTOCURADORIA },
      { propertyName: 'dealstage', operator: 'EQ', value: STAGE_PAGO },
    ] }],
    sorts: [{ propertyName: 'closedate', direction: 'DESCENDING' }],
    properties: ['dealname', 'closedate', 'createdate', process.env.PROP_QTD_USUARIOS || 'quantidade_usuarios', PROP_PRODUTO, PROP_DESC_PRODUTO, PROP_TESTE],
    limit: 100,
  });
  const deals = (r.results || []).map((d) => ({ dealId: d.id, ...d.properties }));
  const nomes = await nomesDasEmpresas(deals.map((d) => d.dealId)).catch(() => ({}));
  return deals.map((d) => ({ ...d, empresa: nomes[d.dealId] || '' }));
}

// Nome da empresa de cada negócio: empresa associada > campo "empresa" do contato comprador.
// Em lote (4 chamadas no total, não por negócio). Nunca lança: falhou, volta {}.
async function nomesDasEmpresas(ids) {
  if (!ids.length) return {};
  const assoc = async (para) => {
    const a = await hs(`/crm/v4/associations/deals/${para}/batch/read`, 'POST', { inputs: ids.map((id) => ({ id })) });
    return Object.fromEntries((a.results || []).map((x) => [String(x.from?.id), String((x.to || [])[0]?.toObjectId || '')]));
  };
  const ler = async (obj, idsObj, prop) => {
    const u = [...new Set(idsObj.filter(Boolean))];
    if (!u.length) return {};
    const b = await hs(`/crm/v3/objects/${obj}/batch/read`, 'POST', { inputs: u.map((id) => ({ id })), properties: [prop] });
    return Object.fromEntries((b.results || []).map((x) => [x.id, String(x.properties?.[prop] || '').trim()]));
  };
  const [dEmp, dCon] = await Promise.all([assoc('companies').catch(() => ({})), assoc('contacts').catch(() => ({}))]);
  const [nEmp, nCon] = await Promise.all([ler('companies', Object.values(dEmp), 'name').catch(() => ({})), ler('contacts', Object.values(dCon), 'company').catch(() => ({}))]);
  return Object.fromEntries(ids.map((id) => [id, nEmp[dEmp[id]] || nCon[dCon[id]] || '']));
}

// Rótulo padrão no painel de empresas: "Empresa | Essencial | Gratuito" (ou "| Completa | Pago").
export function rotuloEmpresa(d) {
  const a = { props: d };
  const nome = String(d.empresa || '').trim()
    || String(d.dealname || '').replace(/^AUTO CURADORIA( ESSENCIAL)?\s*\|\s*(TESTE\s*\|\s*)?/i, '').replace(/^Checkout\s*-\s*/i, '').trim()
    || 'Sem nome';
  return `${nome} | ${produtoDaAssinatura(a) === 'essencial' ? 'Essencial' : 'Completa'} | ${ehTeste(a) ? 'Gratuito' : 'Pago'}`;
}

// CPF/CNPJ de um negócio: do contato comprador e, se não houver, do cnpj da empresa
export async function documentoDoNegocio(dealId) {
  try {
    const contatoId = await _contatoDoNegocio(dealId);
    if (contatoId) {
      const c = await hs(`/crm/v3/objects/contacts/${contatoId}?properties=cpf,cnpj`, 'GET');
      for (const v of [c.properties?.cnpj, c.properties?.cpf]) { const d = normalizaDocumento(v); if (d) return d.valor; }
    }
    const a = await hs(`/crm/v4/objects/deals/${dealId}/associations/companies`, 'GET');
    for (const r of (a.results || []).slice(0, 5)) {
      const e = await hs(`/crm/v3/objects/companies/${r.toObjectId}?properties=cnpj`, 'GET');
      const d = normalizaDocumento(e.properties?.cnpj); if (d) return d.valor;
    }
  } catch (e) { console.error('documentoDoNegocio falhou:', e.message); }
  return '';
}

export async function decidirAcesso(bruto) {
  if (!normalizaDocumento(bruto)) return { modo: 'invalido' };
  const assin = await assinaturaAtivaPorDocumento(bruto);
  const curadorias = await listarCuradorias(bruto);
  const ativa = !!(assin && assin.ativa);

  // Assinante ATIVO monta curadorias ILIMITADAS: sempre pode criar nova (podeNova) e ver as
  // antigas. Assinatura expirada: ainda vê as antigas, mas para criar nova precisa renovar.
  if (curadorias.length) {
    return { modo: 'escolher', curadorias, podeNova: ativa, contatoId: assin ? assin.contatoId : '' };
  }
  if (ativa) return { modo: 'novo', contatoId: assin.contatoId };
  // sem curadorias: assinatura existente porém expirada -> esgotado (renovar); nada -> nenhum
  return { modo: assin ? 'esgotado' : 'nenhum' };
}

/**
 * Consome o crédito: move o negócio para "Utilizado". Idempotente e nunca lança —
 * só move se ainda estiver "Pago" na pipeline certa (evita reconsumir numa refação
 * ou mexer num negócio de outra pipeline). Devolve true se moveu.
 */
export async function consumirCredito(dealId) {
  if (!dealId) return false;
  try {
    const d = await hs(`/crm/v3/objects/deals/${dealId}?properties=pipeline,dealstage`, 'GET');
    const p = d.properties || {};
    if (p.pipeline !== PIPE_AUTOCURADORIA || p.dealstage !== STAGE_PAGO) return false;
    await hs(`/crm/v3/objects/deals/${dealId}`, 'PATCH', { properties: { dealstage: STAGE_UTILIZADO } });
    return true;
  } catch (e) {
    console.error('consumirCredito falhou:', e.message);
    return false;
  }
}

// Cliente escolheu palestrante(s) que responderam "disponível" (Renato, 03/12/2026: pode
// escolher mais de um; não muda etapa, só avisa o closer). Aviso = nota no negócio + tarefa
// para o dono do negócio (o HubSpot notifica quem recebe a tarefa).
export async function avisarCloserEscolha(negocioId, nomes, quem, curadoriaId) {
  let dono = '';
  try {
    const d = await hs(`/crm/v3/objects/deals/${negocioId}?properties=hubspot_owner_id`, 'GET');
    dono = String(d.properties?.hubspot_owner_id || '').trim();
  } catch (e) { console.error('leitura do dono do negócio falhou:', e.message); }
  const lista = nomes.join(', ');
  const corpo = [
    `AUTO CURADORIA | CLIENTE ESCOLHEU ${nomes.length > 1 ? 'PALESTRANTES' : 'PALESTRANTE'}`,
    `Escolhido${nomes.length > 1 ? 's' : ''}: ${lista}`,
    quem ? `Quem escolheu: ${quem}` : '',
    'O palestrante já respondeu que está disponível. Próximo passo: falar com o cliente e seguir com a proposta.',
    `Curadoria: https://psa-auto-curadoria.vercel.app/ferramenta?id=${curadoriaId}`,
  ].filter(Boolean).join('\n');
  await nota(negocioId, corpo);
  let tarefa = null;
  try {
    const t = await hs('/crm/v3/objects/tasks', 'POST', {
      properties: {
        hs_task_subject: `Cliente escolheu ${lista} na Auto Curadoria`,
        hs_task_body: corpo.replace(/\n/g, '<br>'),
        hs_task_status: 'NOT_STARTED',
        hs_task_priority: 'HIGH',
        hs_task_type: 'TODO',
        hs_timestamp: Date.now(),
        ...(dono ? { hubspot_owner_id: dono } : {}),
      },
    });
    await hs(`/crm/v4/objects/tasks/${t.id}/associations/deals/${negocioId}`, 'PUT', [
      { associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 216 },
    ]);
    tarefa = t.id;
  } catch (e) { console.error('tarefa para o closer falhou:', e.message); }
  return { dono, tarefa };
}

// O selo de documentação só aparece para cliente de órgão público (administração pública ou
// estatal), que exige documentação para contratar (03/12/2026). A classificação é a mesma da
// distribuição do psa-ia-board. Devolve true/false, ou null se não respondeu (aí o selo fica,
// e a próxima abertura tenta de novo).
const SETOR_PUBLICO_AC = process.env.SETOR_PUBLICO_AC_URL || 'https://psa-ia-board.vercel.app/api/setor-publico-ac';
export async function clienteEhSetorPublico(negocioId) {
  if (!negocioId) return null;
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 12000);
    const r = await fetch(SETOR_PUBLICO_AC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dealId: String(negocioId) }), signal: ctl.signal });
    clearTimeout(t);
    const j = await r.json().catch(() => ({}));
    if (!j.ok) { console.error('SETOR_PUBLICO_AC', r.status, j.erro || ''); return null; }
    return { publico: !!j.publico, categoria: j.categoria || null, destino: j.destino || null, motivo: j.motivo || '', em: new Date().toISOString() };
  } catch (e) { console.error('SETOR_PUBLICO_AC falhou:', e.message); return null; }
}

// ── WhatsApp das donas (Renato, 04/12/2026) ──
// O botão de WhatsApp da LP e da ferramenta deixou de ir para um número fixo: com curadoria,
// vai para a dona do negócio; sem curadoria (LP), reveza entre as donas. Números por id de
// dono no Redis (`ac:whats`, hash dono -> telefone só dígitos) para trocar sem deploy.
export const WHATS_PSA_FIXO = '5511941610237';
const WHATS_DONAS_PADRAO = { '80454582': '5511971279021', '89632472': '555196478321' };   // Katyeli, Maria Eduarda
const TEXTO_WHATS = 'Olá, vim pela Auto Curadoria e gostaria de mais informações';
export const linkWhats = (fone, texto = TEXTO_WHATS) =>
  `https://api.whatsapp.com/send/?phone=${fone}&text=${encodeURIComponent(texto)}&type=phone_number&app_absent=0`;

async function _whatsDasDonas() {
  let cfg = {};
  try { cfg = (await redis().hgetall('ac:whats')) || {}; } catch (e) {}
  const mapa = { ...WHATS_DONAS_PADRAO };
  for (const [k, v] of Object.entries(cfg)) { const d = String(v || '').replace(/\D/g, ''); if (/^\d+$/.test(k) && d.length >= 12) mapa[k] = d; }
  return mapa;
}

async function _donoDoNegocio(negocioId) {
  const k = `ac:whats:dono:${negocioId}`;
  try { const c = await redis().get(k); if (c) return c; } catch (e) {}
  const d = await hs(`/crm/v3/objects/deals/${negocioId}?properties=hubspot_owner_id`, 'GET');
  const dono = String(d.properties?.hubspot_owner_id || '').trim();
  if (dono) { try { await redis().set(k, dono, 'EX', 60 * 30); } catch (e) {} }
  return dono;
}

// Proprietário da empresa no painel (aba Empresas, hash `ac:painel:donos`: dealId da assinatura
// ou documento -> e-mail). Renato, 04/12/2026: é ele quem manda, acima do dono do negócio.
const DONO_POR_EMAIL = { 'katyeli.madril@profissionaissa.com': '80454582', 'maria.guimaraes@profissionaissa.com': '89632472' };
async function _proprietarioDoPainel(reg) {
  try {
    const h = (await redis().hgetall('ac:painel:donos')) || {};
    const email = String(h[String(reg?.assinaturaDealId || '')] || h[String(reg?.documento || '')] || '').trim().toLowerCase();
    return DONO_POR_EMAIL[email] || '';
  } catch (e) { return ''; }
}

// Telefone para onde o botão leva. curadoriaId opcional.
export async function whatsDaDona(curadoriaId) {
  const mapa = await _whatsDasDonas();
  if (curadoriaId) {
    try {
      const reg = JSON.parse((await redis().get(chave(curadoriaId))) || 'null');
      const prop = await _proprietarioDoPainel(reg);
      if (mapa[prop]) return { fone: mapa[prop], dono: prop, via: 'proprietario' };
      const neg = reg?.hubspot?.negocioId;
      if (neg) { const dono = await _donoDoNegocio(neg); if (mapa[dono]) return { fone: mapa[dono], dono, via: 'dona' }; }
    } catch (e) { console.error('whats da dona falhou:', e.message); }
  }
  // revezamento entre as donas da lista atual (ac:donos), só as que têm número
  let donos = [];
  try { donos = String((await redis().get(CHAVE_DONOS_AC)) || '').split(',').map(x => x.trim()).filter(x => mapa[x]); } catch (e) {}
  if (!donos.length) donos = Object.keys(WHATS_DONAS_PADRAO).filter(x => mapa[x]);
  if (!donos.length) return { fone: WHATS_PSA_FIXO, dono: '', via: 'fixo' };
  let vez = Date.now();
  try { vez = await redis().incr('ac:whats:vez'); } catch (e) {}
  const dono = donos[(vez - 1) % donos.length];
  return { fone: mapa[dono], dono, via: 'revezamento' };
}

// Cliente clicou em "Falar com um curador" (Renato, 04/12/2026: pedido do Hermes ficou sem
// ninguém). Nota já existia; agora vira TAREFA alta para a dona do negócio (o HubSpot avisa
// quem recebe). Uma tarefa por curadoria a cada 12h, mesmo que clique em várias telas.
export async function avisarDonaCurador(negocioId, curadoriaId, quem) {
  const trava = `ac:curador:aviso:${curadoriaId}`;
  try { if (!(await redis().set(trava, '1', 'EX', 60 * 60 * 12, 'NX'))) return { repetido: true }; } catch (e) {}
  let dono = '', nome = '';
  try {
    const d = await hs(`/crm/v3/objects/deals/${negocioId}?properties=hubspot_owner_id,dealname`, 'GET');
    dono = String(d.properties?.hubspot_owner_id || '').trim();
    nome = String(d.properties?.dealname || '').trim();
  } catch (e) { console.error('leitura do dono (curador) falhou:', e.message); }
  // proprietário da empresa no painel vale mais que o dono do negócio
  try { const prop = await _proprietarioDoPainel(JSON.parse((await redis().get(chave(curadoriaId))) || 'null')); if (prop) dono = prop; } catch (e) {}
  // negócio antigo sem dona (antes do revezamento de 03/12): a tarefa vai para a próxima da vez
  if (!dono) dono = await proximoDonoAC();
  const corpo = [
    'AUTO CURADORIA | CLIENTE PEDIU PARA FALAR COM UM CURADOR',
    quem ? `Quem pediu: ${quem}` : '',
    'O botão abriu o WhatsApp da dona do negócio. Responder hoje e, se ele não chamar, chamar ativamente.',
    `Curadoria: https://psa-auto-curadoria.vercel.app/ferramenta?id=${curadoriaId}`,
  ].filter(Boolean).join('\n');
  let tarefa = null;
  try {
    const t = await hs('/crm/v3/objects/tasks', 'POST', {
      properties: {
        hs_task_subject: `Cliente pediu curador na Auto Curadoria${nome ? ` | ${nome}` : ''}`,
        hs_task_body: corpo.replace(/\n/g, '<br>'),
        hs_task_status: 'NOT_STARTED',
        hs_task_priority: 'HIGH',
        hs_task_type: 'CALL',
        hs_timestamp: Date.now(),
        ...(dono ? { hubspot_owner_id: dono } : {}),
      },
    });
    await hs(`/crm/v4/objects/tasks/${t.id}/associations/deals/${negocioId}`, 'PUT', [
      { associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 216 },
    ]);
    tarefa = t.id;
  } catch (e) {
    console.error('tarefa de curador falhou:', e.message);
    try { await redis().del(trava); } catch (e2) {}
  }
  return { dono, tarefa };
}
