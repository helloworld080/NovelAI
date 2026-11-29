'use strict';
const { qualitySuffix, normalizePreset, ucPresetText, combineUc } = require('../public/quality');
// Builds a NovelAI /ai/generate-image request body from the UI's simplified options.

const SAMPLERS = [
  'k_euler_ancestral',
  'k_euler',
  'k_dpmpp_2s_ancestral',
  'k_dpmpp_2m_sde',
  'k_dpmpp_2m',
  'k_dpmpp_sde',
];
const NOISE_SCHEDULES = ['karras', 'exponential', 'polyexponential'];

const clamp = (v, lo, hi, def) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(hi, Math.max(lo, n));
};
const roundTo64 = (v) => Math.max(64, Math.round(v / 64) * 64);

// Precise Reference (NovelAI "director reference"): V4.5 and V5 only.
// 'costume' is NovelAI's name for Outfit Reference (V5 only). Captured from novelai.net, Nov 2026.
const REFERENCE_TYPES = ['character', 'style', 'character&style', 'costume'];
// V5 "Prefer same outfit" (Character and Character & Style only) is sent as an "_anyoutfit" suffix:
// novelai.net sends "character&style_anyoutfit" with the box ticked (its default for Character & Style).
const OUTFIT_SUFFIX = '_anyoutfit';
const OUTFIT_OPTION_TYPES = ['character', 'character&style'];
const MAX_REFERENCES = 8;
const supportsReferences = (model) => /^nai-diffusion-(4-5|5)(-|$)/.test(model);
const isV5 = (model) => /^nai-diffusion-5(-|$)/.test(model);
const stripDataUrl = (s, what) => {
  const b64 = String(s || '').replace(/^data:image\/\w+;base64,/, '');
  if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) throw new Error(`Invalid ${what}`);
  return b64;
};

function randomSeed() {
  return Math.floor(Math.random() * 4294967295);
}

/**
 * @param {object} o options from the frontend
 * @returns {object} NovelAI request body
 */
