// Melhorias por IA (Renato, 07/12/2026): mesmo contrato do SAL. A IA lê o que aconteceu na Auto
// Curadoria (LP sem login, chat do Santiago, curador humano, o que o cliente fez depois) e só
// ESCREVE PROPOSTAS numa fila. Nada muda até alguém da lista de aprovadores aprovar e aplicar.
//   conversa  -> regra de uma frase que entra no prompt do Márcio ou do Santiago (ac:ia:regras)
//   config    -> número de CONFIG_EDITAVEL (ac:config); aplicar confere o valor de antes
//   produto   -> mudança de tela/fluxo: aplicar vira uma Requisição para o desenvolvimento
//   curadoria -> qualidade dos nomes: a IA dos nomes é a do n8n, cujo ciclo de aprendizados mora
//                no psa-ia-board; aqui o card só copia o texto para levar até lá
// A análise é um botão, nunca carregamento de página. Redis: hash ac:melhorias (id -> JSON),
// lista ac:melhorias:rodadas (últimas 10 análises).
import crypto from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { redis, CONFIG_EDITAVEL, configAtual, regrasAprovadas } from './_lib.js';
import { ehSuper, podeMelhorias } from './_auth.js';
import { requisicoes } from './_requisicoes.js';

const K = 'ac:melhorias', K_RODADAS = 'ac:melhorias:rodadas', K_REGRAS = 'ac:ia:regras', K_CONFIG = 'ac:config';
const MODELOS = ['claude-opus-5-5', 'claude-sonnet-5'];
const norm = (e) => String(e || '').trim().toLowerCase();

const TIPOS = ['conversa', 'config', 'produto', 'curadoria'];
const PERSONAS = { marcio: 'Márcio (LP sem login)', santiago: 'Santiago (chat da ferramenta)' };
const TETO_REGRAS = 3000;   // caracteres de regras aprovadas por persona no prompt
const semTravessao = (t) => String(t ?? '').replace(/\s*[—–]\s*/g, ', ').trim();
const corta = (x, n) => semTravessao(x).slice(0, n);
const equipe = (s) => !!s && !s.suporte && ehSuper(s.realEmail || s.email) && podeMelhorias(s.realEmail || s.email);
const quem = (s) => ({ email: norm(s.realEmail || s.email), nome: s.realNome || s.nome || '' });
const chaveTitulo = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

async function todas() {
  const h = (await redis().hgetall(K)) || {};
  return Object.values(h).map((v) => { try { return JSON.parse(v); } catch (e) { return null; } }).filter(Boolean)
    .sort((a, b) => String(b.criadaEm).localeCompare(String(a.criadaEm)));
}
const salvar = (m) => redis().hset(K, m.id, JSON.stringify(m));

