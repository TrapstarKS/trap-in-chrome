# Architecture

```
┌──────────────┐ stdio  ┌────────────────────┐
│ AI app (MCP  │◀──────▶│ trap-in-chrome-mcp │──┐
│ client) #1   │        │ hub                │  │ ws://127.0.0.1:18727/bridge
└──────────────┘        └────────────────────┘  │
┌──────────────┐ stdio  ┌────────────────────┐  │      ┌─────────────────────────┐
│ AI app #2    │◀──────▶│ trap-in-chrome-mcp │──┼─────▶│ Extension (Chrome, …)   │──▶ tabs
└──────────────┘        │ peer               │  │      ├─────────────────────────┤
                        └────────────────────┘  └─────▶│ Extension (Firefox, …)  │──▶ tabs
                                                       └─────────────────────────┘
```

## Repository layout

```
server/                 MCP server (Node.js 22+, no dependencies)
  bin/trap-in-chrome-mcp.js   CLI: serve (stdio), pair, status, pairings, revoke, config
  src/mcp.js            JSON-RPC 2.0 over newline-delimited stdio; initialize, tools/list, tools/call
  src/tools.js          Tool catalogue, argument validation, result formatting, batch
  src/bridge.js         Hub election and failover; one Bridge per MCP session
  src/hub.js            Loopback HTTP server, upgrade policy, auth, routing to browsers
  src/peer.js           Client used by non-hub processes to reach the hub
  src/upload-file.js    Opt-in upload folder: name checks and reading files in pieces
  src/ws.js             Minimal RFC 6455 server endpoint
  src/auth.js           Pairing codes, HMAC helpers
  src/pairing-store.js  pairings.json
  src/config.js         Paths, port, private file writes, hub secret
  src/client-name.js    Display name for the MCP client (shown in the browser)
extension/src/          WebExtension sources, shared by all browsers
  background.js         Entry: bridge connection, messages from UI pages, tab listeners
  lib/bridge-client.js  Browser side of the protocol (also used by tests in Node)
  lib/policy.js         URL normalization, site matching, settings migration, activity text
  bg/tools.js           Tool implementations and tab scope (agent, shared, user)
  bg/sites.js           Site consent and the request window
  bg/state.js           Sessions, owned and shared tabs, grants (storage.session)
  bg/store.js           Settings (storage.local), pairing, notices
  bg/activity.js        Which tab each session is using; drives the indicator and badge
  bg/tabs.js            Navigation waits, activity watching, tab groups, tab listing
  bg/page.js            Injects and calls the page agent
  bg/alerts.js          Temporary native dialog handling during input
  bg/capture.js         Screenshots and coordinate mapping
  content.js            Page agent: outline, find, text, input synthesis, indicator
  ui/                   Popup, settings and site-request pages
scripts/                build, release packaging, icons, smoke test
tests/                  node:test suites
```

## MCP server

`serve` (the default command) starts a `Bridge` and an `McpServer` on stdin/stdout. Logs go to stderr. After `initialize`, the client's `clientInfo` becomes the session label (`client-name.js`): a `title` is used as is, and known names map to their product name (`claude-code` → "Claude Code", `codex-mcp-client` → "Codex", `cursor-vscode` → "Cursor"). Other names are title-cased; control characters are removed and the label is limited to 48 characters. Nothing is hardcoded to one vendor. The label is shown in the on-page indicator, the browser's tab group, the toolbar tooltip, the popup and the request window.

The server reads newline-delimited JSON from stdin. Requests are limited to 32 MiB each. If a line is too long, the server discards the rest of that line, replies with an error and resumes at the next line. At EOF it finishes pending requests and flushes replies before exiting.

The server validates tool arguments before forwarding browser calls to the extension. `browser_status`, `browser_select` and `batch` run in the server.

## Hub election

On start, each process tries to listen on the port:

- **Success:** this process is the hub. Its own session is registered locally.
- **`EADDRINUSE`:** connect as a peer. The peer authenticates with the hub secret and registers its session. Tool calls from that session are forwarded as `call` requests.
- If neither works, the process retries a few times. A port held by some other program produces a clear error.

