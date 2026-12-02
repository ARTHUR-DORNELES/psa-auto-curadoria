// Atividade das empresas (Renato, 02/12/2026): substitui o "Relatório Essencial". Mostra o que cada
// empresa fez no período (curadorias, pedidos de disponibilidade, acessos, usuários) e os PONTOS
// para a equipe atuar (Katyeli e Maria Eduarda), por exemplo "recebeu os nomes e não pediu
// disponibilidade". Objetivo: ajudar o cliente a criar demanda pela ferramenta.
//
// Só lê o Redis (nada de HubSpot por empresa): registros das curadorias (autocuradoria:<uuid>),
// usuários (ac:org:<doc>:usuarios), rastro da jornada (ac:rastro:email:<email> -> ac:rv:<vid>:ev)
// e a lista de Empresas em cache (nome, produto, proprietária, assinatura).
// Ponto marcado como resolvido: hash ac:painel:pontos, campo "<doc>|<id do ponto>" -> {quem, em}.
import { redis, normalizaDocumento } from './_lib.js';
import { ehSuper, empresas, listarUsuarios, RESPONSAVEIS, normEmail } from './_auth.js';

const K_PONTOS = 'ac:painel:pontos';
const DIA = 864e5;
const RE_CURADORIA = /^autocuradoria:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ehEquipe = (email) => /@profissionaissa\.com(\.br)?$/i.test(String(email || ''));
const dataBR = (t) => { try { return new Date(t).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', timeZone: 'America/Sao_Paulo' }); } catch (e) { return ''; } };
const diasDesde = (t) => Math.floor((Date.now() - t) / DIA);
const ms = (iso) => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? t : 0; };

// Limites dos pontos (dias). Fixos por ora; se a equipe quiser ajustar, vira configuração no painel.
const REGRA = {
  semCuradoriaDias: 1,      // criou o acesso e não montou nenhuma curadoria
  semAndamentoDias: 2,      // recebeu os nomes e não pediu disponibilidade
  janelaCuradoriaDias: 45,  // curadoria mais velha que isso não vira ponto
  conviteDias: 2,           // convite não ativado
  sumiuDias: 14,            // sem entrar
  vencendoDias: 15,         // acesso termina em breve
  briefingDias: 14,         // começou briefing e não enviou (janela)
  semNomesMin: 20,          // briefing enviado e sem nomes na tela depois disso
};

async function todasCuradorias() {
  const r = redis(); const chaves = [];
  let cursor = '0';
  do {
    const [c, ks] = await r.scan(cursor, 'MATCH', 'autocuradoria:*', 'COUNT', 1000);
    cursor = c; for (const k of ks) if (RE_CURADORIA.test(k)) chaves.push(k);
  } while (cursor !== '0');
  const out = [];
  for (let i = 0; i < chaves.length; i += 200) {
    const vals = await r.mget(...chaves.slice(i, i + 200));
    for (const v of vals) {
      if (!v) continue;
      try {
        const reg = JSON.parse(v);
        if (!reg.documento) continue;
        const b = reg.briefing || {};
        out.push({
          id: reg.id, doc: String(reg.documento), criadoEm: ms(reg.criadoEm),
          autor: reg.usuario || null,
          tema: String(b.macroTema || '').replace(/^\d+\.\s*/, ''),
          rotulo: [String(b.empresaPalestra || b.empresa || '').trim(), b.data ? `evento ${String(b.data).split('-').reverse().join('/')}` : 'evento a definir'].filter(Boolean).join(' · '),
          nomes: (reg.resultado?.indicacoes || []).length,
          incompleto: !!reg.resultado?.incompleto,
          refacoes: reg.refacoes || 0, refeitoEm: ms(reg.refeitoEm),
          acoes: (reg.acoes || []).map((a) => ({ acao: a.acao, em: ms(a.em), palestrantes: a.palestrantes || (a.palestrante ? [a.palestrante] : []) })),
          negocioId: reg.hubspot?.negocioId || '',
          nomesDoCliente: !!reg.nomesDoCliente,
          dataEvento: /^\d{4}-\d{2}-\d{2}$/.test(String(b.data || '')) ? Date.parse(`${b.data}T23:59:59-03:00`) : 0,
        });
      } catch (e) {}
    }
  }
  return out;
}

// eventos do rastro (login, começou/enviou briefing) de cada e-mail, pelo visitante mais recente
async function rastroPorEmail(emails) {
  const r = redis(); const out = new Map();
  if (!emails.length) return out;
  const vids = await r.mget(...emails.map((e) => `ac:rastro:email:${e}`));
  const p = r.pipeline();
  const com = emails.map((e, i) => [e, vids[i]]).filter(([, v]) => v);
  com.forEach(([, v]) => p.lrange(`ac:rv:${v}:ev`, 0, 299));
  const res = com.length ? await p.exec() : [];
  com.forEach(([e], i) => {
    const evs = (res[i]?.[1] || []).map((x) => { try { return JSON.parse(x); } catch (er) { return null; } }).filter(Boolean);
    out.set(e, evs);
  });
  return out;
}

const ROT_ACAO = {
  disponibilidade: 'Pediu disponibilidade', cotacao: 'Pediu cotação acima do teto', curador: 'Pediu para falar com um curador',
  viabilidade: 'Pediu viabilidade de data', orcamento: 'Pediu orçamento',
};

export async function atividadeEmpresas(sess, b = {}) {
  if (!sess || !ehSuper(sess.realEmail || sess.email) || sess.suporte) return { ok: false, erro: 'Acesso restrito.' };
  const agora = Date.now();
  let de = Number(b.de) > 0 ? Number(b.de) : agora - 7 * DIA;
  let ate = Number(b.ate) > 0 ? Math.min(Number(b.ate), agora) : agora;
  if (de > ate) [de, ate] = [ate, de];
  const noPeriodo = (t) => t >= de && t <= ate;

  const [lista, curadorias, resolvidosH] = await Promise.all([
    empresas(sess).catch(() => ({ empresas: [] })),
    todasCuradorias(),
    redis().hgetall(K_PONTOS).catch(() => ({})),
  ]);
  const resolvidos = resolvidosH || {};
  // empresa sem documento = assinatura paga em que ninguém criou o acesso ainda (chave = negócio)
  const emps = (lista.empresas || []).filter((e) => e.doc || e.dealId);
  const curPorDoc = new Map();
  for (const c of curadorias) { if (!curPorDoc.has(c.doc)) curPorDoc.set(c.doc, []); curPorDoc.get(c.doc).push(c); }

  // usuários de cada empresa + rastro deles (um pipeline só)
  const usuariosPorDoc = new Map();
  await Promise.all(emps.filter((e) => e.doc).map(async (e) => usuariosPorDoc.set(e.doc, await listarUsuarios(e.doc).catch(() => []))));
  const emails = [...new Set([...usuariosPorDoc.values()].flat().map((u) => normEmail(u.email)).filter((e) => e && !ehEquipe(e)))];
  const rastro = await rastroPorEmail(emails);

  const saida = [];
  for (const e of emps) {
    const doc = e.doc || `deal${e.dealId}`;
    const todosUsuarios = usuariosPorDoc.get(e.doc) || [];
    const usuarios = todosUsuarios.filter((u) => !ehEquipe(u.email));
    const curs = (curPorDoc.get(e.doc) || []).sort((a, b2) => b2.criadoEm - a.criadoEm);
    const nomeU = (email) => { const u = usuarios.find((x) => normEmail(x.email) === normEmail(email)); return u ? (u.nome || u.email) : (email || ''); };
    const eventos = [];
    const pontos = [];
    const ponto = (id, nivel, texto, acao, extra = {}) => {
      const r = resolvidos[`${doc}|${id}`];
      let res = null; try { res = r ? JSON.parse(r) : null; } catch (er) {}
      pontos.push({ id, nivel, texto, acao, resolvido: res, ...extra });
    };

    // ── linha do tempo: usuários
    for (const u of usuarios) {
      const cri = ms(u.criadoEm), atv = ms(u.ativadoEm);
      if (cri && noPeriodo(cri)) eventos.push({ t: cri, tipo: 'usuario', txt: u.convidadoPor && !['compra', 'teste'].includes(u.convidadoPor) ? `${u.nome || u.email} foi convidado(a)` : `${u.nome || u.email} criou o acesso` });
      if (atv && atv !== cri && noPeriodo(atv)) eventos.push({ t: atv, tipo: 'usuario', txt: `${u.nome || u.email} ativou o acesso` });
      let ultimoLogin = 0;   // recarregar o painel gera "login" de novo: conta 1 por hora por pessoa
      for (const ev of (rastro.get(normEmail(u.email)) || []).slice().sort((a, b2) => a.t - b2.t)) {
        if (!noPeriodo(ev.t)) continue;
        if (ev.tipo === 'login' && ev.t - ultimoLogin >= 36e5) { ultimoLogin = ev.t; eventos.push({ t: ev.t, tipo: 'acesso', txt: `${u.nome || u.email} entrou no painel` }); }
        if (ev.tipo === 'curadoria_iniciada') eventos.push({ t: ev.t, tipo: 'briefing', txt: `${u.nome || u.email} começou um briefing${ev.d === 'projeto' ? ' (projeto)' : ''}` });
      }
    }
    // ── linha do tempo: curadorias e ações
    for (const c of curs) {
      const quem = c.autor?.nome || nomeU(c.autor?.email);
      if (noPeriodo(c.criadoEm)) eventos.push({ t: c.criadoEm, tipo: 'curadoria', txt: `${quem ? quem + ' criou' : 'Criou'} a curadoria ${c.rotulo}${c.tema ? ` (${c.tema})` : ''}`, curadoria: c.id, negocioId: c.negocioId });
      if (c.refeitoEm && noPeriodo(c.refeitoEm)) eventos.push({ t: c.refeitoEm, tipo: 'refacao', txt: `Refez a curadoria ${c.rotulo}`, curadoria: c.id });
      for (const a of c.acoes) {
        if (!a.em || !noPeriodo(a.em)) continue;
        const nomes = a.palestrantes.length ? `: ${a.palestrantes.slice(0, 5).join(', ')}` : '';
        eventos.push({ t: a.em, tipo: a.acao === 'disponibilidade' ? 'disponibilidade' : 'acao', txt: `${ROT_ACAO[a.acao] || a.acao}${nomes} (${c.rotulo})`, curadoria: c.id, negocioId: c.negocioId });
      }
    }
    eventos.sort((a, b2) => b2.t - a.t);

    // ── pontos para atuar (olham o estado de HOJE, não o período)
    const ativa = e.ativa !== false && e.pago !== false;
    if (ativa && !todosUsuarios.length) {
      const desde = ms(e.closedate);
      ponto('sem-usuario', 'alta', `${e.teste ? 'Teste criado' : 'Assinou'}${desde ? ` em ${dataBR(desde)}` : ''} e ninguém da empresa entrou ainda.`, 'Achar o comprador no negócio e ajudar no primeiro acesso (link "primeiro acesso" com o CPF/CNPJ da compra).', { negocioId: e.dealId });
    }
    if (ativa && usuarios.length) {
      const ativos = usuarios.filter((u) => u.status === 'ativo');
      const primeiroAcesso = Math.min(...usuarios.map((u) => ms(u.ativadoEm) || ms(u.criadoEm)).filter(Boolean), Infinity);
      if (!curs.length && ativos.length && primeiroAcesso !== Infinity && diasDesde(primeiroAcesso) >= REGRA.semCuradoriaDias) {
        ponto('sem-curadoria', 'alta', `Criou o acesso há ${diasDesde(primeiroAcesso)} dia(s) e ainda não montou nenhuma curadoria.`, 'Chamar o admin e oferecer montar a primeira curadoria junto (dá pra fazer pelo chat em 3 minutos).');
      }
      for (const c of curs) {
        if (diasDesde(c.criadoEm) > REGRA.janelaCuradoriaDias) continue;
        if (c.dataEvento && c.dataEvento < agora) continue;   // evento já aconteceu: não há o que destravar
        const pediu = c.acoes.some((a) => ['disponibilidade', 'cotacao', 'curador', 'viabilidade', 'orcamento'].includes(a.acao));
        const ultimoMov = Math.max(c.criadoEm, c.refeitoEm || 0);
        if (!c.nomes && !c.nomesDoCliente && (agora - ultimoMov) / 6e4 >= REGRA.semNomesMin) {
          ponto(`sem-nomes:${c.id}`, 'alta', `Curadoria ${c.rotulo} enviada em ${dataBR(c.criadoEm)} e o cliente não chegou a ver os nomes.`, 'Conferir no negócio se os nomes saíram e avisar o cliente que a curadoria está pronta (ou completar como curador).', { curadoria: c.id, negocioId: c.negocioId });
        } else if (c.nomes && !pediu && diasDesde(ultimoMov) >= REGRA.semAndamentoDias) {
          ponto(`sem-andamento:${c.id}`, 'alta', `Recebeu ${c.nomes} nomes na curadoria ${c.rotulo} há ${diasDesde(ultimoMov)} dia(s) e não pediu disponibilidade.`, c.refacoes ? 'Já refez a lista: perguntar o que não agradou e ajudar a escolher (ou passar para um curador).' : 'Perguntar se gostou dos nomes e ajudar a pedir a disponibilidade de 1 ou 2.', { curadoria: c.id, negocioId: c.negocioId });
        } else if (c.incompleto && !pediu) {
          ponto(`incompleta:${c.id}`, 'media', `A curadoria ${c.rotulo} saiu com ${c.nomes} nome(s), menos que 5.`, 'Completar a lista como curador.', { curadoria: c.id, negocioId: c.negocioId });
        }
        const disp = c.acoes.filter((a) => a.acao === 'disponibilidade').sort((a, b2) => b2.em - a.em)[0];
        if (disp && diasDesde(disp.em) <= 7) {
          ponto(`acompanhar:${c.id}:${disp.em}`, 'info', `Pediu disponibilidade de ${disp.palestrantes.join(', ') || 'palestrantes'} em ${dataBR(disp.em)} (${c.rotulo}).`, 'Acompanhar a resposta dos palestrantes e ajudar a fechar.', { curadoria: c.id, negocioId: c.negocioId });
        }
      }
      // briefing começado e não enviado (rastro): último "começou" sem curadoria criada depois
      for (const u of usuarios) {
        const evs = rastro.get(normEmail(u.email)) || [];
        const inicio = evs.filter((x) => x.tipo === 'curadoria_iniciada' && diasDesde(x.t) <= REGRA.briefingDias).sort((a, b2) => b2.t - a.t)[0];
        if (!inicio) continue;
        const enviouDepois = evs.some((x) => x.tipo === 'curadoria_enviada' && x.t >= inicio.t) || curs.some((c) => c.criadoEm >= inicio.t - 6e4);
        if (!enviouDepois && (agora - inicio.t) / 6e4 >= 30) {
          ponto(`briefing:${normEmail(u.email)}:${inicio.t}`, 'alta', `${u.nome || u.email} começou um briefing em ${dataBR(inicio.t)} e não enviou.`, 'Chamar e perguntar se travou em alguma pergunta; oferecer terminar junto.', { email: u.email });
        }
      }
      const pendentes = usuarios.filter((x) => x.status === 'pendente' && ms(x.criadoEm) && diasDesde(ms(x.criadoEm)) >= REGRA.conviteDias)
        .sort((x, y) => ms(x.criadoEm) - ms(y.criadoEm));
      if (pendentes.length) {
        const nomes = pendentes.map((u) => u.nome || u.email);
        const lista = nomes.length > 6 ? `${nomes.slice(0, 6).join(', ')} e mais ${nomes.length - 6}` : nomes.join(', ');
        const d = diasDesde(ms(pendentes[0].criadoEm));
        ponto(`convite:${pendentes.map((u) => normEmail(u.email)).sort().join(',')}`, 'media',
          pendentes.length === 1 ? `${lista} foi convidado(a) há ${d} dia(s) e não ativou o acesso.` : `${pendentes.length} pessoas convidadas não ativaram o acesso (a mais antiga há ${d} dias): ${lista}.`,
          'Pedir ao admin para lembrar o time de abrir o e-mail do convite (ou reenviar pela aba Usuários da empresa).');
      }
      const ultimo = Math.max(...usuarios.map((u) => ms(u.ultimoAcesso)).filter(Boolean), 0);
      if (ultimo && diasDesde(ultimo) >= REGRA.sumiuDias) {
        ponto(`sumiu:${ultimo}`, 'media', `Ninguém da empresa entra desde ${dataBR(ultimo)} (${diasDesde(ultimo)} dias).`, 'Retomar contato: perguntar dos próximos eventos e oferecer uma curadoria.');
      }
      const vence = ms(e.vence);
      if (vence && vence > agora && (vence - agora) / DIA <= REGRA.vencendoDias) {
        ponto(`vence:${vence}`, e.teste ? 'alta' : 'media', `${e.teste ? 'O teste grátis' : 'O acesso'} termina em ${dataBR(vence)}.`, e.teste ? 'Aproveitar para converter: mostrar o que já montaram e oferecer a assinatura.' : 'Falar da renovação.');
      }
    }

    // contadores do período
    const contar = (tipo) => eventos.filter((x) => x.tipo === tipo).length;
    const abertos = pontos.filter((p) => !p.resolvido && p.nivel !== 'info');
    const admin = usuarios.find((u) => u.papel === 'admin') || usuarios[0] || null;
    saida.push({
      doc, dealId: e.dealId || '', nome: e.nome, produto: e.produto || '', teste: !!e.teste, ativa,
      dono: e.dono || '', vence: e.vence || null,
      contato: admin ? { nome: admin.nome || '', email: admin.email, celular: admin.celular || '' } : null,
      usuarios: usuarios.length,
      ultimoAcesso: Math.max(...usuarios.map((u) => ms(u.ultimoAcesso)).filter(Boolean), 0) || null,
      totalCuradorias: curs.length,
      periodo: { curadorias: contar('curadoria'), disponibilidades: contar('disponibilidade'), acessos: contar('acesso'), usuarios: contar('usuario'), briefings: contar('briefing'), acoes: contar('acao') + contar('refacao') },
      pontos, abertos: abertos.length, altos: abertos.filter((p) => p.nivel === 'alta').length,
      eventos: eventos.slice(0, 120),
    });
  }
  saida.sort((a, b2) => (b2.altos - a.altos) || (b2.abertos - a.abertos) || ((b2.eventos[0]?.t || 0) - (a.eventos[0]?.t || 0)));
  return { ok: true, de, ate, empresas: saida, responsaveis: RESPONSAVEIS, geradoEm: new Date().toISOString() };
}

export async function resolverPonto(sess, b = {}) {
  if (!sess || !ehSuper(sess.realEmail || sess.email) || sess.suporte) return { ok: false, erro: 'Acesso restrito.' };
  const doc = /^deal\d+$/.test(String(b.doc || '')) ? String(b.doc) : (normalizaDocumento(b.doc)?.valor || '');
  const id = String(b.ponto || '').slice(0, 200);
  if (!doc || !id) return { ok: false, erro: 'Ponto inválido.' };
  const campo = `${doc}|${id}`;
  if (b.desfazer) { await redis().hdel(K_PONTOS, campo); return { ok: true }; }
  const quem = sess.realEmail || sess.email;
  const nome = (RESPONSAVEIS.find((r) => r.email === normEmail(quem)) || {}).nome || String(quem).split('@')[0];
  const v = { quem: nome, em: new Date().toISOString(), nota: String(b.nota || '').slice(0, 300) };
  await redis().hset(K_PONTOS, campo, JSON.stringify(v));
  return { ok: true, resolvido: v };
}
