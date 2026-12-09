// Cuts the kept phrases out of the raw A-roll, squeezing pauses → out/aroll.mp4 (square crop for the circle) + out/segments.json
const fs = require('fs'), { execFileSync } = require('child_process');
const e = require('./edit.json');
const sil = fs.readFileSync('raw/sil_fine.txt', 'utf8').trim().split('\n').map((l) => l.split(' ').map(Number));
const q = (x) => Math.round(x * 30) / 30;
let segs = [];
for (const [pa, pb] of e.phrases) {
  let cur = pa;
  for (const [sa, sb] of sil) {
    const ca = Math.max(sa + e.post, pa), cb = Math.min(sb - e.pre, pb); // the part of this silence to remove
    if (sb <= pa || sa >= pb || cb - ca < 0.05) continue;
    if (ca > cur) segs.push([cur, ca]);
    cur = Math.max(cur, cb);
  }
  if (pb > cur) segs.push([cur, pb]);
}
segs = segs.map(([a, b]) => ({ a: q(a), b: q(b) })).filter((s) => s.b - s.a >= 2 / 30);
for (let i = segs.length - 1; i > 0; i--) if (segs[i].a <= segs[i - 1].b) { segs[i - 1].b = segs[i].b; segs.splice(i, 1); } // rejoin touching pieces
let t = 0; for (const s of segs) { s.out = +t.toFixed(4); t += s.b - s.a; }
fs.mkdirSync('out', { recursive: true });
fs.writeFileSync('out/segments.json', JSON.stringify({ duration: +t.toFixed(4), segs }, null, 1));
const args = ['-y', '-v', 'error'];
for (const s of segs) args.push('-ss', s.a.toFixed(4), '-t', (s.b - s.a).toFixed(4), '-i', e.source);
const c = e.crop;
let f = segs.map((s, i) => { const d = s.b - s.a;
  return `[${i}:v]fps=30,crop=${c.size}:${c.size}:${c.x}:${c.y},scale=1080:1080:flags=lanczos,setsar=1,setpts=PTS-STARTPTS[v${i}];[${i}:a]aresample=48000,afade=t=in:d=0.008,afade=t=out:st=${(d - 0.018).toFixed(3)}:d=0.018,asetpts=PTS-STARTPTS[a${i}]`; }).join(';');
f += ';' + segs.map((_, i) => `[v${i}][a${i}]`).join('') + `concat=n=${segs.length}:v=1:a=1[v][a0];[a0]loudnorm=I=-14:TP=-1.5:LRA=11[a]`;
fs.writeFileSync('out/filter.txt', f);
args.push('-filter_complex_script', 'out/filter.txt', '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-crf', '14', '-preset', 'fast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '256k', '-ar', '48000', 'out/aroll.mp4');
execFileSync('ffmpeg', args, { stdio: 'inherit' });
console.log(segs.length, 'segments,', t.toFixed(2), 's');
