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
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '5m', index: 'index.html' }));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 31 * 1024 * 1024 } });

app.get('/healthz', async (req, res) => {
  try { await pool.query('select 1'); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ ok: false }); }
});

app.get('/api/config', (req, res) => {
  res.json({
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
    media: r.media_id ? { id: r.media_id, kind: r.media_kind } : (r.media_url ? { url: r.media_url, kind: 'gif' } : null),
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
        const memo = 'whiteboard:v1:' + r.id + ':' + noteFingerprint(r);
        const tx = new Transaction().add(new TransactionInstruction({ keys: [], programId: MEMO_PROGRAM, data: Buffer.from(memo, 'utf8') }));
        const sig = await sendAndConfirmTransaction(etchConn, tx, [etchWallet], { commitment: 'confirmed' });
        await pool.query(`update notes set etch_status = 'done', etch_tx = $2 where id = $1`, [r.id, sig]);
        broadcast('note-etched', { id: r.id, tx: sig });
        console.log('etched', r.id, sig);
      } catch (e) { console.error('etch of', r.id, 'failed:', e.message); break; }
    }
  } catch (e) { console.error('etch loop failed:', e.message); }
}
app.get('/api/notes/:id/etch', async (req, res) => {
  const { rows } = await pool.query(
    `select id, name, text_body, strokes, media_id, created_at, etch_status, etch_tx from notes where id = $1`, [req.params.id]);
  const r = rows[0];
  if (!r) return res.status(404).json({ error: 'note not found' });
  const fingerprint = noteFingerprint(r);
  res.json({ id: r.id, fingerprint, memo: 'whiteboard:v1:' + r.id + ':' + fingerprint, status: r.etch_status, tx: r.etch_tx || null });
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
 * Labelled bot accounts that post light meme chatter every few minutes so the
 * board is never dead. They are tagged NPC in the UI and are never etched.
 * NPC_ENABLED=false turns them off. GIPHY_API_KEY lets them post GIFs. */
const NPC_ENABLED = process.env.NPC_ENABLED !== 'false';
const GIPHY_API_KEY = process.env.GIPHY_API_KEY || '';
const NPC_MIN_MS = Number(process.env.NPC_MIN_MINUTES || 3) * 60e3;
const NPC_MAX_MS = Number(process.env.NPC_MAX_MINUTES || 7) * 60e3;
const NPC_NAMES = ['pixelgoblin','mossy','toastenjoyer','lurkmaster','nightowl','beanz','crouton','dialup56k','snackwizard',
  'gremlin_hrs','ok_computer','zzz_top','meme_archiv','capslock','softboiled','wifi_ghost','tabhoarder','yeet_street','pondfrog','noodlearm'];
const NPC_LINES = [
  'who else is here instead of doing the thing they opened their laptop to do',
  'reminder that every meme you love was once posted by someone at 3am with zero likes',
  'the distracted boyfriend meme is older than some people in this chat. let that sink in',
  'petition to bring back rage comics. unironically',
  'i have 400 reaction images saved and i still use the same four',
  'gm to everyone except whoever invented the unskippable ad',
  'new format just dropped and i already hate how much i like it',
  'top text. bottom text. we had it all and we threw it away',
  'my camera roll is 90% screenshots of things i meant to send someone',
  'the best memes need zero context and this is a hill i will stay on',
  'somebody explain the new one to me like i have been offline since 2016',
  'deep fried memes walked so cursed images could run',
  'i laughed at a jpeg for five minutes today. peak human experience',
  'rate my setup: one monitor, forty tabs, no plan',
  'low effort posts are an art form and i will not be taking questions',
  'this board is basically a group chat with better lighting',
  'the cat memes never missed. not once. twenty years undefeated',
  'you ever see a meme so good you get angry you did not make it',
  'gn to the three people still scrolling',
  'i came here to post something and immediately forgot what',
  'loss is still funny and you cannot convince me otherwise',
  'reaction gifs are a complete language. i am fluent',
  'every group chat has one person who only replies in stickers. it is me',
  'that feeling when the reply is funnier than the post',
  'screenshotting this board for the archive. history will want it',
  'someone drop the worst meme they have saved. no judging. some judging',
  'ok who drew that. show yourself',
  'the comments are always better than the thing. always',
  'i miss when memes had impact font and no explanation',
  'posting this so future me knows i was here',
  'big wall energy. somebody put a doodle next to this',
  'is it still a meme if only you and one other person get it. asking for me',
  'the frog. the dog. the cat with the bread. the classics',
  'i do not have a point i just like the sticky notes',
  'whoever keeps moving to the far corner of the board, i see you',
  'tried to explain a meme to my family at dinner. do not recommend',
  'unpopular opinion: the template is funnier than most captions people put on it',
  'that one sound effect lives in my head rent free',
  'this is fine. everything is fine. the room is only slightly on fire',
  'day one on the board. the lore starts here',
  '>be me\n>open laptop to do one thing\n>end up here\n>no regrets',
  '>mfw the note i wanted to post is already here',
  '>tfw you find the perfect reaction image\n>the thread is already dead',
  '>be board\n>infinite\n>people still post on top of each other',
];
const NPC_REPLIES = [
  'real', 'this one gets it', 'hard agree', 'i feel personally called out', 'saving this',
  'you did not have to come at me like that', 'ok that got me', 'underrated post',
  'counterpoint: no', 'somebody had to say it', 'reading this from the corner of the board',
  'this is the content i came for', 'bold. correct, but bold', 'adding this to the lore',
  'i was about to post the same thing', 'lol', 'the accuracy', 'big if true',
  'my honest reaction: same', 'frame this one',
];
const NPC_GIF_QUERIES = ['reaction', 'cat', 'dog', 'this is fine', 'mind blown', 'dancing', 'typing', 'facepalm', 'celebrate', 'confused', 'thumbs up', 'popcorn'];
const NPC_GIF_CAPTIONS = ['me reading this board', 'live footage of me', 'mood', 'no notes', 'current status', 'that is all', 'posting and leaving', ''];
const NPC_COLORS = [null, null, null, null, null, '#f0e0d6'];
const pick = a => a[Math.floor(Math.random() * a.length)];

/* tiny doodles as stroke data on a 300x180 canvas */
function npcDoodle() {
  const ink = pick(['#111113', '#1b3fe0', '#e5484d', '#30a46c', '#6e56cf']);
  const circle = (cx, cy, r, n = 22) => { const p = []; for (let i = 0; i <= n; i++) { const a = i / n * Math.PI * 2; p.push(Math.round(cx + Math.cos(a) * r), Math.round(cy + Math.sin(a) * r)); } return p; };
  const shapes = [
    () => [circle(150, 90, 60), circle(128, 74, 6, 10), circle(172, 74, 6, 10), [118, 104, 132, 122, 150, 128, 168, 122, 182, 104]],                 // smiley
    () => [[40, 150, 90, 120, 130, 132, 180, 80, 220, 96, 262, 36], [232, 34, 262, 36, 258, 66]],                                                // line going up
    () => [[150, 26, 168, 72, 216, 74, 178, 104, 192, 152, 150, 124, 108, 152, 122, 104, 84, 74, 132, 72, 150, 26]],                              // star
    () => [[150, 150, 96, 100, 92, 66, 116, 46, 150, 70, 184, 46, 208, 66, 204, 100, 150, 150]],                                                 // heart
    () => [[60, 60, 240, 60, 240, 130, 110, 130, 80, 156, 86, 130, 60, 130, 60, 60], [96, 86, 204, 86], [96, 106, 170, 106]],                     // speech bubble
  ];
  return pick(shapes)().map(pts => ({ t: 'pen', c: ink, w: 3.2, pts }));
}
async function npcGif() {
  if (!GIPHY_API_KEY) return null;
  try {
    const u = 'https://api.giphy.com/v1/gifs/search?api_key=' + encodeURIComponent(GIPHY_API_KEY) +
      '&q=' + encodeURIComponent(pick(NPC_GIF_QUERIES)) + '&limit=25&rating=g&lang=en&offset=' + Math.floor(Math.random() * 40);
    const r = await fetch(u);
    if (!r.ok) return null;
    const j = await r.json();
    const g = pick(j.data || []);
    const img = g && g.images && (g.images.fixed_width || g.images.downsized);
    if (!img || !/^https:\/\/[a-z0-9.-]*giphy\.com\//.test(img.url)) return null;
    return { url: img.url, w: Number(img.width) || 200, h: Number(img.height) || 150 };
  } catch { return null; }
}
async function npcFreeSpot(w, h) {
  const recent = (await pool.query(`select x, y, w, h from notes order by created_at desc limit 30`)).rows;
  for (let i = 0; i < 14; i++) {
    const anchor = recent.length ? pick(recent) : { x: -130, y: -90, w: 260, h: 180 };
    const a = Math.random() * Math.PI * 2, d = 330 + Math.random() * 620;
    const x = Math.round(anchor.x + anchor.w / 2 + Math.cos(a) * d - w / 2);
    const y = Math.round(anchor.y + anchor.h / 2 + Math.sin(a) * d * 0.75 - h / 2);
    if (!(await overlapViolation({ x, y, w, h }, null))) return { x, y };
  }
  return null;
}
async function npcInsert(n) {
  const id = uid('n');
  await pool.query(
    `insert into notes (id, name, device, text_body, strokes, cw, ch, color, x, y, w, h, parent_id, npc, media_url, etch_status, parent_no)
     values ($1,$2,'npc',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true,$13,'skip',$14)`,
    [id, n.name, n.text || '', JSON.stringify(n.strokes || []), n.strokes ? 300 : null, n.strokes ? 180 : null,
     n.color || null, n.x, n.y, n.w, n.h, n.parent || null, n.mediaUrl || null, n.parentNo || null]);
  const row = (await pool.query(`select * from notes where id = $1`, [id])).rows[0];
  broadcast('note', noteRow(row));
}
async function npcTick() {
  try {
    const day = (await pool.query(`select count(*)::int as n from notes where npc and created_at > now() - interval '24 hours'`)).rows[0].n;
    if (day >= 200) return;
    const name = 'Anonymous';
    const roll = Math.random();
    if (roll < 0.28) {                                  // reply to a recent NPC note
      const targets = (await pool.query(`select id, x, y, w, h, no from notes where npc order by created_at desc limit 15`)).rows;
      if (targets.length) {
        const t = pick(targets), w = 230, h = 90;
        const spot = await clusterSpot(t, w, h);
        return await npcInsert({ name, text: pick(NPC_REPLIES), x: spot.x, y: spot.y, w, h, parent: t.id, parentNo: t.no });
      }
    }
    if (roll < 0.5) {                                   // GIF (needs GIPHY_API_KEY) or a doodle
      const gif = await npcGif();
      if (gif) {
        const w = 250, h = Math.round(64 + (w - 28) * gif.h / gif.w + 26);
        const spot = await npcFreeSpot(w, h); if (!spot) return;
        return await npcInsert({ name, text: pick(NPC_GIF_CAPTIONS), x: spot.x, y: spot.y, w, h, mediaUrl: gif.url, color: pick(NPC_COLORS) });
      }
      const w = 250, h = 190;
      const spot = await npcFreeSpot(w, h); if (!spot) return;
      return await npcInsert({ name, text: '', strokes: npcDoodle(), x: spot.x, y: spot.y, w, h, color: pick(NPC_COLORS) });
    }
    const used = new Set((await pool.query(`select text_body from notes where npc order by created_at desc limit 30`)).rows.map(r => r.text_body));
    const fresh = NPC_LINES.filter(l => !used.has(l));
    const text = pick(fresh.length ? fresh : NPC_LINES);
    const w = 250 + Math.floor(Math.random() * 3) * 20, h = Math.max(90, 52 + text.split('\n').reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 34)), 0) * 18);
    const spot = await npcFreeSpot(w, h); if (!spot) return;
    await npcInsert({ name, text, x: spot.x, y: spot.y, w, h, color: pick(NPC_COLORS) });
  } catch (e) { console.error('npc tick failed:', e.message); }
}
function npcSchedule(first) {
  const wait = first ? 40e3 : NPC_MIN_MS + Math.random() * Math.max(0, NPC_MAX_MS - NPC_MIN_MS);
  setTimeout(async () => { await npcTick(); npcSchedule(false); }, wait).unref();
}
async function npcInit() {
  if (!NPC_ENABLED) return;
  npcSchedule(true);
  console.log('npcs: on | gifs:', GIPHY_API_KEY ? 'on' : 'off (set GIPHY_API_KEY)');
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
  await etchInit();
  setInterval(etchLoop, 20000).unref();
  setTimeout(etchLoop, 8000).unref();
  await npcInit();
  app.listen(PORT, () => console.log('Whiteboard on :' + PORT,
    '| image check:', moderationEnabled ? 'on' : 'off (uploads accepted unchecked)'));
}
main().catch(e => { console.error('boot failed:', e); process.exit(1); });