function buildPayload(o = {}) {
  const userPrompt = String(o.prompt ?? '').trim();
  if (!userPrompt) throw new Error('Prompt is required');
  const model = String(o.model || 'nai-diffusion-5-full').trim();
  if (!/^[a-z0-9-]+$/i.test(model)) throw new Error('Invalid model id');
  // Quality tags go on the end of the prompt, the way novelai.net sends them.
  const qualityPreset = normalizePreset(o);
  // Appended as-is: novelai.net also sends "tag,, very aesthetic" when the prompt ends in a comma.
  const prompt = userPrompt + qualitySuffix(model, qualityPreset);

  // Undesired Content preset written out in full, like novelai.net does. If the exact text for this
  // model/preset isn't known, fall back to sending only the preset number (NovelAI may ignore it).
  const ucPresetNum = Number.isInteger(o.ucPreset) ? o.ucPreset : 0;
  const presetText = ucPresetText(String(o.model || 'nai-diffusion-5-full').trim(), ucPresetNum);
  const negative = combineUc(presetText, String(o.negative ?? ''));
  const width = roundTo64(clamp(o.width, 64, 2048, 832));
  const height = roundTo64(clamp(o.height, 64, 2048, 1216));
  const steps = Math.round(clamp(o.steps, 1, 50, 28));
  const scale = clamp(o.scale, 0, 10, 5);
  const cfgRescale = clamp(o.cfgRescale, 0, 1, 0);
  const sampler = SAMPLERS.includes(o.sampler) ? o.sampler : 'k_euler_ancestral';
  const noiseSchedule = NOISE_SCHEDULES.includes(o.noiseSchedule) ? o.noiseSchedule : 'karras';
  const nSamples = Math.round(clamp(o.nSamples, 1, 4, 1));
  const seed =
    o.seed === '' || o.seed === null || o.seed === undefined || Number(o.seed) < 0
      ? randomSeed()
      : Math.round(clamp(o.seed, 0, 4294967295, 0));

  const chars = (Array.isArray(o.characters) ? o.characters : [])
    .filter((c) => c && c.enabled !== false && String(c.prompt || '').trim())
    .slice(0, 6)
    .map((c) => ({
      prompt: String(c.prompt).trim(),
      uc: String(c.uc || ''),
      center: { x: clamp(c.x, 0, 1, 0.5), y: clamp(c.y, 0, 1, 0.5) },
      enabled: true,
    }));
  const useCoords = Boolean(o.useCoords) && chars.length > 0;

  const parameters = {
    params_version: 3,
    width,
    height,
    scale,
    sampler,
    steps,
    n_samples: nSamples,
    ucPreset: Number.isInteger(o.ucPreset) ? o.ucPreset : 0,
    qualityToggle: false, // already added above; don't let NovelAI add them twice
    autoSmea: false,
    dynamic_thresholding: false,
    controlnet_strength: 1,
    legacy: false,
    add_original_image: true,
    cfg_rescale: cfgRescale,
    noise_schedule: noiseSchedule,
    legacy_v3_extend: false,
    // Variety+: V3 used 19; V4 and newer use 58 (as the reference SDK sends for V4.5 / V5).
    skip_cfg_above_sigma: o.variety ? (/^nai-diffusion-(3|furry-3)(-|$)/.test(model) ? 19 : 58) : null,
    use_coords: useCoords,
    legacy_uc: false,
    normalize_reference_strength_multiple: true,
    seed,
    characterPrompts: chars,
    v4_prompt: {
      caption: {
        base_caption: prompt,
        char_captions: chars.map((c) => ({ char_caption: c.prompt, centers: [c.center] })),
      },
      use_coords: useCoords,
      use_order: true,
    },
    v4_negative_prompt: {
      caption: {
        base_caption: negative,
        char_captions: chars.map((c) => ({ char_caption: c.uc, centers: [c.center] })),
      },
      legacy_uc: false,
    },
    negative_prompt: negative,
    // novelai.net sends these per sampler: false/true for Euler Ancestral, true/false otherwise.
    deliberate_euler_ancestral_bug: sampler !== 'k_euler_ancestral',
    prefer_brownian: sampler === 'k_euler_ancestral',
    straight_alpha: true,
  };

  let action = 'generate';
  if (o.image) {
    const image = String(o.image).replace(/^data:image\/\w+;base64,/, '');
    if (!/^[A-Za-z0-9+/=]+$/.test(image)) throw new Error('Invalid base image');
    action = 'img2img';
    parameters.image = image;
    parameters.strength = clamp(o.strength, 0.01, 0.99, 0.7);
    parameters.noise = clamp(o.noise, 0, 0.99, 0);
    parameters.extra_noise_seed = seed;
  }

  const refs = (Array.isArray(o.references) ? o.references : []).filter((r) => r && r.enabled !== false && r.image);
  if (refs.length) {
    if (!supportsReferences(model)) throw new Error('Precise Reference only works with V4.5 and V5 models');
    if (refs.length > MAX_REFERENCES) throw new Error(`Use at most ${MAX_REFERENCES} reference images`);
    const v5 = isV5(model);
    if (!v5 && refs.some((r) => r.type === 'costume')) throw new Error('Outfit Reference only works with V5 models');
    parameters.director_reference_images = refs.map((r, i) => stripDataUrl(r.image, `reference image ${i + 1}`));
    parameters.director_reference_descriptions = refs.map((r) => {
      const type = REFERENCE_TYPES.includes(r.type) ? r.type : 'character&style';
      const suffix = v5 && OUTFIT_OPTION_TYPES.includes(type) && r.preferSameOutfit ? OUTFIT_SUFFIX : '';
      return { caption: { base_caption: type + suffix, char_captions: [] }, legacy_uc: false };
    });
    // Strength: V5 runs 0–5 (1 = default), V4.5 runs 0–1. Fidelity is V4.5 only (sent as 1 - fidelity).
    parameters.director_reference_strength_values = refs.map((r) => Math.round(clamp(r.strength, 0, v5 ? 5 : 1, 1) * 100) / 100);
    parameters.director_reference_secondary_strength_values = refs.map((r) =>
      v5 ? 0 : Math.round((1 - clamp(r.fidelity, 0, 1, 1)) * 100) / 100);
    parameters.director_reference_information_extracted = refs.map(() => 1);
  }

  return { input: prompt, model, action, parameters };
}

module.exports = { buildPayload, SAMPLERS, NOISE_SCHEDULES, REFERENCE_TYPES, OUTFIT_OPTION_TYPES, supportsReferences };
