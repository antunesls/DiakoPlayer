/* DiakoPlayer — controle remoto (web e APK).
 * Fala com a API /api/v1 do DiakoPlayer desktop (compatível com o plugin API Server do pear-desktop).
 */
'use strict';

const $ = (id) => document.getElementById(id);
const isNative = typeof window.DiakoNative !== 'undefined';
const DEFAULT_PORT = 26538;

// ---------------- armazenamento local ----------------
const store = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(`diako.${key}`);
      return v === null ? fallback : JSON.parse(v);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`diako.${key}`, JSON.stringify(value));
    } catch {}
  },
};

function clientId() {
  let id = store.get('clientId', null);
  if (!id) {
    const rand = Math.random().toString(36).slice(2, 8);
    const kind = isNative ? 'android' : /Mobi|Android|iPhone/i.test(navigator.userAgent) ? 'celular' : 'navegador';
    id = `diako-${kind}-${rand}`;
    store.set('clientId', id);
  }
  return id;
}

// ---------------- estado ----------------
const S = {
  conn: null, // {id, name, url}
  token: null,
  features: { diako: false, playSong: false, culto: false, fade: false, pads: false, stopAfter: false },
  song: null,
  isPlaying: false,
  position: 0,
  posAt: performance.now(),
  volume: null,
  muted: false,
  repeat: 'NONE',
  shuffle: false,
  like: 'INDIFFERENT',
  online: false,
  ws: null,
  wsOk: false,
  wsRetry: 0,
  seeking: false,
  volTouchedAt: -1e9,
  queue: [],
  connectSeq: 0,
  cultoData: null, // resposta de GET /api/v1/culto (louvor do DiakoHub)
  cultoAt: 0,
  cultoSel: null, // id do culto escolhido (ou vindo do link #culto=ID do painel)
  cultoFromLink: false,
  repertorio: null,
  searchSrc: 'yt', // 'yt' = YouTube Music; 'rep' = repertório da igreja
  stopAfter: false, // pausa quando a música atual terminar
  fadeActive: false, // fade-out rodando no PC
  pads: { active: false, key: '', volume: 35 },
};

// ---------------- utilidades ----------------
const fmt = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
};
const bigThumb = (url, size = 544) =>
  url ? url.replace(/=w\d+-h\d+/, `=w${size}-h${size}`).replace(/=s\d+(?=[-&]|$)/, `=s${size}`) : '';
const runsText = (t) => (t && (t.simpleText || (t.runs || []).map((r) => r.text).join(''))) || '';
const lastThumb = (list) => (list && list.length ? list[list.length - 1].url : '');

let toastTimer;
function toast(msg, isErr = false) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.toggle('err', isErr);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), isErr ? 4000 : 2200);
}

