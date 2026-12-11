import crypto from 'node:crypto';
import { redis, hs, assinaturaAtivaPorDocumento, dadosContato, normalizaDocumento, listarCuradorias, negociosPagos, documentoDoNegocio, limiteDispDaEmpresa, gravarLimiteDisp, LIMITE_DISP, criarDemandaGratuita, listarPalestrasGratuitas, enriquecerCandidatos, responderCandidatoHS, ETAPAS_GRAT, moverGratuita, porquesDoPalestrante, infoTokensHS, produtoDaEmpresa, produtoDaAssinatura, docVariantes, PROP_DESC_PRODUTO, PROP_TESTE, PIPE_AC as PIPE_AC_LIB, STAGE_PAGO_AC as STAGE_PAGO_LIB, rotuloEmpresa, ehTeste, PROP_PRODUTO, consumirCredito, jornadaDaCuradoria } from './_lib.js';
import { donosHubSpot, gravarDonoHubSpot, ownerIdPorEmail, mapaOwners, KATY_OWNER_ID, MARIA_OWNER_ID } from './_donos.js';
import { criarPreviaCuradoria } from './_previa.js';
import { avisarDonoDaEmpresa } from './_eventos.js';

/**
 * Usuários por empresa. A assinatura continua sendo o negócio "Pago" casado pelo CPF/CNPJ
 * do comprador; esse documento é a EMPRESA (org). Dentro dela vivem N usuários, cada um com
 * e-mail + senha. Quantos cabem é a propriedade `quantidade_usuarios` do negócio da
 * assinatura (preenchida à mão no HubSpot). A cota conta TODOS, admins inclusive.
 *
 * Papéis: 'admin' vê todas as curadorias da empresa e gerencia os usuários;
 * 'usuario' vê só as que ele mesmo criou.
 *
 * Redis (o da ferramenta, persistente, sem TTL nos usuários):
 *   ac:org:<doc>:usuarios   hash  email -> JSON {email,nome,papel,status,senha,criadoEm,convidadoPor,contatoId}
 *   ac:usuario:<email>      string -> doc (cada e-mail pertence a uma empresa só)
 *   ac:sessao:<token>       JSON {email,doc}      30 dias
 *   ac:link:<token>         JSON {email,doc,tipo}  convite 7 dias / senha 2 horas
 */

export const PROP_QTD_USUARIOS = process.env.PROP_QTD_USUARIOS || 'quantidade_usuarios';
const QTD_PADRAO = Number(process.env.QTD_USUARIOS_PADRAO || 1);
const APP_URL = process.env.APP_URL || 'https://lps.profissionaissa.com/auto-curadoria-briefing';
const SESSAO_S = 60 * 60 * 24 * 30;
const CONVITE_S = 60 * 60 * 24 * 7;
const RESET_S = 60 * 60 * 2;

// propriedades de CONTATO que o workflow do HubSpot usa para mandar o e-mail
const PROP_LINK = 'auto_curadoria_link';
const PROP_TIPO = 'auto_curadoria_email_tipo';
const PROP_CONVIDOU = 'auto_curadoria_convidado_por';

const kUsuarios = (doc) => `ac:org:${doc}:usuarios`;
const kUsuario = (email) => `ac:usuario:${email}`;
const kSessao = (t) => `ac:sessao:${t}`;
const kLink = (t) => `ac:link:${t}`;

export const normEmail = (e) => String(e || '').trim().toLowerCase();
// tira o e-mail de dentro do que a pessoa escreveu ("<x@y.com>", "mailto:x@y.com", "x@y.com.") -> '' se não achar
const RE_EMAIL = /[a-z0-9._%+'-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/;
export const extrairEmail = (t) => {
  const m = normEmail(t).replace(/^mailto:/, '').match(RE_EMAIL);
  const e = m ? m[0].replace(/^\.+/, '') : '';
  return e && emailValido(e) ? e : '';
};
export const emailValido = (e) => { const v = normEmail(e); return /^[a-z0-9._%+'-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(v) && !/\.\.|^\.|\.@|@-|-\./.test(v); };

// Celular brasileiro em E.164 (+55 + DDD + 9 + 8 dígitos). Aceita com ou sem +55,
// com espaços, parênteses e traço. Devolve '' se não for um celular válido.
export function normCelular(bruto) {
  let d = String(bruto || '').replace(/\D/g, '');
  if (d.length === 13 && d.startsWith('55')) d = d.slice(2);
  if (d.length !== 11) return '';
  if (!/^[1-9][1-9]9\d{8}$/.test(d)) return '';
  return `+55${d}`;
}
// aba Melhorias (IA propõe, a equipe aprova): só Renato e Manu veem e aprovam (Renato, 07/12/2026)
export const ACESSO_MELHORIAS = ['renato.denck@profissionaissa.com', 'emanuelle.smaniotto@profissionaissa.com'];
// aceita @profissionaissa.com e @profissionaissa.com.br (a conta do painel usa o .com.br)
export const podeMelhorias = (e) => ACESSO_MELHORIAS.includes(String(e || '').trim().toLowerCase().replace(/@profissionaissa\.com\.br$/, '@profissionaissa.com'));
export const ERRO_CELULAR = 'Celular inválido. Use +55, DDD e número, ex.: +55 41 99999-9999.';
const token = () => crypto.randomBytes(24).toString('base64url');

// ── senha ───────────────────────────────────────────────────────────────────
export function hashSenha(senha) {
  const sal = crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(String(senha), sal, 64).toString('hex');
  return `scrypt$${sal}$${h}`;
}
export function confereSenha(senha, guardado) {
  const [alg, sal, h] = String(guardado || '').split('$');
  if (alg !== 'scrypt' || !sal || !h) return false;
  const calc = crypto.scryptSync(String(senha), sal, 64);
  const esperado = Buffer.from(h, 'hex');
  return esperado.length === calc.length && crypto.timingSafeEqual(calc, esperado);
}
export function senhaFraca(senha) {
  const s = String(senha || '');
  if (s.length < 8) return 'A senha precisa ter pelo menos 8 caracteres.';
  if (!/[a-zA-Z]/.test(s) || !/\d/.test(s)) return 'Use letras e números na senha.';
  return '';
}

// ── usuários da empresa ─────────────────────────────────────────────────────
export async function listarUsuarios(doc) {
  const h = await redis().hgetall(kUsuarios(doc));
  return Object.values(h || {}).map((v) => { try { return JSON.parse(v); } catch (e) { return null; } })
    .filter(Boolean)
    .sort((a, b) => (a.papel === b.papel ? String(a.nome || a.email).localeCompare(String(b.nome || b.email)) : a.papel === 'admin' ? -1 : 1));
}
async function lerUsuario(doc, email) {
  const v = await redis().hget(kUsuarios(doc), normEmail(email));
  try { return v ? JSON.parse(v) : null; } catch (e) { return null; }
}
async function gravarUsuario(doc, u) {
  await redis().hset(kUsuarios(doc), u.email, JSON.stringify(u));
  await redis().set(kUsuario(u.email), doc);
}
export const publico = (u) => ({ email: u.email, nome: u.nome || '', celular: u.celular || '', papel: u.papel, status: u.status, criadoEm: u.criadoEm || null, ultimoAcesso: u.ultimoAcesso || null,
  ...(u.superAdmin ? { superAdmin: true } : {}), ...(u.melhorias ? { melhorias: true } : {}), ...(u.oraculo ? { oraculo: true } : {}), ...(u.gratuitas ? { gratuitas: true } : {}), ...(u.suporte ? { suporte: true } : {}), ...(u.produto === 'essencial' ? { produto: 'essencial' } : {}) });

// "Último acesso": gravado no login, ao criar a senha e a cada abertura do painel.
// Só regrava se passou 10 min (evita escrever no Redis a cada clique). Nunca lança.
// ── aviso de acesso ao proprietário (Márcio, 11/12/2026) ──────────────────────────────
// Todo dia (cron da Vercel): empresa paga e ativa em que ninguém entra há 7 dias manda um aviso ao
// proprietário (uma vez). Quando alguém da empresa volta a entrar, manda "voltou a acessar".
const DIAS_SEM_ACESSO = 7;
const kSumiu = (doc) => `ac:acesso:sumiu:${doc}`;
const fmtData = (iso) => new Date(iso).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
async function avisarVoltou(doc, u) {
  try {
    const v = await redis().get(kSumiu(doc));
    if (!v) return;
    await redis().del(kSumiu(doc));
    const f = JSON.parse(v);
    const dias = Math.round((Date.now() - Date.parse(f.desde)) / 86400000);
    await avisarDonoDaEmpresa({ dealId: f.dealId, empresa: f.empresa, doc, titulo: `Voltou a acessar: ${f.empresa}`,
      linhas: [`${u.nome || u.email} entrou na Auto Curadoria hoje, depois de ${dias} dias sem ninguém da empresa acessar.`] });
  } catch (e) { console.error('AVISO_VOLTOU_FALHOU', e.message); }
}
export async function verificarAcessos() {
  const r = await _empresas();
  const out = { avisadas: [], ok: true };
  for (const e of r.empresas || []) {
    if (!e.pago || !e.ativa || e.teste || !e.dealId || !e.doc) continue;
    const desde = e.ultimoAcesso || e.closedate;
    if (!desde) continue;
    const dias = Math.floor((Date.now() - Date.parse(desde)) / 86400000);
    if (dias < DIAS_SEM_ACESSO || (await redis().get(kSumiu(e.doc)))) continue;
    const empresa = String(e.nome || '').split(' | ')[0];
    const linhas = e.ultimoAcesso
      ? [`Ninguém da empresa entra na Auto Curadoria desde ${fmtData(desde)} (${dias} dias).`]
      : [`A empresa tem acesso desde ${fmtData(desde)} (${dias} dias) e ninguém entrou ainda.`];
    linhas.push(`Usuários: ${e.usuarios || 0}${(e.admins || []).length ? ` · Admin: ${e.admins.join(', ')}` : ''}`);
    const ok = await avisarDonoDaEmpresa({ dealId: e.dealId, empresa, doc: e.doc, titulo: `${dias} dias sem acesso: ${empresa}`, linhas });
    if (ok) { await redis().set(kSumiu(e.doc), JSON.stringify({ desde, dealId: e.dealId, empresa })); out.avisadas.push(empresa); }
  }
  console.log('VERIFICAR_ACESSOS', out.avisadas.length, out.avisadas.join(', '));
  return out;
}
export async function marcarAcesso(doc, email) {
  try {
    if (ehSuper(email) && !(await lerUsuario(doc, email))) return;
    const u = await lerUsuario(doc, email);
    if (!u) return;
    const agora = Date.now();
    if (u.ultimoAcesso && agora - Date.parse(u.ultimoAcesso) < 10 * 60 * 1000) return;
    u.ultimoAcesso = new Date(agora).toISOString();
    await gravarUsuario(doc, u);
    await avisarVoltou(doc, u);
  } catch (e) { console.error('marcarAcesso falhou:', e.message); }
}

// limite de usuários = `quantidade_usuarios` do negócio da assinatura (vazio -> padrão)
export async function limiteUsuarios(doc) {
  const a = await assinaturaAtivaPorDocumento(doc);
  const n = Number(a?.props?.[PROP_QTD_USUARIOS]);
  return { assinatura: a, limite: Number.isFinite(n) && n > 0 ? Math.floor(n) : QTD_PADRAO };
}

// ── links (convite / redefinir senha) e e-mail pelo HubSpot ─────────────────
async function criarLink(doc, email, tipo) {
  const t = token();
  await redis().set(kLink(t), JSON.stringify({ email, doc, tipo }), 'EX', tipo === 'senha' ? RESET_S : CONVITE_S);
  return { token: t, url: `${APP_URL}?acesso=${t}` };
}

// O e-mail sai do HubSpot: a ferramenta grava o link numa propriedade do CONTATO e um
// workflow (gatilho: auto_curadoria_link mudou, reinscrição ligada) manda o e-mail com o
// token {{contact.auto_curadoria_link}}. Cria o contato se não existir. Nunca lança.
export async function enviarLinkPorEmail({ email, nome, url, tipo, convidadoPor, celular }) {
  try {
    const busca = await hs('/crm/v3/objects/contacts/search', 'POST', {
      filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email }] }],
      properties: ['email'], limit: 1,
    });
    let contatoId = busca.results?.[0]?.id;
    if (!contatoId) {
      const [first, ...rest] = String(nome || '').trim().split(/\s+/);
      const c = await hs('/crm/v3/objects/contacts', 'POST', {
        properties: { email, ...(first ? { firstname: first } : {}), ...(rest.length ? { lastname: rest.join(' ') } : {}) },
      });
      contatoId = c.id;
    }
    await hs(`/crm/v3/objects/contacts/${contatoId}`, 'PATCH', {
      properties: { [PROP_LINK]: url, [PROP_TIPO]: tipo, [PROP_CONVIDOU]: convidadoPor || '', ...(celular ? { mobilephone: celular } : {}) },
    });
    return { enviado: true, contatoId };
  } catch (e) {
    console.error('ENVIO_LINK_FALHOU', email, e.message.slice(0, 300));
    return { enviado: false };
  }
}

// Grava o celular no contato do HubSpot (campo "Celular"). Nunca lança.
async function celularNoContato(email, celular) {
  try {
    const busca = await hs('/crm/v3/objects/contacts/search', 'POST', {
      filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email }] }],
      properties: ['email'], limit: 1,
    });
    const id = busca.results?.[0]?.id;
    if (id) await hs(`/crm/v3/objects/contacts/${id}`, 'PATCH', { properties: { mobilephone: celular } });
  } catch (e) { console.error('CELULAR_CONTATO_FALHOU', email, e.message.slice(0, 200)); }
}

// O próprio usuário logado informa o celular (quem entrou antes do campo existir).
export async function salvarMeuCelular(sess, bruto) {
  const celular = normCelular(bruto);
  if (!celular) return { ok: false, erro: ERRO_CELULAR };
  const u = await lerUsuario(sess.doc, sess.email);
  if (!u) return { ok: false, motivo: 'sessao', erro: 'Sua sessão expirou. Entre de novo.' };
  u.celular = celular;
  await gravarUsuario(sess.doc, u);
  await celularNoContato(u.email, celular);
  return { ok: true, usuario: publico(u) };
}

