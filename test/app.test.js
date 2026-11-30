'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { buildPayload } = require('../lib/payload');
const { unzip } = require('../lib/zip');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

function makeZip(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'naizip-'));
  for (const [n, d] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), d);
  execFileSync('zip', ['-q', '-X', 'out.zip', ...Object.keys(files)], { cwd: dir });
  return fs.readFileSync(path.join(dir, 'out.zip'));
}

test('buildPayload defaults to V5 Full txt2img', () => {
  const p = buildPayload({ prompt: 'a cat', seed: 42 });
  assert.equal(p.model, 'nai-diffusion-5-full');
  assert.equal(p.action, 'generate');
  assert.equal(p.parameters.seed, 42);
  assert.equal(p.parameters.width, 832);
  assert.equal(p.parameters.height, 1216);
  assert.equal(p.parameters.v4_prompt.caption.base_caption, 'a cat, very aesthetic, masterpiece, no text');
  assert.equal(p.input, 'a cat, very aesthetic, masterpiece, no text');
  assert.equal(p.parameters.qualityToggle, false); // tags are added by us, not twice by NovelAI
});

test('quality tag presets match NovelAI docs', () => {
  const cap = (o) => buildPayload({ prompt: 'a cat', ...o }).input;
  assert.equal(cap({ qualityPreset: 'light' }), 'a cat, very aesthetic, amazing quality, no text');
  assert.equal(cap({ qualityPreset: 'off' }), 'a cat');
  assert.equal(cap({ qualityToggle: false }), 'a cat'); // old saved setting
  assert.equal(cap({ model: 'nai-diffusion-5-curated', qualityPreset: 'standard' }), 'a cat, very aesthetic, masterpiece, no text');
  assert.equal(cap({ model: 'nai-diffusion-4-5-full' }), 'a cat, location, very aesthetic, masterpiece, no text');
  assert.equal(cap({ model: 'nai-diffusion-4-5-curated', qualityPreset: 'light' }), 'a cat, location, masterpiece, no text, -0.8::feet::, rating:general');
  assert.equal(cap({ model: 'nai-diffusion-4-full' }), 'a cat, no text, best quality, very aesthetic, absurdres');
  assert.equal(cap({ model: 'some-future-model' }), 'a cat');
  const { presetsFor } = require('../public/quality');
  assert.deepEqual(presetsFor('nai-diffusion-5-full').map((p) => p.id), ['standard', 'light', 'off']);
  assert.deepEqual(presetsFor('nai-diffusion-4-5-full').map((p) => p.label), ['On', 'Off']);
});

test('buildPayload handles characters, sizes, img2img', () => {
  const p = buildPayload({
    prompt: 'two people', width: 1000, height: 3000, useCoords: true,
    characters: [{ prompt: 'girl', uc: 'hat', x: 0.1, y: 0.9 }, { prompt: '', uc: 'x' }, { prompt: 'boy', enabled: false }],
    image: 'data:image/png;base64,AAAA', strength: 5,
  });
  assert.equal(p.parameters.width, 1024);
  assert.equal(p.parameters.height, 2048);
  assert.equal(p.parameters.characterPrompts.length, 1);
  assert.deepEqual(p.parameters.v4_prompt.caption.char_captions[0], { char_caption: 'girl', centers: [{ x: 0.1, y: 0.9 }] });
  assert.equal(p.parameters.v4_negative_prompt.caption.char_captions[0].char_caption, 'hat');
  assert.equal(p.parameters.use_coords, true);
  assert.equal(p.action, 'img2img');
  assert.equal(p.parameters.image, 'AAAA');
  assert.equal(p.parameters.strength, 0.99);
});

test('buildPayload rejects bad input', () => {
  assert.throws(() => buildPayload({ prompt: ' ' }), /Prompt/);
  assert.throws(() => buildPayload({ prompt: 'x', model: 'a/b' }), /model/);
});

test('unzip extracts stored and deflated entries', () => {
  const zip = makeZip({ 'image_0.png': PNG, 'notes.txt': 'hello '.repeat(200) });
  const files = unzip(zip);
  assert.deepEqual(files.map((f) => f.name).sort(), ['image_0.png', 'notes.txt']);
  assert.ok(files.find((f) => f.name === 'image_0.png').data.equals(PNG));
  assert.equal(files.find((f) => f.name === 'notes.txt').data.toString(), 'hello '.repeat(200));
});

