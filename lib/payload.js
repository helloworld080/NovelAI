'use strict';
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

function randomSeed() {
  return Math.floor(Math.random() * 4294967295);
}

/**
 * @param {object} o options from the frontend
 * @returns {object} NovelAI request body
 */
function buildPayload(o = {}) {
  const prompt = String(o.prompt ?? '').trim();
  if (!prompt) throw new Error('Prompt is required');
  const model = String(o.model || 'nai-diffusion-5-full').trim();
  if (!/^[a-z0-9-]+$/i.test(model)) throw new Error('Invalid model id');

  const negative = String(o.negative ?? '');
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
    qualityToggle: o.qualityToggle !== false,
    autoSmea: false,
    dynamic_thresholding: false,
    controlnet_strength: 1,
    legacy: false,
    add_original_image: true,
    cfg_rescale: cfgRescale,
    noise_schedule: noiseSchedule,
    legacy_v3_extend: false,
    skip_cfg_above_sigma: o.variety ? 19 : null,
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
    deliberate_euler_ancestral_bug: false,
    prefer_brownian: true,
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

  return { input: prompt, model, action, parameters };
}

module.exports = { buildPayload, SAMPLERS, NOISE_SCHEDULES };