// ── suporte PSA (super admin) ────────────────────────────────────────────────
// Só os e-mails desta lista veem o painel de empresas e entram em qualquer empresa.
// A entrada é SOMENTE LEITURA e invisível: não aparece em Usuários, não grava último
// acesso nem cria nada no HubSpot.
// Equipe PSA com acesso total (Renato, 19/11/2026: a Manu com os mesmos acessos dele). A lista da
// env SOMA com esta (não substitui), pra ninguém daqui sumir por uma env antiga na Vercel.
// 01/12/2026: + Katyeli e Maria Eduarda (aba Empresas).
const EQUIPE_PSA = ['renato.denck@profissionaissa.com', 'marcio.spagnolo@profissionaissa.com', 'emanuelle.smaniotto@profissionaissa.com', 'katyeli.madril@profissionaissa.com', 'maria.guimaraes@profissionaissa.com'];
const listaEmails = (env) => [...new Set([...EQUIPE_PSA, ...String(env || '').split(',')].map((e) => normEmail(e)).filter(Boolean))];
const SUPER = listaEmails(process.env.SUPER_ADMINS);
// Super admins: a lista fixa da Vercel (SUPER_ADMINS) + quem a equipe liberou na aba "Usuários PSA"
// (Redis ac:supers; Renato, 11/12/2026). O extra é recarregado a cada 30 s ao ler a sessão.
const K_SUPERS = 'ac:supers';
let _supersExtra = new Set(), _supersEm = 0;
export async function atualizarSupers(forcar = false) {
  if (!forcar && Date.now() - _supersEm < 30000) return;
  try { _supersExtra = new Set(((await redis().smembers(K_SUPERS)) || []).map(normEmail)); _supersEm = Date.now(); } catch (e) {}
}
export const ehSuperFixo = (email) => SUPER.includes(normEmail(email));
export const ehSuper = (email) => SUPER.includes(normEmail(email)) || _supersExtra.has(normEmail(email));
const SUPORTE_S = 60 * 60 * 4;
// Demandas gratuitas: por enquanto só o Renato (lista editável por env, separada por vírgula)
const GRATUITAS = listaEmails(process.env.DEMANDAS_GRATUITAS);
export const podeGratuitas = (email) => GRATUITAS.includes(normEmail(email));
// suporte PSA logado como ele mesmo vê a pipeline inteira; no modo suporte vê só a empresa visitada
const veTudoGrat = (sess) => !sess.suporte && ehSuper(sess.email);
const OBRIG_GRATUITA = ['nome', 'empresa', 'email', 'telefone', 'empresaPalestra', 'nomeEvento', 'qtdEspectadores', 'macroTema', 'publicoAlvo', 'formato', 'data', 'horario', 'duracao', 'localEvento', 'cidade', 'local', 'orcamento', 'vendaIngresso', 'motivacao', 'sentimento', 'briefing'];
// Cada empresa vê só as palestras gratuitas que ela criou (índice no Redis por documento).
// O suporte PSA (super admin) vê a pipeline inteira.
const kGratuitas = (doc) => `ac:org:${doc}:gratuitas`;
// a empresa não recebe o contato direto do palestrante (fala pela PSA); o e-mail só é usado no servidor
const semContato = (c) => { delete c.email; delete c.telefone; delete c.link_do_perfil_do_palestrante; return c; };
export async function palestrasGratuitas(sess) {
  if (!sess || !sess.gratuitas) return { ok: false, erro: 'Acesso restrito.' };
  const ids = veTudoGrat(sess) ? null : await redis().smembers(kGratuitas(sess.doc));
  const r = await listarPalestrasGratuitas(ids);
  r.palestras.forEach((p) => p.candidatos.forEach(semContato));
  if (!veTudoGrat(sess)) { delete r.erroDetalhe; return { ok: true, todas: false, ...r }; }   // detalhe técnico só para o suporte PSA
  // suporte PSA: diz de qual empresa é cada palestra (para o filtro)
  const docPorDeal = {};
  let cursor = '0';
  do {
    const [c, keys] = await redis().scan(cursor, 'MATCH', 'ac:org:*:gratuitas', 'COUNT', 500);
    cursor = c;
    for (const k of keys) { const doc = k.split(':')[2]; for (const id of await redis().smembers(k)) docPorDeal[id] = doc; }
  } while (cursor !== '0');
  const nomes = {};
  for (const doc of [...new Set(Object.values(docPorDeal))]) nomes[doc] = await nomeDaEmpresa(doc);
  for (const p of r.palestras) {
    let doc = docPorDeal[p.id];
    // criada antes do registro por empresa: descobre a empresa pelo e-mail de quem criou
    if (!doc) {
      const email = normEmail((String(p.auto_curadoria_usuario || '').match(/<([^>]+)>/) || [])[1] || '');
      if (email) { doc = await redis().get(kUsuario(email)).catch(() => null); if (doc && !(doc in nomes)) nomes[doc] = await nomeDaEmpresa(doc); }
    }
    p.empresa = doc ? (nomes[doc] || `Documento ${doc}`) : 'Empresa não identificada';
  }
  return { ok: true, todas: true, ...r };
}
// nome da empresa = nome do negócio da assinatura (cache de 1 dia)
async function nomeDaEmpresa(doc) {
  const k = `ac:org:${doc}:nome:v2`;   // v2: descarta o cache antigo de 1 dia
  try { const c = await redis().get(k); if (c) return c; } catch (e) {}
  let nome = '';
  try { nome = String((await assinaturaAtivaPorDocumento(doc))?.props?.dealname || '').trim(); } catch (e) {}
  if (nome) await redis().set(k, nome, 'EX', 600).catch(() => {});   // 10 min: renomear o negócio aparece logo
  return nome;
}
// candidatos de UMA palestra, com foto e wiki (a empresa só abre as palestras dela)
export async function candidatosDaGratuita(sess, b) {
  if (!sess || !sess.gratuitas) return { ok: false, erro: 'Acesso restrito.' };
  const id = String(b.dealId || '').replace(/\D/g, '');
  if (!id) return { ok: false, erro: 'Palestra não informada.' };
  if (!veTudoGrat(sess) && !(await redis().sismember(kGratuitas(sess.doc), id))) return { ok: false, erro: 'Esta palestra não é da sua empresa.' };
  const { palestras, erroCandidatos } = await listarPalestrasGratuitas([id]);
  if (!palestras.length) return { ok: false, erro: 'Palestra não encontrada.' };
  return { ok: true, candidatos: (await enriquecerCandidatos(palestras[0].candidatos)).map(semContato), erroCandidatos };
}
// Aprovar/reprovar um candidato de uma palestra gratuita da própria empresa
export async function responderCandidato(sess, b) {
  if (!sess || !sess.gratuitas) return { ok: false, erro: 'Acesso restrito.' };
  const dealId = String(b.dealId || '').replace(/\D/g, ''), candId = String(b.candidatoId || '').replace(/\D/g, '');
  const resposta = String(b.resposta || '');
  const mensagem = String(b.mensagem || '').trim().slice(0, 3000);
  if (!dealId || !candId) return { ok: false, erro: 'Candidato não informado.' };
  if (!['Aprovado', 'Reprovado'].includes(resposta)) return { ok: false, erro: 'Resposta inválida.' };
  if (!ehSuper(sess.email) && !(await redis().sismember(kGratuitas(sess.doc), dealId))) return { ok: false, erro: 'Esta palestra não é da sua empresa.' };
  // o candidato precisa ser desta palestra
  const { palestras } = await listarPalestrasGratuitas([dealId]);
  if (!palestras.length || !palestras[0].candidatos.some((c) => String(c.id) === candId)) return { ok: false, erro: 'Este candidato não é desta palestra.' };
  const pal = palestras[0];
  if (pal.dealstage === ETAPAS_GRAT.perdido) return { ok: false, erro: 'Esta demanda foi cancelada.' };
  try { await responderCandidatoHS(candId, resposta, mensagem); }
  catch (e) {
    console.error('RESPONDER_CANDIDATO', e.message.slice(0, 300));
    if (!/40[13]/.test(e.message)) return { ok: false, erro: 'Não consegui gravar a resposta agora.' };
    let detalhe = '';
    if (ehSuper(sess.email)) {   // suporte PSA: diz qual app do HubSpot precisa do escopo
      const t = await infoTokensHS().catch(() => ({}));
      const fmt = (x) => (x ? `app ${x.appId || '?'} (escopos custom: ${(x.custom || []).join(', ') || 'nenhum'})` : 'não configurado');
      detalhe = `

Token principal: ${fmt(t.principal)}
Token extra: ${fmt(t.extra)}
Falta o escopo crm.objects.custom.write em um deles.`;
    }
    return { ok: false, erro: 'Sem permissão para gravar a resposta no HubSpot.' + detalhe };
  }
  // com aprovado -> Palestrante selecionado. Fechar é decisão da empresa (botão Finalizar),
  // porque pode haver mais de um palestrante escolhido.
  const cands = pal.candidatos.map((c) => (String(c.id) === candId ? { ...c, resposta_ao_palestrante: resposta } : c));
  const pendentes = cands.filter((c) => !c.resposta_ao_palestrante).length;
  const temAprovado = cands.some((c) => c.resposta_ao_palestrante === 'Aprovado');
  let etapa = pal.dealstage;
  const alvo = temAprovado && pal.dealstage === ETAPAS_GRAT.novo ? ETAPAS_GRAT.selecionado : null;
  if (alvo) {
    try { await moverGratuita(dealId, alvo); etapa = alvo; } catch (e) { console.error('MOVER_GRATUITA', e.message.slice(0, 300)); }
  }
  return { ok: true, resposta, mensagem, etapa: nomeEtapaGrat(etapa), pendentes };
}
const nomeEtapaGrat = (id) => ({ [ETAPAS_GRAT.novo]: 'Novo', [ETAPAS_GRAT.selecionado]: 'Palestrante selecionado', [ETAPAS_GRAT.fechado]: 'Negócio fechado', [ETAPAS_GRAT.perdido]: 'Negócio perdido' })[id] || id;

// 3 porquês de UM candidato (só quem tem wiki tem porquês)
export async function porquesDoCandidato(sess, b) {
  if (!sess || !sess.gratuitas) return { ok: false, erro: 'Acesso restrito.' };
  const dealId = String(b.dealId || '').replace(/\D/g, ''), candId = String(b.candidatoId || '').replace(/\D/g, '');
  if (!dealId || !candId) return { ok: false, erro: 'Candidato não informado.' };
  if (!veTudoGrat(sess) && !(await redis().sismember(kGratuitas(sess.doc), dealId))) return { ok: false, erro: 'Esta palestra não é da sua empresa.' };
  const { palestras } = await listarPalestrasGratuitas([dealId]);
  const c = palestras[0]?.candidatos.find((x) => String(x.id) === candId);
  if (!c) return { ok: false, erro: 'Este candidato não é desta palestra.' };
  return { ok: true, porques: await porquesDoPalestrante(dealId, c.email, c.nome_do_palestrante) };
}

// Finalizar a demanda: precisa de ao menos 1 aprovado e de resposta para todos -> Negócio fechado
export async function finalizarGratuita(sess, b) {
  if (!sess || !sess.gratuitas) return { ok: false, erro: 'Acesso restrito.' };
  const dealId = String(b.dealId || '').replace(/\D/g, '');
  if (!dealId) return { ok: false, erro: 'Palestra não informada.' };
  if (!ehSuper(sess.email) && !(await redis().sismember(kGratuitas(sess.doc), dealId))) return { ok: false, erro: 'Esta palestra não é da sua empresa.' };
  const { palestras } = await listarPalestrasGratuitas([dealId]);
  const pal = palestras[0];
  if (!pal) return { ok: false, erro: 'Palestra não encontrada.' };
  if (pal.dealstage === ETAPAS_GRAT.perdido) return { ok: false, erro: 'Esta demanda foi cancelada.' };
  const aprovados = pal.candidatos.filter((c) => c.resposta_ao_palestrante === 'Aprovado').length;
  const pendentes = pal.candidatos.filter((c) => !c.resposta_ao_palestrante).length;
  if (!aprovados) return { ok: false, erro: 'Aprove pelo menos um palestrante antes de finalizar.' };
  if (pendentes) return { ok: false, erro: `Ainda há ${pendentes} candidato${pendentes === 1 ? '' : 's'} sem resposta. Responda todos (Aprovado ou Reprovado) para finalizar.` };
  try { await moverGratuita(dealId, ETAPAS_GRAT.fechado); }
  catch (e) { console.error('FINALIZAR_GRATUITA', e.message.slice(0, 300)); return { ok: false, erro: 'Não consegui finalizar agora. Tente de novo.' }; }
  return { ok: true, etapa: 'Negócio fechado' };
}

// Cancelar a demanda: todos os candidatos recebem "Demanda cancelada" e o negócio vai para Negócio perdido
export async function cancelarGratuita(sess, b) {
  if (!sess || !sess.gratuitas) return { ok: false, erro: 'Acesso restrito.' };
  const dealId = String(b.dealId || '').replace(/\D/g, '');
  if (!dealId) return { ok: false, erro: 'Palestra não informada.' };
  if (!ehSuper(sess.email) && !(await redis().sismember(kGratuitas(sess.doc), dealId))) return { ok: false, erro: 'Esta palestra não é da sua empresa.' };
  const { palestras } = await listarPalestrasGratuitas([dealId]);
  if (!palestras.length) return { ok: false, erro: 'Palestra não encontrada.' };
  const mensagem = String(b.mensagem || '').trim().slice(0, 3000) || 'A demanda foi cancelada pelo contratante. Obrigado pelo interesse.';
  const falhas = [];
  for (const c of palestras[0].candidatos) {
    try { await responderCandidatoHS(String(c.id), 'Demanda cancelada', mensagem); }
    catch (e) { falhas.push(c.nome_do_palestrante || c.id); console.error('CANCELAR_CANDIDATO', c.id, e.message.slice(0, 200)); }
  }
  if (falhas.length) return { ok: false, erro: `Não consegui avisar ${falhas.length} candidato(s): ${falhas.join(', ')}. A demanda não foi cancelada.` };
  try { await moverGratuita(dealId, ETAPAS_GRAT.perdido); }
  catch (e) { console.error('CANCELAR_GRATUITA', e.message.slice(0, 300)); return { ok: false, erro: 'Os candidatos foram avisados, mas não consegui mover o negócio. Tente de novo.' }; }
  return { ok: true, etapa: 'Negócio perdido' };
}
export async function demandaGratuita(sess, b) {
  if (!sess || !sess.gratuitas) return { ok: false, erro: 'Acesso restrito.' };
  b.orcamento = 'Gratuito';   // palestra gratuita: orçamento é sempre gratuito
  const online = /online/i.test(String(b.formato || '')) || String(b.local || '') === 'Online';
  if (online) { b.local = b.local || 'Online'; b.localEvento = String(b.localEvento || '').trim() || 'Online'; }
  const faltam = OBRIG_GRATUITA.filter((k) => !(online && k === 'cidade') && !String(b[k] || '').trim());
  if (faltam.length) return { ok: false, erro: `Falta preencher: ${faltam.join(', ')}.` };
  const briefing = {};
  for (const k of [...OBRIG_GRATUITA, 'microTema', 'macroTemaSecundario', 'palestranteDesejado']) briefing[k] = String(b[k] || '').trim().slice(0, 4000);
  const r = await criarDemandaGratuita(briefing, { email: sess.email, nome: sess.nome });
  await redis().sadd(kGratuitas(sess.doc), String(r.negocioId)).catch((e) => console.error('GRATUITA_INDICE', e.message));
  return { ok: true, ...r, url: `https://app.hubspot.com/contacts/49656171/record/0-3/${r.negocioId}` };
}

