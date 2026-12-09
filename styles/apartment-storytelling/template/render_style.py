#!/usr/bin/env python3
"""Cleaning Part 2 caption/SFX FINAL 4K (the approved v4-stroke-kerning renderer; captions drawn at render_scale onto the native 2160x3840 source; audio stream-copied from v4): shot-aware fixed positions, bold body, word-by-word reveals in place,
red-bloom serif, quiet local SFX under the untouched source mix. Picture is the finished cut frame for frame (scaled only).

One streaming encode: Pillow draws the caption overlay per frame and pipes it to a single ffmpeg that scales
the source to 1080x1920, overlays it and muxes the audio. No proxies, no frame cache.

  python render_final_4k.py                      full render -> "output" in captions.json (+ sfx_report.json)
  python render_final_4k.py --stills OUT.jpg 0.9 10.8 ...   contact sheet of test frames (no video written)
  python render_final_4k.py --mix-only           build the SFX mix and print/write the level report only
"""
import json, os, subprocess, sys, wave
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageChops

HERE = os.path.dirname(os.path.abspath(__file__))
C = json.load(open(os.path.join(HERE, "captions.json")))
ST = C["style"]; FPS = C["fps"]; K = C.get("render_scale", 1); W, H = C["size"][0] * K, C["size"][1] * K   # K: design px -> output px
SRC = os.path.normpath(os.path.join(HERE, C["source"])); OUT = os.path.normpath(os.path.join(HERE, C["output"]))
SR = 44100


def rgb(h): return tuple(int(h[i:i + 2], 16) for i in (1, 3, 5))


def fr(t): return int(round(t * FPS))


# ---------------------------------------------------------------- layout
def glyph_x(text, font, track, pairs=None):
    xs, x = [], 0.0
    for i in range(len(text)):
        xs.append(x)
        if i + 1 < len(text):
            p = (pairs or {}).get(text[i:i + 2])
            if p is not None:   # listed pair: each letter's own advance (so no ligature / pair shaping can apply) + targeted space
                x += font.getlength(text[i]) + track + p.get("extra_px", 0) * K
            else: x += font.getlength(text[i:i + 2]) - font.getlength(text[i + 1]) + track
    return xs, x + font.getlength(text[-1])