// ───────────────────────────── evidência ─────────────────────────────
async function evidencia(dias) {
  const r = redis();
  const desde = Date.now() - dias * 864e5;
  const vids = await r.zrevrangebyscore('ac:rastro:vids', '+inf', desde, 'LIMIT', 0, 4000);
  const listas = [];
  for (let i = 0; i < vids.length; i += 300) {
    const p = r.pipeline();
    vids.slice(i, i + 300).forEach((v) => p.lrange(`ac:rv:${v}:ev`, 0, 299));
    for (const [err, l] of await p.exec()) listas.push(err ? [] : l);
  }
  const conta = (o, k) => { o[k] = (o[k] || 0) + 1; };
  const lp = { visitas_lp_gratis: 0, comecaram_conversa: 0, terminaram_conversa: 0, cadastro: 0, aceite_protegida: 0, curadoria_gerada: 0, usaram_audio: 0, audios: 0, parou_na_pergunta: {}, pergunta_repetida: {}, perguntas_ate_terminar: [] };
  const chat = { comecaram_chat: 0, pularam_pro_formulario: 0, enviaram_curadoria: 0, parou_na_pergunta: {}, pergunta_repetida: {} };
  const depois = { pessoas_com_curadoria_pronta: 0, pediram_disponibilidade: 0, escolheram_palestrante: 0, abriram_cotacao: 0, clicaram_assinar: 0, nova_apos_nao_encontrado: 0 };
  for (const l of listas) {
    const evs = l.map((x) => { try { return JSON.parse(x); } catch (e) { return null; } }).filter((e) => e && e.t >= desde).reverse();   // em ordem
    if (!evs.length) continue;
    const tem = (t) => evs.some((e) => e.tipo === t);
    // LP sem login
    if (evs.some((e) => e.tipo === 'lp_visita' && e.lp === 'gratis')) lp.visitas_lp_gratis++;
    if (tem('lp_conversa')) {
      lp.comecaram_conversa++;
      const pergs = evs.filter((e) => e.tipo === 'lp_pergunta');
      const porCampo = {}; pergs.forEach((e) => conta(porCampo, e.d || '?'));
      Object.entries(porCampo).forEach(([c, n]) => { if (n >= 2) conta(lp.pergunta_repetida, c); });
      if (tem('lp_conversa_fim')) { lp.terminaram_conversa++; if (pergs.length) lp.perguntas_ate_terminar.push(pergs.length); }
      else if (pergs.length) conta(lp.parou_na_pergunta, pergs[pergs.length - 1].d || '?');
      else conta(lp.parou_na_pergunta, '(antes da 1ª pergunta registrada)');
      if (tem('cadastro')) lp.cadastro++;
      if (tem('aceite_protegida')) lp.aceite_protegida++;
      // (QA 3) desde a prévia (08/12) a curadoria da LP nasce em /api/previa, sem curadoria_iniciada
      if (evs.some((e) => (e.tipo === 'curadoria_iniciada' && e.d === 'lp-gratis') || e.tipo === 'lp_previa_pronta' || e.tipo === 'lp_mesa')) lp.curadoria_gerada++;
    }
    const au = evs.filter((e) => e.tipo === 'lp_audio').length;
    if (au) { lp.usaram_audio++; lp.audios += au; }
    // chat do Santiago (cliente logado)
    if (evs.some((e) => e.tipo === 'curadoria_iniciada' && e.d === 'chat')) {
      chat.comecaram_chat++;
      const pergs = evs.filter((e) => e.tipo === 'chat_pergunta');
      const porCampo = {}; pergs.forEach((e) => conta(porCampo, e.d || '?'));
      Object.entries(porCampo).forEach(([c, n]) => { if (n >= 2) conta(chat.pergunta_repetida, c); });
      if (tem('chat_pulou_pro_form')) chat.pularam_pro_formulario++;
      else if (tem('curadoria_enviada')) chat.enviaram_curadoria++;
      else if (pergs.length) conta(chat.parou_na_pergunta, pergs[pergs.length - 1].d || '?');
    }
    // depois da curadoria
    if (tem('curadoria_pronta')) depois.pessoas_com_curadoria_pronta++;
    if (tem('disponibilidade')) depois.pediram_disponibilidade++;
    if (tem('escolher')) depois.escolheram_palestrante++;
    if (tem('cotacao')) depois.abriram_cotacao++;
    if (tem('assinar')) depois.clicaram_assinar++;
    if (tem('nova_apos_nao_encontrado')) depois.nova_apos_nao_encontrado++;
  }
  const pa = lp.perguntas_ate_terminar;
  lp.media_perguntas_ate_terminar = pa.length ? Math.round(pa.reduce((a, b) => a + b, 0) / pa.length * 10) / 10 : null;
  delete lp.perguntas_ate_terminar;

  // curador humano: nomes que o vendedor pôs e a IA não tinha trazido
  const log = (await r.lrange('ac:curador-humano:log', 0, 499)).map((x) => { try { return JSON.parse(x); } catch (e) { return null; } })
    .filter((x) => x && Date.parse(x.em) >= desde);
  const porNome = {}, curads = new Set(), porProduto = {};
  for (const x of log) { conta(porNome, x.nome); curads.add(x.curadoria); conta(porProduto, x.produto || 'completa'); }
  const humano = {
    nomes_adicionados: log.length, curadorias_com_humano: curads.size, por_produto: porProduto,
    mais_adicionados: Object.entries(porNome).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([nome, n]) => ({ nome, vezes: n })),
    exemplos: log.slice(0, 15).map((x) => ({ humano_trouxe: x.nome, ia_tinha_trazido: (x.nomesIA || []).slice(0, 6) })),
  };
  return { periodo_dias: dias, visitantes_no_periodo: vids.length, lp_sem_login: lp, chat_santiago: chat, depois_da_curadoria: depois, curador_humano: humano };
}

