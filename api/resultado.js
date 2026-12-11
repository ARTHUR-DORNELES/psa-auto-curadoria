import { redis, chave, chaveProjeto, teaser, paraCliente, curadoriaDoNegocio, lerNomes, escolherIndicacoes, N_INDICACOES, anexarFotos, anexarWikiLinks, anexarDocStatus, PROP_NOMES, nota, notaDoBriefing, lerCorpo, cors, CHECKOUT_URL, criarItensDeLinha, dispararDisponibilidade, dispararWebhookCuradoria, limparNomesDoNegocio, finalizarCuradoria, chaveDeNome, respostasDisponibilidade, idsDasRespostas, anexarBriefingAoNegocio, atualizarPropsBriefing, registrarNomesNaoEncontrados, pedidosDispEmAberto, registrarPedidosDisp, donoDoPedido, podeVerCuradoria, criarCotacaoB2B, filtrarTemaFeminino, curadoresHumanos, registrarCuradorHumano, porquesDoPalestrante, avisarCloserEscolha, clienteEhSetorPublico, avisarDonaCurador } from './_lib.js';

// Essencial: nomes pedidos pelo cliente que ficaram fora por ter cachê acima do teto.
// O psa-ia-board grava a linha `ACIMA_DO_TETO: [A | B]` junto com os nomes.
const acimaDoTetoDe = (txt) => { const m = String(txt || '').match(/ACIMA_DO_TETO:\s*\[([^\]]*)\]/i); return m ? m[1].split('|').map((x) => x.trim()).filter(Boolean) : []; };
import { lerSessao, ehProvisoria, migrarProvisoria } from './_auth.js';
import { waitUntil } from '@vercel/functions';
import { avisarIndicados } from './_aviso-indicacao.js';
import { registrarEvento } from './_eventos.js';

// Curador humano: acrescenta ao fim da lista os palestrantes que o vendedor pôs como item de
// linha no negócio (e a IA não trouxe); tira os que ele apagou, salvo se o cliente já pediu
// disponibilidade. Devolve true quando a lista mudou (quem chama grava o registro).
async function sincronizarCuradorHumano(reg, id) {
  const inds = reg.resultado.indicacoes || [];
  const daIA = inds.filter(i => !i.curadorHumano);
  const achados = await curadoresHumanos(reg.hubspot.negocioId, {
    ids: new Set(daIA.map(i => String(i.id_contato || '')).filter(Boolean)),
    nomes: new Set([...daIA.map(i => i.nome), ...(reg.descartados || [])].map(chaveDeNome)),
    itens: new Set(reg.itensDaFerramenta || []),
  });
  if (achados === null) return false;   // leitura falhou: não mexe na lista

  const porItem = new Map(achados.map(a => [a.lineItemId, a]));
  const pedidos = new Set(reg.disponibilidade?.palestrantes || []);
  let mudou = false;
  const ficam = [];
  for (const h of inds.filter(i => i.curadorHumano)) {
    const a = porItem.get(h.lineItemId);
    porItem.delete(h.lineItemId);
    if (a) {
      // vendedor pode editar a descrição/preço depois: o card acompanha
      // descrição vazia: ficam os 3 porquês que a IA escreveu (porqueIA); escrita: vale a do vendedor
      const porque = a.porque.length ? a.porque : (h.porqueIA ? h.porque : []);
      if (JSON.stringify(porque) !== JSON.stringify(h.porque) || a.faixa !== h.faixa) {
        if (a.porque.length) delete h.porqueIA;
        h.porque = porque; h.faixa = a.faixa; mudou = true;
      }
      ficam.push(h);
    } else if (pedidos.has(h.nome)) ficam.push(h);   // já pediu disponibilidade: o card fica
    else mudou = true;                                // item apagado no negócio: o card sai
  }
  const jaTem = new Set(ficam.map(h => String(h.id_contato)));
  const novos = [...porItem.values()].filter(a => !jaTem.has(a.id_contato) && jaTem.add(a.id_contato));
  if (novos.length) {
    try { await anexarFotos(novos); } catch (e) { console.error('anexarFotos (curador humano) falhou:', e.message); }
    mudou = true;
  }
  if (!mudou) return false;
  reg.resultado.indicacoes = [...daIA, ...ficam, ...novos];
  if (novos.length) {
    await registrarCuradorHumano({
      curadoria: id, negocioId: reg.hubspot.negocioId, produto: reg.briefing?.produto,
      nomesIA: daIA.map(i => i.nome), humanos: novos,
    });
  }
  return true;
}

const placarDisp = (p) => ({ limite: p.limite, emAberto: p.pendentes.length, nomes: p.pendentes.map((x) => (x.evento ? `${x.nome} (${x.evento})` : x.nome)) });

const ACOES = {
  curador: 'CLIENTE PEDIU ATENDIMENTO DE CURADOR — assumir o processo pelo caminho tradicional.',
  viabilidade: 'CLIENTE SOLICITOU VIABILIDADE DE DATA.',
  orcamento: 'CLIENTE SOLICITOU ORÇAMENTO.',
};

// Uma refação por curadoria. Cada uma dispara a automação de novo; depois disso,
// o caminho é falar com um curador.
const MAX_REFACOES = Number(process.env.MAX_REFACOES || 1);
// Na refação o cliente pode MANTER até 3 nomes que gostou; o resto é trocado.
const MAX_MANTER = Number(process.env.MAX_MANTER || 3);

// Mesa de Curadoria (um nome por vez, Manter ou Trocar na hora): só curadorias da LP grátis (Renato, 08/12/2026)
// (Renato, 08/12/2026) LP grátis: nomes só depois de e-mail + WhatsApp + aceite da Contratação Protegida
async function aceitouCombinado(reg) {
  if (reg.origem !== 'lp-gratis') return true;
  if (!reg.documento) return false;
  return (await redis().hlen(`ac:aceite:${reg.documento}`).catch(() => 0)) > 0;
}
function ehMesa(reg) { return reg.origem === 'lp-gratis' && !reg.nomesDoCliente; }
// (Renato, 08/12/2026) a LP grátis pula formato, horário, duração e local na conversa; sem eles o pedido de
// agenda chegava ao palestrante "a definir". O que falta é pedido na hora de pedir a agenda.
const vazioEv = (v) => !String(v || '').trim() || /a definir|n[aã]o sei/i.test(String(v));
function faltaEvento(b = {}) {
  const online = /online/i.test(b.formato || '') || /online/i.test(b.estado || b.local || '');
  const f = [];
  if (vazioEv(b.formato)) f.push('formato');
  if (vazioEv(b.horario)) f.push('horario');
  if (vazioEv(b.duracao)) f.push('duracao');
  if (!online) { if (vazioEv(b.estado || b.local)) f.push('estado'); if (vazioEv(b.cidade)) f.push('cidade'); }
  return f;
}

