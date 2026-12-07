import { lerCorpo, cors } from './_lib.js';
import { lerSessao } from './_auth.js';
import { melhorias } from './_melhorias.js';

// Aba Melhorias do painel (só equipe PSA): a IA propõe, a equipe aprova. Rota própria porque a
// análise pode levar alguns minutos (maxDuration 300 no vercel.json).
//   {sessao, op: listar | analisar {dias} | aprovar | recusar {motivo} | aplicar | desfazer | editar {regra, proposta}, id}
export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ ok: false, erro: 'use POST' });
  const b = await lerCorpo(req);
  try {
    return res.status(200).json(await melhorias(await lerSessao(b.sessao), b));
  } catch (e) {
    console.error('MELHORIAS_FALHOU', b.op, e.message.slice(0, 300));
    return res.status(200).json({ ok: false, erro: 'Não conseguimos agora. Tente de novo em instantes.' });
  }
}