test('server proxies generate-image end to end', async (t) => {
  let received;
  const zip = makeZip({ 'image_0.png': PNG });
  const mock = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      received = { url: req.url, auth: req.headers.authorization, body: JSON.parse(b) };
      res.writeHead(200, { 'Content-Type': 'application/x-zip-compressed' });
      res.end(zip);
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  process.env.NAI_IMAGE_API = `http://127.0.0.1:${mock.address().port}`;
  process.env.OUTPUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'naiout-'));
  delete require.cache[require.resolve('../server')];
  const { server } = require('../server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); mock.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const noTok = await fetch(`${base}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(noTok.status, 401);

  const r = await fetch(`${base}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-NAI-Token': 'pst-test' },
    body: JSON.stringify({ prompt: 'hello', seed: 7 }),
  });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.equal(received.url, '/ai/generate-image');
  assert.equal(received.auth, 'Bearer pst-test');
  assert.equal(received.body.model, 'nai-diffusion-5-full');
  assert.equal(j.seed, 7);
  assert.equal(j.images.length, 1);
  assert.ok(Buffer.from(j.images[0].split(',')[1], 'base64').equals(PNG));
  assert.equal(fs.readdirSync(process.env.OUTPUT_DIR).length, 1);

  const page = await fetch(`${base}/`);
  assert.match(await page.text(), /NAI Diffusion V5 Full/);
  const trav = await fetch(`${base}/..%2Fserver.js`);
  assert.notEqual(trav.status, 200);
});

test('anlasFrom adds fixed and purchased Anlas, null when absent', () => {
  const { anlasFrom } = require('../server');
  assert.equal(anlasFrom({ trainingStepsLeft: { fixedTrainingStepsLeft: 10000, purchasedTrainingSteps: 2500 } }), 12500);
  assert.equal(anlasFrom({ trainingStepsLeft: { fixedTrainingStepsLeft: 0, purchasedTrainingSteps: 0 } }), 0);
  assert.equal(anlasFrom({ trainingStepsLeft: { fixedTrainingStepsLeft: '300' } }), 300);
  assert.equal(anlasFrom({ tier: 3 }), null);
  assert.equal(anlasFrom(null), null);
});

test('balance is read from the image host by default', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(src, /ACCOUNT_API = process\.env\.NAI_ACCOUNT_API \|\| process\.env\.NAI_MAIN_API \|\| IMAGE_API/);
});

test('server proxies the Anlas balance', async (t) => {
  let reply = { tier: 3, active: true, trainingStepsLeft: { fixedTrainingStepsLeft: 10000, purchasedTrainingSteps: 2500 } };
  let status = 200;
  let auth;
  const mock = http.createServer((req, res) => {
    auth = req.headers.authorization;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  process.env.NAI_ACCOUNT_API = `http://127.0.0.1:${mock.address().port}`;
  delete require.cache[require.resolve('../server')];
  const { server } = require('../server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); mock.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = () => fetch(`${base}/api/balance`, { headers: { 'X-NAI-Token': 'pst-bal' } });

  let r = await get();
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { tier: 3, active: true, opus: true, anlas: 12500, freeLimits: [], usage: null });
  assert.equal(auth, 'Bearer pst-bal');

  reply = { tier: 3, active: true };
  r = await get();
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /no Anlas/);

  status = 401; reply = { statusCode: 401, message: 'Invalid accessToken' };
  r = await get();
  assert.equal(r.status, 401);
  assert.match((await r.json()).error, /Invalid accessToken.*Settings/);
});

test('estimateAnlas matches the reference SDK numbers', () => {
  const { estimateAnlas } = require('../public/anlas');
  const base = { model: 'nai-diffusion-4-5-full', width: 1024, height: 1024, steps: 28 };
  let e = estimateAnlas({ ...base, nSamples: 2 });
  assert.equal(e.perImage, 20);
  assert.equal(e.total, 40);
  assert.equal(e.opusFree, false);

  e = estimateAnlas({ ...base, nSamples: 1, opus: true });
  assert.equal(e.total, 0);
  assert.equal(e.opusFree, true);

  e = estimateAnlas({ ...base, nSamples: 3, opus: true });
  assert.equal(e.total, 40); // first one free

  e = estimateAnlas({ ...base, steps: 23, nSamples: 1, img2img: true, strength: 0.7 });
  assert.equal(e.perImage, 12);

  // Opus perk doesn't apply above 1024x1024 or 28 steps
  assert.equal(estimateAnlas({ ...base, width: 832, height: 1216, nSamples: 1, opus: true }).opusFree, true);
  assert.equal(estimateAnlas({ ...base, width: 1216, height: 1216, nSamples: 1, opus: true }).opusFree, false);
  assert.equal(estimateAnlas({ ...base, steps: 29, nSamples: 1, opus: true }).opusFree, false);

  // V5 default size, custom model flagged approximate, sizes rounded like the request
  assert.equal(estimateAnlas({ model: 'nai-diffusion-5-full', width: 832, height: 1216, steps: 28, nSamples: 1 }).approximate, false);
  assert.equal(estimateAnlas({ model: 'something-new', width: 832, height: 1216, steps: 28 }).approximate, true);
  const r = estimateAnlas({ width: 1000, height: 3000, steps: 28 });
  assert.deepEqual([r.width, r.height], [1024, 2048]);
});

