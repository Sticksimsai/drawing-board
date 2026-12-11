/* The Drawing Board — server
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
const { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } = require('@solana/web3.js');

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
const OWNER_SECRET = process.env.OWNER_SECRET || '';
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
const MODERATION_MODEL = process.env.MODERATION_MODEL || 'claude-haiku-4-5';
const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const TREASURY_WALLET = process.env.TREASURY_WALLET || '';
const WALLET_ENCRYPTION_KEY = process.env.WALLET_ENCRYPTION_KEY || '';
const X_URL = process.env.X_URL || 'https://x.com';

const PRICES_SOL = {
  mega: Number(process.env.PRICE_MEGA_SOL || 0.1),
  color: Number(process.env.PRICE_COLOR_SOL || 0.01),
  prime: Number(process.env.PRICE_PRIME_SOL || 1),
};
const PRIME_RADIUS = 600;           // world units around (0,0)
const FREE_W = 340, FREE_H = 420;   // free note cap
const MEGA_W = 560, MEGA_H = 680;
const MIN_W = 180, MIN_H = 120;

const paymentsEnabled = !!WALLET_ENCRYPTION_KEY;
const moderationEnabled = !!ANTHROPIC_API_KEY;

if (!DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }
const pool = new Pool({ connectionString: DATABASE_URL, ssl: DATABASE_URL.includes('render.com') ? { rejectUnauthorized: false } : undefined, max: 8 });

const RESERVED = new Set(['whiteboard','drawingboard','drawboard','admin','mod','team','official','janitor','thejanitor']);
const NAME_RX = /^[a-z0-9_]{3,15}$/i;

/* ---------------- crypto for deposit secrets ---------------- */
function encKey() { return crypto.createHash('sha256').update(WALLET_ENCRYPTION_KEY).digest(); }
function encrypt(buf) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return iv.toString('hex') + ':' + c.getAuthTag().toString('hex') + ':' + ct.toString('hex');
}
function decrypt(s) {
  const [iv, tag, ct] = s.split(':').map(h => Buffer.from(h, 'hex'));
  const d = crypto.createDecipheriv('aes-256-gcm', encKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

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
    prices: PRICES_SOL,
    paymentsEnabled, moderationEnabled,
    primeRadius: PRIME_RADIUS,
    freeCap: { w: FREE_W, h: FREE_H }, megaCap: { w: MEGA_W, h: MEGA_H },
    xUrl: X_URL,
    owner: isOwner(req),
  });
});

