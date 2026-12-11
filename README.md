<div align="center">

# Tau Mirror Web

**English** · [简体中文](./README.zh-CN.md)

A browser interface for the [Pi](https://github.com/earendil-works/pi) coding agent.

Run Pi in the terminal, open Tau in a browser, and continue the same conversation from your desktop or phone.

</div>

## In one sentence

Tau Mirror Web is a browser UI for Pi with two ways to run:

- **Mirror** (the Pi extension): mirrors the Pi session running in your terminal. The terminal and browser use the same session, model, tools, and events.
- **Hub** (`tau serve`): a small always-on server that runs several Pi sessions side by side, keeps them alive without a terminal or a browser, and serves them all on one port.

## Why use it?

- Keep Pi running in your normal terminal workflow.
- Read and send messages from a more comfortable browser UI.
- Open the same session on a phone with `/qr`.
- Inspect tool calls, thinking blocks, context usage, and errors instead of guessing what happened.
- Configure OpenAI-compatible providers without editing model configuration by hand.
- Continue historical sessions while keeping the complete history available.
- Run several sessions in parallel and leave them working after you close the tab (hub).

## Quick start

### Install from GitHub

```bash
pi install git:github.com/TaoXiaoBai/tau-mirror-web
```

Start Pi normally, then open the URL shown by Tau. The default address is:

```text
http://localhost:3001
```

### Run a local checkout

```bash
git clone https://github.com/TaoXiaoBai/tau-mirror-web.git
cd tau-mirror-web
```

In Windows PowerShell, point Pi at the local web files before starting it:

```powershell
$env:TAU_STATIC_DIR = (Resolve-Path .\public)
pi
```

You can also configure the extension path in `~/.pi/agent/settings.json`.

### Use a phone

Run `/qr` in Pi and scan the displayed QR code. The phone must be able to reach the computer running Pi. If you expose Tau beyond localhost, read the security notes below first.

## Hub: persistent, parallel sessions

The mirror lives inside one Pi terminal: one session, gone when the terminal closes. The hub removes both limits.

```bash
# from a checkout
node bin/tau.mjs serve

# or without cloning
npx github:TaoXiaoBai/tau-mirror-web serve
```

Inside Pi, `/tau-hub` prints the exact command for your installation. Then open `http://localhost:3000`:

- **Running** lists every live session with its state (working / idle), folder, and whether a dialog is waiting for you.
- **New session** starts Pi in any folder; **History** resumes a saved session. Each one is its own headless `pi --mode rpc` process, so they run at the same time.
- Sessions keep running when the browser disconnects. Close the tab, come back later, or open the same session from your phone.
- Pi terminals that already run the Tau extension show up in the same list.
- Questions raised by extensions in a headless session (`select`, `confirm`, `input`, `editor`) appear as cards in the conversation and are answered there; widgets and status lines they set are in the extension panel. See [What extensions show](#what-extensions-show).

| Option | Default | Description |
|---|---:|---|
| `--port` / `TAU_HUB_PORT` | `3000` | Port for the hub |
| `--host` / `TAU_HUB_HOST` | `127.0.0.1` | Bind address |
| `--token` / `TAU_HUB_TOKEN` | none on loopback | Access token. Required off loopback; generated and printed if you do not set one |
| `--allowed-host` / `TAU_ALLOWED_HOSTS` | — | Another name the hub may be opened under, such as a domain or a tunnel (repeatable). See [Security](#security-and-network-access) |
| `--pi-bin` / `TAU_PI_BIN` | `pi` | Pi executable, or the path to its `.js` entry |
| `--pi-arg` | — | Extra argument for every Pi process (repeatable) |
| `--idle-minutes` | `0` | Stop sessions idle with no browser attached for this long; `0` keeps them |
| `--qr` | off | Print a QR code for the access link |
| `--no-update-check` / `TAU_NO_UPDATE_CHECK=1` | checks | Do not look for a newer version at startup |

Sessions that were opened but never given a prompt are stopped after ten minutes without a viewer.

### Status, stop, update

```bash
node bin/tau.mjs status     # hubs running on this computer, and their sessions
node bin/tau.mjs stop       # stop the hub and the Pi processes it started
node bin/tau.mjs update     # update Tau itself
```

(With `npx`, write `npx github:TaoXiaoBai/tau-mirror-web status`, and so on.)

- **`status`** lists each hub with its address, version and sessions; `--json` prints the same for scripts. It exits with 1 when no hub is running. A running hub leaves a small note in `~/.pi/tau-hub/` (readable only by you) so that `status` and `stop` can find it.
- **`stop`** asks the hub to shut down and waits until it has. Conversations are saved and can be resumed from **History**. With several hubs running, `--port 3000` picks one; without it, all are stopped. Pi terminals are not touched.
- **`update`** first says whether a newer version exists (`--check` stops there, with exit code 10 when there is one). Then it updates the copy it runs from: `git pull --ff-only` and `npm install` in a git checkout, `pi update --extensions` when Pi installed it. Restart the hub and Pi afterwards. A copy that is neither cannot update itself, and says so.
- **At startup** the hub looks once for a newer version (one request for `package.json` on `raw.githubusercontent.com`, nothing about you is sent). If there is one, it prints a line and the hub page shows a notice. `--no-update-check` turns this off.

### Docker

The repository has a `Dockerfile` for the hub: Node 22, Pi, git, ripgrep and Tau, running as an unprivileged user.

```bash
docker build -t tau .
docker run -d --name tau -p 3000:3000 \
  -v tau-pi:/home/tau/.pi \
  -v "$PWD":/work \
  tau
docker logs tau        # the access link, with its token
```

- `/home/tau/.pi` holds Pi's settings, sign-ins and sessions; keep it in a volume or they are gone with the container. `/work` is the project the sessions work on.
- In a container the hub listens on all addresses, so it always asks for a token. Set your own with `-e TAU_HUB_TOKEN=…`, or take the generated one from `docker logs`.
- `http://localhost:3000` works as it is. To open the hub under another name (a server's host name, a domain, a tunnel), list that name: `-e TAU_ALLOWED_HOSTS=tau.example.com`. See [Security](#security-and-network-access).
- API keys go in as environment variables (`-e OPENAI_API_KEY=…`), or sign in from **Settings → Accounts and models**; the sign-in is stored in the volume.
- `--build-arg PI_VERSION=1.9.0` pins the Pi version. The image does not check for updates by itself: rebuild it to update.
- `docker exec tau node /opt/tau/bin/tau.mjs status` shows the sessions; `docker stop tau` shuts the hub down cleanly.
- Files the agent writes in `/work` belong to the container's user (uid 1000 unless you change it with `--user`).

`.github/workflows/docker-publish.yml` builds the image for amd64 and arm64 and pushes it to GitHub's registry (`ghcr.io/<owner>/tau-mirror-web`) when a `v*` tag is pushed or when it is started by hand. Delete that file if you do not want images published.

## What is included

### Conversation UI

- Streaming assistant responses
- Markdown and mathematical formulas
- Copy buttons and image paste / drop
- Reasoning shown where it happened: live with a timer, folded once the answer starts, formatted when opened; also for models that send it inline as `<think>` tags or withhold its text
- Tool cards. Once a turn is finished, a run of two or more tool steps is folded into one line, such as "5 tool steps · bash ×5 · total $0.0027", which opens again with a click; the total is the cost of the model calls that made those steps. **Settings → Conversation → Fold the tool steps of finished turns** turns this off.
- Past compactions marked in the history, with the summary the model continued from
- Very long sessions: history loads a page at a time in both directions, and a session can be continued in a fresh file (`/tau-rollover`) without losing sight of the old one
- Errors displayed directly in the conversation
- Queued follow-up messages while Pi is working. **Settings → Sending and network** chooses what a message sent in the meantime does: wait in the page until the answer is done (the default, and it can still be removed), steer the current turn, or follow it
- Output-safe prompts and panels that dynamically leave room for the latest response
- Fluid layouts for phones, portrait/landscape tablets, laptops, and ultrawide desktops
- Jump-to-latest control with stable history scrolling
- Lazy loading for older history and expensive content
- Syntax highlighting for code blocks, loaded per language on demand
- `/` completes the session's slash commands (extension commands, skills, prompt templates) and runs them; `@` completes workspace file paths
- Optional system notification when Pi finishes or needs an answer while the tab is in the background (**Settings → Conversation**). With notifications on, you choose which kinds you get: finished answers, questions for you, errors
- **Edit from here**: the pencil on one of your messages takes the session back to just before it and puts its text in the composer. What you send becomes another branch of the same session; the earlier one is kept, and a `‹ 2 / 3 ›` switch above the message moves between the versions. Nothing is copied to a new session file (the **Fork** quick action still does that when you want a separate session). A branch made with `/tree` in the terminal shows up the same way. Images of the edited message are not put back in the composer.
- **`#` attaches another session**: type `#` in the composer, pick a session, and its transcript goes along with your message as context (up to five). The model is given questions, answers, tool calls with short results and the latest compaction summary, shortened from the middle to about 24,000 characters (`TAU_SESSION_REF_MAX_CHARS`). In the conversation it is a small card that opens to show exactly what was sent. A session with a single message is not offered, as in the session list.

### Models and providers

The model picker is also the provider manager:

1. Open the model menu.
2. Choose **Add a provider**, or select **Edit** beside an existing provider.
3. Enter the base URL and API key.
4. Test and save the provider.
5. Tau fetches its models and makes them available to Pi.

OpenAI-compatible endpoints are supported. Leading-slash model IDs are preserved, so an ID such as `/CN/gpt-4o` remains exactly `/CN/gpt-4o`.

**Settings → Accounts and models** covers the providers Pi knows by itself (OpenAI, Google, GitHub Copilot, OpenRouter and the rest of its list):

- **Sign in** with a subscription account. Tau shows what the provider's sign-in asks for, step by step: a page to open, a device code to type there, a choice between methods, a code or address to paste back. When the browser is not on the computer that runs Pi, the page a provider redirects to will not load; paste its full address instead, as the hint under the field says.
- **Set an API key**, change it or remove it.
- **Sign out.**
- **Models**: list a provider's models, **Test** one (a real request of a few tokens, reporting how long the answer took or the provider's error), and **Use** one for the current session.

Credentials are stored by Pi in `~/.pi/agent/auth.json`, the same file `/login` writes in the terminal, so both interfaces see the same accounts. A key or token is never sent back to the page. This needs a Pi version that exposes sign-in to extensions (1.9 does); on an older one the pane says so.

### Plan Mode

The web UI mirrors Pi's authoritative Plan Mode state. It supports planning, execution, pause-after-turn, resuming from unfinished work, stopping, staying in plan mode, and refining a plan. Progress recognizes `[DONE:n]`, checked steps, and localized completion text. If context compaction happens between execution steps, the plan is preserved and resumes afterward. Tool permissions change with the real backend state rather than an optimistic browser-only toggle.

### Context compaction

Manual compaction, threshold compaction, and overflow recovery expose an authoritative backend state. Messages can still be submitted from the web while compaction runs: Tau confirms them into a server-owned queue, delivers them to Pi in order afterward, and reports delivery failures instead of showing a false success. On completion, Tau immediately shows Pi's `estimatedTokensAfter` as a labeled post-compaction estimate, then replaces it with fresh authoritative usage after the next model response instead of retaining the old pre-compaction number. The **Settings → Conversation** auto-compaction toggle persists Pi's real `compaction.enabled` setting.

### Save tokens

**Save tokens** is available in the top toolbar and in **Settings → Conversation**.

It is intentionally conservative: enabling it turns thinking off and remembers the previous thinking level. Disabling it restores that level. It does not truncate history, rewrite prompts, disable tools, or force a provider-specific output limit.

### Sessions

- Browse and search historical sessions, grouped by project or, with the switch above the list, by date (today, yesterday, last 7 days, last 30 days, earlier).
- Restore a previous session when you want to continue it.
- Rename historical sessions persistently.
- Delete only stopped historical `.jsonl` sessions from the allowed Pi sessions directory.
- Keep the full history available through paging instead of silently truncating it. Very long blocks in the live view are shortened with a **Load full content** button; images load on demand.
- **Fork** from any earlier message (quick actions menu): Pi branches into a new session that keeps everything before that message and puts the message back in the composer.

### Themes

Six built-in themes, and your own: **Settings → Appearance → New theme** starts from a built-in theme and lets you change a few colors, the chat text size and the fonts, with a live preview. Custom themes are kept in the browser and can be exported and imported as JSON. Theme colors are tokens defined in one file; see [docs/theming.md](docs/theming.md) for the token reference and the theme file format.

### Files: preview and upload

The folder icon in the header opens the project's files (a side panel on wide screens, a sheet on tablets and phones).

- Click a file to **preview** it: source with line numbers and syntax highlighting, rendered Markdown (with a switch to its source), images, audio, video, PDF, and a readable text view of Word `.docx` files (headings, paragraphs, lists, tables). Anything else offers a download. Text previews stop at 2 MB and say so.
- The preview **reloads by itself** when the file changes on disk and keeps its scroll position, so you can watch a file while Pi edits it.
- **File references in answers are links.** `src/app.ts:42` or `lib/util.mjs:10-14` in an answer opens that file at that line, with the lines marked. A bare path in inline code works too; a name that matches no file says so instead of opening something else.
- **Upload** with the arrow button or by dropping files onto the list; they land in the folder being shown. An existing name asks before it is replaced. The size limit is 200 MB per file (`TAU_UPLOAD_MAX_MB`).
- The `+` beside a file inserts its path into the message.

### Packages and skills

**Settings → Packages and skills** drives Pi's own package manager, so the page and `pi install` / `pi remove` / `pi update` in a terminal work on the same list.

- **Install** a package from npm (`npm:@scope/name`), a git repository (`git:github.com/user/repo`, or its URL) or a folder on the computer, for yourself or for the current project. **Update** one or all, **remove** one.
- **Skills**: every skill Pi found, with where it comes from. Switch one off or on (stored the way `pi config` stores it), read its `SKILL.md`, write a new one in the page, delete one of your own. Skills that come from a package are switched off rather than deleted.
- A running session picks changes up when Pi reloads; the pane offers **Reload now** after each change.

Packages run code with your permissions, and skills tell the model what to run. Install only what you trust. If Pi has not marked the project as trusted, its project-level packages and skills are not loaded and the pane says so.

### What extensions show

Other Pi extensions can put things on the page.

- **Questions.** Under `tau serve`, where there is no terminal, `ctx.ui.select / confirm / input / editor` appear as cards in the conversation. Several can be open at once, a time limit is shown counting down, and an answered card stays where it was with the answer on it. A second browser window shows the same question and is told when it has been answered. (In a Pi terminal those questions are asked by the terminal, as before.)
- **Widgets and status lines** set with `ctx.ui.setWidget` and `ctx.ui.setStatus` under `tau serve` are listed in the extension panel; its button appears in the header while there is something to show. `setTitle` names the browser tab and `setEditorText` fills the composer.
- **Cards of their own**, in any mode. An extension posts a card over Pi's shared event bus and gets the answer back the same way:

```ts
pi.events.emit("tau:card", {
  id: "deploy",                       // letters, digits, . : _ -
  title: "Deploy to production?",
  body: "**3** services changed.",    // Markdown, rendered like a chat message
  options: [{ value: "yes", label: "Deploy" }, { value: "no", label: "Not now" }],
  // input: { placeholder: "reason", multiline: false },   // a text answer instead of, or beside, choices
  placement: "conversation",          // or "side" for the extension panel
  source: "deployer",                 // shown as "from deployer"
});
pi.events.on("tau:card:response", ({ id, value }) => { /* "yes" | "no" | typed text */ });
pi.events.emit("tau:card:close", { id: "deploy" });
```

A card without `options` or `input` is a notice. Sending the same `id` again replaces the card; an answered card keeps its answer on screen until the extension replaces or closes it. Open cards are shown to windows that connect later, and at most 40 are kept.

### Git worktrees

Folders that are checkouts of one git repository share a group in the session list, each under its branch. The branch icon on the group's header opens the worktree manager:

- **Switch** to a worktree: Tau joins a session already running there, otherwise resumes the most recent one recorded there, otherwise starts a new one. Under `tau serve` each worktree gets its own Pi process, so several can work side by side.
- **Create** one for a new branch (from the current commit or any starting point) or for an existing branch. It goes next to the repository (`<repo>-<branch>`) unless you give another folder.
- **Remove** one. The folder is deleted; the branch, its commits and the sessions recorded there are kept. A worktree with uncommitted changes asks a second time, and one with a running session is refused.

Only repositories that already have sessions, or the one the current session is in, can be managed this way.

### Git changes

The branch icon in the header opens a read-only view of the working tree: changed files with their status, and a per-file diff against the last commit. The badge shows how many files changed and refreshes when a run finishes. On a wide window, **Side by side** puts the old text on the left and the new on the right, with changed lines facing each other; the choice is remembered.

### Appearance and language

The six color themes remain selectable. **Settings → Appearance → Color mode** can keep the selected theme, follow the operating system, stay light/dark, or switch by local time. Time mode uses a dark theme from 19:00 to 07:00 and restores the preferred light theme during the day.

The interface comes in English, Simplified Chinese (简体中文), Traditional Chinese (繁體中文) and Korean (한국어). On first visit it follows the browser / system language: Taiwan, Hong Kong and Macau locales get Traditional Chinese, other Chinese locales Simplified, Korean gets Korean, everything else English. Change it in **Settings → Language**; the change applies at once. Traditional Chinese and Korean are separate files that are fetched only when one of them is the language in use.

### Sending and network

**Settings → Sending and network** holds three things:

- **While Pi is answering**: what a message you send then does (see *Conversation UI* above). This is kept in the browser.
- **How Pi delivers queued messages**: Pi's own `steeringMode` and `followUpMode` (one at a time, or all at once), the same settings its terminal uses. A running session picks a change up after Pi reloads; the page offers to do that.
- **Network proxy**: Pi's `httpProxy` setting, used for its requests to model providers. `http://` and `https://` proxies are accepted; a password in the address is never sent back to the page. Pi reads it at startup, so restart Pi (or start a new session under `tau serve`) after changing it.

## Configuration

Tau can be configured with environment variables or the optional `tau` block in `~/.pi/agent/settings.json`.

| Environment variable | Default | Description |
|---|---:|---|
| `TAU_MIRROR_PORT` | `3001` | HTTP and WebSocket port |
| `TAU_HOST` | `127.0.0.1` | Bind address; set `0.0.0.0` explicitly for authenticated LAN access |
| `TAU_STATIC_DIR` | bundled `public/` | Use a different directory for the web UI |
| `TAU_DISABLED` | `0` | Set to `1` to disable automatic startup |
| `TAU_USER` / `TAU_PASS` | empty | Enable HTTP Basic Authentication |
| `TAU_UPLOAD_MAX_MB` | `200` | Largest file the page may upload |
| `TAU_ALLOWED_HOSTS` | empty | Extra host names the page may be opened under, separated by commas (`*.example.com` for subdomains). Also `"allowedHosts"` in the `tau` block |
| `TAU_SESSION_REF_MAX_CHARS` | `24000` | How much of a session attached with `#` is given to the model |

Example:

```json
{
  "tau": {
    "port": 3001,
    "user": "pi",
    "pass": "change-me"
  }
}
```

Useful Pi commands:

```text
/tau        Show or open Tau
/tau-start  Start the mirror server
/tau-stop   Stop the mirror server
/qr         Print a QR code for another device
```

Providers configured through the web UI are stored in:

```text
~/.pi/agent/models.json
```

After upgrading the extension, fully restart Pi so backend and RPC changes are loaded. `/reload` is not sufficient for new backend behavior.

## Security and network access

Tau runs inside your Pi process and can expose access to your conversations and tools. It binds to loopback by default:

```powershell
$env:TAU_HOST = "127.0.0.1"
```

If you bind to `0.0.0.0` or access Tau from another device:

- Set `TAU_USER` and `TAU_PASS`, or configure equivalent credentials in Pi settings. Without enabled authentication, Tau refuses the requested non-loopback address and safely falls back to `127.0.0.1`.
- Use a trusted private network.
- Do not forward the port to the public internet without an additional secure proxy and authentication layer.
- Treat the browser URL and QR code as access to your Pi session.

**Allowed hosts.** Tau and the hub answer only when the request names an address they expect in its `Host` header: `localhost`, `127.0.0.1` and `[::1]` always; this machine's own addresses and host name when listening beyond loopback; and any name you list in `TAU_ALLOWED_HOSTS` (or `--allowed-host` for the hub). This is checked before the password or token, and also when there is none. It is what stops a website from reaching a Tau on your machine by pointing a domain of its own at `127.0.0.1` (DNS rebinding): such a request arrives under the website's name and gets a 403. If you open Tau through a domain, a tunnel or a reverse proxy (for example a Tailscale name), add that name, e.g. `TAU_ALLOWED_HOSTS=*.ts.net`; the 403 page shows the exact name to add. `TAU_ALLOWED_HOSTS=*` switches the check off.

The hub has its own login. On loopback it needs none. On any other address it requires a token (`--token`, or one is generated and printed); the link it prints signs you in and sets an `HttpOnly` cookie. Hub-managed Pi processes listen on loopback only and reject requests that do not carry a per-session secret known only to the hub, so the hub's login cannot be bypassed by connecting to a session's port directly. The hub can start Pi in any folder you can read, so give its link only to people you would give a shell.

Session file operations are restricted to `.jsonl` files inside Pi's sessions directory. Running sessions cannot be deleted. File browsing, previews, and native open actions are jailed to the active workspace. HTTP and WebSocket requests are origin-checked and size-limited.

File previews are served so that they cannot act as a page of Tau: only types a browser can display are sent inline, each in a sandbox with no scripts, and everything else as a download; an uploaded `.html` or `.svg` therefore cannot run code in your session. Uploads are written to a temporary name and renamed when complete, and names with path separators or reserved names are refused. Sign-in and package changes go through the same authentication and origin checks as every other request; anyone who can reach the page with your credentials can install a package, which runs code, so the advice above about exposing Tau applies with more weight.

The optional `extensions/imessage-bridge.ts` requires `BB_PASSWORD` and `BB_PHONE` environment variables; it contains no default credentials or personal recipient.

## How it works

```text
Pi TUI  <──>  Pi process + Tau extension (HTTP / WebSocket)  <──>  Browser
```

The extension subscribes to Pi events and broadcasts state and streaming updates to connected browser tabs. Browser actions are sent back through the extension and Pi's normal APIs, so the terminal and web UI remain two views of one session.

```text
Browser  <──>  Tau hub  ──┬──>  pi --mode rpc + Tau extension   (session A)
                          ├──>  pi --mode rpc + Tau extension   (session B)
                          └──>  Pi TUI + Tau extension          (your terminal)
```

The hub starts headless Pi processes, proxies `/w/<port>/…` to each one's Tau extension, and stays up when browsers and terminals go away. The UI is the same in both modes.

## Troubleshooting

### The page is blank or shows old UI

- Hard-refresh the page with `Ctrl+F5`.
- Close and reopen the browser tab.
- If backend behavior changed, fully quit and restart Pi.

### "This page was opened as …, which is not one of the addresses it expects"

Tau refused the address in the browser's address bar. Add it to `TAU_ALLOWED_HOSTS` (or `--allowed-host` for `tau serve`) and restart; see [Security](#security-and-network-access).

### The browser cannot connect

- Confirm Pi is running.
- Open the address printed by `/tau`.
- Check that the port is not blocked by Windows Firewall.
- For phone access, confirm both devices are on a reachable network.

### A provider is not visible

Open the model picker and use **Refresh models**. Check the provider base URL, API key, and `/v1/models` compatibility. Existing providers in `models.json` remain editable from the picker.

### A long session feels slow

Tau loads the newest messages first and fetches older history on demand. This keeps the first usable paint fast while preserving complete history. Very large images or tool results may take longer when opened.

## Performance

Measured with `scripts/bench.mjs` on 300 synthetic sessions (129 MB), same machine:

| | 1.1.0 | 2.x |
|---|---:|---:|
| First page load, bytes on the wire | 522.9 KB | 165.2 KB |
| Session list, repeat request | 205 ms | 10 ms |
| Session list, first request after a restart | 1898 ms | 32 ms |
| Search, rare term | 553 ms | ~210 ms |
| Search, no match | 474 ms | ~125 ms |
| Search, common term (result cap reached early) | 8 ms | ~27 ms |
| State snapshot with one 300 KB image in view | 596.2 KB | 196.3 KB |
| Streaming a 1,047-character answer | 186 frames, 196.7 KB | 16 frames, 3.1 KB |

The first-load figure is from 2.6.0 (the file viewer, the two settings panes and extension cards load on first use, with their own styles and text); the other rows were measured on 2.0.0 and that code has not changed since. The very first session list after upgrading still parses every file once (about 1.5 s here) and then persists what it learned. Search now orders results newest-first, which costs a little when a common term fills the result cap immediately. The streaming row was measured against the bundled mock provider, which emits tokens faster than a real model; with a real model fewer deltas are merged per frame, while the saving from no longer resending the whole message with every token stays.

Drawing a long answer while it streams, 2.1.0 against 2.2.0. Headless Chrome with the CPU slowed four times, the bundled mock provider sending about 5,000 characters a second, the view kept at the end of the conversation in both:

| | 2.1.0 | 2.2.0 |
|---|---:|---:|
| 64 KB of prose and lists: frames drawn | 222 | 602 |
| …95th-percentile frame | 200 ms | 67 ms |
| …longest pause | 386 ms | 89 ms |
| 84 KB code block: time spent in layout | 2.8 s | 1.0 s |
| 62 KB of mixed content (code, tables, formulas): frames drawn | 174 | 374 |
| …95th-percentile frame | 317 ms | 100 ms |
| …longest pause | 490 ms | 161 ms |
| 45 KB of reasoning, then an answer: time spent in layout | 3.2 s | 0.75 s |

These are single runs and move by 10–20% from one run to the next. Finished blocks are rendered once and never again, text that is still growing is laid out in chunks, and blocks that have scrolled away are skipped until they come back into view. What is left grows with the number of blocks in the answer, so a very long answer on a slow device still drops frames, and when a very large code block closes it is highlighted and laid out in one go (about half a second here for 1,500 lines at the slowed speed, the same as in 2.1.0). Without the slowdown, at about 20 KB per answer, neither version drops frames; the new one spends 28–56% less time in script and layout across the three cases.

### Long sessions

Pi keeps a whole session file in memory and walks all of it on every turn, so a session costs more the longer it gets, whatever interface is in front of it. Measured with Pi 1.9.0 on synthetic sessions (`scripts/gen-long-session.mjs`, about 13 KB a turn, a compaction every 60 turns), 7.8 GB of memory:

| Session file | 26 MB (7M tokens) | 267 MB (70M) | 1.35 GB (355M) | 8.1 GB (2,130M) |
|---|---:|---:|---:|---:|
| Pi ready after start | 0.5 s | 1.6 s | 7.8 s | does not fit: killed at 5.9 GB |
| Pi memory | 0.16 GB | 0.44 GB | 1.8 GB | n/a |
| Next turn, until the first token | 0.25 s | 0.8 s | 4.6 s | n/a |
| Continued in a fresh file: Pi ready / memory / first token | | | 0.4 s / 0.12 GB / 0.24 s | 1.0 s / 0.12–0.18 GB / 0.24 s |

What Tau does about it:

- **Continue in a fresh file.** After a compaction the model only sees the summary and what came after it. `/tau-rollover` writes a new session file that starts at that point and switches to it; Pi builds the same model context from it as from the original (checked with Pi's own `buildSessionContext` at three sizes). The old file is not modified, and scrolling up in the new session carries on into it. Past 256 MB the interface offers this by itself (`TAU_LONG_SESSION_MB` changes the size), and the hub asks before opening a file larger than 1 GB or than a quarter of the machine's memory (`TAU_HUB_LARGE_SESSION_MB`). Writing the new file took 1.4 s for the 8.1 GB session and produced 0.9 MB. A session with no compaction, or whose current branch does not run through its latest one, cannot be cut this way and says so.
- **Nothing Tau does itself reads a whole file.** The session list took 24 s to appear with a 26 MB session in it and did not answer within five minutes with a 267 MB one (a rename was searched for by re-reading everything already passed on every block); it now takes 0.05–0.13 s at every size above, 0.1 s with the 8.1 GB file. A page of history takes 5–35 ms at any depth. The answer to "how full is the context", which Pi computes by walking the session, is kept until the session changes.
- **The page stays light.** Older history is mounted in page-sized containers that the browser skips while they are off screen, and messages that arrive live are moved into such containers as they age. With 2,600 messages loaded, streaming another answer spent 0.16 s in layout instead of 0.93 s and drew 193 frames instead of 109. An entry is shown once: scrolling back used to repeat the newest sixty or so.

Not solved: full-text search still reads every session file (0.6 s for 267 MB, 5–6 s for 1.35 GB, 13 s for 8.1 GB when nothing matches). A session opened without continuing it is as slow as the table says; that part is Pi's. Messages scrolled far out of view are skipped but stay in the page, so memory grows with how far back you have read.

Reproduce:

```bash
node scripts/bench.mjs gen --dir <sessions dir> --root <folder for fake projects>
node scripts/bench.mjs run --url http://127.0.0.1:3001
```

## Development

The main project directories are:

```text
extensions/   Pi extension and HTTP/WebSocket server
hub/          Standalone hub (bin/tau.mjs serve)
lib/          Code shared by the extension and the hub
public/       Browser UI
plan-mode/    Plan Mode integration
scripts/      Benchmark, mock provider, test runner
tests/        Unit and hub tests (node:test)
```

```bash
npm test                      # unit + hub tests
npm run mock-provider         # OpenAI-compatible mock for end-to-end checks without an API key
```

For a local UI checkout:

```powershell
$env:TAU_STATIC_DIR = (Resolve-Path .\public)
pi
```

To add an interface language: put its strings in `public/locales/<code>.js` (copy `ko.js` and translate the values), list the code in `LOCALES` and `LOCALE_FILES` in `public/i18n.js`, add an `<option>` to the language list in `public/index.html`, and add its table to the `addStrings({…})` call of each module that has one. `npm test` fails until the new language has every string with the same placeholders.

## License

MIT. Based on [deflating/tau](https://github.com/deflating/tau).