// ───────────────────────────── análise ─────────────────────────────
const CONTEXTO = [
  'Você analisa a Auto Curadoria da PSA Palestras e PROPÕE melhorias para a equipe aprovar ou recusar. Nada que você escrever muda sozinho.',
  'O produto: a empresa conta o evento (conversa com IA ou formulário) e recebe palestrantes indicados. Há dois chats:',
  '- Márcio (persona "marcio"): LP sem login /auto-curadoria-gratis. Pergunta o nome, pede o relato livre do evento, extrai o que der e pergunta só o que falta (empresa, motivação, sentimento, depois tema, público, formato, data, local, horário, duração, ingresso, nome em mente). No fim pede e-mail da empresa, WhatsApp e CNPJ; a conta de teste da Essencial nasce sem senha (o link de criar a senha vai por e-mail), aparece o pop-up Contratação Protegida e a curadoria é gerada.',
  '- Santiago (persona "santiago"): chat do cliente logado na ferramenta, mesmo briefing; ele pode pular para o formulário.',
  'Regras fixas que você NÃO pode propor mudar: nunca prometer disponibilidade nem preço de palestrante; o Márcio nunca pede senha nem orçamento (e-mail, WhatsApp e CNPJ ele pede no fim, para criar a conta); uma pergunta por vez; resposta do chat sempre em JSON; nunca citar um cliente para outro; sem travessão no texto.',
  'Os nomes indicados vêm de outra IA (n8n), que tem o próprio ciclo de aprendizados. Achado sobre QUALIDADE DOS NOMES vira tipo "curadoria" (texto para levar até lá), nunca regra de conversa.',
  '',
  'Tipos de proposta:',
  '- "conversa": UMA instrução curta (campo "regra", até 300 caracteres, imperativa, pt-BR) que entra no prompt da persona indicada em "persona" ("marcio" ou "santiago").',
  '- "config": mudar um número de "config" (chave, novo valor dentro de min/max). Use só as chaves listadas.',
  '- "produto": mudança de tela, texto da página ou fluxo que precisa de desenvolvimento.',
  '- "curadoria": padrão nos nomes que o humano precisou trazer (texto em "proposta").',
  '',
  'Como decidir:',
  '- Só proponha o que a evidência sustenta, e diga os números em "evidencia" (ex.: "9 de 31 pararam em motivacao").',
  '- Amostra pequena (menos de ~20 casos no recorte) = confianca "baixa", ou não proponha. É melhor 0 propostas do que proposta sem base.',
  '- Não repita proposta pendente nem recusada (lista abaixo), a não ser com evidência nova clara; se repetir, diga o que mudou.',
  '- Não proponha regra que já está aprovada. No máximo 6 propostas, as de maior impacto primeiro.',
  '- Texto em pt-BR simples, sem travessão.',
  '',
  'Responda SÓ com JSON: {"resumo":"2 ou 3 frases do que os dados mostram","propostas":[{"tipo":"conversa|config|produto|curadoria","titulo":"até 90 caracteres","problema":"o que está acontecendo","proposta":"o que mudar","evidencia":"números","confianca":"alta|media|baixa","persona":"marcio|santiago (só conversa)","regra":"(só conversa)","config":{"chave":"(só config)","depois":0}}]}',
].join('\n');

function lerJSON(txt) {
  const t = String(txt || '');
  const i = t.indexOf('{'), f = t.lastIndexOf('}');
  if (i < 0 || f <= i) throw new Error('a IA não devolveu JSON');
  return JSON.parse(t.slice(i, f + 1));
}

