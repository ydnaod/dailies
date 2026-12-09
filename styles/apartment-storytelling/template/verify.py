import json, subprocess as sp, sys
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw
import render_style as s
root=Path(s.HERE).parent
final=root/'part-3-captions-sfx-final-4k.mp4'
review=root/'part-3-captions-review-v3.mp4'
def run(args):
    return sp.check_output(args)
def probe(p):
    return json.loads(run(['ffprobe','-v','error','-show_streams','-of','json',str(p)]))['streams']
a,b=probe(final),probe(review)
v=a[0]
assert (v['width'],v['height'],v['nb_frames'],v['avg_frame_rate'])==(2160,3840,b[0]['nb_frames'],'24/1'),v
assert v['duration_ts']==b[0]['duration_ts'] and v['color_space']=='bt709',v
def audio(p):
    return run(['ffmpeg','-v','error','-i',str(p),'-map','0:a:0','-c','copy','-f','hash','-hash','sha256','-'])
assert audio(final)==audio(review)
print('Picture:',v['width'],v['height'],v['nb_frames'],v['avg_frame_rate'],v['duration'],flush=True)
print('Audio matches:',audio(final).decode().strip(),flush=True)
W,H=270,480
times=(1.0,23.0,42.25,60.0,85.0,105.0)
sheet=Image.new('RGB',(2*W,len(times)*(H+24)), '#161616')
d=ImageDraw.Draw(sheet)
for j,t in enumerate(times):
    for i,f in enumerate((review,final)):
        raw=run(['ffmpeg','-v','error','-ss',str(t),'-i',str(f),'-frames:v','1','-vf',f'scale={W}:{H}:flags=lanczos','-f','rawvideo','-pix_fmt','rgb24','-'])
        im=Image.frombytes('RGB',(W,H),raw)
        sheet.paste(im,(i*W,j*(H+24)+24))
        d.text((i*W+10,j*(H+24)+5),f'{t:.2f}s '+('1080p review' if i==0 else '4K final'),fill='white')
sheet.save(Path(s.HERE)/'verified-frames.jpg',quality=90)
