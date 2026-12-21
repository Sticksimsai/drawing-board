/* Whiteboard — infinite canvas client */
(() => {
'use strict';
const $ = id => document.getElementById(id);
const vp = $('vp'), world = $('world'), bg = $('bg'), bgx = bg.getContext('2d');

/* ---------- identity ---------- */
let device = '';
try { device = localStorage.getItem('db_device') || ''; } catch {}
if (!device) { device = 'd' + Math.random().toString(36).slice(2, 12) + Date.now().toString(36); try { localStorage.setItem('db_device', device); } catch {} }

let ownerKey = '';
try {
  const q = new URLSearchParams(location.search);
  if (q.get('owner')) { localStorage.setItem('db_owner', q.get('owner')); history.replaceState(null, '', location.pathname); }
  ownerKey = localStorage.getItem('db_owner') || '';
} catch {}

function hdrs(extra) {
  const h = Object.assign({ 'x-device': device }, extra || {});
  if (ownerKey) h['x-owner-key'] = ownerKey;
  return h;
}
async function api(path, opts) {
  const o = opts || {};
  o.headers = hdrs(o.headers);
  const r = await fetch(path, o);
  let j = null; try { j = await r.json(); } catch {}
  if (!r.ok) { const e = new Error((j && j.error) || ('request failed (' + r.status + ')')); e.status = r.status; e.body = j; throw e; }
  return j;
}

/* ---------- config ---------- */
let CFG = { moderationEnabled: false, maxCap: { w: 560, h: 680 }, xUrl: 'https://x.com/SolWhiteBoard', owner: false };
const DEFAULT_PAPER = '#d6daf0';

/* ---------- toast & pill ---------- */
let toastTO;
function toast(msg) { const el = $('toast'); el.textContent = msg; el.classList.add('on'); clearTimeout(toastTO); toastTO = setTimeout(() => el.classList.remove('on'), 3200); }
let pillTO;
function datePill(ts) {
  const el = $('datePill');
  el.textContent = new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short' });
  el.classList.add('on'); clearTimeout(pillTO); pillTO = setTimeout(() => el.classList.remove('on'), 1600);
}

/* ---------- camera ---------- */
const cam = { x: 0, y: 0, z: 1 };
const ZMIN = 0.25, ZMAX = 2;
let vw = innerWidth, vh = innerHeight;
function apply() {
  const tx = vw / 2 - cam.x * cam.z, ty = vh / 2 - cam.y * cam.z;
  world.style.transform = `translate(${tx}px,${ty}px) scale(${cam.z})`;
  drawBg(tx, ty);
  scheduleFetch();
  farCheck();
}
function drawBg(tx, ty) {
  const z = cam.z;
  bgx.clearRect(0, 0, vw, vh);
  /* faint dot grid so panning has motion feedback */
  const sp = 72 * z;
  if (sp > 13) {
    bgx.fillStyle = 'rgba(255,255,255,.075)';
    let ox = tx % sp; if (ox < 0) ox += sp;
    let oy = ty % sp; if (oy < 0) oy += sp;
    const d = Math.max(1.6, 2 * z);
    for (let x = ox; x < vw; x += sp)
      for (let y = oy; y < vh; y += sp) bgx.fillRect(x, y, d, d);
  }
  /* thread lines between replies and the notes they answer */
  bgx.lineWidth = Math.max(1, 1.4 * z);
  bgx.strokeStyle = 'rgba(255,255,255,.4)';
  bgx.fillStyle = 'rgba(255,255,255,.5)';
  for (const n of noteData.values()) {
    if (!n.parent) continue;
    const p = noteData.get(n.parent);
    if (!p) continue;
    const x1 = (p.x + p.w / 2) * z + tx, y1 = (p.y + p.h / 2) * z + ty;
    const x2 = (n.x + n.w / 2) * z + tx, y2 = (n.y + n.h / 2) * z + ty;
    if (Math.max(x1, x2) < -60 || Math.min(x1, x2) > vw + 60 || Math.max(y1, y2) < -60 || Math.min(y1, y2) > vh + 60) continue;
    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2 + 20 * z;   // a little sag, like real thread
    bgx.beginPath(); bgx.moveTo(x1, y1); bgx.quadraticCurveTo(mx, my, x2, y2); bgx.stroke();
    bgx.beginPath(); bgx.arc(x1, y1, 2.6 * z, 0, 7); bgx.fill();
    bgx.beginPath(); bgx.arc(x2, y2, 2.6 * z, 0, 7); bgx.fill();
  }
}
function resize() {
  vw = innerWidth; vh = innerHeight;
  bg.width = vw * devicePixelRatio; bg.height = vh * devicePixelRatio;
  bg.style.width = vw + 'px'; bg.style.height = vh + 'px';
  bgx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
  apply();
}
addEventListener('resize', resize);
const toWorld = (sx, sy) => ({ x: (sx - (vw / 2 - cam.x * cam.z)) / cam.z, y: (sy - (vh / 2 - cam.y * cam.z)) / cam.z });

function flyTo(wx, wy, z, ts) {
  const t0 = performance.now(), dur = 600;
  const from = { x: cam.x, y: cam.y, z: cam.z }, to = { x: wx, y: wy, z: z || cam.z };
  function step(t) {
    const k = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - k, 3);
    cam.x = from.x + (to.x - from.x) * e; cam.y = from.y + (to.y - from.y) * e; cam.z = from.z + (to.z - from.z) * e;
    apply();
    if (k < 1) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
  if (ts) datePill(ts);
}

/* pan / zoom input */
const pointers = new Map();
let panning = false, pinchBase = null;
vp.addEventListener('pointerdown', e => {
  if (ghostEl && e.target === ghostEl || (ghostEl && ghostEl.contains(e.target))) return;
  if (e.target.closest && e.target.closest('.note a, .note .del, .note .rbtn, .note .etch, .note img.thumb, #welcome button, video')) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  vp.setPointerCapture(e.pointerId);
  if (pointers.size === 1) { panning = true; vp.classList.add('panning'); }
  else if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinchBase = { d: Math.hypot(a.x - b.x, a.y - b.y), z: cam.z, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  }
});
vp.addEventListener('pointermove', e => {
  const p = pointers.get(e.pointerId);
  if (!p) return;
  const dx = e.clientX - p.x, dy = e.clientY - p.y;
  p.x = e.clientX; p.y = e.clientY;
  if (pointers.size === 2 && pinchBase) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    const nz = Math.max(ZMIN, Math.min(ZMAX, pinchBase.z * d / pinchBase.d));
    zoomAt(pinchBase.mid.x, pinchBase.mid.y, nz);
  } else if (panning) {
    cam.x -= dx / cam.z; cam.y -= dy / cam.z; apply();
    const now = performance.now(), dt = Math.max(1, now - lastMove);
    vel.x = vel.x * 0.4 + (dx / dt) * 0.6; vel.y = vel.y * 0.4 + (dy / dt) * 0.6;
    lastMove = now;
  }
});
vp.addEventListener('pointerdown', () => { cancelAnimationFrame(glideRAF); glideRAF = null; vel = { x: 0, y: 0 }; });
/* pan inertia */
let vel = { x: 0, y: 0 }, lastMove = 0, glideRAF = null;
function glide() {
  if (Math.abs(vel.x) < 0.015 && Math.abs(vel.y) < 0.015) { glideRAF = null; return; }
  cam.x -= vel.x * 16 / cam.z; cam.y -= vel.y * 16 / cam.z;
  vel.x *= 0.93; vel.y *= 0.93;
  apply();
  glideRAF = requestAnimationFrame(glide);
}
function endPointer(e) {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinchBase = null;
  if (!pointers.size) {
    const wasPanning = panning;
    panning = false; vp.classList.remove('panning');
    if (wasPanning && performance.now() - lastMove < 60 && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      cancelAnimationFrame(glideRAF); glideRAF = requestAnimationFrame(glide);
    }
  }
}
vp.addEventListener('pointerup', endPointer);
vp.addEventListener('pointercancel', endPointer);
addEventListener('wheel', e => {
  if (e.target.closest && e.target.closest('#overlay,#helpOv,#etchOv,#searchDrop')) return;
  e.preventDefault();
  /* scrolling only zooms, towards the pointer; moving the board is done by click-and-drag */
  const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
  const k = e.ctrlKey ? 0.01 : 0.0016;            // trackpad pinch sends small ctrl+wheel deltas
  const nz = Math.max(ZMIN, Math.min(ZMAX, cam.z * Math.exp(-dy * k)));
  if (nz !== cam.z) zoomAt(e.clientX, e.clientY, nz);
}, { passive: false });
function zoomAt(sx, sy, nz) {
  const w = toWorld(sx, sy);
  cam.z = nz;
  cam.x = w.x - (sx - vw / 2) / nz;
  cam.y = w.y - (sy - vh / 2) / nz;
  apply();
}
$('zoomIn').onclick = () => zoomAt(vw / 2, vh / 2, Math.min(ZMAX, cam.z * 1.25));
$('zoomOut').onclick = () => zoomAt(vw / 2, vh / 2, Math.max(ZMIN, cam.z / 1.25));
function startView(s) {
  const z = Math.max(0.5, Math.min(1, (vh - 170) / s.h, (vw - 40) / s.w));
  return { x: s.x + s.w / 2, y: s.y + s.h / 2 + 20 / z, z };
}
$('goCenter').onclick = () => { if (CFG.start) { const v = startView(CFG.start); flyTo(v.x, v.y, v.z); } else flyTo(0, 0, 1); };
$('goLatest').onclick = async () => {
  try { const { note } = await api('/api/latest'); if (note) { addNote(note); flyTo(note.x + note.w / 2, note.y + note.h / 2, 1, note.ts); setTimeout(() => pulse(note.id), 650); } else toast('Nothing on the board yet'); }
  catch { toast('Could not find the latest note'); }
};

/* ---------- notes ---------- */
const noteEls = new Map(), noteData = new Map();
const TICK_RX = /(\$[A-Za-z][A-Za-z0-9_]{1,14})|(0x[a-fA-F0-9]{40})|([1-9A-HJ-NP-Za-km-z]{32,44})/g;
function linkify(text) {
  const frag = document.createDocumentFragment();
  let last = 0, m; TICK_RX.lastIndex = 0;
  while ((m = TICK_RX.exec(text))) {
    if (m.index > last) frag.append(document.createTextNode(text.slice(last, m.index)));
    const a = document.createElement('a');
    a.className = 'tick'; a.textContent = m[0];
    a.href = 'https://x.com/search?q=' + encodeURIComponent(m[0]) + '&src=typed_query';
    a.target = '_blank'; a.rel = 'noopener'; a.title = 'search ' + m[0] + ' on X';
    a.addEventListener('click', ev => confetti(ev.clientX, ev.clientY));
    frag.append(a);
    last = m.index + m[0].length;
  }
  frag.append(document.createTextNode(text.slice(last)));
  return frag;
}
function renderStrokes(canvas, strokes, cw, ch, width) {
  const s = width / (cw || 400);
  canvas.width = Math.round(width * 2); canvas.height = Math.round((ch || 220) * s * 2);
  canvas.style.height = ((ch || 220) * s) + 'px';
  const g = canvas.getContext('2d');
  g.setTransform(2 * s, 0, 0, 2 * s, 0, 0);
  g.lineCap = g.lineJoin = 'round';
  for (const st of strokes) {
    if (!st || !Array.isArray(st.pts) || st.pts.length < 4) continue;
    g.globalCompositeOperation = st.t === 'hi' ? 'multiply' : 'source-over';
    g.globalAlpha = st.t === 'hi' ? .45 : st.t === 'pencil' ? .9 : 1;
    g.strokeStyle = st.c || '#6b6f76';
    g.lineWidth = st.w || 2.2;
    const p = st.pts;
    g.beginPath(); g.moveTo(p[0], p[1]);
    for (let i = 2; i < p.length - 2; i += 2) g.quadraticCurveTo(p[i], p[i + 1], (p[i] + p[i + 2]) / 2, (p[i + 1] + p[i + 3]) / 2);
    g.lineTo(p[p.length - 2], p[p.length - 1]); g.stroke();
  }
  g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
}
function contrastInk(hex) {
  const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? null : { fg: '#fdfbf4', head: '#fdfbf4', sub: 'rgba(253,251,244,.75)' };
}
const shownName = name => (!name || /^anon\d+$/i.test(name)) ? 'Anonymous' : name;
function chanDate(ts) {
  const d = new Date(ts), z = v => String(v).padStart(2, '0');
  return z(d.getMonth() + 1) + '/' + z(d.getDate()) + '/' + String(d.getFullYear()).slice(2) +
    '(' + ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()] + ')' + z(d.getHours()) + ':' + z(d.getMinutes()) + ':' + z(d.getSeconds());
}
function buildNote(n) {
  const el = document.createElement('article');
  el.className = 'note';
  let h = 2166136261; for (let i = 0; i < n.id.length; i++) h = ((h ^ n.id.charCodeAt(i)) * 16777619) >>> 0;
  const r = m => { h = (h * 1103515245 + 12345) >>> 0; return h % m; };
  el.style.setProperty('--tilt', ((r(5) - 2) * 0.4).toFixed(1) + 'deg');
  el.style.left = n.x + 'px'; el.style.top = n.y + 'px';
  el.style.width = n.w + 'px';
  if (n.color) {
    el.style.setProperty('--note-bg', n.color);
    const dark = contrastInk(n.color);
    if (dark) { el.style.setProperty('--note-fg', dark.fg); el.style.setProperty('--note-head', dark.head); el.style.setProperty('--note-sub', dark.sub); }
  }
  /* 4chan-style post header: Name MM/DD/YY(Day)HH:MM:SS No.123 */
  const meta = document.createElement('div'); meta.className = 'meta';
  const b = document.createElement('b'); b.textContent = n.npc ? 'Anonymous' : shownName(n.name);
  const t = document.createElement('time'); t.textContent = chanDate(n.ts);
  const no = document.createElement('a'); no.className = 'no';
  no.textContent = 'No.' + (n.no || '—'); no.title = 'Reply to this post';
  meta.append(b, t, no);
  if (n.id !== 'ghost') {
    no.addEventListener('click', ev => { ev.stopPropagation(); openReply(n); });
    const fl = document.createElement('button'); fl.className = 'rbtn flag'; fl.textContent = '⚑'; fl.title = 'Report this post';
    let armed = 0;
    fl.addEventListener('click', async ev => {
      ev.stopPropagation();
      if (Date.now() - armed > 4000) { armed = Date.now(); toast('Press the flag again to report this post'); return; }
      armed = 0;
      try { await api('/api/notes/' + n.id + '/report', { method: 'POST' }); toast('Reported. Thank you.'); fl.disabled = true; }
      catch (e) { toast(e.message); }
    });
    meta.append(fl);
    const rb = document.createElement('button'); rb.className = 'rbtn'; rb.textContent = '▶';
    rb.title = 'Reply';
    rb.addEventListener('click', ev => { ev.stopPropagation(); openReply(n); });
    meta.append(rb);
  }
  el.append(meta);
  /* imageboard layout: file line, then a thumbnail with the text flowing beside it */
  const isVideo = n.media && n.media.kind === 'video';
  const hasImg = n.media && !isVideo && n.id !== 'ghost';
  if (n.media && n.id !== 'ghost') {
    const f = document.createElement('div'); f.className = 'fileline';
    const nm = n.media.name || (isVideo ? 'video.mp4' : 'image.jpg');
    f.textContent = 'File: ' + nm + (n.media.w && n.media.h ? ' (' + n.media.w + 'x' + n.media.h + ')' : '');
    el.append(f);
  }
  const body = document.createElement('div'); body.className = 'body';
  if (hasImg) {
    const im = document.createElement('img'); im.className = 'thumb'; im.loading = 'lazy';
    if (n.media.url) im.referrerPolicy = 'no-referrer';
    im.src = n.media.url || ('/api/media/' + n.media.id);
    im.alt = 'Image posted by ' + (n.npc ? 'Anonymous' : shownName(n.name));
    im.title = 'Click to enlarge';
    im.onerror = () => im.remove();
    im.addEventListener('click', ev => { ev.stopPropagation(); el.classList.toggle('expanded'); });
    body.append(im);
  }
  if (n.text || n.parentNo) {
    const p = document.createElement('p');
    if (n.parentNo) {
      const q = document.createElement('a'); q.className = 'ql'; q.textContent = '>>' + n.parentNo;
      q.addEventListener('click', ev => {
        ev.stopPropagation();
        const par = noteData.get(n.parent);
        if (par) { flyTo(par.x + par.w / 2, par.y + par.h / 2, Math.max(cam.z, 0.9)); setTimeout(() => pulse(par.id), 650); }
      });
      p.append(q, document.createTextNode('\n'));
    }
    (n.text || '').split('\n').forEach((line, idx, arr) => {
      if (/^>(?!>)/.test(line)) { const g = document.createElement('span'); g.className = 'gt'; g.append(linkify(line)); p.append(g); }
      else p.append(linkify(line));
      if (idx < arr.length - 1) p.append(document.createTextNode('\n'));
    });
    body.append(p);
  } else if (hasImg) body.classList.add('solo');
  if (body.childNodes.length) el.append(body);
  if (Array.isArray(n.strokes) && n.strokes.length) {
    const c = document.createElement('canvas'); el.append(c);
    requestAnimationFrame(() => renderStrokes(c, n.strokes, n.cw, n.ch, n.w - 28));
  }
  if (isVideo) {
    const v = document.createElement('video');
    v.src = '/api/media/' + n.media.id; v.muted = true; v.loop = true; v.autoplay = true; v.playsInline = true;
    v.setAttribute('playsinline', ''); v.addEventListener('click', () => { v.muted = !v.muted; });
    v.title = 'tap for sound'; el.append(v);
  }
  if (n.media && n.media.url && /giphy\.com/.test(n.media.url)) {
    const cr = document.createElement('div'); cr.className = 'gifcredit'; cr.textContent = 'via GIPHY'; el.append(cr);
  }
  if ((n.text || '').trim().toLowerCase() === 'gm') { const s = document.createElement('span'); s.className = 'sun'; s.textContent = '🌞'; el.append(s); }
  if (!n.npc) el.append(etchStamp(n.etch, n.id));
  const del = document.createElement('button'); del.className = 'del'; del.textContent = '×'; del.title = 'Remove (owner)';
  del.addEventListener('click', async () => { try { await api('/api/notes/' + n.id, { method: 'DELETE' }); } catch (e) { toast(e.message); } });
  el.append(del);
  return el;
}
function addNote(n, anim) {
  if (noteEls.has(n.id)) return;
  noteData.set(n.id, n);
  const el = buildNote(n);
  if (anim) { el.classList.add(anim); el.addEventListener('animationend', () => el.classList.remove(anim), { once: true }); }
  noteEls.set(n.id, el);
  world.append(el);
  const wel = $('welcome'); if (wel) wel.remove();
  if (n.parent) dirtyBg();
}
function noteVisible(n) {
  const tl = toWorld(0, 0), br = toWorld(vw, vh);
  return n.x < br.x && n.x + n.w > tl.x && n.y < br.y && n.y + n.h > tl.y;
}
/* live chip when someone posts off-screen */
let chipTO = null;
function announce(n) {
  const chip = $('newChip');
  chip.innerHTML = '';
  const b = document.createElement('b'); b.textContent = shownName(n.name) + ' posted No.' + (n.no || '');
  const s = document.createElement('small'); s.textContent = 'View';
  chip.append(b, s);
  chip.hidden = false;
  chip.onclick = () => {
    chip.hidden = true;
    flyTo(n.x + n.w / 2, n.y + n.h / 2, Math.max(cam.z, 0.9), n.ts);
    setTimeout(() => pulse(n.id), 680);
  };
  clearTimeout(chipTO); chipTO = setTimeout(() => { chip.hidden = true; }, 6000);
}
function removeNote(id) { const el = noteEls.get(id); if (el) el.remove(); noteEls.delete(id); noteData.delete(id); dirtyBg(); }
function dirtyBg() { const tx = vw / 2 - cam.x * cam.z, ty = vh / 2 - cam.y * cam.z; drawBg(tx, ty); }
function etchStamp(tx, id) {
  const s = document.createElement('button'); s.className = 'etch'; s.type = 'button';
  const dot = document.createElement('i');
  const lab = document.createElement('span');
  if (tx) { lab.textContent = 'Etched'; s.title = 'Etched on Solana. Press for the record.'; }
  else { s.classList.add('wait'); lab.textContent = 'Etching'; s.title = 'Waiting to be etched on Solana'; }
  s.append(dot, lab);
  s.addEventListener('click', ev => { ev.stopPropagation(); if (id && id !== 'ghost') openEtch(id); });
  return s;
}
function setEtched(id, tx) {
  const n = noteData.get(id); if (n) n.etch = tx;
  const el = noteEls.get(id); if (!el) return;
  const old = el.querySelector('.etch');
  const fresh = etchStamp(tx, id);
  if (old) old.replaceWith(fresh); else el.append(fresh);
}
/* etch record modal */
function erow(label, value, plain) {
  const d = document.createElement('div'); d.className = 'erow';
  const l = document.createElement('span'); l.className = 'lbl'; l.textContent = label;
  const c = document.createElement('code'); if (plain) c.className = 'plain'; c.textContent = value;
  d.append(l, c); return d;
}
async function openEtch(id) {
  const body = $('etchBody'); body.innerHTML = '';
  $('etchOv').hidden = false;
  try {
    const e = await api('/api/notes/' + encodeURIComponent(id) + '/etch');
    const st = document.createElement('div'); st.className = 'estate' + (e.tx ? '' : ' wait');
    const dot = document.createElement('i'); dot.className = 'dot';
    const tx = document.createElement('span');
    tx.textContent = e.tx ? 'Etched on Solana' : 'Waiting to be etched (usually under a minute)';
    st.append(dot, tx); body.append(st);
    body.append(erow('Note', e.id, true));
    body.append(erow('Fingerprint (SHA-256 of the note)', e.fingerprint));
    body.append(erow('Memo written on-chain', e.memo));
    if (e.tx) {
      body.append(erow('Transaction', e.tx, true));
      const a = document.createElement('a'); a.className = 'elink';
      a.href = 'https://solscan.io/tx/' + encodeURIComponent(e.tx); a.target = '_blank'; a.rel = 'noopener';
      a.textContent = 'View on Solscan';
      body.append(a);
    }
  } catch (err) {
    const p = document.createElement('p'); p.className = 'lede'; p.textContent = 'Could not load the etch record. Try again in a moment.';
    body.append(p);
  }
}
$('etchClose').onclick = () => { $('etchOv').hidden = true; };
$('etchOv').addEventListener('click', e => { if (e.target === $('etchOv')) $('etchOv').hidden = true; });
function pulse(id) { const el = noteEls.get(id); if (el) { el.classList.remove('pulse'); void el.offsetWidth; el.classList.add('pulse'); } }

