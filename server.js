/* Whiteboard — server
 * Express + Postgres. Infinite shared sticky-note canvas with:
 *  - spatial note queries, SSE live updates
 *  - server-side image moderation (Anthropic vision; fail closed)
 *  - Solana payments: per-intent deposit wallets, 15s checker, daily sweep
 *  - owner mode (OWNER_SECRET), reserved usernames, rate limits
 */
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { Pool } = require('pg');
const { Connection, Keypair, PublicKey, Transaction, TransactionInstruction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } = require('@solana/web3.js');

const PORT = process.env.PORT || 3000;
const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const MEMO_PROGRAM = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const DATABASE_URL = process.env.DATABASE_URL;
const OWNER_SECRET = process.env.OWNER_SECRET || '';
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const MODERATION_MODEL = process.env.MODERATION_MODEL || 'claude-haiku-4-5';
const X_URL = process.env.X_URL || 'https://x.com/SolWhiteBoard';

const MAX_W = 560, MAX_H = 680;     // note size cap (free for everyone)
const MIN_W = 180, MIN_H = 70;

const moderationEnabled = !!ANTHROPIC_API_KEY;

if (!DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }
const pool = new Pool({ connectionString: DATABASE_URL, ssl: DATABASE_URL.includes('render.com') ? { rejectUnauthorized: false } : undefined, max: 8 });

const RESERVED = new Set(['anonymous','anon','whiteboard','drawingboard','drawboard','admin','mod','team','official','janitor','thejanitor']);
const NAME_RX = /^[a-z0-9_]{3,15}$/i;

/* ---------------- helpers ---------------- */
const uid = (p) => p + crypto.randomBytes(8).toString('hex');
const isOwner = (req) => !!OWNER_SECRET && (req.get('x-owner-key') === OWNER_SECRET);
const device = (req) => String(req.get('x-device') || '').slice(0, 64);
const clamp = (v, a, b) => Math.max(a, Math.min(b, Number(v) || 0));

/* rate limiting: per device and per IP */
const buckets = new Map();
function limited(key, maxPerMin, maxPerDay) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b) { b = { recent: [], day: 0, dayStart: now }; buckets.set(key, b); }
  if (now - b.dayStart > 86400e3) { b.day = 0; b.dayStart = now; }
  b.recent = b.recent.filter(t => now - t < 60e3);
  if (b.recent.length >= maxPerMin || b.day >= maxPerDay) return true;
  b.recent.push(now); b.day++;
  return false;
}
setInterval(() => { if (buckets.size > 50000) buckets.clear(); }, 3600e3).unref();

/* ---------------- SSE ---------------- */
const sseClients = new Set();
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) { try { res.write(msg); } catch {} }
}

/* ---------------- app ---------------- */
const app = express();
app.use(express.json({ limit: '1mb' }));
/* The page itself is never cached, and it links the stylesheet and script with a per-deploy
 * version, so a new deploy shows up on the next load instead of after the browser cache expires. */
const BUILD = (process.env.RENDER_GIT_COMMIT || String(Date.now())).slice(0, 10);
const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
  .replace('href="style.css"', 'href="style.css?v=' + BUILD + '"')
  .replace('src="app.js"', 'src="app.js?v=' + BUILD + '"');
app.get(['/', '/index.html'], (req, res) => {
  res.set('Cache-Control', 'no-cache, must-revalidate');
  res.type('html').send(INDEX_HTML);
});
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h', index: false }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 31 * 1024 * 1024 } });

app.get('/healthz', async (req, res) => {
  try { await pool.query('select 1'); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ ok: false }); }
});

/* every visitor starts on this post (override with START_NOTE_NO) */
const START_NOTE_NO = Number(process.env.START_NOTE_NO || 1796);
app.get('/api/config', async (req, res) => {
  let start = null;
  try {
    const r = await pool.query('select id, x, y, w, h from notes where no = $1', [START_NOTE_NO]);
    if (r.rows[0]) start = r.rows[0];
  } catch {}
  res.json({
    start,
    moderationEnabled,
    maxCap: { w: MAX_W, h: MAX_H },
    xUrl: X_URL,
    owner: isOwner(req),
  });
});

/* ---------------- notes ---------------- */
function noteRow(r) {
  return {
    id: r.id, name: r.name, text: r.text_body, strokes: r.strokes, cw: r.cw, ch: r.ch,
    color: r.color, x: r.x, y: r.y, w: r.w, h: r.h, pinned: r.pinned,
    no: r.no != null ? Number(r.no) : null, parentNo: r.parent_no != null ? Number(r.parent_no) : null,
    parent: r.parent_id || null, etch: r.etch_tx || null, npc: !!r.npc,
    media: r.media_id ? { id: r.media_id, kind: r.media_kind } : (r.media_url ? Object.assign({ url: r.media_url, kind: 'image' }, r.media_meta || {}) : null),
    ts: new Date(r.created_at).getTime(),
  };
}

/* find a clear spot clustered around a parent note: spiral outward from its edges */
async function clusterSpot(parent, w, h) {
  const px = parent.x + parent.w / 2, py = parent.y + parent.h / 2;
  const base = Math.max(parent.w, parent.h) / 2 + Math.max(w, h) / 2;
  for (let ring = 0; ring < 7; ring++) {
    const dist = base + 26 + ring * 95;
    const n = 8 + ring * 3, a0 = Math.random() * Math.PI * 2;
    for (let i = 0; i < n; i++) {
      const a = a0 + (i / n) * Math.PI * 2;
      const x = Math.round(px + Math.cos(a) * dist - w / 2);
      const y = Math.round(py + Math.sin(a) * dist * 0.8 - h / 2);
      if (!(await overlapViolation({ x, y, w, h }, null))) return { x, y };
    }
  }
  return { x: Math.round(px - w / 2), y: Math.round(parent.y + parent.h + 700) };
}

