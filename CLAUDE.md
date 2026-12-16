# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Real-time imageboard (doushio fork) built with Node.js, Redis, SockJS, and Backbone.js. Posts stream live to all connected clients via Redis pub/sub.

## Prerequisites

- Node.js, Redis server, ImageMagick, ffmpeg + ffprobe, pngquant, exiftool
- The imager looks up `identify`, `convert`, `ffmpeg`, `ffprobe`, `exiftool` and `pngquant` by name via `which` once at startup, so swapping a binary requires a server restart
- WebP/AVIF/JPEG XL need an ImageMagick with those delegates (`identify -list format`); stripping their metadata (`DEL_EXIF`) needs a recent exiftool
- `common.js` detects the server by `typeof navigator === 'undefined'`, which is false on Node 21+ (global `navigator`), so the server needs an older Node
- C++ build tools (node-gyp) for native addons (tripcode, APNG detection, perceptual hash)

## Setup

```bash
cp config.js.example config.js
cp hot.js.example hot.js
cp imager/config.js.example imager/config.js
cp report/config.js.example report/config.js
npm install          # also runs `make` to compile C++ addons
npx gulp             # build client JS bundles and CSS
```

## Common Commands

```bash
node server/server.js    # start the server (default port 8000)
node builder.js          # dev server with auto-reload on file changes
npx gulp                 # build all client JS + CSS bundles
npx gulp client          # rebuild only the client JS bundle
npx gulp mod             # rebuild only the mod panel bundle
npx gulp css             # rebuild only CSS from LESS
make                     # recompile C++ native addons (tripcode, imager)
make clean               # remove all build artifacts (state/, www/js/, www/css/)

# staff accounts (run on the server, from the root directory)
node upkeep/account.js list
node upkeep/account.js add <name> <admin|mod>     # asks for a password; empty generates one
node upkeep/account.js passwd <name>
node upkeep/account.js role <name> <admin|mod>
node upkeep/account.js logout <name>              # end all of their sessions
node upkeep/account.js del <name>
node upkeep/account.js import <htpasswd file> <admin|mod>   # keeps passwords
```

There is no test suite or linter configured. `npm test` only runs a smoke test (spawns server, exits when PID file appears).

## Architecture

### Real-Time Wire Protocol

Communication uses SockJS WebSockets with a JSON array wire format: `[msgType, ...data]`. Message type constants (integers) are defined in `common.js` (e.g., `INSERT_POST=2`, `UPDATE_POST=3`, `FINISH_POST=4`). The server dispatcher in `server/okyaku.js` routes incoming messages to handler functions.

### Client/Server Shared Code

`common.js` runs in both environments (detected via `typeof navigator === 'undefined'`). It contains:
- Wire protocol constants
- `OneeSama` class — the post body renderer (parses text markup, dice, embeds, images)
- `FSM` class — finite state machine for connection states
- HTML helpers, text parsing, link detection regex (`ref_re`)

Changes to `common.js` affect both server rendering and client rendering.

### Data Layer (db.js)

All data lives in Redis (v3, callback-based API). `db.js` manages:
- `Subscription` class — per-thread/board Redis pub/sub connections. Each subscription creates its own Redis client in subscribe mode.
- In-memory caches: `OPs{}` (post→thread mapping), `TAGS{}` (thread→board mapping), kept in sync via a `cache` pub/sub channel.
- Auth-filtered channels: `auth:` prefix for mod-visible data (IPs, mnemonics).

### Build System

Gulp 4 concatenates client JS files (defined in `deps.js`) into fingerprinted bundles under `www/js/`. LESS stylesheets compile to `www/css/`. Manifests are written to `state/` for the server to resolve asset URLs.

`deps.js` exports:
- `CLIENT_DEPS` — ordered list of client JS files (concatenation order matters)
- `VENDOR_DEPS` — third-party libraries (jQuery, Backbone, Underscore, etc.)
- `MOD_CLIENT_DEPS` — admin panel client bundle
- `SERVER_DEPS` — server files watched by `builder.js` for restart
- `SERVER_STATE` — hot-reloadable files watched for SIGHUP

### Client Architecture

Client files are **concatenated with no module system**. Top-level `var` declarations are intentional globals shared across files. Do not convert client-side `var` to `const`/`let` at function scope without understanding this — top-level `var` in client files creates cross-file globals. Backbone.js models/collections represent posts and threads.

### Configuration