/* viewport fetch */
let fetchTO = null, lastBox = null;
function scheduleFetch() { clearTimeout(fetchTO); fetchTO = setTimeout(fetchView, 280); }
async function fetchView() {
  const tl = toWorld(0, 0), br = toWorld(vw, vh);
  const pad = (br.x - tl.x);
  const box = { minx: tl.x - pad, maxx: br.x + pad, miny: tl.y - pad, maxy: br.y + pad };
  if (lastBox && Math.abs(box.minx - lastBox.minx) < 50 && Math.abs(box.miny - lastBox.miny) < 50 &&
      Math.abs(box.maxx - lastBox.maxx) < 50 && Math.abs(box.maxy - lastBox.maxy) < 50) return;
  lastBox = box;
  try {
    const { notes } = await api(`/api/notes?minx=${box.minx}&maxx=${box.maxx}&miny=${box.miny}&maxy=${box.maxy}`);
    for (const n of notes) addNote(n);
  } catch {}
}

/* SSE */
function startStream() {
  try {
    const es = new EventSource('/api/stream');
    es.addEventListener('note', e => {
      try {
        const n = JSON.parse(e.data);
        if (noteEls.has(n.id)) return;        // our own post, already placed
        addNote(n, 'arrive');
        if (!noteVisible(n)) announce(n); else pulse(n.id);
      } catch {}
    });
    es.addEventListener('note-deleted', e => { try { removeNote(JSON.parse(e.data).id); } catch {} });
    es.addEventListener('note-etched', e => { try { const d = JSON.parse(e.data); setEtched(d.id, d.tx); setEtchCount(etchCount + 1); } catch {} });
    es.addEventListener('board-cleared', () => { for (const id of [...noteEls.keys()]) removeNote(id); });
    es.onerror = () => { es.close(); setTimeout(startStream, 5000); };
  } catch {}
}