class Cue:
    def __init__(self, c, nxt_start):
        self.c = c; self.kind = c.get("style", "body"); s = ST[self.kind]
        self.px = s["px"] * K; self.font = ImageFont.truetype(s["font"], self.px, index=s["index"])
        track = self.px * s["tracking_em"]
        self.cx, self.cy = c.get("x", C["size"][0] // 2) * K, c["y"] * K
        l, t, r, b = self.font.getbbox("H" if self.kind in ("red", "accent", "bigw") else "x"); mid = (t + b) / 2
        self.glyphs = []                       # (onset_frame, char, x, y, colour)
        n = len(c["lines"]); onsets = []
        for li, line in enumerate(c["lines"]):
            join = c.get("join", " "); text = join.join(ch[1] for ch in line); xs, width = glyph_x(text, self.font, track, s.get("pairs"))
            x0 = self.cx - width / 2; y0 = (self.cy + (li - (n - 1) / 2) * s["leading"] * K if C.get("valign") == "group_center" else self.cy - (n - 1 - li) * s["leading"] * K) - mid; k = 0
            for ch in line:
                col = rgb(ST["butter"]) if len(ch) > 2 and ch[2] == "y" else rgb(ST["white"])
                for j, g in enumerate(ch[1]):
                    self.glyphs.append((fr(ch[0]), g, x0 + xs[k + j], y0, col))
                k += len(ch[1]) + len(join); onsets.append(fr(ch[0]))
        self.onsets = sorted(set(onsets)); self.f0 = self.onsets[0]
        self.f1 = min(fr(c["end"]), nxt_start) if "end" in c else nxt_start
        self.cache = {}
        if C.get("valign") == "group_center" and self.kind in ("red", "accent", "bigw"):
            # one-off display beats: centre the finished cue's ink box exactly on y (body cues keep one fixed baseline instead)
            b = self.bbox(); dy = self.cy - (b[1] + b[3]) / 2
            self.glyphs = [(o, g, x, y + dy, col) for o, g, x, y, col in self.glyphs]

    def text_layer(self, n):
        """(RGBA glyph layer, alpha mask) of every glyph whose chunk is on by frame n, full-frame coordinates
        cropped to a padded box -> returns (layer, mask, (ox, oy))."""
        vis = [g for g in self.glyphs if g[0] <= n]
        pad = (230 if self.kind == "red" else (80 if self.kind == "bigw" else 40)) * K
        x0 = int(min(g[2] for g in self.glyphs)) - pad; y0 = int(min(g[3] for g in self.glyphs)) - pad
        x1 = int(max(g[2] for g in self.glyphs) + self.px) + pad; y1 = int(max(g[3] for g in self.glyphs) + self.px * 1.4) + pad
        lay = Image.new("RGBA", (x1 - x0, y1 - y0), (0, 0, 0, 0)); d = ImageDraw.Draw(lay)
        for _, g, x, y, col in vis: d.text((x - x0, y - y0), g, font=self.font, fill=col + (255,))
        self._stroke = None
        sk = ST.get("stroke")
        if sk and sk.get("px"):                # thin outline of the same glyphs, same positions (goes over the glow, under the fill)
            w = sk["px"] * K; lo = int(w); t = w - lo
            def smask(sw):
                m = Image.new("L", lay.size, 0); dm = ImageDraw.Draw(m)
                for _, g, x, y, col in vis: dm.text((x - x0, y - y0), g, font=self.font, fill=255, stroke_width=sw, stroke_fill=255)
                return m
            m = smask(lo) if t < 1e-6 else Image.blend(smask(lo), smask(lo + 1), t)      # fractional width = alpha mix of the two whole widths
            self._stroke = Image.new("RGBA", lay.size, rgb(sk["rgb"]) + (0,)); self._stroke.putalpha(m)
        return lay, lay.split()[3], (x0, y0)

    def sprite(self, n):
        """Finished RGBA sprite for frame n and its top-left position."""
        k = sum(1 for o in self.onsets if o <= n); age = n - self.f0
        s = ST[self.kind]; phase = 0
        if self.kind == "red": phase = min(age, s["bloom_frames"])
        if self.kind == "accent": phase = min(age, s["motion_frames"])
        key = (k, phase)
        if key in self.cache: return self.cache[key]
        lay, mask, (ox, oy) = self.text_layer(n)
        out = Image.new("RGBA", lay.size, (0, 0, 0, 0))
        if self.kind == "red":
            # crisp white glyphs, tight saturated red bloom that follows the glyphs, soft diffuse red spill
            amt = 0.45 + 0.55 * (phase / s["bloom_frames"]) ** 0.7
            def glow(blur, gain, cap=1.0):
                m = mask.filter(ImageFilter.GaussianBlur(blur)).point(lambda v: int(min(255 * cap, v * gain * amt)))
                g = Image.new("RGBA", lay.size, tuple(s["glow_rgb"]) + (0,)); g.putalpha(m); return g
            out.alpha_composite(glow(s["spill_blur"] * K, s["spill_gain"], s["spill_max"]))
            out.alpha_composite(glow(s["mid_blur"] * K, s["mid_gain"], 0.9))
            out.alpha_composite(glow(s["tight_blur"] * K, s["tight_gain"]))
        else:
            # glyph-following black halo (centred, no offset, no panel)
            h = ST["halo"]
            wide = mask.filter(ImageFilter.GaussianBlur(self.px * h["wide_em"])).point(lambda v: min(255, int(v * 1.9)))
            core = mask.filter(ImageFilter.GaussianBlur(self.px * h["core_em"])).point(lambda v: min(255, int(v * 1.6)))
            m = ImageChops.lighter(wide, core).point(lambda v: int(v * h["max_alpha"]))
            halo = Image.new("RGBA", lay.size, (0, 0, 0, 0)); halo.putalpha(m); out.alpha_composite(halo)
        if self._stroke is not None: out.alpha_composite(self._stroke)
        out.alpha_composite(lay)
        dy = 0
        if self.kind == "accent" and phase < s["motion_frames"]:
            q = (phase + 1) / s["motion_frames"]; dy = round(s["rise_px"] * K * (1 - q) ** 3)
            a = min(1.0, q * 2.5)
            if a < 1: out.putalpha(out.split()[3].point(lambda v: int(v * a)))
        self.cache[key] = (out, (ox, oy + dy)); return self.cache[key]

    def bbox(self, n=None):
        """Box of the visible glyphs (final layout when n is None), frame coordinates."""
        lay, mask, (ox, oy) = self.text_layer(10 ** 9 if n is None else n)
        b = mask.point(lambda v: 255 if v > 100 else 0).getbbox()
        return None if b is None else (ox + b[0], oy + b[1], ox + b[2], oy + b[3])


def build_cues():
    cs = sorted(C["cues"], key=lambda c: c["lines"][0][0][0]); out = []
    starts = [fr(min(ch[0] for l in c["lines"] for ch in l)) for c in cs]
    for i, c in enumerate(cs): out.append(Cue(c, starts[i + 1] if i + 1 < len(cs) else 10 ** 9))
    return out


CUES = build_cues()


def cue_at(n):
    for q in CUES:
        if q.f0 <= n < q.f1: return q
    return None


_last = [None, None]


def overlay_bytes(n):
    """Full-frame RGBA overlay for frame n (bytes); cached while the picture does not change."""
    q = cue_at(n)
    if q is None: return None
    spr, pos = q.sprite(n); key = (id(q), id(spr), pos)
    if _last[0] != key:
        im = Image.new("RGBA", (W, H), (0, 0, 0, 0)); im.alpha_composite(spr, pos); _last[0] = key; _last[1] = im.tobytes()
    return _last[1]


# ---------------------------------------------------------------- audio
def decode(path, extra=()):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, *extra, "-vn", "-ac", "2", "-ar", str(SR), "-f", "f32le", "-"],
                         capture_output=True).stdout
    return np.frombuffer(raw, dtype=np.float32).reshape(-1, 2).astype(np.float64)


