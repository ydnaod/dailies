'use strict';
// Round trip through the store: first draft → notes → revision → failure → re-send → v2 with replies.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dailies-test-'));
process.env.DAILIES_ROOT = path.join(tmp, 'projects');
const store = require('../lib/store');
const clip = path.join(tmp, 'clip.webm');
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25:duration=2', '-c:v', 'libvpx', '-b:v', '300k', clip]);
try {
  const id = store.createProject('My Reel!', 'A two second test');
  assert.strictEqual(id, 'my-reel');
  assert.throws(() => store.submit(id, 'revision'), /no draft/);
  fs.copyFileSync(clip, path.join(store.projectDir(id), 'assets', 'clip.webm'));
  assert.strictEqual(store.listAssets(id)[0].kind, 'video');
  assert.throws(() => store.resolveIn(id, '../x'), /Invalid path/);

  const j1 = store.submit(id, 'initial');
  assert.throws(() => store.submit(id, 'initial'), /already open/);
  assert.match(fs.readFileSync(store.packetPath(id, j1.id), 'utf8'), /320x180, 2\.0s/);
  assert.strictEqual(store.nextQueued().id, j1.id);
  store.claim(id, j1.id);
  const d1 = store.publish(id, clip, { job: j1.id, summary: 'first' }); // webm is transcoded to h264 mp4
  assert.deepStrictEqual([d1.version, d1.width, d1.height], [1, 320, 180]);
  assert.strictEqual(store.probe(path.join(store.projectDir(id), d1.file)).vcodec, 'h264');
  assert.strictEqual(store.getJob(id, j1.id).status, 'done');

  assert.throws(() => store.addNote(id, 1, { t: 9, text: 'x' }), /timestamp/);
  assert.throws(() => store.addNote(id, 1, { t: null, text: '' }), /comment/);
  const n = store.addNote(id, 1, { t: 1.2, text: 'brighter here', shapes: [{ type: 'rect', color: '#ff4d5e', x: 0.25, y: 0.5, w: 0.5, h: 0.25 }], frame: 'data:image/jpeg;base64,/9j/4AAQ' });
  store.addNote(id, 1, { t: null, text: `too slow overall, use the clips in \`${tmp}\` and \`/no/such/file.mov\`` });
  const j2 = store.submit(id, 'revision');
  const packet = fs.readFileSync(store.packetPath(id, j2.id), 'utf8');
  assert.match(packet, /brighter here/); assert.match(packet, /x 25%–75%, y 50%–75%/); assert.match(packet, /\(80, 90\)px to \(240, 135\)px/);
  assert.match(packet, /too slow overall/); assert.ok(packet.includes(n.frame));
  assert.match(packet, /Files and folders the notes point at/); assert.ok(packet.includes(`\`${fs.realpathSync(tmp)}\` — folder`) || packet.includes(`\`${tmp}\` — folder`)); assert.match(packet, /no\/such\/file\.mov` — missing/);
  assert.ok(store.browse(tmp).entries.some((e) => e.name === 'projects' && e.dir)); assert.throws(() => store.browse(clip), /Not a folder/);
  assert.throws(() => store.addNote(id, 1, { t: 1, text: 'late' }), /locked/);

  store.failJob(id, j2.id, 'need a decision');
  assert.ok(store.getNotes(id, 1).every((x) => !x.job), 'notes are released after a failure');
  const j3 = store.submit(id, 'revision');
  const replies = path.join(tmp, 'r.json'); fs.writeFileSync(replies, JSON.stringify({ [n.id]: 'raised exposure' }));
  const d2 = store.publish(id, path.join(store.projectDir(id), d1.file), { job: j3.id, summary: 'v2', replies });
  assert.strictEqual(d2.version, 2); assert.strictEqual(d2.replies[n.id], 'raised exposure');
  assert.throws(() => store.addNote(id, 1, { t: 1, text: 'old version' }), /latest draft/);
  console.log('ok — store round trip passed');
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
