import crypto from 'node:crypto';
import { criarNegocioCuradoria, redis, chave, chaveDeal, lerCorpo, cors } from './_lib.js';

// LP grátis (Manu e Márcio, 08/12/2026): a pessoa vê os NOMES antes de dar os dados de contato.
// Ao fim da conversa sobre o evento, a LP chama esta rota: ela cria o negócio da curadoria
// (sem contato ainda) e a automação da PSA gera os nomes como sempre. Enquanto ninguém criar
// a conta, /api/resultado devolve só nome e foto ("previa"); o cadastro da LP assume esta
// curadoria (cadastroLP com previaId), liga o negócio ao contato e aí o porquê de cada nome
// aparece. Os dados que saíram da primeira rodada vão como "A definir".
const ESSENCIAL_FAIXA = 'De R$5.001,00 até R$10.000,00';
const POR_IP_DIA = 4;   // trava contra robô: cada prévia cria um negócio e roda a IA

export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ erro: 'use POST' });
  try {
    const b = await lerCorpo(req);
    const txt = (v, n = 300) => String(v || '').trim().slice(0, n);
    const nome = txt(b.nome, 120);
    if (nome.length < 2) return res.status(400).json({ erro: 'falta o nome' });
    if (!txt(b.macroTema) || !txt(b.publicoAlvo)) return res.status(400).json({ erro: 'faltam tema e público' });

    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'sem-ip';
    const kIp = `ac:previa:ip:${ip}:${new Date().toISOString().slice(0, 10)}`;
    const n = await redis().incr(kIp);
    if (n === 1) await redis().expire(kIp, 60 * 60 * 26);
    if (n > POR_IP_DIA) return res.status(429).json({ erro: 'Muitas curadorias seguidas daqui. Tente de novo amanhã ou fale com a nossa equipe.' });

    const AD = 'A definir';
    const briefing = {
      nome, empresa: '', email: '', telefone: '',
      macroTema: txt(b.macroTema, 80), microTema: txt(b.microTema, 120),
      macroTemaSecundario: txt(b.macroTemaSecundario, 80),
      publicoAlvo: txt(b.publicoAlvo, 200), formato: txt(b.formato, 80) || AD,
      data: /^\d{4}-\d{2}-\d{2}$/.test(String(b.data || '')) ? b.data : '',
      horario: txt(b.horario, 80) || AD, duracao: txt(b.duracao, 80) || AD,
      localEvento: txt(b.localEvento, 160) || AD, cidade: txt(b.cidade, 120) || AD, local: txt(b.local, 40) || AD,
      orcamento: ESSENCIAL_FAIXA, vendaIngresso: txt(b.vendaIngresso, 40) || AD,
      motivacao: txt(b.motivacao), sentimento: txt(b.sentimento),
      palestranteDesejado: txt(b.palestranteDesejado),
      empresaPalestra: '', briefing: txt(b.briefing, 4000), utm: b.utm || {},
      produto: 'essencial',
    };
    const id = crypto.randomUUID();
    let hubspot;
    try {
      hubspot = await criarNegocioCuradoria(null, briefing, id, 'ORIGEM: LP grátis (prévia antes do cadastro). O contato entra quando a pessoa criar o acesso.', null);
    } catch (e) {
      console.error('PREVIA_HUBSPOT_FALHOU', id, e.message);
      return res.status(502).json({ erro: 'Não consegui começar a sua curadoria agora. Tente de novo em instantes.' });
    }
    await redis().set(chave(id), JSON.stringify({
      id, criadoEm: new Date().toISOString(), briefing, hubspot, pago: true, acoes: [],
      previa: true, origem: 'lp-gratis',
    }), 'EX', 60 * 60 * 24 * 90);
    await redis().set(chaveDeal(hubspot.negocioId), id, 'EX', 60 * 60 * 24 * 90);
    console.log('PREVIA_CRIADA', id, hubspot.negocioId);
    return res.status(200).json({ id });
  } catch (e) {
    console.error('PREVIA_FALHOU', e.message);
    return res.status(500).json({ erro: 'Não consegui começar a sua curadoria agora. Tente de novo em instantes.' });
  }
}
