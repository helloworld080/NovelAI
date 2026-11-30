'use strict';

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d = null) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

const FIELDS = ['model', 'customModel', 'prompt', 'negative', 'qualityPreset', 'ucPreset', 'useCoords', 'sizePreset',
  'width', 'height', 'steps', 'scale', 'cfgRescale', 'sampler', 'noiseSchedule', 'seed', 'nSamples', 'variety',
  'strength', 'noise'];
const SLIDERS = ['steps', 'scale', 'cfgRescale', 'strength', 'noise'];

let baseImage = null; // data URL for img2img
let hasServerToken = false;
let config = {};

// If this device's sign-in expires (e.g. the access code was changed), go back to the sign-in page.
const rawFetch = window.fetch.bind(window);
window.fetch = async (...args) => {
  const r = await rawFetch(...args);
  if (r.status === 401 && (r.headers.get('content-type') || '').includes('json')) {
    const j = await r.clone().json().catch(() => ({}));
    if (j.login) location.replace('/login.html');
  }
  return r;
};
const history = [];

// ---------- form state ----------
function readField(id) {
  const el = $(id);
  return el.type === 'checkbox' ? el.checked : el.value;
}
function writeField(id, v) {
  const el = $(id);
  if (v === undefined || v === null) return;
  if (el.type === 'checkbox') el.checked = Boolean(v); else el.value = v;
}
// Quality-tag choices depend on the model (V5: Standard / Light / Off; older: On / Off).
let wantedQuality = 'standard'; // what the person picked, kept when switching models
function syncQuality() {
  const sel = $('qualityPreset');
  const model = $('model').value === '__custom' ? $('customModel').value.trim() : $('model').value;
  const presets = NaiQuality.presetsFor(model);
  const key = presets.map((p) => p.id + p.label).join();
  if (sel.dataset.key !== key) {
    sel.innerHTML = presets.map((p) => `<option value="${p.id}">${p.label}</option>`).join('');
    sel.dataset.key = key;
  }
  sel.value = presets.some((p) => p.id === wantedQuality) ? wantedQuality
    : wantedQuality === 'light' && presets.some((p) => p.id === 'standard') ? 'standard' : presets[0].id;
  sel.disabled = presets.length === 1;
  const tags = NaiQuality.qualitySuffix(model, sel.value).replace(/^,\s*/, '');
  $('qualityPreview').textContent = tags ? `Adds to the end of your prompt: ${tags}` : '';

  const uc = NaiQuality.ucPresetText(model, Number($('ucPreset').value));
  const ucEl = $('ucPreview');
  ucEl.classList.toggle('warn', uc === null);
  ucEl.textContent = uc === null
    ? "This UC preset's exact tags aren't known for this model yet, so it isn't applied. Only what you type in Undesired content is used."
    : uc ? `UC preset adds: ${uc}` : '';
}
function writeQualityPreset(v) {
  wantedQuality = v || 'standard';
  syncQuality();
}

function syncUi() {
  syncQuality();
  SLIDERS.forEach((id) => { $(id + 'Out').textContent = $(id).value; });
  $('customModelWrap').classList.toggle('hidden', $('model').value !== '__custom');
  $('customSize').classList.toggle('hidden', $('sizePreset').value !== 'custom');
  if ($('sizePreset').value !== 'custom') {
    const [w, h] = $('sizePreset').value.split('x');
    $('width').value = w; $('height').value = h;
  }
  const n = document.querySelectorAll('#characters .char').length;
  $('charCount').textContent = n ? `(${n})` : '';
  document.querySelectorAll('#characters .c-pos').forEach((el) => el.classList.toggle('hidden', !$('useCoords').checked));
  syncRefs();
  updateCost();
}

