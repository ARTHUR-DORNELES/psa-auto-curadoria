import { lerCorpo, cors, redis, hs } from './_lib.js';
import { waitUntil } from '@vercel/functions';
import { avisarIndicados } from './_aviso-indicacao.js';
// pop-up "Antes de ver seus palestrantes" (gratis.html): o que a pessoa aceita. Mudou o texto do pop-up? Mude aqui e a versão.
const TEXTO_ACEITE = 'Li e confirmo que a contratação dos palestrantes desta curadoria será feita pela PSA, conforme os termos de uso.';
const TERMOS_URL = 'https://psapublicfiles.blob.core.windows.net/psapublicfilescontainer/termos-de-uso/Pol%C3%ADtica%20de%20Privacidade%20e%20Termos%20de%20Uso%20de%20Dados-%20PSA.pdf';
const VERSAO_ACEITE = '2026-12-10';
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
// (Márcio, 10/12/2026) e-mail de confirmação do aceite. Sai pelo workflow 1919351143 do HubSpot (o mesmo do link de
// acesso): ele inscreve quando auto_curadoria_link muda e o ramo "Aceite" pega o tipo 'aceite'. Se o link de acesso
// acabou de ser gravado (cadastro pela LP), espera o workflow mandar esse e-mail antes: trocar o tipo cedo demais
// faria a pessoa receber a confirmação no lugar do acesso.
async function emailDoAceite(cid) {
  try {
    const c = await hs(`/crm/v3/objects/contacts/${cid}?propertiesWithHistory=auto_curadoria_link`, 'GET');
    const ultimo = Date.parse(c?.propertiesWithHistory?.auto_curadoria_link?.[0]?.timestamp || 0) || 0;
    const falta = ultimo + 90_000 - Date.now();
    if (falta > 0) await espera(Math.min(falta, 90_000));
    await hs(`/crm/v3/objects/contacts/${cid}`, 'PATCH', { properties: {
      auto_curadoria_email_tipo: 'aceite',
      auto_curadoria_link: `https://psa-auto-curadoria.vercel.app/ferramenta?aceite=${Date.now()}`,
    } });
  } catch (e) { console.error('ACEITE_EMAIL_FALHOU', e.message.slice(0, 200)); }
}
import { atividadeEmpresas, resolverPonto } from './_atividade.js';
import { requisicoes } from './_requisicoes.js';
import { responsaveisNomeados, verificarAcessos, sincronizarDonos, login, lerLink, definirSenha, esqueciSenha, primeiroAcesso, lerSessao, encerrarSessao, gerenciar, publico, salvarMeuCelular, empresas, entrarComoSuporte, liberarOraculo, definirQtdUsuarios, definirLimiteDisp, demandaGratuita, palestrasGratuitas, liberarGratuitas, candidatosDaGratuita, responderCandidato, cancelarGratuita, porquesDoCandidato, finalizarGratuita, pedirTeste, dadosDoTeste, criarTeste, cadastroDireto, cadastroLP, checarEmailLP, trocarProdutoEmpresa, encerrarAcessoEmpresa, apagarEmpresa, cadastrarEmpresaPainel, limparCacheEmpresas, definirDonoEmpresa, avisosEmpresas, ehSuper, RESPONSAVEIS } from './_auth.js';
import { listarEventos } from './_eventos.js';

