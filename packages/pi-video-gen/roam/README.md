# Pi Video Studio for Pi Roam

## Install from the published package

If you already use Pi CLI, [register its installed package directory with Pi Roam](../README.md#use-one-installation-with-pi-cli-and-pi-roam). This shares one installation and one update path. Choose only one source for `pi-video-gen`.

The published `@amaster.ai/pi-video-gen` package ships a prebuilt `roam/dist` (it does not include `roam/package.json` or a lockfile, so skip dependency installation inside an installed package). From the installed package's `roam` directory:

```sh
pi-roam plugin check "$PWD/dist"
pi-roam plugin install "$PWD/dist"
```

## Build from source

To build only the companion, use Node 24 or later and pnpm 10.18.3. Run these commands from `packages/pi-video-gen/roam` to skip unrelated workspace dependencies and install scripts:

```sh
pnpm --filter pi-video-roam-workbench --filter '@amaster.ai/pi-video-gen...' install --frozen-lockfile --ignore-scripts
pnpm --filter @amaster.ai/pi-shared build
pnpm run build
pi-roam plugin check "$PWD/dist"
pi-roam plugin install "$PWD/dist"
```

The generated `dist/plugin.json` and `dist/package.json` versions are read from the parent `packages/pi-video-gen/package.json`; do not maintain a separate Roam version. The parent package's `prepack` script uses the workspace dependencies to build the companion and packs only `roam/dist` through `chord.plugins`.

Tested on macOS with Pi Roam 1.10.0. A local install links its directory. Keep it in place or copy the complete build to a stable directory first. Check `pi-roam plugin sources` for an old `pi-video-gen` before installing. Remove only its old source if necessary. For a linked build, rebuild and run `pi-roam apply` to update. The Roam SDK is supplied by the host. The plugin check may warn about the hyphenated legacy name and the absence of a development SDK in the distribution.

As the owner, use either **Switch app → Video Studio / 视频工作台** (`appView`) or **+ → Video preview / 视频预览** in a Pi Coding session (`sidePart`). The composer video button also opens the same tab. The editor uses a signed frame with its own CSP. No secondary HTTP server, paid API call or external project script is needed. A development-only standalone view is available with `pnpm run dev`.

In the pane, **引用到对话** becomes available after the active engine has rendered the requested frame, pauses playback, and inserts a text reference (shot, take, 1-based frame and time) in the current composer without attaching media or sending a prompt. Job references include the relative task name and label the time as **预览时间** because a reordered or edited board can differ from the rendered movie. **展开工作台** edits in place without changing the draft. Save before closing the pane or switching apps. Reopen the same session workspace to read the saved version; home has a separate draft. A hidden preview pauses playback. This does not monitor agent tool output or load arbitrary projects automatically.

## Open generated shots

In a Coding session or project with a working folder, choose **任务** (folder icon) in the preview pane or Studio. Select a completed `video_generate` job for one shot or a `video_render` job for the ordered shots from `render-input.json`. Studio reads the saved MP4s through Roam Files on the active machine. The storyboard measures each selected video take, rounds it to the nearest frame at 30 fps, and mutes its audio. A still image occupies four seconds. Selecting another take updates later cuts and the exported timeline. Older drafts measure their saved clips on first open and store frame counts on the next save. If a saved take cannot be measured, Studio keeps the draft editable, labels the take **时长未知** and retains its original four-second slot. Switch to another take or remove the affected one before exporting. Opening a job leaves its inputs and recovery records untouched.

Choose **任务 → 成片** to play the original MP4 with its own sound, cuts and transitions. You can also choose **查看成片** during storyboard review, including after a preview error. This fetches the current output on demand without switching drafts or executing project code. The player has its own seek position. Frame quotes refer to the storyboard only. A compose, timeline, HyperFrames or Remotion job opens directly in the output player.

Studio reads a completed render’s `final_video.mp4` (under `assembly/` for assembled renders) and checks it against the recorded SHA-256 digest. A missing digest, changed file or output above 256 MiB prevents playback. A single generation uses its original `video.mp4` with the existing 64 MiB limit. No QC sample timestamp is used as a cut point.

On first import, Studio verifies each recorded batch shot SHA-256 digest against the downloaded clip. Use localhost or HTTPS for this check. Single clips and older generated shots without a recorded digest still undergo size and decode checks. A saved draft reopens its own copy even if the source later changes.

Choose **任务 → 管理本地草稿** to delete an obsolete job draft in this workspace, including copies whose source folder has moved. Switch away from the active job first. Confirming deletion removes the local media and edits. A revision number remains so older windows cannot save or export stale clips. To reimport a repaired source, delete its old draft and open the job again.

Save before switching. Each workspace, machine, folder and job has its own local draft. Reopening a listed job restores the saved copy. Choose **返回工作区草稿** to return to the original board.

Discovery checks up to 40 candidate folders each in `.video-gen/` and `.video-gen/single/` from the first Roam Files page, prioritizing recently modified directories. For nested or unlisted jobs, enter the exact directory relative to `.video-gen`, such as `campaign/demo` or `single/gen-123` (up to 12 components and 512 characters). Custom output directories still require manual import. Job metadata files are limited to 1 MiB each. A board supports 1–12 shots, up to 64 MiB per clip and 256 MiB in total.

## Workflow

1. Change the opening text or clear it. Move canvas nodes freely. Click a node to keep its incoming and outgoing links highlighted until you click the background or press Escape. Double-click a shot image or use its versions button to open the shot list. In the expanded Chat pane, **引用到对话** inserts the selected node’s text reference into the current draft. It does not send a message or attach local files. Use the map and settings buttons to navigate, bundle, hide or route links around nodes, toggle the grid or pan with a trackpad. Routing falls back to curves when no clear path is available. To change the sequence, use the shot list to reorder, add or remove shots. There are 1–12 shots, with up to 12 takes per shot. New slots start with a sample still.

   Under **分镜 → 参考素材**, import up to 24 local character, scene or prop references per project. Check a reference on each shot that uses it. Uncheck it everywhere to enable removal. These links describe the storyboard and stay with the shot when reordered. Earlier drafts keep their original brief and color links on load. Saving persists references locally with the project. Reference assets are not added to the exported film or sent to a generation provider.
2. Load local JPG, PNG, WebP, MP4 or WebM files (64 MiB per file, up to one hour per video, 256 MiB total for imported visual media). The preview mutes clip audio. It uses a built-in composition in either engine, not arbitrary code from a project directory. WebM export requires FFmpeg and FFprobe with Matroska/WebM support. If the bundled tools lack it, configure `pi-video-gen.ffmpegPath` to a compatible FFmpeg with FFprobe alongside it or convert to H.264 MP4 first.
3. Import mono or stereo audio (up to 16 MiB and 120 seconds per track), set levels and mute tracks, and align a custom track to the playhead. Audio is tied to absolute project time, not reordered with the shots. Switch between system, light and dark with the theme button. Wait for media imports to finish before saving or exporting.
4. Save explicitly with the Save button or Cmd/Ctrl+S before leaving. Each workspace has one draft in this browser profile's IndexedDB, including imported media. Profiles and devices do not sync. Clearing site data removes drafts. Another tab cannot silently overwrite a newer revision. Saving or exporting from an older snapshot is refused; reload or reopen the pane to read the newest saved draft.
5. In review, use Left/Right for one frame (30 fps), Shift+Left/Right for one second. The composition ZIP supports segments of 0.5–300 seconds. Keep the audible mix within the first five minutes for browser export. Download the composition ZIP. Extract it into an empty folder, start Pi there and run `/video-gen compose .video-gen/studio/timeline-input.json` with the default output directory. Use a new folder for each render.
Switching views or closing the pane cancels an unfinished export. If native browser mixing stalls, the UI reports the timeout after 60 seconds and keeps the export locked until that work settles.

Studio exports `bgmVolume: 1` for `media/mix.wav` and loops muted clips to fill their shots. Use the CLI from the same `pi-video-gen` package version, which supports both options. Older CLI builds may attenuate the entire mix or reject short videos. To use a local build without changing installed extensions, build the parent package with `pnpm build` there, then start `pi -ne -e /absolute/path/to/packages/pi-video-gen/dist/index.js` in the extracted folder. This disables other extensions for that process. The FFmpeg timeline recreates the edit, not a pixel-identical capture of the players.

## Verification

Run `node tests/jobs.ts` for offline manifest and path checks and `node tests/draft-revisions.ts` for concurrent saves and deletion in Chrome. For `node tests/job-pane.ts <local-coding-session-url> <storage-state>`, use a disposable session with a completed two-shot render named `demo` (shot IDs `b`, then `a`) a copy of that render at `campaign/demo`, a completed single named `clip` and a copy named `broken` with matching job ID and an undecodable MP4. The test checks shot order, preview readiness and draft isolation across both views.

After building, run `node tests/review.ts` for unequal video lengths, cut points in both players, export, draft reload and output playback. Run `node tests/editor-races.ts` and `node tests/preview.ts` from this folder with Chrome installed. The engine-switch test uses FFmpeg with libx264 on PATH to generate a short local video. They use temporary browser contexts and the built document, without a Roam account. They exercise concurrent edits, stale saves, late downloads, timeline cut points, actual frame colors in both players and fallback after a playback error. A failed preview pauses and shows the selected source, not a rendered result. Switch engines or retry to resume live preview.

Run `node tests/chat-pane.ts <local-coding-session-url> <storage-state>` against a disposable Chinese Pi Roam session to check the menu and composer entries, right-hand placement, draft insertion, pause on tab switch and saved-project round trip with the standalone app.

`pnpm run build` checks the TypeScript editor and emits the standalone Roam plugin. Check the host entry with `pi-roam plugin check dist`. For a disposable Pi only, install the build there, supply a fresh owner Playwright storage state from that isolated instance and a 2–6 second MP4 with FFprobe available, and run `node tests/roam-smoke.ts <port> <storage-state> <mp4-fixture>` with Chrome installed. The test opens the actual app, exercises the themes and the two playback engines, imports video and audio, reopens the saved project and checks the downloaded archive. Never supply a personal browser profile or commit login state.

Sample photos: Unsplash [0](https://images.unsplash.com/photo-1502680390469-be75c86b636f), [1](https://images.unsplash.com/photo-1455729552865-3658a5d39692), [2](https://images.unsplash.com/photo-1509914398892-963f53e6e2f1), [3](https://images.unsplash.com/photo-1500375592092-40eb2168fd21), [5](https://images.unsplash.com/photo-1518837695005-2083093ee35b), [6](https://images.unsplash.com/photo-1473116763249-2faaef81ccda). Both sample audio tracks are locally synthesized. Check [Remotion licensing](https://www.remotion.dev/docs/license/faq) before distribution.

For the full export regression, build the parent package first, put FFmpeg on PATH and append `--render` to the smoke command. It checks the four-shot duration and decoded stereo RMS level against the WAV (less than 1 dB difference). A separate render extends the exported video segment by one second and decodes a frame beyond the source duration to verify looping.
