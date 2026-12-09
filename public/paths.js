'use strict';
// The @ picker: type @ in a note (or the brief) to point Claude at a file or folder. It inserts the full path in
// backticks; the request packet then lists every path the notes mention with what is there.
//   @            shortcuts (project folders, home, recent) and this project's files
//   @word        filters those
//   @/ or @~/    browses the disk, folder by folder
// Uses app.js helpers: $, h, put, S, api, toast.
const Paths = (() => {
  const pop = $('#pathPop');
  const BOXES = '#noteText, #editText, #brief, #newBrief';
  const P = { box: null, at: -1, q: '', items: [], i: 0, where: '', seq: 0, cache: new Map() };
  const HOME = () => ((S.p && /^\/Users\/[^/]+/.exec(S.p.dir)) || ['~'])[0];
  const tilde = (p) => (HOME() !== '~' && p.startsWith(HOME()) ? '~' + p.slice(HOME().length) : p);
  const recent = () => { try { return JSON.parse(localStorage.getItem('dailies.paths') || '[]'); } catch { return []; } };
  const base = (p) => p.replace(/\/+$/, '').split('/').pop() || '/';

  // The @token the caret is in, if any: "@" at the start or after a space, running up to the caret.
  function token(box) {
    if (box.selectionStart !== box.selectionEnd) return null;
    const before = box.value.slice(0, box.selectionStart);
    const m = /(^|\s)@((?:[~/][^\n`]*)|[^\s@`]*)$/.exec(before);
    return m ? { at: before.length - m[2].length - 1, q: m[2] } : null;
  }
  async function list(dir) {
    if (!P.cache.has(dir)) P.cache.set(dir, api('GET', `/api/browse?path=${encodeURIComponent(dir)}`).catch((e) => { P.cache.delete(dir); throw e; }));
    return P.cache.get(dir);
  }
  function shortcuts() {
    const out = [];
    if (S.p) {
      out.push({ name: 'Project folder', path: S.p.dir, dir: true }, { name: 'Project media', path: `${S.p.dir}/assets`, dir: true });
      if (S.p.exportDir) out.push({ name: 'Exports folder', path: S.p.exportDir, dir: true });
    }
    out.push({ name: 'Home', path: HOME(), dir: true });
    for (const r of recent()) out.push({ name: base(r.path), path: r.path, dir: r.dir, sub: `recent · ${tilde(r.path)}` });
    return out;
  }
  async function update() {
    const box = P.box, tk = box && token(box);
    if (!tk) return close();
    P.at = tk.at; P.q = tk.q;
    const seq = ++P.seq, q = tk.q;
    let items, where;
    if (/^[~/]/.test(q)) {
      const cut = q.lastIndexOf('/'), dir = q === '~' ? '~' : q.slice(0, cut + 1) || '/', find = q === '~' ? '' : q.slice(cut + 1).toLowerCase();
      let res;
      try { res = await list(dir); } catch (e) { if (seq !== P.seq) return; if (/\s$/.test(q)) return close(); return show([], e.message); }
      if (seq !== P.seq) return;
      const hit = res.entries.filter((e) => e.name.toLowerCase().includes(find)).sort((a, b) => b.name.toLowerCase().startsWith(find) - a.name.toLowerCase().startsWith(find));
      if (!hit.length && /\s$/.test(q)) return close(); // he typed on past the path
      items = hit.slice(0, 200).map((e) => ({ name: e.name, path: `${res.path === '/' ? '' : res.path}/${e.name}`, dir: e.dir }));
      if (!find) items.unshift({ name: `Use this folder: ${base(res.path)}`, path: res.path, dir: true, here: true });
      if (res.parent && !find) items.push({ name: '..', path: res.parent, dir: true, up: true, sub: tilde(res.parent) });
      where = tilde(res.path) + (res.total > 200 && hit.length > 200 ? ` · first 200 of ${hit.length}` : '');
    } else {
      const find = q.toLowerCase();
      const files = S.p ? S.p.assets.map((a) => ({ name: a.name, path: `${S.p.dir}/${a.path}`, dir: false, sub: a.path })) : [];
      const have = new Set();
      items = [...shortcuts(), ...files].filter((x) => !have.has(x.path) && have.add(x.path)).filter((x) => !find || x.name.toLowerCase().includes(find) || (x.sub || '').toLowerCase().includes(find)).slice(0, 200);
      where = find ? 'Project files and shortcuts' : 'Pick a place to start, or type / or ~/ for a path';
    }
    show(items, where);
  }
  function show(items, where) {
    P.items = items; P.i = Math.min(P.i, Math.max(0, items.length - 1)); P.where = where;
    put(pop,
      h('div', { class: 'where', title: where }, h('bdi', {}, where)),
      h('div', { class: 'list' }, items.length ? items.map((it, i) => h('div', { class: `it ${it.dir ? 'folder' : 'file'}${i === P.i ? ' on' : ''}`, 'data-i': i,
        onmousedown: (e) => { e.preventDefault(); if (e.target.tagName === 'BUTTON') return; if (it.dir && !it.here) open(it); else insert(it); },
        onmousemove: () => { if (P.i !== i) { P.i = i; mark(); } } },
        h('span', { class: 'ic' }, it.up ? '↑' : it.dir ? '▸' : '·'), h('span', { class: 'nm' }, it.name), it.sub ? h('span', { class: 'sub' }, it.sub) : null,
        it.dir && !it.here && !it.up ? h('button', { type: 'button', title: 'Put this folder in the note', onmousedown: (e) => { e.preventDefault(); e.stopPropagation(); insert(it); } }, 'Use folder') : null))
        : h('div', { class: 'none' }, /^[~/]/.test(P.q) ? 'Nothing here matches.' : 'No match — type / or ~/ to browse the disk.')),
      h('div', { class: 'keys' }, h('b', {}, '↑↓'), ' move · ', h('b', {}, '↵'), ' insert · ', h('b', {}, 'Tab'), ' open folder · ', h('b', {}, 'esc'), ' close'));
    pop.hidden = false; place(); mark();
  }
  function mark() {
    pop.querySelectorAll('.it').forEach((el, i) => el.classList.toggle('on', i === P.i));
    const el = pop.querySelector('.it.on'); if (el) el.scrollIntoView({ block: 'nearest' });
  }
  function place() {
    const r = P.box.getBoundingClientRect(), w = pop.offsetWidth, hgt = pop.offsetHeight;
    pop.style.left = `${Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w))}px`;
    pop.style.top = `${r.bottom + hgt + 8 <= window.innerHeight ? r.bottom + 4 : Math.max(8, r.top - hgt - 4)}px`;
  }
  function close() { P.seq++; pop.hidden = true; P.items = []; P.i = 0; }
  // Replace the @token with new text, keeping undo in the box working where the browser allows it.
  function replace(text) {
    const box = P.box, end = box.selectionStart;
    box.focus(); box.setSelectionRange(P.at, end);
    if (document.execCommand && document.execCommand('insertText', false, text)) return; // fires its own input event
    box.setRangeText(text, P.at, end, 'end'); box.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function open(it) { P.i = 0; replace(`@${it.path === '/' ? '' : it.path}/`); }
  function insert(it) {
    const box = P.box;
    replace(`\`${it.path}\` `);
    try { localStorage.setItem('dailies.paths', JSON.stringify([{ path: it.path, dir: !!it.dir }, ...recent().filter((r) => r.path !== it.path)].slice(0, 6))); } catch {}
    close(); box.focus();
  }

  document.addEventListener('input', (e) => { if (e.target.matches && e.target.matches(BOXES)) { P.box = e.target; update(); } });
  document.addEventListener('click', (e) => { if (!pop.hidden && !pop.contains(e.target) && e.target !== P.box && e.target.id !== 'pathBtn') close(); });
  document.addEventListener('focusout', (e) => { if (e.target === P.box) setTimeout(() => { if (document.activeElement !== P.box) close(); }, 120); });
  // Capture phase: while the list is open its keys must not reach the page (Esc would clear the note, Enter would save it).
  document.addEventListener('keydown', (e) => {
    if (pop.hidden || e.target !== P.box) return;
    const it = P.items[P.i], k = e.key;
    const eat = () => { e.preventDefault(); e.stopPropagation(); };
    if (k === 'Escape') { eat(); close(); }
    else if (k === 'ArrowDown') { eat(); if (P.items.length) { P.i = (P.i + 1) % P.items.length; mark(); } }
    else if (k === 'ArrowUp') { eat(); if (P.items.length) { P.i = (P.i - 1 + P.items.length) % P.items.length; mark(); } }
    else if (k === 'Enter' && !e.metaKey && !e.ctrlKey && !e.shiftKey && it) { eat(); if (it.up) open(it); else insert(it); }
    else if (k === 'Tab' && it) { eat(); if (it.dir && !it.here) open(it); else insert(it); }
    else if (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'Home' || k === 'End') setTimeout(update, 0);
  }, true);
  window.addEventListener('resize', () => { if (!pop.hidden) place(); });

  // The button does the same as typing @ at the caret.
  $('#pathBtn').onclick = () => {
    const box = $('#noteText'); box.focus();
    const before = box.value.slice(0, box.selectionStart), text = (before && !/\s$/.test(before) ? ' ' : '') + '@';
    if (document.execCommand && document.execCommand('insertText', false, text)) return;
    box.setRangeText(text, box.selectionStart, box.selectionEnd, 'end'); box.dispatchEvent(new Event('input', { bubbles: true }));
  };
  return { close, state: P };
})();
