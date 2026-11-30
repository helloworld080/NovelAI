# NAI Diffusion Studio

A local web UI for generating images with **NovelAI's NAI Diffusion V5 Full** model through the official NovelAI API.
Generation runs on NovelAI's servers. You need a NovelAI subscription and API token, and each generation costs Anlas as usual.

No dependencies: requires only Node.js 18+.

## Quick start

```bash
# optional: keep your token on the server instead of in the browser
export NAI_TOKEN=pst-xxxxxxxxxxxxxxxx

npm start
# open http://127.0.0.1:3000
```

If you don't set `NAI_TOKEN`, click **Settings** in the UI and paste your persistent API token
(NovelAI → Account Settings → *Get Persistent API Token*). It is kept in your browser's localStorage and only sent to the local server.

## Windows launchers

Double-click instead of typing commands:

- **`Start NAI Studio.cmd`**: starts the app and opens it in your browser.
- **`Start NAI Studio (Phone).cmd`**: same, with phone access on (the window shows the phone address and access code).

Keep the window open while you use the app; close it to stop. Using a launcher while the app is already running restarts it (the old window closes, a new one opens) without opening another browser tab, so it always runs the latest version. The page also shows a red banner when a restart is needed.
Double-click **`Make shortcuts.cmd`** once to get shortcuts with the app icon (in `Desktop\Folders\Launchers` if you have that folder, otherwise on the Desktop).

## Use it on your phone

Your PC runs the app and your phone opens it over your home Wi-Fi. Generation still happens on NovelAI's servers.

1. On the PC, double-click **Start NAI Studio (Phone)**, or start it in phone mode instead of `npm start`:
   ```bash
   npm run phone
   ```
   The window prints an address such as `http://192.168.1.23:3000` and an **access code** such as `B6R6-AMGC`.
   The first time, Windows may ask whether Node.js can use networks: allow **Private networks**.
2. On the PC, open Settings, paste your token, tick **Let my phone use this token**, and Save. (Or paste the token on the phone instead.)
3. On the phone (same Wi-Fi), open the address and enter the access code. It stays signed in.
4. Optional: *Add to Home Screen* (Safari: Share → Add to Home Screen; Chrome: ⋮ → Add to Home screen) to get an app icon.

The code is saved in `.phone-code` and stays the same between restarts; delete that file to get a new code (this signs out every phone).
Away from home: install [Tailscale](https://tailscale.com) on the PC and phone, then open the PC's Tailscale address the same way.
The PC has to be on with the app running.

## Features

- **Models:** NAI Diffusion V5 Full (default), V5 Curated, V4.5 Full/Curated, V4 Full, or any custom model ID
- **Prompts:** prompt, undesired content, UC presets, and a **Quality tags** picker (V5: Standard / Light / Off; older models: On / Off) that shows exactly which tags get added. Tags are NovelAI's own, added to the end of the prompt like novelai.net does.
- **Tag suggestions while typing** (like novelai.net) in every prompt box: ↑/↓ to pick, Enter or Tab to insert, Esc to close. Free (no Anlas). Also adds Danbooru tags NovelAI's suggester leaves out (marked **D**, with artist / character / series labels; type `artist:` to look up artists). Tags for underage characters are never suggested. Both can be turned off in Settings.
- **Multi-character prompts:** up to 6, each with its own undesired content and optional position grid
- **Image settings:** size presets or custom size (multiples of 64), steps, prompt guidance, guidance rescale, sampler, noise schedule, seed, 1–4 images, Variety+
- **Precise Reference** (V4.5 and V5): add character / style / character & style / outfit (V5) reference images with strength, "Prefer same outfit" (V5) and fidelity (V4.5); "Use as reference" on any result. +5 Anlas per reference per image.
- **Image to image:** drag-and-drop or file picker, strength and noise; "Use as base" on any result
- **Import tags from a Danbooru post:** paste a post link and its tags fill the prompt, sorted into sections (who, looks, clothes, body, expression/pose, setting, lighting, style, artist, rating). Watermark/commentary/resolution tags are left out. On V4.5 / V5 the character's own tags go into a Character box (one character: name, looks, clothes, body, pose; several: a box per name, since Danbooru doesn't say which tag belongs to whom). Undo and Copy buttons (Copy grabs all the tags in one block, and works on phones too, for pasting into other generators). Posts involving minors can't be imported.
- **Import settings from a NovelAI image:** pick or drop a PNG downloaded from novelai.net (or made by this app) to load its prompt, quality tags, UC preset, characters with exact positions, seed, steps, guidance, sampler and size. Reference and base images aren't stored in the file.
- **Results:** history strip; download, reuse seed and reload settings for any past result
- Anlas balance shown in the header, plus a live cost estimate above the Generate button (accounts for size, steps, number of images, img2img strength, Opus free generations and the Opus V5 usage allowance; warns if you don't have enough). After each generation it shows what was actually charged next to the estimate
- Every image is also saved to `outputs/` (turn off with `SAVE_OUTPUTS=0`)
- Form state is remembered between visits; Ctrl/⌘+Enter generates

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `NAI_TOKEN` | – | NovelAI persistent API token (optional if entered in the UI) |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | Where the UI listens. `npm run phone` uses `0.0.0.0`. Devices other than the PC must enter the access code. |
| `ACCESS_CODE` | random, saved in `.phone-code` | Code other devices enter to sign in |
| `ALLOWED_HOSTS` | – | Extra host names to accept (e.g. a Tailscale name). IP addresses, `localhost` and the PC's own name always work. |
| `OUTPUT_DIR` | `./outputs` | Where generated PNGs are saved |
| `SAVE_OUTPUTS` | `1` | Set to `0` to disable saving to disk |
| `NAI_IMAGE_API` | `https://image.novelai.net` | Image API base URL |
| `NAI_ACCOUNT_API` | same as `NAI_IMAGE_API` | Where the Anlas balance is read from (`/user/subscription`). NovelAI moved this off `api.novelai.net` in 2026. |

## About the V5 model ID

NovelAI's public docs don't list the API identifier for V5. The UI uses `nai-diffusion-5-full` (and `nai-diffusion-5-curated`),
following the naming of earlier models (`nai-diffusion-4-5-full`, …). If NovelAI rejects it, choose **Custom model ID…** and enter
the ID the NovelAI web app sends. You can find it in your browser dev tools, Network tab, `generate-image` request, `model` field.

## Project layout

```
server.js         HTTP server: static files + /api/generate, /api/balance, /api/suggest-tags, /api/config
lib/payload.js    Builds the NovelAI generate-image request (txt2img / img2img, V4+ prompt format)
lib/zip.js        Minimal zip reader for NovelAI's zipped image responses
public/anlas.js   Anlas cost estimate (shared by the page and the tests)
public/quality.js Quality tags and UC preset text per model (shared by the page and the server)
public/importmeta.js Reads NovelAI's settings out of its PNGs
public/danbooru.js Sorts a Danbooru post's tags into prompt sections
public/suggest.js Tag autocomplete dropdown for the prompt boxes
public/           Frontend (index.html, app.js, style.css, login.html, icons, manifest)
test/             node:test suite (runs against a mock NovelAI server)
```

```bash
npm test
```

This is an unofficial tool and is not affiliated with NovelAI / Anlatan.
