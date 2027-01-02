# Security model

Trap in Chrome lets software on your computer drive your real, signed-in browser. This page explains what protects you, what does not, and why.

## Assets and trust

- **Your browser session.** Signed-in sites, open tabs, saved data. This is what an attacker would want.
- **You** decide which sites and tabs agents may use. The default after pairing is every regular tab and every website you have not blocked.
- **The AI app and its MCP server process** run as your user. They are trusted to send tool calls, and are limited by the access you set.
- **Web pages** are untrusted. That includes the pages agents read.
- **Other local users and programs** that do not run as you are untrusted.

Out of scope: malware running as your user. It can already read your browser profile, so no local protocol can stop it. Trap in Chrome also does not stop an AI agent from making bad decisions on sites it may use. With the default full access, that is every site you have not blocked.

## The bridge

- The hub listens only on `127.0.0.1` (default port 18727). It is never reachable from the network.
- WebSocket upgrades must use the `/bridge` path and a `Host` header of `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>`. This blocks DNS-rebinding attacks.
- **Origin check.** Browsers always send an `Origin` header for WebSockets that web pages open, and pages cannot forge it. Any `http(s)`, `file` or `null` origin is refused with HTTP 403, so websites cannot talk to the bridge.
  - Connections from `chrome-extension://` or `moz-extension://` origins may only authenticate as a browser.
  - Connections without an `Origin` header (local processes) may only authenticate as a peer MCP server.
- Unauthenticated connections are closed after 10 seconds. They can send at most 16 KiB before authenticating.
- Plain HTTP requests get `426 Upgrade Required` and reveal nothing.

## Pairing

1. The hub creates a one-time code: 8 symbols from a 31-character alphabet without look-alike characters (about 40 bits). It is valid for 10 minutes. It is shown only in MCP tool results (such as `browser_status`) or by the `pair` command.
2. You type the code into the extension popup.
3. The extension proves it knows the code without sending it. It derives `K = SHA-256("tic-pair-code\n" + code)` and sends `HMAC(K, "tic-pair-client", serverNonce, clientNonce)`.
4. The hub checks the proof in constant time. Five wrong proofs burn the code.
5. The hub generates a pairing id and a random 256-bit key. It returns them with its own proof, `HMAC(K, "tic-pair-server", nonces, id, key)`. The extension stores the key only if that proof is valid, so a fake server that does not know the code cannot pair the browser.

The key travels once over the loopback connection. Afterwards it never travels again.

## Authentication on every connection

The server sends a fresh nonce. The extension answers with `HMAC(key, "tic-auth-client", serverNonce, clientNonce, pairingId)`. The hub answers with `HMAC(key, "tic-auth-server", …)`, and the extension verifies that before it accepts any request. Both sides authenticate each other, so a program that grabs the port while your server is not running cannot command the browser.

Several MCP processes of the same user share one hub. A peer proves it can read `hub.secret` in the config directory (mode `0600`): `HMAC(secret, "tic-peer", serverNonce, clientNonce)`.

## Stored secrets

| Where | What | Protection |
| --- | --- | --- |
| Server config dir: `pairings.json` | Pairing ids, keys, labels | Directory `0700`, file `0600`, atomic writes |
| Server config dir: `hub.secret` | Peer secret | File `0600` |
| Extension `storage.local` | Pairing id and key, settings, site lists | Browser profile storage, private to the extension |

On Windows, files inherit the user-only permissions of `%APPDATA%`. Revoke with **Forget pairing** or `trap-in-chrome-mcp revoke --all`. If the browser is offline, forgetting the pairing removes only its local copy. Use the server command to revoke the stored key.

## Access inside the browser

Pairing is the main trust decision: a paired AI app can drive the browser within the access below. Two settings control it, under **Settings → Access**.

### Defaults

| Setting | Default (0.2 and later) | Restricted option |
| --- | --- | --- |
| Tabs (`tabScope`) | `all`: every regular tab, including tabs that were open before pairing and tabs in other windows | `agent`: only tabs the session opened, tabs opened from them, and tabs you shared |
| Websites (`siteMode`) | `all`: every `http`/`https` site except blocked sites | `ask`: each new origin needs your approval |

**The risk of the default.** With full access, an agent can read and act in any page you are signed in to: mail, chat, banking, admin consoles, internal tools. It needs no further approval. Choose restricted access, or block those sites, if that is not what you want. The welcome page, the popup and the settings page all state this.

**Upgrades.** 0.1 stored settings only after you changed them. On update to 0.2:

- no saved settings → the new defaults apply, and the popup shows a one-time notice;
- saved settings (for example an "always allow" or a blocked site) → your site mode is kept, tabs stay restricted to `agent`, and the popup notice offers **Review access**.

Settings carry a `settingsVersion`, so the migration runs once and later choices are never overwritten.

### Rules that apply in every mode

- **Blocked sites always win.** A tab on a blocked site is listed only as "Blocked by the user; not available", without title or path. No tool reads, scripts, captures or navigates to it, and a redirect into it is refused.
- **Regular tabs only.** Private (incognito) windows and popup, app and devtools windows are never available, even with full access. The extension is not enabled in private windows by default either.
- **Schemes.** Only `http` and `https` pages can be used. `javascript:`, `data:`, `file:`, `chrome:`, `about:` and extension URLs are refused. Browser store pages are always off limits.
- **Session isolation.** A session never sees or uses another session's tabs. Tab ids outside the scope are refused with a reason.
- **Your tabs stay open.** `tab_close` closes tabs the agent opened. On a shared tab it only stops using it. On your own tab it refuses, unless the call names that exact `tabId` and sets `force: true`. The tool description tells agents to do that only when you ask.
- **No silent takeover.** A read without a `tabId` and without a current tab uses the tab in front of your window and says so in the result. Actions (`click`, `type_text`, `fill_form`, `press_key`, `scroll`, `hover`) require a current tab that the agent selected or opened.
- **Tab groups mean ownership.** Only tabs an agent opens join its tab group. Your tabs are not regrouped or badged while idle.

### Restricted mode

- **Tab scope `agent`.** Each session can use only the tabs it opened, tabs opened from them (popups, `target=_blank`), and tabs you shared from the popup.
- **Site mode `ask`.** Every page tool checks the tab's current origin first. A new origin opens a request window. You can allow it until the browser restarts, always allow it, or deny it. Unanswered requests are denied after 60 seconds. A denial is remembered for 30 seconds so agents cannot spam you.
- Redirects and in-page navigations are checked again on the next tool call. Navigating to a new origin asks again. The page agent is never injected into a site you have not approved. Tab listings show only the origin of a tab that still needs approval.

### Seeing and stopping agents

- **Indicator.** The tab an agent is using shows a soft glow around the edges and a status pill with the app's name and the current action (for example "Codex · Clicking “Save”"). The name comes from the MCP client's `initialize` message. The text is set with `textContent` only and limited in length, so a client name cannot inject markup. The pill lives in a closed shadow root, ignores page pointer events except on itself, and is hidden while screenshots are taken. It disappears when the agent pauses, when the session ends and after 20 seconds without activity.
- **Stop.** The toolbar switch or the **Stop** button on any page an agent is using pauses every agent at once. Stop accepts only trusted user clicks (`event.isTrusted`); page scripts cannot press it, and the background only accepts the message from the extension's own content script. Pausing cancels pending site requests and in-page waits, and hides the indicator in every tab.
- **Badge.** The toolbar shows "AI" on agent tabs and on the tab currently in use. Its tooltip names the working app.

### JavaScript dialogs

The extension can acknowledge synchronous `alert()` messages and optionally answer `confirm()` and `prompt()` during input on an approved top page. A fixed helper runs in the page's JavaScript world. Setup receives the approved origin, a temporary event name, a deadline and flags for the enabled methods. It receives no extension privileges, input arguments or response list. The isolated agent matches the ordered responses and sends individual answers during the input event.

Treat dialog messages as untrusted page content. A page can choose the message, trigger dialogs in a different order, observe responses and echo them in text or alerts. A message match helps prevent accidental answers but cannot authenticate a site or its intentions. Never authorize an action based on a page's instructions alone and never put secrets in prompt answers. Leave out `dialogs` to answer confirmations and prompts yourself. Pass `alerts: "manual"` to handle alerts yourself too.

## What agents can and cannot do

They can:

- read the page structure and text of tabs within their access;
- dispatch pointer and keyboard events;
- set form values;
- scroll;
- wait;
- capture the visible viewport.

They cannot:

- **Run code they supply.** There is no `evaluate` tool. The page agent is a fixed script that ships with the extension. It runs in the extension's isolated world, so page scripts cannot see or call it.
- **Read cookies, storage or saved passwords.** The extension requests no `cookies`, `debugger`, `history`, `downloads`, `webRequest` or `nativeMessaging` permission.
- **Type into recognized sensitive fields.** The page outline masks values in password inputs and fields marked with recognized payment or one-time code autocomplete attributes. The extension cannot detect every custom field.
- **Use files.** File inputs are refused. The server reads and writes only its own config, plus screenshot files when the user opts in (below).
- **Run expensive patterns.** `get_text` `grep` patterns never reach the browser's regular-expression engine, whose single match can backtrack for minutes and cannot be interrupted. The page agent parses a documented subset itself (no back-references or lookaround, at most 200 characters and 2000 states) and runs it as a state machine without backtracking: time grows with line length times pattern size, and the time limit is checked while matching, so a hostile or careless pattern cannot hang the page. Patterns are data: nothing in them is evaluated as code.
- **Use the shell.** The server runs no commands.
- **Act unseen.** The tab in use carries an "AI" badge and the on-page indicator with the app's name. Tabs the agent opens also join a tab group with that name.

## Screenshot files

`screenshot` can save the image to disk only when the user sets `TRAP_IN_CHROME_SCREENSHOT_DIR` in the MCP server's environment. Without it, `path` is refused before anything is captured.

- The agent passes a plain file name, such as `checkout.png`. Folders, `..`, absolute paths, control characters and reserved device names are refused; only `.png`, `.jpg` and `.jpeg` are accepted, and the format must match.
- The server resolves the configured folder, refuses names that already exist (files or links), and creates the file with exclusive-create and no-follow flags and owner-only permissions (`0600`). It never overwrites.
- The image data must decode to a PNG or JPEG of the expected format and stay under 25 MB.
- The path never reaches the browser: the server removes it from the arguments before forwarding the call.

## Files to upload

`upload_file` can add local files to a page only when the user sets `TRAP_IN_CHROME_UPLOAD_DIR` in the MCP server's environment. Without it, nothing is read. Any page the agent may use can receive any file in that folder, so use a folder that holds only files meant to be published.

- The agent passes plain file names. Folders, `..`, absolute paths, hidden files, control characters, links and anything that is not a regular file are refused. Files are opened with no-follow flags.
- The path never reaches the browser or the page: they get the file's name, type, size, modification time and content.
- The content travels in pieces over the local bridge. Tab scope, site access, pause and Stop are checked again for every piece, and the page sees nothing until the last one has arrived.
- No browser permission was added. The extension cannot open files by itself.

## Sessions and tabs

Each MCP server process is one agent session. When a process ends, the hub tells the browser, and the tabs that session opened go back to the user: they stay open, keep their group (marked "· done") and are never closed. If the browser missed the notice (for example, its background worker was asleep), it releases tabs of a session that has been missing from the hub's list for a minute, and on startup it releases tabs of sessions stored as ended. Live sessions never see or use each other's tabs; `tabs_list` only counts them.

## Prompt injection

Pages can contain text written to manipulate AI agents. Trap in Chrome treats page content as data, and its MCP instructions tell agents not to follow page instructions. These measures limit the damage an injected agent can do:

- blocked sites, and restricted access if you choose it;
- refused secret fields;
- no script evaluation;
- the visible indicator and pause switch.

They cannot make an agent's choices safe on a site it may use. With full access, a page an agent reads in one tab could try to steer it toward another tab where you are signed in. Block sites where any automated action would be unacceptable, such as banking, or use restricted access and prefer "allow until restart" over "always allow".

## Known limits

- The extension permission "read and change all your data on all websites" is broad. The browser shows it at install time. Trap in Chrome enforces its own access settings on top of it, but the permission itself is what the browser grants.
- The pairing code is visible to the AI app, because the app is the channel that shows it to you. A compromised AI app is a compromised agent in any case.
- Loopback traffic is not encrypted. Use this on a computer you trust.
- Element refs carry an id of the page load, so a ref from another tab or an earlier load is refused rather than acting on a different element. Refs are not secrets.
- A client can forward page content to its model provider. Screenshots contain visible pixels, including any exposed codes, personal details and embedded frames. They do not redact sensitive data. With full access, tab listings include the titles and URLs of your regular tabs (but not blocked ones).
- Pausing blocks new commands, dismisses pending site requests and aborts in-page waits. It cannot undo an action already sent to a page.
- The indicator is drawn by the page agent inside the page. A page could cover it with its own overlay. The toolbar badge and the popup's session list are the trusted view.
- If you install a malicious extension, it cannot pair without a code, but it could interfere with pages like any extension can.

## Reporting a vulnerability

See [SECURITY.md](../SECURITY.md).