async function perguntarIA(entrada) {
  const client = new Anthropic({ timeout: 250_000, maxRetries: 0 });
  let ultimoErro;
  for (const model of MODELOS) {
    try {
      const msg = await client.messages.stream({
        model, max_tokens: 16000, thinking: { type: 'adaptive' },
        system: CONTEXTO,
        messages: [{ role: 'user', content: entrada }],
      }).finalMessage();
      const txt = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
      return { modelo: model, saida: lerJSON(txt) };
    } catch (e) {
      ultimoErro = e;
      if (!(e && (e.status === 404 || (e.status === 400 && /model/i.test(e.message || ''))))) throw e;   // só troca de modelo se o modelo não existe
    }
  }
  throw ultimoErro;
}

async function analisar(sess, dias) {
  const r = redis();
  if (!(await r.set('ac:melhorias:rodando', '1', 'EX', 280, 'NX'))) return { ok: false, erro: 'Já tem uma análise rodando. Espere uns minutos.' };
  try {
    const [ev, cfg, rm, rs, lista] = await Promise.all([evidencia(dias), configAtual(true), regrasAprovadas('marcio', true), regrasAprovadas('santiago', true), todas()]);
    const config = Object.fromEntries(Object.entries(CONFIG_EDITAVEL).map(([k, d]) => [k, { rotulo: d.rotulo, atual: cfg[k], min: d.min, max: d.max }]));
    const jaVistas = lista.filter((m) => m.status === 'pendente' || m.status === 'recusada').slice(0, 40)
      .map((m) => ({ status: m.status, tipo: m.tipo, titulo: m.titulo, motivo_recusa: m.motivoRecusa || undefined }));
    const entrada = [
      'EVIDÊNCIA (JSON):', JSON.stringify(ev),
      '', 'CONFIG (chaves que podem ser propostas):', JSON.stringify(config),
      '', 'REGRAS JÁ APROVADAS:', JSON.stringify({ marcio: rm.map((x) => x.texto), santiago: rs.map((x) => x.texto) }),
      '', 'PROPOSTAS PENDENTES OU RECUSADAS:', JSON.stringify(jaVistas),
      '', 'LIMITES DA MEDIÇÃO (não proponha "corrigir" isto, já foi corrigido em 07/12/2026; antes dessa data os números abaixo saem zerados por falta de registro, não por comportamento):',
      '- lp_pergunta e chat_pergunta (onde a conversa para) passaram a ser gravados em 07/12/2026.',
      '- visitas_lp_gratis: a marca de qual LP veio a visita passou a ser gravada em 07/12/2026.',
      '- escolheram_palestrante e nova_apos_nao_encontrado: o evento era descartado até 07/12/2026.',
      'Se o período analisado cobre sobretudo dias anteriores a isso, trate esses números como desconhecidos.',
    ].join('\n');
    const { modelo, saida } = await perguntarIA(entrada);
    const rodada = crypto.randomBytes(4).toString('hex');
    const em = new Date().toISOString();
    const vistas = new Set(lista.filter((m) => m.status === 'pendente').map((m) => chaveTitulo(m.titulo)));
    const novas = [];
    for (const p of (Array.isArray(saida.propostas) ? saida.propostas : []).slice(0, 6)) {
      const tipo = TIPOS.includes(p.tipo) ? p.tipo : null;
      const titulo = corta(p.titulo, 90);
      if (!tipo || titulo.length < 4 || vistas.has(chaveTitulo(titulo))) continue;
      const m = {
        id: crypto.randomBytes(5).toString('hex'), rodada, tipo, titulo,
        problema: corta(p.problema, 800), proposta: corta(p.proposta, 1200), evidencia: corta(p.evidencia, 800),
        confianca: ['alta', 'media', 'baixa'].includes(p.confianca) ? p.confianca : 'baixa',
        status: 'pendente', criadaEm: em, modelo,
      };
      if (tipo === 'conversa') {
        m.persona = PERSONAS[p.persona] ? p.persona : null;
        m.regra = corta(p.regra, 300);
        if (!m.persona || m.regra.length < 10) continue;
      }
      if (tipo === 'config') {
        const d = CONFIG_EDITAVEL[p.config && p.config.chave];
        const depois = Number(p.config && p.config.depois);
        if (!d || !Number.isFinite(depois) || depois < d.min || depois > d.max || depois === cfg[p.config.chave]) continue;
        m.config = { chave: p.config.chave, rotulo: d.rotulo, antes: cfg[p.config.chave], depois: Math.round(depois) };
      }
      await salvar(m); vistas.add(chaveTitulo(titulo)); novas.push(m);
    }
    const resumoRodada = { id: rodada, em, por: quem(sess), dias, modelo, resumo: corta(saida.resumo, 800), propostas: novas.length, evidencia: ev };
    await r.multi().lpush(K_RODADAS, JSON.stringify(resumoRodada)).ltrim(K_RODADAS, 0, 9).exec();
    console.log('MELHORIAS_RODADA', rodada, modelo, novas.length);
    return { ok: true, rodada: resumoRodada, novas: novas.length };
  } finally {
    await r.del('ac:melhorias:rodando').catch(() => {});
  }
}