test('server proxies tag suggestions with cache and model fallback', async (t) => {
  const calls = [];
  const mock = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    calls.push({ path: u.pathname, model: u.searchParams.get('model'), prompt: u.searchParams.get('prompt'), auth: req.headers.authorization });
    if (u.searchParams.get('model') === 'nai-diffusion-9-full') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ statusCode: 400, message: 'invalid model' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ tags: [{ tag: 'silver hair', count: 10000, confidence: 0.9 }, { tag: 'silver eyes', count: 4200, confidence: 0.4 }] }));
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  process.env.NAI_IMAGE_API = `http://127.0.0.1:${mock.address().port}`;
  delete require.cache[require.resolve('../server')];
  const { server } = require('../server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); mock.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (model, prompt) => fetch(`${base}/api/suggest-tags?model=${model}&prompt=${encodeURIComponent(prompt)}&danbooru=0`, { headers: { 'X-NAI-Token': 'pst-s' } });

  let r = await get('nai-diffusion-5-full', 'silv');
  let j = await r.json();
  assert.equal(r.status, 200);
  assert.deepEqual(j.tags.map((x) => x.tag), ['silver hair', 'silver eyes']);
  assert.deepEqual(calls[0], { path: '/ai/generate-image/suggest-tags', model: 'nai-diffusion-5-full', prompt: 'silv', auth: 'Bearer pst-s' });

  await get('nai-diffusion-5-full', 'SILV'); // cached (case-insensitive)
  assert.equal(calls.length, 1);

  r = await get('nai-diffusion-5-full', 's'); // too short: no upstream call
  assert.deepEqual(await r.json(), { tags: [] });
  assert.equal(calls.length, 1);

  r = await get('nai-diffusion-9-full', 'silv'); // rejected model falls back to V4.5's tag list
  assert.equal(r.status, 200);
  assert.deepEqual(calls.slice(1).map((c) => c.model), ['nai-diffusion-9-full', 'nai-diffusion-4-5-full']);
  await get('nai-diffusion-9-full', 'blue'); // remembered: goes straight to V4.5
  assert.equal(calls[calls.length - 1].model, 'nai-diffusion-4-5-full');
  assert.equal(calls.length, 4);

  const noTok = await fetch(`${base}/api/suggest-tags?prompt=silv`);
  assert.equal(noTok.status, 401);
});

test('other devices must sign in with the access code', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'naidata-'));
  const mock = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ tier: 1, active: true, trainingStepsLeft: { fixedTrainingStepsLeft: 50, purchasedTrainingSteps: 0 } }));
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  Object.assign(process.env, { NAI_ACCOUNT_API: `http://127.0.0.1:${mock.address().port}`, TRUST_LOCALHOST: '0', ACCESS_CODE: 'abcd-2345', DATA_DIR: dataDir, NAI_TOKEN: 'pst-env' });
  delete require.cache[require.resolve('../server')];
  const { server } = require('../server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.close(); mock.close();
    for (const k of ['TRUST_LOCALHOST', 'ACCESS_CODE', 'DATA_DIR', 'NAI_TOKEN']) delete process.env[k];
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  // signed out: page redirects, API refuses, sign-in page and assets load
  let r = await fetch(`${base}/`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/login.html');
  r = await fetch(`${base}/api/balance`);
  assert.equal(r.status, 401);
  assert.equal((await r.json()).login, true);
  assert.equal((await fetch(`${base}/login.html`)).status, 200);
  assert.equal((await fetch(`${base}/icon-192.png`)).status, 200);
  assert.deepEqual(await (await fetch(`${base}/api/config`)).json(), { signedIn: false });
  assert.equal((await fetch(`${base}/app.js`, { redirect: 'manual' })).status, 302);

  // wrong code, then right code (case and dashes don't matter)
  const login = (code) => fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
  r = await login('WRONG-CODE');
  assert.equal(r.status, 401);
  r = await login(' abcd2345 ');
  assert.equal(r.status, 200);
  const cookie = r.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^nai_auth=[0-9a-f]{64}$/);

  r = await fetch(`${base}/api/balance`, { headers: { Cookie: cookie } });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).anlas, 50); // uses the PC's token
  const cfg = await (await fetch(`${base}/api/config`, { headers: { Cookie: cookie } })).json();
  assert.equal(cfg.signedIn, true);
  assert.equal(cfg.isLocal, false);
  assert.equal(cfg.hasServerToken, true);

  // a signed-in phone still can't change the shared token
  r = await fetch(`${base}/api/server-token`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{"token":"x"}' });
  assert.equal(r.status, 403);

  // forged cookie, unknown host names, and non-JSON POSTs are refused
  assert.equal((await fetch(`${base}/api/balance`, { headers: { Cookie: 'nai_auth=' + 'a'.repeat(64) } })).status, 401);
  const evil = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: '/api/config', headers: { Host: 'evil.example.com' } }, (res) => resolve(res.statusCode));
  });
  assert.equal(evil, 403);
  r = await fetch(`${base}/api/generate`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'text/plain' }, body: '{"prompt":"x"}' });
  assert.equal(r.status, 415);
});