// Oráculo: liberado empresa por empresa pelo suporte PSA (chave ac:org:<doc>:oraculo)
// Palestras gratuitas liberadas por empresa (liga/desliga na aba Empresas)
const kGratOn = (doc) => `ac:org:${doc}:gratuitas_on`;
export const gratuitasLiberadas = async (doc) => (doc ? (await redis().get(kGratOn(doc))) === '1' : false);
export async function liberarGratuitas(sess, b) {
  if (!sess || !ehSuper(sess.realEmail || sess.email) || sess.suporte) return { ok: false, erro: 'Acesso restrito.' };
  let doc = normalizaDocumento(b.doc)?.valor || '';
  if (!doc && b.dealId) doc = await documentoDoNegocio(String(b.dealId).replace(/\D/g, ''));
  if (!doc) return { ok: false, erro: 'Não achamos o CPF/CNPJ dessa empresa no HubSpot (contato ou empresa do negócio).' };
  if (b.liberar) await redis().set(kGratOn(doc), '1'); else await redis().del(kGratOn(doc));
  return { ok: true, doc, gratuitas: !!b.liberar };
}
const kOraculo = (doc) => `ac:org:${doc}:oraculo`;
export const oraculoLiberado = async (doc) => (doc ? (await redis().get(kOraculo(doc))) === '1' : false);
export async function liberarOraculo(sess, b) {
  if (!sess || !ehSuper(sess.realEmail || sess.email) || sess.suporte) return { ok: false, erro: 'Acesso restrito.' };
  let doc = normalizaDocumento(b.doc)?.valor || '';
  if (!doc && b.dealId) doc = await documentoDoNegocio(String(b.dealId).replace(/\D/g, ''));
  if (!doc) return { ok: false, erro: 'Não achamos o CPF/CNPJ dessa empresa no HubSpot (contato ou empresa do negócio).' };
  if (b.liberar) await redis().set(kOraculo(doc), '1'); else await redis().del(kOraculo(doc));
  return { ok: true, doc, oraculo: !!b.liberar };
}

// Quantidade de usuários: grava `quantidade_usuarios` no negócio da assinatura (vale na hora)
export async function definirQtdUsuarios(sess, b) {
  if (!sess || !ehSuper(sess.realEmail || sess.email) || sess.suporte) return { ok: false, erro: 'Acesso restrito.' };
  const dealId = String(b.dealId || '').replace(/\D/g, '');
  const qtd = Number(b.qtd);
  if (!dealId) return { ok: false, erro: 'Essa empresa não tem negócio de assinatura.' };
  if (!Number.isInteger(qtd) || qtd < 1 || qtd > 1000) return { ok: false, erro: 'Informe um número inteiro de 1 a 1000.' };
  const doc = normalizaDocumento(b.doc)?.valor || '';
  if (doc) {
    const n = (await listarUsuarios(doc).catch(() => [])).length;
    if (qtd < n) return { ok: false, erro: `Essa empresa já tem ${n} usuários. Remova alguém antes de baixar para ${qtd}.` };
  }
  await hs(`/crm/v3/objects/deals/${dealId}`, 'PATCH', { properties: { [PROP_QTD_USUARIOS]: String(qtd) } });
  return { ok: true, limite: qtd };
}

// Limite de pedidos de disponibilidade aguardando resposta, por usuário, desta empresa
export async function definirLimiteDisp(sess, b) {
  if (!sess || !ehSuper(sess.realEmail || sess.email) || sess.suporte) return { ok: false, erro: 'Acesso restrito.' };
  const n = Number(b.qtd);
  if (!Number.isInteger(n) || n < 1 || n > 100) return { ok: false, erro: 'Informe um número inteiro de 1 a 100.' };
  let doc = normalizaDocumento(b.doc)?.valor || '';
  if (!doc && b.dealId) doc = await documentoDoNegocio(String(b.dealId).replace(/\D/g, ''));
  if (!doc) return { ok: false, erro: 'Não achamos o CPF/CNPJ dessa empresa no HubSpot (contato ou empresa do negócio).' };
  await gravarLimiteDisp(doc, n);
  return { ok: true, doc, limiteDisp: n };
}

// negócio da assinatura que o painel pode mexer: pipeline Auto Curadoria, etapa Pago
async function negocioPagoDoPainel(dealIdBruto) {
  const dealId = String(dealIdBruto || '').replace(/\D/g, '');
  if (!dealId) return null;
  const d = await hs(`/crm/v3/objects/deals/${dealId}?properties=pipeline,dealstage`, 'GET');
  const p = d.properties || {};
  return String(p.pipeline) === PIPE_AC_LIB && String(p.dealstage) === STAGE_PAGO_LIB ? dealId : null;
}
const limpaProduto = async (doc) => { const d = normalizaDocumento(doc)?.valor; if (d) { try { await redis().del(`ac:org:${d}:produto`); } catch (e) {} } };

// Essencial <-> Completa: grava auto_curadoria_produto no negócio (manda sobre descrição e nome)
export async function trocarProdutoEmpresa(sess, b) {
  if (!sess || !ehSuper(sess.realEmail || sess.email) || sess.suporte) return { ok: false, erro: 'Acesso restrito.' };
  const produto = b.produto === 'essencial' ? 'essencial' : b.produto === 'completa' ? 'completa' : '';
  if (!produto) return { ok: false, erro: 'Produto inválido.' };
  const dealId = await negocioPagoDoPainel(b.dealId);
  if (!dealId) return { ok: false, erro: 'Essa empresa não tem uma assinatura em Pago.' };
  await hs(`/crm/v3/objects/deals/${dealId}`, 'PATCH', { properties: { [PROP_PRODUTO]: produto } });
  await limpaProduto(b.doc);
  console.log('EMPRESA_PRODUTO', dealId, produto, sess.realEmail || sess.email);
  return { ok: true, produto };
}

// Encerrar o acesso: o negócio sai de Pago (vai p/ Utilizado). A empresa continua vendo as
// curadorias que já montou, mas não monta novas (igual a uma assinatura vencida).
export async function encerrarAcessoEmpresa(sess, b) {
  if (!sess || !ehSuper(sess.realEmail || sess.email) || sess.suporte) return { ok: false, erro: 'Acesso restrito.' };
  const dealId = await negocioPagoDoPainel(b.dealId);
  if (!dealId) return { ok: false, erro: 'Essa empresa não tem uma assinatura em Pago.' };
  if (!(await consumirCredito(dealId))) return { ok: false, erro: 'Não conseguimos mover o negócio agora. Tente de novo.' };
  await limpaProduto(b.doc);
  console.log('EMPRESA_ENCERRADA', dealId, sess.realEmail || sess.email);
  return { ok: true };
}

// Cadastro de empresa pelo painel (Renato, 11/12/2026): a equipe PSA cria o acesso de uma empresa
// direto na aba Empresas, sem checkout. Faz o que a compra faria: contato (com o CPF/CNPJ), empresa
// do CRM, negócio em "Pago" na pipeline Auto Curadoria (produto, teste e nº de acessos) e o
// administrador pendente com o link de criar a senha por e-mail. Marca `ac:boasvindas:<negócio>`
// para o fluxo do HubSpot que chama /api/boas-vindas não mandar um segundo e-mail.
export async function cadastrarEmpresaPainel(sess, b = {}) {
  if (!sess || !ehSuper(sess.realEmail || sess.email) || sess.suporte) return { ok: false, erro: 'Acesso restrito.' };
  const d = normalizaDocumento(b.documento);
  if (!d) return { ok: false, campo: 'documento', erro: 'Informe um CNPJ (14 dígitos) ou CPF (11 dígitos) válido.' };
  const produto = b.produto === 'essencial' ? 'essencial' : 'completa';
  if (produto === 'essencial' && d.tipo !== 'cnpj') return { ok: false, campo: 'documento', erro: 'A Essencial é só para empresas: informe o CNPJ.' };
  const teste = b.teste === true || b.teste === 'true';
  const qtd = Math.round(Number(b.usuarios) || 1);
  if (!(qtd >= 1 && qtd <= 100)) return { ok: false, campo: 'usuarios', erro: 'Acessos: de 1 a 100.' };
  const nome = String(b.nome || '').trim().slice(0, 120);
  if (nome.length < 3) return { ok: false, campo: 'nome', erro: 'Informe o nome completo do administrador.' };
  const email = normEmail(b.email);
  if (!emailValido(email)) return { ok: false, campo: 'email', erro: 'E-mail do administrador inválido.' };
  const celular = b.celular ? normCelular(b.celular) : '';
  if (b.celular && !celular) return { ok: false, campo: 'celular', erro: ERRO_CELULAR };
  let empresa = String(b.empresa || '').trim().slice(0, 160);
  if (!empresa && d.tipo === 'cnpj') empresa = (await nomeEmpresaPorCnpj(d.valor)) || '';
  if (empresa.length < 2) return { ok: false, campo: 'empresa', erro: 'Informe o nome da empresa (não achei pelo CNPJ na Receita).' };
  const doc = d.valor;
  const outro = await redis().get(kUsuario(email));
  if (outro && outro !== doc) return { ok: false, campo: 'email', erro: 'Este e-mail já tem acesso em outra empresa da Auto Curadoria.' };
  if ((await assinaturaAtivaPorDocumento(doc))?.ativa) return { ok: false, campo: 'documento', erro: 'Essa empresa já tem um acesso ativo. Ajuste pela lista de empresas.' };
  if (!(await redis().set(`ac:cadastro-painel:${doc}`, '1', 'EX', 60, 'NX'))) return { ok: false, erro: 'Esse cadastro já está sendo criado. Espere um minuto.' };

  // contato: o CPF/CNPJ no contato é o que liga a empresa ao negócio
  const busca = await hs('/crm/v3/objects/contacts/search', 'POST', {
    filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email }] }], properties: ['email'], limit: 1,
  });
  const [first, ...rest] = nome.split(/\s+/);
  const propsC = { firstname: first, lastname: rest.join(' '), company: empresa, [d.tipo]: doc, ...(celular ? { mobilephone: celular } : {}) };
  let contatoId = busca.results?.[0]?.id;
  if (contatoId) await hs(`/crm/v3/objects/contacts/${contatoId}`, 'PATCH', { properties: propsC });
  else contatoId = (await hs('/crm/v3/objects/contacts', 'POST', { properties: { email, ...propsC } })).id;
  // empresa do CRM com esse CNPJ (cria se não houver)
  let empresaId = '';
  if (d.tipo === 'cnpj') {
    try {
      const e = await hs('/crm/v3/objects/companies/search', 'POST', {
        filterGroups: [{ filters: [{ propertyName: 'cnpj', operator: 'IN', values: docVariantes(d) }] }], properties: ['cnpj'], limit: 1,
      });
      empresaId = e.results?.[0]?.id || '';
      if (!empresaId) empresaId = (await hs('/crm/v3/objects/companies', 'POST', { properties: { name: empresa, cnpj: doc } })).id || '';
      if (empresaId) await hs(`/crm/v4/objects/contacts/${contatoId}/associations/default/companies/${empresaId}`, 'PUT').catch(() => {});
    } catch (e) { console.error('CADASTRO_PAINEL_EMPRESA_FALHOU', doc, String(e.message || e).slice(0, 200)); }
  }
  const rotulo = produto === 'essencial' ? 'Essencial' : 'Completa';
  const deal = await hs('/crm/v3/objects/deals', 'POST', {
    properties: {
      dealname: `${empresa} | ${rotulo} | ${teste ? 'Gratuito' : 'Pago'}`,
      pipeline: PIPE_AC_LIB, dealstage: STAGE_PAGO_LIB, closedate: new Date().toISOString(),
      [PROP_PRODUTO]: produto, [PROP_DESC_PRODUTO]: `Auto Curadoria ${rotulo} (cadastro pelo painel)`,
      [PROP_QTD_USUARIOS]: String(qtd), ...(teste ? { [PROP_TESTE]: 'true' } : {}),
    },
    associations: [
      { to: { id: contatoId }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 3 }] },
      ...(empresaId ? [{ to: { id: empresaId }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 5 }] }] : []),
    ],
  });
  await redis().set(`ac:boasvindas:${deal.id}`, 'painel', 'EX', 60 * 60 * 24 * 30);   // o fluxo do HubSpot não manda de novo
  // (Renato, 11/12/2026) quem cadastrou já fica como proprietário da empresa no painel
  try { await redis().hset(K_DONOS, deal.id, normEmail(sess.realEmail || sess.email)); } catch (e) {}
  try { await redis().set(`ac:org:${doc}:produto`, produto, 'EX', 3600); } catch (e) {}
  const r = await linkDoComprador(doc, email, nome, qtd, teste ? 'convite' : (produto === 'essencial' ? 'boas_vindas_essencial' : 'boas_vindas'), '');   // o aviso "Cadastro PSA" sai logo abaixo
  if (celular) { const u = await lerUsuario(doc, email); if (u && !u.celular) { u.celular = celular; await gravarUsuario(doc, u); } }
  await registrarEmpresaNova({ origem: 'painel', doc, empresa, nome, email, celular, dealId: deal.id, por: sess.realEmail || sess.email });
  console.log('CADASTRO_PAINEL', deal.id, doc, produto, teste ? 'teste' : 'pago', qtd, email, sess.realEmail || sess.email, r.ok ? 'email' : r.erro);
  return { ok: true, dealId: deal.id, doc, empresa, emailEnviado: !!r.ok, ...(r.ok ? {} : { aviso: `Acesso criado, mas o e-mail não saiu: ${r.erro}` }) };
}