/* ---------- username ---------- */
let myName = '';
const whoName = $('whoName'), whoEdit = $('whoEdit'), whoInput = $('whoInput');
function showName() { whoName.textContent = shownName(myName); $('cName').textContent = CFG.owner ? 'Whiteboard' : shownName(myName); }
async function initName() {
  try { const s = localStorage.getItem('db_name'); if (s) { myName = s; showName(); } } catch {}
  try {
    const { name } = await api('/api/name/suggest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    myName = name; try { localStorage.setItem('db_name', name); } catch {}
  } catch {}
  showName();
}
whoName.onclick = () => { whoName.hidden = true; whoEdit.style.display = 'inline-flex'; whoInput.value = myName; whoInput.focus(); whoInput.select(); };
async function saveName() {
  const want = whoInput.value.trim();
  whoEdit.style.display = 'none'; whoName.hidden = false;
  if (!want || want === myName) return;
  try {
    const { name } = await api('/api/name/claim', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: want }) });
    myName = name; try { localStorage.setItem('db_name', name); } catch {}
    showName(); toast('Your name is now ' + name);
  } catch (e) { toast(e.message); }
}
$('whoSave').onclick = saveName;
whoInput.addEventListener('keydown', e => { if (e.key === 'Enter') saveName(); if (e.key === 'Escape') { whoEdit.style.display = 'none'; whoName.hidden = false; } });

