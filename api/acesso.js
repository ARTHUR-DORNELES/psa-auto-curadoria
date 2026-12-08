import { decidirAcesso, dadosContato, lerCorpo, cors } from './_lib.js';
import { lerSessao, ehSuper, publico, marcarAcesso, testeDaEmpresa, MSG_TESTE_FIM, CHECKOUT_ESSENCIAL, ehProvisoria, curadoriasProvisorias } from './_auth.js';

// Porta da ferramenta, já com o usuário logado (e-mail + senha, ver api/conta.js).
// A sessão diz a empresa (documento da assinatura) e o papel:
//  - admin   : vê TODAS as curadorias da empresa (cada uma com quem criou)
//  - usuario : vê só as que ele criou
// Modos: 'novo' (sem curadorias visíveis, assinatura ativa) / 'escolher' (lista) /
// motivo 'nao_encontrado' (sem assinatura ativa) / 'sessao' (precisa entrar de novo).
export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ ok: false, erro: 'use POST' });

  const { sessao } = await lerCorpo(req);
  let sess = null;
  try {
    sess = await lerSessao(sessao);
    if (!sess) return res.status(200).json({ ok: false, motivo: 'sessao', erro: 'Sua sessão expirou. Entre de novo.' });
    const usuario = { ...publico({ ...sess, status: 'ativo' }) };
    // conta provisória da LP grátis (sem CNPJ ainda): vê só as curadorias dela, sem criar nova
    if (ehProvisoria(sess.doc)) {
      const [, curadorias] = await Promise.all([marcarAcesso(sess.doc, sess.email).catch(() => {}), curadoriasProvisorias(sess.doc)]);
      if (!curadorias.length) return res.status(200).json({ ok: false, motivo: 'nao_encontrado', usuario, erro: 'Ainda não encontramos a sua curadoria. Fale com a nossa equipe que a gente te ajuda.' });
      return res.status(200).json({ ok: true, modo: 'escolher', usuario, curadorias, podeNova: false, contato: null });
    }
    // em paralelo: gravar o último acesso não precisa atrasar a abertura do painel
    const [, dec] = await Promise.all([marcarAcesso(sess.doc, sess.email), decidirAcesso(sess.doc)]);
    const minhas = (dec.curadorias || []).filter((c) =>
      sess.papel === 'admin' || (c.autor && c.autor.email === sess.email));
    const podeNova = dec.modo === 'novo' || !!dec.podeNova;
    // acesso de teste que terminou: mensagem própria (sem dizer o prazo) e botão de assinar
    const fimTeste = !podeNova && await testeDaEmpresa(sess.doc).catch(() => false);
    const semAcesso = (msg) => (fimTeste ? { ok: false, motivo: 'nao_encontrado', usuario, erro: MSG_TESTE_FIM, assinar: CHECKOUT_ESSENCIAL } : { ok: false, motivo: 'nao_encontrado', usuario, erro: msg });

    if (dec.modo === 'invalido' || dec.modo === 'nenhum' || (dec.modo === 'esgotado' && !minhas.length)) {
      return res.status(200).json(semAcesso(dec.modo === 'esgotado' ? 'A assinatura da sua empresa expirou. Fale com a PSA para renovar.' : 'Não encontramos uma assinatura ativa para a sua empresa.'));
    }
    // dados de quem está logado pré-preenchem o briefing (o Santiago cumprimenta pelo nome).
    // Empresa vem do comprador (mesma empresa); nome, e-mail e celular são de quem está
    // logado — o telefone do comprador só entra se o usuário ainda não tiver celular.
    const comprador = podeNova ? await dadosContato(dec.contatoId) : {};
    const contato = podeNova ? { ...comprador, nome: sess.nome || comprador.nome, email: sess.email, telefone: sess.celular || comprador.telefone } : null;

    if (!minhas.length) {
      if (!podeNova) return res.status(200).json(semAcesso('A assinatura da sua empresa expirou. Fale com a PSA para renovar.'));
      return res.status(200).json({ ok: true, modo: 'novo', usuario, contato });
    }
    return res.status(200).json({ ok: true, modo: 'escolher', usuario, curadorias: minhas, podeNova, contato, ...(fimTeste ? { aviso: MSG_TESTE_FIM, assinar: CHECKOUT_ESSENCIAL } : {}) });
  } catch (e) {
    console.error('ACESSO_FALHOU', e.message);
    // super admin vê o motivo técnico (a gente não tem o log desta Vercel)
    const diag = sess && ehSuper(sess.email) ? String(e.stack || e.message).split(/\n/).slice(0, 4).join(' | ') : undefined;
    return res.status(200).json({ ok: false, motivo: 'erro', erro: 'Não conseguimos validar agora. Tente de novo em instantes.', diag });
  }
}