/* ---------------- notes ---------------- */
function noteRow(r) {
  return {
    id: r.id, name: r.name, text: r.text_body, strokes: r.strokes, cw: r.cw, ch: r.ch,
    color: r.color, x: r.x, y: r.y, w: r.w, h: r.h, pinned: r.pinned,
    prime: r.prime_until && new Date(r.prime_until) > new Date(),
    media: r.media_id ? { id: r.media_id, kind: r.media_kind } : null,
    ts: new Date(r.created_at).getTime(),
  };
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

async function consumeIntent(intentId, dev, needed) {
  if (!intentId) return null;
  const { rows } = await pool.query(`select * from intents where id = $1`, [intentId]);
  const it = rows[0];
  if (!it || it.device !== dev || it.status !== 'paid') return null;
  const feats = new Set(it.features);
  for (const f of needed) if (!feats.has(f)) return null;
  return it;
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

    const x = clamp(b.x, -1e6, 1e6), y = clamp(b.y, -1e6, 1e6);
    let w = clamp(b.w, MIN_W, MEGA_W), h = clamp(b.h, MIN_H, MEGA_H);
    const color = b.color && /^#[0-9a-f]{6}$/i.test(b.color) ? String(b.color).toLowerCase() : null;

    /* which paid features does this note claim? */
    const needed = [];
    if (w > FREE_W || h > FREE_H) needed.push('mega');
    if (color && color !== '#fff3a8') needed.push('color');
    const cx = x + w / 2, cy = y + h / 2;
    const inPrime = Math.hypot(cx, cy) <= PRIME_RADIUS;
    if (inPrime) needed.push('prime');

    let intent = null;
    if (needed.length && !owner) {
      if (!paymentsEnabled) return res.status(402).json({ error: 'paid features are not live yet', need: needed });
      intent = await consumeIntent(b.intentId, dev, needed);
      if (!intent) return res.status(402).json({ error: 'payment required', need: needed });
    }

    const viol = await overlapViolation({ x, y, w, h }, null);
    if (viol && !owner) return res.status(409).json({ error: viol });

    const name = owner ? 'Whiteboard' : String(b.name || 'anon').slice(0, 15);
    const id = uid('n');
    const primeUntil = inPrime ? (owner ? null : new Date(Date.now() + 24 * 3600e3)) : null;
    const pinned = owner && !!b.pinned;

    await pool.query(
      `insert into notes (id, name, device, text_body, strokes, cw, ch, color, x, y, w, h, pinned, prime_until, media_id, media_kind)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [id, name, dev, text, JSON.stringify(strokes), clamp(b.cw, 100, 1200) || null, clamp(b.ch, 60, 900) || null,
       color, x, y, w, h, pinned, primeUntil, media ? media.id : null, media ? media.kind : null]);
    if (media) await pool.query(`update media set used = true where id = $1`, [media.id]);
    if (intent) await pool.query(`update intents set status = 'used', used_by = $2 where id = $1`, [intent.id, id]);

    const row = (await pool.query(`select * from notes where id = $1`, [id])).rows[0];
    const note = noteRow(row);
    broadcast('note', note);
    res.json({ ok: true, note });
  } catch (e) {
    console.error('post note failed:', e);
    res.status(500).json({ error: 'could not post — try again' });
  }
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
      if (req.file.size > 8 * 1024 * 1024) return res.status(400).json({ error: 'image over 8MB' });
      if (limited('u:' + dev, 3, 40)) return res.status(429).json({ error: 'too many uploads — wait a moment' });
    } else return res.status(400).json({ error: 'png, jpg, gif, webp (or owner mp4/webm) only' });

    let approved = false, reason = '';
    if (isVideo) approved = true;                       // owner-only, trusted
    else if (!moderationEnabled) return res.status(503).json({ error: 'image checks are offline — uploads are disabled for now' });
    else {
      const verdict = await moderateImage(req.file.buffer, mime === 'image/gif' ? 'image/gif' : mime);
      approved = verdict.allowed === true;
      reason = String(verdict.reason || '').slice(0, 120);
      if (!approved) return res.status(422).json({ error: 'blocked: ' + (reason || 'not suitable for the board') });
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

/* ---------------- payments ---------------- */
let connection = null;
if (paymentsEnabled) connection = new Connection(SOLANA_RPC_URL, 'confirmed');

app.post('/api/intent', async (req, res) => {
  if (!paymentsEnabled) return res.status(503).json({ error: 'paid features are not live yet' });
  const dev = device(req);
  if (!dev) return res.status(400).json({ error: 'missing device id' });
  if (limited('p:' + dev, 3, 30)) return res.status(429).json({ error: 'slow down' });
  const feats = [...new Set((req.body || {}).features || [])].filter(f => PRICES_SOL[f] != null);
  if (!feats.length) return res.status(400).json({ error: 'nothing to pay for' });
  const sol = feats.reduce((s, f) => s + PRICES_SOL[f], 0);
  const lamports = Math.round(sol * LAMPORTS_PER_SOL);
  const kp = Keypair.generate();
  const id = uid('p');
  await pool.query(
    `insert into intents (id, device, features, lamports, address, secret_enc, expires_at)
     values ($1,$2,$3,$4,$5,$6, now() + interval '30 minutes')`,
    [id, dev, JSON.stringify(feats), lamports, kp.publicKey.toBase58(), encrypt(Buffer.from(kp.secretKey))]);
  res.json({ ok: true, id, address: kp.publicKey.toBase58(), sol, lamports, expiresInSec: 1800 });
});

app.get('/api/intent/:id', async (req, res) => {
  const { rows } = await pool.query(`select id, device, status, lamports, address, expires_at from intents where id = $1`, [req.params.id]);
  const it = rows[0];
  if (!it || it.device !== device(req)) return res.status(404).json({ error: 'not found' });
  res.json({ id: it.id, status: it.status, address: it.address, lamports: Number(it.lamports), expiresAt: it.expires_at });
});

/* payment checker: every 15s, batched. Late payments (up to 24h after expiry) still credit. */
async function checkPayments() {
  if (!paymentsEnabled) return;
  try {
    const { rows } = await pool.query(
      `select id, address, lamports from intents
       where status = 'pending' and created_at > now() - interval '25 hours' limit 100`);
    if (!rows.length) return;
    const keys = rows.map(r => new PublicKey(r.address));
    const infos = await connection.getMultipleAccountsInfo(keys);
    for (let i = 0; i < rows.length; i++) {
      const bal = infos[i] ? infos[i].lamports : 0;
      if (bal >= Number(rows[i].lamports)) {
        const upd = await pool.query(
          `update intents set status = 'paid', paid_at = now() where id = $1 and status = 'pending' returning id`,
          [rows[i].id]);
        if (upd.rows[0]) console.log('payment received for intent', rows[i].id, bal, 'lamports');
      }
    }
    await pool.query(`update intents set status = 'expired' where status = 'pending' and expires_at < now() - interval '24 hours'`);
  } catch (e) { console.error('payment check failed:', e.message); }
}

/* sweep: hourly; moves (balance - fee) from paid/used intents to the treasury */
async function sweep() {
  if (!paymentsEnabled || !TREASURY_WALLET) return;
  try {
    const dest = new PublicKey(TREASURY_WALLET);
    const { rows } = await pool.query(
      `select id, address, secret_enc from intents
       where status in ('paid','used') and swept_at is null and paid_at < now() - interval '10 minutes' limit 25`);
    for (const it of rows) {
      try {
        const kp = Keypair.fromSecretKey(new Uint8Array(decrypt(it.secret_enc)));
        const bal = await connection.getBalance(kp.publicKey, 'confirmed');
        const fee = 5000;
        if (bal <= fee) { await pool.query(`update intents set swept_at = now(), sweep_tx = 'empty' where id = $1`, [it.id]); continue; }
        const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: dest, lamports: bal - fee }));
        const sig = await sendAndConfirmTransaction(connection, tx, [kp], { commitment: 'confirmed' });
        await pool.query(`update intents set swept_at = now(), sweep_tx = $2 where id = $1`, [it.id, sig]);
        console.log('swept', (bal - fee) / LAMPORTS_PER_SOL, 'SOL from', it.address, '->', TREASURY_WALLET, sig);
      } catch (e) { console.error('sweep of', it.address, 'failed:', e.message); }
    }
  } catch (e) { console.error('sweep failed:', e.message); }
}

/* ---------------- boot ---------------- */
async function main() {
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(schema);
  if (paymentsEnabled) {
    setInterval(checkPayments, 15000).unref();
    setInterval(sweep, 3600e3).unref();
    setTimeout(sweep, 30000).unref();
  }
  app.listen(PORT, () => console.log('The Drawing Board on :' + PORT,
    '| payments:', paymentsEnabled ? 'on (' + SOLANA_RPC_URL + ')' : 'off',
    '| moderation:', moderationEnabled ? 'on' : 'off (uploads disabled)',
    '| treasury:', TREASURY_WALLET ? 'set' : 'NOT SET'));
}
main().catch(e => { console.error('boot failed:', e); process.exit(1); });