/* ---------- composer ---------- */
const overlay = $('overlay'), composer = $('composer'), cText = $('cText'), cCanvas = $('cCanvas'), cHint = $('cHint'),
      cImg = $('cImg'), cVid = $('cVid'), cPost = $('cPost'), swatch = $('swatch');
let cStrokes = [], cur = null, drawing = false, lastPt = null;
let mediaToken = null, mediaKind = null, mediaUrl = null;
let paperColor = DEFAULT_PAPER;
let noteW = 320;
const TOOLCOL = { pencil: '#55555c', pen: '#1b3fe0', hi: '#ffe14d' };
const TOOLW = { pencil: 2.2, pen: 3.2, hi: 14 };
let tool = 'pencil';

function setupCCanvas() {
  const w = cCanvas.clientWidth, h = cCanvas.clientHeight, dpr = Math.max(1, devicePixelRatio || 1);
  cCanvas.width = Math.round(w * dpr); cCanvas.height = Math.round(h * dpr);
  const g = cCanvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0); g.lineCap = g.lineJoin = 'round';
  redrawC();
}
function redrawC() {
  const g = cCanvas.getContext('2d');
  g.clearRect(0, 0, cCanvas.clientWidth, cCanvas.clientHeight);
  for (const st of cStrokes) paintStroke(g, st);
  if (cur) paintStroke(g, cur);
  cHint.style.display = (cStrokes.length || cur) ? 'none' : 'grid';
  updatePost();
}
function paintStroke(g, st) {
  const p = st.pts; if (p.length < 2) return;
  g.globalCompositeOperation = st.t === 'hi' ? 'multiply' : 'source-over';
  g.globalAlpha = st.t === 'hi' ? .45 : st.t === 'pencil' ? .9 : 1;
  g.strokeStyle = st.c; g.lineWidth = st.w;
  g.beginPath(); g.moveTo(p[0], p[1]);
  if (p.length < 4) g.lineTo(p[0] + .1, p[1] + .1);
  for (let i = 2; i < p.length - 2; i += 2) g.quadraticCurveTo(p[i], p[i + 1], (p[i] + p[i + 2]) / 2, (p[i + 1] + p[i + 3]) / 2);
  if (p.length >= 4) g.lineTo(p[p.length - 2], p[p.length - 1]);
  g.stroke();
  g.globalAlpha = 1; g.globalCompositeOperation = 'source-over';
}
const cPt = e => { const r = cCanvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
cCanvas.addEventListener('pointerdown', e => {
  cCanvas.setPointerCapture(e.pointerId); drawing = true;
  const p = cPt(e);
  if (tool === 'eraser') { eraseC(p); return; }
  cur = { t: tool, c: TOOLCOL[tool], w: TOOLW[tool], pts: [Math.round(p.x), Math.round(p.y)] };
  lastPt = p; redrawC();
});
cCanvas.addEventListener('pointermove', e => {
  if (!drawing) return;
  const p = cPt(e);
  if (tool === 'eraser') { eraseC(p); return; }
  if (!cur) return;
  if (Math.hypot(p.x - lastPt.x, p.y - lastPt.y) < 1.2) return;
  cur.pts.push(Math.round(p.x), Math.round(p.y)); lastPt = p; redrawC();
});
addEventListener('pointerup', () => { if (!drawing) return; drawing = false; if (cur) { if (cur.pts.length >= 4 && cStrokes.length < 80) cStrokes.push(cur); cur = null; redrawC(); } });
function eraseC(p) {
  const R = 10;
  for (let i = cStrokes.length - 1; i >= 0; i--) {
    const pts = cStrokes[i].pts;
    for (let j = 0; j < pts.length - 2; j += 2) {
      const d = segDist(p.x, p.y, pts[j], pts[j + 1], pts[j + 2], pts[j + 3]);
      if (d < R + cStrokes[i].w / 2) { cStrokes.splice(i, 1); redrawC(); return; }
    }
  }
}
function segDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1, L2 = dx * dx + dy * dy;
  let t = L2 ? ((px - x1) * dx + (py - y1) * dy) / L2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/* tools + colour picker (ink + paper modes) */
document.querySelectorAll('#cTools .tool[data-tool]').forEach(b => {
  b.addEventListener('click', () => {
    tool = b.dataset.tool;
    document.querySelectorAll('#cTools .tool[data-tool]').forEach(x => x.setAttribute('aria-pressed', x === b ? 'true' : 'false'));
    if (TOOLCOL[tool]) { swatch.classList.add('on'); swatch.style.background = TOOLCOL[tool]; }
    else { swatch.classList.remove('on'); cpick.hidden = true; }
  });
});
swatch.style.background = TOOLCOL.pencil;
const cpick = $('cpick'), cpWheel = $('cpWheel'), cpLight = $('cpLight'), cpPrev = $('cpPrev'), cpHexEl = $('cpHex');
let cpH = 210, cpS = .05, cpL = .44, cpMode = 'ink';
const PRESETS = ['#111113','#55555c','#e5484d','#f76b15','#e3b505','#30a46c','#12a594','#1b3fe0','#6e56cf','#d6409f','#e86f9e','#7a4a21','#8b8b93','#0e7490'];
const PAPERS = ['#d6daf0','#f0e0d6','#ffe98f','#ffd0dc','#d3f5d0','#e4d8ff','#1b1b1e'];
function hslToHex(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  const f = n => { const k = (n + h / 30) % 12; const v = l - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1))); return Math.round(v * 255).toString(16).padStart(2, '0'); };
  return '#' + f(0) + f(8) + f(4);
}
function hexToHsl(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255, g = parseInt(hex.slice(3, 5), 16) / 255, b = parseInt(hex.slice(5, 7), 16) / 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2; let h = 0, s = 0;
  if (mx !== mn) { const d = mx - mn; s = l > .5 ? d / (2 - mx - mn) : d / (mx + mn); h = (mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4) * 60; }
  return { h, s, l };
}
function drawWheel() {
  const g = cpWheel.getContext('2d'), W = cpWheel.width, c = W / 2, r = c - 4;
  g.clearRect(0, 0, W, W);
  const L = Math.round(cpL * 100);
  for (let a = 0; a < 360; a += 2) {
    g.beginPath(); g.moveTo(c, c);
    g.arc(c, c, r, (a - 1.4) * Math.PI / 180, (a + 2.4) * Math.PI / 180); g.closePath();
    g.fillStyle = 'hsl(' + a + ',100%,' + L + '%)'; g.fill();
  }
  const grad = g.createRadialGradient(c, c, 0, c, c, r);
  grad.addColorStop(0, 'hsl(0,0%,' + L + '%)'); grad.addColorStop(1, 'hsla(0,0%,' + L + '%,0)');
  g.beginPath(); g.arc(c, c, r, 0, 7); g.fillStyle = grad; g.fill();
  const ang = cpH * Math.PI / 180, dist = cpS * r;
  g.beginPath(); g.arc(c + dist * Math.cos(ang), c + dist * Math.sin(ang), 8, 0, 7);
  g.lineWidth = 3; g.strokeStyle = cpL > .6 ? '#3a3f45' : '#fff'; g.stroke();
}
function applyPick(hex) {
  if (cpMode === 'ink') { if (TOOLCOL[tool] !== undefined) { TOOLCOL[tool] = hex; swatch.style.background = hex; } }
  else { setPaper(hex); }
  cpPrev.style.background = hex; cpHexEl.textContent = hex;
  cpLight.style.background = 'linear-gradient(90deg,#000,hsl(' + Math.round(cpH) + ',100%,50%),#fff)';
}
function fillPresets(list) {
  const wrap = $('cpSwatches'); wrap.innerHTML = '';
  list.forEach(col => {
    const b = document.createElement('button'); b.style.background = col; b.setAttribute('aria-label', 'colour ' + col);
    b.addEventListener('click', () => { const v = hexToHsl(col); cpH = v.h; cpS = v.s; cpL = v.l; cpLight.value = String(Math.round(v.l * 100)); drawWheel(); applyPick(col); });
    wrap.append(b);
  });
}
let cpDown = false;
function wheelPick(e) {
  const rect = cpWheel.getBoundingClientRect(), W = cpWheel.width, c = W / 2, r = c - 4;
  const x = (e.clientX - rect.left) * (W / rect.width) - c, y = (e.clientY - rect.top) * (W / rect.height) - c;
  const dist = Math.min(r, Math.hypot(x, y));
  cpH = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360; cpS = +(dist / r).toFixed(3);
  drawWheel(); applyPick(hslToHex(cpH, cpS, cpL));
}
cpWheel.addEventListener('pointerdown', e => { cpWheel.setPointerCapture(e.pointerId); cpDown = true; wheelPick(e); });
cpWheel.addEventListener('pointermove', e => { if (cpDown) wheelPick(e); });
addEventListener('pointerup', () => { cpDown = false; });
cpLight.addEventListener('input', () => { cpL = Number(cpLight.value) / 100; drawWheel(); applyPick(hslToHex(cpH, cpS, cpL)); });
function openPicker(mode, current) {
  cpMode = mode;
  fillPresets(mode === 'ink' ? PRESETS : PAPERS);
  const cu = /^#[0-9a-f]{6}$/i.test(current) ? current : '#6b6f76';
  const v = hexToHsl(cu); cpH = v.h; cpS = v.s; cpL = v.l;
  cpLight.value = String(Math.round(v.l * 100));
  cpick.hidden = false; drawWheel(); applyPick(cu);
}
swatch.addEventListener('click', () => { if (!cpick.hidden && cpMode === 'ink') { cpick.hidden = true; return; } openPicker('ink', TOOLCOL[tool] || '#6b6f76'); });
function setPaper(hex) {
  paperColor = hex; composer.style.setProperty('--c-bg', hex);
  composer.classList.toggle('dark', !!contrastInk(hex));
  document.querySelectorAll('#paperRow button').forEach(b => b.setAttribute('aria-checked', b.dataset.c === hex ? 'true' : 'false'));
  updatePost();
}
PAPERS.forEach(col => {
  const b = document.createElement('button'); b.style.background = col; b.dataset.c = col;
  b.setAttribute('role', 'radio'); b.setAttribute('aria-label', 'Note colour ' + col);
  b.addEventListener('click', () => setPaper(col));
  $('paperRow').append(b);
});
function setSize(w) {
  noteW = w;
  document.querySelectorAll('#sizeRow button').forEach(b => b.setAttribute('aria-checked', Number(b.dataset.w) === w ? 'true' : 'false'));
}
document.querySelectorAll('#sizeRow button').forEach(b => b.addEventListener('click', () => setSize(Number(b.dataset.w))));
$('cpDone').addEventListener('click', () => { cpick.hidden = true; });