test('too many wrong codes are locked out', async (t) => {
  Object.assign(process.env, { TRUST_LOCALHOST: '0', ACCESS_CODE: 'ZZZZ-9999', DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'naidata-')) });
  delete require.cache[require.resolve('../server')];
  const { server } = require('../server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); for (const k of ['TRUST_LOCALHOST', 'ACCESS_CODE', 'DATA_DIR']) delete process.env[k]; });
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = (code) => fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
  for (let i = 0; i < 8; i++) assert.equal((await login('nope')).status, 401);
  const r = await login('ZZZZ-9999'); // even the right code waits now
  assert.equal(r.status, 429);
});

test('PC can share its token; access code is created and kept', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'naidata-'));
  process.env.DATA_DIR = dataDir;
  delete process.env.ACCESS_CODE;
  delete require.cache[require.resolve('../server')];
  const { server } = require('../server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); delete process.env.DATA_DIR; });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (token) => fetch(`${base}/api/server-token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) });

  let j = await (await post('pst-shared')).json();
  assert.equal(j.sharedToken, true);
  assert.equal(fs.readFileSync(path.join(dataDir, '.nai-token'), 'utf8').trim(), 'pst-shared');
  const cfg = await (await fetch(`${base}/api/config`)).json();
  assert.equal(cfg.isLocal, true);
  assert.equal(cfg.hasServerToken, true);
  j = await (await post('')).json();
  assert.equal(j.sharedToken, false);
  assert.equal(fs.existsSync(path.join(dataDir, '.nai-token')), false);

  // a signed-out "phone" triggers code creation; it's saved and reused
  await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"code":"x"}' });
  const code = fs.readFileSync(path.join(dataDir, '.phone-code'), 'utf8').trim();
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
});

test('estimateAnlas follows NovelAI free-image rules for Opus', () => {
  const { estimateAnlas } = require('../public/anlas');
  const v5 = { model: 'nai-diffusion-5-full', width: 832, height: 1216, steps: 28, nSamples: 1, opus: true };
  const limits = [{ resolution: 4194304, maxPrompts: 0 }, { resolution: 1048576, maxPrompts: 1 }];

  assert.equal(estimateAnlas({ ...v5, freeLimits: limits }).total, 0);
  assert.equal(estimateAnlas({ ...v5, freeLimits: limits, usage: { percent: 29, isNegative: false } }).usesAllowance, true);
  // V5 allowance used up: pay full price
  let e = estimateAnlas({ ...v5, freeLimits: limits, usage: { percent: 0, isNegative: true } });
  assert.equal(e.total, 20);
  assert.equal(e.allowanceUsedUp, true);
  // V4.5 isn't limited by the allowance
  assert.equal(estimateAnlas({ ...v5, model: 'nai-diffusion-4-5-full', freeLimits: limits, usage: { percent: 0, isNegative: true } }).total, 0);
  // img2img is never free
  e = estimateAnlas({ ...v5, img2img: true, strength: 0.7 });
  assert.equal(e.opusFree, false);
  assert.ok(e.total > 0);
  // larger than the free bracket: pay
  assert.equal(estimateAnlas({ ...v5, width: 1216, height: 1216, freeLimits: limits }).opusFree, false);
  // brackets come from NovelAI: honour a bigger allowance if reported
  assert.equal(estimateAnlas({ ...v5, nSamples: 2, freeLimits: [{ resolution: 1048576, maxPrompts: 2 }] }).total, 0);
});

test('buildPayload sends Precise Reference images', () => {
  const refs = [
    { image: 'data:image/png;base64,AAAA', type: 'character', strength: 3, fidelity: 0.2 },
    { image: 'BBBB', type: 'nonsense', strength: 9 },
    { image: 'CCCC', enabled: false },
  ];
  const p = buildPayload({ prompt: 'x', model: 'nai-diffusion-5-full', references: refs }).parameters;
  assert.deepEqual(p.director_reference_images, ['AAAA', 'BBBB']);
  assert.deepEqual(p.director_reference_descriptions.map((d) => d.caption.base_caption), ['character', 'character&style']);
  assert.deepEqual(p.director_reference_strength_values, [3, 5]); // V5: 0–5
  assert.deepEqual(p.director_reference_secondary_strength_values, [0, 0]); // no fidelity on V5
  assert.deepEqual(p.director_reference_information_extracted, [1, 1]);

  const q = buildPayload({ prompt: 'x', model: 'nai-diffusion-4-5-curated', references: [{ image: 'AAAA', strength: 3, fidelity: 0.25 }] }).parameters;
  assert.deepEqual(q.director_reference_strength_values, [1]); // V4.5: 0–1
  assert.deepEqual(q.director_reference_secondary_strength_values, [0.75]); // 1 - fidelity

  assert.equal(buildPayload({ prompt: 'x' }).parameters.director_reference_images, undefined);
  assert.throws(() => buildPayload({ prompt: 'x', model: 'nai-diffusion-4-full', references: [{ image: 'AAAA' }] }), /V4\.5 and V5/);
  assert.throws(() => buildPayload({ prompt: 'x', references: [{ image: 'not base64!' }] }), /reference image 1/);
});

