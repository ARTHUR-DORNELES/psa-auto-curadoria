import crypto from 'node:crypto';
import { criarNegocioCuradoria, redis, chave, chaveDeal, TETO_CACHE_ESSENCIAL } from './_lib.js';

// LP grátis (Manu e Márcio, 08/12/2026): a pessoa vê os NOMES antes de dar os dados de contato.
// Cria o negócio da curadoria (sem contato ainda) e a automação da PSA gera os nomes como sempre.
// Enquanto ninguém criar a conta, /api/resultado devolve só nome e foto ("previa"); o cadastro
// da LP assume esta curadoria (assumirPrevia). Os dados que saíram da primeira rodada vão como
// "A definir". Usado por /api/previa e pelo cadastro da LP (quando a prévia não chegou a sair).
// (Renato, 11/12/2026) a grátis busca na BASE INTEIRA, não só até R$ 10 mil (não é mais a Essencial).
// O valor que a pessoa diz vira a faixa de orçamento, como na Auto Curadoria completa.
const FAIXA_PADRAO = 'De R$5.001,00 até R$10.000,00';
export function faixaDoValor(v) {
  const n = Math.round(Number(v) || 0);
  if (!(n > 0)) return FAIXA_PADRAO;
  if (n <= 5000) return 'Até R$5.000,00';
  if (n <= 10000) return 'De R$5.001,00 até R$10.000,00';
  if (n <= 20000) return 'De R$10.001,00 até R$20.000,00';
  if (n <= 50000) return 'De R$20.001,00 até R$50.000,00';
  if (n <= 100000) return 'De R$50.001,00 até R$100.000,00';
  return 'Mais de R$100.001,00';
}
const POR_IP_DIA = 4;   // trava contra robô: cada prévia cria um negócio e roda a IA

export async function criarPreviaCuradoria(b = {}, ip = '') {
  const txt = (v, n = 300) => String(v || '').trim().slice(0, n);
  const nome = txt(b.nome, 120);
  if (nome.length < 2) return { ok: false, status: 400, erro: 'falta o nome' };
  if (!txt(b.macroTema) || !txt(b.publicoAlvo)) return { ok: false, status: 400, erro: 'faltam tema e público' };

  if (ip) {
    const kIp = `ac:previa:ip:${ip}:${new Date().toISOString().slice(0, 10)}`;
    const n = await redis().incr(kIp);
    if (n === 1) await redis().expire(kIp, 60 * 60 * 26);
    if (n > POR_IP_DIA) return { ok: false, status: 429, erro: 'Muitas curadorias seguidas daqui. Tente de novo amanhã ou fale com a nossa equipe.' };
  }

  const AD = 'A definir';
  // (Márcio, 10/12/2026) quanto a pessoa pode investir: vira a faixa de orçamento (sem teto desde 11/12/2026)
  // (Renato, 11/12/2026) a pessoa escolheu a Essencial na capa do chat: mesmo primeiro acesso, cachê até R$ 10 mil
  const essencial = b.produto === 'essencial';
  const tetoBruto = Math.max(0, Math.round(Number(b.tetoCache) || 0));
  const tetoCache = essencial ? (tetoBruto >= 1000 && tetoBruto <= TETO_CACHE_ESSENCIAL ? tetoBruto : TETO_CACHE_ESSENCIAL) : tetoBruto;
  const briefing = {
    nome, empresa: '', email: '', telefone: '',
    macroTema: txt(b.macroTema, 80), microTema: txt(b.microTema, 120),
    macroTemaSecundario: txt(b.macroTemaSecundario, 80),
    publicoAlvo: txt(b.publicoAlvo, 200), formato: txt(b.formato, 80) || AD,
    data: /^\d{4}-\d{2}-\d{2}$/.test(String(b.data || '')) ? b.data : '',
    horario: txt(b.horario, 80) || AD, duracao: txt(b.duracao, 80) || AD,
    localEvento: txt(b.localEvento, 160) || AD, cidade: txt(b.cidade, 120) || AD, local: txt(b.local, 40) || AD,
    orcamento: essencial && tetoCache <= 5000 ? 'Até R$5.000,00' : essencial ? 'De R$5.001,00 até R$10.000,00' : faixaDoValor(tetoCache), ...(tetoCache ? { tetoCache } : {}), vendaIngresso: txt(b.vendaIngresso, 40) || AD,
    motivacao: txt(b.motivacao), sentimento: txt(b.sentimento),
    palestranteDesejado: txt(b.palestranteDesejado),
    empresaPalestra: '', briefing: txt(b.briefing, 4000), utm: b.utm || {},
    produto: essencial ? 'essencial' : 'completa',
  };
  const id = crypto.randomUUID();
  let hubspot;
  try {
    hubspot = await criarNegocioCuradoria(null, briefing, id, 'ORIGEM: LP grátis (prévia antes do cadastro). O contato entra quando a pessoa criar o acesso.', null);
  } catch (e) {
    console.error('PREVIA_HUBSPOT_FALHOU', id, e.message);
    return { ok: false, status: 502, erro: 'Não consegui começar a sua curadoria agora. Tente de novo em instantes.' };
  }
  await redis().set(chave(id), JSON.stringify({
    id, criadoEm: new Date().toISOString(), briefing, hubspot, pago: true, acoes: [],
    previa: true, origem: 'lp-gratis',
  }), 'EX', 60 * 60 * 24 * 90);
  await redis().set(chaveDeal(hubspot.negocioId), id, 'EX', 60 * 60 * 24 * 90);
  console.log('PREVIA_CRIADA', id, hubspot.negocioId);
  return { ok: true, id };
}