// Conta e usuários (uma função só, por `acao`):
//   entrar {email,senha}        -> { sessao, usuario }
//   link {token}                -> pra quem é o link do e-mail (convite / nova senha)
//   definir-senha {token,senha,celular} -> ativa o acesso e já entra (celular obrigatório se ainda não houver)
//   meu-celular {sessao,celular} -> o próprio usuário informa o celular
//   esqueci {email}             -> manda link de nova senha (resposta não revela se existe)
//   primeiro-acesso {documento} -> CPF/CNPJ da compra manda o link pro e-mail do comprador (admin)
//   cadastro {email,nome,empresa,documento,celular,senha} -> cria o acesso de teste da Essencial direto (sem e-mail)
//   teste-pedir {email}         -> manda o link do cadastro de teste (confirma o e-mail)
//   teste-criar {token,nome,empresa,documento,celular,senha} -> cria o acesso de teste e já entra
//   eu {sessao} / sair {sessao}
//   usuarios {sessao, op: listar|convidar|reenviar|celular|papel|remover, email, nome, celular, papel} (só admin)
const MUDA_EMPRESAS = new Set(['gratuitas-liberar', 'oraculo-liberar', 'empresa-produto', 'empresa-encerrar', 'empresa-apagar', 'empresa-usuarios', 'empresa-limite-disp', 'usuarios', 'cadastro', 'cadastro-lp', 'teste-criar', 'definir-senha']);
export default async function handler(req, res) {
  if (cors(req, res)) return;
  // cron diário da Vercel (vercel.json): aviso de 7 dias sem acesso ao proprietário
  if (req.method === 'GET' && req.query?.cron === 'acessos') {
    const seg = process.env.CRON_SECRET;
    const ok = seg ? req.headers.authorization === `Bearer ${seg}` : /vercel-cron/i.test(req.headers['user-agent'] || '');
    if (!ok) return res.status(401).json({ ok: false });
    return res.status(200).json(await verificarAcessos());
  }
  if (req.method !== 'POST') return res.status(405).json({ ok: false, erro: 'use POST' });
  const b = await lerCorpo(req);
  // ações que mudam empresa/usuário apagam o cache da lista de Empresas do painel
  if (MUDA_EMPRESAS.has(b.acao) && !(b.acao === 'usuarios' && (b.op || 'listar') === 'listar')) await limparCacheEmpresas();
  try {
    switch (b.acao) {
      case 'entrar': return res.status(200).json(await login(b.email, b.senha));
      case 'link': {
        const l = await lerLink(b.token);
        if (l && l.tipo === 'teste') return res.status(200).json({ ok: true, email: l.email, tipo: 'teste', dados: await dadosDoTeste(l.email) });
        return res.status(200).json(l ? { ok: true, email: l.email, nome: l.nome, celular: l.celular, tipo: l.tipo } : { ok: false, erro: 'Este link expirou ou já foi usado. Peça um novo.' });
      }
      case 'definir-senha': return res.status(200).json(await definirSenha(b.token, b.senha, b.celular));
      case 'teste-pedir': return res.status(200).json(await pedirTeste(b.email));
      case 'cadastro': return res.status(200).json(await cadastroDireto(b, String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()));
      case 'checar-email-lp': return res.status(200).json(await checarEmailLP(b, String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()));   // LP: e-mail já usado, avisa na hora
      case 'cadastro-lp': return res.status(200).json(await cadastroLP(b, String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()));   // LP sem login: sem senha, link por e-mail
      case 'teste-criar': return res.status(200).json(await criarTeste(b.token, b));
      case 'esqueci': return res.status(200).json(await esqueciSenha(b.email));
      case 'primeiro-acesso': return res.status(200).json(await primeiroAcesso(b.documento));
      case 'eu': {
        const s = await lerSessao(b.sessao);
        return res.status(200).json(s ? { ok: true, usuario: publico({ ...s, status: 'ativo' }) } : { ok: false, motivo: 'sessao' });
      }
      case 'meu-celular': {
        const s = await lerSessao(b.sessao);
        if (!s) return res.status(200).json({ ok: false, motivo: 'sessao', erro: 'Sua sessão expirou. Entre de novo.' });
        if (s.suporte) return res.status(200).json({ ok: false, erro: 'No modo suporte não há celular próprio para salvar.' });
        return res.status(200).json(await salvarMeuCelular(s, b.celular));
      }
      case 'empresas': return res.status(200).json(await empresas(await lerSessao(b.sessao), !!b.forcar));
      case 'atividade': return res.status(200).json(await atividadeEmpresas(await lerSessao(b.sessao), b));
      case 'requisicoes': return res.status(200).json(await requisicoes(await lerSessao(b.sessao), b));
      case 'aceite-protegida': {   // pop-up "Contratação Protegida PSA" (LP sem login, pedido do Márcio 04/12/2026)
        const s = await lerSessao(b.sessao);
        if (!s || s.suporte) return res.status(200).json({ ok: false, erro: 'Sua sessão expirou. Entre de novo.' });
        const em = new Date().toISOString();
        // (Márcio, 10/12/2026) registro completo do aceite: o texto e os termos aceitos, a curadoria, IP e navegador.
        // Fica no Redis por empresa (o último de cada usuário) e num histórico que não se sobrescreve.
        const curadoria = /^[0-9a-f-]{36}$/i.test(String(b.curadoria || '')) ? String(b.curadoria) : '';
        const reg = { em, email: s.email, doc: s.doc, origem: String(b.origem || '').slice(0, 40), curadoria,
          texto: TEXTO_ACEITE, termos: TERMOS_URL, versao: VERSAO_ACEITE,
          ip: String(req.headers['x-forwarded-for'] || '').split(',')[0].trim().slice(0, 60),
          navegador: String(req.headers['user-agent'] || '').slice(0, 300) };
        await redis().hset(`ac:aceite:${s.doc}`, s.email, JSON.stringify(reg));
        await redis().lpush('ac:aceites', JSON.stringify(reg));
        if (curadoria) { try { await redis().hset(`ac:aceite:curadoria`, curadoria, JSON.stringify(reg)); } catch (e) {} }
        // registro no HubSpot: nota no contato com data, usuário e CNPJ, e o e-mail de confirmação.
        // Roda depois da resposta (waitUntil): a pessoa não espera o HubSpot para ver a curadoria.
        waitUntil((async () => { try {
          const busca = await hs('/crm/v3/objects/contacts/search', 'POST', {
            filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: s.email }] }], properties: ['email'], limit: 1,
          });
          const cid = busca.results?.[0]?.id;
          if (cid) {
            const quando = new Date(em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
            await hs('/crm/v3/objects/notes', 'POST', {
              properties: { hs_timestamp: em, hs_note_body: `<p><b>Contratação Protegida PSA</b>: aceite na Auto Curadoria em ${quando}.</p><p>Usuário: ${s.email}<br>CNPJ: ${/^lp-/.test(s.doc) ? 'a informar (cadastro pela LP grátis)' : s.doc}${curadoria ? `<br>Curadoria: ${curadoria}` : ''}<br>IP: ${reg.ip || 'não identificado'}</p><p>"${TEXTO_ACEITE}"</p><p>Termos de uso aceitos (versão ${VERSAO_ACEITE}): <a href="${TERMOS_URL}">${TERMOS_URL}</a></p>` },
              associations: [{ to: { id: cid }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 202 }] }],
            });
            await emailDoAceite(cid);
          }
        } catch (e) { console.error('ACEITE_NOTA_FALHOU', e.message.slice(0, 200)); } })());
        // (Márcio, 10/12/2026) os nomes acabaram de aparecer para o cliente: avisa os palestrantes indicados
        if (curadoria) waitUntil((async () => {
          const r = JSON.parse((await redis().get(`autocuradoria:${curadoria}`)) || 'null');
          if (r && r.documento === s.doc) await avisarIndicados(r, r.resultado?.indicacoes || []);
        })().catch((e) => console.error('AVISO_IND_ACEITE', e.message)));
        return res.status(200).json({ ok: true, em });
      }
      case 'fluxo': {   // fluxograma da Auto Curadoria: só equipe PSA (fora do modo suporte). Fica no Redis,
        // nunca no repositório (o GitHub é público). Quem troca a versão: RESPONSAVEIS_REQ (padrão Renato).
        const s = await lerSessao(b.sessao);
        if (!s || !s.superAdmin || s.suporte) return res.status(200).json({ ok: false, erro: 'Acesso restrito.' });
        const r = redis();
        if (b.op === 'salvar') {
          const resp = String(process.env.RESPONSAVEIS_REQ || 'renato.denck@profissionaissa.com').split(',').map((x) => x.trim().toLowerCase());
          if (!resp.includes(String(s.email).toLowerCase())) return res.status(200).json({ ok: false, erro: 'Só o responsável atualiza o fluxo.' });
          const html = String(b.html || '');
          if (!/^<!DOCTYPE html>/i.test(html.trim()) || html.length > 2_000_000) return res.status(200).json({ ok: false, erro: 'Arquivo inválido: envie o HTML do fluxo.' });
          const em = new Date().toISOString();
          await r.set('ac:fluxo', JSON.stringify({ html, em, por: s.email }));
          return res.status(200).json({ ok: true, atualizadoEm: em });
        }
        const v = JSON.parse((await r.get('ac:fluxo')) || 'null');
        return res.status(200).json({ ok: true, html: v ? v.html : '', atualizadoEm: v ? v.em : null, podeAtualizar: String(process.env.RESPONSAVEIS_REQ || 'renato.denck@profissionaissa.com').split(',').map((x) => x.trim().toLowerCase()).includes(String(s.email).toLowerCase()) });
      }
      case 'ponto-resolver': return res.status(200).json(await resolverPonto(await lerSessao(b.sessao), b));
      case 'gratuitas-liberar': return res.status(200).json(await liberarGratuitas(await lerSessao(b.sessao), b));
      case 'oraculo-liberar': return res.status(200).json(await liberarOraculo(await lerSessao(b.sessao), b));
      case 'empresa-produto': return res.status(200).json(await trocarProdutoEmpresa(await lerSessao(b.sessao), b));
      case 'empresa-encerrar': return res.status(200).json(await encerrarAcessoEmpresa(await lerSessao(b.sessao), b));
      case 'avisos': return res.status(200).json(await avisosEmpresas(await lerSessao(b.sessao), !!b.marcarLidos));
      case 'donos-sincronizar': return res.status(200).json(await sincronizarDonos(await lerSessao(b.sessao), b));
      case 'empresa-dono': return res.status(200).json(await definirDonoEmpresa(await lerSessao(b.sessao), b));
      case 'eventos': {   // aba Eventos (equipe PSA, fora do modo suporte)
        const s = await lerSessao(b.sessao);
        if (!s || !ehSuper(s.realEmail || s.email) || s.suporte) return res.status(200).json({ ok: false, erro: 'Acesso restrito.' });
        return res.status(200).json({ ...(await listarEventos()), responsaveis: await responsaveisNomeados() });
      }
      case 'empresa-cadastrar': return res.status(200).json(await cadastrarEmpresaPainel(await lerSessao(b.sessao), b));
      case 'empresa-apagar': return res.status(200).json(await apagarEmpresa(await lerSessao(b.sessao), b));
      case 'empresa-usuarios': return res.status(200).json(await definirQtdUsuarios(await lerSessao(b.sessao), b));
      case 'empresa-limite-disp': return res.status(200).json(await definirLimiteDisp(await lerSessao(b.sessao), b));
      case 'gratuitas-porques': return res.status(200).json(await porquesDoCandidato(await lerSessao(b.sessao), b));
      case 'gratuitas-finalizar': return res.status(200).json(await finalizarGratuita(await lerSessao(b.sessao), b));
      case 'gratuitas-cancelar': return res.status(200).json(await cancelarGratuita(await lerSessao(b.sessao), b));
      case 'gratuitas-responder': return res.status(200).json(await responderCandidato(await lerSessao(b.sessao), b));
      case 'gratuitas-candidatos': return res.status(200).json(await candidatosDaGratuita(await lerSessao(b.sessao), b));
      case 'gratuitas-listar': return res.status(200).json(await palestrasGratuitas(await lerSessao(b.sessao)));
      case 'demanda-gratuita': return res.status(200).json(await demandaGratuita(await lerSessao(b.sessao), b));
      case 'suporte-entrar': return res.status(200).json(await entrarComoSuporte(await lerSessao(b.sessao), b));
      case 'sair': await encerrarSessao(b.sessao); return res.status(200).json({ ok: true });
      case 'usuarios': {
        const s = await lerSessao(b.sessao);
        if (!s) return res.status(200).json({ ok: false, motivo: 'sessao', erro: 'Sua sessão expirou. Entre de novo.' });
        return res.status(200).json(await gerenciar(s, b.op, b));
      }
      default: return res.status(400).json({ ok: false, erro: 'ação inválida' });
    }
  } catch (e) {
    console.error('CONTA_FALHOU', b.acao, e.message.slice(0, 300));
    return res.status(200).json({ ok: false, erro: 'Não conseguimos processar agora. Tente de novo em instantes.' });
  }
}