// ---------- cost estimate ----------
function currentModel() {
  return $('model').value === '__custom' ? $('customModel').value.trim() : $('model').value;
}
function currentEstimate() {
  return NaiAnlas.estimateAnlas({
    model: currentModel(),
    width: $('width').value,
    height: $('height').value,
    steps: $('steps').value,
    nSamples: $('nSamples').value,
    img2img: Boolean(baseImage),
    strength: $('strength').value,
    opus: isOpus,
    freeLimits,
    usage: opusUsage,
    references: activeReferences().length,
  });
}
function fmtWait(secs) {
  if (!secs) return '';
  const m = Math.round(secs / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
function updateCost() {
  const el = $('cost');
  if (!el || !window.NaiAnlas) return;
  const e = currentEstimate();
  const n = (v) => v.toLocaleString();
  const approx = e.approximate ? '~' : '';
  let html;
  if (e.total === 0) {
    html = 'Cost: <strong class="free">Free</strong> (Opus)';
  } else {
    html = `Cost: <strong>${approx}${n(e.total)} Anlas</strong>`;
    if (e.nSamples > 1) {
      html += e.opusFree
        ? ` <span>(${n(e.perImage)} each, ${e.free === 1 ? '1st' : `${e.free}`} free with Opus)</span>`
        : ` <span>(${n(e.perImage)} each × ${e.nSamples})</span>`;
    }
    if (e.referenceAnlas) html += ` <span>incl. ${n(e.referenceAnlas)} for references</span>`;
  }
  let note = '';
  const short = lastAnlas !== null && e.total > lastAnlas;
  if (short) note = `Not enough Anlas: you have ${n(lastAnlas)}`;
  else if (isOpus && e.allowanceUsedUp) {
    const wait = fmtWait(opusUsage && opusUsage.timeUntilNextPercent);
    note = `Opus allowance for V5 is used up, so V5 images cost Anlas${wait ? ` (refilling, +1% in ${wait})` : ''}. V4.5 is still free.`;
  } else if (isOpus && !e.opusFree) {
    const why = [];
    if (baseImage) why.push('no base image');
    if (e.steps > NaiAnlas.OPUS_FREE_MAX_STEPS) why.push(`${NaiAnlas.OPUS_FREE_MAX_STEPS} steps or fewer`);
    if (!why.length) why.push('a smaller size');
    note = `Opus free images need ${why.join(' and ')}`;
  } else if (e.usesAllowance && opusUsage) {
    note = `Uses your Opus V5 allowance (${opusUsage.percent}% left)`;
  } else if (e.approximate) note = 'Rough estimate: custom model';
  if (note) html += `<small>${escapeHtml(note)}</small>`;
  el.innerHTML = html;
  el.classList.toggle('short', short);
  el.title = 'Estimated from size, steps, number of images and img2img strength. NovelAI has the final say.';
}
function saveState() {
  const state = Object.fromEntries(FIELDS.map((id) => [id, readField(id)]));
  state.characters = readCharacters();
  store.set('nai.form', state);
}
function loadState() {
  const s = store.get('nai.form');
  if (!s) return;
  FIELDS.forEach((id) => { if (id !== 'qualityPreset') writeField(id, s[id]); });
  writeQualityPreset(NaiQuality.normalizePreset(s)); // older saves had an on/off qualityToggle
  (s.characters || []).forEach(addCharacter);
}

// ---------- characters ----------
function addCharacter(c = {}) {
  const node = $('charTpl').content.firstElementChild.cloneNode(true);
  node.querySelector('.c-prompt').value = c.prompt || '';
  node.querySelector('.c-uc').value = c.uc || '';
  node.querySelector('.c-enabled').checked = c.enabled !== false;
  // Positions from an imported image can be anything (e.g. 0.724); add them to the menu if needed.
  const setPos = (sel, v) => {
    if (v === undefined || v === null) return;
    const val = String(Math.round(Number(v) * 1000) / 1000);
    if (![...sel.options].some((o) => o.value === val)) sel.add(new Option(val, val));
    sel.value = val;
  };
  setPos(node.querySelector('.c-x'), c.x);
  setPos(node.querySelector('.c-y'), c.y);
  node.querySelector('.c-remove').addEventListener('click', () => { node.remove(); renumber(); syncUi(); saveState(); });
  $('characters').appendChild(node);
  node.querySelectorAll('textarea').forEach((ta) => requestAnimationFrame(() => autogrow(ta)));
  renumber();
  syncUi();
}
function renumber() {
  document.querySelectorAll('#characters .char-title').forEach((el, i) => { el.textContent = `Character ${i + 1}`; });
  $('addChar').disabled = document.querySelectorAll('#characters .char').length >= 6;
}
function readCharacters() {
  return [...document.querySelectorAll('#characters .char')].map((n) => ({
    prompt: n.querySelector('.c-prompt').value,
    uc: n.querySelector('.c-uc').value,
    enabled: n.querySelector('.c-enabled').checked,
    x: Number(n.querySelector('.c-x').value),
    y: Number(n.querySelector('.c-y').value),
  }));
}

// ---------- Precise Reference ----------
const MAX_REFS = 8;
const refModelOk = () => /^nai-diffusion-(4-5|5)(-|$)/.test(currentModel());
const refIsV5 = () => /^nai-diffusion-5(-|$)/.test(currentModel());

// NovelAI expects references padded (not cropped) onto a 1024x1536 canvas.
function prepareReference(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const W = 1024, H = 1536;
      const canvas = document.createElement('canvas');
      canvas.width = W; canvas.height = H;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
      const s = Math.min(W / img.width, H / img.height);
      const w = Math.round(img.width * s), h = Math.round(img.height * s);
      ctx.drawImage(img, Math.floor((W - w) / 2), Math.floor((H - h) / 2), w, h);
      resolve(canvas.toDataURL('image/png'));
    };
    img.onerror = () => reject(new Error("Couldn't read that image"));
    img.src = src;
  });
}
function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
async function addReferenceFromSrc(src, r = {}) {
  if (document.querySelectorAll('#refs .ref').length >= MAX_REFS) { setStatus(`Up to ${MAX_REFS} reference images.`, true); return; }
  const image = r.prepared ? src : await prepareReference(src);
  const node = $('refTpl').content.firstElementChild.cloneNode(true);
  node.refImage = image;
  node.querySelector('.r-img').src = image;
  node.querySelector('.r-type').value = r.type || 'character&style';
  node.querySelector('.r-enabled').checked = r.enabled !== false;
  node.querySelector('.r-strength').value = r.strength ?? 1;
  node.querySelector('.r-fidelity').value = r.fidelity ?? 1;
  // NovelAI's defaults: on for Character & Style, off for Character.
  const outfitDefault = (type) => type === 'character&style';
  node.querySelector('.r-outfit').checked = r.preferSameOutfit ?? outfitDefault(node.querySelector('.r-type').value);
  node.querySelector('.r-type').addEventListener('change', (e) => { node.querySelector('.r-outfit').checked = outfitDefault(e.target.value); });
  node.querySelector('.r-remove').addEventListener('click', () => { node.remove(); syncUi(); });
  node.querySelector('.r-img').addEventListener('click', () => openLightbox(image));
  $('refs').appendChild(node);
  $('refSection').open = true;
  syncUi();
}
async function addReferenceFiles(files) {
  for (const f of [...files]) {
    if (!f.type.startsWith('image/')) continue;
    try { await addReferenceFromSrc(await readFileAsDataUrl(f)); } catch (e) { setStatus(escapeHtml(e.message), true); }
  }
}
function readReferences() {
  return [...document.querySelectorAll('#refs .ref')].map((n) => ({
    image: n.refImage,
    type: n.querySelector('.r-type').value,
    enabled: n.querySelector('.r-enabled').checked,
    strength: Number(n.querySelector('.r-strength').value),
    fidelity: Number(n.querySelector('.r-fidelity').value),
    preferSameOutfit: n.querySelector('.r-outfit').checked,
  }));
}
const activeReferences = () => (refModelOk()
  ? readReferences().filter((r) => r.enabled && (refIsV5() || r.type !== 'costume'))
  : []);