// Apagar a empresa do painel (Renato, 01/12/2026): para contas de teste e lixo. Só super admin,
// e só se NÃO há assinatura ativa pelo documento (com curadoria pode, liberado em 01/12: as
// curadorias são negócios no HubSpot e ficam lá). Apaga os usuários e as
// chaves ac:org:<doc>:*. As travas de teste (ac:teste:*) ficam: o CNPJ/e-mail não refaz o teste.
// Nada no HubSpot é tocado.
export async function apagarEmpresa(sess, b) {
  if (!sess || !ehSuper(sess.realEmail || sess.email) || sess.suporte) return { ok: false, erro: 'Acesso restrito.' };
  // conta da LP grátis (lp-...) também apaga (Renato, 11/12/2026: testes da LP ficavam presos na lista)
  const provisoria = ehProvisoria(String(b.doc || '').trim());
  const doc = provisoria ? String(b.doc).trim() : normalizaDocumento(b.doc)?.valor;
  if (!doc) return { ok: false, erro: 'Documento inválido.' };
  if (!provisoria && (await assinaturaAtivaPorDocumento(doc))?.ativa) return { ok: false, erro: 'Essa empresa tem assinatura ativa. Encerre o acesso antes.' };
  const usuarios = await listarUsuarios(doc);
  // nunca apaga a empresa onde mora o login de alguém da equipe PSA (perderia o acesso ao painel)
  const daEquipe = usuarios.filter((u) => ehSuper(u.email)).map((u) => u.nome || u.email);
  if (daEquipe.length) return { ok: false, erro: `Essa empresa tem login da equipe PSA (${daEquipe.join(', ')}). Não dá para apagar.` };
  for (const u of usuarios) {
    if ((await redis().get(kUsuario(u.email))) === doc) await redis().del(kUsuario(u.email));
  }
  const chaves = [];
  let cursor = '0';
  do {
    const [c, keys] = await redis().scan(cursor, 'MATCH', `ac:org:${doc}:*`, 'COUNT', 500);
    cursor = c; chaves.push(...keys);
  } while (cursor !== '0');
  if (chaves.length) await redis().del(...chaves);
  await limparCacheEmpresas();
  console.log('EMPRESA_APAGADA', doc, usuarios.map((u) => u.email).join(','), chaves.length, sess.realEmail || sess.email);
  return { ok: true, usuarios: usuarios.length, chaves: chaves.length };
}

// Cache da lista (Renato, 01/12/2026: levava ~24 s com 11 empresas, várias buscas no HubSpot por
// empresa). Vale 10 min; qualquer ação que muda empresa/usuário apaga (limparCacheEmpresas, em conta.js).
const K_CACHE_EMP = 'ac:painel:empresas';
const CACHE_EMP_S = 600;
// (Renato, 11/12/2026: abrir sem cache levava ~38 s) última lista boa, que sobrevive à limpeza: a aba abre
// com ela na hora (velho:true) e a tela pede a lista nova em segundo plano
const K_CACHE_EMP_VELHO = 'ac:painel:empresas:ultimo';
export const limparCacheEmpresas = async () => { try { await redis().del(K_CACHE_EMP); } catch (e) {} };
// Proprietário da empresa no painel (Renato, 01/12/2026: Katyeli e Maria Eduarda cuidam das
// empresas). Só do painel, não mexe no dono do negócio no HubSpot. Hash: chave (dealId da
// assinatura, ou o documento se não tem) -> e-mail. Lido fora do cache: troca aparece na hora.
export const RESPONSAVEIS = [
  { email: 'katyeli.madril@profissionaissa.com', nome: 'Katyeli' },
  { email: 'maria.guimaraes@profissionaissa.com', nome: 'Maria Eduarda' },
];
const K_DONOS = 'ac:painel:donos';
const chaveDono = (e) => String(e.dealId || e.doc || '');
const nomeDoEmail = (em) => { const p = String(em || '').split('@')[0].split(/[._-]/)[0] || em; return p.charAt(0).toUpperCase() + p.slice(1); };
// (11/12/2026) proprietário = dono da empresa no HubSpot: anexa à lista e copia para o hash do painel
async function espelharDonosHubSpot(lista) {
  try {
    const mapa = await donosHubSpot(lista.map((e) => e.dealId).filter(Boolean));
    for (const e of lista) {
      const d = mapa[e.dealId];
      if (!d) continue;
      e.empresaId = d.empresaId; e.donoHsId = d.ownerId;
      if (d.email) { await redis().hset(K_DONOS, e.dealId, d.email); if (e.doc) await redis().hset(K_DONOS, e.doc, d.email); }
      else await redis().hdel(K_DONOS, ...[e.dealId, e.doc].filter(Boolean));
    }
  } catch (x) { console.error('DONOS_HUBSPOT_FALHOU', String(x.message || x).slice(0, 200)); }
}
async function comDonos(r, sess) {
  if (sess?.doc) r = { ...r, empresas: (r.empresas || []).filter((e) => e.doc !== sess.doc) };   // a empresa da equipe PSA não é cliente
  let h = {};
  try { h = (await redis().hgetall(K_DONOS)) || {}; } catch (e) {}
  for (const e of r.empresas || []) e.dono = h[e.dealId] || h[e.doc] || '';
  // (11/12/2026) quem cadastra a empresa vira o proprietário, mesmo fora da lista fixa: entra no seletor
  return { ...r, responsaveis: await responsaveisNomeados(h) };
}
// equipe fixa + quem mais é dono de alguma empresa (farmers), com o nome do HubSpot (dois primeiros nomes)
export async function responsaveisNomeados(h) {
  if (!h) { try { h = (await redis().hgetall(K_DONOS)) || {}; } catch (e) { h = {}; } }
  let owners = {};
  try { owners = await mapaOwners(); } catch (e) {}
  const nomePorEmail = {};
  for (const o of Object.values(owners)) nomePorEmail[o.email] = String(o.nome || '').split(/\s+/).slice(0, 2).join(' ');
  const extras = [...new Set(Object.values(h))].filter((em) => em && !RESPONSAVEIS.some((x) => x.email === em))
    .map((em) => ({ email: em, nome: nomePorEmail[em] || nomeDoEmail(em) }));
  return [...RESPONSAVEIS, ...extras];
}
// Alinhamento único (Márcio, 11/12/2026): empresa sem farmer no HubSpot (vazia, Katy ou Maria Eduarda)
// fica com a Katy; com farmer, fica com o farmer. Também põe a Katy como dona dos negócios novos de
// curadoria (ac:donos). aplicar=false só mostra o que mudaria.
export async function sincronizarDonos(sess, b = {}) {
  if (!sess || !ehSuper(sess.realEmail || sess.email) || sess.suporte) return { ok: false, erro: 'Acesso restrito.' };
  const r = await _empresas();
  const linhas = [];
  for (const e of r.empresas || []) {
    const nome = String(e.nome || '').split(' | ')[0];
    if (!e.dealId) { linhas.push({ nome, doc: e.doc || '', acao: 'sem negócio no HubSpot' }); continue; }
    if (!e.empresaId) {
      // negócio sem empresa: acha a empresa pelo CPF/CNPJ (ou cria) e associa
      const d = normalizaDocumento(e.doc);
      if (!d) { linhas.push({ nome, doc: e.doc || '', acao: 'sem CPF/CNPJ' }); continue; }
      if (d.tipo !== 'cnpj') { linhas.push({ nome, doc: e.doc, acao: 'pessoa física (CPF): dono fica só na ferramenta' }); continue; }
      const busca = await hs('/crm/v3/objects/companies/search', 'POST', { filterGroups: [{ filters: [{ propertyName: 'cnpj', operator: 'IN', values: docVariantes(d) }] }], properties: ['name', 'hubspot_owner_id'], limit: 5 });
      const achadas = busca.results || [];
      if (achadas.length > 1) { linhas.push({ nome, doc: e.doc, acao: `CNPJ repetido em ${achadas.length} empresas do HubSpot`, dealId: e.dealId }); continue; }
      const achada = achadas[0];
      // não cria: várias empresas existem no HubSpot sem o CNPJ preenchido e viraríamos duplicata
      if (!achada) { linhas.push({ nome, doc: e.doc, dealId: e.dealId, acao: 'não achei a empresa pelo CNPJ: associar à mão' }); continue; }
      const atual = String(achada?.properties?.hubspot_owner_id || '');
      const semFarmer = !atual || atual === KATY_OWNER_ID || atual === MARIA_OWNER_ID;
      const l = { nome, doc: e.doc, dealId: e.dealId, empresaId: achada?.id || '', atual, alvo: semFarmer ? KATY_OWNER_ID : atual, acao: 'associa a empresa' };
      if (b.aplicar) {
        try {
          await hs(`/crm/v4/objects/deals/${e.dealId}/associations/default/companies/${l.empresaId}`, 'PUT');
          if (l.alvo !== atual) await hs(`/crm/v3/objects/companies/${l.empresaId}`, 'PATCH', { properties: { hubspot_owner_id: l.alvo } });
          l.feito = true;
        } catch (x) { l.erro = String(x.message || x).slice(0, 120); }
      }
      linhas.push(l);
      continue;
    }
    const atual = e.donoHsId || '';
    const semFarmer = !atual || atual === KATY_OWNER_ID || atual === MARIA_OWNER_ID;
    const alvo = semFarmer ? KATY_OWNER_ID : atual;
    linhas.push({ nome, doc: e.doc, dealId: e.dealId, empresaId: e.empresaId, atual, alvo, acao: alvo === atual ? 'mantém' : 'muda' });
  }
  if (b.aplicar) {
    for (const l of linhas.filter((x) => x.acao === 'muda')) {
      try { await hs(`/crm/v3/objects/companies/${l.empresaId}`, 'PATCH', { properties: { hubspot_owner_id: l.alvo } }); l.feito = true; }
      catch (x) { l.erro = String(x.message || x).slice(0, 120); }
    }
    await redis().set('ac:donos', KATY_OWNER_ID);
    await espelharDonosHubSpot(r.empresas || []);
    await limparCacheEmpresas();
    console.log('DONOS_SINCRONIZADOS', linhas.filter((l) => l.feito).length, sess.realEmail || sess.email);
  }
  return { ok: true, linhas };
}
export async function definirDonoEmpresa(sess, b) {
  if (!sess || !ehSuper(sess.realEmail || sess.email) || sess.suporte) return { ok: false, erro: 'Acesso restrito.' };
  const chave = chaveDono({ dealId: String(b.dealId || '').replace(/\D/g, ''), doc: normalizaDocumento(b.doc)?.valor || '' });
  if (!chave) return { ok: false, erro: 'Empresa sem identificação.' };
  const dono = normEmail(b.dono);
  if (dono && !RESPONSAVEIS.some((x) => x.email === dono) && !ehSuper(dono) && !(await ownerIdPorEmail(dono))) return { ok: false, erro: 'Proprietário inválido.' };
  // grava também na empresa do HubSpot (a ferramenta e o HubSpot andam juntos)
  const dealHs = String(b.dealId || '').replace(/\D/g, '');
  if (dealHs) {
    const g = await gravarDonoHubSpot(dealHs, dono);
    if (!g.ok) return g;
  }
  // limpa as duas chaves possíveis (negócio e documento) pra não sobrar dono antigo
  const outras = [String(b.dealId || '').replace(/\D/g, ''), normalizaDocumento(b.doc)?.valor || ''].filter((k) => k && k !== chave);
  if (outras.length) await redis().hdel(K_DONOS, ...outras);
  if (dono) await redis().hset(K_DONOS, chave, dono); else await redis().hdel(K_DONOS, chave);
  console.log('EMPRESA_DONO', chave, dono || '(nenhum)', sess.realEmail || sess.email);
  return { ok: true, dono };
}
// Avisos de EMPRESA NOVA para a equipe PSA (Renato, 01/12/2026: Katyeli e Maria Eduarda
// pediram notificação). Lista no Redis (últimos 200) + "visto até" por pessoa da equipe.
// Nunca lança: aviso falhando não pode travar cadastro nem compra.
const K_AVISOS = 'ac:painel:avisos';
const kAvisoVisto = (email) => `ac:painel:avisos:visto:${normEmail(email)}`;
export async function registrarEmpresaNova(a = {}) {
  try {
    const aviso = { id: crypto.randomBytes(6).toString('hex'), em: new Date().toISOString(), ...a };
    await redis().lpush(K_AVISOS, JSON.stringify(aviso));
    await redis().ltrim(K_AVISOS, 0, 199);
    await limparCacheEmpresas();
    console.log('EMPRESA_NOVA', a.origem, a.doc, a.email);
  } catch (e) { console.error('EMPRESA_NOVA_FALHOU', e.message.slice(0, 200)); }
}
export async function avisosEmpresas(sess, marcarLidos = false) {
  if (!sess || !ehSuper(sess.realEmail || sess.email) || sess.suporte) return { ok: false, erro: 'Acesso restrito.' };
  const quem = sess.realEmail || sess.email;
  const lista = ((await redis().lrange(K_AVISOS, 0, 49)) || []).map((v) => { try { return JSON.parse(v); } catch (e) { return null; } }).filter(Boolean);
  // primeira vez: começa "em dia" (não acende o histórico inteiro)
  let visto = await redis().get(kAvisoVisto(quem));
  if (!visto) { visto = new Date().toISOString(); await redis().set(kAvisoVisto(quem), visto); }
  const naoLidos = lista.filter((a) => a.em > visto).length;
  if (marcarLidos && naoLidos) await redis().set(kAvisoVisto(quem), new Date().toISOString());
  return { ok: true, avisos: lista.slice(0, 30).map((a) => ({ ...a, novo: a.em > visto })), naoLidos };
}

