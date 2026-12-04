// Botão de WhatsApp dinâmico (Renato, 04/12/2026): /api/whats?id=<curadoria> redireciona para o
// WhatsApp da dona do negócio; sem id, reveza entre Katyeli e Maria Eduarda. Ver whatsDaDona.
import { whatsDaDona, linkWhats, WHATS_PSA_FIXO } from './_lib.js';

export default async function handler(req, res) {
  const id = String(req.query?.id || '').trim();
  let fone = WHATS_PSA_FIXO;
  try { fone = (await whatsDaDona(/^[0-9a-f-]{36}$/i.test(id) ? id : '')).fone; }
  catch (e) { console.error('whats falhou:', e.message); }
  res.setHeader('Cache-Control', 'no-store');
  res.writeHead(302, { Location: linkWhats(fone) });
  res.end();
}