function syncRefs() {
  const v5 = refIsV5();
  const nodes = document.querySelectorAll('#refs .ref');
  nodes.forEach((n) => {
    const s = n.querySelector('.r-strength');
    s.max = v5 ? '5' : '1'; // V5 strength runs 0–5 (1 is the middle); V4.5 runs 0–1
    if (Number(s.value) > Number(s.max)) s.value = s.max;
    n.querySelector('.r-strength-out').textContent = Number(s.value).toFixed(2).replace(/\.?0+$/, '') || '0';
    n.querySelector('.r-fidelity-out').textContent = Number(n.querySelector('.r-fidelity').value).toFixed(2).replace(/\.?0+$/, '') || '0';
    n.querySelector('.r-fid-wrap').classList.toggle('hidden', v5); // fidelity is V4.5 only
    const type = n.querySelector('.r-type');
    if (!v5 && type.value === 'costume') type.value = 'character&style'; // Outfit is V5 only
    type.querySelectorAll('.r-v5only').forEach((o) => { o.disabled = !v5; o.hidden = !v5; });
    // "Prefer same outfit" is V5 only, for Character and Character & Style
    n.querySelector('.r-outfit-wrap').classList.toggle('hidden', !(v5 && ['character', 'character&style'].includes(type.value)));
    n.classList.toggle('off', !n.querySelector('.r-enabled').checked);
  });
  const on = readReferences().filter((r) => r.enabled).length;
  $('refCount').textContent = nodes.length ? `(${on})` : '';
  $('refModelWarn').classList.toggle('hidden', !nodes.length || refModelOk());
}

