// Tag autocomplete for prompt boxes, like the suggestions on novelai.net.
// Works on any <textarea data-suggest> (including character boxes added later).
(function () {
  'use strict';

  const MIN_CHARS = 2;
  const DEBOUNCE_MS = 140;
  const MAX_SHOWN = 20;

  let opts = { enabled: () => true, headers: () => ({}), model: () => '', danbooru: () => true };
  let box; // dropdown element
  let target = null; // textarea being completed
  let frag = null; // { start, end, query }
  let items = [];
  let active = -1;
  let timer = 0;
  let seq = 0;

  // ---- find the tag under the caret ----
  // Tags are separated by commas, newlines and "|". Leading weight syntax ({ [ ( or "1.2::") is kept.
  function fragmentAt(ta) {
    const pos = ta.selectionStart;
    if (pos !== ta.selectionEnd) return null;
    const v = ta.value;
    let start = pos;
    while (start > 0 && !/[,\n|]/.test(v[start - 1])) start--;
    let end = pos;
    while (end < v.length && !/[,\n|]/.test(v[end])) end++;
    // skip leading spaces and emphasis / weight prefixes
    const head = v.slice(start, pos);
    const m = head.match(/^\s*(?:-?\d+(?:\.\d+)?::)?[\s{[(]*/);
    start += m ? m[0].length : 0;
    // don't eat closing brackets / weight end after the word
    const tail = v.slice(pos, end);
    const t = tail.match(/^[^}\])]*?(?=\s*(?:[}\])]|::|$))/);
    end = pos + (t ? t[0].length : 0);
    const query = v.slice(start, pos).trim();
    if (query.length < MIN_CHARS || /::/.test(query)) return null;
    return { start, end, query };
  }

  // ---- caret position (mirror-div technique) ----
  const MIRROR_PROPS = ['boxSizing', 'width', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
    'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch',
    'fontSize', 'lineHeight', 'fontFamily', 'textAlign', 'textTransform', 'textIndent', 'letterSpacing', 'wordSpacing', 'tabSize'];
  function caretPoint(ta, index) {
    const cs = getComputedStyle(ta);
    const div = document.createElement('div');
    MIRROR_PROPS.forEach((p) => { div.style[p] = cs[p]; });
    Object.assign(div.style, { position: 'absolute', visibility: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'break-word', top: '0', left: '-9999px' });
    div.textContent = ta.value.slice(0, index);
    const span = document.createElement('span');
    span.textContent = ta.value.slice(index) || '.';
    div.appendChild(span);
    document.body.appendChild(div);
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.3;
    const pt = { x: span.offsetLeft - ta.scrollLeft, y: span.offsetTop - ta.scrollTop + lh };
    div.remove();
    return pt;
  }

  // ---- dropdown ----
  function ensureBox() {
    if (box) return box;
    box = document.createElement('ul');
    box.className = 'suggest-box hidden';
    box.setAttribute('role', 'listbox');
    box.addEventListener('mousedown', (e) => {
      const li = e.target.closest('li[data-i]');
      if (!li) return;
      e.preventDefault(); // keep focus in the textarea
      accept(Number(li.dataset.i));
    });
    box.addEventListener('mousemove', (e) => {
      const li = e.target.closest('li[data-i]');
      if (li && Number(li.dataset.i) !== active) { active = Number(li.dataset.i); paint(); }
    });
    document.body.appendChild(box);
    return box;
  }
  function fmtCount(t) {
    const n = t.count;
    if (t.source !== 'danbooru' && n >= 10000) return '10k+'; // NovelAI caps its counts at 10000
    if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (n >= 1000) return (n / 1000).toFixed(n >= 1e5 ? 0 : 1).replace(/\.0$/, '') + 'k';
    return String(n);
  }
  function level(c) {
    return c >= 0.66 ? 'hi' : c >= 0.33 ? 'mid' : 'lo';
  }
  function paint() {
    box.innerHTML = '';
    items.forEach((t, i) => {
      const li = document.createElement('li');
      li.dataset.i = i;
      li.setAttribute('role', 'option');
      li.className = i === active ? 'active' : '';
      li.setAttribute('aria-selected', i === active ? 'true' : 'false');
      const dot = document.createElement('span');
      dot.className = 'sg-dot ' + (t.source === 'danbooru' ? 'db' : level(t.confidence));
      if (t.source === 'danbooru') { dot.textContent = 'D'; dot.title = 'From Danbooru (NovelAI didn\'t suggest this one)'; }
      const name = document.createElement('span');
      name.className = 'sg-tag';
      name.textContent = t.tag;
      if (t.alias) { // Danbooru's name for what was typed
        const al = document.createElement('span');
        al.className = 'sg-alias';
        al.textContent = ` ← ${t.alias}`;
        name.appendChild(al);
      }
      const count = document.createElement('span');
      count.className = 'sg-count';
      count.textContent = fmtCount(t);
      li.append(dot, name);
      if (t.kind) {
        const kind = document.createElement('span');
        kind.className = 'sg-kind';
        kind.textContent = t.kind;
        li.append(kind);
      }
      li.append(count);
      box.appendChild(li);
    });
  }
  function place() {
    const r = target.getBoundingClientRect();
    const p = caretPoint(target, frag.start);
    const width = Math.min(320, r.width);
    let left = r.left + Math.min(Math.max(p.x, 0), r.width - width) + window.scrollX;
    let top = r.top + Math.min(Math.max(p.y, 0), r.height) + 2 + window.scrollY;
    box.style.width = width + 'px';
    box.style.left = left + 'px';
    box.style.top = top + 'px';
    // flip above if it would run off the bottom of the window
    const h = box.offsetHeight;
    if (r.top + p.y + h + 8 > window.innerHeight && r.top + p.y - h > 0) {
      box.style.top = r.top + p.y - h - 22 + window.scrollY + 'px';
    }
  }
  function show(list) {
    ensureBox();
    items = list.slice(0, MAX_SHOWN);
    if (!items.length) return hide();
    active = 0;
    paint();
    box.classList.remove('hidden');
    place();
  }
  function hide() {
    if (box) box.classList.add('hidden');
    items = [];
    active = -1;
  }
  const isOpen = () => box && !box.classList.contains('hidden') && items.length > 0;

  function accept(i) {
    const t = items[i];
    if (!t || !target || !frag) return;
    const ta = target;
    const v = ta.value;
    // Add ", " unless the next real character already separates the tag.
    const after = v.slice(frag.end);
    const needsSep = !/^\s*[,\n|}\])]/.test(after) && !/^\s*::/.test(after);
    const insert = t.tag + (needsSep ? ', ' : '');
    ta.focus();
    ta.setSelectionRange(frag.start, frag.end);
    // execCommand keeps the browser's undo history (Ctrl+Z works); fall back to setRangeText.
    if (!document.execCommand || !document.execCommand('insertText', false, insert)) {
      ta.setRangeText(insert, frag.start, frag.end, 'end');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
    hide();
  }

  // ---- fetching ----
  function request(ta) {
    clearTimeout(timer);
    const f = opts.enabled() ? fragmentAt(ta) : null;
    if (!f) { hide(); return; }
    timer = setTimeout(async () => {
      const my = ++seq;
      try {
        const u = `/api/suggest-tags?model=${encodeURIComponent(opts.model())}&prompt=${encodeURIComponent(f.query)}${opts.danbooru() ? '' : '&danbooru=0'}`;
        const r = await fetch(u, { headers: opts.headers() });
        if (!r.ok) { if (my === seq) hide(); return; }
        const j = await r.json();
        if (my !== seq || document.activeElement !== ta) return; // stale
        const now = fragmentAt(ta);
        if (!now || now.start !== f.start) return;
        target = ta;
        frag = now;
        // the NovelAI service already ranks them; drop an exact match of what's typed if it's the only one
        const list = (j.tags || []).filter((t) => !(j.tags.length === 1 && t.tag === now.query));
        show(list);
      } catch {
        if (my === seq) hide();
      }
    }, DEBOUNCE_MS);
  }

  function onKeydown(e) {
    if (!isOpen() || e.target !== target) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return; // Ctrl+Enter still generates
    if (e.key === 'ArrowDown') { active = (active + 1) % items.length; paint(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { active = (active - 1 + items.length) % items.length; paint(); e.preventDefault(); }
    else if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); accept(active < 0 ? 0 : active); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); hide(); }
  }

  function attach(root, options) {
    opts = Object.assign(opts, options);
    root.addEventListener('input', (e) => {
      if (e.target.matches && e.target.matches('textarea[data-suggest]')) { target = e.target; request(e.target); }
    });
    root.addEventListener('keydown', onKeydown, true);
    root.addEventListener('focusout', (e) => { if (e.target === target) setTimeout(() => { if (document.activeElement !== target) hide(); }, 120); });
    root.addEventListener('click', (e) => { if (e.target === target && isOpen()) request(target); });
    window.addEventListener('resize', () => { if (isOpen()) place(); });
    document.addEventListener('scroll', () => { if (isOpen()) place(); }, true);
  }

  window.NaiSuggest = { attach, hide, _fragmentAt: fragmentAt };
})();
