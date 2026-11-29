#!/usr/bin/env node
'use strict';
// Local web UI + proxy for NovelAI image generation (NAI Diffusion V5 Full).
// Zero dependencies; requires Node.js 18+ (global fetch).

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { unzip } = require('./lib/zip');
const { buildPayload } = require('./lib/payload');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3000);
const IMAGE_API = process.env.NAI_IMAGE_API || 'https://image.novelai.net';
const MAIN_API = process.env.NAI_MAIN_API || 'https://api.novelai.net';
const ENV_TOKEN = (process.env.NAI_TOKEN || '').trim();
const PUBLIC_DIR = path.join(__dirname, 'public');
const OUTPUT_DIR = process.env.OUTPUT_DIR ? path.resolve(process.env.OUTPUT_DIR) : path.join(__dirname, 'outputs');
const MAX_BODY = 25 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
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

function tokenFor(req) {
  const h = req.headers['x-nai-token'];
  const t = (Array.isArray(h) ? h[0] : h || '').trim() || ENV_TOKEN;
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
  const upstream = await fetch(`${MAIN_API}/user/subscription`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await upstream.text();
  if (!upstream.ok) {
    let message = text.slice(0, 500);
    try {
      const e = JSON.parse(text);
      message = e.message || e.error || message;
    } catch {}
    if (upstream.status === 401) message += ' (check your API token in Settings)';
    return sendJson(res, upstream.status, { error: `NovelAI returned ${upstream.status}: ${message}` });
  }
  const j = JSON.parse(text);
  const steps = j.trainingStepsLeft || {};
  sendJson(res, 200, {
    tier: j.tier,
    active: j.active,
    anlas: (steps.fixedTrainingStepsLeft || 0) + (steps.purchasedTrainingSteps || 0),
  });
}

function serveStatic(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/api/generate' && req.method === 'POST') return await handleGenerate(req, res);
    if (pathname === '/api/balance' && req.method === 'GET') return await handleBalance(req, res);
    if (pathname === '/api/config' && req.method === 'GET')
      return sendJson(res, 200, { hasServerToken: Boolean(ENV_TOKEN) });
    if (req.method === 'GET') return serveStatic(req, res);
    sendJson(res, 405, { error: 'Method not allowed' });
  } catch (e) {
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e.message || String(e) });
    else res.end();
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`NAI Diffusion UI running at http://${HOST}:${PORT}`);
    console.log(ENV_TOKEN ? 'Using NAI_TOKEN from environment.' : 'No NAI_TOKEN set; enter your token in the UI settings.');
  });
}

module.exports = { server };