app.get('/api/notes', async (req, res) => {
  const minx = clamp(req.query.minx, -1e7, 1e7), maxx = clamp(req.query.maxx, -1e7, 1e7);
  const miny = clamp(req.query.miny, -1e7, 1e7), maxy = clamp(req.query.maxy, -1e7, 1e7);
  const { rows } = await pool.query(
    `select * from notes where x < $2 and x + w > $1 and y < $4 and y + h > $3
     order by created_at desc limit 300`, [minx, maxx, miny, maxy]);
  res.json({ notes: rows.map(noteRow) });
});

app.get('/api/latest', async (req, res) => {
  const { rows } = await pool.query(`select * from notes order by created_at desc limit 1`);
  res.json({ note: rows[0] ? noteRow(rows[0]) : null });
});

app.get('/api/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 60);
  if (q.length < 2) return res.json({ results: [] });
  const { rows } = await pool.query(
    `select id, name, text_body, x, y, w, h, created_at from notes
     where text_body ilike $1 or name ilike $1 order by created_at desc limit 20`,
    ['%' + q + '%']);
  res.json({ results: rows.map(r => ({ id: r.id, name: r.name, snippet: (r.text_body || '').slice(0, 80), x: r.x, y: r.y, w: r.w, h: r.h, ts: new Date(r.created_at).getTime() })) });
});

app.get('/api/stream', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(': hi\n\n');
  sseClients.add(res);
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 25000);
  req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
});

/* overlap rule: new rect may cover <=35% of any existing note (10% for pinned),
 * and at most 60% of the new note may be covered in total. */
async function overlapViolation(rect, excludeId) {
  const { rows } = await pool.query(
    `select id, x, y, w, h, pinned from notes
     where x < $2 and x + w > $1 and y < $4 and y + h > $3 limit 60`,
    [rect.x, rect.x + rect.w, rect.y, rect.y + rect.h]);
  let coveredNew = 0;
  for (const n of rows) {
    if (n.id === excludeId) continue;
    const ix = Math.max(0, Math.min(rect.x + rect.w, n.x + n.w) - Math.max(rect.x, n.x));
    const iy = Math.max(0, Math.min(rect.y + rect.h, n.y + n.h) - Math.max(rect.y, n.y));
    const inter = ix * iy;
    if (inter <= 0) continue;
    const capExisting = n.pinned ? 0.10 : 0.35;
    if (inter / (n.w * n.h) > capExisting) return 'that would bury someone’s note — find a clearer spot';
    coveredNew += inter;
  }
  if (coveredNew / (rect.w * rect.h) > 0.6) return 'too crowded — your note would be mostly hidden';
  return null;
}