When a peer loses the hub, it waits a random 0–300 ms and runs the election again. One peer becomes the new hub and the others connect to it. Browsers reconnect automatically. After hub loss the bridge can retry `tabs_list`, `read_page`, `find`, `get_text`, `extract_links` and internal status requests once, preserving browser selection. It never replays clicks, screenshots or table extraction, which can scroll and follow pagination controls.

## Bridge protocol (version 1)

All messages are JSON text frames.

**Handshake**

| From | Message |
| --- | --- |
| hub | `{ t: "hello", app: "trap-in-chrome", protocol: 1, version, nonce }` |
| browser (new) | `{ t: "pair", nonce, proof, browser: { name, version, platform, label, installId, extensionVersion } }` |
| browser (paired) | `{ t: "auth", pairingId, nonce, mac, browser }` |
| peer | `{ t: "peer", nonce, mac, session: { id, label } }` |
| hub | `pair_ok { pairingId, key, proof }`, `auth_ok { mac }`, `peer_ok { version, port }`, or `auth_error { reason }` and close |

The labels and MAC inputs are described in [security.md](security.md).

**After authentication**

| Message | Direction | Use |
| --- | --- | --- |
| `{ t: "req", id, method, params }` | hub → browser, peer → hub | `tool` with `{ session, name, args, timeoutMs }`; `timeoutMs` is how long the hub waits (at most 180 s for every caller), so long tools stop in time. Peers also use `status`, `pairing.create`, `pairing.revoke`, `session.update` and `call`. |
| `{ t: "res", id, ok, result \| error: { code, message, data } }` | reply | |
| `{ t: "note", name, data }` | both | Hub to browser: `sessions`, `session_closed`, `revoked`. Browser to hub: `info` (label changed), `unpair`. |
| `{ t: "ping" }` / `{ t: "pong" }` | both | Keep-alive every 20 s. The hub also sends WebSocket pings and drops connections idle for 75 s. |

Close codes: `4001` pairing revoked, `4002` replaced by a newer connection of the same browser, `4003` authentication failed, `4008` authentication timeout.

## Extension

**Background.** Chromium uses a Manifest V3 module service worker. Firefox uses a Manifest V2 persistent background page that loads the same module. The worker stays alive while connected thanks to the 20-second keep-alive. While disconnected, it retries with backoff for three minutes, then every 30 seconds through `alarms`. Opening the popup retries immediately.

**Tool execution.**

1. Resolve the tab: the `tabId` argument, the session's current tab, or (reading tools only, with all tabs allowed) the tab in front of the last focused normal window.
2. Check that it is in the session's scope. Scope is `agent` (opened by the session), `shared` (shared by the user) or `user` (a regular tab, when `tabScope` is `all`). Private windows, non-normal windows and other sessions' tabs never are.
3. Wait for loading to finish. A discarded tab is reloaded first.
4. Check the URL scheme and the site decision (`allowed`, `ask` or `blocked`). `ask` opens the request window; `blocked` always refuses.
5. Record the activity and show the indicator, then run the page agent with `scripting.executeScript`, injecting `content.js` on first use. Nothing is injected before steps 2–4 pass.

Actions that can navigate (click, type, fill, keys) watch the tab. If the page starts loading, the tool stops waiting for the old document, waits for the new one and reports the new URL. New tabs opened by an agent tab join its session.

**Dialog handling.** Requests with `dialogs` use the internal `dialog_input` bridge method so older extensions reject them before dispatch. The background validates the action, checks tab and site access, installs an inert helper in the top page's main world, then rechecks access. The isolated agent requires readiness for every input dispatch and keeps the ordered responses locally. The helper temporarily wraps the native methods and restores them before awaiting page work. Alert reporting is independent of the confirmation and prompt queue. Only a matching request can consume the next response. A mismatch cancels subsequent dialogs in that dispatch and stops further input. A cleanup event, page hiding or a timer releases the listeners.

**Timeouts.** Each page call uses one deadline across setup, injection and execution. A command queued behind a native dialog can only start before that deadline. Input dispatches and responses check the deadline and the Stop sequence again. Navigation can destroy the document before it returns a result. When dialog handling was requested, the extension reports an uncertain outcome and skips follow-up waits in that case.

**Page agent** (`content.js`, isolated world):

