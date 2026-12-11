import { redis, hs, ownersToken } from './_lib.js';

/* ── Avisos ao proprietário + painel de eventos (Renato, 11/12/2026) ─────────────────────
 * Seis eventos das empresas da Auto Curadoria:
 *   fora_faixa       cliente pediu cotação de um palestrante acima da faixa (Essencial)
 *   disp_pedido      pedido de disponibilidade (cliente ou equipe PSA em nome dele)
 *   disp_retorno     palestrante respondeu a disponibilidade
 *   curadoria_nova   curadoria nova
 *   quero_contratar  cliente escolheu palestrante ("Quero contratar")
 *   fechamento       cliente finalizou a demanda depois de escolher palestrante(s)
 *
 * Cada evento vai para a lista `ac:painel:eventos` (aba Eventos, todo mundo da equipe vê tudo)
 * e, se a empresa tem proprietário no painel (ac:painel:donos), vira e-mail para ele: grava no
 * NEGÓCIO DA CURADORIA `ac_aviso_titulo`, `ac_aviso_texto`, `ac_aviso_proprietario` (usuário do
 * HubSpot) e `ac_aviso_em`; o fluxo 1939797412 (ramo "Aviso ao proprietário", reinscrição por
 * ac_aviso_em) manda a notificação interna para o usuário em ac_aviso_proprietario.
 * Nunca lança: aviso falhando não pode travar a ação do cliente. */
export const K_EVENTOS = 'ac:painel:eventos';
const K_DONOS = 'ac:painel:donos';
const APP_URL = process.env.APP_URL || 'https://lps.profissionaissa.com/auto-curadoria-briefing';
const HS_DEAL = 'https://app.hubspot.com/contacts/49656171/record/0-3/';
export const TIPOS_EVENTO = {
  fora_faixa: 'Fora da faixa',
  disp_pedido: 'Pedido de disponibilidade',
  disp_retorno: 'Retorno de disponibilidade',
  curadoria_nova: 'Nova curadoria',
  quero_contratar: 'Quero contratar',
  fechamento: 'Fechamento',
};

async function donoDaEmpresa(reg) {
  try {
    const chaves = [reg.assinaturaDealId, reg.documento].map((v) => String(v || '')).filter(Boolean);
    for (const k of chaves) { const d = await redis().hget(K_DONOS, k); if (d) return d; }
  } catch (e) {}
  return '';
}

// e-mail da equipe -> id do usuário no HubSpot (cache de 1 dia)
async function ownerIdDoEmail(email) {
  const k = `ac:owner-id:${email}`;
  try { const c = await redis().get(k); if (c) return c === '-' ? '' : c; } catch (e) {}
  let id = '';
  try {
    const r = await hs(`/crm/v3/owners/?email=${encodeURIComponent(email)}&limit=1`, 'GET', undefined, await ownersToken());
    id = String(r.results?.[0]?.id || '');
  } catch (e) { console.error('OWNER_ID_FALHOU', email, String(e.message || e).slice(0, 160)); return ''; }
  try { await redis().set(k, id || '-', 'EX', 60 * 60 * 24); } catch (e) {}
  return id;
}

const nomeEmpresa = (reg) => String(reg.briefing?.empresa || reg.empresa || reg.usuario?.nome || reg.briefing?.nome || 'Empresa sem nome').trim();
const tema = (reg) => [reg.briefing?.macroTema, reg.briefing?.microTema].filter(Boolean).join(' · ').replace(/^\d+\.\s*/, '');

function montar(tipo, reg, d) {
  const emp = nomeEmpresa(reg);
  const nomes = (d.palestrantes || []).join(', ');
  const titulos = {
    fora_faixa: `Fora da faixa: ${emp} pediu cotação de ${nomes}`,
    disp_pedido: `Pedido de disponibilidade: ${emp} · ${nomes}`,
    disp_retorno: `Retorno de disponibilidade: ${d.resumo || nomes} · ${emp}`,
    curadoria_nova: `Nova curadoria: ${emp}${tema(reg) ? ` · ${tema(reg)}` : ''}`,
    quero_contratar: `Quero contratar: ${emp} escolheu ${nomes}`,
    fechamento: `Fechamento: ${emp} finalizou a demanda${nomes ? ` com ${nomes}` : ''}`,
  };
  return titulos[tipo] || `${TIPOS_EVENTO[tipo] || tipo}: ${emp}`;
}

/**
 * registrarEvento('disp_pedido', reg, { palestrantes, quem, curadoriaId, detalhe })
 * reg = registro da curadoria no Redis (precisa de hubspot.negocioId para o e-mail).
 */