// ───────────────────────────── aplicar / desfazer ─────────────────────────────
async function lerRegras(persona) {
  try { const l = JSON.parse((await redis().hget(K_REGRAS, persona)) || '[]'); return Array.isArray(l) ? l : []; } catch (e) { return []; }
}
async function aplicar(m, eu, sess) {
  if (m.tipo === 'conversa') {
    const l = await lerRegras(m.persona);
    if (l.some((x) => x.id === m.id)) return { ok: true };
    const total = l.reduce((a, x) => a + x.texto.length, 0) + m.regra.length;
    if (total > TETO_REGRAS) return { ok: false, erro: `As regras aprovadas do ${PERSONAS[m.persona]} passariam de ${TETO_REGRAS} caracteres. Desfaça alguma antes.` };
    l.push({ id: m.id, texto: m.regra, em: new Date().toISOString(), por: eu.email });
    await redis().hset(K_REGRAS, m.persona, JSON.stringify(l));
    await regrasAprovadas(m.persona, true);
    return { ok: true };
  }
  if (m.tipo === 'config') {
    const atual = (await configAtual(true))[m.config.chave];
    // confere o valor de antes: se alguém mudou à mão depois da proposta, não desfaz em silêncio
    if (atual !== m.config.antes) return { ok: false, erro: `O valor mudou desde a proposta (era ${m.config.antes}, agora é ${atual}). Recuse e rode a análise de novo.` };
    await redis().hset(K_CONFIG, m.config.chave, String(m.config.depois));
    await configAtual(true);
    return { ok: true };
  }
  if (m.tipo === 'produto') {
    const j = await requisicoes(sess, { op: 'criar', titulo: `[Melhoria IA] ${m.titulo}`.slice(0, 140), tipo: 'Nova funcionalidade', prioridade: 'Média',
      descricao: [`Problema: ${m.problema}`, `Proposta: ${m.proposta}`, `Evidência: ${m.evidencia}`, `Aprovada na aba Melhorias por ${eu.nome || eu.email}.`].join('\n\n').slice(0, 4000) });
    if (!j.ok) return j;
    m.reqId = j.requisicao.id;
    return { ok: true };
  }
  return { ok: true };   // curadoria: a tela copia o texto; aplicar só registra que foi levado
}
async function desfazer(m) {
  if (m.tipo === 'conversa') {
    const l = (await lerRegras(m.persona)).filter((x) => x.id !== m.id);
    await redis().hset(K_REGRAS, m.persona, JSON.stringify(l));
    await regrasAprovadas(m.persona, true);
    return { ok: true };
  }
  if (m.tipo === 'config') {
    const atual = (await configAtual(true))[m.config.chave];
    if (atual !== m.config.depois) return { ok: false, erro: `O valor já foi mudado depois (agora é ${atual}). Nada foi desfeito.` };
    if (m.config.antes === CONFIG_EDITAVEL[m.config.chave].padrao()) await redis().hdel(K_CONFIG, m.config.chave);
    else await redis().hset(K_CONFIG, m.config.chave, String(m.config.antes));
    await configAtual(true);
    return { ok: true };
  }
  return { ok: false, erro: 'Este tipo não tem o que desfazer aqui.' };
}