export async function empresas(sess, forcar = false) {
  if (!sess || !ehSuper(sess.realEmail || sess.email)) return { ok: false, erro: 'Acesso restrito.' };
  if (!forcar) {
    try { const c = await redis().get(K_CACHE_EMP); if (c) return comDonos({ ...JSON.parse(c), cache: true }, sess); } catch (e) {}
    try { const v = await redis().get(K_CACHE_EMP_VELHO); if (v) return comDonos({ ...JSON.parse(v), cache: true, velho: true }, sess); } catch (e) {}
  }
  try {
    const r = await _empresas();
    r.atualizadoEm = new Date().toISOString();
    // com erro em alguma empresa, guarda só 1 min (a próxima abertura tenta completar)
    const ttl = (r.empresas || []).some((e) => e.erro) ? 60 : CACHE_EMP_S;
    try { await redis().set(K_CACHE_EMP, JSON.stringify(r), 'EX', ttl); await redis().set(K_CACHE_EMP_VELHO, JSON.stringify(r), 'EX', 60 * 60 * 24 * 7); } catch (e) {}
    return comDonos(r, sess);
  }
  catch (e) { console.error('EMPRESAS_FALHOU', e.message.slice(0, 300)); return { ok: false, erro: `Não conseguimos listar agora (${e.message.slice(0, 140)}).` }; }
}
async function _empresas() {
  const docs = [];
  let cursor = '0';
  do {
    const [c, keys] = await redis().scan(cursor, 'MATCH', 'ac:org:*:usuarios', 'COUNT', 500);
    cursor = c;
    for (const k of keys) docs.push(k.split(':')[2]);
  } while (cursor !== '0');
  // uma empresa por vez: a busca do HubSpot tem limite de chamadas por segundo
  const pagos = await negociosPagos().catch((e) => { console.error('EMPRESAS_PAGOS', e.message.slice(0, 200)); return []; });
  const orgs = [];
  // 3 empresas por vez: bem mais rápido que uma a uma, e o hs() espera e repete no 429 do HubSpot
  const fila = [...docs];
  const trabalhador = async () => { for (let doc = fila.shift(); doc; doc = fila.shift()) await umaOrg(doc); };
  async function umaOrg(doc) {
    const usuarios = await listarUsuarios(doc).catch(() => []);
    const ultimo = usuarios.map((u) => u.ultimoAcesso).filter(Boolean).sort().pop() || null;
    const [oraculo, gratuitas, limiteDisp] = await Promise.all([oraculoLiberado(doc).catch(() => false), gratuitasLiberadas(doc).catch(() => false), limiteDispDaEmpresa(doc).catch(() => LIMITE_DISP)]);
    const base = { doc, oraculo, gratuitas, limiteDisp, usuarios: usuarios.length, ultimoAcesso: ultimo, admins: usuarios.filter((u) => u.papel === 'admin').map((u) => u.nome || u.email) };
    try {
      const [{ assinatura, limite }, curadorias] = await Promise.all([limiteUsuarios(doc), listarCuradorias(doc)]);
      orgs.push({ ...base, dealId: assinatura?.dealId || '', ativa: !!assinatura?.ativa, vence: assinatura?.vence || null, limite, curadorias: curadorias.length });
    } catch (e) {
      console.error('EMPRESAS_ORG', doc, e.message.slice(0, 200));
      orgs.push({ ...base, dealId: '', limite: null, curadorias: null, erro: true });
    }
  }
  await Promise.all([trabalhador(), trabalhador(), trabalhador()]);
  // a busca do HubSpot às vezes recusa (429) no paralelo: quem falhou tenta de novo, uma por vez
  for (const doc of orgs.filter((o) => o.erro).map((o) => o.doc)) {
    orgs.splice(orgs.findIndex((o) => o.doc === doc), 1);
    await umaOrg(doc);
  }
  orgs.sort((a, b) => docs.indexOf(a.doc) - docs.indexOf(b.doc));
  const porDeal = Object.fromEntries(orgs.filter((o) => o.dealId).map((o) => [o.dealId, o]));
  const lista = pagos.map((p) => ({ nome: rotuloEmpresa(p), teste: ehTeste({ props: p }), produto: produtoDaAssinatura({ props: p }), pago: true, closedate: p.closedate, ...(porDeal[p.dealId] || { dealId: p.dealId, oraculo: false, gratuitas: false, limiteDisp: LIMITE_DISP, usuarios: 0, limite: Number(p.quantidade_usuarios) || 1, curadorias: null, ultimoAcesso: null, admins: [] }) }));
  // empresas com usuários mas cujo negócio não está mais em Pago (expiradas ou movidas)
  for (const o of orgs) if (!o.dealId || !pagos.some((p) => p.dealId === o.dealId)) lista.push({ nome: `Documento ${o.doc}`, ...o });
  await espelharDonosHubSpot(lista);
  return { ok: true, empresas: lista };
}

// abre uma sessão de suporte na empresa do negócio/documento (desde 11/12/2026 cria e edita como a empresa)
export async function entrarComoSuporte(sess, b) {
  if (!sess || !ehSuper(sess.realEmail || sess.email)) return { ok: false, erro: 'Acesso restrito.' };
  let doc = normalizaDocumento(b.doc)?.valor || '';
  if (!doc && b.dealId) doc = await documentoDoNegocio(String(b.dealId).replace(/\D/g, ''));
  if (!doc) return { ok: false, erro: 'Não achamos o CPF/CNPJ dessa empresa no HubSpot (contato ou empresa do negócio).' };
  const t = token();
  await redis().set(kSessao(t), JSON.stringify({ suporte: true, doc, realEmail: normEmail(sess.realEmail || sess.email), realNome: sess.realNome || sess.nome || '' }), 'EX', SUPORTE_S);
  return { ok: true, sessao: t, doc };
}

// ── sessão ──────────────────────────────────────────────────────────────────
async function abrirSessao(doc, email) {
  const t = token();
  await redis().set(kSessao(t), JSON.stringify({ email, doc }), 'EX', SESSAO_S);
  return t;
}

// Valida a sessão e devolve { doc, email, nome, papel } — ou null. Usuário removido perde
// o acesso na hora (a sessão aponta pra um e-mail que não está mais na empresa).
export async function lerSessao(t) {
  if (!t || typeof t !== 'string' || t.length > 100) return null;
  await atualizarSupers();
  const v = await redis().get(kSessao(t));
  if (!v) return null;
  let s; try { s = JSON.parse(v); } catch (e) { return null; }
  // sessão de suporte: admin da empresa, sem existir na lista de usuários. (Renato, 11/12/2026) cria e
  // edita tudo dentro da empresa, curadorias inclusive. Ficam só com o cliente: escolher o palestrante e
  // aceitar a Contratação Protegida (são consentimentos dele) e o celular de quem está logado.
  if (s.suporte) {
    if (!ehSuper(s.realEmail)) return null;
    return { doc: s.doc, email: s.realEmail, nome: s.realNome ? `Suporte PSA (${s.realNome})` : 'Suporte PSA', celular: 'suporte', papel: 'admin', suporte: true, realEmail: s.realEmail, realNome: s.realNome, oraculo: await oraculoLiberado(s.doc).catch(() => false), gratuitas: await gratuitasLiberadas(s.doc).catch(() => false), produto: await produtoDaEmpresa(s.doc).catch(() => 'completa') };
  }
  const u = await lerUsuario(s.doc, s.email);
  if (!u || u.status !== 'ativo') return null;
  const sup = ehSuper(u.email);
  return { doc: s.doc, email: u.email, nome: u.nome || '', celular: u.celular || '', papel: u.papel, superAdmin: sup, melhorias: sup && podeMelhorias(u.email), oraculo: sup || (await oraculoLiberado(s.doc).catch(() => false)), gratuitas: podeGratuitas(u.email) || (await gratuitasLiberadas(s.doc).catch(() => false)), produto: await produtoDaEmpresa(s.doc).catch(() => 'completa') };
}
export const encerrarSessao = (t) => (t ? redis().del(kSessao(t)) : 0);

// trava simples contra força bruta: N tentativas por chave a cada 15 min
async function excedeu(chave, max) {
  const k = `ac:tent:${chave}`;
  const n = await redis().incr(k);
  if (n === 1) await redis().expire(k, 900);
  return n > max;
}

// ── fluxos ──────────────────────────────────────────────────────────────────
export async function login(emailBruto, senha) {
  const email = normEmail(emailBruto);
  if (!emailValido(email)) return { ok: false, erro: 'Informe um e-mail válido.' };
  if (await excedeu(`login:${email}`, 10)) return { ok: false, erro: 'Muitas tentativas. Espere 15 minutos.' };
  const doc = await redis().get(kUsuario(email));
  const u = doc ? await lerUsuario(doc, email) : null;
  // conta criada pela LP sem login que ainda não criou a senha: reenvia o link (no máx. 3 em 15 min)
  if (u && u.status === 'ativo' && !u.senha) {
    if (!(await excedeu(`primeiro-email:${email}`, 3))) {
      const l = await criarLink(doc, email, 'convite');
      await enviarLinkPorEmail({ email, nome: u.nome, url: l.url, tipo: 'convite', convidadoPor: CONVIDOU_LP });
    }
    return { ok: false, motivo: 'primeiro_acesso', msg: `Você ainda não criou sua senha: enviamos o link para ${mascara(email)}. Confira a caixa de entrada (e o spam).` };
  }
  // senha em branco é permitida: é o jeito de quem ainda não tem senha pedir o link
  if (!senha && u && u.status === 'ativo') return { ok: false, erro: 'Informe sua senha.' };
  if (!u || !u.senha || !senha || !confereSenha(senha, u.senha)) {
    // Cliente de antes dos usuários (ou convidado que ainda não ativou): em vez de
    // "senha incorreta", manda o link de criar senha pro próprio e-mail.
    if (!u || u.status === 'pendente') {
      const auto = await primeiroAcessoPorEmail(email, doc, u);
      if (auto) return auto;
    }
    return { ok: false, erro: 'E-mail ou senha incorretos.' };
  }
  await marcarAcesso(doc, email);
  return { ok: true, sessao: await abrirSessao(doc, email), usuario: publico(u) };
}

// link do e-mail (convite ou redefinição): mostra pra quem é, antes de pedir a senha
export async function lerLink(t) {
  if (!t || t.length > 100) return null;
  const v = await redis().get(kLink(t));
  if (!v) return null;
  try {
    const l = JSON.parse(v);
    if (l.tipo === 'teste') return l;   // cadastro de teste: ainda não há usuário
    const u = await lerUsuario(l.doc, l.email); return u ? { ...l, nome: u.nome || '', celular: u.celular || '' } : null;
  }
  catch (e) { return null; }
}

export async function definirSenha(t, senha, celularBruto) {
  const l = await lerLink(t);
  if (!l || l.tipo === 'teste') return { ok: false, erro: 'Este link expirou ou já foi usado. Peça um novo.' };
  const celular = celularBruto ? normCelular(celularBruto) : '';
  if (celularBruto && !celular) return { ok: false, erro: ERRO_CELULAR };
  const fraca = senhaFraca(senha);
  if (fraca) return { ok: false, erro: fraca };
  // conta da LP: o link nasce na conta provisória; se ela já virou a conta da empresa (CNPJ), segue o usuário
  if (ehProvisoria(l.doc) && !(await lerUsuario(l.doc, l.email))) l.doc = (await redis().get(kUsuario(l.email))) || l.doc;
  const u = await lerUsuario(l.doc, l.email);
  if (!u) return { ok: false, erro: 'Este acesso foi removido pelo administrador.' };
  if (!celular && !u.celular) return { ok: false, erro: 'Informe seu celular com DDD.' };
  if (celular && celular !== u.celular) { u.celular = celular; await celularNoContato(u.email, celular); }
  u.senha = hashSenha(senha);
  u.status = 'ativo';
  u.ativadoEm = u.ativadoEm || new Date().toISOString();
  await gravarUsuario(l.doc, u);
  await redis().del(kLink(t));
  await marcarAcesso(l.doc, u.email);
  return { ok: true, sessao: await abrirSessao(l.doc, u.email), usuario: publico(u) };
}

// "Esqueci a senha": sempre responde igual (não revela se o e-mail existe)
export async function esqueciSenha(emailBruto) {
  const email = normEmail(emailBruto);
  const resposta = { ok: true, msg: 'Se este e-mail tiver acesso, você vai receber um link para criar uma nova senha.' };
  if (!emailValido(email) || await excedeu(`esqueci:${email}`, 3)) return resposta;
  const doc = await redis().get(kUsuario(email));
  const u = doc ? await lerUsuario(doc, email) : null;
  if (!u) return resposta;
  const l = await criarLink(doc, email, u.status === 'ativo' ? 'senha' : 'convite');
  await enviarLinkPorEmail({ email, nome: u.nome, url: l.url, tipo: u.status === 'ativo' ? 'redefinir_senha' : 'convite' });
  return resposta;
}

// Primeiro acesso da empresa: o CPF/CNPJ da compra manda o link pro e-mail do COMPRADOR
// (que vira admin). É só por e-mail: quem sabe o CNPJ mas não lê a caixa do comprador não entra.
const mascara = (e) => e.replace(/^(.)(.*)(.@.*)$/, (_, a, m, z) => a + '*'.repeat(Math.min(m.length, 6)) + z);
export async function primeiroAcesso(documento) {
  const d = normalizaDocumento(documento);
  if (!d) return { ok: false, erro: 'Informe um CPF (11 dígitos) ou CNPJ (14 dígitos).' };
  if (await excedeu(`primeiro:${d.valor}`, 3)) return { ok: false, erro: 'Já enviamos o link. Confira sua caixa de entrada (e o spam).' };
  const { assinatura, limite } = await limiteUsuarios(d.valor);
  if (!assinatura) return { ok: false, motivo: 'nao_encontrado', erro: 'Não encontramos uma assinatura para este CPF/CNPJ.' };
  const c = await dadosContato(assinatura.contatoId);
  return linkDoComprador(d.valor, normEmail(c.email), c.nome || '', limite);
}

/* ── Boas-vindas da compra (18/11/2026) ─────────────────────────────────────────────
 * Chamado por webhook do workflow HubSpot "Auto Curadoria | Checkout → pipeline Auto
 * Curadoria" quando o negócio do checkout vira "Pago | Negócio Fechado". Cadastra o
 * comprador como admin da empresa (CPF/CNPJ) e grava o link de criar senha no contato com
 * o tipo `boas_vindas_essencial` (ou `boas_vindas`), que o workflow de contato usa para
 * escolher o e-mail. Seguro sem segredo: só age em negócio Pago da pipeline Auto Curadoria
 * e só manda o link para o e-mail do próprio comprador. Idempotente por negócio (30 dias).
 * NÃO cria observação no negócio: observação dispara a automação da IA Curadoria. */