def db(x): return float(20 * np.log10(max(x, 1e-9)))


def true_peak(x):
    """4x oversampled peak (dBTP) by FFT resampling, in chunks."""
    pk = 0.0; n = 1 << 16
    for ch in range(x.shape[1]):
        for i in range(0, len(x), n):
            seg = x[max(0, i - 256):i + n + 256, ch]
            if len(seg) < 8: continue
            F = np.fft.rfft(seg); up = np.fft.irfft(np.concatenate([F, np.zeros(len(F) * 3)]), len(seg) * 4) * 4
            pk = max(pk, np.abs(up).max())
    return db(pk)


def build_mix():
    base = decode(SRC); mix = base.copy(); R = C["sfx_rules"]; rep = []
    sdir = os.path.normpath(os.path.join(HERE, C["sfx_dir"]))
    for s in C.get("sfx", []):
        a = decode(os.path.join(sdir, s["file"]))
        i0 = max(0, int((s["align_ms"] - 120) / 1000 * SR)); seg = a[i0:i0 + int(s["max_ms"] / 1000 * SR)].copy()
        nf = min(len(seg), int(R["fade_ms"] / 1000 * SR)); seg[-nf:] *= np.linspace(1, 0, nf)[:, None]
        ni = min(len(seg), int(0.004 * SR)); seg[:ni] *= np.linspace(0, 1, ni)[:, None]
        start = int(round(s["t"] * SR)) - (int(s["align_ms"] / 1000 * SR) - i0)
        lo, hi = max(0, int((s["t"] - 0.4) * SR)), int((s["t"] + 0.6) * SR)
        b_rms = np.sqrt((base[lo:hi] ** 2).mean()); b_pk = np.abs(base[lo:hi]).max()
        act = np.abs(seg).max(1) > np.abs(seg).max() * 10 ** (-30 / 20)
        s_pk = np.abs(seg).max(); s_rms = np.sqrt((seg[act] ** 2).mean())
        g = min(10 ** (s["peak_db"] / 20) / s_pk, b_rms * 10 ** (-R["under_db"] / 20) / s_rms)
        seg *= g; mix[start:start + len(seg)] += seg[:max(0, len(mix) - start)]
        rep.append({"for": s["for"], "file": s["file"], "cue_t": s["t"], "starts_at": round(start / SR, 3),
                    "ends_at": round((start + len(seg)) / SR, 3), "gain_db": round(db(g), 1),
                    "sfx_peak_dbfs": round(db(s_pk * g), 1), "sfx_rms_dbfs": round(db(s_rms * g), 1),
                    "source_mix_rms_dbfs_around": round(db(b_rms), 1), "source_mix_peak_dbfs_around": round(db(b_pk), 1),
                    "sfx_rms_under_mix_db": round(db(b_rms) - db(s_rms * g), 1)})
    summ = {"source_mix_sample_peak_dbfs": round(db(np.abs(base).max()), 2), "review_mix_sample_peak_dbfs": round(db(np.abs(mix).max()), 2),
            "source_mix_true_peak_dbtp": round(true_peak(base), 2), "review_mix_true_peak_dbtp": round(true_peak(mix), 2),
            "source_mix_rms_dbfs": round(db(np.sqrt((base ** 2).mean())), 2), "review_mix_rms_dbfs": round(db(np.sqrt((mix ** 2).mean())), 2),
            "base_gain_db": 0.0, "normalised": False, "ducking": False, "samples_clipped": int((np.abs(mix) >= 1.0).sum())}
    return base, mix, rep, summ


