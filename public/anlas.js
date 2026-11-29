// Anlas cost estimate for NovelAI image generation (V4 / V4.5 / V5 models).
// Formula ported from the unofficial novelai-sdk (caru-ini/novelai-sdk, utils/anlas.py),
// which reverse-engineered it from NovelAI's web UI. It's an estimate, not a bill.
// Works in the browser (window.NaiAnlas) and in Node (require).
(function (root) {
  'use strict';

  const AREA_COEFFICIENT = 2.951823174884865e-6;
  const STEP_AREA_COEFFICIENT = 5.753298233447344e-7;
  const MEDIUM_STEP_COST_FACTOR = 1 / 1.06521739;
  const MIN_PER_IMAGE = 2;
  const MAX_PER_IMAGE = 140;
  const OPUS_FREE_MAX_PIXELS = 1048576; // 1024 x 1024
  const OPUS_FREE_MAX_STEPS = 28;
  const REFERENCE_ANLAS = 5; // per reference image, per generated image (charged even when the image itself is free)

  // Models the formula is known to match. Others still get the same formula, marked approximate.
  const KNOWN = /^nai-diffusion-(3|furry-3|4-full|4-curated-preview|4-5-full|4-5-curated|5-full|5-full-medium|5-curated)(-inpainting)?$/;
  const MEDIUM = /^nai-diffusion-5-full-medium(-inpainting)?$/;

  // Same clamping/rounding as lib/payload.js, so the estimate matches what is actually sent.
  const clamp = (v, lo, hi, def) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.min(hi, Math.max(lo, n));
  };
  const roundTo64 = (v) => Math.max(64, Math.round(v / 64) * 64);

  /**
   * @param {object} o
   * @param {string} o.model
   * @param {number} o.width
   * @param {number} o.height
   * @param {number} o.steps
   * @param {number} o.nSamples
   * @param {boolean} [o.img2img]  true when a base image is set
   * @param {number} [o.strength]  img2img strength (0.01–0.99)
   * @param {boolean} [o.opus]     active Opus subscription
   * @param {Array}   [o.freeLimits] NovelAI's free brackets [{resolution, maxPrompts}] (from the balance check)
   * @param {object}  [o.usage]      Opus allowance {percent, isNegative} (from the balance check)
   * @param {number}  [o.references] number of Precise Reference images
   */
  function estimateAnlas(o = {}) {
    const model = String(o.model || 'nai-diffusion-5-full');
    const width = roundTo64(clamp(o.width, 64, 2048, 832));
    const height = roundTo64(clamp(o.height, 64, 2048, 1216));
    const steps = Math.round(clamp(o.steps, 1, 50, 28));
    const nSamples = Math.round(clamp(o.nSamples, 1, 4, 1));
    const strength = o.img2img ? clamp(o.strength, 0.01, 0.99, 0.7) : 1;

    const area = width * height;
    const stepFactor = MEDIUM.test(model) ? MEDIUM_STEP_COST_FACTOR : 1;
    const base = Math.ceil(AREA_COEFFICIENT * area + STEP_AREA_COEFFICIENT * area * steps * stepFactor);
    const perImage = Math.max(Math.ceil(base * strength), MIN_PER_IMAGE);

    // Opus free images: no base image, at most 28 steps, and a small enough size.
    // NovelAI reports the size brackets; without them assume 1 free image up to 1024x1024.
    let freePerRequest = 0;
    if (Boolean(o.opus) && !o.img2img && steps <= OPUS_FREE_MAX_STEPS) {
      const limits = Array.isArray(o.freeLimits) && o.freeLimits.length
        ? o.freeLimits
        : [{ resolution: OPUS_FREE_MAX_PIXELS, maxPrompts: 1 }];
      const bracket = limits.filter((l) => area <= l.resolution).sort((a, b) => a.resolution - b.resolution)[0];
      freePerRequest = bracket ? Math.max(0, bracket.maxPrompts) : 0;
    }
    // V5 (and newer) free images come out of a refilling allowance; when it's used up they cost Anlas.
    const limited = /^nai-diffusion-(5|[6-9])/.test(model);
    const allowanceUsedUp = limited && Boolean(o.usage && (o.usage.isNegative || o.usage.percent <= 0));
    if (allowanceUsedUp) freePerRequest = 0;
    const free = Math.min(freePerRequest, nSamples);
    const opusFree = free > 0;
    const billable = nSamples - free;

    const references = Math.max(0, Math.round(Number(o.references) || 0));
    const referenceAnlas = references * REFERENCE_ANLAS * nSamples;

    return {
      total: perImage * billable + referenceAnlas,
      imageAnlas: perImage * billable,
      referenceAnlas,
      perImage,
      nSamples,
      billable,
      opusFree,
      free,
      allowanceUsedUp,
      usesAllowance: opusFree && limited,
      width,
      height,
      steps,
      approximate: !KNOWN.test(model),
      overCap: perImage > MAX_PER_IMAGE,
    };
  }

  const api = { estimateAnlas, OPUS_FREE_MAX_PIXELS, OPUS_FREE_MAX_STEPS };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NaiAnlas = api;
})(typeof window !== 'undefined' ? window : globalThis);
