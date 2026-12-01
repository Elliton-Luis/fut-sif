(() => {
  'use strict';

  const PEER_CDN = 'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js';
  const PREFIX = 'cabecadebola-v1-';
  const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ];

  let peerScriptPromise = null;
  function loadPeerJS() {
    if (window.Peer) return Promise.resolve(window.Peer);
    if (peerScriptPromise) return peerScriptPromise;
    peerScriptPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = PEER_CDN;
      s.async = true;
      s.onload = () => window.Peer ? resolve(window.Peer) : reject(new Error('PeerJS indisponível'));
      s.onerror = () => { peerScriptPromise = null; reject(new Error('Falha ao carregar rede P2P')); };
      document.head.append(s);
    });
    return peerScriptPromise;
  }

  function randomCode(len = 4) {
    let out = '';
    for (let i = 0; i < len; i++) out += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    return out;
  }

  let peer = null;
  let conn = null;
  let role = null; // 'host' | 'guest'
  let roomCode = '';
  let pingMs = null;
  let pingTimer = 0;
  let handlers = {};

  function emit(name, payload) {
    handlers[name]?.(payload);
  }

  function stopPing() {
    clearInterval(pingTimer);
    pingTimer = 0;
    pingMs = null;
    emit('ping', null);
  }

  function startPing() {
    stopPing();
    const sendPing = () => {
      if (!conn?.open) return;
      send({ t: 'ping', ts: performance.now() });
    };
    sendPing();
    pingTimer = setInterval(sendPing, 1500);
  }

  function attachConnection(c) {
    if (conn && conn !== c) {
      try { conn.close(); } catch {}
    }
    conn = c;
    const onOpen = () => {
      emit('status', { state: 'connected', role, code: roomCode });
      startPing();
    };
    if (c.open) onOpen();
    else c.on('open', onOpen);

    c.on('data', msg => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.t === 'ping') { send({ t: 'pong', ts: msg.ts }); return; }
      if (msg.t === 'pong') {
        pingMs = Math.max(1, Math.round(performance.now() - msg.ts));
        emit('ping', pingMs);
        return;
      }
      emit('data', msg);
    });

    c.on('close', () => {
      if (conn !== c) return;
      stopPing();
      conn = null;
      emit('status', { state: 'disconnected', role, code: roomCode, message: 'O outro jogador desconectou.' });
    });

    c.on('error', err => {
      emit('status', { state: 'error', message: err?.message || 'Erro na conexão P2P.' });
    });
  }

  function disconnect(silent = false) {
    stopPing();
    const wasActive = Boolean(peer || conn);
    if (conn) { try { conn.close(); } catch {} conn = null; }
    if (peer) { try { peer.destroy(); } catch {} peer = null; }
    role = null;
    roomCode = '';
    if (!silent && wasActive) emit('status', { state: 'idle' });
  }

  async function createRoom() {
    disconnect(true);
    role = 'host';
    emit('status', { state: 'connecting', message: 'Criando sala P2P...' });
    let Peer;
    try { Peer = await loadPeerJS(); }
    catch (err) {
      role = null;
      emit('status', { state: 'error', message: err.message });
      return;
    }

    const attempt = (tries = 0) => {
      roomCode = randomCode(4);
      const p = new Peer(PREFIX + roomCode, {
        debug: 0,
        config: { iceServers: ICE_SERVERS },
      });
      peer = p;

      p.on('open', () => {
        if (peer !== p) return;
        emit('status', { state: 'waiting', role: 'host', code: roomCode });
      });

      p.on('connection', c => {
        if (peer !== p) return;
        if (conn?.open) { try { c.close(); } catch {} return; }
        attachConnection(c);
      });

      p.on('error', err => {
        if (peer !== p) return;
        if (err?.type === 'unavailable-id' && tries < 4) {
          try { p.destroy(); } catch {}
          attempt(tries + 1);
          return;
        }
        emit('status', { state: 'error', message: 'Erro ao criar sala. Tente novamente.' });
      });
    };
    attempt();
  }

  async function joinRoom(rawCode) {
    const code = String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    if (code.length < 4) {
      emit('status', { state: 'error', message: 'Digite o código de 4 letras da sala.' });
      return;
    }
    disconnect(true);
    role = 'guest';
    roomCode = code;
    emit('status', { state: 'connecting', message: `Conectando na sala ${code}...` });
    let Peer;
    try { Peer = await loadPeerJS(); }
    catch (err) {
      role = null;
      emit('status', { state: 'error', message: err.message });
      return;
    }

    const p = new Peer({
      debug: 0,
      config: { iceServers: ICE_SERVERS },
    });
    peer = p;

    let timeout = setTimeout(() => {
      if (peer === p && !conn?.open) {
        disconnect(true);
        emit('status', { state: 'error', message: `Sala ${code} não encontrada ou sem resposta.` });
      }
    }, 12000);

    p.on('open', () => {
      if (peer !== p) return;
      // UDP-style WebRTC DataChannel: unordered, no retransmits for lowest latency.
      const c = p.connect(PREFIX + code, { reliable: false, serialization: 'json' });
      c.on('open', () => clearTimeout(timeout));
      attachConnection(c);
    });

    p.on('error', err => {
      if (peer !== p) return;
      clearTimeout(timeout);
      const msg = err?.type === 'peer-unavailable'
        ? `Sala ${code} não encontrada.`
        : 'Não foi possível conectar. Tente novamente.';
      emit('status', { state: 'error', message: msg });
    });
  }

  function send(msg) {
    if (!conn?.open) return false;
    try { conn.send(msg); return true; }
    catch { return false; }
  }

  window.arenaOnline = {
    createRoom,
    joinRoom,
    disconnect,
    send,
    on(map) { handlers = { ...handlers, ...map }; },
    get connected() { return Boolean(conn?.open); },
    get role() { return role; },
    get code() { return roomCode; },
    get ping() { return pingMs; },
  };
})();
