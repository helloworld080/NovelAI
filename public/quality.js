// Quality tags NovelAI adds to the end of the prompt, per model.
// Verbatim from https://docs.novelai.net/en/image/qualitytags (Nov 2026).
// The app adds them itself (like novelai.net now does) and tells NovelAI not to add its own.
// Works in the browser (window.NaiQuality) and in Node (require).
(function (root) {
  'use strict';

  const V5 = {
    standard: ', very aesthetic, masterpiece, no text',
    light: ', very aesthetic, amazing quality, no text',
  };
  // Older models have a single set (shown as "On").
  const SINGLE = [
    [/^nai-diffusion-4-5-full/, ', location, very aesthetic, masterpiece, no text'],
    [/^nai-diffusion-4-5-curated/, ', location, masterpiece, no text, -0.8::feet::, rating:general'],
    [/^nai-diffusion-4-full/, ', no text, best quality, very aesthetic, absurdres'],
    [/^nai-diffusion-4-curated/, ', rating:general, amazing quality, very aesthetic, absurdres'],
    [/^nai-diffusion-furry-3/, ', {best quality}, {amazing quality}'],
    [/^nai-diffusion-3/, ', best quality, amazing quality, very aesthetic, absurdres'],
  ];

  const isV5 = (model) => /^nai-diffusion-5(-|$)/.test(String(model || ''));

  // Undesired Content presets, written out the way novelai.net sends them (NovelAI no longer expands
  // a preset number itself). Copied from the metadata of images made on novelai.net. Presets not
  // listed here aren't known word for word yet.
  const UC_IDS = ['heavy', 'light', 'furry', 'human', 'none']; // matches the UC preset menu (0-4)
  const UC_TEXT = {
    'nai-diffusion-5-full': {
      heavy: 'nsfw, lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, negative space, blank page',
      light: 'nsfw, lowres, bad hands, bad anatomy, artistic error, sepia, white haze, worst quality, very displeasing, jpeg artifacts, 0::ai-generated::',
      furry: 'nsfw, {worst quality}, distracting watermark, unfinished, bad quality, {widescreen}, upscale, {sequence}, {{grandfathered content}}, blurred foreground, chromatic aberration, sketch, everyone, [sketch background], simple, [flat colors], ych (character), outline, multiple scenes, [[horror (theme)]], comic',
      human: 'nsfw, lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, negative space, blank page, @_@, mismatched pupils, glowing eyes, bad anatomy',
    },
  };
  const ucId = (preset) => (typeof preset === 'number' ? UC_IDS[preset] : preset) || 'heavy';
  /** Preset text for this model, '' for None, or null when it isn't known yet. */
  function ucPresetText(model, preset) {
    const id = ucId(preset);
    if (id === 'none') return '';
    const base = String(model || '').replace(/-inpainting$/, '');
    const text = UC_TEXT[base] && UC_TEXT[base][id];
    return typeof text === 'string' ? text : null;
  }
  /** Preset first, then whatever the person typed. */
  function combineUc(presetText, typed) {
    const t = String(typed || '').trim();
    if (!presetText) return t;
    return t ? `${presetText}, ${t}` : presetText;
  }

  /** Presets the UI should offer for this model, first one is the default. */
  function presetsFor(model) {
    if (isV5(model)) return [
      { id: 'standard', label: 'Standard' },
      { id: 'light', label: 'Light' },
      { id: 'off', label: 'Off' },
    ];
    if (SINGLE.some(([re]) => re.test(model))) return [
      { id: 'standard', label: 'On' },
      { id: 'off', label: 'Off' },
    ];
    return [{ id: 'off', label: 'None for this model' }];
  }

  /** The text appended to the prompt ('' for none). 'light' falls back to the model's only set. */
  function qualitySuffix(model, preset) {
    if (preset === 'off' || preset === false) return '';
    if (isV5(model)) return V5[preset] || V5.standard;
    const hit = SINGLE.find(([re]) => re.test(model));
    return hit ? hit[1] : '';
  }

  /** Accepts the old on/off switch too: true -> standard, false -> off. */
  function normalizePreset(o) {
    if (typeof o.qualityPreset === 'string' && ['standard', 'light', 'off'].includes(o.qualityPreset)) return o.qualityPreset;
    if (o.qualityToggle === false) return 'off';
    return 'standard';
  }

  const api = { presetsFor, qualitySuffix, normalizePreset, isV5, ucPresetText, combineUc, UC_IDS };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NaiQuality = api;
})(typeof window !== 'undefined' ? window : globalThis);