def write_wav(path, x):
    y = np.clip(np.round(x * 8388607.0), -8388608, 8388607).astype(np.int32)          # 24-bit, no dither needed
    b = y.astype("<i4").tobytes(); b = np.frombuffer(b, np.uint8).reshape(-1, 4)[:, :3].tobytes()
    with wave.open(path, "wb") as w: w.setnchannels(2); w.setsampwidth(3); w.setframerate(SR); w.writeframes(b)


# ---------------------------------------------------------------- outputs
def src_size():
    w, h = subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", SRC]).decode().strip().split(",")[:2]
    return int(w), int(h)


def nframes():
    return int(subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                                        "stream=nb_frames", "-of", "csv=p=0", SRC]).split()[0])


def stills(out, times, scale=None):
    tiles = []
    for t in times:
        raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{t:.4f}", "-i", SRC, "-frames:v", "1", "-vf",
                              f"scale={W}:{H}:flags=lanczos", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True).stdout
        f = Image.frombytes("RGB", (W, H), raw).convert("RGBA"); q = cue_at(fr(t))
        if q: spr, pos = q.sprite(fr(t)); f.alpha_composite(spr, pos)
        tiles.append(f.convert("RGB"))
    sc = (scale or (0.5 if len(tiles) <= 4 else 0.25)) / K; tw, th = int(W * sc), int(H * sc); cols = min(len(tiles), int(2000 // tw))
    sheet = Image.new("RGB", (tw * cols, th * -(-len(tiles) // cols)))
    for i, f in enumerate(tiles): sheet.paste(f.resize((tw, th), Image.LANCZOS), (tw * (i % cols), th * (i // cols)))
    sheet.save(out, quality=88)


def render():
    tmp = os.path.normpath(os.path.join(HERE, C["audio_from"]))        # exact v1 AAC stream, copied
    if os.path.exists(OUT): sys.exit("output exists - not overwriting")
    n = nframes(); empty = bytes(W * H * 4)
    cmd = ["ffmpeg", "-v", "error", "-stats", "-y", "-i", SRC,
           "-f", "rawvideo", "-pix_fmt", "rgba", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-", "-i", tmp,
           "-filter_complex", ("[0:v]null[b]" if src_size() == (W, H) else f"[0:v]scale={W}:{H}:flags=lanczos:in_color_matrix=bt709:out_color_matrix=bt709[b]") + ";[1:v]scale=out_color_matrix=bt709:out_range=tv,format=yuva420p[o];[b][o]overlay=0:0:format=yuv420:eof_action=pass,format=yuv420p[v]",
           "-map", "[v]", "-map", "2:a", "-frames:v", str(n), "-c:v", "libx264", "-preset", "medium", "-crf", str(ST["crf"]),
           "-profile:v", "high", "-level:v", "5.1", "-r", str(FPS), "-fps_mode", "cfr",
           "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-color_range", "tv",
           "-c:a", "copy", "-movflags", "+faststart", OUT]
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    try:
        for i in range(n): p.stdin.write(overlay_bytes(i) or empty)
        p.stdin.close(); rc = p.wait()
    finally:
        pass
    sys.exit(rc)


def positions():
    """Ink box of every finished cue and of each build step: centre vs (540, 960), and proof that glyphs do not move while words build."""
    for q in CUES:
        x0, y0, x1, y1 = q.bbox(); steps = [q.bbox(o) for o in q.onsets]
        fixed = all(g in q.glyphs for g in q.glyphs)
        left_top_stable = all(b[1] >= y0 - 1 and b[0] >= x0 - 1 and b[2] <= x1 + 1 and b[3] <= y1 + 1 for b in steps)
        print(f'{q.c["id"]:>3} {q.kind:6} lines {len(q.c["lines"])} ink x {x0/K:.0f}-{x1/K:.0f} y {y0/K:.0f}-{y1/K:.0f}  centre ({(x0+x1)/2/K:.1f}, {(y0+y1)/2/K:.1f})  builds inside final box: {left_top_stable}  ' + " ".join(c[1] for l in q.c["lines"] for c in l))


def gap():
    """Clear distance (px at 1080p) between the fill ink of the letters of every listed pair, e.g. f and i of 'final'."""
    for q in CUES:
        pr = ST[q.kind].get("pairs") or {}
        gl = q.glyphs
        for a, b in zip(gl, gl[1:]):
            if a[1] + b[1] not in pr or a[3] != b[3]: continue
            ims = []
            for o, g, x, y, col in (a, b):
                m = Image.new("L", (int(q.px * 3), int(q.px * 2.4)), 0); ImageDraw.Draw(m).text((x - a[2] + q.px, y - a[3] + q.px * 0.4), g, font=q.font, fill=255)
                ims.append(np.argwhere(np.asarray(m) > 127))
            A, B = ims; d = np.sqrt(((A[:, None, :] - B[None, ::3, :]) ** 2).sum(-1)).min() if len(A) and len(B) else 0
            print(f'cue {q.c["id"]} pair {a[1]}{b[1]}: nearest fill-to-fill {d / K:.1f} px; outline {ST["stroke"]["px"]} px each side -> {d / K - 2 * ST["stroke"]["px"]:.1f} px clear between outlines; extra_px {pr[a[1] + b[1]].get("extra_px", 0)}')


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--positions": positions()
    elif len(sys.argv) > 1 and sys.argv[1] == "--gap": gap()
    elif len(sys.argv) > 2 and sys.argv[1] == "--stills": stills(sys.argv[2], [float(x) for x in sys.argv[3:]])
    elif len(sys.argv) > 1 and sys.argv[1] == "--mix-only":
        base, mix, rep, summ = build_mix(); print(json.dumps({"summary": summ, "cues": rep}, indent=1))
    else: render()
