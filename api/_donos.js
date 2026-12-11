// Proprietário da empresa = proprietário da EMPRESA no HubSpot (Márcio, 11/12/2026: "tem que ser o mesmo
// na ferramenta e no HubSpot"). A empresa é a associada ao negócio da assinatura (associação primária,
// tipo 5). A ferramenta lê o dono de lá ao montar a lista de empresas e, quando alguém troca no painel,
// grava lá também. O hash ac:painel:donos continua sendo a cópia que o resto da ferramenta lê (Eventos,
// e-mail ao proprietário), espelhando o HubSpot.
import { redis, hs, ownersToken } from './_lib.js';

export const KATY_OWNER_ID = '80454582';        // Katyeli Ceroni Madril: dona das empresas sem farmer
export const MARIA_OWNER_ID = '89632472';       // Maria Eduarda Porto Guimaraes
const K_OWNERS = 'ac:owners:mapa';

// todos os usuários do HubSpot: id -> { email, nome } (cache de 6 h)
export async function mapaOwners(forcar = false) {
  if (!forcar) { try { const c = await redis().get(K_OWNERS); if (c) return JSON.parse(c); } catch (e) {} }
  const mapa = {};
  let after = '';
  const tok = await ownersToken();
  for (let i = 0; i < 10; i++) {
    const r = await hs(`/crm/v3/owners/?limit=500${after ? `&after=${after}` : ''}`, 'GET', undefined, tok);
    for (const o of r.results || []) {
      if (!o.email) continue;
      mapa[String(o.id)] = { email: String(o.email).toLowerCase(), nome: [o.firstName, o.lastName].filter(Boolean).join(' ') || o.email, ativo: !o.archived };
    }
    after = r.paging?.next?.after || '';
    if (!after) break;
  }
  try { await redis().set(K_OWNERS, JSON.stringify(mapa), 'EX', 60 * 60 * 6); } catch (e) {}
  return mapa;
}
export async function ownerIdPorEmail(email) {
  const em = String(email || '').toLowerCase();
  const m = await mapaOwners();
  let id = Object.keys(m).find((k) => m[k].email === em);
  if (!id) { const m2 = await mapaOwners(true); id = Object.keys(m2).find((k) => m2[k].email === em); }
  return id || '';
}

// negócio da assinatura -> empresa do HubSpot (a primária; senão a primeira)
export async function empresasDosNegocios(dealIds) {
  const ids = [...new Set(dealIds.filter(Boolean).map(String))];
  const out = {};
  for (let i = 0; i < ids.length; i += 100) {
    const r = await hs('/crm/v4/associations/deals/companies/batch/read', 'POST', { inputs: ids.slice(i, i + 100).map((id) => ({ id })) });
    for (const x of r.results || []) {
      const tos = x.to || [];
      const prim = tos.find((t) => (t.associationTypes || []).some((a) => a.typeId === 5)) || tos[0];
      if (prim) out[String(x.from?.id)] = String(prim.toObjectId);
    }
  }
  return out;
}

// { dealId: { empresaId, empresaNome, ownerId, email, nome } }
export async function donosHubSpot(dealIds) {
  const emp = await empresasDosNegocios(dealIds);
  const cids = [...new Set(Object.values(emp))];
  const props = {};
  for (let i = 0; i < cids.length; i += 100) {
    const r = await hs('/crm/v3/objects/companies/batch/read', 'POST', { properties: ['name', 'hubspot_owner_id'], inputs: cids.slice(i, i + 100).map((id) => ({ id })) });
    for (const c of r.results || []) props[String(c.id)] = c.properties || {};
  }
  const owners = await mapaOwners();
  const out = {};
  for (const [dealId, cid] of Object.entries(emp)) {
    const p = props[cid] || {};
    const oid = String(p.hubspot_owner_id || '');
    out[dealId] = { empresaId: cid, empresaNome: p.name || '', ownerId: oid, email: owners[oid]?.email || '', nome: owners[oid]?.nome || '' };
  }
  return out;
}

// grava o dono na empresa do HubSpot do negócio. Devolve { ok, empresaId } ou { ok:false, erro }
export async function gravarDonoHubSpot(dealId, email) {
  if (!dealId) return { ok: false, erro: 'Empresa sem negócio no HubSpot.' };
  const cid = (await empresasDosNegocios([dealId]))[String(dealId)];
  if (!cid) return { ok: false, erro: 'O negócio da assinatura não tem empresa associada no HubSpot.' };
  const oid = email ? await ownerIdPorEmail(email) : '';
  if (email && !oid) return { ok: false, erro: 'Essa pessoa não é usuária do HubSpot.' };
  await hs(`/crm/v3/objects/companies/${cid}`, 'PATCH', { properties: { hubspot_owner_id: oid } });
  return { ok: true, empresaId: cid };
}