// ───────────────────────────── rota ─────────────────────────────
export async function melhorias(sess, b = {}) {
  if (!equipe(sess)) return { ok: false, erro: 'Acesso restrito.' };
  const eu = quem(sess);
  const aprovador = podeMelhorias(eu.email);
  const op = b.op || 'listar';

  if (op === 'analisar') {
    const dias = [7, 14, 30, 60, 90].includes(Number(b.dias)) ? Number(b.dias) : 30;
    return analisar(sess, dias);
  }

  if (['aprovar', 'recusar', 'aplicar', 'desfazer', 'editar'].includes(op)) {
    if (!aprovador) return { ok: false, erro: 'Só quem aprova melhorias pode fazer isso.' };
    const v = await redis().hget(K, String(b.id || ''));
    if (!v) return { ok: false, erro: 'Proposta não encontrada.' };
    const m = JSON.parse(v);
    const agora = new Date().toISOString();
    if (op === 'editar') {
      if (m.status !== 'pendente') return { ok: false, erro: 'Só dá para editar proposta pendente.' };
      if (m.tipo === 'conversa' && b.regra != null) { const t = corta(b.regra, 300); if (t.length < 10) return { ok: false, erro: 'A regra ficou curta demais.' }; m.regra = t; }
      if (b.proposta != null) m.proposta = corta(b.proposta, 1200) || m.proposta;
      m.editadaPor = eu; m.editadaEm = agora;
    } else if (op === 'aprovar') {
      if (m.status !== 'pendente') return { ok: false, erro: 'Esta proposta já foi decidida.' };
      m.status = 'aprovada'; m.decididaPor = eu; m.decididaEm = agora;
    } else if (op === 'recusar') {
      if (m.status !== 'pendente' && m.status !== 'aprovada') return { ok: false, erro: 'Esta proposta já foi aplicada; use desfazer.' };
      m.status = 'recusada'; m.decididaPor = eu; m.decididaEm = agora; m.motivoRecusa = corta(b.motivo, 400);
    } else if (op === 'aplicar') {
      if (m.status !== 'aprovada') return { ok: false, erro: 'Aprove antes de aplicar.' };
      const j = await aplicar(m, eu, sess);
      if (!j.ok) return j;
      m.status = 'aplicada'; m.aplicadaPor = eu; m.aplicadaEm = agora;
    } else {
      if (m.status !== 'aplicada') return { ok: false, erro: 'Só dá para desfazer o que foi aplicado.' };
      const j = await desfazer(m);
      if (!j.ok) return j;
      m.status = 'desfeita'; m.desfeitaPor = eu; m.desfeitaEm = agora;
    }
    await salvar(m);
    return { ok: true, proposta: m };
  }

  const [lista, rodadas, cfg, rm, rs] = await Promise.all([
    todas(), redis().lrange(K_RODADAS, 0, 9), configAtual(true), regrasAprovadas('marcio', true), regrasAprovadas('santiago', true),
  ]);
  const ult = rodadas.map((x) => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean);
  return {
    ok: true, aprovador, propostas: lista, rodadas: ult.map(({ evidencia: _e, ...x }) => x), ultimaEvidencia: ult[0] ? ult[0].evidencia : null,
    config: Object.fromEntries(Object.entries(CONFIG_EDITAVEL).map(([k, d]) => [k, { rotulo: d.rotulo, atual: cfg[k], padrao: d.padrao() }])),
    regras: { marcio: rm, santiago: rs }, personas: PERSONAS,
    pendentes: lista.filter((m) => m.status === 'pendente').length,
  };
}