/* upload */
const fileIn = $('fileIn');
let checking = false;
$('upBtn').addEventListener('click', () => { if (!checking) fileIn.click(); });
fileIn.addEventListener('change', () => { const f = fileIn.files && fileIn.files[0]; fileIn.value = ''; if (f) attachFile(f); });
async function attachFile(f) {
  if (checking) return;
  const okType = /^image\/(png|jpeg|gif|webp)$/.test(f.type) || (CFG.owner && /^video\/(mp4|webm)$/.test(f.type));
  if (!okType) { toast('PNG, JPG, GIF or WebP only'); return; }
  checking = true; $('upBtn').disabled = true; toast(f.type.startsWith('video') ? 'Uploading video…' : 'Uploading…');
  try {
    const fd = new FormData(); fd.append('file', f);
    const r = await fetch('/api/upload', { method: 'POST', headers: hdrs(), body: fd });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { toast(j.error || 'Upload failed'); return; }
    mediaToken = j.token; mediaKind = f.type.startsWith('video') ? 'video' : 'image';
    if (mediaUrl) URL.revokeObjectURL(mediaUrl);
    mediaUrl = URL.createObjectURL(f);
    if (mediaKind === 'video') { cVid.src = mediaUrl; cVid.style.display = 'block'; cImg.style.display = 'none'; cVid.play().catch(() => {}); }
    else { cImg.src = mediaUrl; cImg.style.display = 'block'; cVid.style.display = 'none'; }
    toast('Image attached'); updatePost();
  } catch { toast('Upload failed. Try again.'); }
  finally { checking = false; $('upBtn').disabled = false; }
}
/* drag and drop, or paste, an image or GIF anywhere to start a post with it */
const dropHint = $('dropHint');
let dragDepth = 0;
const hasFiles = e => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; dropHint.hidden = false; });
addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
addEventListener('dragleave', e => { if (!hasFiles(e)) return; dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dropHint.hidden = true; });
addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault(); dragDepth = 0; dropHint.hidden = true;
  const f = [...e.dataTransfer.files].find(x => /^(image|video)\//.test(x.type));
  if (!f) { toast('Drop an image or GIF'); return; }
  if (ghostEl) { toast('Place or cancel the current note first'); return; }
  if (overlay.hidden) { replyTo = null; openComposer(); }
  attachFile(f);
});
addEventListener('paste', e => {
  const f = [...((e.clipboardData && e.clipboardData.files) || [])].find(x => /^image\//.test(x.type));
  if (!f || ghostEl) return;
  e.preventDefault();
  if (overlay.hidden) { replyTo = null; openComposer(); }
  attachFile(f);
});

function updatePost() { cPost.disabled = !(cText.value.trim() || cStrokes.length || mediaToken); }
cText.addEventListener('input', updatePost);

let replyTo = null;
function openComposer() {
  overlay.hidden = false; cpick.hidden = true;
  cText.value = ''; cStrokes = []; cur = null;
  mediaToken = null; mediaKind = null;
  if (mediaUrl) { URL.revokeObjectURL(mediaUrl); mediaUrl = null; }
  cImg.style.display = 'none'; cVid.style.display = 'none'; cImg.removeAttribute('src'); cVid.removeAttribute('src');
  setPaper(DEFAULT_PAPER);
  setSize(replyTo ? 240 : 320);
  $('cMode').textContent = replyTo ? ('Replying to ' + replyTo.name) : 'New note';
  cText.placeholder = replyTo ? ('Reply to ' + replyTo.name + '…') : 'Write something…';
  cPost.textContent = replyTo ? 'Post reply' : 'Place on board';
  showName();
  requestAnimationFrame(setupCCanvas);
}
function openReply(n) { replyTo = { id: n.id, name: '>>' + (n.no || '') }; openComposer(); }
$('add').onclick = () => { replyTo = null; openComposer(); };
$('cCancel').onclick = () => { overlay.hidden = true; };
$('cClose').onclick = () => { overlay.hidden = true; };
addEventListener('resize', () => { if (!overlay.hidden) setupCCanvas(); });

/* ---------- ghost placement ---------- */
let ghostEl = null, ghostPos = null, draft = null;
cPost.onclick = async () => {
  draft = {
    text: cText.value.trim().slice(0, 400),
    strokes: cStrokes.slice(0, 80),
    cw: cCanvas.clientWidth, ch: cCanvas.clientHeight,
    color: paperColor !== DEFAULT_PAPER ? paperColor : null,
    mediaToken, mediaKind,
    w: noteW,
  };
  if (replyTo) {                /* replies skip placement — they cluster around the parent */
    cPost.disabled = true;
    /* measure the real rendered height with an invisible probe note */
    const probe = buildNote({ id: 'ghost', name: myName, text: draft.text, strokes: draft.strokes,
      cw: draft.cw, ch: draft.ch, color: draft.color, x: 0, y: 0, w: draft.w, h: 10, media: null, ts: Date.now() });
    probe.style.visibility = 'hidden'; world.append(probe);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    let h = Math.max(70, Math.round(probe.offsetHeight));
    if (draft.mediaToken) h += 160;
    probe.remove();
    try {
      const { note } = await api('/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: myName, text: draft.text, strokes: draft.strokes, cw: draft.cw, ch: draft.ch,
          color: draft.color, w: draft.w, h, parentId: replyTo.id }) });
      overlay.hidden = true; replyTo = null;
      addNote(note, 'land');
      flyTo(note.x + note.w / 2, note.y + note.h / 2, Math.max(cam.z, 0.9), note.ts);
      setTimeout(() => pulse(note.id), 680);
      toast('Reply posted');
    } catch (e) { toast(e.message); }
    finally { cPost.disabled = false; updatePost(); }
    return;
  }
  overlay.hidden = true;
  startGhost();
};
function startGhost() {
  const n = {
    id: 'ghost', name: CFG.owner ? 'Whiteboard' : myName, text: draft.text, strokes: draft.strokes,
    cw: draft.cw, ch: draft.ch, color: draft.color, x: 0, y: 0, w: draft.w, h: 10,
    media: null, ts: Date.now(),
  };
  ghostEl = buildNote(n);
  ghostEl.classList.add('ghost');
  ghostEl.querySelector('.del').remove();
  if (draft.mediaToken && mediaUrl) {
    if (draft.mediaKind === 'video') { const v = document.createElement('video'); v.src = mediaUrl; v.muted = true; v.loop = true; v.autoplay = true; v.setAttribute('playsinline',''); ghostEl.append(v); v.play().catch(()=>{}); }
    else { const im = document.createElement('img'); im.src = mediaUrl; ghostEl.append(im); }
  }
  const c = toWorld(vw / 2, vh / 2);
  ghostPos = { x: c.x - draft.w / 2, y: c.y - 100 };
  ghostEl.style.left = ghostPos.x + 'px'; ghostEl.style.top = ghostPos.y + 'px';
  world.append(ghostEl);
  $('placeBar').classList.add('on');
  toast('Drag the note where you want it, then press Place here');
  let drag = null;
  ghostEl.addEventListener('pointerdown', e => {
    e.stopPropagation(); ghostEl.setPointerCapture(e.pointerId);
    drag = { sx: e.clientX, sy: e.clientY, x: ghostPos.x, y: ghostPos.y };
  });
  ghostEl.addEventListener('pointermove', e => {
    if (!drag) return;
    ghostPos.x = drag.x + (e.clientX - drag.sx) / cam.z;
    ghostPos.y = drag.y + (e.clientY - drag.sy) / cam.z;
    ghostEl.style.left = ghostPos.x + 'px'; ghostEl.style.top = ghostPos.y + 'px';
  });
  ghostEl.addEventListener('pointerup', () => { drag = null; });
}
function endGhost() {
  if (ghostEl) ghostEl.remove();
  ghostEl = null; $('placeBar').classList.remove('on');
}
$('placeCancel').onclick = () => { endGhost(); overlay.hidden = false; requestAnimationFrame(setupCCanvas); };
$('placeOk').onclick = async () => {
  if (!ghostEl || !draft) return;
  const h = Math.max(70, Math.round(ghostEl.offsetHeight));
  const body = {
    name: myName, text: draft.text, strokes: draft.strokes, cw: draft.cw, ch: draft.ch,
    color: draft.color, x: Math.round(ghostPos.x), y: Math.round(ghostPos.y), w: draft.w, h,
    mediaToken: draft.mediaToken,
  };
  try {
    const { note } = await api('/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    endGhost(); addNote(note, 'land');
    const el = noteEls.get(note.id);
    if (el && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const r = el.getBoundingClientRect();
      setTimeout(() => confetti(r.left + r.width / 2, r.top + 10), 350);
    }
    toast('Note posted');
  } catch (e) {
    if (e.status === 409) { ghostEl.classList.add('bad'); setTimeout(() => ghostEl && ghostEl.classList.remove('bad'), 900); toast(e.message); }
    else toast(e.message);
  }
};

/* ---------- search ---------- */
const searchIn = $('searchIn'), searchDrop = $('searchDrop');
let searchTO = null;
searchIn.addEventListener('input', () => {
  clearTimeout(searchTO);
  const q = searchIn.value.trim();
  if (q.length < 2) { searchDrop.classList.remove('on'); return; }
  searchTO = setTimeout(async () => {
    try {
      const { results } = await api('/api/search?q=' + encodeURIComponent(q));
      searchDrop.innerHTML = '';
      if (!results.length) { searchDrop.classList.remove('on'); return; }
      for (const r of results) {
        const d = document.createElement('div'); d.className = 'sres';
        const b = document.createElement('b'); b.textContent = r.name;
        const s = document.createElement('small');
        const snip = r.snippet || '(drawing / image)';
        const idx = snip.toLowerCase().indexOf(q.toLowerCase());
        if (idx >= 0) {
          s.append(document.createTextNode(snip.slice(0, idx)));
          const mk = document.createElement('mark'); mk.textContent = snip.slice(idx, idx + q.length); s.append(mk);
          s.append(document.createTextNode(snip.slice(idx + q.length)));
        } else s.textContent = snip;
        d.append(b, s);
        d.onclick = () => {
          searchDrop.classList.remove('on');
          flyTo(r.x + r.w / 2, r.y + r.h / 2, Math.max(cam.z, 0.9), r.ts);
          setTimeout(() => { fetchView().then(() => pulse(r.id)); pulse(r.id); }, 680);
        };
        searchDrop.append(d);
      }
      searchDrop.classList.add('on');
    } catch {}
  }, 250);
});
searchIn.addEventListener('keydown', e => {
  if (e.key === 'Escape') { searchDrop.classList.remove('on'); searchIn.blur(); }
  if (e.key === 'Enter' && searchIn.value.trim().toLowerCase() === 'flip') {
    searchIn.value = ''; searchDrop.classList.remove('on');
    document.body.classList.add('flipped');
    setTimeout(() => document.body.classList.remove('flipped'), 5000);
  }
});
document.addEventListener('click', e => { if (!e.target.closest('#searchWrap')) searchDrop.classList.remove('on'); });

/* ---------- help ---------- */
let etchCount = 0;
function setEtchCount(n) { etchCount = n; $('etchCount').textContent = String(n); $('statEtched').textContent = String(n); }
/* how-it-works animation: three scenes on a loop while the dialog is open */
const how = $('howAnim'), stepsEl = document.querySelector('.steps');
let howTimers = [];
const HOW_TEXT = 'gm. first note on the board', HOW_HASH = '9c2e41b7a0d35f6e8812c4f09ab37d51e6f0c2a4b98d7713';
function howStep(n) {
  how.classList.remove('s1', 's2', 's3', 'etched'); if (n) how.classList.add('s' + n);
  document.querySelectorAll('.steps .step').forEach(el => el.classList.toggle('on', Number(el.dataset.step) === n));
}
function stopHow() { howTimers.forEach(t => { clearTimeout(t); clearInterval(t); }); howTimers = []; }
function startHow() {
  stopHow();
  const at = (ms, fn) => howTimers.push(setTimeout(fn, ms));
  const aText = $('aText'), aHash = $('aHash'), aMemoHash = $('aMemoHash'), aBadge = $('aBadge');
  const setBadge = done => { aBadge.classList.toggle('done', done); aBadge.querySelector('em').textContent = done ? 'Etched' : 'Etching'; };
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    stepsEl.classList.remove('live');
    aText.textContent = HOW_TEXT; aHash.textContent = HOW_HASH; aMemoHash.textContent = HOW_HASH.slice(0, 8) + '…';
    how.classList.add('s3', 'etched'); setBadge(true); return;
  }
  stepsEl.classList.add('live');
  const run = () => {
    aText.textContent = ''; aHash.innerHTML = '&nbsp;'; aMemoHash.textContent = '········'; setBadge(false); howStep(0);
    at(250, () => howStep(1));
    for (let i = 1; i <= HOW_TEXT.length; i++) at(500 + i * 62, () => { aText.textContent = HOW_TEXT.slice(0, i); });
    at(3100, () => {
      howStep(2);
      const hex = '0123456789abcdef'; let ticks = 0;
      const iv = setInterval(() => {
        ticks++;
        const fixed = Math.floor(ticks / 26 * HOW_HASH.length);
        let out = HOW_HASH.slice(0, fixed);
        for (let i = fixed; i < HOW_HASH.length; i++) out += hex[Math.floor(Math.random() * 16)];
        aHash.textContent = out;
        if (ticks >= 26) { clearInterval(iv); aHash.textContent = HOW_HASH; }
      }, 70);
      howTimers.push(iv);
    });
    at(5900, () => { howStep(3); aMemoHash.textContent = HOW_HASH.slice(0, 8) + '…'; });
    at(7000, () => { how.classList.add('etched'); setBadge(true); });
    at(10600, run);
  };
  run();
}
function closeHelp() { $('helpOv').hidden = true; stopHow(); try { localStorage.setItem('wb_intro_seen', '1'); } catch {} }
async function openHelp() {
  $('helpOv').hidden = false; startHow();
  try {
    const et = await api('/api/etch');
    setEtchCount(et.etched || 0);
    if (CFG.owner) {
      $('ownerEtch').textContent = 'Owner · fee wallet ' + (et.address || 'n/a') +
        ' · balance ' + (et.balanceSol == null ? 'unknown' : et.balanceSol.toFixed(5) + ' SOL') +
        ' · each etch costs about 0.000005 SOL';
    }
  } catch {}
}
$('helpBtn').onclick = openHelp;
$('etchPill').onclick = openHelp;
$('helpClose').onclick = closeHelp;
$('helpGo').onclick = closeHelp;
$('helpOv').addEventListener('click', e => { if (e.target === $('helpOv')) closeHelp(); });
addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if (!$('etchOv').hidden) $('etchOv').hidden = true;
    else if (!$('helpOv').hidden) closeHelp();
    else if (ghostEl) { endGhost(); overlay.hidden = false; requestAnimationFrame(setupCCanvas); }
  }
});