test('references add 5 Anlas each per image, even on free Opus images', () => {
  const { estimateAnlas } = require('../public/anlas');
  const base = { model: 'nai-diffusion-4-5-full', width: 1024, height: 1024, steps: 28 };
  assert.equal(estimateAnlas({ ...base, nSamples: 1, opus: true, references: 1 }).total, 5); // SDK: 5
  const e = estimateAnlas({ ...base, nSamples: 2, references: 2 });
  assert.equal(e.referenceAnlas, 20);
  assert.equal(e.total, 60); // SDK: 40 + 20
});

test('Outfit Reference and "Prefer same outfit" match novelai.net (V5)', () => {
  const caps = (model, refs) => buildPayload({ prompt: 'x', model, references: refs })
    .parameters.director_reference_descriptions.map((d) => d.caption.base_caption);
  assert.deepEqual(caps('nai-diffusion-5-full', [
    { image: 'AAAA', type: 'character&style', preferSameOutfit: true },
    { image: 'AAAA', type: 'character&style', preferSameOutfit: false },
    { image: 'AAAA', type: 'character', preferSameOutfit: true },
    { image: 'AAAA', type: 'style', preferSameOutfit: true }, // no outfit option for Style
    { image: 'AAAA', type: 'costume', preferSameOutfit: true }, // or for Outfit
  ]), ['character&style_anyoutfit', 'character&style', 'character_anyoutfit', 'style', 'costume']);
  // V4.5 has neither option
  assert.deepEqual(caps('nai-diffusion-4-5-full', [{ image: 'AAAA', type: 'character&style', preferSameOutfit: true }]), ['character&style']);
  assert.throws(() => caps('nai-diffusion-4-5-full', [{ image: 'AAAA', type: 'costume' }]), /Outfit Reference only works with V5/);
});

test('server notices it is out of date and can be replaced by the launcher', async (t) => {
  delete require.cache[require.resolve('../server')];
  const { server } = require('../server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await (await fetch(`${base}/api/config`)).json()).needsRestart, false);
  // touch a server-side file, as an update would
  const f = path.join(__dirname, '..', 'lib', 'zip.js');
  const st = fs.statSync(f);
  fs.utimesSync(f, st.atime, new Date(st.mtimeMs + 5000));
  try {
    assert.equal((await (await fetch(`${base}/api/config`)).json()).needsRestart, true);
  } finally {
    fs.utimesSync(f, st.atime, st.mtime);
  }
});

test('matches what novelai.net sent (from its image metadata, V5 Full)', () => {
  const HEAVY = 'nsfw, lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, negative space, blank page';
  const p = buildPayload({ prompt: 'hi res\n\n-1.5::watermark::,', negative: '', ucPreset: 0, qualityPreset: 'standard', sampler: 'k_dpmpp_2m' });
  assert.equal(p.input, 'hi res\n\n-1.5::watermark::,, very aesthetic, masterpiece, no text'); // same double comma as the site
  assert.equal(p.parameters.negative_prompt, HEAVY);
  assert.equal(p.parameters.v4_negative_prompt.caption.base_caption, HEAVY);
  assert.equal(p.parameters.deliberate_euler_ancestral_bug, true);
  assert.equal(p.parameters.prefer_brownian, false);
  assert.equal(p.parameters.straight_alpha, true);
  const ea = buildPayload({ prompt: 'x', sampler: 'k_euler_ancestral' }).parameters;
  assert.equal(ea.deliberate_euler_ancestral_bug, false);
  assert.equal(ea.prefer_brownian, true);
  // typed undesired content goes after the preset; None sends only what was typed
  assert.equal(buildPayload({ prompt: 'x', negative: 'hat', ucPreset: 0 }).parameters.negative_prompt, `${HEAVY}, hat`);
  assert.equal(buildPayload({ prompt: 'x', negative: 'hat', ucPreset: 4 }).parameters.negative_prompt, 'hat');
  // all four V5 Full presets, as novelai.net sends them
  const uc = (n) => buildPayload({ prompt: 'x', ucPreset: n }).parameters.negative_prompt;
  assert.match(uc(1), /^nsfw, lowres, bad hands, bad anatomy, .*0::ai-generated::$/);
  assert.match(uc(2), /^nsfw, \{worst quality\}, distracting watermark, .*, comic$/);
  assert.equal(uc(3), `${HEAVY}, @_@, mismatched pupils, glowing eyes, bad anatomy`);
  // a model whose presets aren't known word for word yet: only what was typed
  assert.equal(buildPayload({ prompt: 'x', model: 'nai-diffusion-5-curated', negative: 'hat', ucPreset: 1 }).parameters.negative_prompt, 'hat');
});

test('import settings from a NovelAI image round-trips to the same request', () => {
  const zlib = require('node:zlib');
  const { pngText, settingsFromNovelAI } = require('../public/importmeta');
  const HEAVY = 'nsfw, lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, negative space, blank page';
  const comment = {
    prompt: 'a cat, sitting,, very aesthetic, amazing quality, no text', uc: `${HEAVY}, hat`,
    steps: 28, scale: 10, cfg_rescale: 0.5, sampler: 'k_dpmpp_2m', noise_schedule: 'karras', seed: 865754320,
    width: 832, height: 1216, n_samples: 1, skip_cfg_above_sigma: null, request_type: 'PromptGenerateRequest',
    v4_prompt: { caption: { base_caption: 'a cat, sitting,, very aesthetic, amazing quality, no text',
      char_captions: [{ char_caption: 'girl, red hair', centers: [{ x: 0.724, y: 0.52 }] }] }, use_coords: false, use_order: true },
    v4_negative_prompt: { caption: { base_caption: `${HEAVY}, hat`, char_captions: [{ char_caption: 'glasses', centers: [{ x: 0.724, y: 0.52 }] }] }, legacy_uc: false },
  };
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32 ? zlib.crc32(td) : 0);
    return Buffer.concat([len, td, crc]);
  };
  const text = (k, v) => chunk('tEXt', Buffer.concat([Buffer.from(k, 'latin1'), Buffer.from([0]), Buffer.from(v, 'utf8')]));
  const iendAt = PNG.length - 12;
  const png = Buffer.concat([PNG.subarray(0, iendAt), text('Source', 'NovelAI Diffusion V5 0ADF9AB7'), text('Comment', JSON.stringify(comment)), PNG.subarray(iendAt)]);

  const meta = pngText(png);
  const { params, notes } = settingsFromNovelAI(meta, 'nai-diffusion-4-5-full');
  assert.equal(params.model, 'nai-diffusion-5-full');
  assert.deepEqual(notes, []);
  assert.equal(params.prompt, 'a cat, sitting,');
  assert.equal(params.qualityPreset, 'light');
  assert.equal(params.ucPreset, 0);
  assert.equal(params.negative, 'hat');
  assert.deepEqual(params.characters, [{ prompt: 'girl, red hair', uc: 'glasses', x: 0.724, y: 0.52, enabled: true }]);

  const p = buildPayload(params);
  assert.equal(p.input, comment.prompt);
  assert.equal(p.parameters.negative_prompt, comment.uc);
  assert.deepEqual(p.parameters.v4_prompt.caption.char_captions, comment.v4_prompt.caption.char_captions);
  for (const k of ['steps', 'scale', 'cfg_rescale', 'sampler', 'noise_schedule', 'seed', 'width', 'height']) assert.equal(p.parameters[k], comment[k], k);

  // Human Focus starts with the whole Heavy list: it must still be recognised as Human Focus
  const human = `${HEAVY}, @_@, mismatched pupils, glowing eyes, bad anatomy`;
  const humanMeta = { Source: meta.Source, Comment: JSON.stringify({ ...comment, uc: human, v4_negative_prompt: { caption: { base_caption: human, char_captions: [] } } }) };
  const h = settingsFromNovelAI(humanMeta, 'nai-diffusion-5-full').params;
  assert.equal(h.ucPreset, 3);
  assert.equal(h.negative, '');
  assert.throws(() => settingsFromNovelAI(pngText(PNG), 'x'), /No NovelAI settings/);
  assert.throws(() => pngText(Buffer.from('nope')), /Not a PNG/);
});