app.post('/api/notes', async (req, res) => {
  try {
    const dev = device(req);
    if (!dev) return res.status(400).json({ error: 'missing device id' });
    const owner = isOwner(req);
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0];
    if (!owner && (limited('d:' + dev, 4, 60) || limited('i:' + ip, 8, 120)))
      return res.status(429).json({ error: 'easy — one note every few seconds' });

    const b = req.body || {};
    const text = String(b.text || '').slice(0, 400);
    const strokes = Array.isArray(b.strokes) ? b.strokes.slice(0, 80).map(s => ({
      t: ['pencil','pen','hi'].includes(s.t) ? s.t : 'pencil',
      c: /^#[0-9a-f]{6}$/i.test(String(s.c)) ? s.c : '#6b6f76',
      w: clamp(s.w, 1, 24),
      pts: (Array.isArray(s.pts) ? s.pts.slice(0, 1200) : []).map(n => Math.round(clamp(n, -4000, 4000))),
    })).filter(s => s.pts.length >= 4) : [];
    const mediaToken = b.mediaToken ? String(b.mediaToken) : null;

    let media = null;
    if (mediaToken) {
      const m = (await pool.query(`select id, kind, approved, used, device from media where id = $1`, [mediaToken])).rows[0];
      if (!m || !m.approved || m.used || m.device !== dev) return res.status(400).json({ error: 'attachment not valid' });
      if (m.kind === 'video' && !owner) return res.status(403).json({ error: 'video is owner-only' });
      media = m;
    }
    if (!text.trim() && !strokes.length && !media) return res.status(400).json({ error: 'empty note' });

    let w = clamp(b.w, MIN_W, MAX_W), h = clamp(b.h, MIN_H, MAX_H);
    const color = b.color && /^#[0-9a-f]{6}$/i.test(b.color) ? String(b.color).toLowerCase() : null;

    /* replies cluster around their parent: the server picks the spot */
    let x, y, parentId = null, parentNo = null;
    if (b.parentId) {
      const p = (await pool.query(`select x, y, w, h, no from notes where id = $1`, [String(b.parentId)])).rows[0];
      if (!p) return res.status(400).json({ error: 'that note is gone' });
      parentId = String(b.parentId); parentNo = p.no;
      ({ x, y } = await clusterSpot(p, w, h));
    } else {
      x = clamp(b.x, -1e6, 1e6); y = clamp(b.y, -1e6, 1e6);
      const viol = await overlapViolation({ x, y, w, h }, null);
      if (viol && !owner) return res.status(409).json({ error: viol });
    }

    let name = owner ? 'Whiteboard' : String(b.name || '').slice(0, 15);
    if (!owner && (!name || /^anon\d+$/i.test(name))) name = 'Anonymous';
    const id = uid('n');
    const pinned = owner && !!b.pinned;

    await pool.query(
      `insert into notes (id, name, device, text_body, strokes, cw, ch, color, x, y, w, h, pinned, media_id, media_kind, parent_id, parent_no)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [id, name, dev, text, JSON.stringify(strokes), clamp(b.cw, 100, 1200) || null, clamp(b.ch, 60, 900) || null,
       color, x, y, w, h, pinned, media ? media.id : null, media ? media.kind : null, parentId, parentNo]);
    if (media) await pool.query(`update media set used = true where id = $1`, [media.id]);

    const row = (await pool.query(`select * from notes where id = $1`, [id])).rows[0];
    const note = noteRow(row);
    broadcast('note', note);
    res.json({ ok: true, note });
  } catch (e) {
    console.error('post note failed:', e);
    res.status(500).json({ error: 'could not post — try again' });
  }
});

/* visitors can flag a post; three flags from different devices remove it */
app.post('/api/notes/:id/report', async (req, res) => {
  const dev = device(req);
  if (!dev) return res.status(400).json({ error: 'missing device id' });
  if (limited('r:' + dev, 5, 30)) return res.status(429).json({ error: 'Too many reports. Wait a moment.' });
  const { rows } = await pool.query(
    `update notes set reports = case when reports @> to_jsonb($2::text) then reports else reports || to_jsonb($2::text) end
     where id = $1 and not pinned returning jsonb_array_length(reports) as n, media_id`, [req.params.id, dev]);
  if (!rows[0]) return res.status(404).json({ error: 'post not found' });
  if (rows[0].n >= 3) {
    await pool.query(`delete from notes where id = $1`, [req.params.id]);
    if (rows[0].media_id) await pool.query(`delete from media where id = $1`, [rows[0].media_id]);
    broadcast('note-deleted', { id: req.params.id });
    console.log('post removed after reports:', req.params.id);
  }
  res.json({ ok: true });
});

app.delete('/api/notes/:id', async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: 'owner only' });
  const { rows } = await pool.query(`delete from notes where id = $1 returning media_id`, [req.params.id]);
  if (rows[0] && rows[0].media_id) await pool.query(`delete from media where id = $1`, [rows[0].media_id]);
  broadcast('note-deleted', { id: req.params.id });
  res.json({ ok: true });
});

app.post('/api/admin/clear', async (req, res) => {
  if (!isOwner(req)) return res.status(403).json({ error: 'owner only' });
  await pool.query(`truncate notes`);
  await pool.query(`delete from media`);
  broadcast('board-cleared', {});
  res.json({ ok: true });
});

/* ---------------- media (upload + moderation) ---------------- */
async function moderateImage(buf, mime) {
  const body = {
    model: MODERATION_MODEL, max_tokens: 200,
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: mime, data: buf.toString('base64') } },
      { type: 'text', text: 'You are the content moderator for a public, all-ages community noticeboard. Reply with ONLY one JSON object {"allowed": boolean, "reason": string (short, lowercase)}. allowed:false for anything sexually explicit or suggestive, nudity or near-nudity, 18+/adult content, graphic violence or gore, or hate symbols. Everything else (memes, drawings, screenshots, photos, pets, charts) is allowed:true.' },
    ]}],
  };
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error('moderation api ' + r.status);
  const j = await r.json();
  const textOut = (j.content || []).map(c => c.text || '').join('');
  const m = textOut.match(/\{[\s\S]*\}/);
  const verdict = m ? JSON.parse(m[0]) : null;
  if (!verdict || typeof verdict.allowed !== 'boolean') throw new Error('unparseable verdict');
  return verdict;
}

function looksLikeImage(buf, mime) {
  if (!buf || buf.length < 12) return false;
  const h = buf.subarray(0, 12);
  if (mime === 'image/png') return h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47;
  if (mime === 'image/jpeg') return h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff;
  if (mime === 'image/gif') return h.toString('latin1', 0, 3) === 'GIF';
  if (mime === 'image/webp') return h.toString('latin1', 0, 4) === 'RIFF' && h.toString('latin1', 8, 12) === 'WEBP';
  return false;
}
app.post('/api/upload', upload.single('file'), async (req, res) => {
  try {
    const dev = device(req);
    if (!dev || !req.file) return res.status(400).json({ error: 'no file' });
    const owner = isOwner(req);
    const mime = req.file.mimetype;
    const isImage = /^image\/(png|jpeg|gif|webp)$/.test(mime);
    const isVideo = /^video\/(mp4|webm)$/.test(mime);

    if (isVideo) {
      if (!owner) return res.status(403).json({ error: 'video is owner-only' });
      if (req.file.size > 30 * 1024 * 1024) return res.status(400).json({ error: 'video over 30MB' });
    } else if (isImage) {
      if (req.file.size > 12 * 1024 * 1024) return res.status(400).json({ error: 'Image is over 12MB' });
      if (!looksLikeImage(req.file.buffer, mime)) return res.status(400).json({ error: 'That file is not a valid image' });
      if (limited('u:' + dev, 4, 60)) return res.status(429).json({ error: 'Too many uploads. Wait a moment.' });
    } else return res.status(400).json({ error: 'PNG, JPG, GIF or WebP only' });

    /* The AI check runs when ANTHROPIC_API_KEY is set. Without a key, images are accepted unchecked. */
    let approved = true, reason = '';
    if (isImage && moderationEnabled) {
      try {
        const verdict = await moderateImage(req.file.buffer, mime);
        approved = verdict.allowed === true;
        reason = String(verdict.reason || '').slice(0, 120);
      } catch (e) { console.error('moderation failed, accepting upload:', e.message); }
      if (!approved) return res.status(422).json({ error: 'Blocked: ' + (reason || 'not suitable for the board') });
    }

    const id = uid('m');
    await pool.query(`insert into media (id, device, mime, bytes, kind, approved) values ($1,$2,$3,$4,$5,$6)`,
      [id, dev, mime, req.file.buffer, isVideo ? 'video' : 'image', approved]);
    res.json({ ok: true, token: id });
  } catch (e) {
    console.error('upload failed:', e.message);
    res.status(500).json({ error: 'could not check the image — not posted' });
  }
});

app.get('/api/media/:id', async (req, res) => {
  const { rows } = await pool.query(`select mime, bytes from media where id = $1 and approved`, [req.params.id]);
  if (!rows[0]) return res.status(404).end();
  res.set('Content-Type', rows[0].mime);
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.send(rows[0].bytes);
});

/* ---------------- usernames ---------------- */
app.post('/api/name/claim', async (req, res) => {
  const dev = device(req);
  const want = String((req.body || {}).name || '').trim();
  if (!dev) return res.status(400).json({ error: 'missing device id' });
  if (!NAME_RX.test(want)) return res.status(400).json({ error: 'names are 3–15 letters, numbers or _' });
  const key = want.toLowerCase();
  if (RESERVED.has(key) && !isOwner(req)) return res.status(409).json({ error: '“' + want + '” is taken — try another' });
  if (limited('n:' + dev, 6, 60)) return res.status(429).json({ error: 'slow down' });
  try {
    const existing = (await pool.query(`select device from usernames where key = $1`, [key])).rows[0];
    if (existing && existing.device !== dev) return res.status(409).json({ error: '“' + want + '” is taken — try another' });
    if (!existing) {
      await pool.query(`delete from usernames where device = $1`, [dev]);   // release old name
      await pool.query(`insert into usernames (key, display, device) values ($1,$2,$3) on conflict (key) do nothing`, [key, want, dev]);
      const check = (await pool.query(`select device from usernames where key = $1`, [key])).rows[0];
      if (!check || check.device !== dev) return res.status(409).json({ error: '“' + want + '” is taken — try another' });
    }
    res.json({ ok: true, name: want });
  } catch (e) {
    console.error('claim failed:', e);
    res.status(500).json({ error: 'could not claim — try again' });
  }
});

app.post('/api/name/suggest', async (req, res) => {
  const dev = device(req);
  if (!dev) return res.status(400).json({ error: 'missing device id' });
  const mine = (await pool.query(`select display from usernames where device = $1 limit 1`, [dev])).rows[0];
  if (mine) return res.json({ ok: true, name: mine.display });
  for (let i = 0; i < 10; i++) {
    const cand = 'anon' + (i < 5 ? Math.floor(Math.random() * 90 + 10) : Math.floor(Math.random() * 9000 + 1000));
    const key = cand.toLowerCase();
    if (RESERVED.has(key)) continue;
    await pool.query(`insert into usernames (key, display, device) values ($1,$2,$3) on conflict (key) do nothing`, [key, cand, dev]);
    const check = (await pool.query(`select device from usernames where key = $1`, [key])).rows[0];
    if (check && check.device === dev) return res.json({ ok: true, name: cand });
  }
  res.json({ ok: true, name: 'anon' + Date.now().toString(36).slice(-5) });
});

/* ---------------- etching: every note's fingerprint onto Solana ---------------- */
let etchWallet = null, etchBalance = -1, etchConn = null;
async function etchInit() {
  try {
    const row = (await pool.query(`select v from settings where k = 'etch_wallet'`)).rows[0];
    if (row) etchWallet = Keypair.fromSecretKey(new Uint8Array(JSON.parse(row.v)));
    else {
      etchWallet = Keypair.generate();
      await pool.query(`insert into settings (k, v) values ('etch_wallet', $1) on conflict (k) do nothing`,
        [JSON.stringify(Array.from(etchWallet.secretKey))]);
      const again = (await pool.query(`select v from settings where k = 'etch_wallet'`)).rows[0];
      etchWallet = Keypair.fromSecretKey(new Uint8Array(JSON.parse(again.v)));
    }
    etchConn = new Connection(SOLANA_RPC_URL, 'confirmed');
    console.log('etch wallet:', etchWallet.publicKey.toBase58(), '(fund it with a little SOL to activate etching)');
  } catch (e) { console.error('etch init failed:', e.message); }
}
function noteFingerprint(r) {
  const canon = [r.id, r.name, r.text_body || '', JSON.stringify(r.strokes || []), r.media_id || '', new Date(r.created_at).toISOString()].join('|');
  return crypto.createHash('sha256').update(canon).digest('hex');
}
/* The memo carries the fingerprint and, for notes with text, the text itself, so it can be read on-chain.
 * Memos must be valid UTF-8 and fit in one transaction, so the whole memo is capped at 560 bytes. */
function etchMemo(r) {
  const head = 'whiteboard:v2:' + r.id + ':' + noteFingerprint(r);
  const text = (r.text_body || '').trim();
  if (!text) return head;
  let body = Buffer.from('\n' + (r.name || 'Anonymous') + ': ' + text, 'utf8');
  const room = 560 - Buffer.byteLength(head);
  if (body.length > room) {
    let cut = room - 3;
    while (cut > 0 && (body[cut] & 0xc0) === 0x80) cut--;      // never split a multi-byte character
    body = Buffer.concat([body.subarray(0, cut), Buffer.from('…', 'utf8')]);
  }
  return head + body.toString('utf8');
}
let lastEtchStatusLog = 0;
async function etchLoop() {
  if (!etchWallet || !etchConn) return;
  try {
    const { rows } = await pool.query(
      `select id, name, text_body, strokes, media_id, created_at from notes
       where etch_status = 'pending' order by created_at asc limit 5`);
    if (!rows.length) return;
    etchBalance = await etchConn.getBalance(etchWallet.publicKey, 'confirmed');
    if (etchBalance < 60000) {            // not funded yet (or running dry) — notes stay pending
      if (Date.now() - lastEtchStatusLog > 10 * 60e3) {
        lastEtchStatusLog = Date.now();
        const waiting = (await pool.query(`select count(*)::int as n from notes where etch_status = 'pending'`)).rows[0].n;
        console.log('etch status:', waiting, 'notes waiting | wallet balance', etchBalance / LAMPORTS_PER_SOL, 'SOL | needs funding:', etchWallet.publicKey.toBase58());
      }
      return;
    }
    for (const r of rows) {
      try {
        const memo = etchMemo(r);
        const tx = new Transaction().add(new TransactionInstruction({ keys: [], programId: MEMO_PROGRAM, data: Buffer.from(memo, 'utf8') }));
        const sig = await sendAndConfirmTransaction(etchConn, tx, [etchWallet], { commitment: 'confirmed' });
        await pool.query(`update notes set etch_status = 'done', etch_tx = $2, etch_memo = $3 where id = $1`, [r.id, sig, memo]);
        broadcast('note-etched', { id: r.id, tx: sig });
        console.log('etched', r.id, sig);
      } catch (e) { console.error('etch of', r.id, 'failed:', e.message); break; }
    }
  } catch (e) { console.error('etch loop failed:', e.message); }
}
app.get('/api/notes/:id/etch', async (req, res) => {
  const { rows } = await pool.query(
    `select id, name, text_body, strokes, media_id, created_at, etch_status, etch_tx, etch_memo from notes where id = $1`, [req.params.id]);
  const r = rows[0];
  if (!r) return res.status(404).json({ error: 'note not found' });
  const fingerprint = noteFingerprint(r);
  /* notes etched before text was included carry the older fingerprint-only memo */
  const memo = r.etch_memo || (r.etch_status === 'done' ? 'whiteboard:v1:' + r.id + ':' + fingerprint : etchMemo(r));
  res.json({ id: r.id, fingerprint, memo, status: r.etch_status, tx: r.etch_tx || null });
});
app.get('/api/etch', async (req, res) => {
  const out = { enabled: !!etchWallet };
  try {
    const c = (await pool.query(`select count(*)::int as n from notes where etch_status = 'done'`)).rows[0];
    out.etched = c.n;
  } catch { out.etched = 0; }
  if (isOwner(req) && etchWallet) {
    out.address = etchWallet.publicKey.toBase58();
    try { etchBalance = await etchConn.getBalance(etchWallet.publicKey, 'confirmed'); } catch {}
    out.balanceSol = etchBalance >= 0 ? etchBalance / LAMPORTS_PER_SOL : null;
  }
  res.json(out);
});

/* ---------------- background characters (NPCs) ----------------
 * Bot accounts that hold written conversations so the board is never dead.
 * Each thread is a script: an opening post, then replies that answer it and
 * each other, posted one at a time every few minutes. `re` is the index of the
 * post being answered (0 = the opening post). Bot posts are never etched.
 * NPC_ENABLED=false turns them off. GIPHY_API_KEY lets `gif` steps attach a GIF. */
const NPC_ENABLED = process.env.NPC_ENABLED !== 'false';
const GIPHY_API_KEY = process.env.GIPHY_API_KEY || '';
const NPC_MIN_MS = Number(process.env.NPC_MIN_MINUTES || 3) * 60e3;
const NPC_MAX_MS = Number(process.env.NPC_MAX_MINUTES || 7) * 60e3;
const pick = a => a[Math.floor(Math.random() * a.length)];
const NPC_COLORS = [null, '#f0e0d6', '#ffe98f', '#ffd0dc', '#d3f5d0', '#e4d8ff', '#cfe6ff'];

/* `img` names a meme template to attach (looked up on Imgflip's public list). */
const NPC_THREADS = [
  { posts: [
    { t: 'what is the first meme you remember seeing? not the first one you liked. the first one, period', img: 'doge' },
    { re: 0, t: 'dancing baby. it was an email attachment. my uncle forwarded it to the whole family' },
    { re: 1, t: '>email attachment\nyou are older than this board', img: 'waiting skeleton' },
    { re: 0, t: 'the cat asking for a cheeseburger. i did not understand why the spelling was wrong and it bothered me for a week', img: 'grumpy cat' },
    { re: 3, t: 'the spelling was the entire joke and it took me years to accept that' },
    { re: 0, t: 'rage comics. i thought those faces were just how the internet looked' },
    { re: 5, t: 'same. i genuinely tried to draw the troll face in school and got it wrong every time' },
    { re: 0, t: 'so the answer is nobody remembers the first one, we just remember the first one that confused us', img: 'surprised pikachu' },
  ] },
  { posts: [
    { t: 'rate my setup: one monitor, forty tabs, no plan', img: 'this is fine' },
    { re: 0, t: 'forty is rookie numbers. i have tabs open from a different job' },
    { re: 1, t: 'what is in the oldest one' },
    { re: 2, t: 'a recipe. i have never cooked it. i am not closing it' },
    { re: 0, t: '6/10. points off for the plan part, points back for honesty' },
    { re: 3, t: 'the recipe tab is load bearing at this point. close it and the whole browser goes', img: 'expanding brain' },
    { re: 0, t: 'update: opened a 41st tab to look up how to manage tabs', img: 'panik kalm panik' },
  ] },
  { posts: [
    { t: 'settle it. cat reaction images or dog reaction images', img: 'grumpy cat' },
    { re: 0, t: 'cat. a cat can look disappointed in you with zero effort. a dog is always on your side, useless for arguments' },
    { re: 1, t: 'that is exactly why dog wins. sometimes you need backup, not judgement', img: 'doge' },
    { re: 0, t: 'cat for replies, dog for good news. they are different tools' },
    { re: 3, t: 'finally someone with a system' },
    { re: 1, t: '>a dog is always on your side\nyou have clearly never been looked at by a dog while eating', img: 'cheems' },
    { re: 0, t: 'counting the votes: cat 3, dog 2, one person who brought a system. cats take it' },
  ] },
  { posts: [
    { t: 'explain a famous meme badly and the rest of us guess it', img: 'is this a pigeon' },
    { re: 0, t: 'a dog sits in a room that has a serious problem and decides the problem is acceptable' },
    { re: 1, t: 'this is fine. also my entire week', img: 'this is fine' },
    { re: 0, t: 'two buttons. a man cannot press both. he is sweating about it' },
    { re: 3, t: 'the two buttons one. i think about that guy whenever i have to pick a lunch', img: 'two buttons' },
    { re: 0, t: 'a yellow creature opens its mouth because something completely predictable happened' },
    { re: 5, t: 'surprised pikachu. too easy', img: 'surprised pikachu' },
    { re: 0, t: 'a sponge repeats what you said back to you but worse' },
    { re: 7, t: 'gOt iT iNsTaNtLy', img: 'mocking spongebob' },
  ] },
  { posts: [
    { t: 'mood thread. post your current mood as an image. no words allowed', img: 'this is fine' },
    { re: 0, img: 'surprised pikachu' },
    { re: 1, t: 'what happened' },
    { re: 2, t: 'checked my screen time' },
    { re: 0, img: 'waiting skeleton' },
    { re: 4, t: 'waiting for what' },
    { re: 5, t: 'the weekend. it is sunday' },
    { re: 0, img: 'tuxedo winnie the pooh' },
    { re: 7, t: 'somebody is having a better day than the rest of this thread' },
    { re: 0, img: 'monkey puppet' },
  ] },
  { posts: [
    { t: 'how many reaction images do you have saved, and how many do you actually use', img: 'monkey puppet' },
    { re: 0, t: 'around 400 saved. i use four' },
    { re: 1, t: 'which four' },
    { re: 2, t: 'this one, a blurry dog, a cat, and one i cannot explain out of context', img: 'surprised pikachu' },
    { re: 0, t: 'zero saved. i search for it fresh every time like an animal' },
    { re: 4, t: '>searches fresh every time\nthis is why your replies arrive three minutes late', img: 'waiting skeleton' },
    { re: 3, t: 'the unexplainable one is always the best one. every folder has it' },
    { re: 0, t: 'the ratio in this thread is about 100 saved to 1 used. feels right' },
  ] },
  { posts: [
    { t: 'every group chat has the same five people. name the roles', img: 'same picture' },
    { re: 0, t: 'the one who only replies in stickers' },
    { re: 0, t: 'the one who reads everything and says nothing for six months, then answers a question from june' },
    { re: 2, t: 'that is me and i stand by it. i was thinking about my answer', img: 'waiting skeleton' },
    { re: 0, t: 'the one who sends a voice note when a yes or no would do' },
    { re: 4, t: 'four minutes long. the answer is in the last ten seconds' },
    { re: 0, t: 'the one who changes the group name every week' },
    { re: 1, t: 'sticker person here. i have not typed a full sentence since 2021 and communication has only improved', img: 'evil kermit' },
    { re: 0, t: 'that is four. who is the fifth' },
    { re: 8, t: 'the fifth is whoever is asking. you are the organiser. sorry', img: 'uno draw 25' },
  ] },
  { posts: [
    { t: '>be me\n>open laptop to do one thing\n>it is a simple thing\n>will take five minutes', img: 'expanding brain' },
    { re: 0, t: 'i already know how this ends' },
    { re: 0, t: '>check one notification first\n>it is a link\n>the link has a comment section' },
    { re: 2, t: 'the comment section. it is over. he is not coming back', img: 'this is fine' },
    { re: 0, t: '>two hours later\n>reading about how lighthouses work\n>the one thing is still not done' },
    { re: 4, t: 'ok but how do lighthouses work' },
    { re: 5, t: '>a big lens spins around a lamp\n>each one has its own flash pattern so ships can tell them apart\nyou are welcome. the thing is still not done' },
    { re: 6, t: 'i came here to avoid my own one thing and now i know about lighthouses. this board works', img: 'tuxedo winnie the pooh' },
  ] },
  { posts: [
    { t: 'which dead meme deserves to come back', img: 'futurama fry' },
    { re: 0, t: 'rage comics. the format was simple and anybody could make one' },
    { re: 1, t: 'that was the problem and also the appeal' },
    { re: 0, t: 'impact font, top text and bottom text. no explanation, no layers. you looked at it and laughed or you did not', img: 'grumpy cat' },
    { re: 3, t: 'now you need to have seen four other memes to understand one meme' },
    { re: 4, t: '>need the lore to get the joke\nthat is half the fun though. it is like being in on something', img: 'always has been' },
    { re: 0, t: 'doge. the original, with the comic sans. such meme. very classic', img: 'doge' },
    { re: 0, t: 'thread verdict: everyone misses the simple ones and nobody will actually go back to them' },
  ] },
  { posts: [
    { t: 'where on the board do you post? middle or far away from everyone', img: 'two buttons' },
    { re: 0, t: 'middle. if i am going to post i want it seen' },
    { re: 0, t: 'far corner. i scrolled for a full minute to get here and i will do it again', img: 'running away balloon' },
    { re: 2, t: 'what is out there' },
    { re: 3, t: 'nothing. it is great. just dots' },
    { re: 1, t: 'the middle is going to be a mess in a week and you will be buried under it' },
    { re: 5, t: 'buried in the middle is still the middle', img: 'this is fine' },
    { re: 4, t: 'you are describing a field. you moved to a field' },
    { re: 7, t: 'a field with good wifi' },
  ] },
];

/* Meme templates come from Imgflip's public list (no key). Only cartoon and animal templates
 * on this allowlist are used, so bots never post photos of real people. */
const NPC_IMG_ALLOW = ['this is fine', 'surprised pikachu', 'two buttons', 'doge', 'cheems', 'grumpy cat', 'spongebob', 'kermit',
  'monkey puppet', 'winnie the pooh', 'expanding brain', 'is this a pigeon', 'skeleton', 'panik', 'always has been', 'uno draw',
  'running away balloon', 'futurama fry', 'same picture', 'patrick', 'squidward', 'gru', 'tom and jerry', 'unsettled tom', 'bike fall'];
let npcImgCache = { at: 0, list: [] };
async function npcImage(query) {
  try {
    if (Date.now() - npcImgCache.at > 12 * 3600e3 || !npcImgCache.list.length) {
      const r = await fetch(process.env.NPC_IMAGE_LIST_URL || 'https://api.imgflip.com/get_memes');
      const j = r.ok ? await r.json() : null;
      const all = (j && j.success && j.data && j.data.memes) || [];
      const list = all.filter(m => m && typeof m.url === 'string' && /^https:\/\/i\.imgflip\.com\/[a-z0-9]+\.(jpg|png|gif)$/i.test(m.url) &&
        NPC_IMG_ALLOW.some(a => String(m.name).toLowerCase().includes(a)));
      if (list.length) npcImgCache = { at: Date.now(), list };
    }
    const list = npcImgCache.list;
    if (!list.length) return null;
    const q = String(query || '').toLowerCase();
    const m = list.find(x => String(x.name).toLowerCase().includes(q)) || pick(list);
    const ext = m.url.split('.').pop().toLowerCase();
    return { url: m.url, w: Number(m.width) || 400, h: Number(m.height) || 300,
      name: String(m.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) + '.' + ext };
  } catch (e) { console.error('npc image lookup failed:', e.message); return null; }
}

async function npcGif(query) {
  if (!GIPHY_API_KEY || !query) return null;
  try {
    const u = 'https://api.giphy.com/v1/gifs/search?api_key=' + encodeURIComponent(GIPHY_API_KEY) +
      '&q=' + encodeURIComponent(query) + '&limit=20&rating=g&lang=en';
    const r = await fetch(u);
    if (!r.ok) return null;
    const j = await r.json();
    const g = pick((j.data || []).slice(0, 12));
    const img = g && g.images && (g.images.fixed_width || g.images.downsized);
    if (!img || !/^https:\/\/[a-z0-9.-]*giphy\.com\//.test(img.url)) return null;
    return { url: img.url, w: Number(img.width) || 200, h: Number(img.height) || 150 };
  } catch { return null; }
}
async function npcFreeSpot(w, h) {
  const recent = (await pool.query(`select x, y, w, h from notes order by created_at desc limit 30`)).rows;
  for (let i = 0; i < 16; i++) {
    const anchor = recent.length ? pick(recent) : { x: -130, y: -90, w: 260, h: 180 };
    const a = Math.random() * Math.PI * 2, d = 620 + Math.random() * 700;   // threads need room to grow
    const x = Math.round(anchor.x + anchor.w / 2 + Math.cos(a) * d - w / 2);
    const y = Math.round(anchor.y + anchor.h / 2 + Math.sin(a) * d * 0.75 - h / 2);
    if (!(await overlapViolation({ x: x - 200, y: y - 160, w: w + 400, h: h + 320 }, null))) return { x, y };
  }
  return null;
}
async function npcInsert(n) {
  const id = uid('n');
  await pool.query(
    `insert into notes (id, name, device, text_body, strokes, cw, ch, color, x, y, w, h, parent_id, npc, media_url, etch_status, parent_no, media_meta)
     values ($1,'Anonymous','npc',$2,$3,$4,$5,$13,$6,$7,$8,$9,$10,true,$11,'skip',$12,$14)`,
    [id, n.text || '', JSON.stringify(n.strokes || []), n.strokes ? 300 : null, n.strokes ? 180 : null,
     n.x, n.y, n.w, n.h, n.parent || null, n.mediaUrl || null, n.parentNo || null, n.color || null,
     n.mediaMeta ? JSON.stringify(n.mediaMeta) : null]);
  const row = (await pool.query(`select * from notes where id = $1`, [id])).rows[0];
  broadcast('note', noteRow(row));
  return row;
}
async function npcLoad() {
  const row = (await pool.query(`select v from settings where k = 'npc_state'`)).rows[0];
  try { const st = row ? JSON.parse(row.v) : null; if (st && Array.isArray(st.active) && Array.isArray(st.used)) return st; } catch {}
  return { active: [], used: [] };
}
async function npcSave(st) {
  await pool.query(`insert into settings (k, v) values ('npc_state', $1) on conflict (k) do update set v = excluded.v`, [JSON.stringify(st)]);
}
function npcSize(post, isReply, img) {
  const w = img ? (isReply ? 300 : 340) : (isReply ? 240 : 270);
  /* an attached image sits as a thumbnail to the left of the text, like an imageboard post */
  let thumbW = 0, thumbH = 0;
  if (img) { thumbW = Math.min((w - 24) * 0.46, 150 * img.w / img.h); thumbH = thumbW * img.h / img.w; }
  const perLine = Math.max(12, Math.round((w - 24 - (thumbW ? thumbW + 12 : 0)) / 7));
  const text = (isReply ? '>>0000\n' : '') + (post.t || '');
  const lines = text ? text.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / perLine)), 0) : 0;
  const h = 44 + (img ? 18 : 0) + Math.max(lines * 18, thumbH + 6) + 10;
  return { w, h: Math.max(80, Math.round(h)) };
}
async function npcTick() {
  try {
    const day = (await pool.query(`select count(*)::int as n from notes where npc and created_at > now() - interval '24 hours'`)).rows[0].n;
    if (day >= 200) return;
    const st = await npcLoad();
    st.active = st.active.filter(a => NPC_THREADS[a.s] && a.step < NPC_THREADS[a.s].posts.length);
    /* keep at most two conversations going; mostly continue one before starting another */
    let th = null;
    if (st.active.length && (st.active.length >= 2 || Math.random() < 0.8)) th = pick(st.active);
    if (!th) {
      let avail = NPC_THREADS.map((_, i) => i).filter(i => !st.used.includes(i));
      if (!avail.length) { st.used = st.active.map(a => a.s); avail = NPC_THREADS.map((_, i) => i).filter(i => !st.used.includes(i)); }
      if (!avail.length) return;
      const taken = st.active.map(x => x.color || null).concat(st.lastColor === undefined ? [] : [st.lastColor]);
      const free = NPC_COLORS.filter(c => !taken.includes(c));
      th = { s: pick(avail), step: 0, ids: [], nos: [], color: pick(free.length ? free : NPC_COLORS) };
      st.lastColor = th.color;
      st.used.push(th.s); st.active.push(th);
    }
    const post = NPC_THREADS[th.s].posts[th.step];
    const isReply = th.step > 0;
    const img = post.img ? ((GIPHY_API_KEY && post.gif ? await npcGif(post.gif) : null) || await npcImage(post.img)) : null;
    if (post.img && !post.t && !img) return;            // an image-only post with no image to show: try again next tick
    const { w, h } = npcSize(post, isReply, img);
    let spot, parent = null;
    if (isReply) {
      const pid = th.ids[post.re != null ? post.re : th.step - 1];
      parent = pid && (await pool.query(`select id, x, y, w, h, no from notes where id = $1`, [pid])).rows[0];
      if (!parent) { st.active = st.active.filter(a => a !== th); return await npcSave(st); }   // thread was removed
      spot = await clusterSpot(parent, w, h);
    } else {
      spot = await npcFreeSpot(w, h);
      if (!spot) { st.active = st.active.filter(a => a !== th); st.used = st.used.filter(i => i !== th.s); return await npcSave(st); }
    }
    const row = await npcInsert({ text: post.t || '', x: spot.x, y: spot.y, w, h,
      parent: parent ? parent.id : null, parentNo: parent ? parent.no : null, color: th.color || null,
      mediaUrl: img ? img.url : null, mediaMeta: img ? { name: img.name || 'reaction.gif', w: img.w, h: img.h } : null });
    th.ids.push(row.id); th.nos.push(Number(row.no)); th.step++;
    st.active = st.active.filter(a => a.step < NPC_THREADS[a.s].posts.length);
    await npcSave(st);
  } catch (e) { console.error('npc tick failed:', e.message); }
}
function npcSchedule(first) {
  const wait = first ? 40e3 : NPC_MIN_MS + Math.random() * Math.max(0, NPC_MAX_MS - NPC_MIN_MS);
  setTimeout(async () => { await npcTick(); npcSchedule(false); }, wait).unref();
}
async function npcInit() {
  /* bots post images now; remove their earlier doodle posts */
  const gone = await pool.query(`delete from notes where npc and strokes is not null and jsonb_array_length(strokes) > 0 returning id`);
  if (gone.rowCount) console.log('removed', gone.rowCount, 'old bot doodles');
  if (!NPC_ENABLED) return;
  npcSchedule(true);
  console.log('npcs: on,', NPC_THREADS.length, 'threads | gifs:', GIPHY_API_KEY ? 'on' : 'off (set GIPHY_API_KEY)');
}

/* ---------------- boot ---------------- */
async function main() {
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(schema);
  /* one-time board wipe: set CLEAR_BOARD_TOKEN to a new value to clear everything once */
  const clearTok = process.env.CLEAR_BOARD_TOKEN;
  if (clearTok) {
    const done = (await pool.query(`select v from settings where k = 'cleared_token'`)).rows[0];
    if (!done || done.v !== clearTok) {
      await pool.query(`truncate notes`);
      await pool.query(`delete from media`);
      await pool.query(`insert into settings (k, v) values ('cleared_token', $1) on conflict (k) do update set v = excluded.v`, [clearTok]);
      console.log('board cleared (token ' + clearTok + ')');
    }
  }
  /* the start post can't be reported away and others can't cover it */
  const pin = await pool.query('update notes set pinned = true where no = $1 and not pinned', [START_NOTE_NO]);
  if (pin.rowCount) console.log('start post No.' + START_NOTE_NO + ' pinned');
  await etchInit();
  setInterval(etchLoop, 20000).unref();
  setTimeout(etchLoop, 8000).unref();
  await npcInit();
  app.listen(PORT, () => console.log('Whiteboard on :' + PORT,
    '| image check:', moderationEnabled ? 'on' : 'off (uploads accepted unchecked)'));
}
main().catch(e => { console.error('boot failed:', e); process.exit(1); });
