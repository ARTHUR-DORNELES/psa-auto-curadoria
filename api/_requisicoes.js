// Requisições (Renato, 04/12/2026): a equipe PSA escreve demandas para o Renato trabalhar na
// ferramenta. Só equipe (ehSuper), nunca cliente nem modo suporte. Quem finaliza: RESPONSAVEIS_REQ
// (padrão: Renato). Ao finalizar, a tela abre o WhatsApp Web com o texto pronto para o grupo.
// Redis: hash `ac:req` id -> JSON.
import crypto from 'node:crypto';
import { redis } from './_lib.js';
import { ehSuper } from './_auth.js';

const K = 'ac:req';
// prints colados no formulário: JPEG já reduzido no navegador, até 4 por requisição
const kImg = (id, i) => `ac:req:img:${id}:${i}`;
const MAX_IMG = 4, MAX_IMG_CHARS = 1_400_000;
const norm = (e) => String(e || '').trim().toLowerCase();
const RESP = String(process.env.RESPONSAVEIS_REQ || 'renato.denck@profissionaissa.com').split(',').map(norm).filter(Boolean);
export const TIPOS_REQ = ['Bug / erro', 'Ajuste', 'Nova funcionalidade', 'Dúvida'];
export const PRIORIDADES_REQ = ['Baixa', 'Média', 'Alta', 'Urgente'];
const STATUS = ['aberta', 'andamento', 'finalizada'];
const corta = (x, n) => String(x ?? '').trim().slice(0, n);
const equipe = (s) => !!s && !s.suporte && ehSuper(s.realEmail || s.email);
const quem = (s) => ({ email: norm(s.realEmail || s.email), nome: s.realNome || s.nome || '' });

async function todas() {
  const h = (await redis().hgetall(K)) || {};
  return Object.values(h).map((v) => { try { return JSON.parse(v); } catch (e) { return null; } }).filter(Boolean)
    .sort((a, b) => String(b.criadaEm).localeCompare(String(a.criadaEm)));
}

export async function requisicoes(sess, b = {}) {
  if (!equipe(sess)) return { ok: false, erro: 'Acesso restrito.' };
  const eu = quem(sess);
  const podeFinalizar = RESP.includes(eu.email);
  const op = b.op || 'listar';

  if (op === 'criar') {
    const titulo = corta(b.titulo, 140), descricao = corta(b.descricao, 4000);
    if (titulo.length < 3) return { ok: false, erro: 'Dê um título para a requisição.' };
    if (descricao.length < 5) return { ok: false, erro: 'Descreva o que precisa.' };
    const r = {
      id: crypto.randomBytes(5).toString('hex'), titulo, descricao,
      tipo: TIPOS_REQ.includes(b.tipo) ? b.tipo : 'Ajuste',
      prioridade: PRIORIDADES_REQ.includes(b.prioridade) ? b.prioridade : 'Média',
      prazo: /^\d{4}-\d{2}-\d{2}$/.test(String(b.prazo || '')) ? b.prazo : '',
      link: /^https?:\/\//i.test(String(b.link || '').trim()) ? corta(b.link, 500) : '',
      autor: eu, criadaEm: new Date().toISOString(), status: 'aberta',
    };
    const imgs = (Array.isArray(b.imagens) ? b.imagens : []).filter((x) => /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(String(x)) && String(x).length <= MAX_IMG_CHARS).slice(0, MAX_IMG);
    for (let i = 0; i < imgs.length; i++) await redis().set(kImg(r.id, i), imgs[i]);
    r.imagens = imgs.length;
    await redis().hset(K, r.id, JSON.stringify(r));
    console.log('REQ_NOVA', r.id, eu.email, titulo);
    return { ok: true, requisicao: r };
  }

  if (op === 'imagem') {
    const i = Number(b.i);
    if (!/^[0-9a-f]{10}$/.test(String(b.id || '')) || !(i >= 0 && i < MAX_IMG)) return { ok: false, erro: 'Imagem inválida.' };
    const img = await redis().get(kImg(b.id, i));
    return img ? { ok: true, imagem: img } : { ok: false, erro: 'Imagem não encontrada.' };
  }

  if (op === 'status' || op === 'finalizar' || op === 'apagar') {
    const id = String(b.id || '');
    const v = await redis().hget(K, id);
    if (!v) return { ok: false, erro: 'Requisição não encontrada.' };
    const r = JSON.parse(v);
    if (op === 'apagar') {
      // só quem escreveu (e enquanto aberta) ou o responsável
      if (!podeFinalizar && !(r.autor?.email === eu.email && r.status === 'aberta')) return { ok: false, erro: 'Só quem escreveu pode apagar, e só enquanto está aberta.' };
      await redis().hdel(K, id);
      for (let i = 0; i < (r.imagens || 0); i++) await redis().del(kImg(id, i));
      return { ok: true };
    }
    if (!podeFinalizar) return { ok: false, erro: 'Só o responsável muda o status.' };
    if (op === 'finalizar') {
      r.status = 'finalizada'; r.finalizadaEm = new Date().toISOString(); r.finalizadaPor = eu;
      r.resposta = corta(b.resposta, 2000);
    } else {
      if (!STATUS.includes(b.status) || b.status === 'finalizada') return { ok: false, erro: 'Status inválido.' };
      r.status = b.status; delete r.finalizadaEm; delete r.resposta;
    }
    await redis().hset(K, id, JSON.stringify(r));
    return { ok: true, requisicao: r };
  }

  const lista = await todas();
  return { ok: true, requisicoes: lista, podeFinalizar, tipos: TIPOS_REQ, prioridades: PRIORIDADES_REQ, abertas: lista.filter((r) => r.status !== 'finalizada').length };
}