- `config.js` — static config (ports, boards, rate limits, salts). Requires server restart.
- `hot.js` — hot-reloadable via SIGHUP. Uses `vm.runInNewContext()`. Contains board titles, themes, YouTube API key, FAQ, 8ball answers, tripcodes.
- `imager/config.js` — image processing settings (size limits, formats, thumbnail dimensions). Upload types are enabled by flags: `WEBP`, `AVIF`, `JXL`, `SVG`, `PDF`, `WEBM` (all video containers), `WEBM_AUDIO` (video with sound), `AUDIOFILES`. A missing flag means off. Flags the client needs are whitelisted in `server/state.js` (`clientImager`).
- `report/config.js` — report/email settings.

### Feature Module Pattern

Features follow `<feature>/{server.js, client.js}`:
- `admin/` — moderation panel (ban, delete, move)
- `report/` — post reporting
- `curfew/` — time-based board access restrictions
- `time/` — syncwatch synchronized timers
- `voice/` — audio playback

### Image Pipeline (imager/)

`imager/daemon.js` handles the full upload pipeline: multipart parsing (formidable), file validation, ImageMagick thumbnailing, APNG detection (C++ addon), duplicate detection (hash comparison is a C++ addon), EXIF stripping, audio/video processing (ffmpeg). `imager/db.js` manages Redis keys for image metadata.

`imager/formats.js` holds all format knowledge: the image type table, magic-number sniffing, the audio/video container table with the codecs each container accepts, and `classify()`, which turns ffprobe JSON output into a verdict. To accept another codec or container, edit the tables there.

Key behaviours:
- **Uploads are identified by content, not extension.** The extension only gates what may be uploaded at all. Images are recognised by magic number; anything else goes to ffprobe. The stored extension follows the real type (a WebP named `.jpg` is stored as `.webp`).
- **Containers accept a range of codecs.** MP4 and MOV are one family with a shared codec list, as are WebM and MKV (stored as `.webm` only when all codecs are in the WebM subset). Do not derive the extension from the codec.
- **ffmpeg/ffprobe are restricted** to the accepted demuxers with `-format_whitelist` (plus `-protocol_whitelist file` where the build supports it), which keeps playlist-style formats away from untrusted uploads.
- **Audio and video pose as a PNG still** for the image steps (`image.video` holds the real upload, `image.media_ext` the extension to restore in `got_nails`).
- **Duplicate detection** uses a 256-bit hash stored as 43 chars of unpadded base64. Images and video stills get a perceptual hash from ImageMagick; audio gets a SHA-256 of its decoded samples; a video whose still is blank falls back to a SHA-256 of the file. Changing the ImageMagick hash pipeline or version can shift hashes against those already stored in Redis.
- **Identical uploads share one stored file.** An upload that is byte for byte the same as a stored file (SHA-256, of the upload and of what it is stored as after metadata stripping) is not stored again: the post gets the existing `src`/`thumb`/`mid` names, with its own `imgnm` and `spoiler`. Known uploads skip all processing. Thumbnails exist per kind of post (reply or OP) and are made the first time each is needed. `REUSE_DUPLICATES: false` in `imager/config.js` turns this off. The Redis keys (`imgfile:`, `imgup:`, `imageRefs`) are documented in `imager/db.js`.
- **Browsers can skip the upload.** Before uploading, the client (`claim_known_file()` in `client/posting.js`, used by the file input, drag and drop, and paste) sends the file's SHA-256 to `/upload/known`, gets a salt back, and claims the file at `/upload/claim` with the SHA-256 of salt + file. If the server stored that very upload before, the post is made from the stored files and the usual `alloc` message follows; anything else means upload as usual. The proof is what shows the client really has the file, so a hash alone gets nobody a post. `/upload/known` answers with a salt for unknown files too (a made-up one), so that it does not reveal which files exist. Both routes are served by `imager/daemon.js`.
- **Mods can delete an image everywhere**: `DELETE_IMAGES_EVERYWHERE` ("Del Img All" in the toolbox) removes it from every post using the same stored file, via `Yakusoku.remove_images_everywhere()`. A user deleting their own image, and plain "Del Img", only affect the one post.
- **Image files know which posts use them** (`imgrefs:<dir>/<name>`, a set of post numbers), because posts share them. Never unlink or move a post's image files directly: use the `buryImage` hook (deletion to the graveyard) or `imager.discard_image()` (permanent), passing the post's number. They let go of that post's use and only remove files no post uses any more; doing so twice for one post is harmless. A file with no set predates this and is taken to have one user. `imager.commit_image_alloc()` marks the files as used by `alloc.owner`, which the caller sets to the post's number.
- **Animated images** (multi-frame GIF/WebP/AVIF/JXL, and APNG) are flagged with the `anim` image attribute; `is_animated_image()` in `common.js` decides whether the file itself is used as its thumbnail, with the still as `onerror` fallback.

