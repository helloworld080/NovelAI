// Turn a Danbooru post's tags into a sectioned NovelAI prompt:
// character (who, look, clothes, body, expression/pose), then setting, lighting, style, artist, rating.
// Danbooru only splits tags into artist / character / copyright / general / meta, so general tags
// are sorted into sections with keyword rules. Works in the browser (window.NaiDanbooru) and Node.
(function (root) {
  'use strict';

  const pretty = (t) => String(t).replace(/_/g, ' ').trim();

  // Tags that describe the post or file rather than the picture, or would put text in the image.
  const DROP = [
    /commentary/, /translat/, /^artist name$/, /^signature$/, /watermark/, /username$/, /logo$/, /^web address$/,
    /^dated$/, /^copyright name$/, /^character name$/, /^bad (id|pixiv id|twitter id|link)$/, /request$/,
    /^(highres|absurdres|lowres|incredibly absurdres)$/, /^md5 mismatch$/, /^(resized|upscaled|downscaled)$/,
    /^third-party (edit|source)$/, /^duplicate$/, /^tagme$/, /^check /, /^(paid reward|revision|variant set)/,
    /^(video|animated|sound|audio|has audio|looped animation)$/, /^(image sample|official art|game cg|scan)$/,
  ];
  const keepMeta = (t) => /\(medium\)$/.test(t) || /^(3d|realistic|photorealistic|sketch|monochrome|greyscale|lineart|pixel art|chibi)$/.test(t);

  // First matching section wins, so the order matters.
  const RULES = [
    ['who', /^(\d+\+?|multiple|no) ?(girl|girls|boy|boys|other|others)$/],
    ['who', /^(solo|solo focus)$/],
    ['style', /\(medium\)$|\(style\)$|^(3d|realistic|photorealistic|sketch|monochrome|greyscale|lineart|pixel art|chibi|cel shading|anime coloring|painterly|watercolor|oekaki|traditional media|digital media|flat color|limited palette|partially colored|spot color|retro artstyle|faux traditional media|blender|koikatsu|source filmmaker|mmd)\b/],
    // expression, pose and framing before looks/body, so "half-closed eyes" and "looking back" land here
    ['pose', /\b(smile|smiling|grin|smirk|open mouth|closed mouth|parted lips|tongue|blush|blushing|expression|crying|tears|teary|frown|pout|angry|sad|happy|surprised|embarrassed|nervous|seductive|ahegao|closed eyes|eyes closed|half-closed eyes|wink|one eye closed|v|peace sign|selfie|taking picture|from below|from above|from behind|from side|pov|full body|upper body|lower body|cowboy shot|portrait|close-up|dutch angle|wide shot|foreshortening|fisheye|perspective|focus)\b/],
    ['pose', /^(on|against|in|under|over|between|holding|carrying|hugging|grabbing|touching|pointing|reaching|presenting|spread|lying|sitting|standing|kneeling|squatting|crouching|leaning|bent|bending|arching|stretching|walking|running|jumping|dancing|looking|facing|turning|hand|hands|arm|arms|leg|legs|knee|knees|finger|fingers|head|own hands)\b/],
    ['body', /\b(breast|breasts|nipple|nipples|areola|areolae|cleavage|underboob|sideboob|pussy|clitoris|clitoral|labia|vulva|anus|ass|butt|penis|testicles|erection|pubic hair|nude|uncensored|censored|cum|sex|vaginal|anal|oral|fellatio|paizuri|masturbation|fingering|cameltoe|navel|stomach|belly|thighs|thigh gap|hips|waist|armpits|collarbone|back|shoulders|feet|foot|toes|soles|barefoot|legs|skindentation|sweat|wet)\b/],
    ['look', /\b(hair|bangs|ponytail|twintails|braid|braids|bun|sidelocks|ahoge|eyes|eyelashes|eyebrows|eyeliner|eyeshadow|heterochromia|pupils|skin|skinned|tan|tanlines|freckles|mole|makeup|lipstick|lips|nail|nails|toenail|toenails|nail polish|fang|fangs|teeth|ears|tail|horns|wings|halo|facial mark|tattoo|scar|whiskers|muscular|abs|elf|mature female|mature male|curvy|plump|petite)\b/],
    ['clothes', /\b(wear|clothes|clothing|dress|skirt|shirt|blouse|jacket|coat|labcoat|hoodie|sweater|cardigan|vest|kimono|yukata|uniform|serafuku|bikini|swimsuit|bra|panties|underwear|lingerie|thong|leotard|bodysuit|thighhighs|pantyhose|stockings|socks|kneehighs|legwear|shoes|boots|heels|sandals|gloves|sleeves|sleeveless|hat|cap|hood|beret|helmet|mask|scarf|necktie|tie|bowtie|ribbon|bow|belt|strap|straps|garter|apron|armor|collar|choker|jewelry|earrings|necklace|bracelet|ring|glasses|eyewear|sunglasses|goggles|headwear|hairband|headband|hair ornament|tiara|crown|veil|cape|cloak|shorts|pants|jeans|leggings|bloomers|buruma|corset|harness|bandages|id card|name tag|lanyard|no shoes|lift|pulled|unbuttoned|undressing|open clothes|clothes down|naked)\b/],
    ['light', /\b(light|lighting|lights|sunlight|moonlight|backlighting|sunbeam|light rays|rim light|shadow|shade|dappled|lens flare|light particles|glow|glowing|spotlight|candlelight|dim|dark|night|sunset|sunrise|twilight|dusk|golden hour|evening|bloom|chromatic aberration|reflection|silhouette)\b/],
    ['setting', /\b(indoors|outdoors|room|bedroom|bathroom|kitchen|classroom|office|hallway|wall|walls|floor|window|door|bed|couch|sofa|chair|table|desk|plant|plants|tree|trees|flower|flowers|grass|sky|cloud|clouds|city|street|road|beach|ocean|sea|water|pool|river|lake|forest|park|garden|building|house|background|scenery|curtains|pillow|cushion|wooden|tatami|shrine|temple|onsen|bath|shower|stairs|rooftop|field|snow|rain|mountain|cityscape|landscape)\b/],
  ];

  function sectionOf(tag) {
    for (const [section, re] of RULES) if (re.test(tag)) return section;
    return 'other';
  }

  const RATING = { g: 'general', s: 'sensitive', q: 'questionable', e: 'explicit' };

  /**
   * post: { general, character, copyright, artist, meta: string[] (Danbooru names), rating: 'g'|'s'|'q'|'e' }
   * Returns { prompt, dropped, sections }.
   */
  function formatPost(post) {
    const sections = { who: [], look: [], clothes: [], body: [], pose: [], other: [], setting: [], light: [], style: [] };
    const dropped = [];
    const general = (post.general || []).map(pretty);
    const meta = (post.meta || []).map(pretty);

    for (const t of general) {
      if (DROP.some((re) => re.test(t))) { dropped.push(t); continue; }
      sections[sectionOf(t)].push(t);
    }
    for (const t of meta) {
      if (keepMeta(t)) sections.style.push(t);
      else dropped.push(t);
    }
    // "who" leads with the count (1girl...), then the character and series names.
    const counts = sections.who;
    sections.who = [...counts, ...(post.character || []).map(pretty), ...(post.copyright || []).map(pretty)];

    const line = (arr) => (arr.length ? `${arr.join(', ')},` : '');
    const blocks = [
      line(sections.who), line(sections.look), line(sections.clothes), line(sections.body),
      line(sections.pose), line(sections.other), line(sections.setting), line(sections.light),
      sections.style.join(', '),
      (post.artist || []).map((a) => `artist:${pretty(a)}`).join(', '),
      RATING[post.rating] ? `rating:${RATING[post.rating]}` : '',
    ].filter(Boolean);
    return { prompt: blocks.join('\n\n'), dropped, sections, ...splitCharacters(post, sections, line) };
  }

  /**
   * NovelAI character boxes (V4.5 / V5): the main prompt keeps the scene, each box describes one person.
   * One character: their name, looks, clothes, body and pose go in Character 1 (starting with girl/boy).
   * Several: Danbooru doesn't say which tag belongs to whom, so each box gets just the name and the
   * descriptive tags stay in the main prompt.
   */
  function splitCharacters(post, sections, line) {
    const names = (post.character || []).map(pretty);
    const series = (post.copyright || []).map(pretty);
    const counts = sections.who.filter((t) => !names.includes(t) && !series.includes(t));
    const people = counts.reduce((n, t) => {
      const m = t.match(/^(\d+)\+?(girl|boy|other)s?$/);
      return n + (m ? Number(m[1]) : 0);
    }, 0);
    const tail = [
      line(sections.setting), line(sections.light), sections.style.join(', '),
      (post.artist || []).map((a) => `artist:${pretty(a)}`).join(', '),
      RATING[post.rating] ? `rating:${RATING[post.rating]}` : '',
    ];
    const describe = [line(sections.look), line(sections.clothes), line(sections.body), line(sections.pose), line(sections.other)];

    if (names.length <= 1 && people <= 1) {
      const kind = counts.some((t) => /boy/.test(t)) ? 'boy' : counts.some((t) => /other/.test(t)) ? 'other' : 'girl';
      const first = [kind, ...names].join(', ') + ',';
      const box = [first, ...describe].filter(Boolean).join('\n\n').replace(/,$/, '');
      return {
        base: [line([...counts, ...series]), ...tail].filter(Boolean).join('\n\n'),
        characters: [{ prompt: box }],
        split: 'single',
      };
    }
    return {
      base: [line([...counts, ...series]), ...describe, ...tail].filter(Boolean).join('\n\n'),
      characters: names.map((n) => ({ prompt: n })),
      split: 'multiple',
    };
  }

  /** Post id from a Danbooru link (any *.donmai.us address) or a bare number. */
  function postIdFrom(input) {
    const s = String(input || '').trim();
    if (/^\d+$/.test(s)) return s;
    const m = s.match(/donmai\.us\/posts\/(\d+)/i) || s.match(/[?&]id=(\d+)/);
    return m ? m[1] : null;
  }

  const api = { formatPost, postIdFrom, sectionOf };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NaiDanbooru = api;
})(typeof window !== 'undefined' ? window : globalThis);