const PIPE_AC = '928503985';
const STAGE_PAGO_AC = '1423408703';
export async function boasVindasDaCompra(dealIdBruto) {
  const dealId = String(dealIdBruto || '').replace(/\D/g, '');
  if (!dealId) return { ok: false, erro: 'dealId ausente' };
  const kFeito = `ac:boasvindas:${dealId}`;
  if (await redis().get(kFeito)) return { ok: true, ja: true };
  // (09/12/2026) dois fluxos chamam aqui (checkout aprovado e qualquer entrada em Pago): trava curta
  // para os dois disparos simultâneos não mandarem dois e-mails
  if (!(await redis().set(kFeito + ':trava', '1', 'EX', 120, 'NX'))) return { ok: true, ja: true };
  const deal = await hs(`/crm/v3/objects/deals/${dealId}?properties=pipeline,dealstage,dealname,descricao_do_produto,auto_curadoria_produto`, 'GET');
  const p = deal.properties || {};
  if (String(p.pipeline) !== PIPE_AC || String(p.dealstage) !== STAGE_PAGO_AC) return { ok: false, erro: 'negócio não está em Auto Curadoria · Pago' };
  const produto = produtoDaAssinatura({ props: p });
  const assoc = await hs(`/crm/v4/objects/deals/${dealId}/associations/contacts`, 'GET');
  const contatoId = String((assoc.results || [])[0]?.toObjectId || '');
  if (!contatoId) return { ok: false, erro: 'negócio sem contato' };
  const c = (await hs(`/crm/v3/objects/contacts/${contatoId}?properties=email,firstname,lastname,cpf,cnpj`, 'GET')).properties || {};
  const docs = [c.cnpj, c.cpf];
  try {
    const a = await hs(`/crm/v4/objects/deals/${dealId}/associations/companies`, 'GET');
    for (const r of (a.results || []).slice(0, 3)) {
      const emp = await hs(`/crm/v3/objects/companies/${r.toObjectId}?properties=cnpj`, 'GET');
      if (emp.properties?.cnpj) docs.unshift(emp.properties.cnpj);
    }
  } catch (e) { console.error('boas-vindas: empresas do negócio falhou:', e.message); }
  const doc = docs.map(normalizaDocumento).find(Boolean);
  if (!doc) return { ok: false, erro: 'comprador sem CPF/CNPJ' };
  try { await redis().del(`ac:org:${doc.valor}:produto`); } catch (e) {}   // cabeçalho reflete o produto na hora
  // empresa que já entrou (teste grátis criado pelo próprio usuário, ou recompra) não precisa de boas-vindas
  if ((await listarUsuarios(doc.valor)).some(u => u.status === 'ativo')) {
    await redis().set(kFeito, 'ja-tinha-acesso', 'EX', 60 * 60 * 24 * 30);
    console.log('BOAS_VINDAS', dealId, 'empresa já tem acesso, não envia');
    return { ok: true, ja: true, motivo: 'empresa já tem acesso' };
  }
  const { limite } = await limiteUsuarios(doc.valor);
  const nome = [c.firstname, c.lastname].filter(Boolean).join(' ').trim();
  const r = await linkDoComprador(doc.valor, normEmail(c.email), nome, limite,
    produto === 'essencial' ? 'boas_vindas_essencial' : 'boas_vindas');
  if (r.ok) await redis().set(kFeito, new Date().toISOString(), 'EX', 60 * 60 * 24 * 30);
  else await redis().del(kFeito + ':trava');
  console.log('BOAS_VINDAS', dealId, produto, r.ok ? 'enviado' : r.erro);
  return { ...r, produto };
}

// núcleo do primeiro acesso: garante o comprador como admin (pendente) e manda o link
async function linkDoComprador(doc, email, nome, limite, tipoEmail = '', avisoOrigem = 'compra') {
  if (!emailValido(email)) return { ok: false, erro: 'A compra não tem e-mail cadastrado. Fale com a PSA.' };
  const outro = await redis().get(kUsuario(email));
  if (outro && outro !== doc) return { ok: false, erro: 'Este e-mail já está ligado a outra empresa. Fale com a PSA.' };
  let u = await lerUsuario(doc, email);
  if (!u) {
    const usados = (await listarUsuarios(doc)).length;
    if (usados >= limite) return { ok: false, erro: 'Sua empresa já usou todos os acessos. Peça a um administrador para te convidar.' };
    u = { email, nome: nome || '', papel: 'admin', status: 'pendente', criadoEm: new Date().toISOString(), convidadoPor: 'compra' };
    await gravarUsuario(doc, u);
    if (!usados && avisoOrigem) await registrarEmpresaNova({ origem: avisoOrigem, doc, empresa: '', nome: nome || '', email });
  }
  const l = await criarLink(doc, email, u.status === 'ativo' ? 'senha' : 'convite');
  const env = await enviarLinkPorEmail({ email, nome: u.nome, url: l.url, tipo: tipoEmail || (u.status === 'ativo' ? 'redefinir_senha' : 'convite') });
  if (!env.enviado) return { ok: false, erro: 'Não conseguimos enviar o e-mail agora. Tente de novo em instantes.' };
  return { ok: true, email: mascara(email), msg: `Enviamos um link de acesso para ${mascara(email)}.` };
}

// Login de quem ainda não tem senha. Dois casos:
//  - convidado pendente: reenvia o convite (mesma empresa, mesmo papel);
//  - cliente de antes dos usuários: o e-mail é de um contato com CPF/CNPJ que tem
//    assinatura -> vira admin pendente da empresa e recebe o link.
// Devolve { ok:false, motivo:'primeiro_acesso', msg } (o front mostra como aviso) ou null.
async function primeiroAcessoPorEmail(email, docConhecido, pendente) {
  try {
    if (await excedeu(`primeiro-email:${email}`, 3)) {
      return { ok: false, motivo: 'primeiro_acesso', msg: 'Já enviamos o link de criar senha para este e-mail. Confira sua caixa de entrada (e o spam).' };
    }
    const aviso = (r) => (r && r.ok
      ? { ok: false, motivo: 'primeiro_acesso', msg: `Este é seu primeiro acesso: enviamos um link para ${r.email} criar sua senha.` }
      : r);
    if (pendente && docConhecido) {
      const l = await criarLink(docConhecido, email, 'convite');
      const env = await enviarLinkPorEmail({ email, nome: pendente.nome, url: l.url, tipo: 'convite' });
      return env.enviado ? aviso({ ok: true, email: mascara(email) }) : null;
    }
    const busca = await hs('/crm/v3/objects/contacts/search', 'POST', {
      filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email }] }],
      properties: ['email', 'firstname', 'lastname', 'cpf', 'cnpj'], limit: 1,
    });
    const c = busca.results?.[0]?.properties;
    if (!c) return null;
    // documentos possíveis: cnpj/cpf do contato e o cnpj das empresas associadas a ele
    const docs = [c.cnpj, c.cpf];
    try {
      const a = await hs(`/crm/v4/objects/contacts/${busca.results[0].id}/associations/companies`, 'GET');
      for (const r of (a.results || []).slice(0, 5)) {
        const emp = await hs(`/crm/v3/objects/companies/${r.toObjectId}?properties=cnpj`, 'GET');
        if (emp.properties?.cnpj) docs.push(emp.properties.cnpj);
      }
    } catch (e) { console.error('empresas do contato falhou:', e.message); }
    for (const bruto of docs) {
      const d = normalizaDocumento(bruto);
      if (!d) continue;
      const { assinatura, limite } = await limiteUsuarios(d.valor);
      if (!assinatura) continue;
      const nome = [c.firstname, c.lastname].filter(Boolean).join(' ').trim();
      return aviso(await linkDoComprador(d.valor, email, nome, limite));
    }
    return null;
  } catch (e) {
    console.error('PRIMEIRO_ACESSO_EMAIL_FALHOU', email, e.message.slice(0, 200));
    return null;
  }
}

// ── gestão (só admin) ───────────────────────────────────────────────────────
export async function gerenciar(sess, acao, b = {}) {
  if (!sess || sess.papel !== 'admin') return { ok: false, erro: 'Só administradores gerenciam usuários.' };
  const doc = sess.doc;
  const email = normEmail(b.email);
  const papel = b.papel === 'admin' ? 'admin' : 'usuario';

  if (acao === 'listar') {
    const [usuarios, { limite }, curadorias] = await Promise.all([listarUsuarios(doc), limiteUsuarios(doc), listarCuradorias(doc)]);
    // quantas curadorias (visíveis na lista da empresa) cada usuário criou
    const porAutor = {};
    for (const c of curadorias) { const e = c.autor?.email; if (e) porAutor[e] = (porAutor[e] || 0) + 1; }
    const daEquipe = ehSuper(sess.email) && !sess.suporte;   // super admin olhando a própria empresa = Usuários PSA
    return { ok: true, usuarios: usuarios.map((u) => ({ ...publico(u), curadorias: porAutor[u.email] || 0, ...(daEquipe ? { superAdmin: ehSuper(u.email), superFixo: ehSuperFixo(u.email) } : {}) })), limite, usados: usuarios.length, equipePSA: daEquipe };
  }

  if (acao === 'convidar') {
    if (!emailValido(email)) return { ok: false, erro: 'E-mail inválido.' };
    const nome = String(b.nome || '').trim().slice(0, 120);
    if (!nome) return { ok: false, erro: 'Informe o nome.' };
    const celular = b.celular ? normCelular(b.celular) : '';
    if (b.celular && !celular) return { ok: false, erro: ERRO_CELULAR };
    const outro = await redis().get(kUsuario(email));
    if (outro && outro !== doc) return { ok: false, erro: 'Este e-mail já tem acesso por outra empresa.' };
    if (await lerUsuario(doc, email)) return { ok: false, erro: 'Este e-mail já está na lista.' };
    const [usuarios, { limite }] = await Promise.all([listarUsuarios(doc), limiteUsuarios(doc)]);
    if (usuarios.length >= limite) return { ok: false, erro: `Sua empresa já usa os ${limite} acessos contratados. Remova alguém ou fale com a PSA para ampliar.` };
    const u = { email, nome, ...(celular ? { celular } : {}), papel, status: 'pendente', criadoEm: new Date().toISOString(), convidadoPor: sess.email };
    await gravarUsuario(doc, u);
    const l = await criarLink(doc, email, 'convite');
    const env = await enviarLinkPorEmail({ email, nome, url: l.url, tipo: 'convite', convidadoPor: sess.nome || sess.email, celular });
    return { ok: true, usuario: publico(u), enviado: env.enviado, link: l.url };
  }

  const alvo = email ? await lerUsuario(doc, email) : null;
  if (!alvo) return { ok: false, erro: 'Usuário não encontrado.' };

  // dar ou tirar acesso de super admin (só super admin, na própria empresa da equipe)
  if (acao === 'super') {
    if (!ehSuper(sess.email) || sess.suporte) return { ok: false, erro: 'Só super admin.' };
    if (!/@profissionaissa\.com(\.br)?$/i.test(email)) return { ok: false, erro: 'Só e-mail @profissionaissa.com vira super admin.' };
    if (ehSuperFixo(email)) return { ok: false, erro: 'Este acesso é fixo (configurado na Vercel).' };
    if (b.valor) await redis().sadd(K_SUPERS, email); else await redis().srem(K_SUPERS, email);
    await atualizarSupers(true);
    console.log('SUPER_ADMIN', b.valor ? 'deu' : 'tirou', email, 'por', sess.email);
    return { ok: true, superAdmin: !!b.valor };
  }
  const admins = (await listarUsuarios(doc)).filter((u) => u.papel === 'admin' && u.email !== email).length;

  if (acao === 'reenviar') {
    const tipo = alvo.status === 'ativo' ? 'senha' : 'convite';
    const l = await criarLink(doc, email, tipo);
    const env = await enviarLinkPorEmail({ email, nome: alvo.nome, url: l.url, tipo: tipo === 'senha' ? 'redefinir_senha' : 'convite', convidadoPor: sess.suporte ? 'PSA' : (sess.nome || sess.email) });
    return { ok: true, enviado: env.enviado, link: l.url };
  }
  if (acao === 'celular') {
    const celular = normCelular(b.celular);
    if (!celular) return { ok: false, erro: ERRO_CELULAR };
    alvo.celular = celular;
    await gravarUsuario(doc, alvo);
    await celularNoContato(alvo.email, celular);
    return { ok: true, usuario: publico(alvo) };
  }
  if (acao === 'papel') {
    if (alvo.papel === 'admin' && papel !== 'admin' && !admins) return { ok: false, erro: 'A empresa precisa ter pelo menos um administrador.' };
    alvo.papel = papel;
    await gravarUsuario(doc, alvo);
    return { ok: true, usuario: publico(alvo) };
  }
  if (acao === 'remover') {
    if (alvo.papel === 'admin' && !admins) return { ok: false, erro: 'A empresa precisa ter pelo menos um administrador.' };
    await redis().hdel(kUsuarios(doc), email);
    await redis().del(kUsuario(email));
    return { ok: true };
  }
  return { ok: false, erro: 'ação inválida' };
}

/* ── Acesso de teste (19/11/2026) ─────────────────────────────────────────────────────
 * "Quero testar": a pessoa informa o e-mail, recebe um link (prova que o e-mail é dela) e
 * o link abre um formulário JÁ PREENCHIDO com o que o HubSpot sabe dela (nome, empresa,
 * celular, CPF/CNPJ). Ela ajusta, cria a senha e entra. Isso cria um negócio "Pago" da
 * Essencial marcado como teste (expira em TESTE_DIAS, ver _lib.js) e ela vira admin.
 * Os dados só aparecem DEPOIS do link: ninguém vê o cadastro de um e-mail alheio.
 * Um teste por e-mail e um por CPF/CNPJ (Redis, sem validade). O prazo não é dito ao cliente. */
