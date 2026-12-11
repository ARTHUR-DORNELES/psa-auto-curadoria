import crypto from 'node:crypto';
import { criarNegocioCuradoria, redis, chave, chaveDeal, lerCorpo, cors, assinaturaAtivaPorDocumento, normalizaDocumento, produtoDaAssinatura } from './_lib.js';
import { lerSessao } from './_auth.js';
import { registrarEvento } from './_eventos.js';
import { waitUntil } from '@vercel/functions';

// A ferramenta NÃO gera mais os nomes. Ela grava o briefing no negócio e a
// automação da PSA (disparada pela observação) produz o arquivo da IA Curadoria
// e escreve o link em `ia_curadoria_link`. Quem lê e escolhe os 3 é /api/resultado.
// Tudo obrigatório menos os descritivos (microTema, que 7 macro temas não têm,
// e o contexto livre). A DATA tem regra própria: a data ou o mês previsto (periodo). Espelha a validação do formulário — o servidor não confia nela.
const OBRIGATORIOS = ['nome', 'empresa', 'email', 'telefone', 'macroTema', 'publicoAlvo',
  'horario', 'duracao', 'localEvento', 'cidade', 'local', 'orcamento', 'vendaIngresso',
  'motivacao', 'sentimento'];

// (Márcio, 10/12/2026) Essencial: quanto a pessoa pode investir (até R$ 10 mil) vira o teto da curadoria
const tetoPedido = (v) => { const t = Math.round(Number(v) || 0); return t >= 1000 && t <= 10000 ? t : 10000; };
const faixaEssencial = (t) => (t <= 5000 ? 'Até R$5.000,00' : 'De R$5.001,00 até R$10.000,00');

export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ erro: 'use POST' });

  try {
    const b = await lerCorpo(req);

    // evento online (formato online ou estado "Online") não tem cidade nem espaço físico
    const online = /online/i.test(String(b.formato || '')) || String(b.local || '') === 'Online';
    if (online) { b.local = b.local || 'Online'; b.localEvento = String(b.localEvento || '').trim() || 'Online'; }
    const faltando = OBRIGATORIOS.filter(c => !(online && c === 'cidade') && !String(b[c] || '').trim());
    if (faltando.length) return res.status(400).json({ erro: `campos obrigatórios: ${faltando.join(', ')}` });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(b.email)) return res.status(400).json({ erro: 'e-mail inválido' });
    // (Katyeli, 07/12/2026) a data do evento, ou o mês previsto de quem ainda está planejando
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.data || '')) && String(b.periodo || '').trim().length < 3) {
      return res.status(400).json({ erro: 'Informe a data do evento ou, se ainda está planejando, o mês previsto.' });
    }

    // Paywall: só libera quem tem um negócio "Pago" na pipeline Auto Curadoria, casado
    // pelo CPF/CNPJ. A validação é feita de novo aqui (não confia só no gate do front).
    // login por e-mail+senha: a sessão diz a empresa (documento da assinatura) e quem criou
    const sess = await lerSessao(b.sessao);
    if (!sess) return res.status(401).json({ erro: 'Sua sessão expirou. Entre de novo.', sessao: 'expirada' });
    const doc = normalizaDocumento(sess.doc);
    const autor = { email: sess.email, nome: sess.nome };
    // Assinatura ativa (1 ano a partir da data de pagamento) libera curadorias ilimitadas.
    let assinatura;
    try {
      assinatura = await assinaturaAtivaPorDocumento(sess.doc);
    } catch (e) {
      console.error('VALIDACAO_ACESSO_FALHOU', e.message);
      return res.status(502).json({ erro: 'não conseguimos validar seu acesso agora. Tente de novo em instantes.' });
    }
    if (!assinatura) return res.status(402).json({ erro: 'Não encontramos uma assinatura para este CPF/CNPJ.' });
    if (!assinatura.ativa) return res.status(402).json({ erro: assinatura.teste ? 'Seu acesso de teste terminou. Para continuar montando curadorias, assine a Auto Curadoria Essencial.' : 'Sua assinatura expirou. Renove para montar novas curadorias.' });

    const briefing = {
      nome: b.nome, empresa: b.empresa, email: b.email.toLowerCase().trim(), telefone: b.telefone,
      macroTema: b.macroTema, microTema: b.microTema || '',
      macroTemaSecundario: String(b.macroTemaSecundario || '').slice(0, 80),
      publicoAlvo: b.publicoAlvo, formato: b.formato,
      data: b.data, periodo: b.data ? '' : String(b.periodo || '').trim().slice(0, 80), horario: b.horario, duracao: b.duracao,
      localEvento: b.localEvento, cidade: b.cidade, local: b.local,
      orcamento: b.orcamento, vendaIngresso: b.vendaIngresso,
      motivacao: b.motivacao, sentimento: b.sentimento,
      palestranteDesejado: String(b.palestranteDesejado || '').slice(0, 300),
      empresaPalestra: String(b.empresaPalestra || '').slice(0, 300),
      briefing: String(b.briefing || '').slice(0, 4000),
      utm: b.utm || {},
      produto: produtoDaAssinatura(assinatura),
    };
    if (briefing.produto === 'essencial') { briefing.tetoCache = tetoPedido(b.tetoCache); briefing.orcamento = faixaEssencial(briefing.tetoCache); }   // Essencial: teto escolhido, até R$ 10 mil

    const id = crypto.randomUUID();

    // Assinatura ilimitada: CADA curadoria cria um negócio NOVO na pipeline Auto Curadoria
    // (etapa "Curadorias criadas"), associado ao contato assinante. É nesse negócio que o
    // briefing e a automação rodam. Falha aqui é fatal: sem o negócio, não há curadoria.
    let hubspot;
    try {
      hubspot = await criarNegocioCuradoria(assinatura.contatoId, briefing, id, '', autor);
    } catch (e) {
      console.error('HUBSPOT_FALHOU', id, e.message);
      return res.status(502).json({
        erro: 'não conseguimos registrar seu briefing agora. Tente de novo em instantes.',
        detalhe: e.message.slice(0, 400),
      });
    }

    await redis().set(chave(id), JSON.stringify({
      id, criadoEm: new Date().toISOString(), briefing, hubspot, pago: true, acoes: [],
      // documento guardado só como referência; assinaturaDealId = o negócio da assinatura
      // (acesso), separado do negócio desta curadoria (hubspot.negocioId).
      documento: doc.valor, documentoTipo: doc.tipo, usuario: autor,
      assinaturaDealId: assinatura.dealId, contatoId: assinatura.contatoId,
    }), 'EX', 60 * 60 * 24 * 90);
    // vínculo negócio da curadoria -> uuid: o gate reencontra esta curadoria pelo CPF/CNPJ
    // (ver antigas) mesmo que o cliente não tenha guardado o link.
    await redis().set(chaveDeal(hubspot.negocioId), id, 'EX', 60 * 60 * 24 * 90);
    waitUntil(registrarEvento('curadoria_nova', { id, briefing, hubspot, documento: doc.valor, assinaturaDealId: assinatura.dealId }, { quem: sess.suporte ? `equipe PSA (${sess.realEmail})` : autor.email }));

    res.status(200).json({ id });
  } catch (e) {
    console.error(e);
    res.status(500).json({ erro: 'falha ao registrar o briefing', detalhe: e.message });
  }
}
