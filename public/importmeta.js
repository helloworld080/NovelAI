// Read the generation settings NovelAI stores inside its PNGs and turn them into NAI Studio settings.
// NovelAI writes a "Comment" text chunk with the full request as JSON, plus "Source" (model name).
// Works in the browser (window.NaiImport) and in Node (require).
(function (root) {
  'use strict';

  const Q = typeof module === 'object' && module.exports ? require('./quality') : root.NaiQuality;

  /** Text chunks (tEXt / iTXt, uncompressed) from PNG bytes. */
  function pngText(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (u8.length < 8 || sig.some((b, i) => u8[i] !== b)) throw new Error('Not a PNG image');
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const latin1 = (a) => Array.from(a, (c) => String.fromCharCode(c)).join('');
    const utf8 = (a) => new TextDecoder('utf-8').decode(a);
    const out = {};
    let pos = 8;
    while (pos + 8 <= u8.length) {
      const len = dv.getUint32(pos);
      const type = latin1(u8.subarray(pos + 4, pos + 8));
      const body = u8.subarray(pos + 8, pos + 8 + len);
      pos += 12 + len;
      if (type === 'tEXt') {
        const z = body.indexOf(0);
        // NovelAI writes UTF-8 even in tEXt
        out[latin1(body.subarray(0, z))] = utf8(body.subarray(z + 1));
      } else if (type === 'iTXt') {
        const z = body.indexOf(0);
        const key = latin1(body.subarray(0, z));
        if (body[z + 1] === 0) { // not compressed
          let p = z + 3;
          p = body.indexOf(0, p) + 1; // language tag
          p = body.indexOf(0, p) + 1; // translated keyword
          out[key] = utf8(body.subarray(p));
        }
      } else if (type === 'IEND') break;
    }
    return out;
  }

  const KNOWN_MODELS = ['nai-diffusion-5-full', 'nai-diffusion-5-curated', 'nai-diffusion-4-5-full', 'nai-diffusion-4-5-curated',
    'nai-diffusion-4-full', 'nai-diffusion-4-curated-preview', 'nai-diffusion-3', 'nai-diffusion-furry-3'];
  // Model hashes seen in NovelAI's "Source" field.
  const SOURCE_HASHES = { '0ADF9AB7': 'nai-diffusion-5-full' };

  /** Best guess at the model id from NovelAI's "Source" text, e.g. "NovelAI Diffusion V5 0ADF9AB7". */
  function modelFromSource(source, currentModel) {
    const s = String(source || '');
    const hash = (s.match(/\b([0-9A-F]{8})\b/) || [])[1];
    if (hash && SOURCE_HASHES[hash]) return { model: SOURCE_HASHES[hash], sure: true };
    const fam = /V5\b/.test(s) ? 'nai-diffusion-5' : /V4\.5/.test(s) ? 'nai-diffusion-4-5' : /V4\b/.test(s) ? 'nai-diffusion-4'
      : /Furry V3/i.test(s) ? 'nai-diffusion-furry-3' : /V3\b/.test(s) ? 'nai-diffusion-3' : null;
    if (!fam) return { model: currentModel, sure: false };
    if (currentModel && currentModel.startsWith(fam + '-')) return { model: currentModel, sure: false };
    const pick = KNOWN_MODELS.find((m) => m === fam || m.startsWith(fam + '-full') || m === fam + '-curated-preview');
    return { model: pick || currentModel, sure: false };
  }

  /**
   * Turn NovelAI's metadata into NAI Studio settings.
   * Returns { params, notes } where params fits the app's applyParams().
   */
  function settingsFromNovelAI(text, currentModel) {
    if (!text.Comment) throw new Error("No NovelAI settings in this image. Use the original download, not a screenshot or an edited copy.");
    let c;
    try { c = JSON.parse(text.Comment); } catch { throw new Error("This image's settings couldn't be read"); }
    const notes = [];
    const { model, sure } = modelFromSource(text.Source, currentModel);
    if (!sure) notes.push(`Model guessed as ${model}. Check the Model menu.`);

    // Prompt: strip the quality tags NovelAI appended, and pick the matching preset.
    let prompt = String((c.v4_prompt && c.v4_prompt.caption && c.v4_prompt.caption.base_caption) ?? c.prompt ?? '');
    let qualityPreset = 'off';
    for (const preset of ['standard', 'light']) {
      const suffix = Q.qualitySuffix(model, preset);
      if (suffix && prompt.endsWith(suffix)) { prompt = prompt.slice(0, -suffix.length); qualityPreset = preset; break; }
    }

    // Undesired content: strip a known preset from the front.
    let negative = String((c.v4_negative_prompt && c.v4_negative_prompt.caption && c.v4_negative_prompt.caption.base_caption) ?? c.uc ?? '');
    let ucPreset = 4; // None: everything goes in the box as-is
    // Longest preset first: Human Focus is Heavy plus a few tags, so Heavy would match it too.
    const presets = [0, 1, 2, 3].map((i) => [i, Q.ucPresetText(model, i)]).filter(([, t]) => t)
      .sort((a, b) => b[1].length - a[1].length);
    for (const [i, t] of presets) {
      if (negative === t) { negative = ''; ucPreset = i; break; }
      if (negative.startsWith(t + ', ')) { negative = negative.slice(t.length + 2); ucPreset = i; break; }
    }

    const posChars = (c.v4_prompt && c.v4_prompt.caption && c.v4_prompt.caption.char_captions) || [];
    const negChars = (c.v4_negative_prompt && c.v4_negative_prompt.caption && c.v4_negative_prompt.caption.char_captions) || [];
    const characters = posChars.map((ch, i) => {
      const center = (ch.centers && ch.centers[0]) || { x: 0.5, y: 0.5 };
      return { prompt: String(ch.char_caption || ''), uc: String((negChars[i] && negChars[i].char_caption) || ''), x: center.x, y: center.y, enabled: true };
    });

    const refCount = Array.isArray(c.director_reference_descriptions) ? c.director_reference_descriptions.length : 0;
    if (refCount) notes.push(`It used ${refCount} Precise Reference image${refCount > 1 ? 's' : ''}; images aren't stored in the file, so add them again.`);
    if (c.request_type && c.request_type !== 'PromptGenerateRequest') notes.push('It was made from a base image (image to image or inpainting); that image isn\'t stored in the file.');

    const params = {
      model,
      prompt,
      negative,
      qualityPreset,
      ucPreset,
      steps: c.steps,
      scale: c.scale,
      cfgRescale: c.cfg_rescale ?? 0,
      sampler: c.sampler,
      noiseSchedule: c.noise_schedule,
      seed: c.seed,
      width: c.width,
      height: c.height,
      nSamples: c.n_samples || 1,
      variety: c.skip_cfg_above_sigma != null,
      useCoords: Boolean(c.v4_prompt && c.v4_prompt.use_coords),
      characters,
    };
    return { params, notes };
  }

  const api = { pngText, settingsFromNovelAI, modelFromSource };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NaiImport = api;
})(typeof window !== 'undefined' ? window : globalThis);