const kTesteDoc = (doc) => `ac:teste:doc:${doc}`;
const kTesteEmail = (email) => `ac:teste:email:${email}`;
export const testeDaEmpresa = async (doc) => (doc ? !!(await redis().get(kTesteDoc(doc))) : false);
export const MSG_TESTE_FIM = 'Seu acesso de teste terminou. Para continuar montando curadorias, assine a Auto Curadoria Essencial.';
export const CHECKOUT_ESSENCIAL = process.env.CHECKOUT_ESSENCIAL || 'https://checkout.profissionaissa.com.br/curadoria/checkout/f3624a16-5d41-47c6-9ab1-f6e72ddb6f72';

export async function pedirTeste(emailBruto) {
  const email = normEmail(emailBruto);
  if (!emailValido(email)) return { ok: false, erro: 'Informe um e-mail válido.' };
  if (await excedeu(`teste:${email}`, 3)) return { ok: false, erro: 'Já enviamos o link. Confira sua caixa de entrada (e o spam).' };
  if (await redis().get(kUsuario(email))) return { ok: false, motivo: 'ja_tem', erro: 'Este e-mail já tem acesso à Auto Curadoria. Entre com sua senha ou use "Esqueci minha senha".' };
  if (await redis().get(kTesteEmail(email))) return { ok: false, motivo: 'ja_testou', erro: 'Este e-mail já usou a curadoria gratuita. Para continuar, assine a Auto Curadoria Essencial.', assinar: CHECKOUT_ESSENCIAL };
  const l = await criarLink('', email, 'teste');
  const env = await enviarLinkPorEmail({ email, url: l.url, tipo: 'teste' });
  if (!env.enviado) return { ok: false, erro: 'Não conseguimos enviar o e-mail agora. Tente de novo em instantes.' };
  return { ok: true, msg: `Enviamos um link para ${email}. Abra o e-mail para confirmar seus dados e criar sua senha.` };
}

// o que o HubSpot já sabe de quem pediu o teste (só depois do link do e-mail). Nunca lança.
export async function dadosDoTeste(email) {
  try {
    const busca = await hs('/crm/v3/objects/contacts/search', 'POST', {
      filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email }] }],
      properties: ['firstname', 'lastname', 'company', 'mobilephone', 'phone', 'cpf', 'cnpj'], limit: 1,
    });
    const r = busca.results?.[0];
    if (!r) return {};
    const c = r.properties || {};
    let empresa = String(c.company || '').trim(), cnpj = c.cnpj || '';
    try {
      const a = await hs(`/crm/v4/objects/contacts/${r.id}/associations/companies`, 'GET');
      const id = (a.results || [])[0]?.toObjectId;
      if (id) {
        const e = (await hs(`/crm/v3/objects/companies/${id}?properties=name,cnpj`, 'GET')).properties || {};
        if (!empresa) empresa = String(e.name || '').trim();
        if (!normalizaDocumento(cnpj)) cnpj = e.cnpj || '';
      }
    } catch (e) {}
    const doc = normalizaDocumento(cnpj) || normalizaDocumento(c.cpf);
    const cel = normCelular(c.mobilephone || '') || normCelular(c.phone || '');
    return { nome: [c.firstname, c.lastname].filter(Boolean).join(' ').trim(), empresa, celular: cel || '', documento: doc ? doc.valor : '' };
  } catch (e) { console.error('DADOS_TESTE_FALHOU', e.message.slice(0, 200)); return {}; }
}

export async function criarTeste(t, b = {}) {
  const l = await lerLink(t);
  if (!l || l.tipo !== 'teste') return { ok: false, erro: 'Este link expirou ou já foi usado. Peça um novo.' };
  const { _crm, ...r } = await criarAcessoTeste(l.email, b, t); return r;
}

/* Cadastro DIRETO (Renato, 19/11/2026): a tela de acesso abre no cadastro da Essencial e cria o
 * acesso de teste na hora, SEM link de confirmação no e-mail. Por isso não há pré-preenchimento
 * pelo HubSpot (mostraria celular/CNPJ de qualquer e-mail digitado). Trava: 5 cadastros por IP
 * a cada 15 min, além de um teste por e-mail e um por CPF/CNPJ. */
export async function cadastroDireto(b = {}, ip = '') {
  const email = normEmail(b.email);
  if (!emailValido(email)) return { ok: false, erro: 'Informe um e-mail válido.' };
  if (ip && await excedeu(`cadastro-ip:${ip}`, 5)) return { ok: false, erro: 'Muitos cadastros seguidos. Espere alguns minutos.' };
  if (await redis().get(kUsuario(email))) return { ok: false, motivo: 'ja_tem', erro: 'Este e-mail já tem acesso. Entre com sua senha ao lado.' };
  if (await redis().get(kTesteEmail(email))) return { ok: false, motivo: 'ja_testou', erro: 'Este e-mail já usou a curadoria gratuita. Para continuar, assine a Auto Curadoria Essencial.', assinar: CHECKOUT_ESSENCIAL };
  const { _crm, ...r } = await criarAcessoTeste(email, b, ''); return r;
}

/* LP sem login (pedido do Márcio, 07/12/2026): a conversa com o Márcio já pegou nome, empresa,
 * e-mail, WhatsApp e CNPJ. A conta de teste nasce sem senha (a sessão já entra para a curadoria
 * sair na hora) e o e-mail de convite leva o link de criar a senha, para os acessos seguintes.
 * Mesmas travas do cadastro direto. */
const CONVIDOU_LP = 'Márcio Spagnolo, da PSA';
// (QA Manu 09/12/2026) a LP checa o e-mail assim que a pessoa responde, antes de pedir o WhatsApp.
// Mesmas travas do cadastroLP; não cria nada.
export async function checarEmailLP(b = {}, ip = '') {
  const email = extrairEmail(b.email) || normEmail(b.email);
  if (!emailValido(email)) return { ok: true };   // formato errado o chat já trata
  if (ip && await excedeu(`checar-email-ip:${ip}`, 30)) return { ok: true };
  if (await redis().get(kUsuario(email))) return { ok: false, campo: 'email', motivo: 'ja_tem' };
  if (await redis().get(kTesteEmail(email))) return { ok: false, campo: 'email', motivo: 'ja_testou', assinar: CHECKOUT_ESSENCIAL };
  return { ok: true };
}
export async function cadastroLP(b = {}, ip = '') {
  const email = extrairEmail(b.email) || normEmail(b.email);
  if (!emailValido(email)) return { ok: false, campo: 'email', erro: 'Não consegui usar esse e-mail para criar o seu acesso. Me passa de novo o seu e-mail da empresa?' };
  if (ip && await excedeu(`cadastro-ip:${ip}`, 5)) return { ok: false, erro: 'Muitos cadastros seguidos. Espere alguns minutos e tente de novo.' };
  if (await redis().get(kUsuario(email))) return { ok: false, campo: 'email', motivo: 'ja_tem', erro: 'Este e-mail já tem acesso à Auto Curadoria.' };
  if (await redis().get(kTesteEmail(email))) return { ok: false, campo: 'email', motivo: 'ja_testou', erro: 'Este e-mail já usou a curadoria gratuita.', assinar: CHECKOUT_ESSENCIAL };
  // (Renato, 08/12/2026) a LP não pede mais CNPJ: a conta nasce provisória (pelo e-mail) e vira a conta
  // da empresa quando a pessoa pede a disponibilidade de um palestrante (migrarProvisoria)
  // (QA 3) sem prova de posse do CNPJ, quem informasse o de outra empresa virava admin dela: a LP ignora o CNPJ
  const temDoc = false;
  const { _crm: crm = {}, doc: docProv, ...r } = temDoc
    ? await criarAcessoTeste(email, { nome: b.nome, empresa: b.empresa, documento: b.documento, celular: b.celular, semSenha: true }, '')
    : await criarContaProvisoria(email, b);
  if (!r.ok) return r;
  const doc = temDoc ? normalizaDocumento(b.documento).valor : docProv;
  const l = await criarLink(doc, email, 'convite');
  const env = await enviarLinkPorEmail({ email, nome: r.usuario?.nome || b.nome, url: l.url, tipo: 'convite', convidadoPor: CONVIDOU_LP });
  if (!env.enviado) console.error('LP_CONVITE_NAO_ENVIADO', email);
  // prévia (08/12/2026): a curadoria já foi gerada antes do cadastro; a conta nova assume ela
  // a prévia não chegou a sair na LP (falhou): cria agora, para a pessoa já cair na curadoria dela
  let previaId = b.previaId;
  if (!previaId && b.briefingPrevia && typeof b.briefingPrevia === 'object') {
    const p = await criarPreviaCuradoria({ ...b.briefingPrevia, nome: b.briefingPrevia.nome || b.nome }, '').catch((e) => ({ ok: false, erro: e.message }));
    if (p.ok) previaId = p.id; else console.error('LP_PREVIA_NO_CADASTRO_FALHOU', email, p.erro);
  }
  const previa = await assumirPrevia(previaId, doc, email, r.usuario?.nome || b.nome, celularDe(b.celular), crm).catch((e) => { console.error('PREVIA_ASSUMIR_FALHOU', previaId, e.message); return ''; });
  return { ...r, emailEnviado: !!env.enviado, ...(previa ? { previaId: previa } : {}) };
}
const celularDe = (c) => String(c || '').trim();
async function assumirPrevia(previaId, doc, email, nome, celular, crm = {}) {
  const id = String(previaId || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) return '';
  const k = `autocuradoria:${id}`;
  const reg = JSON.parse((await redis().get(k)) || 'null');
  if (!reg || !reg.previa || reg.documento) return '';
  const prov = ehProvisoria(doc);
  const a = prov ? null : await assinaturaAtivaPorDocumento(doc).catch(() => null);
  reg.documento = doc; reg.documentoTipo = prov ? 'provisorio' : 'cnpj';
  reg.usuario = { email, nome: nome || '' };
  reg.assinaturaDealId = a?.dealId || ''; reg.contatoId = crm.contatoId || a?.contatoId || '';
  reg.briefing = { ...(reg.briefing || {}), email, telefone: celular || reg.briefing?.telefone || '' };
  reg.previaAssumidaEm = new Date().toISOString();
  await redis().set(k, JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
  if (prov) await redis().sadd(kOrgCuradorias(doc), id);
  const deal = reg.hubspot?.negocioId;
  if (deal && reg.contatoId) {
    try { await hs(`/crm/v4/objects/deals/${deal}/associations/default/contacts/${reg.contatoId}`, 'PUT'); } catch (e) { console.error('PREVIA_ASSOC_CONTATO', deal, e.message.slice(0, 150)); }
  }
  if (deal && !prov) await ligarNegocioEmpresa(deal, doc, nome, crm);
  console.log('PREVIA_ASSUMIDA', id, doc, email);
  return id;
}
// liga o negócio da curadoria à empresa (CNPJ) e põe o nome dela no negócio. Nunca lança.
async function ligarNegocioEmpresa(deal, doc, nome, crm = {}) {
    try {
      // (08/12/2026) empresa recém-criada ainda não aparece na busca do HubSpot: usa o id que o cadastro devolveu
      let emp = crm.empresaId ? { id: crm.empresaId, properties: { name: crm.empresa || '' } } : null;
      if (!emp) {
        const d = normalizaDocumento(doc);
        const e = await hs('/crm/v3/objects/companies/search', 'POST', { filterGroups: [{ filters: [{ propertyName: 'cnpj', operator: 'IN', values: docVariantes(d) }] }], properties: ['name'], limit: 1 });
        emp = e.results?.[0];
      }
      if (emp) {
        await hs(`/crm/v4/objects/deals/${deal}/associations/default/companies/${emp.id}`, 'PUT');
        const [primeiro] = String(nome || '').trim().split(/\s+/);
        if (emp.properties?.name) await hs(`/crm/v3/objects/deals/${deal}`, 'PATCH', { properties: { dealname: `AUTO CURADORIA ESSENCIAL | ${[primeiro, emp.properties.name].filter(Boolean).join(' - ')}`.slice(0, 240) } });
      }
    } catch (e) { console.error('PREVIA_ASSOC_EMPRESA', deal, e.message.slice(0, 150)); }
}

// ── conta provisória da LP grátis (Renato, 08/12/2026) ─────────────────────────────────
// A LP não pede CNPJ: a conta nasce com uma chave provisória ("lp-" + letras, sem dígitos, para
// normalizaDocumento nunca confundir com CPF/CNPJ). Ela só vê as próprias curadorias (as prévias que
// assumiu). Ao pedir a disponibilidade de um palestrante, a pessoa informa o CNPJ e a conta vira a
// conta normal da empresa (migrarProvisoria): contato com CNPJ, empresa e negócio de teste no HubSpot.
export const ehProvisoria = (doc) => /^lp-[a-z]{12,}$/.test(String(doc || ''));
const kOrgCuradorias = (doc) => `ac:org:${doc}:curadorias`;

async function criarContaProvisoria(email, b = {}) {
  const nome = String(b.nome || '').trim().slice(0, 120);
  const celular = normCelular(b.celular);
  if (nome.length < 2) return { ok: false, campo: 'nome', erro: 'Informe seu nome.' };
  if (!celular) return { ok: false, campo: 'telefone', erro: ERRO_CELULAR };
  const doc = 'lp-' + [...crypto.randomBytes(16)].map((x) => String.fromCharCode(97 + (x % 26))).join('');
  let contatoId = '';
  try {
    const busca = await hs('/crm/v3/objects/contacts/search', 'POST', {
      filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email }] }], properties: ['email', 'firstname', 'lastname', 'mobilephone'], limit: 1,
    });
    const [first, ...rest] = nome.split(/\s+/);
    const propsC = { firstname: first, lastname: rest.join(' '), mobilephone: celular };
    contatoId = busca.results?.[0]?.id || '';
    // (QA 3) o e-mail não é confirmado: contato que já existe só ganha o que estiver vazio
    // (antes, quem usasse o e-mail de outra pessoa trocava o nome e o WhatsApp dela no HubSpot)
    if (contatoId) {
      const atual = busca.results[0].properties || {};
      const vazios = Object.fromEntries(Object.entries(propsC).filter(([k, v]) => v && !String(atual[k] || '').trim()));
      if (Object.keys(vazios).length) await hs(`/crm/v3/objects/contacts/${contatoId}`, 'PATCH', { properties: vazios });
    }
    else contatoId = (await hs('/crm/v3/objects/contacts', 'POST', { properties: { email, ...propsC } })).id || '';
  } catch (e) { console.error('PROVISORIA_CONTATO_FALHOU', email, String(e.message || e).slice(0, 200)); }
  const agora = new Date().toISOString();
  // (Renato, 11/12/2026) a pessoa escolhe Grátis (base inteira) ou Essencial (até R$ 10 mil) na capa do chat
  const produtoLP = b.produto === 'essencial' ? 'essencial' : 'completa';
  const u = { email, nome, celular, papel: 'admin', status: 'ativo', origem: 'lp-gratis', provisoria: true, criadoEm: agora, ativadoEm: agora, convidadoPor: 'teste', contatoId, produtoLP };
  await gravarUsuario(doc, u);
  try { await redis().set(`ac:org:${doc}:produto`, produtoLP); } catch (e) {}
  await redis().set(kTesteEmail(email), doc);
  await marcarAcesso(doc, email);
  console.log('CONTA_PROVISORIA', doc, email);
  return { ok: true, doc, sessao: await abrirSessao(doc, email), usuario: publico(u), _crm: { contatoId } };
}