test('suggestions add Danbooru tags NovelAI left out, and keep underage tags out', async (t) => {
  const seen = [];
  const nai = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ tags: [{ tag: 'silver hair', count: 10000, confidence: 0.9 }, { tag: 'loli', count: 50, confidence: 0.1 }] }));
  });
  let autocompleteWorks = true;
  const dan = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    seen.push({ path: u.pathname, ...Object.fromEntries(u.searchParams) });
    res.writeHead(u.pathname === '/autocomplete.json' && !autocompleteWorks ? 500 : 200, { 'Content-Type': 'application/json' });
    if (u.pathname === '/autocomplete.json') {
      return res.end(JSON.stringify([
        { type: 'tag-alias', antecedent: 'silver_hair', label: 'grey hair', value: 'grey_hair', category: 0, post_count: 500000 },
        { type: 'tag-word', label: 'silver hair', value: 'silver_hair', category: 0, post_count: 388263 },
      ]));
    }
    if (u.searchParams.get('search[category]') === '1') {
      return res.end(JSON.stringify([{ name: 'schpicy', post_count: 412, category: 1, is_deprecated: false }]));
    }
    res.end(JSON.stringify([
      { name: 'silver_hair', post_count: 388263, category: 0, is_deprecated: false }, // duplicate of NovelAI's
      { name: 'long_silver_hair', post_count: 20000, category: 0, is_deprecated: false }, // match inside the tag
      { name: 'silver_trim', post_count: 9100, category: 0, is_deprecated: false },
      { name: 'silver_(character)', post_count: 120, category: 4, is_deprecated: false },
      { name: 'silver_child', post_count: 5, category: 0, is_deprecated: false }, // filtered
      { name: 'silver_old', post_count: 5, category: 0, is_deprecated: true }, // deprecated
    ]));
  });
  await Promise.all([nai, dan].map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r))));
  process.env.NAI_IMAGE_API = `http://127.0.0.1:${nai.address().port}`;
  process.env.NAI_DANBOORU_API = `http://127.0.0.1:${dan.address().port}`;
  delete require.cache[require.resolve('../server')];
  const { server } = require('../server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); nai.close(); dan.close(); delete process.env.NAI_DANBOORU_API; });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (q, extra = '') => (await (await fetch(`${base}/api/suggest-tags?model=nai-diffusion-5-full&prompt=${encodeURIComponent(q)}${extra}`, { headers: { 'X-NAI-Token': 'pst-s' } })).json()).tags;

  const tags = await get('silv');
  assert.deepEqual(tags.map((x) => [x.tag, x.source, x.kind || '', x.alias || '']), [
    ['silver hair', 'novelai', '', ''], // starts with what was typed; NovelAI's first
    ['grey hair', 'danbooru', '', 'silver hair'], // Danbooru's name for what was typed
    ['silver trim', 'danbooru', '', ''],
    ['silver (character)', 'danbooru', 'character', ''],
    ['long silver hair', 'danbooru', '', ''], // the typed text starts a later word
  ]);
  const ac = seen.find((x) => x.path === '/autocomplete.json');
  assert.equal(ac['search[query]'], 'silv');
  const tj = seen.find((x) => x.path === '/tags.json');
  assert.equal(tj['search[name_matches]'], '*silv*');
  assert.equal(tj['search[order]'], 'count');

  autocompleteWorks = false; // one Danbooru search failing still leaves the other
  const partial = await get('silver t');
  assert.ok(partial.some((x) => x.tag === 'silver trim'));

  const artists = await get('artist:schp');
  assert.deepEqual([artists[0].tag, artists[0].kind], ['artist:schpicy', 'artist']); // artists first for artist: lookups
  assert.equal(seen.filter((x) => x.path === '/tags.json').pop()['search[category]'], '1');

  const before = seen.length;
  const off = await get('silver tr', '&danbooru=0'); // switched off in Settings
  assert.equal(seen.length, before);
  assert.ok(off.every((x) => x.source === 'novelai'));
});

