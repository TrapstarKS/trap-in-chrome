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
  src/ws.js             Minimal RFC 6455 server endpoint
  src/auth.js           Pairing codes, HMAC helpers
  src/pairing-store.js  pairings.json
  src/config.js         Paths, port, private file writes, hub secret
extension/src/          WebExtension sources, shared by all browsers
  background.js         Entry: bridge connection, messages from UI pages, tab listeners
  lib/bridge-client.js  Browser side of the protocol (also used by tests in Node)
  lib/policy.js         URL normalization, site matching, browser detection
  bg/tools.js           Tool implementations
  bg/sites.js           Site consent and the request window
  bg/state.js           Sessions, tab scope, grants (storage.session)
  bg/tabs.js            Navigation waits, activity watching, tab groups
  bg/page.js            Injects and calls the page agent
  bg/capture.js         Screenshots and coordinate mapping
  content.js            Page agent: outline, find, text, input synthesis, indicator
  ui/                   Popup, settings and site-request pages
scripts/                build, release packaging, icons, smoke test
tests/                  node:test suites
```

## MCP server

`serve` (the default command) starts a `Bridge` and an `McpServer` on stdin/stdout. Logs go to stderr. After `initialize`, the client name (for example `claude-code`) becomes the session label "Claude Code". It is shown in the browser's tab group, the popup and the request window.

Browser tools are passed through to the extension unchanged after argument validation. `browser_status`, `browser_select` and `batch` run in the server.

## Hub election

On start, each process tries to listen on the port:

- **Success:** this process is the hub. Its own session is registered locally.
- **`EADDRINUSE`:** connect as a peer. The peer authenticates with the hub secret and registers its session. Tool calls from that session are forwarded as `call` requests.
- If neither works, the process retries a few times. A port held by some other program produces a clear error.

When a peer loses the hub, it waits a random 0–300 ms and runs the election again. One peer becomes the new hub and the others connect to it. Browsers reconnect within one to five seconds. Read-only tool calls interrupted by a failover are retried once.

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
| `{ t: "req", id, method, params }` | hub → browser, peer → hub | `tool` with `{ session, name, args }`. Peers also use `status`, `pairing.create`, `pairing.revoke`, `session.update` and `call`. |
| `{ t: "res", id, ok, result \| error: { code, message, data } }` | reply | |
| `{ t: "note", name, data }` | both | Hub to browser: `sessions`, `session_closed`, `revoked`. Browser to hub: `info` (label changed), `unpair`. |
| `{ t: "ping" }` / `{ t: "pong" }` | both | Keep-alive every 20 s. The hub also sends WebSocket pings and drops connections idle for 75 s. |

Close codes: `4001` pairing revoked, `4002` replaced by a newer connection of the same browser, `4003` authentication failed, `4008` authentication timeout.

## Extension

**Background.** Chromium uses a Manifest V3 module service worker. Firefox uses a Manifest V2 persistent background page that loads the same module. The worker stays alive while connected thanks to the 20-second keep-alive. While disconnected, it retries with backoff for three minutes, then every 30 seconds through `alarms`. Opening the popup retries immediately.

**Tool execution.**

1. Resolve the tab and check that it is in the session's scope.
2. Wait for loading to finish.
3. Check the URL scheme and site consent. This may open the request window.
4. Run the page agent with `scripting.executeScript`, injecting `content.js` on first use.

Actions that can navigate (click, type, fill, keys) watch the tab. If the page starts loading, the tool stops waiting for the old document, waits for the new one and reports the new URL. New tabs opened by an agent tab join its session.

**Page agent** (`content.js`, isolated world):

- *Refs.* A `WeakMap` from elements to ids plus `WeakRef`s back, so refs stay stable without leaking memory.
- *Outline.* Walks the flat tree: open and closed shadow roots, slots and same-origin iframes. It computes ARIA roles and accessible names, skips hidden content, and masks sensitive values.
- *Typing.* Uses `document.execCommand('insertText')` where possible, so frameworks and editors receive normal `beforeinput` and `input` events. Otherwise it falls back to the native value setter plus `input` and `change` events.
- *Keys.* Dispatches keyboard events, then emulates the browser default when the page does not cancel it.
- *Indicator.* A closed shadow root with a glowing frame and a Stop pill. It is hidden during screenshots.

**Screenshots.** `tabs.captureVisibleTab` grabs the viewport. The image is cropped for an element, scaled to CSS pixels (at most 1568 px on the longest side) and re-encoded with `OffscreenCanvas`. The scale and offset are remembered per tab, so `click` coordinates from the image map back to the page.

## Building

`scripts/build.mjs` copies `extension/src` into `dist/chromium` and `dist/firefox` and generates each manifest. With `--release` it writes deterministic zip archives (fixed timestamps, sorted entries) and `SHA256SUMS.txt` to `dist/release`. The same source tree and Node.js version give the same bytes.