The extension lists are duplicated for the client, which has no module system: `audio_ext_re`/`video_ext_re` in `common.js` and the file input's accept list in `client/posting.js` must be kept in sync with `imager/formats.js`. New image attributes must be added to `image_attrs` in `imager/index.js`.

### Server Routing

`server/web.js` creates a raw `http.createServer` (not Express for the WebSocket path). Routes registered via `route()`/`add_resource()` helpers. SockJS is mounted for real-time connections. A separate JSON API server runs on `API_PORT` (default 8002) — see `server/api.js`.

Both servers bind to `LISTEN_HOST`. Behind a reverse proxy this should be `127.0.0.1`: the app trusts the proxy for the client address (`TRUST_X_FORWARDED_FOR`), so a port reachable around the proxy lets clients forge it. Routes registered with `route_get` only answer GET, not HEAD. Captcha answers are validated against captchouli on `127.0.0.1:CAPTCHASERVER_PORT` (`report/server.js`).

### Auth

Staff log in at `/login` with accounts stored in Redis (scrypt-hashed passwords), or with a passkey. nginx plays no part in authentication, and the login routes must never grant anything on a bare GET.

- `server/persona.js` — accounts, sessions, passkey storage, login attempt limiting. The Redis key layout is documented at the top of the file.
- `server/login.js` — the `/login`, `/logout` and `/account` routes and their self-contained HTML pages (inline CSS/JS, not part of the gulp bundles).
- `client/staff.js` — the same login and account functions as a panel inside the board, so staff need not leave it. It is deliberately unlisted: it opens by holding down the feedback button (`#feedback`, the banner's mail icon or the "Feedback" link), with Alt+Shift+L, or from the mod toolbox's Account link. It talks JSON to the routes in `server/login.js` (which answer JSON when the request body is JSON) and reloads the page after a login or logout. Its layout, including the phone layout, is `#staffPanel` in `less/base.less`. A change to the login or account flow has to be made in both places.
- `server/webauthn.js` — passkey verification as pure functions with no dependencies. The browser supplies the public key in SPKI form, so there is no CBOR parsing.
- `upkeep/account.js` — CLI to add/remove accounts, reset passwords, change roles and end sessions.

Things to know:
- **Sessions slide**: `check_cookie` extends a session's Redis TTL as it is used (`LOGIN_SESSION_TIME` of disuse ends it). The cookie itself is long-lived; Redis is the authority.
- **`check_cookie` returns only `auth`, `csrf`, `user` and `email`** (the username; audit log entries use it). Callers merge the result into `req.ident`, so never return raw session fields from it.
- **The session cookie is not HttpOnly** because the client sends `document.cookie` over the websocket in `SYNCHRONIZE` to authenticate the connection. A websocket keeps its identity until it reconnects, even if the session is ended.
- **Passkeys are bound to `MAIN_SERVER_ORIGIN`** from `imager/config.js` (or `LOGIN_ORIGIN` in `config.js`): the origin must match exactly and its host is the WebAuthn relying party ID. They need HTTPS (or localhost).
- **Expired sessions**: a request with a dead login cookie gets `req.ident.staleLogin`, and `server/render.js` shows a "session expired, log in again" notice linking back to the current page.
- State-changing account routes are POST with the session's CSRF token and an Origin check.

IP-based access control (bans, timeouts, suspensions) is managed in `server/caps.js` using sorted arrays from Redis.

### Hot Reload

Sending SIGHUP to the server process re-evaluates `hot.js` and triggers a gulp rebuild. `builder.js` (dev server) watches all dependency files and sends SIGHUP or restarts the server automatically. `server/kill.js` provides a programmatic way to send SIGHUP.

## Local Notes

Notes about the live deployment (server access, layout, deploy steps) are kept out of this public repository, in `.pi/APPEND_SYSTEM.md`. That file is git-ignored and loaded automatically by pi once the project is trusted. Put anything specific to a particular server there, not here.
