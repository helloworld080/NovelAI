#!/usr/bin/env node
'use strict';
// Local web UI + proxy for NovelAI image generation (NAI Diffusion V5 Full).
// Zero dependencies; requires Node.js 18+ (global fetch).

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { exec } = require('node:child_process');
const { unzip } = require('./lib/zip');
const { buildPayload } = require('./lib/payload');

// --lan (npm run phone): listen on the home network so a phone can connect, protected by an access code.
const LAN = process.argv.includes('--lan') || process.env.LAN === '1';
const OPEN_BROWSER = process.argv.includes('--open'); // used by the Start .cmd launchers
const HOST = process.env.HOST || (LAN ? '0.0.0.0' : '127.0.0.1');
const PORT = Number(process.env.PORT || 3000);
const IMAGE_API = process.env.NAI_IMAGE_API || 'https://image.novelai.net';
// NovelAI retired /user/* on api.novelai.net (400 "update to the image URL"); it is served from the image host now.
const ACCOUNT_API = process.env.NAI_ACCOUNT_API || process.env.NAI_MAIN_API || IMAGE_API;
const ENV_TOKEN = (process.env.NAI_TOKEN || '').trim();
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : __dirname;
const SHARED_TOKEN_FILE = path.join(DATA_DIR, '.nai-token');
const ACCESS_CODE_FILE = path.join(DATA_DIR, '.phone-code');
const TRUST_LOCALHOST = process.env.TRUST_LOCALHOST !== '0'; // tests set 0 to act like a phone
// Server-side code is loaded once at startup; if these files change afterwards, a restart is needed.
const CODE_FILES = [__filename, path.join(__dirname, 'lib', 'payload.js'), path.join(__dirname, 'lib', 'zip.js'), path.join(__dirname, 'public', 'quality.js'), path.join(__dirname, 'public', 'danbooru.js')];
const codeStamp = () => CODE_FILES.map((f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } }).join('|');
const STARTED_STAMP = codeStamp();
const needsRestart = () => codeStamp() !== STARTED_STAMP;
const EXTRA_HOSTS = (process.env.ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
const PUBLIC_DIR = path.join(__dirname, 'public');
const OUTPUT_DIR = process.env.OUTPUT_DIR ? path.resolve(process.env.OUTPUT_DIR) : path.join(__dirname, 'outputs');
const MAX_BODY = 60 * 1024 * 1024; // room for a base image plus several reference images
const USER_AGENT = 'nai-diffusion-studio/0.1 (+local)';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ---------- token shared from the PC (so the phone doesn't need its own copy) ----------
let sharedToken = '';
try { sharedToken = fs.readFileSync(SHARED_TOKEN_FILE, 'utf8').trim(); } catch {}
const serverToken = () => ENV_TOKEN || sharedToken;

function saveSharedToken(t) {
  sharedToken = String(t || '').trim();
  if (sharedToken) fs.writeFileSync(SHARED_TOKEN_FILE, sharedToken + '\n', { mode: 0o600 });
  else fs.rmSync(SHARED_TOKEN_FILE, { force: true });
}

// ---------- access control for other devices ----------
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const normCode = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
let accessCode = normCode(process.env.ACCESS_CODE);
function getAccessCode() {
  if (accessCode) return accessCode;
  try { accessCode = normCode(fs.readFileSync(ACCESS_CODE_FILE, 'utf8')); } catch {}
  if (accessCode.length < 6) {
    accessCode = Array.from(crypto.randomBytes(8), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
    fs.writeFileSync(ACCESS_CODE_FILE, accessCode + '\n', { mode: 0o600 });
  }
  return accessCode;
}
const prettyCode = (c) => c.replace(/(.{4})(?=.)/g, '$1-');
const authCookieValue = () => crypto.createHmac('sha256', getAccessCode()).update('nai-studio-auth-v1').digest('hex');

function isLocal(req) {
  if (!TRUST_LOCALHOST) return false;
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}
function cookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function isAuthed(req) {
  return isLocal(req) || safeEqual(cookies(req).nai_auth || '', authCookieValue());
}
// Block DNS-rebinding: only answer to IP addresses, localhost, this PC's name, or ALLOWED_HOSTS.
function hostAllowed(req) {
  let host = String(req.headers.host || '').toLowerCase();
  host = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.replace(/:\d+$/, '');
  if (!host || host === 'localhost' || /^[\d.]+$/.test(host) || host.includes(':')) return true;
  const me = os.hostname().toLowerCase();
  return host === me || host.startsWith(me + '.') || EXTRA_HOSTS.includes(host);
}

const loginFails = new Map(); // ip -> { n, until }
async function handleLogin(req, res) {
  const ip = req.socket.remoteAddress || '?';
  const f = loginFails.get(ip);
  if (f && f.n >= 8 && Date.now() < f.until) {
    const mins = Math.ceil((f.until - Date.now()) / 60000);
    return sendJson(res, 429, { error: `Too many wrong codes. Try again in ${mins} min.` });
  }
  let body = {};
  try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch {}
  if (!safeEqual(normCode(body.code), getAccessCode())) {
    const n = f && Date.now() < f.until ? f.n + 1 : 1;
    loginFails.set(ip, { n, until: Date.now() + 15 * 60000 });
    console.log(`[access] wrong code from ${ip}`);
    return sendJson(res, 401, { error: "That code isn't right. It's shown in the window where the app is running." });
  }
  loginFails.delete(ip);
  console.log(`[access] device signed in from ${ip}`);
  res.setHeader('Set-Cookie', `nai_auth=${authCookieValue()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`);
  sendJson(res, 200, { ok: true });
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  // home-network addresses first
  return out.sort((a, b) => Number(!/^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(a)) - Number(!/^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(b)));
}

function tokenFor(req) {
  const h = req.headers['x-nai-token'];
  const t = (Array.isArray(h) ? h[0] : h || '').trim() || serverToken();
  if (!t) throw Object.assign(new Error('No NovelAI token. Set NAI_TOKEN or enter one in Settings.'), { status: 401 });
  return t;
}

function isPng(buf) {
  return buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47;
}

async function handleGenerate(req, res) {
  const token = tokenFor(req);
  let opts;
  try {
    opts = JSON.parse((await readBody(req)).toString('utf8') || '{}');
  } catch (e) {
    if (e.status) throw e;
    throw Object.assign(new Error('Invalid JSON body'), { status: 400 });
  }
  let payload;
  try {
    payload = buildPayload(opts);
  } catch (e) {
    throw Object.assign(e, { status: 400 });
  }

  const upstream = await fetch(`${IMAGE_API}/ai/generate-image`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/zip, application/x-zip-compressed, image/png, */*',
    },
    body: JSON.stringify(payload),
  });
  const buf = Buffer.from(await upstream.arrayBuffer());
  if (!upstream.ok) {
    let message = buf.toString('utf8').slice(0, 2000);
    try {
      const j = JSON.parse(message);
      message = j.message || j.error || message;
    } catch {}
    return sendJson(res, upstream.status, { error: `NovelAI returned ${upstream.status}: ${message}` });
  }

  let files;
  if (isPng(buf)) files = [{ name: 'image_0.png', data: buf }];
  else files = unzip(buf).filter((f) => isPng(f.data));
  if (!files.length) return sendJson(res, 502, { error: 'NovelAI response contained no images' });

  const saved = [];
  if (process.env.SAVE_OUTPUTS !== '0') {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    files.forEach((f, i) => {
      const name = `${stamp}_s${payload.parameters.seed}_${i}.png`;
      fs.writeFileSync(path.join(OUTPUT_DIR, name), f.data);
      saved.push(name);
    });
  }

  sendJson(res, 200, {
    seed: payload.parameters.seed,
    model: payload.model,
    action: payload.action,
    images: files.map((f) => `data:image/png;base64,${f.data.toString('base64')}`),
    saved,
  });
}

async function handleBalance(req, res) {
  const token = tokenFor(req);
  let upstream;
  try {
    upstream = await fetch(`${ACCOUNT_API}/user/subscription`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': USER_AGENT },
    });
  } catch (e) {
    console.error('[balance] could not reach NovelAI:', e.cause?.message || e.message);
    return sendJson(res, 502, { error: `Could not reach NovelAI (${e.cause?.message || e.message})` });
  }
  const text = await upstream.text();
  if (!upstream.ok) {
    let message = text.slice(0, 500);
    try {
      const e = JSON.parse(text);
      message = e.message || e.error || message;
    } catch {}
    if (upstream.status === 401) message += ' (check your API token in Settings)';
    console.error(`[balance] NovelAI returned ${upstream.status}: ${message}`);
    return sendJson(res, upstream.status, { error: `NovelAI returned ${upstream.status}: ${message}` });
  }
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    console.error('[balance] NovelAI sent a non-JSON reply:', text.slice(0, 200));
    return sendJson(res, 502, { error: 'NovelAI sent an unexpected (non-JSON) reply for the balance' });
  }
  const anlas = anlasFrom(j);
  if (anlas === null) {
    console.error('[balance] no Anlas fields in NovelAI reply. Keys:', Object.keys(j || {}).join(', '));
    return sendJson(res, 502, { error: 'NovelAI\'s reply had no Anlas balance in it (see the terminal for details)' });
  }
  const perks = j.perks || {};
  const opus = Boolean(j.active) && (j.tier === 3 || Boolean(perks.unlimitedImageGeneration));
  // Free-image brackets from NovelAI itself, e.g. [{resolution: 1048576, maxPrompts: 1}, ...]
  const freeLimits = (Array.isArray(perks.unlimitedImageGenerationLimits) ? perks.unlimitedImageGenerationLimits : [])
    .map((l) => ({ resolution: Number(l.resolution), maxPrompts: Number(l.maxPrompts) }))
    .filter((l) => Number.isFinite(l.resolution) && Number.isFinite(l.maxPrompts));
  // Opus allowance for free V5 images; refills over time. Over it, V5 images cost Anlas.
  const u = j.usage && typeof j.usage === 'object' ? j.usage : null;
  const usage = u && {
    percent: Number(u.percent) || 0,
    purchasedPercent: Number(u.purchasedPercent) || 0,
    isNegative: Boolean(u.isNegative),
    timeUntilNextPercent: Number(u.timeUntilNextPercent) || 0,
  };
  sendJson(res, 200, { tier: j.tier, active: j.active, opus, anlas, freeLimits, usage });
}

// Anlas = fixed (subscription) + purchased. Returns null if neither field is present.
function anlasFrom(j) {
  const steps = (j && j.trainingStepsLeft) || {};
  const parts = [steps.fixedTrainingStepsLeft, steps.purchasedTrainingSteps]
    .map((v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v))
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
}

// ---------- tag suggestions (free; same service the NovelAI site uses while you type) ----------
const SUGGEST_FALLBACK_MODEL = 'nai-diffusion-4-5-full';
const SUGGEST_CACHE_MAX = 1000;
const suggestCache = new Map(); // "model|query" -> tags
const suggestModelOverride = new Map(); // model -> model to ask instead (if NovelAI rejected it)

async function fetchSuggestions(token, model, query) {
  const url = `${IMAGE_API}/ai/generate-image/suggest-tags?model=${encodeURIComponent(model)}&prompt=${encodeURIComponent(query)}`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': USER_AGENT } });
  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  return { ok: r.ok, status: r.status, j, text };
}

// ---- Danbooru (adds tags NovelAI's suggester leaves out) ----
const DANBOORU_API = process.env.NAI_DANBOORU_API || 'https://danbooru.donmai.us';
const DANBOORU_KINDS = { 1: 'artist', 3: 'series', 4: 'character', 5: 'meta' };
let danbooruWarned = false;

// Tags for underage characters stay out of suggestions, whichever service they come from.
const BLOCKED_TAG = /\b(lolis?|lolicon|shotas?|shotacon|toddlers?|toddlercon|child|children|kids?|bab(y|ies)|infants?|preteens?|underage|aged down|younger|kindergartener|kindergarten|elementary school(er)?|grade schooler|cub)\b/i;
const allowedTag = (name) => !BLOCKED_TAG.test(String(name).replace(/_/g, ' '));

// Danbooru tag -> suggestion. Artists use NovelAI's "artist:name" prompt format.
function danbooruTag(name, postCount, category, alias) {
  const pretty = String(name).replace(/_/g, ' ');
  return {
    tag: Number(category) === 1 ? `artist:${pretty}` : pretty,
    count: Number(postCount) || 0,
    source: 'danbooru',
    kind: DANBOORU_KINDS[Number(category)] || '',
    ...(alias ? { alias: String(alias).replace(/_/g, ' ') } : {}),
  };
}

async function danbooruJson(pathAndQuery) {
  const r = await fetch(`${DANBOORU_API}${pathAndQuery}`, {
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(3000),
  });
  if (!r.ok) throw new Error(`Danbooru returned ${r.status}`);
  const j = await r.json();
  return Array.isArray(j) ? j : [];
}

async function fetchDanbooru(query) {
  // "artist:sch" looks up artists only. Danbooru uses underscores instead of spaces.
  const artistOnly = /^artist:/i.test(query);
  const q = query.replace(/^artist:\s*/i, '').trim().toLowerCase().replace(/\s+/g, '_').replace(/[*]/g, '');
  if (q.length < 2) return [];

  // 1) What Danbooru's own search box suggests (matches whole words inside tags, alternate names, typos).
  const auto = danbooruJson(`/autocomplete.json?${new URLSearchParams({
    'search[query]': q, 'search[type]': 'tag_query', limit: '20',
  })}`).then((list) => list
    .filter((t) => t && (t.value || t.name) && !String(t.value || t.name).includes(' ')) // skip non-tag entries
    .map((t) => danbooruTag(t.value || t.name, t.post_count, t.category, t.antecedent)));

  // 2) Any tag containing the text anywhere, most-used first.
  const params = new URLSearchParams({
    'search[name_matches]': `*${q}*`,
    'search[order]': 'count',
    'search[hide_empty]': 'yes',
    limit: '20',
  });
  if (artistOnly) params.set('search[category]', '1');
  const contains = danbooruJson(`/tags.json?${params}`).then((list) => list
    .filter((t) => t && typeof t.name === 'string' && !t.is_deprecated)
    .map((t) => danbooruTag(t.name, t.post_count, t.category)));

  const [a, c] = await Promise.allSettled([auto, contains]);
  if (a.status === 'rejected' && c.status === 'rejected') throw a.reason;
  // Danbooru's own suggestions in its own order, then the other matches (already most-used first).
  let out = [...(a.status === 'fulfilled' ? a.value : []), ...(c.status === 'fulfilled' ? c.value : [])];
  if (artistOnly) out = out.filter((t) => t.kind === 'artist');
  return out;
}

// ---- Danbooru post -> tags (for "Import tags from a Danbooru post") ----
const { postIdFrom } = require('./public/danbooru');
const splitTags = (s) => String(s || '').split(' ').filter(Boolean);

async function handleDanbooruPost(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const id = postIdFrom(url.searchParams.get('post'));
  if (!id) return sendJson(res, 400, { error: 'Paste a Danbooru post link (like https://danbooru.donmai.us/posts/1234567) or its number' });
  let p;
  try {
    const r = await fetch(`${DANBOORU_API}/posts/${id}.json`, {
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(8000),
    });
    if (r.status === 404) return sendJson(res, 404, { error: `Danbooru has no post ${id}` });
    if (!r.ok) return sendJson(res, 502, { error: `Danbooru returned ${r.status}` });
    p = await r.json();
  } catch (e) {
    return sendJson(res, 502, { error: `Could not reach Danbooru (${e.cause?.message || e.message})` });
  }
  const post = {
    id: p.id,
    rating: p.rating,
    general: splitTags(p.tag_string_general),
    character: splitTags(p.tag_string_character),
    copyright: splitTags(p.tag_string_copyright),
    artist: splitTags(p.tag_string_artist),
    meta: splitTags(p.tag_string_meta),
  };
  const all = [...post.general, ...post.character, ...post.copyright, ...post.artist, ...post.meta];
  if (!all.length) return sendJson(res, 422, { error: "Danbooru didn't share this post's tags" });
  if (!all.every(allowedTag)) return sendJson(res, 422, { error: "This post can't be imported." });
  sendJson(res, 200, post);
}

async function fetchNovelAISuggestions(token, model, query) {
  let r = await fetchSuggestions(token, model, query);
  // Older/newer model ids may not have a tag index; fall back to V4.5's (same tag vocabulary).
  if (!r.ok && [400, 404, 422].includes(r.status) && model !== SUGGEST_FALLBACK_MODEL) {
    const retry = await fetchSuggestions(token, SUGGEST_FALLBACK_MODEL, query);
    if (retry.ok) {
      console.log(`[suggest] NovelAI has no suggestions for ${model}; using ${SUGGEST_FALLBACK_MODEL}'s`);
      suggestModelOverride.set(model, SUGGEST_FALLBACK_MODEL);
      r = retry;
    }
  }
  if (!r.ok) {
    const message = (r.j && (r.j.message || r.j.error)) || r.text.slice(0, 300);
    throw Object.assign(new Error(`NovelAI returned ${r.status}: ${message}`), { status: r.status });
  }
  return (Array.isArray(r.j?.tags) ? r.j.tags : [])
    .filter((t) => t && typeof t.tag === 'string')
    .map((t) => ({ tag: t.tag, count: Number(t.count) || 0, confidence: Number(t.confidence) || 0, source: 'novelai' }));
}

const MAX_SUGGESTIONS = 20;
const norm = (t) => t.toLowerCase().replace(/_/g, ' ').replace(/^artist:\s*/, 'artist:').trim();

async function handleSuggest(req, res) {
  const token = tokenFor(req);
  const url = new URL(req.url, 'http://localhost');
  const query = (url.searchParams.get('prompt') || '').trim().slice(0, 100);
  const useDanbooru = url.searchParams.get('danbooru') !== '0';
  let model = (url.searchParams.get('model') || SUGGEST_FALLBACK_MODEL).trim();
  if (!/^[a-z0-9-]+$/i.test(model)) model = SUGGEST_FALLBACK_MODEL;
  if (query.length < 2) return sendJson(res, 200, { tags: [] });

  model = suggestModelOverride.get(model) || model;
  const key = `${model}|${useDanbooru ? 'd' : ''}|${query.toLowerCase()}`;
  if (suggestCache.has(key)) return sendJson(res, 200, { tags: suggestCache.get(key) });

  // Ask both at once; either one failing still leaves the other's suggestions.
  const [nai, dan] = await Promise.allSettled([
    fetchNovelAISuggestions(token, model, query),
    useDanbooru ? fetchDanbooru(query) : Promise.resolve([]),
  ]);
  if (nai.status === 'rejected') console.error(`[suggest] ${nai.reason.cause?.message || nai.reason.message}`);
  if (dan.status === 'rejected' && !danbooruWarned) {
    danbooruWarned = true;
    console.log(`[suggest] Couldn't get Danbooru tags (${dan.reason.cause?.message || dan.reason.message}); showing NovelAI's only.`);
  }
  if (nai.status === 'rejected' && (dan.status === 'rejected' || !dan.value.length)) {
    const e = nai.reason;
    return sendJson(res, e.status || 502, { error: e.status ? e.message : `Could not reach NovelAI (${e.cause?.message || e.message})` });
  }

  // NovelAI's own suggestions first (they're what its model knows best), then Danbooru tags it left out.
  // When looking up an artist ("artist:..."), Danbooru's artist list comes first.
  const naiTags = nai.value || [];
  const danTags = dan.value || [];
  const ordered = /^artist:/i.test(query) ? [...danTags, ...naiTags] : [...naiTags, ...danTags];
  const seen = new Set();
  const unique = [];
  for (const t of ordered) {
    const k = norm(t.tag);
    if (seen.has(k) || !allowedTag(t.tag)) continue;
    seen.add(k);
    unique.push(t);
  }
  // Rank by how well each tag matches what was typed, so e.g. "nude" isn't buried under NovelAI's
  // loosely related guesses (it suggests "bikini", "underwear"... for "nude").
  const typed = norm(query).replace(/^artist:/, '');
  const tier = (t) => {
    const name = norm(t.tag).replace(/^artist:/, '');
    const alias = t.alias ? norm(t.alias) : '';
    if (name === typed || alias === typed) return 0; // exact
    if (name.startsWith(typed) || alias.startsWith(typed)) return 1; // starts with what was typed
    const words = typed.split(' ');
    const nameWords = name.split(' ');
    if (words.every((w) => nameWords.some((n) => n.startsWith(w)))) return 2; // every typed word starts a word
    return t.source === 'novelai' ? 3 : 4; // NovelAI's related guesses, then the rest
  };
  const tags = unique
    .map((t, i) => ({ t, i, tier: tier(t) }))
    // Same tier: NovelAI's own tags first (its model knows them), then most-used (NovelAI caps counts at 10k).
    .sort((a, b) => (a.tier - b.tier)
      || (a.tier <= 2 ? (b.t.source === 'novelai') - (a.t.source === 'novelai') : 0)
      || (a.tier <= 2 ? b.t.count - a.t.count : 0)
      || (a.i - b.i))
    .slice(0, MAX_SUGGESTIONS)
    .map((x) => x.t);
  if (suggestCache.size >= SUGGEST_CACHE_MAX) suggestCache.delete(suggestCache.keys().next().value);
  suggestCache.set(key, tags);
  sendJson(res, 200, { tags });
}

function serveStatic(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}

// Files a signed-out device may load (the sign-in page and what it needs).
const PUBLIC_PATHS = new Set(['/login.html', '/style.css', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/favicon.ico', '/icon.ico']);

const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (!hostAllowed(req)) return sendJson(res, 403, { error: 'Unknown host name. Add it to ALLOWED_HOSTS to allow it.' });
    // Browsers only send JSON POSTs cross-site after a CORS check this server never passes.
    if (req.method === 'POST' && !String(req.headers['content-type'] || '').startsWith('application/json'))
      return sendJson(res, 415, { error: 'Send JSON (Content-Type: application/json)' });

    if (pathname === '/api/login' && req.method === 'POST') return await handleLogin(req, res);
    if (!isAuthed(req)) {
      if (req.method === 'GET' && (PUBLIC_PATHS.has(pathname) || pathname === '/api/config')) {
        if (pathname === '/api/config') return sendJson(res, 200, { signedIn: false });
        return serveStatic(req, res);
      }
      if (pathname.startsWith('/api/')) return sendJson(res, 401, { error: 'Sign in with the access code first', login: true });
      res.writeHead(302, { Location: '/login.html', 'Cache-Control': 'no-store' });
      return res.end();
    }

    if (pathname === '/api/generate' && req.method === 'POST') return await handleGenerate(req, res);
    if (pathname === '/api/balance' && req.method === 'GET') return await handleBalance(req, res);
    if (pathname === '/api/suggest-tags' && req.method === 'GET') return await handleSuggest(req, res);
    if (pathname === '/api/danbooru-post' && req.method === 'GET') return await handleDanbooruPost(req, res);
    if (pathname === '/api/config' && req.method === 'GET')
      return sendJson(res, 200, {
        signedIn: true,
        hasServerToken: Boolean(serverToken()),
        envToken: Boolean(ENV_TOKEN),
        sharedToken: Boolean(sharedToken),
        isLocal: isLocal(req),
        lan: LAN,
        needsRestart: needsRestart(),
      });
    // Lets a launcher replace an out-of-date copy. Only from the PC itself.
    if (pathname === '/api/shutdown' && req.method === 'POST') {
      if (!isLocal(req)) return sendJson(res, 403, { error: 'Only the computer running the app can do this' });
      sendJson(res, 200, { ok: true });
      console.log('Stopping so an updated copy can start...');
      setTimeout(() => process.exit(0), 200);
      return;
    }
    if (pathname === '/api/server-token' && req.method === 'POST') {
      if (!isLocal(req)) return sendJson(res, 403, { error: 'Only the computer running the app can change this' });
      let body = {};
      try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch {}
      saveSharedToken(body.token);
      return sendJson(res, 200, { hasServerToken: Boolean(serverToken()), sharedToken: Boolean(sharedToken) });
    }
    if (req.method === 'GET') return serveStatic(req, res);
    sendJson(res, 405, { error: 'Method not allowed' });
  } catch (e) {
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e.message || String(e) });
    else res.end();
  }
});