export async function registrarEvento(tipo, reg = {}, d = {}) {
  try {
    if (!TIPOS_EVENTO[tipo]) return;
    const curadoriaId = d.curadoriaId || reg.id || '';
    const dealId = String(reg.hubspot?.negocioId || '');
    const dono = await donoDaEmpresa(reg);
    const titulo = montar(tipo, reg, d).slice(0, 250);
    const ev = {
      id: Math.random().toString(36).slice(2, 10), em: new Date().toISOString(), tipo, titulo,
      empresa: nomeEmpresa(reg), doc: reg.documento || '', dono, dealId, curadoriaId,
      palestrantes: (d.palestrantes || []).slice(0, 10), quem: d.quem || '', detalhe: String(d.detalhe || '').slice(0, 500),
      produto: reg.briefing?.produto || '', origem: reg.origem || '',
    };
    await redis().lpush(K_EVENTOS, JSON.stringify(ev));
    await redis().ltrim(K_EVENTOS, 0, 2999);
    console.log('EVENTO_AC', tipo, ev.empresa, dono || '(sem proprietário)', dealId);
    if (!dono || !dealId) return;
    const ownerId = await ownerIdDoEmail(dono);
    if (!ownerId) return;
    const texto = [
      titulo,
      ev.detalhe,
      ev.quem ? `Quem: ${ev.quem}` : '',
      reg.briefing?.data ? `Data do evento: ${reg.briefing.data.split('-').reverse().join('/')}` : (reg.briefing?.periodo ? `Período: ${reg.briefing.periodo}` : ''),
      curadoriaId ? `Curadoria: ${APP_URL}?id=${curadoriaId}` : '',
      `Negócio no HubSpot: ${HS_DEAL}${dealId}`,
      `Painel de eventos: ${APP_URL} (aba Eventos)`,
    ].filter(Boolean).join('\n');
    await hs(`/crm/v3/objects/deals/${dealId}`, 'PATCH', { properties: {
      ac_aviso_titulo: titulo, ac_aviso_texto: texto.slice(0, 4000), ac_aviso_proprietario: ownerId, ac_aviso_em: new Date().toISOString(),
    } });
  } catch (e) { console.error('EVENTO_AC_FALHOU', tipo, String(e.message || e).slice(0, 200)); }
}

// Histórico (Renato, 11/12/2026: "tem que aparecer de todas as empresas"): o que aconteceu ANTES
// da lista ao vivo existir sai dos registros de curadoria do Redis (90 dias): criação e as ações
// gravadas em reg.acoes. Retorno de disponibilidade e fechamento antigos não têm data guardada,
// então só entram a partir de agora. Cache de 5 min (varre todas as curadorias).
const INICIO_AO_VIVO = Date.parse('2026-12-11T15:00:00Z');
const RE_CUR = /^autocuradoria:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const K_HIST = 'ac:painel:eventos:hist';
const ACAO_TIPO = { disponibilidade: 'disp_pedido', cotacao: 'fora_faixa', escolher: 'quero_contratar' };
async function historico() {
  const r = redis();
  try { const c = await r.get(K_HIST); if (c) return JSON.parse(c); } catch (e) {}
  const donos = (await r.hgetall(K_DONOS).catch(() => null)) || {};
  const chaves = []; let cursor = '0';
  do { const [c, ks] = await r.scan(cursor, 'MATCH', 'autocuradoria:*', 'COUNT', 1000); cursor = c; for (const k of ks) if (RE_CUR.test(k)) chaves.push(k); } while (cursor !== '0');
  const out = [];
  for (let i = 0; i < chaves.length; i += 200) {
    const vals = await r.mget(...chaves.slice(i, i + 200));
    for (const v of vals) {
      let reg; try { reg = JSON.parse(v || 'null'); } catch (e) { continue; }
      if (!reg || !reg.id) continue;
      const base = {
        empresa: nomeEmpresa(reg), doc: reg.documento || '', dono: donos[String(reg.assinaturaDealId || '')] || donos[String(reg.documento || '')] || '',
        dealId: String(reg.hubspot?.negocioId || ''), curadoriaId: reg.id, produto: reg.briefing?.produto || '', origem: reg.origem || '', historico: true,
      };
      const ev = (tipo, em, d = {}) => {
        const t = Date.parse(em || ''); if (!t || t >= INICIO_AO_VIVO) return;
        out.push({ ...base, id: `h-${reg.id.slice(0, 8)}-${tipo}-${t}`, em: new Date(t).toISOString(), tipo, titulo: montar(tipo, reg, d).slice(0, 250), palestrantes: (d.palestrantes || []).slice(0, 10), quem: d.quem || '', detalhe: d.detalhe || '' });
      };
      ev('curadoria_nova', reg.criadoEm, { quem: reg.usuario?.email || '' });
      for (const a of reg.acoes || []) {
        const tipo = ACAO_TIPO[a.acao]; if (!tipo) continue;
        const pal = a.palestrantes || (a.palestrante ? [a.palestrante] : []);
        ev(tipo, a.em, { palestrantes: pal, quem: a.pelaPSA ? `${a.pelaPSA} (equipe PSA)` : (reg.usuario?.email || ''), detalhe: a.datas ? `Datas: ${a.datas}` : '' });
      }
    }
  }
  out.sort((a, b) => (a.em < b.em ? 1 : -1));
  try { await r.set(K_HIST, JSON.stringify(out), 'EX', 300); } catch (e) {}
  return out;
}

// lista para o painel (equipe PSA): ao vivo + histórico de todas as empresas; filtros no navegador
export async function listarEventos(limite = 3000) {
  const vivo = ((await redis().lrange(K_EVENTOS, 0, Math.min(limite, 3000) - 1)) || [])
    .map((v) => { try { return JSON.parse(v); } catch (e) { return null; } }).filter(Boolean);
  let hist = [];
  try { hist = await historico(); } catch (e) { console.error('HISTORICO_EVENTOS_FALHOU', e.message); }
  const eventos = [...vivo, ...hist].sort((a, b) => (a.em < b.em ? 1 : -1));
  return { ok: true, eventos, tipos: TIPOS_EVENTO };
}
