import { lerCorpo, cors } from './_lib.js';
import { criarPreviaCuradoria } from './_previa.js';

// LP grátis: cria a prévia dos nomes antes do cadastro (lógica em _previa.js).
export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ erro: 'use POST' });
  try {
    const b = await lerCorpo(req);
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'sem-ip';
    const r = await criarPreviaCuradoria(b, ip);
    if (!r.ok) return res.status(r.status || 500).json({ erro: r.erro });
    return res.status(200).json({ id: r.id });
  } catch (e) {
    console.error('PREVIA_FALHOU', e.message);
    return res.status(500).json({ erro: 'Não consegui começar a sua curadoria agora. Tente de novo em instantes.' });
  }
}
