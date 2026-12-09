'use strict';
// A roll pass: the pure parts — silence detection, take grouping, the pick, padding and the cut maths. No Whisper needed.
const assert = require('assert'), fs = require('fs'), path = require('path');
const aroll = require('../lib/aroll'), core = require('../public/aroll-core');

// Heavy processes must go one at a time (several Whisper processes at once took the whole machine down).
const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'aroll.js'), 'utf8');
assert.ok(!/Promise\.all|pool\(/.test(src), 'lib/aroll.js must not run heavy jobs in parallel');

// speech detection: 1s tone, 1s silence, 1s tone
const SR = 16000, pcm = new Int16Array(SR * 3);
for (let i = 0; i < pcm.length; i++) pcm[i] = (i < SR || i >= SR * 2 ? Math.sin(i / 8) * 9000 : 0) + (Math.random() - 0.5) * 40;
const runs = aroll.detectRuns(aroll.energyDb(pcm));
assert.strictEqual(runs.length, 2);
assert.ok(Math.abs(runs[0][1] - 1) < 0.05 && Math.abs(runs[1][0] - 2) < 0.05, JSON.stringify(runs));

// three tries at one line, then a different line
const say = (text, t) => text.split(' ').map((w, i) => ({ w, t0: t + i * 0.3, t1: t + i * 0.3 + 0.25 }));
const lines = [['So um should you exercise when', 0], ['Should you exercise when you are sick?', 10], ['Should you, uh, exercise when you are sick?', 20], ['The answer depends on your symptoms.', 30]];
const words = lines.flatMap(([text, t]) => say(text, t));
const speech = lines.map(([text, t]) => [t, t + text.split(' ').length * 0.3]);
const takes = aroll.takesOf('src1', speech, words, 40);
assert.strictEqual(takes.length, 4);
const sections = aroll.sectionsOf(takes);
assert.strictEqual(sections.length, 2, 'retakes of a line are one section');
assert.strictEqual(sections[0].takes.length, 3);
assert.strictEqual(sections[0].pick, takes[1].id, 'the clean, complete take is picked over the false start and the one with a filler');

// padding and the cut
const doc = { sources: [], sections, order: sections.map((s) => s.id) };
core.applyPad(doc, 0.15);
const cut = core.pieces(doc);
assert.strictEqual(cut.list.length, 2);
assert.ok(Math.abs(cut.list[0].a - 9.85) < 1e-6 && Math.abs(cut.list[0].t0) < 1e-6);
assert.ok(Math.abs(cut.list[1].t0 - (cut.list[0].b - cut.list[0].a)) < 1e-6, 'clips sit back to back');
// a hand-trimmed take keeps its edges when the padding changes
sections[1].takes[0].keep = [[30.5, 31]]; sections[1].takes[0].manual = true;
core.applyPad(doc, 0.3);
assert.deepStrictEqual(sections[1].takes[0].keep, [[30.5, 31]]);
assert.ok(Math.abs(core.pieces(doc).list[0].a - 9.7) < 1e-6);
console.log('ok — a roll maths passed');