function openInBrowser(url) {
  const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, (err) => { if (err) console.log(`Open ${url} in your browser.`); });
}

// Already running (e.g. the launcher was double-clicked twice): just open the browser.
let takeoverTried = false;
let wasRestart = false; // replaced a running copy: its browser tab is already open
async function handleAlreadyRunning() {
  const url = `http://127.0.0.1:${PORT}`;
  let cfg = null;
  try { cfg = await (await fetch(`${url}/api/config`)).json(); } catch {}
  if (!cfg || cfg.signedIn === undefined) {
    console.error(`Port ${PORT} is being used by another program. Close it, or set PORT to another number.`);
    return process.exit(1);
  }
  // The launchers (--open) always restart a running copy so it picks up any updates.
  // Without --open (npm start), only an out-of-date copy or a missing phone mode triggers a restart.
  if (!takeoverTried && (OPEN_BROWSER || cfg.needsRestart || (LAN && !cfg.lan))) {
    takeoverTried = true;
    console.log('NAI Studio is already running. Restarting it so it has the latest updates...');
    let stopped = false;
    try {
      const r = await fetch(`${url}/api/shutdown`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      stopped = r.ok;
    } catch {}
    if (stopped) {
      wasRestart = true;
      await new Promise((r) => setTimeout(r, 800));
      return void server.listen(PORT, HOST); // the 'listening' callback below takes it from here
    }
    console.error('Couldn\'t stop the other copy. Close the other NAI Studio window (or the terminal running it), then try again.');
    return process.exit(1);
  }
  console.log('NAI Studio is already running in another window. Opening it in your browser...');
  if (OPEN_BROWSER) openInBrowser(url);
  setTimeout(() => process.exit(0), 2500);
}

if (require.main === module) {
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') return void handleAlreadyRunning();
    console.error(e.message);
    process.exit(1);
  });
  server.listen(PORT, HOST, () => {
    const local = `http://127.0.0.1:${PORT}`;
    console.log('NAI Diffusion Studio is running.');
    console.log(`  On this PC, open: ${local}`);
    if (ENV_TOKEN) console.log('Using NAI_TOKEN from environment.');
    else if (sharedToken) console.log('Using the API token saved in Settings ("Let my phone use this token").');
    else console.log('No server token set; enter your token in Settings.');
    const lanReachableHint = ['127.0.0.1', 'localhost', '::1'].includes(HOST);
    if (lanReachableHint) console.log(OPEN_BROWSER
      ? '  To use it on your phone, close this window and use "Start NAI Studio (Phone)" instead.'
      : '  To use it on your phone, stop this (Ctrl+C) and run: npm run phone');
    const lanReachable = !['127.0.0.1', 'localhost', '::1'].includes(HOST);
    if (lanReachable) {
      const ips = lanAddresses();
      console.log('');
      console.log('  Phone access is ON. On your phone (same Wi-Fi), open:');
      if (ips.length) {
        ips.forEach((ip, i) => console.log(`    http://${ip}:${PORT}${i === 0 && ips.length > 1 ? '   <- try this one first' : ''}`));
        console.log(`  (Not 127.0.0.1: on a phone that means the phone itself.)`);
      }
      else console.log("    (couldn't find this PC's network address; check it in your Wi-Fi settings)");
      console.log(`  Access code: ${prettyCode(getAccessCode())}`);
      console.log('  If Windows asks whether to allow Node.js on networks, allow it on Private networks.');
      console.log('');
    }
    console.log('Keep this window open while you use the app. Close it to stop.');
    // Only open a tab on a fresh start: after a restart, the open tab reconnects by itself.
    if (OPEN_BROWSER && !wasRestart) openInBrowser(local);
    else if (wasRestart) console.log('Restarted. Any open NAI Studio pages keep working; refresh them to get page updates.');
  });
}

module.exports = { server, anlasFrom, normCode };
