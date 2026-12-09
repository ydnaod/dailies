# Apartment storytelling style

The full spec for this style, written by the person whose series it was made for. This is the source of truth;
`style.json` is the short form the picker shows. At the end: what was checked against the approved finals.

---

A story-led captioning style for a three-part apartment cleaning series. Match the approved cleaning series, not the alternate tattoo-caption test.

## References

The approved finals are not part of this repo. `template/examples/part-1|2|3.captions.json` hold their exact word timing,
positions and styling, and the beats referred to below are:

- Part 1 — 0:01.2 hook + caption underneath; 0:07.9–0:15.6 oversized apartment captions and red glow; 0:35.5 office talking-head placement; 0:52.3 yellow time emphasis.
- Part 2 — 0:01.5 words building in place over the time-lapse; 0:09.9 red bloom; 0:32.3 large white serif and the outline on a busy background.
- Part 3 — 0:09 / 0:11.3 speaker-side placement in the reveal; 0:22 whispered aside; 0:31.5 styled hesitation; 1:08 / 1:09 ellipsis then “Yeah.”

## Typography and color

These are verified settings from our final renders, in 1080 × 1920 design pixels. Double them for a native 2160 × 3840 export. Our reference is 9:16, 24 fps.

- Body: Helvetica Neue Bold, 54 px, 62 px line spacing, −0.04 em tracking. White #FFFFFF. Use sentence case, short readable phrases, and usually one or two lines.
- Highlights: butter yellow #FFEC80 on the few words that carry the beat. A big time/stakes reveal like “ONE DAY” or “TWO DAYS” uses Helvetica Neue Condensed Bold, 124 px, −0.01 em tracking. Don’t make every highlight huge.
- Big storytelling beats: Bodoni 72 Bold, 150 px, 140 px line spacing, −0.012 em tracking. White fill. For negative adjectives like “Unkempt,” “Unruly,” and “Messiness,” keep the letters white and bloom #FF1224 behind them over about 5 frames. Use the same oversized white serif without red glow for connecting lines like “is kinda…” and “to unpack.”
- Readability: soft black glow hugging each glyph, centered with no directional shadow and no box behind the text. On busy footage, add the Part 2/3 charcoal outline: #1C1C1F, 2.5 px (5 px in 4K). Check tight pairs like fi at full size; disable that ligature/add a little pair spacing if the strokes collide.
- Comedy: a deliberate “uhhh” can use Helvetica Neue Bold Italic, 58 px. A silent reaction can get a single oversized white … (86 px Bold in Part 3).

## Timing and placement

- Most captions hard cut in as spoken. Some land as a complete phrase; others build a word or short chunk at a time. Lay out the finished line first, then reveal it in place: no re-centering, bouncing, sliding, fading, or highlighting every word. Group very fast words if a separate reveal would flash by. Animate only a real emphasis beat: the big yellow accent used a short eased rise of about 5 frames; the red serif uses glow, not moving letters.
- Break phrases at the spoken thought, not wherever the line fits. “My apartment…” → “is kinda…” is the timing. Don’t attach “is” to the earlier line. Verify wording by ear, including meaningful whispers and reactions.
- Talking head: hold one lane close above my hair, not near the bottom. At the opening, put captions below the existing text hook, not over it. Part 1 anchors were roughly y=575 under the hook, y=560 for regular speech, y=450 above the hair in the office, and y=900 for the oversized apartment sequence. Treat these as shot references, not universal coordinates.
- Full B-roll + VO: Part 2 stayed centered at x=540, y=960 for the entire reel. Dialogue: Part 3 opens centered, then anchors captions near whoever is speaking without covering faces. If the speaker is off camera, choose a clear spot. Change placement for a reason, not on every phrase.

## Story, cuts, and sound

- Give the viewer a reason to stay: surprise my wife → the apartment is a mess and time is short → show the work → let her reaction pay it off. Show the visual that proves the line. In a series, don’t replay all the before shots in the process episode.
- Let one cleaning scene play through its transformation before moving on. Use time-lapse or jump cuts within the scene to remove off-camera gaps. For dialogue, start with later takes, cut flubs and dead air, and keep pauses that actually land the joke. Hold framing through a continuous thought; save a push-in or graphic for a real reveal.
- Keep VO/dialogue on top. Preserve the existing music mix if it’s already working. Use short, quiet SFX on a few story beats: a low boom for “Unkempt”/“Messiness,” a Lego crack for “Unruly,” a whoosh for “ONE DAY,” a pop for an object gag, a chime for a payoff, or a tiny confused sound under a real hesitation. In these finals, SFX were kept roughly 11–12 dB below the local source mix. Don’t add a sound for every caption.
- Before export, check the hook doesn’t collide with the captions, the text doesn’t drift or overlap, and the important words and SFX land on the right frames. Export 4K after approval and save it in the project’s working folder.

---

## Checked against the approved finals (7 Dec 2026)

Read from the `captions.json` of each final (`template/examples/` has copies) and from frames of the finals.

Confirmed exactly:

- Body: `HelveticaNeue.ttc` face 1 = Helvetica Neue Bold, 54 px, leading 62, tracking −0.04 em (all three parts).
- Accent: face 4 = Helvetica Neue Condensed Bold, 124 px, tracking −0.01 em, `motion_frames` 5 (with `rise_px` 70, leading 112).
- Big beats: `Bodoni 72.ttc` face 2 = Bodoni 72 Bold, 150 px, leading 140, tracking −0.012 em; red glow rgb 255,18,36 = #FF1224, `bloom_frames` 5. The no-glow version is the `bigw` style.
- White #FFFFFF, butter #FFEC80. Halo: `wide_em` 0.13, `core_em` 0.04, `max_alpha` 0.8, no offset.
- Outline #1C1C1F at 2.5 px in Parts 2 and 3 only; Part 1 has none.
- “fi” handling in Part 3: +3 px on body, +12 px on accent and the serif, ligature off on the white serif.
- “Uhhh…”: face 3 = Helvetica Neue Bold Italic, 58 px (tracking −0.02 em). Ellipsis: Bold, 86 px, Part 3 at 1:07.62–1:08.72, then “Yeah.” at 1:08.72.
- Part 1 anchors: under_hook 575, eye 560, above_hair_office 450, big_beat 900. Part 2: every cue at 540, 960. Part 3: default 540, 960, then per-cue x/y near the speaker.
- 2160 × 3840, 24 fps, `render_scale` 2 on all three.
- SFX: vine-boom on “Unkempt” and “Messiness”, lego-breaking on “Unruly”, whoosh-wind on “ONE DAY” / “TWO DAYS”, comedy pop on object gags, success-chime on the Part 2 payoff, math-meme and cartoon-poke under the Part 3 hesitations. `under_db` is 12 in Parts 1–2 and 11 in Part 3.

Differences and things not confirmed:

- Part 2 at 0:32.3 is “final / presentation” in the big serif: “final” is white, “presentation” is butter yellow, not all white.
- The 0:22 “whispered aside” in Part 3 is the cue “Why don't you let them / (the dogs) out?” in plain body style; nothing in the file marks it as a whisper beyond the parentheses.
- “About 5 frames” for the red bloom and the yellow rise match `bloom_frames` / `motion_frames`; I did not step through the video frame by frame to watch them.
- Story, cutting and by-ear rules are editorial and cannot be checked against files.
- The render scripts in `template/` were not run from this location. To use them, copy one of `examples/*.captions.json` next to them as `captions.json` and point its `source` / `output` / `audio_from` at your own files. They need Python 3 with numpy and Pillow, ffmpeg, and the macOS system fonts Helvetica Neue and Bodoni 72.
