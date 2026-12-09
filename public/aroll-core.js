'use strict';
// A roll edit maths shared by the server (lib/aroll.js) and the browser (aroll.js). No dependencies.
//
// The edit document:
//   sources   [{ id, path, name, duration, fps, width, height, proxy, peaks }]
//   sections  [{ id, takes: [take], pick: takeId, deleted }]      one line of the video, with every take of it
//   order     [sectionId]                                         the cut, left to right
//   pad       seconds of room left around speech when silence is cut
// A take is one continuous stretch of one source:
//   { id, src, n, a, b, speech: [[s, e]], lim: [lo, hi], words: [{ w, t0, t1 }], text, stats, keep: [[a, b]], manual }
//   speech = where the talking is; lim = how far padding may reach without touching the neighbouring sound;
//   keep = the source ranges that are in the cut. keep follows speech + pad until it is trimmed by hand (manual).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(); else root.ArollCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const MIN_CUT = 0.1;   // a silence shorter than this (after padding) is not worth a cut
  const MIN_PIECE = 0.08; // shortest clip a trim can leave
  const r3 = (n) => Math.round(n * 1000) / 1000;

  // Source ranges to keep for a take: its speech, padded, with close neighbours joined.
  function keepFor(take, pad) {
    const sp = take.speech || [], out = [];
    if (!sp.length) return out;
    const lo = take.lim ? take.lim[0] : -Infinity, hi = take.lim ? take.lim[1] : Infinity;
    sp.forEach(([s, e], i) => {
      let a = s - pad, b = e + pad;
      if (i === 0) a = Math.min(s, Math.max(a, lo));              // never reach back into the sound before the take
      if (i === sp.length - 1) b = Math.max(e, Math.min(b, hi));  // or forward into the sound after it
      const last = out[out.length - 1];
      if (last && a - last[1] < MIN_CUT) last[1] = Math.max(last[1], b); else out.push([a, b]);
    });
    return out.map(([a, b]) => [r3(Math.max(0, a)), r3(b)]);
  }
  function applyPad(doc, pad) {
    doc.pad = pad;
    for (const s of doc.sections) for (const t of s.takes) if (!t.manual) t.keep = keepFor(t, pad);
    return doc;
  }
  const section = (doc, id) => doc.sections.find((s) => s.id === id);
  const picked = (sec) => sec.takes.find((t) => t.id === sec.pick) || sec.takes[0];

  // The cut as a flat list of clips, each with its place on the timeline.
  function pieces(doc) {
    const list = []; let t = 0;
    for (const id of doc.order) {
      const sec = section(doc, id);
      if (!sec || sec.deleted) continue;
      const take = picked(sec);
      take.keep.forEach(([a, b], idx) => {
        if (b - a <= 0) return;
        list.push({ sec: sec.id, take: take.id, idx, src: take.src, a, b, t0: t, t1: t + (b - a) });
        t += b - a;
      });
    }
    return { list, duration: t };
  }
  function pieceAt(list, t) {
    if (!list.length) return -1;
    for (let i = 0; i < list.length; i++) if (t < list[i].t1) return i;
    return list.length - 1;
  }
  // Words of a take that are inside what is kept (what you will actually hear).
  function keptText(take) {
    if (!take.manual) return take.text; // the automatic cuts only ever remove silence
    // word timing is exact at the end of a word and loose at its start, so go by where each word ends
    const words = (take.words || []).filter((w) => take.keep.some(([a, b]) => w.t1 > a + 0.06 && w.t1 <= b + 0.15));
    return words.map((w) => w.w).join(' ');
  }
  function fmt(t) { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = t - m * 60; return `${m}:${s.toFixed(2).padStart(5, '0')}`; }

  return { MIN_CUT, MIN_PIECE, keepFor, applyPad, section, picked, pieces, pieceAt, keptText, fmt, r3 };
});
