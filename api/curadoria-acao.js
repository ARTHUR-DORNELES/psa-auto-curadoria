import { acaoCuradoria, lerCorpo, cors, redis, chave, moverFechamentoParaB2B } from './_lib.js';
import { registrarEvento } from './_eventos.js';
import { lerSessao } from './_auth.js';

// Ação sobre UMA curadoria da lista:
//   - acao 'finalizar' -> move o negócio para "Curadorias finalizadas" (continua na lista, com selo)
//   - acao 'arquivar'  -> move para "Negócio perdido" (some da lista; reversível no HubSpot)
// Exige sessão; admin age em qualquer curadoria da empresa, usuário só nas dele.
export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ ok: false, erro: 'use POST' });

  const { sessao, id, acao } = await lerCorpo(req);
  const uuid = String(id || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(uuid)) return res.status(400).json({ ok: false, erro: 'id inválido' });

  try {
    const sess = await lerSessao(sessao);
    if (!sess) return res.status(401).json({ ok: false, erro: 'Sua sessão expirou. Entre de novo.' });
    const r = await acaoCuradoria(sess, uuid, String(acao || '').trim());
    // fechamento (Renato, 11/12/2026): finalizou a demanda DEPOIS de escolher palestrante(s)
    if (r.ok && String(acao).trim() === 'arquivar') {   // cliente cancelou a curadoria
      try { const reg = JSON.parse((await redis().get(chave(uuid))) || 'null'); if (reg) await registrarEvento('cancelada', { ...reg, id: uuid }, { quem: sess.suporte ? `equipe PSA (${sess.realEmail})` : sess.email }); }
      catch (e) { console.error('evento de cancelamento falhou:', e.message); }
    }
    if (r.ok && String(acao).trim() === 'finalizar') {
      try {
        const reg = JSON.parse((await redis().get(chave(uuid))) || 'null');
        const escolhidos = Object.keys(reg?.escolhidos || {});
        if (reg && escolhidos.length) {
          await registrarEvento('fechamento', { ...reg, id: uuid }, { palestrantes: escolhidos, quem: sess.suporte ? `equipe PSA (${sess.realEmail})` : sess.email });
          // o negócio vai para o Funil de Vendas B2B (Negociação avançada) e mantém o proprietário do
          // negócio da curadoria (hoje a Katy, ac:donos). Não usa o dono da empresa (Renato, 11/12/2026).
          await moverFechamentoParaB2B(reg.hubspot?.negocioId);
        }
      } catch (e) { console.error('evento de fechamento falhou:', e.message); }
    }
    return res.status(r.ok ? 200 : 400).json(r);
  } catch (e) {
    console.error('CURADORIA_ACAO_FALHOU', e.message);
    return res.status(200).json({ ok: false, erro: 'Não conseguimos processar agora. Tente de novo.' });
  }
}
