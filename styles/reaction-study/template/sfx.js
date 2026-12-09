// Builds out/mix.m4a = voice (out/aroll.mp4) + synthesized UI sounds at the cue times in out/sfx.json.
// Sounds are generated here with ffmpeg (no library needed). Levels: SFX[k].vol.
const fs = require('fs'), { execFileSync } = require('child_process');
const SFX = {
  whoosh: { src: "anoisesrc=color=pink:d=0.34:a=0.9,bandpass=f=1400:w=1800,afade=t=in:d=0.2:curve=qsin,afade=t=out:st=0.2:d=0.14", vol: 0.30, lead: 0.14 },
  pop:    { src: "aevalsrc='sin(2*PI*(420+2600*t)*t)*exp(-t*34)':d=0.14:s=48000", vol: 0.20, lead: 0 },
  tick:   { src: "aevalsrc='sin(2*PI*1500*t)*exp(-t*95)':d=0.07:s=48000", vol: 0.13, lead: 0 },
  rise:   { src: "aevalsrc='sin(2*PI*(260+700*t)*t)*sin(PI*t/0.32)':d=0.32:s=48000", vol: 0.12, lead: 0 },
};
fs.mkdirSync('out/sfx', { recursive: true });
for (const [k, v] of Object.entries(SFX)) execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', v.src, '-ar', '48000', '-ac', '1', `out/sfx/${k}.wav`]);
const ev = require('./out/sfx.json');
const args = ['-y', '-v', 'error', '-i', 'out/aroll.mp4'];
let f = '', mix = '[0:a]';
ev.forEach((e, i) => { const s = SFX[e.k]; args.push('-i', `out/sfx/${e.k}.wav`);
  f += `[${i + 1}:a]volume=${s.vol},adelay=${Math.max(0, Math.round((e.t - s.lead) * 1000))}:all=1[s${i}];`; mix += `[s${i}]`; });
f += `${mix}amix=inputs=${ev.length + 1}:normalize=0:duration=first,alimiter=limit=0.84:level=disabled[a]`;
fs.writeFileSync('out/sfx_filter.txt', f);
execFileSync('ffmpeg', [...args, '-filter_complex_script', 'out/sfx_filter.txt', '-map', '[a]', '-c:a', 'aac', '-b:a', '256k', '-ar', '48000', 'out/mix.m4a'], { stdio: 'inherit' });
console.log(ev.length, 'sound effects mixed:', ev.map((e) => e.k[0] + '@' + e.t.toFixed(1)).join(' '));
