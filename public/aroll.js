'use strict';
// The A roll pass editor: a ripple timeline of sections (one line of the video each), the takes of the selected
// section underneath, and the cut as text on the right. The edit document and its maths live in aroll-core.js; the
// server (lib/aroll.js) analyses the footage and renders the cut when it is locked.
// Uses the helpers app.js defines: $, h, put, S, api, pUrl, fileUrl, guard, toast.
const Aroll = (() => {
  const C = ArollCore;
  const V = [$('#arV0'), $('#arV1')];
  const A = { id: null, doc: null, fetching: false, sel: null, piece: 0, t: 0, pi: 0, cur: 0, playing: false, pps: 0, cut: { list: [], duration: 0 },
    undo: [], redo: [], dirty: false, saving: null, timer: null, peaks: {}, setup: null, drag: null, shownSel: null };
  const doc = () => A.doc;
  const ready = () => !!A.doc && A.doc.status === 'ready';
  const locked = () => ready() && (!!A.doc.locked || !!A.doc.locking);
  const srcOf = (id) => A.doc.sources.find((s) => s.id === id);
  const visible = () => A.doc.order.map((id) => C.section(A.doc, id)).filter((s) => s && !s.deleted);
  const secPieces = (id) => A.cut.list.filter((p) => p.sec === id);
  const span = (id) => { const ps = secPieces(id); return ps.length ? [ps[0].t0, ps[ps.length - 1].t1] : [0, 0]; };
  const fps = () => (ready() && A.doc.sources[0] ? A.doc.sources[0].fps : 30);
  const penalty = (s) => (s.partial ? 1000 : 0) + s.cutoff * 3 + s.fillers * 2 + s.repeats * 2 + s.pauses;
  const keptDur = (take) => take.keep.reduce((s, [a, b]) => s + (b - a), 0);

  // ---------- loading and saving ----------
  async function fetchDoc() {
    if (A.fetching) return;
    A.fetching = true;
    const id = S.id;
    try {
      const d = await api('GET', pUrl('/aroll'));
      if (id !== S.id) return;
      const was = A.doc && A.doc.status;
      A.doc = d.status === 'none' ? null : d;
      if (ready()) {
        recut();
        if (was !== 'ready') { A.undo = []; A.redo = []; A.t = 0; A.pps = 0; A.sel = (visible()[0] || {}).id || null; A.piece = 0; }
        if (!C.section(A.doc, A.sel) || C.section(A.doc, A.sel).deleted) A.sel = (visible()[0] || {}).id || null;
        for (const s of A.doc.sources) loadPeaks(s);
        if (S.view === 'aroll') seek(Math.min(A.t, A.cut.duration));
      }
    } finally { A.fetching = false; }
    draw();
  }
  function loadPeaks(s) {
    if (A.peaks[s.id]) return;
    A.peaks[s.id] = { perSec: 50, peaks: null };
    fetch(fileUrl(s.peaks)).then((r) => r.json()).then((p) => { A.peaks[s.id] = p; if (ready()) drawTimeline(); }).catch(() => {});
  }
  // Called by app.js whenever the project state was (re)loaded or the view changed.
  function sync() {
    if (A.id !== S.id) { pause(); Object.assign(A, { id: S.id, doc: null, sel: null, undo: [], redo: [], dirty: false, peaks: {}, setup: null, t: 0, pps: 0 }); for (const v of V) { v.removeAttribute('src'); v._url = null; v.load(); } }
    const st = S.p && S.p.aroll;
    if (S.view !== 'aroll') pause();
    const entered = S.view === 'aroll' && !A.viewOn; A.viewOn = S.view === 'aroll';
    if (!st) { A.doc = null; return draw(); }
    if (!A.doc || (A.doc.rev !== st.rev && !A.dirty && !A.saving)) fetchDoc(); else { if (entered && ready()) seek(A.t); draw(); }
  }
  const snapshot = () => JSON.stringify({ pad: A.doc.pad, order: A.doc.order, sections: A.doc.sections.map((s) => ({ id: s.id, pick: s.pick, deleted: s.deleted, takes: s.takes.map((t) => ({ id: t.id, keep: t.keep, manual: t.manual })) })) });
  function restore(json) {
    const snap = JSON.parse(json), takes = new Map();
    for (const s of A.doc.sections) for (const t of s.takes) takes.set(t.id, t);
    A.doc.sections = snap.sections.map((s) => ({ id: s.id, pick: s.pick, deleted: s.deleted, takes: s.takes.map((x) => Object.assign(takes.get(x.id), { keep: x.keep, manual: x.manual })) }));
    A.doc.order = snap.order; A.doc.pad = snap.pad;
  }
  function recut() { A.cut = C.pieces(A.doc); }
  // Every edit goes through here: remember the state before it, apply, re-cut, save.
  function edit(fn, opts = {}) {
    if (!ready() || locked()) return;
    const before = opts.before || snapshot();
    if (fn() === false) return;
    if (snapshot() === before) return;
    A.undo.push(before); if (A.undo.length > 80) A.undo.shift();
    A.redo = [];
    changed(opts);
  }
  function changed(opts = {}) {
    recut();
    if (!C.section(A.doc, A.sel) || C.section(A.doc, A.sel).deleted) { A.sel = (visible()[0] || {}).id || null; A.piece = 0; }
    A.dirty = true; clearTimeout(A.timer); A.timer = setTimeout(flush, 500);
    if (!opts.keepPlayhead) seek(Math.min(A.t, A.cut.duration), A.playing);
    draw();
  }
  function flush() {
    clearTimeout(A.timer);
    if (A.saving) return A.saving;
    if (!A.dirty || !ready()) return Promise.resolve();
    A.dirty = false;
    const body = { rev: A.doc.rev, ...JSON.parse(snapshot()) }, id = S.id;
    A.saving = api('PUT', `/api/projects/${encodeURIComponent(id)}/aroll`, body).then((r) => { if (A.doc && id === S.id) A.doc.rev = r.rev; }, async (e) => {
      toast(e.message); A.dirty = false; A.saving = null; A.undo = []; A.redo = []; await fetchDoc();
    }).finally(() => { A.saving = null; if (A.dirty) flush(); else drawSide(); });
    return A.saving;
  }
  function undo(dir) {
    if (!ready() || locked()) return;
    const from = dir > 0 ? A.redo : A.undo, to = dir > 0 ? A.undo : A.redo;
    if (!from.length) return;
    to.push(snapshot()); restore(from.pop()); changed();
  }

  // ---------- playback: two players, the idle one waits at the start of the next clip so cuts play clean ----------
  function cue(v, p, off) {
    const url = fileUrl(srcOf(p.src).proxy), t = p.a + off;
    v._key = `${p.src}:${p.a}`;
    if (v._url !== url) { v._url = url; v._want = t; v.src = url; v.addEventListener('loadedmetadata', () => { v.currentTime = v._want; }, { once: true }); }
    else if (v.readyState < 1) v._want = t;
    else if (Math.abs(v.currentTime - t) > 0.002) v.currentTime = t;
  }
  function show(i) { A.cur = i; V[i].style.zIndex = 2; V[1 - i].style.zIndex = 1; }
  function standby() { const n = A.cut.list[A.pi + 1]; if (n) cue(V[1 - A.cur], n, 0); }
  function seek(t, play) {
    const list = A.cut.list;
    if (!list.length) { pause(); A.t = 0; return; }
    A.t = Math.min(A.cut.duration, Math.max(0, t));
    A.pi = C.pieceAt(list, A.t);
    const p = list[A.pi], v = V[A.cur];
    V[1 - A.cur].pause();
    cue(v, p, Math.min(p.b - p.a - 0.001, Math.max(0, A.t - p.t0)));
    standby();
    if (play) { A.playing = true; v.play().catch(() => {}); } else { A.playing = false; v.pause(); }
    drawPlayState();
  }
  function pause() { A.playing = false; for (const v of V) v.pause(); drawPlayState(); }
  function toggle() { if (!ready() || !A.cut.list.length) return; if (A.playing) pause(); else seek(A.t >= A.cut.duration - 0.03 ? 0 : A.t, true); }
  function advance() {
    const list = A.cut.list, p = list[A.pi], n = list[A.pi + 1];
    if (!n) { pause(); A.t = A.cut.duration; return; }
    A.pi++;
    if (n.src === p.src && Math.abs(n.a - p.b) < 0.02) return standby(); // a split with nothing removed: keep rolling
    const next = V[1 - A.cur], old = V[A.cur];
    if (next._key !== `${n.src}:${n.a}`) cue(next, n, 0);
    next.play().catch(() => {});
    show(1 - A.cur); old.pause();
    standby();
  }
  (function tick() {
    if (S.view === 'aroll' && ready()) {
      if (A.playing) {
        const p = A.cut.list[A.pi], v = V[A.cur];
        if (!p) pause();
        else if (v.readyState >= 2 && !v.seeking) {
          if (v.currentTime >= p.b - 0.012 || v.ended) advance();
          else A.t = p.t0 + Math.max(0, v.currentTime - p.a);
        }
        const sec = (A.cut.list[A.pi] || {}).sec;
        if (sec && sec !== A.sel && !A.drag) { A.sel = sec; A.piece = 0; drawTimeline(); drawTakes(); drawSide(); }
      }
      drawPlayhead();
    }
    requestAnimationFrame(tick);
  })();

  // ---------- edits ----------
  function select(id, piece = 0) { A.sel = id; A.piece = piece; drawTimeline(); drawTakes(); drawSide(); }
  function removeSection(id = A.sel) {
    const vis = visible(), i = vis.findIndex((s) => s.id === id);
    if (i < 0) return;
    const at = span(id)[0];
    edit(() => { C.section(A.doc, id).deleted = true; A.sel = (vis[i + 1] || vis[i - 1] || {}).id || null; A.piece = 0; A.t = at; });
  }
  function restoreSection(id) { edit(() => { C.section(A.doc, id).deleted = false; A.sel = id; A.piece = 0; }, { keepPlayhead: true }); seek(span(id)[0]); draw(); }
  function removePiece() {
    const sec = C.section(A.doc, A.sel); if (!sec) return;
    const take = C.picked(sec);
    if (take.keep.length < 2) return removeSection();
    edit(() => { take.keep.splice(Math.min(A.piece, take.keep.length - 1), 1); take.manual = true; A.piece = Math.max(0, A.piece - 1); });
  }
  function split() {
    const p = A.cut.list[C.pieceAt(A.cut.list, A.t)];
    if (!p || locked()) return;
    const at = C.r3(p.a + (A.t - p.t0));
    if (at - p.a < C.MIN_PIECE || p.b - at < C.MIN_PIECE) return toast('Move the playhead further into the clip to split it');
    edit(() => { const take = C.picked(C.section(A.doc, p.sec)); take.keep.splice(p.idx, 1, [p.a, at], [at, p.b]); take.manual = true; A.sel = p.sec; A.piece = p.idx + 1; });
  }
  function pickTake(secId, takeId) {
    const sec = C.section(A.doc, secId);
    if (!locked() && sec.pick !== takeId) edit(() => { sec.pick = takeId; A.sel = secId; A.piece = 0; }, { keepPlayhead: true });
    A.sel = secId;
    seek(Math.max(0, span(secId)[0] - 1.5), true); // hear it in context: roll in from the line before
    draw();
  }
  function splitOff(secId, takeId) {
    edit(() => {
      const sec = C.section(A.doc, secId), take = sec.takes.find((t) => t.id === takeId);
      if (!take || sec.takes.length < 2) return false;
      sec.takes = sec.takes.filter((t) => t !== take);
      if (sec.pick === takeId) sec.pick = sec.takes.reduce((best, t) => (penalty(t.stats) <= penalty(best.stats) ? t : best), sec.takes[0]).id;
      const id = Math.random().toString(16).slice(2, 10).padEnd(8, '0');
      A.doc.sections.push({ id, takes: [take], pick: take.id, deleted: false });
      A.doc.order.splice(A.doc.order.indexOf(secId) + 1, 0, id);
      A.sel = id; A.piece = 0;
    });
  }
  function resetTrim(take) { edit(() => { take.manual = false; take.keep = C.keepFor(take, A.doc.pad); A.piece = 0; }); }
  function setPad(ms) {
    const pad = Math.min(0.5, Math.max(0, Math.round(ms / 10) / 100));
    if (!isFinite(pad)) return;
    edit(() => { C.applyPad(A.doc, pad); });
  }
  function move(id, beforeId) { // beforeId: the visible section it lands in front of, or null for the end
    edit(() => {
      const order = A.doc.order.filter((x) => x !== id);
      order.splice(beforeId ? order.indexOf(beforeId) : order.length, 0, id);
      A.doc.order = order; A.sel = id;
    }, { keepPlayhead: true });
    seek(span(id)[0]); draw();
  }

  // ---------- timeline ----------
  const track = $('#arTrack'), scroller = $('#arScroll');
  const xToT = (clientX) => (clientX - track.getBoundingClientRect().left) / A.pps;
  function fitZoom(min = 30) { A.pps = Math.min(240, Math.max(min, (scroller.clientWidth - 60) / Math.max(1, A.cut.duration))); $('#arZoom').value = A.pps; }
  function wave(cv, p, w) {
    const pk = A.peaks[p.src], dpr = Math.min(2, window.devicePixelRatio || 1), H = 34;
    cv.width = Math.max(1, Math.min(8000, Math.round(w * dpr))); cv.height = H * dpr;
    if (!pk || !pk.peaks) return;
    const g = cv.getContext('2d'), n = cv.width, i0 = p.a * pk.perSec, per = ((p.b - p.a) * pk.perSec) / n;
    g.fillStyle = '#4fd8cb';
    for (let x = 0; x < n; x++) {
      let m = 0;
      for (let i = Math.floor(i0 + x * per), e = Math.max(i + 1, Math.floor(i0 + (x + 1) * per)); i < e; i++) if (pk.peaks[i] > m) m = pk.peaks[i];
      const hh = Math.max(1, (m / 255) * cv.height);
      g.fillRect(x, (cv.height - hh) / 2, 1, hh);
    }
  }
  function drawTimeline() {
    if (!ready()) return;
    if (!A.pps) fitZoom();
    const ro = locked(), kids = [];
    track.style.width = `${Math.ceil(A.cut.duration * A.pps) + 80}px`;
    visible().forEach((sec, n) => {
      const ps = secPieces(sec.id); if (!ps.length) return;
      const take = C.picked(sec), [t0, t1] = span(sec.id), sel = sec.id === A.sel;
      const el = h('div', { class: `sec${sel ? ' sel' : ''}${sec.takes.length > 1 ? ' multi' : ''}`, 'data-sec': sec.id, style: `left:${t0 * A.pps}px;width:${(t1 - t0) * A.pps}px`, title: C.keptText(take) },
        h('div', { class: 'lab' }, h('b', {}, String(n + 1)), sec.takes.length > 1 ? h('i', {}, `${sec.takes.indexOf(take) + 1}/${sec.takes.length}`) : null, h('span', {}, C.keptText(take) || take.text)),
        ps.map((p) => {
          const w = (p.t1 - p.t0) * A.pps, cv = h('canvas', {});
          wave(cv, p, w);
          return h('div', { class: `pc${sel && p.idx === A.piece ? ' on' : ''}`, 'data-idx': p.idx, style: `left:${(p.t0 - t0) * A.pps}px;width:${w}px` }, cv,
            sel && !ro ? [h('div', { class: 'hd l', 'data-side': 'l', title: 'Drag to trim' }), h('div', { class: 'hd r', 'data-side': 'r', title: 'Drag to trim' })] : null);
        }));
      kids.push(el);
    });
    // ruler
    const step = [0.5, 1, 2, 5, 10, 15, 30, 60].find((s) => s * A.pps >= 64) || 120;
    for (let t = 0; t <= A.cut.duration; t += step) kids.push(h('div', { class: 'tk', style: `left:${t * A.pps}px` }, `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}${step < 1 && t % 1 ? '.5' : ''}`));
    kids.push(h('div', { id: 'arHead' }), h('div', { id: 'arDrop', hidden: true }));
    put(track, kids);
    drawPlayhead(true);
  }
  function drawPlayhead(force) {
    const head = $('#arHead'); if (!head || !ready()) return;
    const x = A.t * A.pps;
    head.style.transform = `translateX(${x}px)`;
    if (A.playing && !A.drag) { const l = scroller.scrollLeft, w = scroller.clientWidth; if (x < l + 20 || x > l + w - 60) scroller.scrollLeft = Math.max(0, x - w * 0.25); }
    const clock = `${C.fmt(A.t)} / ${C.fmt(A.cut.duration)}`;
    if (force || drawPlayhead.clock !== clock) { drawPlayhead.clock = clock; $('#arClock').innerHTML = `<b>${C.fmt(A.t)}</b> / ${C.fmt(A.cut.duration)}`; }
  }
  function drawPlayState() { $('#arPlay').textContent = A.playing ? '❚❚' : '▶'; }

  // Pointer work on the timeline: click to select and place the playhead, drag a clip to reorder, drag an edge to trim.
  track.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !ready()) return;
    const secEl = e.target.closest('.sec'), hd = e.target.closest('.hd'), pcEl = e.target.closest('.pc');
    e.preventDefault();
    if (!secEl) { pause(); seek(xToT(e.clientX)); A.drag = { type: 'scrub' }; return; }
    const id = secEl.dataset.sec, idx = pcEl ? +pcEl.dataset.idx : 0;
    if (hd && !locked()) {
      pause();
      const take = C.picked(C.section(A.doc, id)), k = take.keep[idx], side = hd.dataset.side, dur = srcOf(take.src).duration;
      const lo = side === 'l' ? (idx > 0 ? take.keep[idx - 1][1] : 0) : k[0] + C.MIN_PIECE;
      const hi = side === 'l' ? k[1] - C.MIN_PIECE : (idx < take.keep.length - 1 ? take.keep[idx + 1][0] : dur);
      A.piece = idx;
      A.drag = { type: 'trim', id, idx, side, take, x0: e.clientX, orig: k[side === 'l' ? 0 : 1], lo, hi, before: snapshot(), scroll: scroller.scrollLeft };
      return;
    }
    A.drag = { type: 'press', id, idx, x0: e.clientX };
  });
  window.addEventListener('pointermove', (e) => {
    const d = A.drag; if (!d) return;
    if (d.type === 'scrub') return seek(xToT(e.clientX));
    if (d.type === 'trim') {
      const v = C.r3(Math.min(d.hi, Math.max(d.lo, d.orig + (e.clientX - d.x0) / A.pps)));
      d.take.keep[d.idx][d.side === 'l' ? 0 : 1] = v; d.take.manual = true;
      recut();
      const p = A.cut.list.find((x) => x.sec === d.id && x.idx === d.idx);
      // show the frame under the edge while it moves
      A.pi = A.cut.list.indexOf(p); A.t = d.side === 'l' ? p.t0 : p.t1 - 0.001;
      cue(V[A.cur], p, d.side === 'l' ? 0 : Math.max(0, p.b - p.a - 0.04));
      drawTimeline(); drawTakes.stats();
      // a left edge ripples everything after it: slide the strip so the edge stays under the pointer
      track.style.transform = d.side === 'l' ? `translateX(${(v - d.orig) * A.pps}px)` : '';
      return;
    }
    if (d.type === 'press' && Math.abs(e.clientX - d.x0) > 6 && !locked()) { d.type = 'move'; pause(); track.classList.add('moving'); }
    if (d.type === 'move') {
      const t = xToT(e.clientX), vis = visible().filter((s) => s.id !== d.id);
      const target = vis.find((s) => { const [a, b] = span(s.id); return t < (a + b) / 2; });
      d.dest = target ? target.id : null;
      const mark = $('#arDrop');
      mark.hidden = false; mark.style.left = `${(target ? span(target.id)[0] : A.cut.duration) * A.pps}px`;
      const el = track.querySelector(`.sec[data-sec="${d.id}"]`); if (el) el.classList.add('lift');
    }
  });
  window.addEventListener('pointerup', (e) => {
    const d = A.drag; if (!d) return;
    A.drag = null; track.classList.remove('moving'); track.style.transform = '';
    if (d.type === 'trim') {
      const after = snapshot();
      if (after !== d.before) { A.undo.push(d.before); A.redo = []; changed({ keepPlayhead: true }); }
      const p = A.cut.list.find((x) => x.sec === d.id && x.idx === d.idx);
      if (p) seek(d.side === 'l' ? p.t0 : Math.max(p.t0, p.t1 - 0.04));
      draw();
    } else if (d.type === 'press') { pause(); A.sel = d.id; A.piece = d.idx; seek(xToT(e.clientX)); draw(); }
    else if (d.type === 'move') { const vis = visible(), i = vis.findIndex((s) => s.id === d.id); if (d.dest !== undefined && ((vis[i + 1] || {}).id || null) !== d.dest) move(d.id, d.dest); else drawTimeline(); }
  });
  $('#arZoom').addEventListener('input', (e) => { const mid = (scroller.scrollLeft + scroller.clientWidth / 2) / A.pps; A.pps = +e.target.value; drawTimeline(); scroller.scrollLeft = mid * A.pps - scroller.clientWidth / 2; });
  $('#arFit').onclick = () => { fitZoom(6); drawTimeline(); };

  // ---------- takes of the selected section ----------
  const issues = (s) => [s.partial && 'only part of the line', s.cutoff && 'cut off', s.fillers && `${s.fillers} filler${s.fillers > 1 ? 's' : ''}`, s.repeats && `${s.repeats} stumble${s.repeats > 1 ? 's' : ''}`, s.pauses && `${s.pauses} long pause${s.pauses > 1 ? 's' : ''}`].filter(Boolean);
  function drawTakes() {
    const box = $('#arTakes'), sec = ready() && C.section(A.doc, A.sel);
    if (!sec) return put(box, h('div', { class: 'none' }, 'Select a clip to see its takes.'));
    const ro = locked(), n = visible().indexOf(sec) + 1, pick = C.picked(sec);
    const best = sec.takes.reduce((b, t) => (penalty(t.stats) <= penalty(b.stats) ? t : b), sec.takes[0]);
    put(box,
      h('div', { class: 'hdr' },
        h('b', {}, `Section ${n}`), h('span', {}, sec.takes.length > 1 ? `${sec.takes.length} takes — click one to hear it in the cut` : 'One take'),
        h('span', { class: 'spacer' }),
        pick.manual && !ro ? h('button', { class: 'ghost', title: 'Back to the automatic silence cuts for this take', onclick: () => resetTrim(pick) }, 'Reset trim') : null,
        !ro && pick.keep.length > 1 ? h('button', { class: 'ghost', title: 'Remove the highlighted piece (⇧⌫)', onclick: removePiece }, 'Delete piece') : null,
        !ro ? h('button', { class: 'ghost danger', title: 'Remove this section from the cut (⌫)', onclick: () => removeSection() }, 'Delete section') : null),
      h('div', { class: 'cards' }, sec.takes.map((t, i) => {
        const iss = issues(t.stats), src = srcOf(t.src);
        return h('div', { class: `take${t === pick ? ' on' : ''}`, role: 'button', tabindex: 0, title: 'Play this take in the cut',
          onclick: () => pickTake(sec.id, t.id), onkeydown: (e) => { if (e.key === 'Enter') pickTake(sec.id, t.id); } },
          h('div', { class: 'top' },
            h('b', {}, sec.takes.length > 1 ? `Take ${i + 1}` : 'Take'), h('span', { class: 'dur' }, `${keptDur(t).toFixed(1)}s`),
            t === pick && sec.takes.length > 1 ? h('span', { class: 'tag in' }, 'In the cut') : null,
            t === best && sec.takes.length > 1 ? h('span', { class: 'tag best' }, 'Cleanest') : null,
            t.manual ? h('span', { class: 'tag' }, 'Trimmed') : null),
          h('div', { class: 'said' }, t.text),
          h('div', { class: 'meta' }, iss.length ? h('span', { class: 'iss' }, iss.join(' · ')) : h('span', { class: 'ok' }, 'clean'), ` · ${A.doc.sources.length > 1 ? `${src.name} ` : ''}at ${C.fmt(t.a)}`,
            !ro && sec.takes.length > 1 ? h('button', { class: 'link', title: 'This is a different line: make it its own section', onclick: (e) => { e.stopPropagation(); splitOff(sec.id, t.id); } }, 'Not the same line') : null));
      })));
  }
  drawTakes.stats = () => { const sec = C.section(A.doc, A.sel), el = $('#arTakes .take.on .dur'); if (sec && el) el.textContent = `${keptDur(C.picked(sec)).toFixed(1)}s`; };

  // ---------- the cut as text, and the lock ----------
  function drawSide() {
    const side = $('#arollSide'), st = S.p && S.p.aroll;
    if (!ready()) return put(side, h('h3', {}, 'A roll'), h('div', { class: 'none' }, !A.doc ? 'Cut your talking takes into one clean read before any graphics go on.' : A.doc.status === 'analyzing' ? 'Listening to your takes…' : ''));
    const vis = visible(), gone = A.doc.order.map((id) => C.section(A.doc, id)).filter((s) => s && s.deleted), ro = locked();
    const lk = A.doc.locked, job = lk && lk.job;
    put(side,
      h('h3', {}, 'The cut', h('small', {}, `${vis.length} section${vis.length === 1 ? '' : 's'} · ${C.fmt(A.cut.duration)} from ${C.fmt(A.doc.raw || 0)} filmed`)),
      h('div', { id: 'arList' },
        vis.map((sec, i) => { const t = C.picked(sec), [a, b] = span(sec.id);
          return h('div', { class: `ln${sec.id === A.sel ? ' sel' : ''}`, 'data-sec': sec.id, onclick: () => { pause(); A.sel = sec.id; A.piece = 0; seek(a); draw(); } },
            h('div', { class: 'head' }, h('span', { class: 'num' }, String(i + 1)), h('span', { class: 'chip' }, C.fmt(a)), h('span', { class: 'tag' }, `${(b - a).toFixed(1)}s`), sec.takes.length > 1 ? h('span', { class: 'tag multi' }, `${sec.takes.length} takes`) : null),
            h('div', { class: 'txt' }, C.keptText(t) || t.text)); }),
        gone.length ? h('details', { open: drawSide.open || null, ontoggle: (e) => (drawSide.open = e.target.open) },
          h('summary', {}, `Removed (${gone.length})`),
          gone.map((sec) => h('div', { class: 'ln gone' }, h('div', { class: 'txt' }, C.picked(sec).text),
            ro ? null : h('button', { class: 'link', onclick: () => restoreSection(sec.id) }, 'Put back')))) : null),
      h('footer', { id: 'arFoot' },
        A.doc.lockError && !lk ? h('div', { class: 'status bad' }, `The lock render failed: ${A.doc.lockError}`) : null,
        A.doc.locking ? [h('div', { class: 'status' }, h('b', {}, 'Rendering the locked A roll…'), ` ${Math.round((A.doc.locking.pct || 0) * 100)}%`), h('div', { class: 'bar' }, h('i', { style: `width:${Math.round((A.doc.locking.pct || 0) * 100)}%` }))]
          : lk ? [h('div', { class: 'status' }, h('b', {}, 'A roll is locked.'), lk.draft ? ` It is v${lk.draft} — add notes there for graphics, captions and pacing.` : job ? ' Claude has been asked to rebuild the latest draft on it.' : ''),
            h('div', { class: 'row' }, h('button', { class: 'ghost', onclick: guard(unlock) }, 'Unlock to edit'), h('span', { class: 'spacer' }), h('button', { class: 'secondary', onclick: () => setView('review') }, 'Go to revisions'))]
            : [h('button', { class: 'primary', disabled: !vis.length, onclick: guard(lock) }, 'Lock A roll'),
              h('div', { class: 'status' }, 'Renders this cut at full quality and moves it to revisions. You can unlock it later. ', h('button', { class: 'link', onclick: guard(startOver) }, 'Start over'))]));
    const row = side.querySelector('.ln.sel');
    if (row && A.shownSel !== A.sel) { A.shownSel = A.sel; row.scrollIntoView({ block: 'nearest' }); }
  }
  async function lock() {
    pause(); await flush();
    A.doc = await api('POST', pUrl('/aroll/lock')); draw();
  }
  async function unlock() {
    if (!confirm('Unlock the A roll to change the cut? When you lock it again the cut goes back to revisions as a new version.')) return;
    A.doc = await api('POST', pUrl('/aroll/unlock')); recut(); await loadProject(); draw();
  }
  async function startOver() {
    if (!confirm('Throw away this A roll cut and start again from the raw takes? The listening is cached, so it is quick.')) return;
    pause(); clearTimeout(A.timer); A.dirty = false;
    await api('POST', pUrl('/aroll/reset')); A.doc = null; A.setup = null; await loadProject(); draw();
  }

  // ---------- setup / progress screens ----------
  function drawSetup() {
    const box = $('#arSetup'), d = A.doc;
    if (d && d.status === 'analyzing') {
      const pct = Math.round(((d.progress || {}).pct || 0) * 100);
      return put(box, h('h2', {}, 'Finding your takes…'), h('p', {}, (d.progress || {}).msg || 'Starting…'), h('div', { class: 'bar' }, h('i', { style: `width:${pct}%` })),
        h('p', { class: 'fine' }, 'This runs on your Mac, one job at a time so it stays responsive. A few minutes of footage takes a minute or two.'));
    }
    const vids = S.p.assets.filter((a) => a.kind === 'video');
    if (!A.setup) A.setup = { on: new Set(vids.map((v) => v.path)), pad: 150 };
    put(box,
      h('h2', {}, 'A roll pass'),
      h('p', {}, 'Pick the files with your talking takes. Dailies cuts the silences, groups the retakes of each line, picks the cleanest one, and lays them out in the order you filmed them — then you trim, reorder and swap takes.'),
      d && d.status === 'failed' ? h('p', { class: 'bad' }, d.error || 'The analysis failed.') : null,
      vids.length ? h('div', { class: 'files' }, vids.map((v) => h('label', { class: 'check' },
        h('input', { type: 'checkbox', checked: A.setup.on.has(v.path) || null, onchange: (e) => { if (e.target.checked) A.setup.on.add(v.path); else A.setup.on.delete(v.path); } }), v.name,
        h('span', { class: 'sz' }, ` ${(v.size / 1e6).toFixed(0)} MB`)))) : h('p', { class: 'bad' }, 'Add your footage to the media bin first.'),
      h('label', { class: 'padrow' }, 'Room left around speech', h('input', { type: 'number', min: 0, max: 500, step: 10, value: A.setup.pad, onchange: (e) => (A.setup.pad = +e.target.value) }), 'ms', h('span', { class: 'fine' }, '— you can change it afterwards')),
      h('div', {}, h('button', { class: 'primary', disabled: !vids.length, onclick: guard(async () => {
        if (!A.setup.on.size) return toast('Pick at least one video');
        A.doc = await api('POST', pUrl('/aroll/start'), { sources: [...A.setup.on], pad: A.setup.pad / 1000 }); draw();
      }) }, 'Find my takes')));
  }

  function draw() {
    if (S.view !== 'aroll' || !S.p) return;
    const ok = ready();
    $('#arSetup').hidden = ok; $('#arEditor').hidden = !ok;
    if (!ok) { drawSetup(); drawSide(); return; }
    const ro = locked();
    $('#aroll').classList.toggle('ro', ro);
    for (const id of ['arSplit', 'arPad']) $('#' + id).disabled = ro;
    $('#arUndo').disabled = ro || !A.undo.length; $('#arRedo').disabled = ro || !A.redo.length;
    if (document.activeElement !== $('#arPad')) $('#arPad').value = Math.round(A.doc.pad * 1000);
    fitStage(); drawTimeline(); drawTakes(); drawSide(); drawPlayState();
  }
  function fitStage() {
    if (!ready() || !A.doc.sources[0]) return;
    const s = A.doc.sources[0], wrap = $('#arStage'), k = Math.min((wrap.clientWidth - 20) / s.width, (wrap.clientHeight - 20) / s.height);
    $('#arScreen').style.width = `${Math.max(60, Math.floor(s.width * k))}px`; $('#arScreen').style.height = `${Math.max(60, Math.floor(s.height * k))}px`;
  }
  new ResizeObserver(fitStage).observe($('#arStage'));
  function setView(v) { S.view = v; if (v !== 'aroll') pause(); else video.pause(); render(); }

  $('#arPlay').onclick = toggle;
  $('#arScreen').onclick = toggle;
  $('#arSplit').onclick = split;
  $('#arUndo').onclick = () => undo(-1);
  $('#arRedo').onclick = () => undo(1);
  $('#arPad').onchange = (e) => setPad(+e.target.value);

  function key(e) {
    if (!ready()) return;
    const k = e.key.toLowerCase(), mod = e.metaKey || e.ctrlKey;
    if (mod && k === 'z') { e.preventDefault(); return undo(e.shiftKey ? 1 : -1); }
    if (mod || e.altKey) return;
    const vis = visible(), i = vis.findIndex((s) => s.id === A.sel);
    const go = (s) => { if (s) { pause(); A.sel = s.id; A.piece = 0; seek(span(s.id)[0]); draw(); } };
    if (k === ' ') { if (e.target.tagName === 'BUTTON') return; e.preventDefault(); toggle(); }
    else if (k === 'arrowleft') { e.preventDefault(); pause(); seek(A.t - (e.shiftKey ? 1 : 1 / fps())); }
    else if (k === 'arrowright') { e.preventDefault(); pause(); seek(A.t + (e.shiftKey ? 1 : 1 / fps())); }
    else if (k === 'arrowup') { e.preventDefault(); go(vis[i - 1]); }
    else if (k === 'arrowdown') { e.preventDefault(); go(vis[i + 1]); }
    else if (k === 'backspace' || k === 'delete') { e.preventDefault(); if (e.shiftKey) removePiece(); else removeSection(); }
    else if (k === 's') split();
    else if (/^[1-9]$/.test(k) && i >= 0 && vis[i].takes[+k - 1]) pickTake(vis[i].id, vis[i].takes[+k - 1].id);
  }
  window.addEventListener('beforeunload', () => { if (A.dirty) flush(); });
  return { sync, key, setView, state: A, flush };
})();