/* ---------- eggs ---------- */
function confetti(x, y) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  for (let i = 0; i < 10; i++) {
    const s = document.createElement('span');
    s.style.cssText = `position:fixed;left:${x}px;top:${y}px;width:7px;height:7px;z-index:60;pointer-events:none;background:${['#46e6a0','#ffffff','#8e8e97','#ffe98f'][i % 4]};transform:rotate(${i * 36}deg)`;
    document.body.append(s);
    const dx = (Math.random() - .5) * 140, dy = -Math.random() * 110 - 20;
    s.animate([{ transform: 'translate(0,0)', opacity: 1 }, { transform: `translate(${dx}px,${dy + 160}px) rotate(300deg)`, opacity: 0 }], { duration: 800, easing: 'ease-out' }).onfinish = () => s.remove();
  }
}
let farShown = false;
function farCheck() {
  if (farShown) return;
  if (Math.abs(cam.x) > 20000 || Math.abs(cam.y) > 20000) {
    farShown = true;
    const el = document.createElement('article');
    el.className = 'note';
    el.style.cssText = `left:${cam.x - 110}px;top:${cam.y - 60}px;width:220px;--tilt:-2deg`;
    el.innerHTML = '<div class="meta"><b>the janitor</b><time>∞</time></div><p>You are a long way from the board, traveller.</p>';
    world.append(el);
  }
}