- *Refs.* A `WeakMap` maps elements to ids and `WeakRef`s point back. Each page load picks a random four-character id, and refs look like `k3fz.e12`. The background remembers which tab each page id belongs to and refuses refs from another tab. In a `batch`, the server resolves `$prev` and `$step` placeholders only from structured refs returned by successful earlier steps.
- *Links.* `extract_links` walks the rendered tree, resolves web addresses against each anchor's base URL and applies origin and text filters before deduplication. The page agent only assigns refs for the requested results and checks for one extra match to determine whether to return a continuation offset.
- *Text and tables.* `get_text` and `extract_table` share one cell reader: visible text only, alt text once, trend icons as arrows only from unambiguous cues, and a space at element edges so a badge and a value never merge. `extract_table` scrolls empty rows into view, waits for the table to change after a next-page click, reports `aria-rowcount` and `aria-rowindex` gaps, and leaves number parsing (badge before or after the value) and JSON or CSV output to `lib/table.js` in the background. The background loop re-checks pause, scope and site before each click, drops pages whose row signature it has seen, and stops before the deadline the hub passes with each call.
- *Waits.* A timer re-checks the condition and enforces `timeout`. For `stableMs`, a `MutationObserver` marks a change only inside the matched elements (through shadow hosts; shadow roots are observed directly), and the identity and count of the matches are compared on every check, so unrelated updates next to the match are ignored. `inViewport` intersects the element with clipping ancestors, frames and the window. Stop and pause end the wait.
- *grep.* A small parser turns the pattern into a Thompson state machine, run over each line one character at a time with the deadline checked inside the loop. Character classes and `\p{…}` are tested on one character at a time.
- *Outline.* Walks the flat tree: open and closed shadow roots, slots and same-origin iframes. It computes ARIA roles and accessible names, skips hidden content, and masks sensitive values.
- *Typing.* Uses `document.execCommand('insertText')` where possible and leaves the native change event to the browser when the value is committed. Otherwise it falls back to the native value setter plus `input` and `change` events.
- *Keys.* Dispatches keyboard events, then emulates the browser default when the page does not cancel it.
- *Indicator.* A custom element with inline `!important` styles and `pointer-events: none`, holding a closed shadow root. Styles come from a constructable stylesheet, so a strict page CSP does not block them. It draws a breathing edge glow, light that runs along the edges, and a pill with the client name, the action and a Stop button; only the pill takes pointer events. Text is set with `textContent`. It supports `prefers-reduced-motion`, forced colors and narrow or short viewports, is excluded from print, and is hidden (with a frame wait) before every screenshot. Hit testing for coordinate clicks ignores it.

**Activity.** `bg/activity.js` tracks, per tab, the session using it, the action text and a busy counter. Each tool call begins activity on the tab it resolves, and finishes it afterwards: the current tab turns idle ("Waiting for the next step"), the session's other tabs are cleared. The indicator hides itself after 30 seconds without updates as a safety net; the background clears it after 20 seconds idle, on pause, when the session ends or when access is narrowed. Clearing never injects: it runs only if the page agent was already used on that origin. The toolbar badge shows "AI" on the tab in use.

**Stop.** The pill's Stop button accepts only trusted clicks and sends `user_stop`. The background accepts it from its own content script in any tab, pauses all agents, cancels pending site requests and clears every indicator. The page that was clicked keeps a "paused" confirmation for five seconds. In-page waits end at once.

**Results.** The extension returns `{ text, image?, isError?, tab?, refs? }`. The server turns `tab` into the line `Tab 12: Title — URL` below the text, once per tab or URL change in a batch; it never reads tab details from page text.

**Sessions.** The hub sends `session_closed` when a server process ends; the background releases that session's tabs to the user. A session missing from the hub's list for a minute is treated the same way. Sessions with the same app name are told apart by a short id derived from the session id (the same function runs in the server and the extension).

**Screenshots.** `tabs.captureVisibleTab` grabs the viewport. The image is cropped for an element or a `clip` rectangle, scaled to CSS pixels (at most 1568 px on the longest side) and re-encoded with `OffscreenCanvas`. The scale and offset are remembered per tab, so `click` coordinates from the image map back to the page.

## Building

`scripts/build.mjs` copies `extension/src` into `dist/chromium` and `dist/firefox` and generates each manifest. With `--release` it writes deterministic zip archives (fixed timestamps, sorted entries) and `SHA256SUMS.txt` to `dist/release`. The same source tree and Node.js version give the same bytes.
