# Dailies

A review room for AI-edited video. Drop your files in a project, describe the video, and Claude cuts a draft. Watch it,
draw on the frame, leave notes pinned to exact moments, send them — Claude cuts the next version. Repeat.

Everything runs on your own machine: a small Node server with no dependencies, plain files on disk, and whichever coding
agent you already use (Claude Code, Codex, …) doing the editing with ffmpeg and friends.

**Setting it up with an agent:** give your coding agent this repo's link and say *"set up Dailies following AGENTS.md"*.
[AGENTS.md](AGENTS.md) has the exact install and verify steps, and everything the agent needs to act as the editor.

## Prerequisites

- **Node 20+** — nothing to `npm install`.
- **ffmpeg** (with ffprobe) on your PATH.
- **A coding agent** that can run shell commands in this folder.
- *Optional, for the A roll pass:* [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (`whisper-cli`) and a model file
  such as `ggml-small.en.bin` in `models/` — see AGENTS.md, step 5.

macOS is where it has been used; nothing in the server is Mac-specific, but the bundled style templates name macOS fonts.

## Install and run

    git clone <this repo's URL> dailies
    cd dailies
    npm test             # optional: three "ok" lines
    npm start            # http://127.0.0.1:8770

## First project

1. **New project** — name it and describe the video.
2. **Add files** — drag files or whole folders onto the window, or click *Open folder* and drop them into the project's
   `assets/` folder in Finder. Both end up in the same place.
3. **Generate first draft** — sends the brief and file list to your agent.
4. **Review** — pause where something is off. Pick a shape (box `R`, circle `O`, arrow `A`, freehand `P`), drag on the
   frame, type what you want, `⌘↵`. Press `C` for a note about the moment without a mark, or tick *Whole video* for a
   general note. `Space` plays, `←` `→` step one frame (`⇧` for one second).
5. **Send notes to Claude** — the next version appears by itself when it is rendered, with what changed and a reply to
   each note. Older versions and their notes stay viewable.

Before sending, hover a note and click **Edit** to change its text or its time (type a time, nudge by a frame, or
*Use playhead*); the marked-up still is re-taken at the new frame.

**Exports folder** (bottom of the left panel) is where finished exports are copied in addition to the project's own
`exports/` folder. Click *Change* and paste the full path of an existing folder.

**Style** (left panel) picks a saved look for the project; *Choose* shows each style's samples, colours, type and rules.

**Dead zones** (button under the player, or `Z`) overlays where Instagram Reels or TikTok cover the video. The margins
are approximate creator-guide values; they live in `SAFE` in `public/app.js`.

### Connecting Claude

The pill in the top right shows whether an agent session is on the other end. To connect one, open your coding agent in
this folder and say **"listen for Dailies notes"** (AGENTS.md tells it what that means). Notes sent while nobody is
listening simply wait in the queue.

The pill also has a switch, **Start Claude automatically**: with it on, the server starts a headless `claude -p` for each
request by itself. To use another agent or other flags, put `"command": ["your-agent", "--its-flags"]` in
`dailies.config.json` (git-ignored); the request is written to that command's stdin.

### The A roll pass

For talking videos, the **A roll** tab transcribes your takes with Whisper, cuts the silences, groups retakes of the same
line and picks the cleanest one; you trim, reorder and swap takes in a timeline, then **Lock A roll** to turn it into the
first draft. Heavy jobs (Whisper, ffmpeg) always run one at a time.

## Where things live

Everything for a project is plain files in `projects/<name>/` (not in git — back it up yourself):

    brief.md          the description
    assets/           your source files
    drafts/v1.mp4 …   every version
    notes/v1.json     your notes (+ notes/frames/*.jpg, the marked-up stills Claude reads)
    jobs/001/         each request and the packet Claude received
    work/             Claude's edit files between versions

The server only listens on your own machine (127.0.0.1). Nothing is uploaded anywhere by Dailies itself.

`DAILIES_PORT` and `DAILIES_ROOT` change the port and the projects folder.

Styles ship without their sample stills (those are frames of real videos); the picker shows a style's colours, type and
rules either way, and any `styles/<id>/samples/*.jpg` you add locally show up as its gallery.

## License

MIT — see [LICENSE](LICENSE).