/* ---------- contract address ---------- */
$('caPill').onclick = async () => {
  const ca = $('caPill').dataset.ca;
  try { await navigator.clipboard.writeText(ca); }
  catch { const t = document.createElement('textarea'); t.value = ca; document.body.append(t); t.select(); try { document.execCommand('copy'); } catch {} t.remove(); }
  $('caPill').classList.add('copied'); setTimeout(() => $('caPill').classList.remove('copied'), 1600);
  toast('Contract address copied');
};

/* ---------- boot ---------- */
async function boot() {
  resize();
  try { CFG = Object.assign(CFG, await api('/api/config')); } catch {}
  $('xLink').href = CFG.xUrl;
  if (CFG.start) { const v = startView(CFG.start); cam.x = v.x; cam.y = v.y; cam.z = v.z; apply(); }
  if (CFG.owner) { document.body.classList.add('owner'); whoName.classList.add('owner'); myName = 'Whiteboard'; showName(); toast('Owner mode is on'); }
  if (CFG.owner) { fileIn.setAttribute('accept', 'image/png,image/jpeg,image/gif,image/webp,video/mp4,video/webm'); }
  if (!CFG.owner) initName(); else { try { localStorage.setItem('db_name', 'Whiteboard'); } catch {} }
  await fetchView();
  let boardEmpty = !noteData.size;
  if (boardEmpty) { try { boardEmpty = !(await api('/api/latest')).note; } catch {} }
  if (boardEmpty && !$('welcome')) {
    const wel = document.createElement('div'); wel.id = 'welcome';
    const ww = vw < 760 ? 320 : 560;
    wel.style.left = (-ww / 2) + 'px'; wel.style.top = '-190px';
    wel.innerHTML = '<div class="eyebrow"><img src="logo.jpg" alt="">Whiteboard</div>' +
      '<h2>Post it. It\u2019s etched forever.</h2>' +
      '<p>An infinite board anyone can write on. Every note is fingerprinted and written to Solana.</p>' +
      '<div class="row"><button class="pri" id="welNew">New note</button><button class="sec" id="welHow">How it works</button></div>';
    world.append(wel);
    $('welNew').onclick = () => $('add').click();
    $('welHow').onclick = openHelp;
  }
  try { setEtchCount((await api('/api/etch')).etched || 0); } catch {}
  startStream();
  if (CFG.start) setTimeout(() => pulse(CFG.start.id), 400);
  let seen = false; try { seen = !!localStorage.getItem('wb_intro_seen'); } catch {}
  if (!seen) openHelp();      /* first visit: show how it works */
}
boot();
})();