test('suggestions put the tag you are typing first, even when NovelAI hides it', async (t) => {
  const nai = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // what NovelAI really returned for "covered nip": loosely related guesses, not the tag itself
    res.end(JSON.stringify({ tags: ['cover', 'ninku', 'nir', 'nibi', 'nitro man', 'ninlil', 'nissin', 'covering', 'ninpo', 'nilo']
      .map((tag, i) => ({ tag, count: 10000 - i, confidence: 0.5 })) }));
  });
  const dan = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url.startsWith('/autocomplete.json') ? [] : [
      { name: 'covered_nipples', post_count: 209651, category: 0 },
      { name: 'nipples_covered_by_hair', post_count: 900, category: 0 },
    ]));
  });
  await Promise.all([nai, dan].map((s) => new Promise((r) => s.listen(0, '127.0.0.1', r))));
  process.env.NAI_IMAGE_API = `http://127.0.0.1:${nai.address().port}`;
  process.env.NAI_DANBOORU_API = `http://127.0.0.1:${dan.address().port}`;
  delete require.cache[require.resolve('../server')];
  const { server } = require('../server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); nai.close(); dan.close(); delete process.env.NAI_DANBOORU_API; });
  const r = await fetch(`http://127.0.0.1:${server.address().port}/api/suggest-tags?model=nai-diffusion-5-full&prompt=covered%20nip`, { headers: { 'X-NAI-Token': 'pst-s' } });
  const tags = (await r.json()).tags.map((x) => x.tag);
  assert.equal(tags[0], 'covered nipples');
  assert.equal(tags[1], 'nipples covered by hair'); // both typed words start words in it
  assert.equal(tags[2], 'cover'); // then NovelAI's own guesses, in its order
});

test('Variety+ uses the right value per model generation', () => {
  const v = (model, variety) => buildPayload({ prompt: 'x', model, variety }).parameters.skip_cfg_above_sigma;
  assert.equal(v('nai-diffusion-5-full', true), 58);
  assert.equal(v('nai-diffusion-4-5-curated', true), 58);
  assert.equal(v('nai-diffusion-3', true), 19);
  assert.equal(v('nai-diffusion-5-full', false), null);
});

