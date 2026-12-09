from functools import lru_cache
from pathlib import Path
import subprocess
import render_style as s

# Reuse the exact typography and cue sprites from the approved Part 2 renderer.
# Pipe the caption band, not the whole frame, to avoid moving blank pixels.
band_top, band_height = 300 * s.K, 1360 * s.K
empty = bytes(s.W * band_height * 4)

@lru_cache(maxsize=2)
def band(key, pos):
    q, n = key
    sprite, _ = q.sprite(n)
    im = s.Image.new("RGBA", (s.W, band_height))
    im.alpha_composite(sprite, (pos[0], pos[1]-band_top))
    return im.tobytes()

out = Path(s.OUT)
if out.exists():
    raise SystemExit('Review already exists; will not overwrite')
tmp = out.with_name('part-3-captions-sfx-final-4k.inprogress.mp4')
cmd = ['ffmpeg','-nostdin','-v','error','-stats','-y','-threads','4','-i',s.SRC,
       '-f','rawvideo','-pix_fmt','rgba','-s',f'{s.W}x{band_height}','-r',str(s.FPS),'-i','pipe:0',
       '-i',str(Path(s.HERE,s.C['audio_from'])),'-filter_complex_threads','4','-filter_complex',
       f'[0:v]setsar=1[b];[1:v]scale=out_color_matrix=bt709:out_range=tv,format=yuva420p[o];[b][o]overlay=0:{band_top}:format=yuv420:eof_action=pass,format=yuv420p[v]',
       '-map','[v]','-map','2:a:0','-c:v','libx264','-threads','6','-preset','veryfast','-crf','17',
       '-profile:v','high','-level:v','5.1','-r',str(s.FPS),'-fps_mode','cfr',
       '-color_primaries','bt709','-color_trc','bt709','-colorspace','bt709','-color_range','tv',
       '-c:a','copy','-movflags','+faststart',str(tmp)]
assert s.src_size() == (s.W, s.H)
n = s.nframes()

p=subprocess.Popen(cmd,stdin=subprocess.PIPE)
prior=None
data=empty
for i in range(n):
    cue=s.cue_at(i)
    if cue:
        sp,pos=cue.sprite(i)
        key=(id(cue),id(sp),pos)
    else:
        key=None
    if key!=prior:
        data=band((cue,i),pos) if cue else empty
        prior=key
    p.stdin.write(data)
p.stdin.close()
if p.wait(): raise SystemExit('Encode failed; preserving any temporary output')
tmp.rename(out)
