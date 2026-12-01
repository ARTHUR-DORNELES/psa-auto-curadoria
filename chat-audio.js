// Chat do Santiago com RESPOSTA EM ÁUDIO (página /auto-curadoria-audio).
//
// Mesma ferramenta, mesmas perguntas: este arquivo só é carregado nesse endereço (ver o fim do
// script do ferramenta.html) e se encaixa nas funções globais do chat:
//  - cada pergunta ganha o botão "Responder falando": clica, fala, clica de novo e o áudio vai;
//  - o áudio é transcrito no psa-ia-board (a LP não tem chave da OpenAI) e entra no chat como se
//    a pessoa tivesse digitado (o /api/chat já entende resposta livre);
//  - um checklist ao lado do Santiago marca o que já foi respondido.
// Fica num arquivo à parte de propósito: o ferramenta.html também vira o embed.js da LP de
// produção, e nada daqui deve chegar lá.
(function () {
  'use strict';

  var TRANSCREVER = 'https://psa-ia-board.vercel.app/api/auto-curadoria/transcrever';
  var MAX_SEG = 120;

  // ── estilo (escopado em #chat; inline aqui pra não passar pelo build do embed) ──
  var css = [
    '#chat .aud{flex-basis:100%;display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-bottom:6px}',
    '#chat .aud-btn{display:inline-flex;align-items:center;gap:10px;border:2px solid var(--psa-orange);background:transparent;color:var(--fg-1);border-radius:var(--r-pill);padding:11px 20px;font:inherit;font-size:15px;font-weight:700;cursor:pointer;transition:all .2s var(--ease)}',
    '#chat .aud-btn:hover{background:var(--psa-orange);color:#fff}',
    '#chat .aud-btn.gravando{background:#d93025;border-color:#d93025;color:#fff}',
    '#chat .aud-btn:disabled{opacity:.6;cursor:wait}',
    '#chat .aud-ponto{width:10px;height:10px;border-radius:50%;background:#fff;animation:audPulso 1s infinite}',
    '@keyframes audPulso{0%,100%{opacity:1}50%{opacity:.25}}',
    '#chat .aud-nivel{display:inline-flex;align-items:flex-end;gap:3px;height:20px}',
    '#chat .aud-nivel i{display:block;width:4px;height:4px;border-radius:2px;background:#fff;transition:height .08s linear}',
    '#chat .aud-cancelar{background:none;border:0;color:var(--fg-3);text-decoration:underline;cursor:pointer;font:inherit;font-size:13px}',
    '#chat .aud-dica{font-size:12.5px;color:var(--fg-3)}',
    '#chat .aud-erro{font-size:13px;color:#ff8a66;flex-basis:100%}',
    '#chat .aud-ou{flex-basis:100%;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:var(--fg-3);margin:4px 0 2px}',
    '#chat .ck{margin-top:var(--s-5);width:200px;border:1px solid var(--border);border-radius:12px;background:#ffffff05;padding:12px 14px}',
    '#chat .ck-topo{display:flex;justify-content:space-between;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--fg-2);margin-bottom:8px}',
    '#chat .ck-barra{height:5px;border-radius:99px;background:#ffffff14;overflow:hidden;margin-bottom:10px}',
    '#chat .ck-barra i{display:block;height:100%;width:0;background:var(--psa-orange);transition:width .4s var(--ease)}',
    '#chat .ck ul{list-style:none;margin:0;padding:0;display:grid;gap:5px}',
    '#chat .ck li{display:flex;gap:8px;align-items:center;font-size:12.5px;color:var(--fg-3);line-height:1.3}',
    '#chat .ck li b{display:inline-flex;align-items:center;justify-content:center;flex:none;width:16px;height:16px;border-radius:50%;border:1.5px solid var(--border-strong);font-size:10px;color:transparent;transition:all .3s var(--ease)}',
    '#chat .ck li.ok{color:var(--fg-1)}',
    '#chat .ck li.ok b{background:#16a34a;border-color:#16a34a;color:#fff}',
    '#chat .ck li.agora{color:var(--fg-1);font-weight:700}',
    '#chat .ck li.agora b{border-color:var(--psa-orange)}',
    '@media(max-width:680px){#chat .ck{width:auto;max-width:340px}}',
    '#chat .aud-mic{flex-basis:100%;display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--fg-3)}',
    '#chat .aud-mic select{flex:0 1 320px;min-width:0;background:#ffffff0f;color:var(--fg-1);border:1px solid var(--border-strong);border-radius:8px;padding:5px 8px;font:inherit;font-size:12.5px}',
    '#chat .aud-mic button{background:none;border:0;color:var(--fg-3);text-decoration:underline;cursor:pointer;font:inherit;font-size:12.5px;padding:0}',
  ].join('\n');
  var st = document.createElement('style');
  st.textContent = css;
  document.head.appendChild(st);

  // ── checklist ──
  // mesmos campos que o /api/chat considera obrigatórios (+ relato e data), na ordem da conversa
  var ITENS = [
    ['contato', 'Seus dados de contato'],
    ['relato', 'Sobre o evento'],
    ['empresaPalestra', 'Empresa da palestra'],
    ['macroTema', 'Tema'],
    ['publicoAlvo', 'Público'],
    ['motivacao', 'Motivação'],
    ['sentimento', 'Como o público deve sair'],
    ['data', 'Data'],
    ['horario', 'Horário'],
    ['duracao', 'Duração'],
    ['localEvento', 'Local'],
    ['estado', 'Estado'],
    ['cidade', 'Cidade'],
    ['orcamento', 'Orçamento'],
    ['vendaIngresso', 'Venda de ingresso'],
    ['palestranteDesejado', 'Palestrante em mente'],
  ];

  function pulados() {
    var p = [];
    try {
      if (chatModo === 'projeto') p = ['macroTema', 'orcamento', 'horario', 'duracao'];
      else if (typeof ehEssencial === 'function' && ehEssencial()) p = ['orcamento'];
    } catch (e) { /* sem modo: mostra tudo */ }
    return p;
  }

  function respondido(chave, s) {
    if (chave === 'contato') return !!(s.nome && s.email && s.telefone);
    if (chave === 'relato') return !!(s._relato || s.contexto);
    if (chave === 'data') return !!(s.data || s._dataOk);
    return !!(s[chave] && String(s[chave]).trim());
  }

  function caixaChecklist() {
    var c = document.getElementById('ckBriefing');
    if (c) return c;
    var cab = document.querySelector('#chat .santi-header');
    if (!cab) return null;
    c = document.createElement('div');
    c.id = 'ckBriefing';
    c.className = 'ck';
    c.innerHTML = '<div class="ck-topo"><span>Briefing</span><span id="ckConta"></span></div><div class="ck-barra"><i id="ckBarra"></i></div><ul id="ckLista"></ul>';
    cab.appendChild(c);
    return c;
  }

  function atualizarChecklist() {
    var s = {};
    try { s = chatSlots || {}; } catch (e) { return; }
    // só aparece quando o briefing começou de verdade (passou da escolha palestra/evento)
    var comecou = false;
    try { comecou = chatHist.length > 0; } catch (e) { /* nada */ }
    var c = caixaChecklist();
    if (!c) return;
    c.style.display = comecou ? '' : 'none';
    var pul = pulados();
    var agora = '';
    try { agora = campoAtual || ''; } catch (e) { /* nada */ }
    var itens = ITENS.filter(function (i) { return pul.indexOf(i[0]) < 0; });
    var feitos = 0;
    var html = itens.map(function (i) {
      var ok = respondido(i[0], s);
      if (ok) feitos++;
      var classe = ok ? 'ok' : (i[0] === agora || (agora === 'relato' && i[0] === 'relato') ? 'agora' : '');
      return '<li class="' + classe + '"><b>✓</b>' + i[1] + '</li>';
    }).join('');
    document.getElementById('ckLista').innerHTML = html;
    document.getElementById('ckConta').textContent = feitos + '/' + itens.length;
    document.getElementById('ckBarra').style.width = Math.round((feitos / itens.length) * 100) + '%';
  }

  // ── gravação ──
  var gravador = null, pedacos = [], fluxo = null, inicio = 0, relogio = null, ctxAudio = null, rafNivel = 0, cancelado = false;

  // ── microfone escolhido ──
  // sem escolha, o navegador usa o padrão do sistema, que muitas vezes é o do notebook e não o do
  // fone (aconteceu no teste de 01/12). A escolha fica salva neste navegador.
  var MIC_CHAVE = 'psa-ac-mic';
  function micSalvo() { try { return localStorage.getItem(MIC_CHAVE) || ''; } catch (e) { return ''; } }
  function salvarMic(id) { try { localStorage.setItem(MIC_CHAVE, id); } catch (e) { /* só nesta visita */ } }
  function restricoes(id) {
    var a = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    if (id) a.deviceId = { exact: id };
    return { audio: a };
  }
  async function abrirMicrofone() {
    var id = micSalvo();
    try {
      return await navigator.mediaDevices.getUserMedia(restricoes(id));
    } catch (e) {
      // microfone salvo não existe mais (fone desconectado): volta pro padrão
      if (id && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')) {
        salvarMic('');
        return await navigator.mediaDevices.getUserMedia(restricoes(''));
      }
      throw e;
    }
  }
  async function listarMics() {
    try {
      var d = await navigator.mediaDevices.enumerateDevices();
      return d.filter(function (x) { return x.kind === 'audioinput' && x.deviceId && x.deviceId !== 'default'; });
    } catch (e) { return []; }
  }

  function montarSeletorMic(box) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    var linha = document.createElement('div');
    linha.className = 'aud-mic';
    box.appendChild(linha);
    async function desenhar() {
      var mics = await listarMics();
      var semNomes = !mics.length || mics.every(function (m) { return !m.label; });
      linha.innerHTML = '';
      if (semNomes) {
        // os nomes só aparecem depois de liberar o microfone uma vez
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = 'escolher microfone';
        b.onclick = async function () {
          try {
            var t = await navigator.mediaDevices.getUserMedia({ audio: true });
            t.getTracks().forEach(function (x) { x.stop(); });
          } catch (e) { /* bloqueado: o botão de gravar avisa */ }
          desenhar();
        };
        linha.appendChild(document.createTextNode('Microfone: padrão do sistema ·'));
        linha.appendChild(b);
        return;
      }
      var atual = micSalvo();
      if (!mics.some(function (m) { return m.deviceId === atual; })) atual = '';
      var sel = document.createElement('select');
      sel.setAttribute('aria-label', 'Microfone');
      var op0 = document.createElement('option');
      op0.value = '';
      op0.textContent = 'Padrão do sistema';
      sel.appendChild(op0);
      mics.forEach(function (m, i) {
        var o = document.createElement('option');
        o.value = m.deviceId;
        o.textContent = m.label || ('Microfone ' + (i + 1));
        sel.appendChild(o);
      });
      sel.value = atual;
      sel.onchange = function () { salvarMic(sel.value); };
      linha.appendChild(document.createTextNode('Microfone:'));
      linha.appendChild(sel);
    }
    desenhar();
    box._redesenharMic = desenhar;
  }

  function tipoAudio() {
    var opcoes = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
    for (var i = 0; i < opcoes.length; i++) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(opcoes[i])) return opcoes[i];
    }
    return '';
  }

  function ultimaPergunta() {
    try {
      for (var i = chatHist.length - 1; i >= 0; i--) if (chatHist[i].role === 'santiago') return chatHist[i].content || '';
    } catch (e) { /* nada */ }
    return '';
  }

  function paraTudo() {
    clearInterval(relogio);
    cancelAnimationFrame(rafNivel);
    if (fluxo) fluxo.getTracks().forEach(function (t) { t.stop(); });
    if (ctxAudio) { try { ctxAudio.close(); } catch (e) { /* nada */ } }
    fluxo = null; ctxAudio = null;
  }

  function blobParaBase64(blob) {
    return new Promise(function (ok, erro) {
      var r = new FileReader();
      r.onload = function () { ok(String(r.result).replace(/^data:[^,]*,/, '')); };
      r.onerror = erro;
      r.readAsDataURL(blob);
    });
  }

  function montarBotao(area) {
    var box = document.createElement('div');
    box.className = 'aud';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'aud-btn';
    btn.innerHTML = '🎙️ Responder falando';
    var dica = document.createElement('span');
    dica.className = 'aud-dica';
    dica.textContent = 'Clique, fale à vontade e clique de novo para enviar.';
    var erro = document.createElement('span');
    erro.className = 'aud-erro';
    box.appendChild(btn);
    box.appendChild(dica);
    box.appendChild(erro);

    function estadoParado() {
      btn.className = 'aud-btn';
      btn.disabled = false;
      btn.innerHTML = '🎙️ Responder falando';
      dica.textContent = 'Clique, fale à vontade e clique de novo para enviar.';
      var c = box.querySelector('.aud-cancelar');
      if (c) c.remove();
    }

    async function comecar() {
      erro.textContent = '';
      if (!navigator.mediaDevices || !window.MediaRecorder) {
        erro.textContent = 'Este navegador não grava áudio. Responda digitando abaixo.';
        return;
      }
      try {
        fluxo = await abrirMicrofone();
        if (box._redesenharMic) box._redesenharMic();   // depois de liberar, os nomes aparecem
      } catch (e) {
        erro.textContent = 'Não consegui usar o microfone. Libere o acesso no cadeado da barra de endereço.';
        return;
      }
      var tipo = tipoAudio();
      gravador = tipo ? new MediaRecorder(fluxo, { mimeType: tipo }) : new MediaRecorder(fluxo);
      pedacos = [];
      cancelado = false;
      gravador.ondataavailable = function (e) { if (e.data && e.data.size) pedacos.push(e.data); };
      gravador.onstop = enviar;
      gravador.start(250);
      inicio = Date.now();

      btn.className = 'aud-btn gravando';
      btn.innerHTML = '<span class="aud-ponto"></span><span class="aud-txt">Gravando 0:00 · clique para enviar</span><span class="aud-nivel"><i></i><i></i><i></i><i></i><i></i></span>';
      dica.textContent = '';
      var canc = document.createElement('button');
      canc.type = 'button';
      canc.className = 'aud-cancelar';
      canc.textContent = 'cancelar';
      canc.onclick = function () { cancelado = true; if (gravador && gravador.state !== 'inactive') gravador.stop(); };
      box.insertBefore(canc, dica);

      relogio = setInterval(function () {
        var seg = Math.floor((Date.now() - inicio) / 1000);
        var t = btn.querySelector('.aud-txt');
        if (t) t.textContent = 'Gravando ' + Math.floor(seg / 60) + ':' + String(seg % 60).padStart(2, '0') + ' · clique para enviar';
        if (seg >= MAX_SEG && gravador.state !== 'inactive') gravador.stop();
      }, 250);

      // barrinhas de volume: mostram que o microfone está pegando a voz
      try {
        ctxAudio = new (window.AudioContext || window.webkitAudioContext)();
        var an = ctxAudio.createAnalyser();
        an.fftSize = 512;
        ctxAudio.createMediaStreamSource(fluxo).connect(an);
        var buf = new Uint8Array(an.frequencyBinCount);
        var barras = btn.querySelectorAll('.aud-nivel i');
        var passo = function () {
          an.getByteFrequencyData(buf);
          for (var b = 0; b < barras.length; b++) {
            var v = buf[3 + b * 6] / 255;
            barras[b].style.height = Math.max(4, Math.round(v * 20)) + 'px';
          }
          rafNivel = requestAnimationFrame(passo);
        };
        passo();
      } catch (e) { /* sem barrinhas, segue gravando */ }
    }

    async function enviar() {
      var dur = (Date.now() - inicio) / 1000;
      var tipo = (gravador && gravador.mimeType) || 'audio/webm';
      paraTudo();
      if (cancelado) { estadoParado(); return; }
      if (dur < 0.8 || !pedacos.length) {
        estadoParado();
        erro.textContent = 'Não deu pra ouvir. Clique e fale um pouco mais.';
        return;
      }
      btn.className = 'aud-btn';
      btn.disabled = true;
      btn.innerHTML = '⏳ Entendendo o que você disse…';
      var c = box.querySelector('.aud-cancelar');
      if (c) c.remove();
      try {
        var b64 = await blobParaBase64(new Blob(pedacos, { type: tipo }));
        var r = await fetch(TRANSCREVER, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ audio: b64, mime: tipo, pergunta: ultimaPergunta() }),
        });
        var j = await r.json().catch(function () { return {}; });
        if (!r.ok || !j.ok) throw new Error(j.erro || ('HTTP ' + r.status));
        var texto = String(j.texto || '').trim();
        if (!texto) throw new Error('não entendi nada no áudio');
        chatResponder(texto, '🎙️ ' + texto);
      } catch (e) {
        estadoParado();
        erro.textContent = 'Não consegui entender o áudio (' + e.message + '). Tente de novo ou digite.';
      }
    }

    btn.addEventListener('click', function () {
      if (gravador && gravador.state === 'recording') gravador.stop();
      else comecar();
    });

    montarSeletorMic(box);
    area.insertBefore(box, area.firstChild);
    if (area.children.length > 1) {
      var ou = document.createElement('div');
      ou.className = 'aud-ou';
      ou.textContent = 'ou responda por aqui';
      area.insertBefore(ou, box.nextSibling);
    }
  }

  // ── encaixe nas funções do chat ──
  var widgetOriginal = window.chatWidget;
  var turnoOriginal = window.chatTurno;
  if (typeof widgetOriginal !== 'function' || typeof turnoOriginal !== 'function') {
    console.error('[chat-audio] funções do chat não encontradas; modo áudio desligado');
    return;
  }
  window.chatWidget = function (widget) {
    widgetOriginal.apply(this, arguments);
    if (widget) {
      var area = document.getElementById('chatEntrada');
      if (area) montarBotao(area);
    }
    atualizarChecklist();
  };
  window.chatTurno = async function () {
    var r = await turnoOriginal.apply(this, arguments);
    atualizarChecklist();
    return r;
  };
  // se a pessoa sair no meio de uma gravação, solta o microfone
  window.addEventListener('pagehide', paraTudo);
  atualizarChecklist();
})();
