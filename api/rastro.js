// Rastro da jornada (Renato, 19/11/2026): por onde a pessoa veio (UTM/onda do disparo), o que fez
// na LP e na ferramenta. Alimenta a aba "Atividade" do painel (logins e briefings começados).
//   POST {acao:'evento', vid, tipo, utm?, ref?, email?, p?, d?}  (público, vindo da LP/ferramenta)
// Redis: ac:rv:<vid> (visitante: origem, e-mail, datas), ac:rv:<vid>:ev (eventos, últimos 300),
//        ac:rastro:vids (zset por último acesso), ac:rastro:email:<email> (vid mais recente).
import { lerCorpo, cors, redis } from './_lib.js';
import { normEmail, emailValido } from './_auth.js';

const TIPOS = new Set(['lp_visita', 'lp_cta', 'lp_rolou', 'lp_tempo', 'visita', 'cadastro', 'login', 'curadoria_iniciada', 'curadoria_enviada',
  'curadoria_pronta', 'disponibilidade', 'cotacao', 'assinar', 'chat_pulou_pro_form',
  'lp_conversa', 'lp_conversa_fim', 'aceite_protegida', 'lp_audio', 'lp_pergunta',   // LP sem login (gratis.html)
  'chat_pergunta', 'escolher', 'nova_apos_nao_encontrado', 'lp_video_abertura']);   // pergunta feita (d = campo): mede onde a conversa para
const kV = (v) => `ac:rv:${v}`;
const kEv = (v) => `ac:rv:${v}:ev`;
const corta = (x, n = 120) => String(x ?? '').slice(0, n);
const TTL = 60 * 60 * 24 * 400;   // ~13 meses

async function evento(b, req) {
  const vid = String(b.vid || '');
  // (QA 3, 08/12/2026) eventos da LP grátis e da Mesa (lp_confirmou, lp_previa, lp_mesa, mesa_trocar...) eram descartados:
  // aceita qualquer lp_*/mesa_* de nome curto, além da lista
  if (!/^[a-z0-9]{8,40}$/i.test(vid) || !(TIPOS.has(b.tipo) || /^(lp|mesa)_[a-z_]{2,30}$/.test(String(b.tipo || '')) || b.tipo === 'cnpj_informado')) return { ok: false };
  const r = redis();
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const k = `ac:tent:rastro:${ip || vid}`;
  const n = await r.incr(k); if (n === 1) await r.expire(k, 60);
  if (n > 120) return { ok: false };   // trava de abuso: 120 eventos/min por IP
  const agora = Date.now();
  const v = JSON.parse((await r.get(kV(vid))) || 'null') || { vid, primeiro: agora, origem: null, n: 0 };
  const utm = {};
  for (const [kk, vv] of Object.entries(b.utm || {})) if (/^utm_[a-z]+$/.test(kk) && vv) utm[kk] = corta(vv, 80);
  // primeira origem com UTM vale como origem (a pessoa pode voltar depois direto)
  if (!v.origem && (Object.keys(utm).length || b.ref)) v.origem = { ...utm, ref: corta(b.ref, 160) };
  if (Object.keys(utm).length && !v.origem?.utm_source) v.origem = { ...utm, ref: corta(b.ref, 160) };
  if (Object.keys(utm).length) v.ultimaUtm = utm;
  const email = normEmail(b.email);
  if (email && emailValido(email)) { v.email = email; await r.set(`ac:rastro:email:${email}`, vid, 'EX', TTL); }
  // (QA 3) a visita da LP grátis também manda lp_visita: só conta como Essencial quando é a LP da Essencial
  if (b.produto === 'essencial' || b.lp === 'essencial' || (b.tipo === 'lp_visita' && b.lp !== 'gratis')) v.essencial = true;
  v.ultimo = agora; v.n = (v.n || 0) + 1;
  const ev = { t: agora, tipo: b.tipo };
  if (b.p) ev.p = corta(b.p, 80);
  if (b.d) ev.d = corta(b.d, 160);
  if (b.lp) ev.lp = corta(b.lp, 20);   // de qual LP veio (gratis / essencial): aba Melhorias
  if (Object.keys(utm).length) ev.utm = utm;
  await r.multi()
    .set(kV(vid), JSON.stringify(v), 'EX', TTL)
    .lpush(kEv(vid), JSON.stringify(ev)).ltrim(kEv(vid), 0, 299).expire(kEv(vid), TTL)
    .zadd('ac:rastro:vids', agora, vid)
    .exec();
  return { ok: true };
}

export default async function handler(req, res) {
  if (cors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ ok: false });
  let b = await lerCorpo(req).catch(() => ({}));
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  try {
    if (b.acao === 'evento') return res.status(200).json(await evento(b, req));
    return res.status(400).json({ ok: false });
  } catch (e) {
    console.error('RASTRO_FALHOU', e.message);
    return res.status(200).json({ ok: false, erro: 'Não conseguimos agora.' });
  }
}