test('Danbooru post tags are sorted into prompt sections', () => {
  const { formatPost, postIdFrom } = require('../public/danbooru');
  const r = formatPost({
    rating: 'e', artist: ['m7194'], copyright: ['overwatch', 'overwatch_2'], character: ['kiriko_(overwatch)'],
    meta: ['blender_(medium)', 'commentary', 'english_commentary', 'highres', 'absurdres'],
    general: ('1girl 3d against_wall anus artist_name ass ass_support black_gloves bow breasts breasts_out brown_eyes '
      + 'clitoral_hood dappled_sunlight female_pubic_hair green_hair half-closed_eyes high_ponytail kimono looking_back '
      + 'outdoors plant solo sunlight toenail_polish twitter_username wooden_wall').split(' '),
  });
  const s = r.sections;
  assert.deepEqual(s.who, ['1girl', 'solo', 'kiriko (overwatch)', 'overwatch', 'overwatch 2']);
  assert.deepEqual(s.look, ['brown eyes', 'green hair', 'high ponytail', 'toenail polish']);
  assert.deepEqual(s.clothes, ['black gloves', 'bow', 'kimono']);
  assert.deepEqual(s.body, ['anus', 'ass', 'ass support', 'breasts', 'breasts out', 'clitoral hood', 'female pubic hair']);
  assert.deepEqual(s.pose, ['against wall', 'half-closed eyes', 'looking back']);
  assert.deepEqual(s.setting, ['outdoors', 'plant', 'wooden wall']);
  assert.deepEqual(s.light, ['dappled sunlight', 'sunlight']);
  assert.deepEqual(s.style, ['3d', 'blender (medium)']);
  assert.deepEqual(r.dropped, ['artist name', 'twitter username', 'commentary', 'english commentary', 'highres', 'absurdres']);
  assert.match(r.prompt, /^1girl, solo, kiriko \(overwatch\), overwatch, overwatch 2,\n\n/);
  assert.match(r.prompt, /\n\n3d, blender \(medium\)\n\nartist:m7194\n\nrating:explicit$/);

  assert.equal(postIdFrom('https://danbooru.donmai.us/posts/1234567?q=kiriko'), '1234567');
  assert.equal(postIdFrom('safebooru.donmai.us/posts/42'), '42');
  assert.equal(postIdFrom(' 99 '), '99');
  assert.equal(postIdFrom('https://example.com/posts/1'), null);
});

test('Danbooru post route fetches tags and refuses posts it should not import', async (t) => {
  const posts = {
    1: { id: 1, rating: 'q', tag_string_general: '1girl solo smile', tag_string_character: 'kiriko_(overwatch)', tag_string_copyright: 'overwatch', tag_string_artist: 'm7194', tag_string_meta: 'highres' },
    2: { id: 2, rating: 'e', tag_string_general: '1girl loli', tag_string_character: '', tag_string_copyright: '', tag_string_artist: 'x', tag_string_meta: '' },
  };
  const dan = http.createServer((req, res) => {
    const id = (req.url.match(/^\/posts\/(\d+)\.json/) || [])[1];
    if (!posts[id]) { res.writeHead(404); return res.end('{}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(posts[id]));
  });
  await new Promise((r) => dan.listen(0, '127.0.0.1', r));
  process.env.NAI_DANBOORU_API = `http://127.0.0.1:${dan.address().port}`;
  delete require.cache[require.resolve('../server')];
  const { server } = require('../server');
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.close(); dan.close(); delete process.env.NAI_DANBOORU_API; });
  const get = (post) => fetch(`http://127.0.0.1:${server.address().port}/api/danbooru-post?post=${encodeURIComponent(post)}`);

  let r = await get('https://danbooru.donmai.us/posts/1');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.deepEqual([j.id, j.rating, j.general, j.character, j.artist], [1, 'q', ['1girl', 'solo', 'smile'], ['kiriko_(overwatch)'], ['m7194']]);
  assert.equal((await get('https://danbooru.donmai.us/posts/2')).status, 422);
  assert.equal((await get('https://danbooru.donmai.us/posts/3')).status, 404);
  assert.equal((await get('not a link')).status, 400);
});

test('Danbooru import splits character tags into Character boxes', () => {
  const { formatPost } = require('../public/danbooru');
  const one = formatPost({
    rating: 'e', artist: ['m7194'], copyright: ['overwatch'], character: ['kiriko_(overwatch)'], meta: ['blender_(medium)'],
    general: '1girl solo green_hair kimono breasts_out looking_back outdoors sunlight'.split(' '),
  });
  assert.equal(one.split, 'single');
  assert.equal(one.base, '1girl, solo, overwatch,\n\noutdoors,\n\nsunlight,\n\nblender (medium)\n\nartist:m7194\n\nrating:explicit');
  assert.deepEqual(one.characters, [{ prompt: 'girl, kiriko (overwatch),\n\ngreen hair,\n\nkimono,\n\nbreasts out,\n\nlooking back' }]);

  const boy = formatPost({ rating: 's', artist: [], copyright: [], character: [], meta: [], general: ['1boy', 'solo', 'black_hair'] });
  assert.equal(boy.characters[0].prompt, 'boy,\n\nblack hair');

  const two = formatPost({
    rating: 'q', artist: ['a'], copyright: ['overwatch'], character: ['kiriko_(overwatch)', 'mercy_(overwatch)'], meta: [],
    general: '2girls green_hair blonde_hair kimono labcoat outdoors'.split(' '),
  });
  assert.equal(two.split, 'multiple');
  assert.deepEqual(two.characters, [{ prompt: 'kiriko (overwatch)' }, { prompt: 'mercy (overwatch)' }]);
  assert.match(two.base, /^2girls, overwatch,\n\ngreen hair, blonde hair,\n\nkimono, labcoat,\n\noutdoors,\n\nartist:a\n\nrating:questionable$/);
});