function normalizeUrl(input) {
  let u = String(input || '').trim();
  if (!u) return null;
  if (!/^https?:\/\//i.test(u)) u = `http://${u}`;
  try {
    const url = new URL(u);
    if (!url.port && url.protocol === 'http:') url.port = String(DEFAULT_PORT);
    return url.origin;
  } catch {
    return null;
  }
}

// ---------------- conexões salvas ----------------
const conns = () => store.get('conns', []);
const saveConns = (list) => store.set('conns', list);
const tokens = () => store.get('tokens', {});
function setToken(url, token) {
  const t = tokens();
  if (token) t[url] = token;
  else delete t[url];
  store.set('tokens', t);
}
function upsertConn(url, name) {
  const list = conns();
  let c = list.find((x) => x.url === url);
  if (!c) {
    c = { id: Math.random().toString(36).slice(2, 10), url, name: name || new URL(url).hostname };
    list.push(c);
  } else if (name) c.name = name;
  saveConns(list);
  return c;
}

// ---------------- HTTP ----------------
class HttpError extends Error {
  constructor(status, msg) {
    super(msg);
    this.status = status;
  }
}

async function api(method, path, body, opt = {}) {
  const conn = S.conn;
  if (!conn) throw new Error('Nenhum player conectado');
  const doFetch = () => {
    const headers = {};
    if (S.token) headers.Authorization = `Bearer ${S.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opt.timeout || 8000);
    return fetch(conn.url + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    }).finally(() => clearTimeout(timer));
  };
  let res;
  try {
    res = await doFetch();
  } catch (e) {
    setOnline(false);
    throw new Error(e.name === 'AbortError' ? 'O player demorou a responder' : 'Não foi possível alcançar o PC');
  }
  if ((res.status === 401 || res.status === 403) && !opt.noAuth && conn === S.conn) {
    await authorize();
    try {
      res = await doFetch();
    } catch {
      setOnline(false);
      throw new Error('Não foi possível alcançar o PC');
    }
  }
  setOnline(true);
  if (!res.ok) {
    let msg = `Erro ${res.status}`;
    try {
      const j = await res.json();
      if (j && j.error) msg = j.error;
    } catch {}
    throw new HttpError(res.status, msg);
  }
  if (res.status === 204) return null;
  const ct = res.headers.get('content-type') || '';
  return ct.includes('json') ? res.json() : null;
}

let authPromise = null;
let authAbort = null;
function authorize() {
  if (authPromise) return authPromise;
  const conn = S.conn;
  $('authOverlay').hidden = false;
  authAbort = new AbortController();
  authPromise = fetch(`${conn.url}/auth/${encodeURIComponent(clientId())}`, {
    method: 'POST',
    signal: authAbort.signal,
  })
    .then(async (res) => {
      if (res.status === 403) throw new Error('Acesso recusado no PC');
      if (!res.ok) throw new Error(`Falha na autorização (${res.status})`);
      const { accessToken } = await res.json();
      S.token = accessToken;
      setToken(conn.url, accessToken);
      toast('Aparelho autorizado ✓');
      if (S.conn === conn) openSocket();
    })
    .catch((e) => {
      if (e.name === 'AbortError') throw new Error('Autorização cancelada');
      throw e;
    })
    .finally(() => {
      $('authOverlay').hidden = true;
      authPromise = null;
    });
  return authPromise;
}

// ---------------- conexão ----------------
function setOnline(on) {
  if (S.online === on) return;
  S.online = on;
  renderConn();
  syncMediaSession();
}

function renderConn() {
  const dot = $('connDot');
  dot.className = 'dot ' + (!S.conn ? '' : S.online ? (S.wsOk ? 'ok' : 'warn') : 'err');
  $('connName').textContent = S.conn ? S.conn.name : 'Sem conexão';
  $('connBtn').classList.toggle('ok', !!S.conn && S.online);
  $('liveTag').hidden = !(S.conn && S.online && S.isPlaying);
  $('connBtn').title = S.conn ? `${S.conn.url} — ${S.online ? (S.wsOk ? 'tempo real' : 'conectado') : 'sem resposta'}` : '';
}

async function connect(conn) {
  const seq = ++S.connectSeq;
  closeSocket();
  // Cancela uma aprovação pendente do player anterior (o token não pode ir para o PC errado).
  if (authAbort) {
    try {
      authAbort.abort();
    } catch {}
  }
  Object.assign(S, {
    conn,
    token: tokens()[conn.url] || null,
    song: null,
    online: false,
    queue: [],
    volume: null,
    cultoData: null,
    repertorio: null,
    stopAfter: false,
    fadeActive: false,
    pads: { active: false, key: '', volume: store.get('padVolume', 35) },
  });
  store.set('active', conn.id);
  renderConn();
  render();
  // Descobre se é um DiakoPlayer (endpoints extras) ou um pear-desktop.
  try {
    const info = await api('GET', '/api/v1/info', undefined, { noAuth: true, timeout: 4000 });
    const f = info?.features || [];
    S.features = {
      diako: info?.app === 'diakoplayer',
      playSong: f.includes('play-song'),
      culto: f.includes('culto'),
      fade: f.includes('fade'),
      pads: f.includes('pads'),
      stopAfter: f.includes('stop-after'),
    };
  } catch {
    S.features = { diako: false, playSong: false, culto: false, fade: false, pads: false, stopAfter: false };
  }
  if (seq !== S.connectSeq) return;
  applyFeatures();
  if (S.cultoFromLink && S.features.culto) setTab('culto');
  try {
    await refreshSong();
    await refreshExtras();
    openSocket();
    loadQueue(true);
    loadCulto();
    refreshPads();
  } catch (e) {
    toast(e.message, true);
  }
}

// ---------------- WebSocket ----------------
function closeSocket() {
  if (S.ws) {
    S.ws.onclose = null;
    S.ws.close();
  }
  S.ws = null;
  S.wsOk = false;
}

function openSocket() {
  closeSocket();
  if (!S.conn) return;
  const conn = S.conn;
  const url = `${conn.url.replace(/^http/, 'ws')}/api/v1/ws${S.token ? `?token=${encodeURIComponent(S.token)}` : ''}`;
  let ws;
  try {
    ws = new WebSocket(url);
  } catch {
    return;
  }
  S.ws = ws;
  ws.onopen = () => {
    S.wsOk = true;
    S.wsRetry = 0;
    renderConn();
  };
  ws.onmessage = (ev) => {
    let m;
    try {
      m = JSON.parse(ev.data);
    } catch {
      return;
    }
    handleEvent(m);
  };
  ws.onclose = () => {
    S.wsOk = false;
    renderConn();
    if (S.conn !== conn) return;
    const delay = Math.min(15000, 1000 * 2 ** S.wsRetry++);
    setTimeout(() => {
      if (S.conn === conn && !S.wsOk) openSocket();
    }, delay);
  };
}

function setPosition(p) {
  S.position = Number(p) || 0;
  S.posAt = performance.now();
}

function handleEvent(m) {
  switch (m.type) {
    case 'PLAYER_INFO':
      if (m.song !== undefined) applySong(m.song || null);
      S.isPlaying = !!m.isPlaying;
      setPosition(m.position);
      applyVolume(m.volume, m.muted);
      if (m.repeat) S.repeat = m.repeat;
      S.shuffle = !!m.shuffle;
      if (m.like) S.like = m.like;
      if (m.stopAfter !== undefined) S.stopAfter = !!m.stopAfter;
      if (m.fadeActive !== undefined) S.fadeActive = !!m.fadeActive;
      break;
    case 'VIDEO_CHANGED':
      applySong(m.song || null);
      setPosition(m.position || 0);
      if (!S.features.diako) refreshExtras();
      loadQueue(true);
      break;
    case 'PLAYER_STATE_CHANGED':
      S.isPlaying = !!m.isPlaying;
      setPosition(m.position);
      break;
    case 'POSITION_CHANGED':
      if (!S.seeking) setPosition(m.position);
      break;
    case 'VOLUME_CHANGED':
      applyVolume(m.volume, m.muted);
      break;
    case 'REPEAT_CHANGED':
      S.repeat = m.repeat || 'NONE';
      break;
    case 'SHUFFLE_CHANGED':
      S.shuffle = !!m.shuffle;
      break;
    case 'LIKE_CHANGED':
      S.like = m.like || 'INDIFFERENT';
      break;
    case 'STOP_AFTER_CHANGED':
      S.stopAfter = !!m.armed;
      if (m.triggered) toast('Pausado no fim da faixa. Aperte TOCAR para seguir.');
      break;
    case 'FADE_CHANGED':
      S.fadeActive = !!m.active;
      break;
    case 'PADS_CHANGED':
      applyPads(m);
      break;
  }
  render();
}

function applySong(song) {
  const changed = (S.song?.videoId || null) !== (song?.videoId || null);
  // O pear-desktop às vezes omite imageSrc no GET; mantém a capa já conhecida.
  if (song && !song.imageSrc && S.song?.videoId === song.videoId) song.imageSrc = S.song.imageSrc;
  S.song = song;
  if (song) {
    S.isPlaying = !song.isPaused;
    if (!S.seeking && song.elapsedSeconds !== undefined) {
      // O polling traz o tempo arredondado: não deixa a barra voltar alguns segundos.
      const delta = Math.abs(song.elapsedSeconds - currentPosition());
      if (!S.isPlaying || delta > 3) setPosition(song.elapsedSeconds);
    }
  } else {
    S.isPlaying = false;
  }
  return changed;
}

function applyVolume(volume, muted) {
  if (muted !== undefined) S.muted = !!muted;
  // O slider é "dono" do valor por alguns segundos após o toque (evita pulos).
  if (volume !== undefined && volume !== null && performance.now() - S.volTouchedAt > 3000) S.volume = volume;
}

// ---------------- polling (fallback e complemento do WebSocket) ----------------
async function refreshSong() {
  const song = await api('GET', '/api/v1/song');
  if (applySong(song || null) && !S.features.diako) refreshExtras();
  render();
}

async function refreshExtras() {
  const [like, vol, rep, shuf] = await Promise.allSettled([
    api('GET', '/api/v1/like-state'),
    api('GET', '/api/v1/volume'),
    api('GET', '/api/v1/repeat-mode'),
    api('GET', '/api/v1/shuffle'),
  ]);
  if (like.value) S.like = like.value.state || 'INDIFFERENT';
  if (vol.value) applyVolume(vol.value.state, vol.value.isMuted);
  if (rep.value) S.repeat = rep.value.mode || 'NONE';
  if (shuf.value) S.shuffle = !!shuf.value.state;
  render();
}

let pollTick = 0;
async function pollLoop() {
  pollTick++;
  if (S.conn && !authPromise && document.visibilityState === 'visible') {
    try {
      if (!S.wsOk || pollTick % 5 === 0) await refreshSong();
      if (!S.features.diako && pollTick % 6 === 0) await refreshExtras();
    } catch {}
  }
  setTimeout(pollLoop, 1000);
}

// ---------------- renderização ----------------
let lastArt = null;
function render() {
  const s = S.song;
  document.body.classList.toggle('has-song', !!s);
  $('title').textContent = s ? s.title : S.conn ? 'Nada tocando' : 'Sem conexão';
  $('artist').textContent = s
    ? [s.isAd ? 'Anúncio tocando…' : '', s.artist, s.album].filter(Boolean).join(' • ')
    : S.conn
      ? 'Escolha uma música no PC ou busque aqui'
      : 'Toque em "Sem conexão" para escolher o PC';
  document.title = s ? `${S.isPlaying ? '▶' : '❚❚'} ${s.title} — DiakoPlayer` : 'DiakoPlayer';

  const art = s ? bigThumb(s.imageSrc, 144) : '';
  if (art !== lastArt) {
    lastArt = art;
    $('art').hidden = !art;
    $('artEmpty').hidden = !!art;
    if (art) $('art').src = art;
  }
  const lv = louvorPos(s?.videoId);
  $('nowLabel').textContent =
    (!s ? 'PLAYER' : s.isAd ? 'ANÚNCIO' : S.isPlaying ? 'TOCANDO AGORA' : 'PAUSADO') +
    (lv && !s.isAd ? ` · LOUVOR ${lv.ordem}/${lv.total}${lv.tom ? ' · TOM ' + lv.tom : ''}` : '');

  $('playIcon').setAttribute('href', S.isPlaying ? '#i-pause' : '#i-play');
  $('playLabel').textContent = S.isPlaying ? 'PAUSAR' : 'TOCAR';
  $('playBtn').setAttribute('aria-label', S.isPlaying ? 'Pausar' : 'Tocar');
  $('likeBtn').classList.toggle('on', S.like === 'LIKE');
  $('dislikeBtn').classList.toggle('on', S.like === 'DISLIKE');
  $('shuffleBtn').classList.toggle('on', S.shuffle);
  $('repeatBtn').classList.toggle('on', S.repeat !== 'NONE');
  $('repeatIcon').setAttribute('href', S.repeat === 'ONE' ? '#i-repeat1' : '#i-repeat');
  $('repeatLabel').textContent = { NONE: 'Repetir', ALL: 'Repetir todas', ONE: 'Repetir uma' }[S.repeat] || 'Repetir';
  $('muteBtn').classList.toggle('on', S.muted);
  $('muteLabel').textContent = S.muted ? 'Som de volta' : 'Silenciar';
  $('fadeBtn').classList.toggle('on', !!(fadeJob || S.fadeActive));
  $('fadeLabel').textContent = fadeJob || S.fadeActive ? 'Cancelar' : 'Baixar aos poucos';
  $('stopAfterBtn').classList.toggle('on', S.stopAfter);
  $('stopAfterLabel').textContent = S.stopAfter ? 'Pausa armada' : 'Pausar no fim';

  const vol = S.volume;
  $('volVal').textContent = vol === null ? '–' : S.muted ? 'MUDO' : `${Math.round(vol)}%`;
  const lit = vol === null ? 0 : Math.round(vol / 10);
  $('volBar').querySelectorAll('button').forEach((b, i) => b.classList.toggle('on', i < lit));
  $('volBar').classList.toggle('muted', S.muted);

  const dur = s ? s.songDuration || 0 : 0;
  $('seek').max = Math.max(1, dur);
  tickProgress();
  renderConn();
  markCurrentInQueue();
  markCurrentInCulto();
  renderUpNext();
  syncMediaSession();
  // O aviso "o aleatório está ligado" depende do estado atual do player.
  if (S.cultoData && lastShuffle !== S.shuffle) {
    lastShuffle = S.shuffle;
    renderCulto();
  }
}

let lastShuffle = null;

let upNextKey = '';
function renderUpNext() {
  const id = S.song?.videoId;
  // O item marcado como atual manda (a mesma faixa pode aparecer várias vezes na fila).
  let cur = S.queue.findIndex((q) => q.selected);
  if (cur < 0) cur = S.queue.findIndex((q) => q.videoId === id);
  const next = cur >= 0 ? S.queue.slice(cur + 1, cur + 3) : [];
  const key = next.map((q) => q.index + q.videoId).join('|') + (S.conn ? '1' : '0');
  if (key === upNextKey) return;
  upNextKey = key;
  const list = $('upNextList');
  list.textContent = '';
  if (!next.length) {
    list.append(el('li', 'none', S.conn ? 'Nada na fila depois desta.' : 'Conecte-se a um player.'));
    return;
  }
  for (const q of next) {
    const li = el('li');
    li.append(el('span', '', q.title), el('span', '', q.length || ''));
    li.title = 'Tocar esta agora';
    li.addEventListener('click', () => jumpQueue(q.index));
    list.append(li);
  }
}

function currentPosition() {
  const dur = S.song?.songDuration || 0;
  let p = S.position + (S.isPlaying ? (performance.now() - S.posAt) / 1000 : 0);
  if (dur) p = Math.min(p, dur);
  return p;
}

function tickProgress() {
  if (S.seeking) return;
  const p = S.song ? currentPosition() : 0;
  $('seek').value = p;
  $('cur').textContent = fmt(p);
  $('remain').textContent = `−${fmt((S.song?.songDuration || 0) - p)}`;
  paintRange($('seek'));
}

function paintRange(el) {
  const max = Number(el.max) || 100;
  el.style.setProperty('--pct', `${(Number(el.value) / max) * 100}%`);
}

// ---------------- ações ----------------
const post = (path, body, opt) => api('POST', path, body, opt);

async function action(name) {
  if (!S.conn) return openSettings();
  try {
    switch (name) {
      case 'toggle':
        S.isPlaying = !S.isPlaying;
        setPosition(currentPosition());
        render();
        await post('/api/v1/toggle-play');
        break;
      case 'next':
        await post('/api/v1/next');
        break;
      case 'prev':
        await post('/api/v1/previous');
        break;
      case 'back10':
        setPosition(Math.max(0, currentPosition() - 10));
        render();
        await post('/api/v1/go-back', { seconds: 10 });
        break;
      case 'fwd10':
        setPosition(currentPosition() + 10);
        render();
        await post('/api/v1/go-forward', { seconds: 10 });
        break;
      case 'like':
        S.like = S.like === 'LIKE' ? 'INDIFFERENT' : 'LIKE';
        render();
        await post('/api/v1/like');
        break;
      case 'dislike':
        S.like = S.like === 'DISLIKE' ? 'INDIFFERENT' : 'DISLIKE';
        render();
        await post('/api/v1/dislike');
        break;
      case 'shuffle':
        S.shuffle = !S.shuffle;
        render();
        await post('/api/v1/shuffle');
        setTimeout(() => loadQueue(true), 600);
        break;
      case 'repeat':
        S.repeat = { NONE: 'ALL', ALL: 'ONE', ONE: 'NONE' }[S.repeat] || 'ALL';
        render();
        await post('/api/v1/switch-repeat', { iteration: 1 });
        break;
      case 'mute':
        S.muted = !S.muted;
        render();
        await post('/api/v1/toggle-mute');
        break;
      case 'fade':
        await fadeOut();
        break;
      case 'stopAfter':
        await toggleStopAfter();
        break;
    }
  } catch (e) {
    toast(e.message, true);
  }
}

let volTimer = null;
function setVolume(v, immediate = false) {
  v = Math.max(0, Math.min(100, Math.round(v)));
  S.volume = v;
  S.volTouchedAt = performance.now();
  render();
  clearTimeout(volTimer);
  volTimer = setTimeout(() => post('/api/v1/volume', { volume: v }).catch((e) => toast(e.message, true)), immediate ? 0 : 120);
}

// Chamado pelo app Android ao apertar os botões físicos de volume.
window.diakoVolumeStep = (dir) => {
  if (!S.conn) return;
  setVolume((S.volume ?? 50) + (dir > 0 ? 5 : -5));
  toast(`Volume do PC: ${S.volume}%`);
};

// ---------------- ponte com o app Android (notificação / botão voltar) ----------------
let mediaKey = '';
/** Mantém a notificação e a tela de bloqueio do Android com a música atual. */
function syncMediaSession() {
  if (!isNative || !window.DiakoNative || !window.DiakoNative.mediaUpdate) return;
  const s = S.song;
  const lv = s ? louvorPos(s.videoId) : null;
  const online = !!S.conn && S.online;
  const key = [online, s?.videoId, s?.title, S.isPlaying, S.stopAfter, !!(fadeJob || S.fadeActive), lv?.ordem].join('|');
  if (key === mediaKey) return;
  mediaKey = key;
  const payload = {
    connected: online,
    playing: S.isPlaying,
    title: s ? s.title : 'DiakoPlayer',
    artist: s
      ? [s.artist, lv ? `Louvor ${lv.ordem}/${lv.total}${lv.tom ? ' · ' + lv.tom : ''}` : ''].filter(Boolean).join(' · ')
      : online
        ? 'Conectado ao PC'
        : 'Sem conexão com o PC',
    art: s && s.imageSrc ? bigThumb(s.imageSrc, 256) : '',
    stopAfter: S.stopAfter,
    fadeActive: !!(fadeJob || S.fadeActive),
  };
  try {
    window.DiakoNative.mediaUpdate(JSON.stringify(payload));
  } catch {}
}

// Comandos vindos da notificação / tela de bloqueio.
window.diakoMediaCommand = (cmd) => {
  if (cmd === 'fade') return action('fade');
  if (cmd === 'stopAfter') return toggleStopAfter();
  if (cmd === 'playpause') return action('toggle');
  if (cmd === 'next' || cmd === 'prev') return action(cmd);
};

// Botão Voltar do Android: fecha o que estiver aberto antes de minimizar. Retorna true se tratou.
window.diakoBack = () => {
  for (const id of ['pads', 'confirm', 'settings']) {
    const d = $(id);
    if (d && d.open) {
      if (id === 'confirm') closeConfirm(false);
      else d.close();
      return true;
    }
  }
  if ((document.body.dataset.tab || 'player') !== 'player') {
    setTab('player');
    return true;
  }
  return false;
};

// "Baixar aos poucos": reduz o volume até zero, pausa e devolve o volume original.
// No DiakoPlayer o fade roda no PC (não falha se o Wi-Fi piscar ou a tela apagar);
// em outros players (pear-desktop) cai no fade local.
let fadeJob = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fadeOut() {
  if (fadeJob || S.fadeActive) {
    if (fadeJob) fadeJob.cancel = true;
    if (S.features.fade) {
      try {
        await post('/api/v1/fade-out', { cancel: true });
      } catch (e) {
        toast(e.message, true);
      }
      S.fadeActive = false;
      render();
    }
    return;
  }
  if (!S.isPlaying) return toast('Nada tocando agora');
  const secs = Number(store.get('fadeSecs', 5)) || 5;
  if (S.features.fade) {
    try {
      S.fadeActive = true;
      render();
      // O POST só responde quando o fade termina: o timeout normal (8 s) seria curto.
      await post('/api/v1/fade-out', { seconds: secs }, { timeout: (secs + 15) * 1000 });
      S.fadeActive = false;
      render();
    } catch (e) {
      S.fadeActive = false;
      render();
      toast(e.message, true);
    }
    return;
  }
  return fadeLocal(secs);
}

async function fadeLocal(secs) {
  const job = (fadeJob = { cancel: false });
  const start = S.volume ?? 50;
  const steps = Math.max(8, secs * 5);
  render();
  try {
    for (let i = 1; i <= steps && !job.cancel; i++) {
      await sleep((secs * 1000) / steps);
      if (job.cancel) break;
      S.volume = Math.round(start * (1 - i / steps));
      S.volTouchedAt = performance.now();
      render();
      await post('/api/v1/volume', { volume: S.volume }).catch(() => {});
    }
    if (!job.cancel) {
      await post('/api/v1/pause');
      // Deixa o player estabilizar a pausa antes de devolver o volume (evita estalo).
      await sleep(350);
      S.isPlaying = false;
    }
  } finally {
    await post('/api/v1/volume', { volume: start }).catch(() => {});
    S.volume = start;
    S.volTouchedAt = performance.now();
    fadeJob = null;
    render();
    toast(job.cancel ? 'Cancelado: volume de volta' : `Pausado. Volume voltou para ${start}%`);
  }
}

/** Pausa quando a música atual terminar (modo "stop after track"). */
async function toggleStopAfter() {
  if (!S.conn) return openSettings();
  S.stopAfter = !S.stopAfter;
  render();
  try {
    await post('/api/v1/stop-after-track', { armed: S.stopAfter });
    toast(S.stopAfter ? 'Vou pausar quando esta música terminar' : 'Pausa no fim desligada');
  } catch (e) {
    S.stopAfter = !S.stopAfter;
    render();
    toast(e.message, true);
  }
}

async function playNow(videoId) {
  try {
    if (S.features.playSong) {
      await post('/api/v1/play-song', { videoId });
    } else {
      await post('/api/v1/queue', { videoId, insertPosition: 'INSERT_AFTER_CURRENT_VIDEO' });
      await new Promise((r) => setTimeout(r, 700));
      await post('/api/v1/next');
    }
    toast('Tocando agora');
    setTimeout(() => loadQueue(true), 1200);
  } catch (e) {
    toast(e.message, true);
  }
}

async function enqueue(videoId, position) {
  try {
    await post('/api/v1/queue', { videoId, insertPosition: position });
    toast(position === 'INSERT_AFTER_CURRENT_VIDEO' ? 'Vai tocar a seguir' : 'Adicionada ao fim da fila');
    setTimeout(() => loadQueue(true), 800);
  } catch (e) {
    toast(e.message.includes('Fila indisponível') ? 'Comece a tocar algo antes de montar a fila' : e.message, true);
  }
}

// ---------------- fila ----------------
function parseQueueItem(it, index) {
  const r =
    it.playlistPanelVideoRenderer ||
    it.playlistPanelVideoWrapperRenderer?.primaryRenderer?.playlistPanelVideoRenderer;
  if (!r) return null;
  return {
    index,
    videoId: r.videoId,
    title: runsText(r.title),
    artist: runsText(r.shortBylineText) || runsText(r.longBylineText),
    length: runsText(r.lengthText),
    thumb: bigThumb(lastThumb(r.thumbnail?.thumbnails), 120),
    selected: !!r.selected,
  };
}

let queueLoading = false;
async function loadQueue(quiet = false) {
  if (!S.conn || queueLoading) return;
  queueLoading = true;
  try {
    const q = await api('GET', '/api/v1/queue', undefined, { timeout: 12000 });
    S.queue = ((q && q.items) || []).map(parseQueueItem).filter(Boolean);
    renderQueue();
  } catch (e) {
    if (!quiet) toast(e.message, true);
  } finally {
    queueLoading = false;
  }
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function iconBtn(icon, title, onClick) {
  const b = el('button', 'icon-btn');
  b.type = 'button';
  b.title = title;
  b.setAttribute('aria-label', title);
  b.innerHTML = `<svg><use href="#${icon}"/></svg>`;
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
  return b;
}
function thumbImg(src) {
  const img = el('img', 'thumb');
  img.loading = 'lazy';
  img.referrerPolicy = 'no-referrer';
  img.alt = '';
  if (src) img.src = src;
  return img;
}

function renderQueue() {
  renderUpNext();
  const list = $('queueList');
  list.textContent = '';
  const cur = S.queue.findIndex((q) => q.selected);
  $('queueInfo').textContent = S.queue.length
    ? `${S.queue.length} NA FILA${cur >= 0 ? ` · ${cur + 1}ª TOCANDO` : ''}`
    : 'FILA';
  if (!S.queue.length) {
    list.append(el('li', 'empty', S.conn ? 'A fila está vazia.' : 'Conecte-se a um player.'));
    return;
  }
  for (const q of S.queue) {
    const li = el('li', 'item' + (q.selected ? ' current' : ''));
    li.dataset.index = q.index;
    li.dataset.videoId = q.videoId;
    const text = el('div', 'item-text');
    text.append(el('div', 'item-title', q.title), el('div', 'item-sub', [q.artist, q.length].filter(Boolean).join(' • ')));
    const actions = el('div', 'item-actions');
    actions.append(
      iconBtn('i-up', 'Subir', () => moveQueue(q.index, q.index - 1)),
      iconBtn('i-down', 'Descer', () => moveQueue(q.index, q.index + 1)),
      iconBtn('i-close', 'Remover', () => removeQueue(q.index)),
    );
    li.append(thumbImg(q.thumb), text, actions);
    li.addEventListener('click', () => jumpQueue(q.index));
    list.append(li);
  }
  const current = list.querySelector('.current');
  if (current && !list.dataset.scrolled) {
    current.scrollIntoView({ block: 'center' });
    list.dataset.scrolled = '1';
  }
}

function markCurrentInQueue() {
  const id = S.song?.videoId;
  const list = $('queueList');
  const items = list.querySelectorAll('.item');
  if (!id || !items.length) return;
  const current = list.querySelector('.current');
  if (current?.dataset.videoId === id) return;
  items.forEach((li) => li.classList.toggle('current', li.dataset.videoId === id));
}

async function jumpQueue(index) {
  try {
    await api('PATCH', '/api/v1/queue', { index });
    setTimeout(() => loadQueue(true), 700);
  } catch (e) {
    toast(e.message, true);
  }
}
async function moveQueue(from, to) {
  if (to < 0 || to >= S.queue.length) return;
  try {
    await api('PATCH', `/api/v1/queue/${from}`, { toIndex: to });
    const [item] = S.queue.splice(from, 1);
    S.queue.splice(to, 0, item);
    S.queue.forEach((q, i) => (q.index = i));
    renderQueue();
  } catch (e) {
    toast(e.message, true);
  }
}
async function removeQueue(index) {
  try {
    await api('DELETE', `/api/v1/queue/${index}`);
    S.queue.splice(index, 1);
    S.queue.forEach((q, i) => (q.index = i));
    renderQueue();
  } catch (e) {
    toast(e.message, true);
  }
}

// ---------------- busca ----------------
function walk(node, visit, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 40) return;
  visit(node);
  if (Array.isArray(node)) node.forEach((n) => walk(n, visit, depth + 1));
  else for (const k in node) walk(node[k], visit, depth + 1);
}

function parseSearch(res) {
  const out = [];
  const seen = new Set();
  const add = (r) => {
    if (r.videoId && !seen.has(r.videoId)) {
      seen.add(r.videoId);
      out.push(r);
    }
  };
  walk(res, (n) => {
    const card = n.musicCardShelfRenderer;
    if (card) {
      const vid =
        card.title?.runs?.[0]?.navigationEndpoint?.watchEndpoint?.videoId ||
        card.thumbnailOverlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint
          ?.watchEndpoint?.videoId;
      add({
        videoId: vid,
        title: runsText(card.title),
        sub: runsText(card.subtitle),
        thumb: bigThumb(lastThumb(card.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails), 120),
        top: true,
      });
    }
    const r = n.musicResponsiveListItemRenderer;
    if (r) {
      const vid =
        r.playlistItemData?.videoId ||
        r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint
          ?.watchEndpoint?.videoId;
      const cols = (r.flexColumns || []).map((c) => runsText(c.musicResponsiveListItemFlexColumnRenderer?.text));
      add({
        videoId: vid,
        title: cols[0] || '',
        sub: cols.slice(1).filter(Boolean).join(' • '),
        thumb: bigThumb(lastThumb(r.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails), 120),
      });
    }
  });
  return out;
}

function extractVideoId(q) {
  const s = q.trim();
  const m =
    s.match(/[?&]v=([\w-]{11})/) || s.match(/youtu\.be\/([\w-]{11})/) || s.match(/\/(?:shorts|embed|live)\/([\w-]{11})/);
  if (m) return m[1];
  return /^[\w-]{11}$/.test(s) && /\d|[A-Z].*[a-z]|-|_/.test(s) && !/\s/.test(s) ? s : null;
}

async function search(q) {
  const list = $('searchList');
  if (!S.conn) return openSettings();
  const direct = extractVideoId(q);
  list.textContent = '';
  if (direct) {
    renderResults([{ videoId: direct, title: 'Vídeo do link', sub: direct, thumb: `https://i.ytimg.com/vi/${direct}/mqdefault.jpg` }]);
    return;
  }
  list.append(el('li', 'empty', 'Buscando…'));
  try {
    const res = await api('POST', '/api/v1/search', { query: q }, { timeout: 15000 });
    const items = parseSearch(res);
    renderResults(items);
  } catch (e) {
    list.textContent = '';
    list.append(el('li', 'empty', e.message));
  }
}

function renderResults(items) {
  const list = $('searchList');
  list.textContent = '';
  if (!items.length) {
    list.append(el('li', 'empty', 'Nenhuma música encontrada.'));
    return;
  }
  for (const it of items) {
    const li = el('li', 'item');
    const text = el('div', 'item-text');
    text.append(el('div', 'item-title', it.title), el('div', 'item-sub', it.sub));
    const actions = el('div', 'item-actions');
    actions.append(
      iconBtn('i-playnext', 'Tocar a seguir', () => enqueue(it.videoId, 'INSERT_AFTER_CURRENT_VIDEO')),
      iconBtn('i-add', 'Adicionar ao fim da fila', () => enqueue(it.videoId, 'INSERT_AT_END')),
    );
    li.append(thumbImg(it.thumb), text, actions);
    li.title = 'Tocar agora';
    li.addEventListener('click', () => playNow(it.videoId));
    list.append(li);
  }
}

// ---------------- culto (escala do louvor no DiakoHub) ----------------
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const hojeIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const quando = (iso) =>
  iso ? new Date(iso).toLocaleString('pt-BR', { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '';

const NEEDS = {
  culto: () => !!S.features.culto,
  pads: () => !!S.features.pads,
  stopAfter: () => !!S.features.stopAfter,
};

function applyFeatures() {
  document.querySelectorAll('[data-needs]').forEach((e) => {
    const ok = String(e.dataset.needs)
      .split(/\s*,\s*/)
      .every((n) => !NEEDS[n] || NEEDS[n]());
    e.hidden = !ok;
  });
  const extrasRow = $('extrasRow');
  if (extrasRow) extrasRow.hidden = !S.features.pads && !S.features.stopAfter;
  if (!S.features.culto) {
    S.searchSrc = 'yt';
    paintSrc();
    if (document.body.dataset.tab === 'culto') setTab('player');
  }
}

function cultoAtual() {
  const list = S.cultoData?.cultos || [];
  return list.find((c) => c.id === S.cultoSel) || list[0] || null;
}

/** Posição da música tocando no louvor escolhido (para o rótulo "LOUVOR 2/5 · TOM D"). */
function louvorPos(videoId) {
  const c = videoId && cultoAtual();
  const i = c ? c.musicas.findIndex((m) => m.videoId === videoId) : -1;
  return i < 0 ? null : { ordem: i + 1, total: c.musicas.length, tom: c.musicas[i].tom };
}

let cultoLoading = false;
async function loadCulto({ refresh = false, quiet = true } = {}) {
  if (!S.conn || !S.features.culto || cultoLoading) return;
  if (!refresh && S.cultoData && performance.now() - S.cultoAt < 60000) return renderCulto();
  cultoLoading = true;
  if (!S.cultoData) renderCulto();
  try {
    S.cultoData = await api('GET', `/api/v1/culto${refresh ? '?refresh=1' : ''}`, undefined, { timeout: 25000 });
    S.cultoAt = performance.now();
    if (refresh) S.repertorio = null;
    const list = S.cultoData.cultos || [];
    if (S.cultoFromLink && S.cultoData.configured && S.cultoSel && !list.some((c) => c.id === S.cultoSel)) {
      toast('Esse culto não está entre os próximos da escala.', true);
      S.cultoSel = null;
    }
    S.cultoFromLink = false;
  } catch (e) {
    if (!quiet) toast(e.message, true);
  } finally {
    cultoLoading = false;
  }
  renderCulto();
  render();
}

function renderCulto() {
  const body = $('cultoBody');
  const sel = $('cultoSel');
  const d = S.cultoData;
  body.textContent = '';
  sel.textContent = '';
  sel.hidden = true;
  const vazio = (texto, dica) => {
    const box = el('div', 'empty', texto);
    if (dica) box.append(el('p', 'hint', dica));
    body.append(box);
  };
  if (!d) return vazio(cultoLoading ? 'Carregando o culto…' : S.conn ? 'Sem dados do culto.' : 'Conecte-se a um player.');
  if (!d.configured) {
    return vazio(
      'A integração com o DiakoHub ainda não foi configurada neste player.',
      'No PC do som: menu DiakoPlayer › Integração DiakoHub, com um usuário de perfil DiakoPlayer.',
    );
  }
  const list = d.cultos || [];
  if (!list.length) {
    return vazio(d.error ? `Sem resposta do DiakoHub: ${d.error}` : 'Nenhum culto na escala de hoje em diante.');
  }
  const c = cultoAtual();
  for (const x of list) {
    const o = el('option', '', `${x.rotulo} · ${x.horaTexto} · ${x.nome}`);
    o.value = x.id;
    sel.append(o);
  }
  sel.value = c.id;
  sel.hidden = false;

  if (d.error) {
    body.append(el('p', 'culto-aviso warn', `Sem conexão com o DiakoHub agora. Mostrando a cópia de ${quando(d.updatedAt)}.`));
  }

  const card = el('div', 'card culto-card');
  const hoje = c.data === hojeIso();
  card.append(
    el('div', 'eyebrow accent', `${hoje ? 'HOJE' : c.rotulo.toUpperCase()} · ${c.horaTexto}${c.ceia ? ' · SANTA CEIA' : ''}`),
    el('div', 'culto-nome', c.nome),
  );
  if (c.tema) card.append(el('div', 'culto-tema', c.tema));
  if (c.equipe.length) {
    const eq = el('div', 'culto-equipe');
    for (const f of c.equipe) {
      const span = el('span');
      span.append(el('b', '', `${f.funcao}: `), document.createTextNode(f.nomes.join(', ')));
      eq.append(span);
    }
    card.append(eq);
  }
  body.append(card);

  const tocaveis = c.musicas.filter((m) => m.videoId);
  if (c.musicas.length) {
    const btn = el('button', 'pad primary culto-load');
    btn.type = 'button';
    btn.id = 'cultoLoad';
    btn.disabled = !tocaveis.length || loadingSetlist;
    btn.append(document.createTextNode(loadingSetlist ? 'Montando a fila…' : 'Montar a fila do louvor'));
    if (!loadingSetlist) btn.append(el('small', '', `${tocaveis.length} ${tocaveis.length === 1 ? 'música' : 'músicas'}`));
    btn.addEventListener('click', () => montarFila(c));
    body.append(btn);
    body.append(el('p', 'culto-aviso', 'Troca a fila do player pelas músicas abaixo e deixa a 1ª pronta, pausada. Aperte TOCAR na hora do louvor.'));
    const faltam = c.musicas.length - tocaveis.length;
    if (faltam) {
      body.append(el('p', 'culto-aviso warn', `${faltam} ${faltam === 1 ? 'música está' : 'músicas estão'} sem link do YouTube no repertório e não ${faltam === 1 ? 'entra' : 'entram'} na fila.`));
    }
    if (S.shuffle) body.append(el('p', 'culto-aviso warn', 'O aleatório está ligado: desligue para tocar na ordem da escala.'));
  } else {
    body.append(el('div', 'empty', 'O ministro ainda não escolheu as músicas deste culto.'));
  }

  const ol = el('ol', 'setlist');
  for (const m of c.musicas) {
    const li = el('li', 'song' + (m.videoId ? ' playable' : ' missing'));
    if (m.videoId) li.dataset.videoId = m.videoId;
    const text = el('div', 'item-text');
    const sub = m.videoId ? [m.cantor, m.bpm && `${m.bpm} BPM`].filter(Boolean).join(' • ') : 'sem link do YouTube no repertório';
    text.append(el('div', 'item-title', m.titulo), el('div', 'item-sub', sub));
    const tom = el('div', 'tom' + (m.tom ? '' : ' none'), m.tom || 'tom ?');
    tom.title = m.tom ? `Tom: ${m.tom}` : 'Tom não definido';
    const actions = el('div', 'item-actions');
    if (m.videoId) {
      actions.append(
        iconBtn('i-playnext', 'Tocar a seguir', () => enqueue(m.videoId, 'INSERT_AFTER_CURRENT_VIDEO')),
        iconBtn('i-add', 'Adicionar ao fim da fila', () => enqueue(m.videoId, 'INSERT_AT_END')),
      );
      li.title = 'Tocar esta música';
      li.addEventListener('click', () => playFromCulto(m.videoId));
    } else {
      actions.append(iconBtn('i-search', 'Buscar no YouTube Music', () => searchFor(`${m.titulo} ${m.cantor}`.trim())));
    }
    li.append(el('span', 'ord', String(m.ordem)), text, tom, actions);
    ol.append(li);
  }
  body.append(ol);
  if (d.updatedAt) body.append(el('p', 'hint', `Escala do DiakoHub, atualizada ${quando(d.updatedAt)}.`));
  markCurrentInCulto();
}

function markCurrentInCulto() {
  const id = S.song?.videoId;
  document.querySelectorAll('#cultoBody .song').forEach((li) => li.classList.toggle('current', !!id && li.dataset.videoId === id));
}

let loadingSetlist = false;
async function montarFila(c) {
  const ids = c.musicas.filter((m) => m.videoId).map((m) => m.videoId);
  if (!ids.length || loadingSetlist) return;
  const pergunta = S.isPlaying
    ? 'Isso PARA a música que está tocando e troca a fila pelas músicas do louvor. Continuar?'
    : S.queue.length
      ? 'Trocar a fila atual pelas músicas do louvor?'
      : null;
  if (pergunta && !(await askConfirm(pergunta, { title: 'Montar a fila do louvor', ok: 'Trocar a fila' }))) return;
  loadingSetlist = true;
  renderCulto();
  try {
    const r = await api('POST', '/api/v1/queue/load', { videoIds: ids }, { timeout: 60000 });
    toast(`Fila pronta: ${r?.loaded ?? ids.length} músicas. Aperte TOCAR na hora do louvor.`);
    setTimeout(() => loadQueue(true), 800);
  } catch (e) {
    toast(e.message, true);
  } finally {
    loadingSetlist = false;
    renderCulto();
  }
}

/**
 * Clicar numa música da escala: se ela já está na fila, pula para ela (sem duplicar);
 * se já é a atual e está pausada, dá o play; se não está na fila, toca na hora.
 */
async function playFromCulto(videoId) {
  if (!S.conn) return openSettings();
  const inQueue = S.queue.find((q) => q.videoId === videoId);
  if (inQueue?.selected) {
    if (!S.isPlaying) await action('toggle');
    else toast('Esta já é a música tocando');
    return;
  }
  if (inQueue) {
    await jumpQueue(inQueue.index);
    toast('Pulando para esta música');
    return;
  }
  await playNow(videoId);
}

// Busca no repertório da igreja (lista que o PC trouxe do DiakoHub).
function paintSrc() {
  document.querySelectorAll('#srcToggle [data-src]').forEach((b) => b.classList.toggle('on', b.dataset.src === S.searchSrc));
  $('searchInput').placeholder = S.searchSrc === 'rep' ? 'Título ou cantor do repertório' : 'Músicas, artistas ou link do YouTube';
}

async function searchRepertorio(q) {
  const list = $('searchList');
  if (!S.conn) return openSettings();
  if (!S.repertorio) {
    list.textContent = '';
    list.append(el('li', 'empty', 'Carregando o repertório…'));
    try {
      const r = await api('GET', '/api/v1/repertorio', undefined, { timeout: 15000 });
      if (!r?.configured) throw new Error('A integração com o DiakoHub não está configurada no player.');
      S.repertorio = r.musicas || [];
    } catch (e) {
      list.textContent = '';
      list.append(el('li', 'empty', e.message));
      return;
    }
  }
  const words = norm(q).split(/\s+/).filter(Boolean);
  const found = S.repertorio.filter((m) => {
    const h = norm(`${m.titulo} ${m.cantor}`);
    return words.every((w) => h.includes(w));
  });
  list.textContent = '';
  if (!found.length) {
    list.append(el('li', 'empty', 'Nenhuma música do repertório encontrada.'));
    return;
  }
  for (const m of found.slice(0, 100)) {
    const li = el('li', 'item');
    const text = el('div', 'item-text');
    const sub = [m.cantor, m.bpm && `${m.bpm} BPM`, !m.videoId && 'sem link do YouTube'].filter(Boolean).join(' • ');
    text.append(el('div', 'item-title', m.titulo), el('div', 'item-sub', sub));
    const tom = el('div', 'tom' + (m.tom ? '' : ' none'), m.tom || 'tom ?');
    const actions = el('div', 'item-actions');
    if (m.videoId) {
      actions.append(
        iconBtn('i-playnext', 'Tocar a seguir', () => enqueue(m.videoId, 'INSERT_AFTER_CURRENT_VIDEO')),
        iconBtn('i-add', 'Adicionar ao fim da fila', () => enqueue(m.videoId, 'INSERT_AT_END')),
      );
      li.title = 'Tocar agora';
      li.addEventListener('click', () => playNow(m.videoId));
    } else {
      actions.append(iconBtn('i-search', 'Buscar no YouTube Music', () => searchFor(`${m.titulo} ${m.cantor}`.trim())));
    }
    li.append(thumbImg(m.videoId ? `https://i.ytimg.com/vi/${m.videoId}/mqdefault.jpg` : ''), text, tom, actions);
    list.append(li);
  }
}

function searchFor(q) {
  S.searchSrc = 'yt';
  paintSrc();
  setTab('search');
  $('searchInput').value = q;
  search(q);
}

function applyHash() {
  const m = location.hash.match(/culto=([^&]+)/);
  if (!m) return;
  S.cultoSel = decodeURIComponent(m[1]);
  S.cultoFromLink = true;
  history.replaceState(null, '', location.pathname + location.search);
  if (S.features.culto) {
    setTab('culto');
    loadCulto();
  }
}

// ---------------- confirmação (substitui o confirm() nativo, que falha no APK) ----------------
let confirmResolve = null;
function askConfirm(text, { title = 'Confirmar', ok = 'Confirmar' } = {}) {
  return new Promise((resolve) => {
    // Se já havia uma pergunta aberta, ela é negada (nunca deixar promise pendurada).
    if (confirmResolve) {
      const before = confirmResolve;
      confirmResolve = null;
      before(false);
    }
    confirmResolve = resolve;
    $('confirmTitle').textContent = title;
    $('confirmText').textContent = text;
    $('confirmYes').textContent = ok;
    if (!$('confirm').open) $('confirm').showModal();
  });
}
function closeConfirm(ok) {
  const r = confirmResolve;
  confirmResolve = null;
  if ($('confirm').open) $('confirm').close();
  if (r) r(ok);
}

// ---------------- fundo de oração (pads no PC) ----------------
const PAD_KEYS = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const PAD_ENHARMONIC = { Db: 'C#', Eb: 'D#', Gb: 'F#', Ab: 'G#', Bb: 'A#' };

function padTom(tom) {
  const m = String(tom || '').trim().match(/^([A-G])([#b]?)/);
  if (!m) return '';
  const nota = m[1] + m[2];
  return PAD_ENHARMONIC[nota] || nota;
}

function applyPads(p) {
  if (!p || typeof p !== 'object') return;
  S.pads = {
    active: !!p.active,
    key: p.key || S.pads.key || '',
    volume: p.volume === undefined || p.volume === null ? S.pads.volume : Number(p.volume),
  };
  paintPads();
}

function paintPads() {
  const btn = $('padsBtn');
  const toggle = $('padToggle');
  if (btn) {
    btn.classList.toggle('on', S.pads.active);
    btn.textContent = S.pads.active ? `Pad ${S.pads.key || ''} tocando` : 'Fundo de oração';
  }
  if (!toggle) return;
  toggle.textContent = S.pads.active ? 'Parar pad' : 'Tocar pad';
  toggle.classList.toggle('on', S.pads.active);
  if (S.pads.key && PAD_KEYS.includes(S.pads.key)) $('padKey').value = S.pads.key;
  $('padVol').value = String(Math.round(S.pads.volume));
  $('padVolVal').textContent = `${Math.round(S.pads.volume)}%`;
}

async function refreshPads() {
  if (!S.features.pads) return paintPads();
  try {
    applyPads(await api('GET', '/api/v1/pads'));
  } catch {}
}

let padTimer = null;
function setPads(patch, immediate = false) {
  Object.assign(S.pads, patch);
  paintPads();
  store.set('padVolume', S.pads.volume);
  clearTimeout(padTimer);
  padTimer = setTimeout(
    async () => {
      try {
        applyPads(await post('/api/v1/pads', { active: S.pads.active, key: S.pads.key, volume: S.pads.volume }));
      } catch (e) {
        toast(e.message, true);
      }
    },
    immediate ? 0 : 200,
  );
}

function openPads() {
  if (!S.conn) return openSettings();
  const lv = S.song ? louvorPos(S.song.videoId) : null;
  const sugerido = padTom(lv?.tom);
  // Sugere o tom da música do louvor; se o pad já está tocando, mantém o tom atual.
  if (!S.pads.active) S.pads.key = sugerido || S.pads.key || 'C';
  $('padHint').textContent = sugerido
    ? `Tom do louvor atual: ${sugerido}.`
    : S.pads.active
      ? `Tocando em ${S.pads.key}.`
      : 'Escolha o tom do pad e aperte Tocar.';
  paintPads();
  if (!$('pads').open) $('pads').showModal();
}

// ---------------- configurações ----------------
function openSettings() {
  renderConnList();
  $('discoverSec').hidden = !isNative;
  $('clientIdHint').textContent = `ID deste aparelho: ${clientId()}`;
  $('keepAwake').checked = store.get('keepAwake', false);
  if (!$('settings').open) $('settings').showModal();
  if (isNative && !discovered.length) discover();
}

function connRow(c, { active, onClick, onRemove, sub }) {
  const li = el('li', 'conn-item' + (active ? ' active' : ''));
  const text = el('div', 'item-text');
  text.append(el('div', 'item-title', c.name), el('div', 'item-sub', sub || c.url));
  li.append(text);
  if (onRemove) li.append(iconBtn('i-trash', 'Remover', onRemove));
  li.addEventListener('click', onClick);
  return li;
}

function renderConnList() {
  const list = $('connList');
  list.textContent = '';
  const all = conns();
  if (!all.length) list.append(el('li', 'hint', 'Nenhum player salvo ainda.'));
  for (const c of all) {
    list.append(
      connRow(c, {
        active: S.conn?.id === c.id,
        onClick: () => {
          $('settings').close();
          connect(c);
        },
        onRemove: () => {
          saveConns(conns().filter((x) => x.id !== c.id));
          setToken(c.url, null);
          if (S.conn?.id === c.id) {
            closeSocket();
            S.conn = null;
            S.song = null;
            render();
          }
          renderConnList();
        },
      }),
    );
  }
}

// Descoberta (somente no app Android, via UDP nativo).
let discovered = [];
function discover() {
  if (!isNative) return;
  $('discoverList').textContent = '';
  $('discoverList').append(el('li', 'hint', 'Procurando na rede Wi-Fi…'));
  try {
    window.DiakoNative.discover();
  } catch {}
}
window.onDiakoDiscovered = (json) => {
  try {
    discovered = typeof json === 'string' ? JSON.parse(json) : json;
  } catch {
    discovered = [];
  }
  const list = $('discoverList');
  list.textContent = '';
  if (!discovered.length) {
    list.append(el('li', 'hint', 'Nenhum PC encontrado. Confira se o DiakoPlayer está aberto e no mesmo Wi-Fi.'));
    return;
  }
  for (const d of discovered) {
    const url = `http://${d.host}:${d.port}`;
    list.append(
      connRow(
        { name: d.name, url },
        {
          active: S.conn?.url === url,
          sub: `${url} · v${d.version || '?'}`,
          onClick: () => {
            const c = upsertConn(url, d.name);
            $('settings').close();
            connect(c);
          },
        },
      ),
    );
  }
  // Primeira vez e só um PC: conecta direto.
  if (!S.conn && discovered.length === 1) {
    const d = discovered[0];
    const c = upsertConn(`http://${d.host}:${d.port}`, d.name);
    if ($('settings').open) $('settings').close();
    connect(c);
  }
};

let wakeLock = null;
function applyKeepAwake(on) {
  store.set('keepAwake', on);
  if (isNative) {
    try {
      window.DiakoNative.keepScreenOn(on);
    } catch {}
    return;
  }
  if (!('wakeLock' in navigator)) return;
  if (!on) {
    try {
      wakeLock?.release();
    } catch {}
    wakeLock = null;
    return;
  }
  if (wakeLock) return;
  navigator.wakeLock
    .request('screen')
    .then((sentinel) => {
      wakeLock = sentinel;
      sentinel.addEventListener('release', () => {
        if (wakeLock === sentinel) wakeLock = null;
      });
    })
    .catch(() => {});
}

// ---------------- abas ----------------
function setTab(tab) {
  document.body.dataset.tab = tab;
  document.querySelectorAll('[data-tab]').forEach((b) => {
    if (b.tagName === 'BUTTON') b.classList.toggle('on', b.dataset.tab === tab || (tab === 'player' && b.dataset.tab === 'queue' && b.classList.contains('ptab')));
  });
  if (tab === 'queue') loadQueue(true);
  if (tab === 'culto') loadCulto();
  if (tab === 'search') setTimeout(() => $('searchInput').focus(), 50);
}

// ---------------- eventos ----------------
function bind() {
  document.querySelectorAll('[data-action]').forEach((b) => b.addEventListener('click', () => action(b.dataset.action)));
  document.querySelectorAll('button[data-tab]').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));

  const seek = $('seek');
  seek.addEventListener('input', () => {
    S.seeking = true;
    $('cur').textContent = fmt(seek.value);
    paintRange(seek);
  });
  seek.addEventListener('change', async () => {
    const t = Number(seek.value);
    setPosition(t);
    S.seeking = false;
    try {
      await post('/api/v1/seek-to', { seconds: t });
    } catch (e) {
      toast(e.message, true);
    }
  });

  const bar = $('volBar');
  for (let i = 1; i <= 10; i++) {
    const b = el('button');
    b.type = 'button';
    b.setAttribute('aria-label', `Volume ${i * 10}%`);
    b.addEventListener('click', () => setVolume(i * 10));
    bar.append(b);
  }
  $('volDown').addEventListener('click', () => setVolume((S.volume ?? 50) - 5));
  $('volUp').addEventListener('click', () => setVolume((S.volume ?? 50) + 5));
  document.querySelector('.volume').addEventListener('wheel', (e) => {
    e.preventDefault();
    setVolume((S.volume ?? 50) + (e.deltaY < 0 ? 5 : -5));
  }, { passive: false });
  $('fadeSecs').value = String(store.get('fadeSecs', 5));
  $('fadeSecs').addEventListener('change', (e) => store.set('fadeSecs', Number(e.target.value)));

  $('queueRefresh').addEventListener('click', () => loadQueue());
  $('queueClear').addEventListener('click', async () => {
    if (!(await askConfirm('Limpar toda a fila do player?', { title: 'Limpar fila', ok: 'Limpar' }))) return;
    try {
      await api('DELETE', '/api/v1/queue');
      S.queue = [];
      renderQueue();
    } catch (e) {
      toast(e.message, true);
    }
  });

  $('searchForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = $('searchInput').value.trim();
    if (S.searchSrc === 'rep') searchRepertorio(q);
    else if (q) search(q);
    $('searchInput').blur();
  });
  $('searchInput').addEventListener('input', () => {
    if (S.searchSrc === 'rep') searchRepertorio($('searchInput').value.trim());
  });
  document.querySelectorAll('#srcToggle [data-src]').forEach((b) =>
    b.addEventListener('click', () => {
      S.searchSrc = b.dataset.src;
      paintSrc();
      $('searchList').textContent = '';
      if (S.searchSrc === 'rep') searchRepertorio($('searchInput').value.trim());
      $('searchInput').focus();
    }),
  );

  $('cultoSel').addEventListener('change', (e) => {
    S.cultoSel = e.target.value;
    renderCulto();
    render();
  });
  $('cultoRefresh').addEventListener('click', () => loadCulto({ refresh: true, quiet: false }));
  window.addEventListener('hashchange', applyHash);

  $('settingsBtn').addEventListener('click', openSettings);
  $('connBtn').addEventListener('click', openSettings);
  $('settingsClose').addEventListener('click', () => $('settings').close());

  // Confirmação própria (funciona no APK, onde confirm() retorna sempre falso).
  $('confirmYes').addEventListener('click', () => closeConfirm(true));
  $('confirmNo').addEventListener('click', () => closeConfirm(false));
  $('confirmClose').addEventListener('click', () => closeConfirm(false));
  $('confirm').addEventListener('cancel', (e) => {
    e.preventDefault();
    closeConfirm(false);
  });
  $('confirm').addEventListener('close', () => closeConfirm(false));

  // Fundo de oração (pads).
  $('padsBtn').addEventListener('click', openPads);
  $('padsClose').addEventListener('click', () => $('pads').close());
  for (const k of PAD_KEYS) {
    const o = el('option', '', k);
    o.value = k;
    $('padKey').append(o);
  }
  $('padKey').addEventListener('change', (e) => setPads({ key: e.target.value }, true));
  $('padVol').addEventListener('input', (e) => setPads({ volume: Number(e.target.value) }));
  $('padToggle').addEventListener('click', () => setPads({ active: !S.pads.active }, true));
  $('discoverBtn').addEventListener('click', discover);
  $('addForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const url = normalizeUrl($('addUrl').value);
    if (!url) return toast('Endereço inválido', true);
    const c = upsertConn(url, $('addName').value.trim() || undefined);
    $('addUrl').value = '';
    $('addName').value = '';
    $('settings').close();
    connect(c);
  });
  $('forgetToken').addEventListener('click', () => {
    if (!S.conn) return;
    setToken(S.conn.url, null);
    S.token = null;
    $('settings').close();
    authorize().then(() => refreshSong()).catch((e) => toast(e.message, true));
  });
  $('keepAwake').addEventListener('change', (e) => applyKeepAwake(e.target.checked));
  $('authCancel').addEventListener('click', () => authAbort?.abort());

  document.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, select') && e.target.type !== 'range') return;
    if ($('settings').open || $('confirm').open || $('pads').open) return;
    if (!$('authOverlay').hidden) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key.toLowerCase();
    const map = { ' ': 'toggle', k: 'toggle', n: 'next', p: 'prev', l: 'like', d: 'dislike', s: 'shuffle', r: 'repeat', m: 'mute', f: 'fade', arrowleft: 'back10', arrowright: 'fwd10' };
    if (map[k]) {
      e.preventDefault();
      action(map[k]);
    } else if (k === 'arrowup' || k === 'arrowdown') {
      e.preventDefault();
      setVolume((S.volume ?? 50) + (k === 'arrowup' ? 5 : -5));
    } else if (k === '/') {
      e.preventDefault();
      setTab('search');
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && S.conn) {
      if (!S.wsOk) openSocket();
      refreshSong().catch(() => {});
      if (store.get('keepAwake', false)) applyKeepAwake(true);
    }
  });
}

// ---------------- inicialização ----------------
async function boot() {
  bind();
  setTab('player');
  paintPads();
  render();
  setInterval(tickProgress, 250);
  setInterval(() => loadCulto(), 5 * 60 * 1000);
  pollLoop();
  applyHash();
  if (store.get('keepAwake', false)) applyKeepAwake(true);

  // Página servida pelo próprio DiakoPlayer? Conecta nele automaticamente.
  let served = null;
  if (/^https?:$/.test(location.protocol) && location.hostname !== 'app.diakoplayer') {
    try {
      const r = await fetch(`${location.origin}/api/v1/info`, { cache: 'no-store' });
      const info = r.ok ? await r.json() : null;
      if (info?.app === 'diakoplayer') {
        const name = /^(localhost|127\.)/.test(location.hostname) ? 'Este PC' : `PC ${location.hostname}`;
        served = upsertConn(location.origin, conns().find((c) => c.url === location.origin)?.name || name);
      }
    } catch {}
  }

  const active = conns().find((c) => c.id === store.get('active', null));
  const target = served || active;
  if (target) connect(target);
  else openSettings();
}

boot();