export default async function handler(req, res) {
  if (cors(req, res)) return;
  const id = String(req.query.id || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ erro: 'id inválido' });

  const bruto = await redis().get(chave(id));
  if (!bruto) return res.status(404).json({ erro: 'curadoria não encontrada ou expirada' });
  let reg = JSON.parse(bruto);

  if (req.method === 'GET') {
    // A curadoria vem da automação da PSA: enquanto ela não escrever
    // `ia_curadoria_link` no negócio, a resposta é "ainda processando".
    if (!reg.resultado) {
      if (!reg.hubspot?.negocioId) return res.status(200).json({ id, pronto: false, erro: 'briefing sem negócio associado' });

      let curadoria = { link: null, nomesBruto: null };
      try { curadoria = await curadoriaDoNegocio(reg.hubspot.negocioId); }
      catch (e) { console.error('leitura da curadoria no negócio falhou:', e.message); }

      // Nomes já mostrados e recusados não voltam. Enquanto sobrarem menos de 3
      // inéditos, a curadoria segue "não pronta" — é assim que uma refação espera
      // a automação publicar nomes novos em vez de repetir a lista anterior.
      const descartados = new Set((reg.descartados || []).map(n => n.toLowerCase()));
      const nomes = lerNomes(curadoria.nomesBruto).filter(n => !descartados.has(n.nome.toLowerCase()));

      // A automação grava a lista de uma vez só (um PATCH com o texto final). Então a
      // presença de nomes é o sinal de "terminou": qualquer nome publicado JÁ é o resultado
      // final — entregamos na hora, mesmo com menos de N_INDICACOES (marcado como incompleto,
      // um curador completa depois). Esperar chegar aos N só atrasava: quando a automação
      // devolve 4, os 4 já são o fim (ela não vai acrescentar um 5º depois).
      // O tempo de espera vale só enquanto a propriedade está VAZIA (automação ainda rodando
      // ou refação sem nomes inéditos); estourado e ainda vazio -> handoff pro curador.
      // nomes que o cliente MANTEVE numa refação (preservados com foto/justificativa).
      const mantidos = reg.mantidos || [];
      // LISTA FECHADA em que todos os nomes estão na base mas passaram do teto da Essencial: a IA
      // grava só a linha ACIMA_DO_TETO (0 nomes). Isso já é o resultado final: segue para montar
      // a curadoria com 0 indicações e os cartões "Quero uma cotação" (antes girava pra sempre).
      const soAcimaDoTeto = nomes.length === 0 && !!curadoria.link && !!reg.nomesDoCliente && !reg.refeitoEm
        && acimaDoTetoDe(curadoria.nomesBruto).length > 0;
      if (nomes.length === 0 && !soAcimaDoTeto) {
        // LISTA FECHADA que terminou VAZIA (03/12/2026, caso Maple Bear/Clovis): o board grava o
        // link e os nomes num PATCH só, então link presente + nenhum nome = a IA já acabou e nenhum
        // nome pedido está na base (fora dela ou bloqueado). Antes a tela girava pra sempre e a IA
        // era disparada de novo à toa. Fora: refação (o link é da rodada anterior), nomes mantidos
        // e nome que só passou do teto da Essencial (esse está na base).
        const pedidos = Array.isArray(reg.nomesSolicitados) ? reg.nomesSolicitados.filter(Boolean) : [];
        if (curadoria.link && reg.nomesDoCliente && pedidos.length && !reg.refeitoEm && !mantidos.length
            && !acimaDoTetoDe(curadoria.nomesBruto).length) {
          if (!reg.naoEncontradosSalvos) {
            try {
              await registrarNomesNaoEncontrados(reg.hubspot.negocioId, pedidos, {
                empresa: reg.briefing?.empresaPalestra || reg.briefing?.empresa || '', curadoria: id,
              });
            } catch (e) { console.error('registrar nao-encontrados (lista vazia) falhou:', e.message); }
            try {
              const fresco = JSON.parse(await redis().get(chave(id)) || 'null') || reg;
              fresco.naoEncontradosSalvos = true;
              await redis().set(chave(id), JSON.stringify(fresco), 'EX', 60 * 60 * 24 * 90);
            } catch (e) { console.error('gravar naoEncontradosSalvos falhou:', e.message); }
          }
          return res.status(200).json({ id, pronto: false, semNomes: true, naoEncontrados: pedidos });
        }
        const TIMEOUT_MIN = Number(process.env.CURADORIA_TIMEOUT_MIN || 8);
        // reenvio automático (02/12/2026, caso Leandro): o n8n da RevOps cai por falta de
        // memória e derruba a execução que estava rodando, sem gravar nada. Estourou o tempo
        // e nada chegou -> dispara a IA de novo UMA vez (o lock pcur:cur:lock do n8n evita
        // rodar em dobro se a primeira ainda estiver viva) e o relógio recomeça do reenvio.
        const ms = (t) => (t ? Date.parse(t) || 0 : 0);
        const base = Math.max(ms(reg.refeitoEm), ms(reg.criadoEm));   // pedido em curso (criação ou refação)
        const jaReenviou = ms(reg.reenviadoEm) > base;
        if (base && (Date.now() - base) / 60000 >= TIMEOUT_MIN && !jaReenviou && reg.hubspot?.negocioId) {
          try {
            if (await redis().set(`ac:reenvio:${id}:${base}`, '1', 'EX', 60 * 60, 'NX')) {
              if (await dispararWebhookCuradoria(reg.hubspot.negocioId)) {
                reg.reenviadoEm = new Date().toISOString();
                await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
                console.log('curadoria sem nomes no tempo: IA disparada de novo', id, reg.hubspot.negocioId);
              }
            }
          } catch (e) { console.error('reenvio da curadoria falhou:', e.message); }
        }
        const clock = Math.max(base, ms(reg.reenviadoEm));
        const idadeMin = clock ? (Date.now() - clock) / 60000 : 0;
        const estourou = idadeMin >= TIMEOUT_MIN;
        // ainda sem nomes novos: espera. Exceção: estourou o tempo E o cliente manteve nomes
        // -> entrega ao menos os mantidos (incompleto), sem deixar a tela vazia pra sempre.
        if (!(estourou && mantidos.length)) {
          return res.status(200).json({ id, pronto: false, timeout: estourou || undefined, linkCuradoria: curadoria.link || undefined });
        }
      }

      // lista final = mantidos + novos inéditos, até N (com a mistura mínima entre os novos).
      const jaTem = new Set(mantidos.map(i => String(i.nome || '').toLowerCase()));
      const ineditos = await filtrarTemaFeminino(nomes.filter(n => !jaTem.has(n.nome.toLowerCase())), reg.briefing);
      const faltam = Math.max(0, N_INDICACOES - mantidos.length);
      // LISTA FECHADA: todos os nomes vêm com categoria "Pedido do cliente"; escolherIndicacoes
      // reduziria a 1 (slice de 'pedido'). Aqui mostramos TODOS os que casaram, sem curar/reduzir.
      const novos = reg.nomesDoCliente
        ? ineditos.slice(0, Math.max(N_INDICACOES, (reg.nomesSolicitados || []).length))
        : escolherIndicacoes(ineditos).slice(0, faltam);
      await anexarFotos(novos);   // mantidos já têm foto/redes da rodada anterior
      const escolhidos = [...mantidos, ...novos];
      const incompleto = !reg.nomesDoCliente && escolhidos.length < N_INDICACOES;
      reg.linkCuradoria = curadoria.link;
      // RESERVA (Mesa de Curadoria, Renato 08/12/2026): a automação grava de 8 a 11 nomes e a tela
      // mostra 5. O resto fica guardado, sem aparecer, e entra na hora quando o cliente troca um nome.
      const usados = new Set(escolhidos.map(n => String(n.nome || '').toLowerCase()));
      const reserva = reg.nomesDoCliente ? [] : ineditos.filter(n => !usados.has(String(n.nome || '').toLowerCase())).slice(0, 10);
      reg.resultado = {
        reserva,
        leitura: incompleto
          ? 'Adiantamos os nomes com maior aderência ao seu briefing. Um curador vai completar sua indicação em seguida.'
          : 'Estes são os nomes com maior aderência ao briefing que você preencheu.',
        incompleto,
        // `categoria` (permuta!) é comercial interno: paraCliente() a remove
        indicacoes: escolhidos.map(n => ({ ...n, aderencia: n.aderencia || 'alta' })),
      };
      reg.acimaDoTeto = acimaDoTetoDe(curadoria.nomesBruto);
      // lista fechada (cliente trouxe os nomes): a leitura padrão fala de "briefing preenchido",
      // que aqui não existe — troca por um texto que reflete que os nomes vieram do cliente.
      if (reg.nomesDoCliente) {
        reg.resultado.leitura = escolhidos.length
          ? 'Estes são os palestrantes que você indicou, já com as informações de cada um. Quando quiser, é só pedir a disponibilidade.'
          : 'Os palestrantes que você indicou estão fora da faixa de investimento do seu plano. Peça uma cotação de quem você quiser: nossa equipe monta uma proposta para você.';
        reg.resultado.incompleto = false;
      }
      reg.fotosBuscadas = true;   // já rodou o anexarFotos acima
      reg.redesBuscadas = true;   // anexarFotos também traz as redes sociais do verbete
      reg.wikiBuscadas = true;    // anexarFotos também seta o link da wiki (badge "W.")
      if (!CHECKOUT_URL) reg.pago = true;   // sem checkout, entrega direto
      // Modelo de assinatura: NÃO consome mais o acesso (curadorias ilimitadas). A finalização
      // do negócio anterior acontece no momento da REFAÇÃO (POST 'refazer'), não aqui.
      await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
    }

    // enriquecimento tardio: resultado gerado antes das fotos/redes existirem -> busca uma vez.
    // (redesBuscadas cobre curadorias antigas, geradas antes de o anexarFotos trazer redes.)
    if (reg.resultado && (!reg.fotosBuscadas || !reg.redesBuscadas)) {
      try { await anexarFotos(reg.resultado.indicacoes || []); } catch (e) { console.error('anexarFotos tardio falhou:', e.message); }
      reg.fotosBuscadas = true;
      reg.redesBuscadas = true;
      await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
    }

    // enriquecimento tardio do link da wiki (badge "W."): curadorias geradas antes desse
    // campo existir. Busca só a URL da wiki por id (barato, sem re-ler o verbete).
    if (reg.resultado && !reg.wikiBuscadas) {
      try { await anexarWikiLinks(reg.resultado.indicacoes || []); } catch (e) { console.error('anexarWikiLinks tardio falhou:', e.message); }
      reg.wikiBuscadas = true;
      await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
    }

    // Essencial: curadoria gerada antes do aviso de teto não tem `acimaDoTeto`; lê uma vez.
    if (reg.resultado && reg.briefing?.produto === 'essencial' && reg.acimaDoTeto === undefined && reg.hubspot?.negocioId) {
      try {
        const { nomesBruto } = await curadoriaDoNegocio(reg.hubspot.negocioId);
        reg.acimaDoTeto = acimaDoTetoDe(nomesBruto);
        await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
      } catch (e) { console.error('leitura do acima-do-teto falhou:', e.message); }
    }

    // Essencial: o card mostra o CACHÊ (um valor só). Curadoria gerada antes dessa regra
    // guardou a faixa com margem ("R$ X a R$ Y"); relê do negócio uma vez e troca pelo cachê.
    if (reg.resultado && reg.briefing?.produto === 'essencial' && !reg.cacheEssencialRelido && reg.hubspot?.negocioId
        && (reg.resultado.indicacoes || []).some(i => / a /.test(String(i.valorVenda || '')))) {
      try {
        const { nomesBruto } = await curadoriaDoNegocio(reg.hubspot.negocioId);
        const porNome = new Map(lerNomes(nomesBruto).map(n => [chaveDeNome(n.nome), n.valorVenda]).filter(([, v]) => v));
        for (const ind of reg.resultado.indicacoes) {
          const vv = porNome.get(chaveDeNome(ind.nome));
          if (vv) ind.valorVenda = vv;
        }
        reg.cacheEssencialRelido = true;
        await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
      } catch (e) { console.error('releitura do cachê (Essencial) falhou:', e.message); }
    }

    // enriquecimento tardio do valor de venda: resultados gerados antes de o parser
    // capturar a linha "Valor de venda:" ficaram sem o campo. Relê o texto do negócio
    // e preenche por nome — sem refazer a curadoria (mantém os mesmos nomes).
    if (reg.resultado && !reg.valorVendaBackfill) {
      const faltando = (reg.resultado.indicacoes || []).some(i => !i.valorVenda);
      if (!faltando) {
        reg.valorVendaBackfill = true;
        await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
      } else if (reg.hubspot?.negocioId) {
        try {
          const { nomesBruto } = await curadoriaDoNegocio(reg.hubspot.negocioId);
          const porNome = new Map(
            lerNomes(nomesBruto).map(n => [chaveDeNome(n.nome), n.valorVenda]).filter(([, v]) => v)
          );
          for (const ind of reg.resultado.indicacoes) {
            if (!ind.valorVenda) {
              const vv = porNome.get(chaveDeNome(ind.nome));
              if (vv) ind.valorVenda = vv;
            }
          }
          reg.valorVendaBackfill = true;   // leitura ok: não repete (só resta o que a automação não gravou)
          await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
        } catch (e) { console.error('backfill valorVenda falhou:', e.message); }  // sem flag -> tenta de novo
      }
    }

    // curador humano: relê os itens de linha do negócio no máximo 1x por minuto por curadoria
    // (cota do HubSpot). Só com a curadoria liberada; antes disso o cliente vê o teaser.
    if (reg.pago && reg.resultado && reg.hubspot?.negocioId) {
      try {
        if (await redis().set(`ac:humano:${id}`, '1', 'EX', 60, 'NX')) {
          if (await sincronizarCuradorHumano(reg, id)) {
            await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
          }
        }
      } catch (e) { console.error('curador humano falhou:', e.message); }
    }

    // status de documentação (selo verde/vermelho) + marca contatos de TESTE.
    // Lido FRESCO a cada load (muda no HubSpot). Depois filtra os de teste: contato
    // de teste (slug "teste...") nunca pode aparecer numa curadoria de cliente.
    try { await anexarDocStatus(reg.resultado.indicacoes || []); } catch (e) { console.error('anexarDocStatus falhou:', e.message); }
    reg.resultado.indicacoes = (reg.resultado.indicacoes || []).filter(i => !i._teste);

    if (!reg.pago) {
      return res.status(200).json({ id, pronto: true, pago: false, teaser: teaser(reg.resultado) });
    }

    const cliente = paraCliente(reg.resultado);
    // selo de documentação: só para cliente de órgão público. Classifica 1x por curadoria e guarda.
    if (!reg.setorPublico && reg.hubspot?.negocioId) {
      const sp = await clienteEhSetorPublico(reg.hubspot.negocioId);
      if (sp) {
        try {
          const fresco = JSON.parse((await redis().get(chave(id))) || 'null');
          if (fresco) { fresco.setorPublico = sp; await redis().set(chave(id), JSON.stringify(fresco), 'EX', 60 * 60 * 24 * 90); }
        } catch (e) { console.error('gravar setorPublico falhou:', e.message); }
        reg.setorPublico = sp;
      }
    }
    // sem resposta ainda: mostra o selo (melhor sobrar do que faltar para quem precisa)
    // lê o destino guardado (não só o `publico`), para valer a regra atual em quem já foi classificado
    const mostrarDoc = reg.setorPublico ? (!!reg.setorPublico.publico || ['setor_publico', 'sistema_s'].includes(reg.setorPublico.destino)) : true;
    // resposta do palestrante (disponível? + valor) no card — só depois que o cliente
    // pediu disponibilidade e o palestrante respondeu no tíquete (disponibilidade/valor_total).
    // IMPORTANTE: só mostra a resposta de quem o cliente pediu NESTA curadoria. O negócio
    // pode ter respostas de outras demandas do mesmo palestrante gravadas na propriedade;
    // sem esse filtro, elas vazavam pra indicações que o cliente nem chegou a solicitar.
    if (reg.disponibilidade?.palestrantes?.length && reg.hubspot?.negocioId) {
      try {
        const pedidos = new Set(reg.disponibilidade.palestrantes || []);
        const respostas = await respostasDisponibilidade(reg.hubspot.negocioId);
        // casa por id_contato (o mesmo que a IA Curadoria gravou em cada indicação); se não bater, pelo nome
        const idPorNome = await idsDasRespostas(respostas, reg.resultado.indicacoes.filter((i) => pedidos.has(i.nome)));
        for (const ind of cliente.indicacoes) {
          if (!pedidos.has(ind.nome)) continue;   // só quem o cliente solicitou nesta curadoria
          const r = respostas[idPorNome[ind.nome]];
          if (r) ind.resposta = { disponivel: r.disponivel, valor: r.valor, obs: r.obs };   // sem o cachê bruto
        }
      } catch (e) { console.error('merge respostas disponibilidade:', e.message); }
    }

    // Equipe PSA (super admin ou modo suporte) vê no topo da curadoria o link do negócio
    // no HubSpot. Decidido AQUI, pela sessão: para o cliente os ids nem saem do servidor.
    let interno = null, sessGet = null;
    try {
      const s = req.headers['x-sessao'] ? await lerSessao(String(req.headers['x-sessao'])) : null;
      sessGet = s;
      if (s && (s.superAdmin || s.suporte)) {
        const HSURL = 'https://app.hubspot.com/contacts/49656171/record';
        interno = { negocio: reg.hubspot?.negocioId ? `${HSURL}/0-3/${reg.hubspot.negocioId}` : null };
      }
    } catch (e) { console.error('links internos do HubSpot falharam:', e.message); }

    // LISTA FECHADA: quais nomes que o cliente pediu NÃO casaram com a base (não vieram no
    // resultado). Sem isso, nomes digitados errado (ou fora da base) somem sem o cliente saber.
    let naoEncontrados = [];
    if (reg.nomesDoCliente && Array.isArray(reg.nomesSolicitados)) {
      const achou = (cliente.indicacoes || []).map((i) => chaveDeNome(i.nome)).filter(Boolean);
      const acima = (reg.acimaDoTeto || []).map(chaveDeNome).filter(Boolean);
      naoEncontrados = reg.nomesSolicitados.filter((sol) => {
        const k = chaveDeNome(sol);
        if (!k) return false;
        if (acima.some((a) => a === k || a.includes(k) || k.includes(a))) return false;   // está na base, só passou do teto
        return !achou.some((a) => a === k || a.includes(k) || k.includes(a));
      });
      // salva os não encontrados (demanda: nomes fora da base) uma única vez por curadoria
      if (naoEncontrados.length && !reg.naoEncontradosSalvos) {
        try {
          await registrarNomesNaoEncontrados(reg.hubspot?.negocioId, naoEncontrados, {
            empresa: reg.briefing?.empresaPalestra || reg.briefing?.empresa || '', curadoria: id,
          });
        } catch (e) { console.error('registrar nao-encontrados falhou:', e.message); }
        reg.naoEncontradosSalvos = true;
        await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
      }
    }

    // limite de pedidos aguardando resposta (do autor; a tela logada reconsulta pela sessão)
    let limiteDisp = null;
    if (reg.documento) {
      try { limiteDisp = placarDisp(await pedidosDispEmAberto(donoDoPedido(reg, null))); }
      catch (e) { console.error('limite de disponibilidade (GET) falhou:', e.message); }
    }

    // `disponibilidade` vai para o cliente porque quem recarrega o link precisa ver
    // que já pediu; sem isso a tela volta destravada e o pedido parece não ter saído
    // prévia da LP grátis (08/12/2026): sem conta ainda, só nome e foto; o porquê de cada
    // indicação, a agenda e o resto liberam quando a pessoa cria o acesso (cadastroLP assume a curadoria)
    // (Renato, 08/12/2026) nenhum nome nem foto antes de e-mail + WhatsApp + aceite da Contratação Protegida,
    // senão a pessoa pesquisa o palestrante na internet. Só a contagem sai antes disso.
    // equipe PSA (interno) vê mesmo antes do aceite
    if (!interno && ((reg.previa && !reg.documento) || !(await aceitouCombinado(reg)))) {
      return res.status(200).json({
        id, pronto: true, previa: true, bloqueada: true,
        resultado: { total: (cliente.indicacoes || []).length },
      });
    }
    // (10/12/2026) a pessoa costuma aceitar antes dos nomes ficarem prontos: o aviso do aceite (conta.js) sai
    // sem nomes. Aqui é a primeira vez que os nomes aparecem liberados para o cliente: avisa os palestrantes.
    if (!interno && reg.origem === 'lp-gratis' && (reg.resultado?.indicacoes || []).length
      && await redis().set(`ac:aviso-ind:feito:${id}`, '1', 'EX', 60 * 60 * 24 * 120, 'NX')) {
      waitUntil(avisarIndicados({ ...reg, id }, reg.resultado.indicacoes));
    }
    return res.status(200).json({
      // (QA 3, 08/12/2026) quem só tem o link (repassado, histórico, nota do HubSpot) não vê o contato do cliente
      id, pronto: true, pago: true, criadoEm: reg.criadoEm,
      briefing: (interno || podeVerCuradoria(sessGet, reg)) ? reg.briefing : { ...(reg.briefing || {}), email: '', telefone: '', celular: '' },
      resultado: cliente,
      ...(interno ? { interno } : {}),
      refacoesRestantes: MAX_REFACOES - (reg.refacoes || 0),
      mesa: ehMesa(reg),
      // Contratação Protegida (LP grátis): a pessoa aceitou que a contratação é feita pela PSA (QA 08/12/2026)
      protegida: reg.origem === 'lp-gratis',
      disponibilidade: reg.disponibilidade ? { palestrantes: reg.disponibilidade.palestrantes, em: reg.disponibilidade.em } : null,
      limiteDisp,
      // curadoria de "lista fechada" (cliente trouxe os nomes): a disponibilidade exige o
      // briefing completo antes. O front usa isso pra pedir o briefing na hora de solicitar.
      nomesDoCliente: !!reg.nomesDoCliente,
      briefingCompleto: reg.nomesDoCliente ? !!reg.briefingCompleto : true,
      naoEncontrados,
      acimaDoTeto: reg.acimaDoTeto || [],
      cotacoes: Object.keys(reg.cotacoes || {}),
      escolhidos: Object.keys(reg.escolhidos || {}),
      mostrarDoc,
      // projeto (evento com vários palestrantes): abas por macro tema. macroTema = tema desta aba.
      macroTema: reg.macroTema || (reg.briefing && reg.briefing.macroTema) || null,
      projeto: await (async () => {
        if (!reg.projetoId) return null;
        try { const p = JSON.parse(await redis().get(chaveProjeto(reg.projetoId)) || 'null'); return p ? { id: p.id, curadorias: p.curadorias } : null; }
        catch (e) { return null; }
      })(),
    });
  }

  if (req.method === 'POST') {
    const corpo = await lerCorpo(req);
    const { acao, palestrante, palestrantes, datas, mensagem, manter } = corpo;
    // quem está pedindo (tela logada manda a sessão no corpo); sem sessão, vale o autor
    let sess = corpo.sessao ? await lerSessao(corpo.sessao).catch(() => null) : null;
    // Equipe PSA (super admin ou modo suporte) pode pedir disponibilidade EM NOME do cliente
    // (Renato, 03/12/2026: caso do curador humano, o cliente não volta pra pedir o nome novo).
    // Só essa ação: o resto continua sendo do cliente.
    const pelaPSA = !!sess && (sess.superAdmin || sess.suporte) && (acao === 'disponibilidade' || acao === 'briefing');   // briefing: dados do evento antes de pedir a agenda
    // nenhuma ação (troca, porquês, disponibilidade...) antes do combinado: elas devolvem ou usam nomes
    if (acao !== 'limite-disp' && !pelaPSA && !(sess && (sess.superAdmin || sess.suporte)) && !(await aceitouCombinado(reg))) {
      return res.status(403).json({ erro: 'Falta só o combinado da Contratação Protegida para liberar os nomes.', bloqueada: true });
    }

    // Curador humano sem descrição: os 3 porquês vêm da rota do psa-ia-board (wiki + briefing,
    // mesmas regras da proposta). Leva segundos, então o front pede depois de mostrar o card.
    // Não exige login: só preenche texto de um card que o link já mostra. Tenta 1x por hora.
    if (acao === 'porques-humano') {
      const ind = (reg.resultado?.indicacoes || []).find(i => i.curadorHumano && i.nome === palestrante);
      if (!ind) return res.status(404).json({ erro: 'indicação não encontrada' });
      if (ind.porque?.length) return res.status(200).json({ ok: true, porque: ind.porque });
      if (!reg.hubspot?.negocioId || Date.now() - (Date.parse(ind.porqueTentadoEm || '') || 0) < 60 * 60 * 1000) {
        return res.status(200).json({ ok: true, porque: [] });
      }
      const trava = await redis().set(`ac:porques:${id}:${chaveDeNome(ind.nome)}`, '1', 'EX', 90, 'NX');
      if (!trava) return res.status(200).json({ ok: true, porque: [], gerando: true });
      const porque = await porquesDoPalestrante(reg.hubspot.negocioId, { hubspotId: String(ind.id_contato), nome: ind.nome }, null, 50000);
      // relê e grava só este card (outro pedido pode ter mexido no registro enquanto a IA escrevia)
      const fresco = JSON.parse((await redis().get(chave(id))) || 'null');
      const alvo = (fresco?.resultado?.indicacoes || []).find(i => i.curadorHumano && i.nome === ind.nome);
      if (alvo) {
        alvo.porqueTentadoEm = new Date().toISOString();
        if (porque.length && !alvo.porque?.length) { alvo.porque = porque; alvo.porqueIA = true; }
        await redis().set(chave(id), JSON.stringify(fresco), 'EX', 60 * 60 * 24 * 90);
      }
      return res.status(200).json({ ok: true, porque: alvo?.porque?.length ? alvo.porque : porque });
    }

    // placar do limite de disponibilidade de quem está logado
    if (acao === 'limite-disp') {
      if (!reg.documento) return res.status(200).json({ ok: true, limiteDisp: null });
      return res.status(200).json({ ok: true, limiteDisp: placarDisp(await pedidosDispEmAberto(donoDoPedido(reg, sess))) });
    }

    // Qualquer AÇÃO na curadoria exige login de alguém que pode ver esta curadoria (mesma
    // empresa; admin vê todas, usuário só as dele). O link ?id= sozinho só permite LER.
    if (!sess) return res.status(401).json({ precisaLogin: true, erro: 'Para fazer isso, entre com seu e-mail e senha.' });
    if (!pelaPSA && !podeVerCuradoria(sess, reg)) return res.status(403).json({ erro: 'Esta curadoria não é da sua conta.' });

    // Mesa de Curadoria (LP grátis): troca UM nome pelo próximo da reserva, na hora.
    // Sem reserva -> { semReserva } e a tela oferece a refação (nova rodada da IA).
    if (acao === 'trocar-um') {
      if (!ehMesa(reg) || !reg.resultado) return res.status(409).json({ erro: 'Esta curadoria não tem troca na hora.' });
      if (!(await redis().set(`ac:troca:${id}`, '1', 'EX', 15, 'NX'))) return res.status(429).json({ erro: 'Só um instante, estou trocando.' });
      try {
        const atuais = reg.resultado.indicacoes || [];
        const idx = atuais.findIndex(i => i.nome === palestrante);
        if (idx < 0) return res.status(404).json({ erro: 'Esse nome não está mais na lista.' });
        if ((reg.disponibilidade?.palestrantes || []).includes(palestrante)) {
          return res.status(409).json({ erro: 'Já pedimos a agenda desse nome, então ele fica na lista.' });
        }
        const k = n => String(n || '').toLowerCase();
        // curadoria montada antes da reserva existir: monta a reserva agora, pelo texto do negócio
        if (!Array.isArray(reg.resultado.reserva) && reg.hubspot?.negocioId) {
          try {
            const { nomesBruto } = await curadoriaDoNegocio(reg.hubspot.negocioId);
            reg.resultado.reserva = await filtrarTemaFeminino(lerNomes(nomesBruto), reg.briefing);
          } catch (e) { console.error('reserva tardia falhou:', e.message); reg.resultado.reserva = []; }
        }
        const fora = new Set([...atuais.map(i => k(i.nome)), ...(reg.descartados || []).map(k)]);
        const fila = reg.resultado.reserva || [];
        let novo = null;
        while (fila.length && !novo) {
          const c = fila.shift();
          if (fora.has(k(c.nome))) continue;
          // a reserva vem do texto do negócio e às vezes chega toda em minúsculas ("carlos bertoldi")
          if (c.nome && c.nome === c.nome.toLowerCase()) c.nome = c.nome.replace(/\S+/g, (w, i) => (i && /^(d[aeo]s?|e)$/.test(w)) ? w : w[0].toUpperCase() + w.slice(1));
          try { await anexarFotos([c]); await anexarDocStatus([c]); } catch (e) { console.error('enriquecer reserva falhou:', e.message); }
          if (!c._teste) novo = c;
        }
        if (!novo) {
          await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
          return res.status(200).json({ ok: false, semReserva: true, refacoesRestantes: MAX_REFACOES - (reg.refacoes || 0) });
        }
        atuais[idx] = { ...novo, aderencia: novo.aderencia || 'alta' };
        reg.descartados = [...new Set([...(reg.descartados || []), palestrante])];
        reg.trocasMesa = [...(reg.trocasMesa || []), { saiu: palestrante, entrou: novo.nome, em: new Date().toISOString() }];
        await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
        // registro no negócio (acurácia da curadoria): quem o cliente recusou e quem entrou no lugar
        if (reg.hubspot?.negocioId) {
          nota(reg.hubspot.negocioId, `MESA DE CURADORIA (LP grátis): o cliente trocou ${palestrante} por ${novo.nome}.`)
            .catch(e => console.error('nota da troca falhou:', e.message));
        }
        // (Márcio, 10/12/2026) nome novo apareceu para o cliente: avisa o palestrante (depois da resposta)
        waitUntil(avisarIndicados({ ...reg, id }, [atuais[idx]]));
        return res.status(200).json({ ok: true, indicacao: paraCliente({ indicacoes: [atuais[idx]] }).indicacoes[0], temReserva: fila.length > 0 });
      } finally {
        await redis().del(`ac:troca:${id}`).catch(() => {});
      }
    }

    // Refazer: os 3 atuais saem de cena e a automação é acionada de novo pela
    // observação. Os nomes recusados ficam registrados para não voltarem.
    if (acao === 'refazer') {
      if (!reg.resultado) return res.status(409).json({ erro: 'ainda não há curadoria para refazer' });
      const feitas = reg.refacoes || 0;
      if (feitas >= MAX_REFACOES) {
        return res.status(429).json({ erro: 'limite de refações atingido', limite: MAX_REFACOES });
      }

      // O cliente pode MANTER até MAX_MANTER nomes que gostou; os demais são trocados.
      const atuais = reg.resultado.indicacoes;
      const querManter = new Set((Array.isArray(manter) ? manter : []).map(n => String(n || '').trim()).filter(Boolean));
      const mantidos = atuais.filter(i => querManter.has(i.nome)).slice(0, ehMesa(reg) ? N_INDICACOES - 1 : MAX_MANTER);
      const nomesMantidos = mantidos.map(i => i.nome);
      const recusados = atuais.filter(i => !nomesMantidos.includes(i.nome)).map(i => i.nome);
      if (!recusados.length) return res.status(400).json({ erro: 'selecione ao menos um nome para trocar' });

      // (Renato, 11/12/2026) a pessoa pode ajustar o briefing antes de refazer
      const PODE_EDITAR = ['macroTema', 'microTema', 'publicoAlvo', 'formato', 'data', 'orcamento'];
      const novoBf = (corpo && typeof corpo.briefingNovo === 'object' && corpo.briefingNovo) || {};
      const editados = [];
      for (const k of PODE_EDITAR) {
        const v = String(novoBf[k] ?? '').trim().slice(0, 300);
        if (v && v !== String(reg.briefing?.[k] ?? '').trim()) { reg.briefing = { ...(reg.briefing || {}), [k]: v }; editados.push(k); }
      }
      const ajuste = String((corpo && corpo.ajuste) || '').trim().slice(0, 1000);
      if (ajuste || editados.length) reg.ajustesRefacao = [...(reg.ajustesRefacao || []), { em: new Date().toISOString(), campos: editados, ajuste }];
      reg.descartados = [...new Set([...(reg.descartados || []), ...recusados])];
      reg.mantidos = mantidos;   // preservados com foto/justificativa/id_contato p/ a lista final
      reg.refacoes = feitas + 1;
      delete reg.resultado;
      reg.refeitoEm = new Date().toISOString();   // reinicia o relógio do timeout p/ esta refação
      // NÃO zera reg.pago: quem passou pelo gate segue liberado a sessão inteira.
      await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);

      // a automação não pode repetir NEM os recusados NEM os mantidos (senão traria de novo
      // um que o cliente já tem na lista). Exclui os dois conjuntos.
      const excluir = [...new Set([...reg.descartados, ...nomesMantidos])];

      // Refação no MESMO negócio (não cria um segundo): re-emite a nota do briefing +
      // NAO_REPETIR e aciona o webhook do n8n na mão (a 2ª observação não re-dispara o gatilho
      // do HubSpot). O negócio vai para "Curadorias finalizadas", onde fica o resultado da refação.
      const dealId = reg.hubspot?.negocioId;
      if (dealId) {
        try {
          await nota(dealId, [
            notaDoBriefing(reg.briefing || {}, null, id),
            '',
            `— REFAÇÃO ${reg.refacoes} de ${MAX_REFACOES} —`,
            nomesMantidos.length ? `O cliente MANTEVE: ${nomesMantidos.join(', ')} (não repita esses).` : '',
            editados.length ? `O cliente EDITOU o briefing antes de refazer (${editados.join(', ')}): use o briefing acima, que já está atualizado.` : '',
            ajuste ? `PEDIDO DO CLIENTE PARA OS NOVOS NOMES: ${ajuste}` : '',
            'Gere nomes DIFERENTES para o mesmo briefing. NÃO repita os palestrantes já apresentados:',
            ...excluir.map(n => `- ${n}`),
            // marcador legível por máquina: o node "Unifica 6" lê os nomes entre colchetes p/ excluir.
            `NAO_REPETIR: [${excluir.join(' | ')}]`,
            '',
            `Regravar a propriedade ${PROP_NOMES} com as novas indicações. Curadoria: ${id}`,
          ].filter(Boolean).join('\n'));
          if (editados.length) { try { await atualizarPropsBriefing(dealId, reg.briefing); } catch (e) { console.error('briefing editado na refação: negócio não atualizado', e.message); } }
          await limparNomesDoNegocio(dealId);        // zera os nomes antigos (senão um sobra e aparece na hora)
          await dispararWebhookCuradoria(dealId);    // regenera no mesmo negócio (sem depender do gatilho)
          await finalizarCuradoria(dealId);          // negócio -> "Curadorias finalizadas"
        } catch (e) {
          console.error('nota/disparo de refação falhou:', e.message);
        }
      }
      return res.status(200).json({ ok: true, refacoes: reg.refacoes, restantes: MAX_REFACOES - reg.refacoes, mantidos: nomesMantidos });
    }

    // Disponibilidade + orçamento: um botão POR nome. Vale pelos dois juntos (é a mesma
    // decisão pra quem está do outro lado). Cada envio cria um item de linha no negócio,
    // o que faz o nome aparecer na consulta de palestrantes pro time disparar a pesquisa.
    //
    // ACUMULATIVO e idempotente por nome: cada palestrante só é processado UMA vez (um
    // segundo pedido do mesmo nome duplicaria item de linha e re-disparia o WhatsApp).
    // Nomes já pedidos são ignorados; só os inéditos entram.
    // Curadoria de LISTA FECHADA: salva o briefing completo do evento no negócio (o cliente
    // preenche na hora de pedir disponibilidade). NÃO re-dispara a IA (a reinscrição do
    // gatilho é única) — só atualiza o negócio p/ a pesquisa de disponibilidade ter os dados.
    if (acao === 'briefing') {
      if (!reg.hubspot?.negocioId) return res.status(409).json({ erro: 'curadoria sem negócio associado' });
      if (reg.origem === 'lp-gratis' && !pelaPSA && !(sess && podeVerCuradoria(sess, reg))) return res.status(401).json({ erro: 'Entre com o seu acesso para continuar.' });
      const c = corpo;
      const campos = ['nome', 'empresa', 'email', 'telefone', 'macroTema', 'macroTemaSecundario', 'microTema', 'publicoAlvo',
        'formato', 'data', 'horario', 'duracao', 'localEvento', 'cidade', 'local',
        'orcamento', 'vendaIngresso', 'motivacao', 'sentimento', 'palestranteDesejado', 'empresaPalestra', 'briefing'];
      const bf = { ...(reg.briefing || {}) };
      for (const k of campos) if (c[k] !== undefined && String(c[k]).trim() !== '') bf[k] = String(c[k]).trim();
      reg.briefing = bf;
      if (c.estado !== undefined && String(c.estado).trim()) bf.estado = String(c.estado).trim();
      reg.briefing = bf;
      reg.briefingCompleto = true;
      await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
      try { await anexarBriefingAoNegocio(reg.hubspot.negocioId, bf, id); }
      catch (e) { console.error('anexar briefing (lista fechada) falhou:', e.message); }
      return res.status(200).json({ ok: true, briefingCompleto: true });
    }

    // Essencial: palestrante pedido pelo cliente acima do teto -> negócio de cotação no B2B
    if (acao === 'cotacao') {
      const alvo = String((Array.isArray(palestrantes) ? palestrantes[0] : palestrantes) || '').trim();
      const k = chaveDeNome(alvo);
      const nome = (reg.acimaDoTeto || []).find((n) => chaveDeNome(n) === k);
      if (!nome) return res.status(400).json({ erro: 'Este palestrante não está entre os que passaram da faixa.' });
      reg.cotacoes = reg.cotacoes || {};
      if (reg.cotacoes[nome]) return res.status(200).json({ ok: true, jaPedido: true, cotacoes: Object.keys(reg.cotacoes) });
      if (!reg.hubspot?.negocioId) return res.status(409).json({ erro: 'Não conseguimos registrar agora. Fale com um curador da PSA.' });
      const url = `https://psa-auto-curadoria.vercel.app/ferramenta?id=${id}`;
      const r2 = await criarCotacaoB2B(reg.hubspot.negocioId, reg.briefing || {}, nome, url);
      reg.cotacoes[nome] = { negocioId: r2.negocioId, dono: r2.dono, distribuicao: r2.distribuicao, em: new Date().toISOString() };
      reg.acoes = reg.acoes || [];
      reg.acoes.push({ acao, palestrantes: [nome], em: reg.cotacoes[nome].em });
      await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
      waitUntil(registrarEvento('fora_faixa', { ...reg, id }, { palestrantes: [nome], quem: sess ? (sess.realEmail || sess.email) : (reg.usuario?.email || ''), detalhe: r2.negocioId ? `Negócio de cotação no B2B: https://app.hubspot.com/contacts/49656171/record/0-3/${r2.negocioId}` : '' }));
      return res.status(200).json({ ok: true, cotacoes: Object.keys(reg.cotacoes) });
    }

    // Cliente escolhe quem quer contratar entre os que responderam "disponível". Pode ser mais de
    // um. Não mexe na etapa do negócio: só avisa o closer (nota + tarefa). Equipe PSA vê o
    // botão mas não escolhe no lugar do cliente (Renato, 03/12/2026).
    if (acao === 'escolher') {
      if (sess.superAdmin || sess.suporte) return res.status(403).json({ erro: 'Só o cliente pode escolher o palestrante.' });
      if (!reg.pago) return res.status(402).json({ erro: 'disponível após a liberação da curadoria' });
      const alvo = String((Array.isArray(palestrantes) ? palestrantes[0] : palestrantes) || palestrante || '').trim();
      const ind = (reg.resultado?.indicacoes || []).find((i) => i.nome === alvo);
      if (!ind) return res.status(400).json({ erro: 'Este palestrante não está nesta curadoria.' });
      if (!(reg.disponibilidade?.palestrantes || []).includes(ind.nome)) {
        return res.status(409).json({ erro: 'Peça a disponibilidade deste palestrante antes de escolher.' });
      }
      if (reg.escolhidos && reg.escolhidos[ind.nome]) return res.status(200).json({ ok: true, jaEscolhido: true, escolhidos: Object.keys(reg.escolhidos) });
      if (!reg.hubspot?.negocioId) return res.status(409).json({ erro: 'Não conseguimos registrar agora. Fale com um curador da PSA.' });
      const respTodas = await respostasDisponibilidade(reg.hubspot.negocioId);
      const resp = respTodas[(await idsDasRespostas(respTodas, [ind]))[ind.nome]];
      if (!resp || resp.disponivel !== true) {
        return res.status(409).json({ erro: 'Este palestrante ainda não confirmou disponibilidade para a data.' });
      }
      const quem = (sess.realEmail || sess.email || '') + (pelaPSA ? ' (equipe PSA, em nome do cliente)' : '');
      const em = new Date().toISOString();
      let aviso = {};
      try { aviso = await avisarCloserEscolha(reg.hubspot.negocioId, [ind.nome], quem, id); }
      catch (e) {
        console.error('aviso ao closer falhou:', e.message);
        return res.status(502).json({ erro: 'Não conseguimos registrar sua escolha agora. Tente de novo em instantes.' });
      }
      // relê antes de gravar: dois cliques seguidos não podem apagar um ao outro
      try { const fresco = JSON.parse((await redis().get(chave(id))) || 'null'); if (fresco) reg = fresco; }
      catch (e) { console.error('releitura antes de gravar a escolha falhou:', e.message); }
      reg.escolhidos = { ...(reg.escolhidos || {}), [ind.nome]: { em, por: quem, tarefa: aviso.tarefa || null, closer: aviso.dono || null } };
      reg.acoes = reg.acoes || [];
      reg.acoes.push({ acao, palestrantes: [ind.nome], em, ...(pelaPSA ? { pelaPSA: sess.realEmail || sess.email } : {}) });
      await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
      waitUntil(registrarEvento('quero_contratar', { ...reg, id }, { palestrantes: [ind.nome], quem, detalhe: resp.valor ? `Valor informado: ${resp.valor}` : '' }));
      return res.status(200).json({ ok: true, escolhidos: Object.keys(reg.escolhidos) });
    }

    if (acao === 'disponibilidade') {
      if (!reg.pago) return res.status(402).json({ erro: 'disponível após a liberação da curadoria' });
      // conta da LP grátis sem CNPJ (Renato, 08/12/2026): o CNPJ entra aqui, que é quando a PSA precisa dele
      if (!pelaPSA && ehProvisoria(sess.doc)) {
        if (!String(corpo.documento || '').replace(/\D/g, '')) {
          return res.status(428).json({ precisaCnpj: true, erro: 'Para pedir a agenda, precisamos do CNPJ da empresa: a proposta e o contrato saem no nome dela.' });
        }
        const m = await migrarProvisoria(sess, corpo.sessao, { documento: corpo.documento, empresa: corpo.empresa });
        if (!m.ok) return res.status(m.campo ? 428 : 409).json({ precisaCnpj: !!m.campo, campo: m.campo || '', erro: m.erro });
        sess = await lerSessao(corpo.sessao);
        reg = JSON.parse((await redis().get(chave(id))) || 'null') || reg;
        if (!sess) return res.status(401).json({ precisaLogin: true, erro: 'Entre de novo para continuar.' });
      }
      // LP grátis: sem formato, horário, duração e cidade o pedido não sai (a tela pede antes)
      if (reg.origem === 'lp-gratis' && !reg.nomesDoCliente && faltaEvento(reg.briefing).length) {   // equipe PSA também: o palestrante precisa dos dados
        return res.status(428).json({ precisaEvento: true, faltam: faltaEvento(reg.briefing), erro: 'Antes de pedir a agenda, conte o formato, o horário, a duração e a cidade do evento.' });
      }
      // lista fechada: sem briefing completo, não dispara (a pesquisa iria sem dados do evento).
      if (reg.nomesDoCliente && !reg.briefingCompleto) {
        return res.status(428).json({ erro: 'Para pedir disponibilidade, precisamos do briefing completo do evento.', precisaBriefing: true });
      }

      const pedidos = [...new Set((Array.isArray(palestrantes) ? palestrantes : [])
        .map(n => String(n || '').trim()).filter(Boolean))];
      if (!pedidos.length) return res.status(400).json({ erro: 'selecione ao menos um palestrante' });

      const jaFeitos = new Set((reg.disponibilidade?.palestrantes) || []);
      const novos = pedidos.filter(n => !jaFeitos.has(n));

      // só nomes que esta curadoria realmente indicou — a lista vem do cliente.
      // Usamos os OBJETOS das indicações (não só o nome) porque é neles que viaja o
      // id_contato que a IA Curadoria gravou (Caminho A) — é o que o disparo precisa.
      const indicacoesEscolhidas = (reg.resultado?.indicacoes || []).filter(i => novos.includes(i.nome));
      const validos = indicacoesEscolhidas.map(i => i.nome);
      if (!validos.length) {
        // nada novo (nome já pedido, ou fora da curadoria): devolve o estado atual
        return res.status(200).json({ ok: true, jaEnviado: true, palestrantes: [...jaFeitos] });
      }

      // limite de pedidos aguardando resposta, por usuário (ver pedidosDispEmAberto)
      // pedido da PSA conta para o CLIENTE (é pedido dele aguardando resposta), mas não é barrado pelo limite
      const dono = donoDoPedido(reg, pelaPSA ? null : sess);
      if (reg.documento && !pelaPSA) {
        const aberto = await pedidosDispEmAberto(dono);
        const livres = aberto.limite - aberto.pendentes.length;
        if (validos.length > livres) {
          return res.status(429).json({
            ...placarDisp(aberto),
            erro: `Você já tem ${aberto.pendentes.length} pedido${aberto.pendentes.length === 1 ? '' : 's'} de disponibilidade aguardando resposta, e o limite é ${aberto.limite}. Assim que um palestrante responder, você pode pedir o próximo.`,
          });
        }
      }

      // nome do curador humano JÁ é item de linha no negócio (foi assim que entrou): não duplica
      const doHumano = indicacoesEscolhidas.filter(i => i.curadorHumano).map(i => i.nome);
      const paraCriar = validos.filter(n => !doHumano.includes(n));
      let itens = { vinculados: [], semProduto: paraCriar };
      let disparo = { disparados: [], semContato: [], semTelefone: [], jaDisparado: [], falhas: [] };
      if (reg.hubspot?.negocioId) {
        const criados = paraCriar.length
          ? await criarItensDeLinha(reg.hubspot.negocioId, indicacoesEscolhidas.filter(i => paraCriar.includes(i.nome)))
          : { vinculados: [], semProduto: [], ids: [] };
        reg.itensDaFerramenta = [...(reg.itensDaFerramenta || []), ...(criados.ids || [])];
        itens = { vinculados: criados.vinculados, semProduto: criados.semProduto };
        // dispara a pesquisa de disponibilidade (WhatsApp) reaproveitando o pipeline do
        // palestrantes-app: staging pesq_* + pesq_disparar=true no contato de cada
        // palestrante; o workflow do HubSpot envia e cria o tíquete. Nunca derruba o pedido.
        try {
          disparo = await dispararDisponibilidade(reg.hubspot.negocioId, indicacoesEscolhidas, reg.briefing || {}, datas);
        } catch (e) {
          console.error('disparo de disponibilidade falhou:', e.message);
        }
      }

      // Cliente que clica vários nomes em seguida dispara pedidos em paralelo, e cada um leva
      // segundos (item de linha + WhatsApp). Gravar o `reg` lido no início apagava os pedidos
      // que terminaram no meio (COCAPEC, 02/12/2026: pediu 5, ficaram 2 marcados). Relê o
      // registro agora e soma em cima dele.
      try {
        const fresco = JSON.parse((await redis().get(chave(id))) || 'null');
        if (fresco) {
          const novosItens = (reg.itensDaFerramenta || []).filter(x => !(fresco.itensDaFerramenta || []).includes(x));
          fresco.itensDaFerramenta = [...(fresco.itensDaFerramenta || []), ...novosItens];
          fresco.disponibilidade = { ...(fresco.disponibilidade || {}), palestrantes: [...new Set([...(fresco.disponibilidade?.palestrantes || []), ...jaFeitos])] };
          fresco.acoes = fresco.acoes || [];
          reg = fresco;
        }
      } catch (e) { console.error('releitura antes de gravar a disponibilidade falhou:', e.message); }
      reg.disponibilidade = {
        palestrantes: [...new Set([...(reg.disponibilidade?.palestrantes || []), ...jaFeitos, ...validos])],   // acumula todos os já pedidos
        datas: datas || reg.disponibilidade?.datas || null,
        em: new Date().toISOString(),
        ...itens, disparo,
      };
      reg.acoes.push({ acao, palestrantes: validos, datas, em: reg.disponibilidade.em, ...(pelaPSA ? { pelaPSA: sess.realEmail || sess.email } : {}) });
      await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);
      try { await registrarPedidosDisp(dono, id, validos, reg.disponibilidade.em); }
      catch (e) { console.error('registrar pedido no limite falhou:', e.message); }
      waitUntil(registrarEvento('disp_pedido', { ...reg, id }, { palestrantes: validos, quem: (sess?.realEmail || sess?.email || reg.usuario?.email || '') + (pelaPSA ? ' (equipe PSA, em nome do cliente)' : ''), detalhe: datas ? `Datas: ${datas}` : '' }));

      if (reg.hubspot?.negocioId) {
        try {
          await nota(reg.hubspot.negocioId, [
            pelaPSA
              ? `AUTO CURADORIA — EQUIPE PSA (${sess.realEmail || sess.email}) SOLICITOU DISPONIBILIDADE DE DATA E ORÇAMENTO EM NOME DO CLIENTE.`
              : 'AUTO CURADORIA — CLIENTE SOLICITOU DISPONIBILIDADE DE DATA E ORÇAMENTO.',
            `Palestrantes escolhidos: ${validos.join(', ')}`,
            datas ? `Datas: ${datas}` : '',
            itens.vinculados.length ? `Itens de linha criados: ${itens.vinculados.join(', ')}` : '',
            doHumano.length ? `Já eram item de linha (curador humano): ${doHumano.join(', ')}` : '',
            // sem produto resolvido o nome não entra na consulta de palestrantes;
            // se ficar só no log, ninguém checa a disponibilidade desse nome
            itens.semProduto.length
              ? `ATENÇÃO — sem produto correspondente, vincular à mão: ${itens.semProduto.join(', ')}`
              : '',
            disparo.disparados.length ? `WhatsApp de disponibilidade disparado para: ${disparo.disparados.join(', ')}` : '',
            disparo.jaDisparado.length ? `Já havia disparo com a mesma data/local (não repetido): ${disparo.jaDisparado.join(', ')}` : '',
            disparo.semContato.length ? `ATENÇÃO — sem id_contato, WhatsApp NÃO disparado (verificar): ${disparo.semContato.join(', ')}` : '',
            disparo.semTelefone.length ? `ATENÇÃO — contato sem telefone, WhatsApp NÃO disparado: ${disparo.semTelefone.join(', ')}` : '',
            disparo.falhas.length ? `ATENÇÃO — falha ao disparar WhatsApp: ${disparo.falhas.join(', ')}` : '',
            `Prazo combinado com o cliente: até 24h.`,
            `Curadoria: ${id}`,
          ].filter(Boolean).join('\n'));
        } catch (e) {
          console.error('nota de disponibilidade falhou:', e.message);
        }
      }
      return res.status(200).json({ ok: true, ...itens });
    }

    if (!ACOES[acao]) return res.status(400).json({ erro: 'ação desconhecida' });
    // viabilidade e orçamento são entregas do produto pago; falar com curador é sempre livre
    if (acao !== 'curador' && !reg.pago) return res.status(402).json({ erro: 'disponível após a liberação da curadoria' });

    reg.acoes.push({ acao, palestrante, datas, mensagem, em: new Date().toISOString() });
    await redis().set(chave(id), JSON.stringify(reg), 'EX', 60 * 60 * 24 * 90);

    if (reg.hubspot?.negocioId) {
      try {
        await nota(reg.hubspot.negocioId, [
          ACOES[acao],
          palestrante ? `Palestrante: ${palestrante}` : '',
          datas ? `Datas: ${datas}` : '',
          mensagem ? `Mensagem: ${mensagem}` : '',
          `Curadoria: ${id}`,
        ].filter(Boolean).join('\n'));
      } catch (e) {
        console.error('nota no HubSpot falhou:', e.message);
      }
      if (acao === 'curador') {
        try {
          const b = reg.briefing || {};
          await avisarDonaCurador(reg.hubspot.negocioId, id, [b.nome, b.email && `<${b.email}>`].filter(Boolean).join(' '));
        } catch (e) { console.error('aviso de curador falhou:', e.message); }
      }
    }
    return res.status(200).json({ ok: true });
  }

  res.status(405).json({ erro: 'método não suportado' });
}