// curadorias da conta provisória (mesmo formato de listarCuradorias, para o painel da ferramenta)
export async function curadoriasProvisorias(doc) {
  if (!ehProvisoria(doc)) return [];
  const ids = await redis().smembers(kOrgCuradorias(doc));
  const out = [];
  for (const id of ids) {
    let reg = null; try { reg = JSON.parse((await redis().get(`autocuradoria:${id}`)) || 'null'); } catch (e) {}
    if (!reg || reg.documento !== doc) continue;
    const b = reg.briefing || {};
    const data = /^\d{4}-\d{2}-\d{2}$/.test(String(b.data || '')) ? b.data.split('-').reverse().join('/') : '';
    out.push({ id, label: [String(b.nome || '').trim() || 'Curadoria', data ? `evento ${data}` : 'evento a definir'].join(' · '),
      criadoEm: reg.criadoEm || null, finalizada: false, autor: reg.usuario || null, jornada: jornadaDaCuradoria(reg) });
  }
  return out.sort((x, y) => String(y.criadoEm || '').localeCompare(String(x.criadoEm || '')));
}

// CNPJ com os dígitos verificadores certos
function cnpjValido(d) {
  if (!/^\d{14}$/.test(d) || /^(\d)\1+$/.test(d)) return false;
  const dv = (n) => { let s = 0, p = n - 7; for (let i = 0; i < n; i++) { s += +d[i] * p--; if (p < 2) p = 9; } const r = s % 11; return r < 2 ? 0 : 11 - r; };
  return dv(12) === +d[12] && dv(13) === +d[13];
}

// Conta provisória -> conta da empresa. `token` é a sessão atual (passa a apontar para o CNPJ).
export async function migrarProvisoria(sess, token, b = {}) {
  const prov = sess?.doc;
  if (!ehProvisoria(prov)) return { ok: true, doc: prov };
  const dig = String(b.documento || '').replace(/\D/g, '');
  if (!cnpjValido(dig)) return { ok: false, campo: 'documento', erro: 'Esse CNPJ não fechou a conta dos dígitos. Confere? São 14 números.' };
  const email = sess.email;
  const velho = await lerUsuario(prov, email);
  if (!velho) return { ok: false, erro: 'Sua sessão expirou. Entre de novo.' };
  if (!(await redis().set(`ac:migra:${prov}`, '1', 'EX', 90, 'NX'))) return { ok: false, erro: 'Já estamos registrando a sua empresa. Tente de novo em instantes.' };
  try {
    const [guardaU, guardaT] = await Promise.all([redis().get(kUsuario(email)), redis().get(kTesteEmail(email))]);
    await redis().del(kUsuario(email), kTesteEmail(email));
    const nome = String(velho.nome || '').trim().length >= 3 ? velho.nome : `${velho.nome || ''} ${email.split('@')[0]}`.trim();
    const { _crm: crm = {}, ...r } = await criarAcessoTeste(email, { nome, empresa: b.empresa, documento: dig, celular: velho.celular, semSenha: true, produto: velho.produtoLP || (await redis().get(`ac:org:${prov}:produto`).catch(() => '')) || 'essencial' }, '');
    if (!r.ok) {
      if (guardaU) await redis().set(kUsuario(email), guardaU);
      if (guardaT) await redis().set(kTesteEmail(email), guardaT);
      return r;
    }
    const doc = dig;
    const novo = (await lerUsuario(doc, email)) || {};
    await gravarUsuario(doc, { ...novo, nome: velho.nome || novo.nome, ...(velho.senha ? { senha: velho.senha } : {}), criadoEm: velho.criadoEm || novo.criadoEm, ultimoAcesso: velho.ultimoAcesso || novo.ultimoAcesso || null, origem: 'lp-gratis', provisoriaAte: new Date().toISOString() });
    const aceite = await redis().hgetall(`ac:aceite:${prov}`);
    if (aceite && Object.keys(aceite).length) await redis().hset(`ac:aceite:${doc}`, aceite);
    for (const id of await redis().smembers(kOrgCuradorias(prov))) {
      const k = `autocuradoria:${id}`;
      let reg = null; try { reg = JSON.parse((await redis().get(k)) || 'null'); } catch (e) {}
      if (!reg || reg.documento !== prov) continue;
      reg.documento = doc; reg.documentoTipo = 'cnpj';
      reg.contatoId = crm.contatoId || reg.contatoId || '';
      reg.assinaturaDealId = crm.dealId || reg.assinaturaDealId || '';
      reg.briefing = { ...(reg.briefing || {}), empresa: crm.empresa || reg.briefing?.empresa || '' };
      reg.provisoriaMigradaEm = new Date().toISOString();
      await redis().set(k, JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
      const deal = reg.hubspot?.negocioId;
      if (deal) {
        if (reg.contatoId) { try { await hs(`/crm/v4/objects/deals/${deal}/associations/default/contacts/${reg.contatoId}`, 'PUT'); } catch (e) {} }
        await ligarNegocioEmpresa(deal, doc, velho.nome, crm);
      }
    }
    await redis().del(kUsuarios(prov), kOrgCuradorias(prov), `ac:aceite:${prov}`);
    if (token) await redis().set(kSessao(token), JSON.stringify({ email, doc }), 'EX', SESSAO_S);
    console.log('PROVISORIA_MIGRADA', prov, doc, email);
    return { ok: true, doc };
  } finally {
    await redis().del(`ac:migra:${prov}`).catch(() => {});
  }
}

// nome da empresa pelo CNPJ (Receita, via BrasilAPI): usado quando a pessoa digita um número no lugar do nome
async function nomeEmpresaPorCnpj(cnpj) {
  const dig = String(cnpj || '').replace(/\D/g, '');
  if (dig.length !== 14) return '';
  try {
    const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 4000);
    const r = await fetch(`https://brasilapi.com.br/api/cnpj/v1/${dig}`, { signal: ctl.signal });
    clearTimeout(tm);
    if (!r.ok) return '';
    const j = await r.json();
    return String(j.nome_fantasia || j.razao_social || '').trim().slice(0, 160);
  } catch (e) { return ''; }
}
// "000.000.000-00", "00000000000000"...: só números e pontuação não é nome de empresa
const pareceDocumento = (t) => /^[\d.\-\/\s]+$/.test(String(t || '').trim());

async function criarAcessoTeste(email, b = {}, t = '') {
  // (Renato, 11/12/2026) Grátis = teste na base inteira (produto completa); Essencial = teste até R$ 10 mil
  const prodTeste = b.produto === 'completa' || b.produto === 'gratis' ? 'completa' : 'essencial';
  const nome = String(b.nome || '').trim().slice(0, 120);
  let empresa = String(b.empresa || '').trim().slice(0, 160);
  const d = normalizaDocumento(b.documento);
  const celular = normCelular(b.celular);
  // (Renato, 07/12/2026) caso real: CPF digitado no nome da empresa; busca o nome certo pelo CNPJ
  // (08/12/2026) a LP grátis não pergunta mais a empresa: o nome vem da Receita pelo CNPJ
  if ((!empresa || pareceDocumento(empresa)) && d && d.tipo === 'cnpj') empresa = (await nomeEmpresaPorCnpj(d.valor)) || '';
  if (pareceDocumento(empresa)) empresa = '';
  // `campo`: qual dado corrigir (a LP sem login volta a perguntar só ele na conversa)
  if (nome.length < 3) return { ok: false, campo: 'nome', erro: 'Informe seu nome completo.' };
  if (empresa.length < 2) return { ok: false, campo: 'empresa', erro: d && d.tipo === 'cnpj' ? 'Não achei o nome da empresa por esse CNPJ na Receita. Qual o nome da empresa?' : 'Informe o nome da empresa.' };
  // Essencial é só para empresas (Renato, 02/12/2026): cadastro de teste não aceita CPF
  if (!d || d.tipo !== 'cnpj') return { ok: false, campo: 'documento', erro: 'Informe o CNPJ da empresa (14 dígitos). A Auto Curadoria Essencial é só para empresas.' };
  if (!celular) return { ok: false, campo: 'telefone', erro: ERRO_CELULAR };
  // LP sem login (07/12/2026): a conta nasce SEM senha; o link de criar a senha vai por e-mail
  const semSenha = b.semSenha === true;
  const fraca = semSenha ? '' : senhaFraca(b.senha);
  if (fraca) return { ok: false, erro: fraca };
  if (await redis().get(kUsuario(email))) return { ok: false, campo: 'email', motivo: 'ja_tem', erro: 'Este e-mail já tem acesso. Entre com sua senha.' };
  if (await redis().get(kTesteEmail(email))) return { ok: false, campo: 'email', motivo: 'ja_testou', erro: 'Este e-mail já usou a curadoria gratuita.' };
  const doc = d.valor;
  if ((await listarUsuarios(doc)).length || await assinaturaAtivaPorDocumento(doc)) {
    return { ok: false, campo: 'documento', motivo: 'empresa_tem', erro: 'Sua empresa já tem acesso à Auto Curadoria. Peça a um administrador para te convidar.' };
  }
  // trava: um teste por documento (também segura o clique duplo)
  if (!(await redis().set(kTesteDoc(doc), 'criando', 'NX'))) return { ok: false, campo: 'documento', motivo: 'empresa_testou', erro: 'A sua empresa já usou a curadoria gratuita. Fale com a nossa equipe que a gente te ajuda, ou confira se o CNPJ está certo.' };
  try {
    // contato: grava o que a pessoa confirmou (o CPF/CNPJ no contato é o que liga a empresa ao negócio)
    const busca = await hs('/crm/v3/objects/contacts/search', 'POST', {
      filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email }] }], properties: ['email'], limit: 1,
    });
    const [first, ...rest] = nome.split(/\s+/);
    const propsC = { firstname: first, lastname: rest.join(' '), company: empresa, mobilephone: celular, [d.tipo]: doc };
    let contatoId = busca.results?.[0]?.id;
    if (contatoId) await hs(`/crm/v3/objects/contacts/${contatoId}`, 'PATCH', { properties: propsC });
    else contatoId = (await hs('/crm/v3/objects/contacts', 'POST', { properties: { email, ...propsC } })).id;
    // empresa do CRM com esse CNPJ; se não existir, cria (Renato, 07/12/2026: sem ela não dava para ver
    // no CRM o que o teste criou) e liga ao contato
    let empresaId = '';
    if (d.tipo === 'cnpj') {
      try {
        const e = await hs('/crm/v3/objects/companies/search', 'POST', {
          filterGroups: [{ filters: [{ propertyName: 'cnpj', operator: 'IN', values: docVariantes(d) }] }], properties: ['cnpj'], limit: 1,
        });
        empresaId = e.results?.[0]?.id || '';
      } catch (e) {}
      if (!empresaId) {
        try {
          empresaId = (await hs('/crm/v3/objects/companies', 'POST', {
            properties: { name: empresa, cnpj: doc },
            associations: [{ to: { id: contatoId }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 280 }] }],
          })).id || '';
          console.log('TESTE_EMPRESA_CRIADA', empresaId, doc);
        } catch (e) { console.error('TESTE_EMPRESA_FALHOU', doc, String(e.message || e).slice(0, 200)); }
      } else {
        try { await hs(`/crm/v4/objects/contacts/${contatoId}/associations/default/companies/${empresaId}`, 'PUT'); } catch (e) {}
      }
    }
    const deal = await hs('/crm/v3/objects/deals', 'POST', {
      properties: {
        dealname: `${empresa} | ${prodTeste === 'essencial' ? 'Essencial' : 'Grátis'} | Gratuito`,
        pipeline: PIPE_AC_LIB, dealstage: STAGE_PAGO_LIB, closedate: new Date().toISOString(),
        [PROP_DESC_PRODUTO]: prodTeste === 'essencial' ? 'Auto Curadoria Essencial (teste)' : 'Auto Curadoria Grátis (teste)', [PROP_TESTE]: 'true',
        ...(prodTeste === 'essencial' ? {} : { [PROP_PRODUTO]: 'completa' }),
      },
      associations: [
        { to: { id: contatoId }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 3 }] },
        ...(empresaId ? [{ to: { id: empresaId }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 5 }] }] : []),
      ],
    });
    const agora = new Date().toISOString();
    const u = { email, nome, celular, papel: 'admin', status: 'ativo', ...(semSenha ? { origem: 'lp-gratis' } : { senha: hashSenha(b.senha) }), criadoEm: agora, ativadoEm: agora, convidadoPor: 'teste', contatoId };
    await gravarUsuario(doc, u);
    await redis().set(kTesteDoc(doc), deal.id);
    await redis().set(kTesteEmail(email), doc);
    if (t) await redis().del(kLink(t));
    try { await redis().set(`ac:org:${doc}:produto`, prodTeste, 'EX', 3600); } catch (e) {}   // cabeçalho já mostra o produto
    await marcarAcesso(doc, email);
    console.log('TESTE_CRIADO', deal.id, doc, email);
    await registrarEmpresaNova({ origem: 'teste', doc, empresa, nome, email, celular, dealId: deal.id });
    return { ok: true, sessao: await abrirSessao(doc, email), usuario: publico(u), _crm: { contatoId, empresaId, empresa, dealId: deal.id } };
  } catch (e) {
    await redis().del(kTesteDoc(doc));
    console.error('TESTE_FALHOU', email, e.message.slice(0, 300));
    return { ok: false, erro: 'Não conseguimos criar seu acesso agora. Tente de novo em instantes.' };
  }
}