// ---------- img2img ----------
function setBaseImage(dataUrl) {
  baseImage = dataUrl;
  $('baseImage').src = dataUrl || '';
  $('baseImageWrap').classList.toggle('empty', !dataUrl);
  $('generateBtn').textContent = dataUrl ? 'Generate (img2img)' : 'Generate';
  updateCost();
}
function loadFileAsBase(file) {
  if (!file || !file.type.startsWith('image/')) return;
  const reader = new FileReader();
  reader.onload = () => {
    // Re-encode to PNG at the target resolution so the API gets a matching size.
    const img = new Image();
    img.onload = () => {
      const w = Number($('width').value), h = Number($('height').value);
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      const s = Math.max(w / img.width, h / img.height);
      const dw = img.width * s, dh = img.height * s;
      ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
      setBaseImage(canvas.toDataURL('image/png'));
      $('i2iSection').open = true;
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

// ---------- API ----------
function authHeaders() {
  const t = store.get('nai.token', '');
  return t ? { 'X-NAI-Token': t } : {};
}
// ---------- live Anlas balance ----------
const BALANCE_POLL_MS = 15000;
let lastAnlas = null;
let isOpus = false;
let freeLimits = [];
let opusUsage = null;
let lastBalanceError = '';

function renderBalance(text, state, title) {
  const el = $('balance');
  el.querySelector('.bal-value').textContent = text;
  el.classList.toggle('error', state === 'error');
  el.title = title || 'Anlas balance (updates automatically)';
}
function showBalanceDelta(diff) {
  const d = $('balanceDelta');
  d.textContent = (diff > 0 ? '+' : '−') + Math.abs(diff).toLocaleString();
  d.className = 'bal-delta ' + (diff > 0 ? 'up' : 'down');
  void d.offsetWidth; // restart animation
  d.classList.add('show');
  clearTimeout(showBalanceDelta.t);
  showBalanceDelta.t = setTimeout(() => d.classList.remove('show'), 2600);
}
// One balance request at a time; callers that arrive meanwhile share its result.
let balancePromise = null;
function refreshBalance() {
  if (!balancePromise) balancePromise = doRefreshBalance().finally(() => { balancePromise = null; });
  return balancePromise;
}
async function doRefreshBalance() {
  if (!hasServerToken && !store.get('nai.token', '')) {
    lastAnlas = null;
    renderBalance('–', 'empty', 'No token yet: open Settings and save your NovelAI token');
    return;
  }
  $('balance').classList.add('loading');
  try {
    const r = await fetch('/api/balance', { headers: authHeaders() });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    if (typeof j.anlas !== 'number') throw new Error('The server did not return an Anlas number');
    if (lastAnlas !== null && j.anlas !== lastAnlas) showBalanceDelta(j.anlas - lastAnlas);
    lastAnlas = j.anlas;
    isOpus = Boolean(j.opus);
    freeLimits = j.freeLimits || [];
    opusUsage = j.usage || null;
    updateCost();
    if (lastBalanceError && $('status').textContent.startsWith("Couldn't load Anlas")) setStatus('');
    lastBalanceError = '';
    renderBalance(j.anlas.toLocaleString(), 'ok',
      `Tier ${j.tier}${j.active ? '' : ' (inactive)'} · updated ${new Date().toLocaleTimeString()}`);
    return j;
  } catch (e) {
    const msg = e instanceof TypeError ? 'Cannot reach the local server. Is npm start still running?' : e.message;
    renderBalance('?', 'error', msg);
    // Show the reason on the page once, not only in the tooltip.
    if (msg !== lastBalanceError) setStatus(`Couldn't load Anlas: ${escapeHtml(msg)}`, true);
    lastBalanceError = msg;
  } finally {
    $('balance').classList.remove('loading');
  }
}
function startBalancePolling() {
  refreshBalance();
  // Re-check often while a restart is pending, and right away when you come back to the page.
  setInterval(() => { if (!document.hidden) loadConfig(); }, 60000);
  setInterval(() => { if (!document.hidden && restartPending) loadConfig(); }, 5000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadConfig(); });
  window.addEventListener('focus', () => loadConfig());
  setInterval(() => { if (!document.hidden) refreshBalance(); }, BALANCE_POLL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshBalance(); });
  window.addEventListener('focus', refreshBalance);
}
// Compare the balance before and after a generation with the estimate.
// NovelAI can take a moment to deduct, so check a few times.
async function reportActualCost(before, estimate, doneText, entry) {
  if (!before || typeof before.anlas !== 'number') { refreshBalanceAfterGeneration(); return; }
  let charged = null;
  for (const wait of [800, 2000, 4000]) {
    await new Promise((r) => setTimeout(r, wait));
    const after = await refreshBalance();
    if (after && typeof after.anlas === 'number') {
      charged = before.anlas - after.anlas;
      if (charged !== 0 || estimate.total === 0) break;
    }
  }
  if (charged === null) return;
  entry.charged = charged;
  entry.estimated = estimate.total;
  const est = `${estimate.approximate ? '~' : ''}${estimate.total.toLocaleString()}`;
  const text = charged === 0 ? 'Charged: free' : `Charged: ${charged.toLocaleString()} Anlas`;
  const off = charged !== estimate.total;
  if ($('status').textContent === doneText) {
    setStatus(`${doneText} · ${text}${off ? ` <span class="muted">(estimate was ${est})</span>` : ''}`);
  }
  if (off) {
    console.info('[anlas] estimate vs charged', { estimated: estimate.total, charged, estimate, params: entry.params && {
      model: entry.params.model, width: entry.params.width, height: entry.params.height, steps: entry.params.steps,
      nSamples: entry.params.nSamples, img2img: Boolean(entry.params.image), strength: entry.params.strength } });
  }
}
function refreshBalanceAfterGeneration() {
  // NovelAI can take a moment to deduct, so check now and again shortly after.
  refreshBalance();
  setTimeout(refreshBalance, 3000);
}

const narrow = () => window.matchMedia('(max-width: 860px)').matches;

function setStatus(html, isError = false) {
  $('status').innerHTML = html;
  $('status').classList.toggle('error', isError);
}

async function generate(ev) {
  ev?.preventDefault();
  if (!$('prompt').value.trim()) { setStatus('Enter a prompt first.', true); $('prompt').focus(); return; }
  if (!hasServerToken && !store.get('nai.token', '')) { setStatus('Add your NovelAI API token in Settings.', true); $('settings').showModal(); return; }
  saveState();

  const model = currentModel();
  const body = {
    model,
    prompt: $('prompt').value,
    negative: $('negative').value,
    qualityPreset: $('qualityPreset').value,
    ucPreset: Number($('ucPreset').value),
    width: Number($('width').value),
    height: Number($('height').value),
    steps: Number($('steps').value),
    scale: Number($('scale').value),
    cfgRescale: Number($('cfgRescale').value),
    sampler: $('sampler').value,
    noiseSchedule: $('noiseSchedule').value,
    seed: $('seed').value === '' ? '' : Number($('seed').value),
    nSamples: Number($('nSamples').value),
    variety: $('variety').checked,
    useCoords: $('useCoords').checked,
    characters: readCharacters(),
    references: activeReferences(),
  };
  if (baseImage) {
    body.image = baseImage;
    body.strength = Number($('strength').value);
    body.noise = Number($('noise').value);
  }

  const estimate = currentEstimate();
  const before = await refreshBalance(); // fresh balance, to measure the real cost afterwards
  const btn = $('generateBtn');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Generating…';
  const started = performance.now();
  setStatus('<span class="spinner"></span>Generating…');
  try {
    const r = await fetch('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(body),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    const secs = ((performance.now() - started) / 1000).toFixed(1);
    const doneText = `Done in ${secs}s${j.saved?.length ? ` · saved to outputs/` : ''}`;
    setStatus(doneText);
    const entry = { images: j.images, seed: j.seed, model: j.model, action: j.action, params: body };
    history.unshift(entry);
    if (history.length > 60) history.pop();
    showEntry(entry);
    renderHistory();
    reportActualCost(before, estimate, doneText, entry);
    if (narrow()) $('status').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    setStatus(escapeHtml(e.message), true);
    if (narrow()) $('status').scrollIntoView({ behavior: 'smooth', block: 'center' });
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

// ---------- rendering ----------
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function showEntry(entry) {
  const out = $('output');
  out.innerHTML = '';
  entry.images.forEach((src, i) => {
    const card = document.createElement('div');
    card.className = 'card';
    const img = document.createElement('img');
    img.src = src; img.alt = `Generated image ${i + 1}`;
    img.addEventListener('click', () => openLightbox(src));
    const row = document.createElement('div');
    row.className = 'row';
    const dl = document.createElement('a');
    dl.href = src; dl.download = `nai_${entry.seed}_${i}.png`;
    dl.innerHTML = '<button type="button" class="ghost small">Download</button>';
    const seedBtn = button('Reuse seed', () => { $('seed').value = entry.seed; saveState(); });
    const baseBtn = button('Use as base', () => { setBaseImage(src); $('i2iSection').open = true; });
    const refBtn = button('Use as reference', () => addReferenceFromSrc(src).catch((e) => setStatus(escapeHtml(e.message), true)));
    const paramsBtn = button('Load settings', () => applyParams(entry.params));
    row.append(dl, seedBtn, baseBtn, refBtn, paramsBtn);
    card.append(img, row);
    out.appendChild(card);
  });
  $('meta').textContent = `${entry.model} · ${entry.action} · seed ${entry.seed} · ${entry.params.width}×${entry.params.height} · ${entry.params.steps} steps · ${entry.params.sampler}`;
}
function button(label, fn) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'ghost small'; b.textContent = label;
  b.addEventListener('click', fn);
  return b;
}
function renderHistory() {
  const h = $('history');
  h.innerHTML = '';
  history.forEach((entry) => {
    const img = document.createElement('img');
    img.src = entry.images[0];
    img.title = `seed ${entry.seed}`;
    img.alt = entry.params.prompt.slice(0, 80);
    img.addEventListener('click', () => showEntry(entry));
    h.appendChild(img);
  });
}
function applyParams(p) {
  const known = [...$('model').options].some((o) => o.value === p.model);
  writeField('model', known ? p.model : '__custom');
  if (!known) writeField('customModel', p.model);
  writeQualityPreset(NaiQuality.normalizePreset(p));
  ['prompt', 'negative', 'ucPreset', 'steps', 'scale', 'cfgRescale', 'sampler', 'noiseSchedule',
    'nSamples', 'variety', 'useCoords'].forEach((k) => writeField(k, p[k]));
  const preset = `${p.width}x${p.height}`;
  const hasPreset = [...$('sizePreset').options].some((o) => o.value === preset);
  writeField('sizePreset', hasPreset ? preset : 'custom');
  writeField('width', p.width); writeField('height', p.height);
  writeField('seed', p.seed === '' ? '' : p.seed);
  $('characters').innerHTML = '';
  (p.characters || []).forEach(addCharacter);
  requestAnimationFrame(growAll);
  if (Array.isArray(p.references)) { // imported settings don't carry reference images: keep the current ones
    $('refs').innerHTML = '';
    p.references.forEach((r) => addReferenceFromSrc(r.image, { ...r, prepared: true }));
  }
  syncUi(); saveState();
}
function openLightbox(src) {
  const lb = document.createElement('div');
  lb.className = 'lightbox';
  lb.innerHTML = `<img src="${src}" alt="Full size image" />`;
  lb.addEventListener('click', () => lb.remove());
  document.body.appendChild(lb);
}

// Share (or stop sharing) the token with other devices. Only the PC itself can do this.
async function saveShareSetting(token) {
  const share = $('shareToken').checked;
  if (share && !token && !config.sharedToken) { setStatus('Paste your token in Settings to share it with your phone.', true); return; }
  if (share === Boolean(config.sharedToken) && (!share || !token)) return;
  try {
    const r = await fetch('/api/server-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: share ? token : '' }),
    });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    await loadConfig();
    setStatus(share ? 'Your phone can now use this token.' : 'Stopped sharing the token with other devices.');
  } catch (e) {
    setStatus(`Couldn't save the sharing setting: ${escapeHtml(e.message)}`, true);
  }
}

// ---------- import settings from a NovelAI image ----------
async function importFromImage(file) {
  if (!file) return;
  try {
    const text = NaiImport.pngText(await file.arrayBuffer());
    const { params, notes } = NaiImport.settingsFromNovelAI(text, currentModel());
    applyParams(params);
    if (params.characters.length) $('charSection').open = true;
    setStatus(`Loaded the settings from <b>${escapeHtml(file.name)}</b> (seed ${escapeHtml(String(params.seed))}).`
      + (notes.length ? `<br><span class="muted">${notes.map(escapeHtml).join('<br>')}</span>` : ''));
    if (narrow()) $('status').scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch (e) {
    setStatus(`Couldn't load settings from ${escapeHtml(file.name)}: ${escapeHtml(e.message)}`, true);
  }
}

// ---------- text boxes that grow with their text ----------
const MAX_GROW = () => Math.round(window.innerHeight * (narrow() ? 0.6 : 0.5));
function autogrow(ta) {
  if (!ta || ta.tagName !== 'TEXTAREA') return;
  ta.classList.add('autogrow');
  ta.style.height = 'auto';
  const h = Math.min(ta.scrollHeight + 2, MAX_GROW());
  ta.style.height = `${h}px`;
  ta.style.overflowY = ta.scrollHeight + 2 > MAX_GROW() ? 'auto' : 'hidden'; // scroll once very long
}
const growAll = () => document.querySelectorAll('#genForm textarea').forEach(autogrow);

// ---------- import tags from a Danbooru post ----------
function copyText(text) {
  // navigator.clipboard only works on https or localhost; phones reach the app over plain http.
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = document.createElement('textarea');
  ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, text.length);
  const ok = document.execCommand('copy');
  ta.remove();
  return ok ? Promise.resolve() : Promise.reject(new Error('Copy not allowed'));
}

let promptBeforeImport = null;
async function importFromDanbooru() {
  const link = $('danbooruUrl').value.trim();
  if (!link) { $('danbooruUrl').focus(); return; }
  const btn = $('danbooruGo');
  btn.disabled = true; btn.textContent = 'Getting…';
  try {
    const r = await fetch(`/api/danbooru-post?post=${encodeURIComponent(link)}`, { headers: authHeaders() });
    const post = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(post.error || `HTTP ${r.status}`);
    const result = NaiDanbooru.formatPost(post);
    const { dropped } = result;
    // Character boxes only exist on V4.5 / V5.
    const useBoxes = $('danbooruChars').checked && /^nai-diffusion-(4-5|5)(-|$)/.test(currentModel()) && result.characters.length > 0;
    promptBeforeImport = { prompt: $('prompt').value, characters: readCharacters() };
    $('prompt').value = useBoxes ? result.base : result.prompt;
    if (useBoxes) {
      $('characters').innerHTML = '';
      result.characters.forEach((c) => addCharacter({ prompt: c.prompt, uc: '', x: 0.5, y: 0.5, enabled: true }));
      $('charSection').open = true;
    }
    $('prompt').dispatchEvent(new Event('input', { bubbles: true })); // saves, resizes, updates cost
    $('danbooruImport').open = false;
    const where = !useBoxes ? ''
      : result.split === 'single' ? ' The character\'s tags are in Character 1.'
      : ` ${result.characters.length} characters each got a box with their name. Danbooru doesn't say which tags belong to whom, so move their looks, clothes and pose from the prompt into their boxes.`;
    setStatus(`Loaded the tags from Danbooru post #${escapeHtml(String(post.id))}.${escapeHtml(where)}`
      + (dropped.length ? ` <span class="muted">Left out: ${escapeHtml(dropped.join(', '))}.</span>` : '')
      + ' <button type="button" class="small ghost" id="undoDanbooru">Undo</button>'
      + ' <button type="button" class="small ghost" id="copyPrompt">Copy all tags</button>');
    $('undoDanbooru').addEventListener('click', () => {
      if (promptBeforeImport === null) return;
      $('prompt').value = promptBeforeImport.prompt;
      $('characters').innerHTML = '';
      promptBeforeImport.characters.forEach(addCharacter);
      promptBeforeImport = null;
      $('prompt').dispatchEvent(new Event('input', { bubbles: true }));
      setStatus('Put your previous prompt back.');
    });
    // Everything in one block (character tags included), for pasting into other generators.
    $('copyPrompt').addEventListener('click', () => copyText(result.prompt)
      .then(() => { $('copyPrompt').textContent = 'Copied!'; })
      .catch(() => { $('copyPrompt').textContent = 'Copy failed: select the text and copy it'; }));
    if (narrow()) $('prompt').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    setStatus(`Couldn't import from Danbooru: ${escapeHtml(e.message)}`, true);
    if (narrow()) $('status').scrollIntoView({ behavior: 'smooth', block: 'center' });
  } finally {
    btn.disabled = false; btn.textContent = 'Get tags';
  }
}

// ---------- wiring ----------
// Banner: "needs a restart" while the PC runs an old copy; once it has restarted, offer a page reload
// (the page itself may have been updated too).
let restartPending = false;
function updateRestartBanner() {
  const b = $('restartBanner');
  if (config.signedIn === undefined) return; // couldn't reach the app (e.g. mid-restart): keep as is
  if (config.needsRestart) {
    restartPending = true;
    b.dataset.mode = 'restart';
    b.innerHTML = 'NAI Studio was updated, but the old version is still running, so some changes won\'t work yet. '
      + '<strong>Close the NAI Studio window on your PC and start it again</strong> (or just use your Start NAI Studio shortcut).';
    b.classList.remove('hidden', 'ok');
  } else if (restartPending) {
    restartPending = false;
    b.dataset.mode = 'reload';
    b.innerHTML = 'NAI Studio has restarted with the updates. <button type="button" id="reloadPage" class="small">Reload this page</button>';
    b.classList.remove('hidden');
    b.classList.add('ok');
    $('reloadPage').addEventListener('click', () => location.reload());
  } else if (b.dataset.mode !== 'reload') {
    b.classList.add('hidden');
  }
}

async function loadConfig() {
  try { config = await (await fetch('/api/config')).json(); } catch { config = {}; }
  hasServerToken = Boolean(config.hasServerToken);
  const hint = $('tokenHint');
  if (config.isLocal && config.envToken) hint.textContent = 'The server already has NAI_TOKEN set. A token entered here overrides it for this browser.';
  else if (!config.isLocal && hasServerToken) hint.textContent = "Your PC is sharing its NovelAI token, so you don't need to enter one here. A token entered here is used instead on this device.";
  $('shareTokenRow').classList.toggle('hidden', !config.isLocal || Boolean(config.envToken));
  $('shareToken').checked = Boolean(config.sharedToken);
  updateRestartBanner();
}

async function init() {
  loadState();
  syncUi();
  await loadConfig();
  if (config.signedIn === false) { location.replace('/login.html'); return; }
  $('token').value = store.get('nai.token', '');
  startBalancePolling();
  growAll();
  window.addEventListener('resize', growAll);

  $('genForm').addEventListener('submit', generate);
  // Runs before the form's own listeners (the select is the event target), so syncUi keeps the new choice.
  ['input', 'change'].forEach((ev) => $('qualityPreset').addEventListener(ev, (e) => { wantedQuality = e.target.value; }));
  $('genForm').addEventListener('input', (e) => { autogrow(e.target); syncUi(); saveState(); });
  $('genForm').addEventListener('change', () => { syncUi(); saveState(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) generate(e);
  });
  $('addChar').addEventListener('click', () => { addCharacter(); $('charSection').open = true; saveState(); });

  $('danbooruGo').addEventListener('click', importFromDanbooru);
  $('danbooruChars').checked = store.get('nai.danbooruChars', true);
  $('danbooruChars').addEventListener('change', () => store.set('nai.danbooruChars', $('danbooruChars').checked));
  $('danbooruUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); importFromDanbooru(); } });
  $('importFile').addEventListener('change', (e) => { importFromImage(e.target.files[0]); e.target.value = ''; });
  const imp = $('importBtn');
  imp.addEventListener('dragover', (e) => { e.preventDefault(); imp.classList.add('drag'); });
  imp.addEventListener('dragleave', () => imp.classList.remove('drag'));
  imp.addEventListener('drop', (e) => { e.preventDefault(); imp.classList.remove('drag'); importFromImage(e.dataTransfer.files[0]); });

  $('refFile').addEventListener('change', (e) => { addReferenceFiles(e.target.files); e.target.value = ''; });
  const refDrop = $('refDrop');
  refDrop.addEventListener('dragover', (e) => { e.preventDefault(); refDrop.classList.add('drag'); });
  refDrop.addEventListener('dragleave', () => refDrop.classList.remove('drag'));
  refDrop.addEventListener('drop', (e) => { e.preventDefault(); refDrop.classList.remove('drag'); addReferenceFiles(e.dataTransfer.files); });

  $('baseFile').addEventListener('change', (e) => loadFileAsBase(e.target.files[0]));
  $('clearBase').addEventListener('click', () => { setBaseImage(null); $('baseFile').value = ''; });
  const drop = $('baseImageWrap');
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('drag'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('drag'); loadFileAsBase(e.dataTransfer.files[0]); });

  $('suggestToggle').checked = store.get('nai.suggest', true);
  $('suggestToggle').addEventListener('change', () => {
    store.set('nai.suggest', $('suggestToggle').checked);
    if (!$('suggestToggle').checked) NaiSuggest.hide();
  });
  NaiSuggest.attach($('genForm'), {
    enabled: () => store.get('nai.suggest', true) && (hasServerToken || Boolean(store.get('nai.token', ''))),
    headers: authHeaders,
    model: currentModel,
    danbooru: () => store.get('nai.danbooru', true),
  });
  $('danbooruToggle').checked = store.get('nai.danbooru', true);
  $('danbooruToggle').addEventListener('change', () => store.set('nai.danbooru', $('danbooruToggle').checked));

  $('settingsBtn').addEventListener('click', () => {
    $('token').value = store.get('nai.token', '');
    $('settings').returnValue = '';
    $('settings').showModal();
  });
  // Close is a plain button, so pressing Enter in the token field saves instead of discarding.
  $('closeSettings').addEventListener('click', () => $('settings').close('cancel'));
  $('settings').addEventListener('close', () => {
    if ($('settings').returnValue === 'save') {
      const token = $('token').value.trim();
      store.set('nai.token', token);
      lastBalanceError = '';
      if (config.isLocal && !config.envToken) saveShareSetting(token).then(refreshBalance);
      else refreshBalance();
    }
  });
}
init();
