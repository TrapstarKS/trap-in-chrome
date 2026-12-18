# Security model

Trap in Chrome lets software on your computer drive your real, signed-in browser. This page explains what protects you, what does not, and why.

## Assets and trust

- **Your browser session.** Signed-in sites, open tabs, saved data. This is what an attacker would want.
- **You** decide which sites and tabs agents may use.
- **The AI app and its MCP server process** run as your user. They are trusted to send tool calls, and are limited by your consent.
- **Web pages** are untrusted. That includes the pages agents read.
- **Other local users and programs** that do not run as you are untrusted.

Out of scope: malware running as your user. It can already read your browser profile, so no local protocol can stop it. Trap in Chrome also does not stop an AI agent from making bad decisions on sites you allowed. Review what you approve.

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

## Consent inside the browser

- **Tab scope.** Each session can use only the tabs it opened, tabs opened from them (popups, `target=_blank`), and tabs you shared from the popup. Sessions cannot see each other's tabs, and tab ids from outside the scope are refused.
- **Site scope.** Every page tool checks the tab's current origin first.
  - **Ask (default):** a new origin opens a request window. You can allow it until the browser restarts, always allow it, or deny it. Unanswered requests are denied after 60 seconds. A denial is remembered for 30 seconds so agents cannot spam you.
  - **Allow all websites** is an explicit opt-in. Blocked sites still win.
  - Redirects and in-page navigations are checked again on the next tool call. Navigating to a new origin asks again.
  - Browser store pages are always off limits.
- **Schemes.** Only `http` and `https` pages can be used. `javascript:`, `data:`, `file:`, `chrome:`, `about:` and extension URLs are refused.
- **Pause.** The toolbar switch or the on-page **Stop** button pauses every agent at once. Stop accepts only trusted user clicks (`event.isTrusted`). Page scripts cannot press it.

## What agents can and cannot do

They can:

- read the page structure and text of allowed tabs;
- dispatch pointer and keyboard events;
- set form values;
- scroll;
- wait;
- capture the visible viewport.

They cannot:

- **Run code they supply.** There is no `evaluate` tool. The page agent is a fixed script that ships with the extension. It runs in the extension's isolated world, so page scripts cannot see or call it.
- **Read cookies, storage or saved passwords.** The extension requests no `cookies`, `debugger`, `history`, `downloads`, `webRequest` or `nativeMessaging` permission.
- **Type into recognized sensitive fields.** The page outline masks values in password inputs and fields marked with recognized payment or one-time code autocomplete attributes. The extension cannot detect every custom field.
- **Use files.** File inputs are refused. Nothing on the server side reads or writes files except its own config.
- **Use the shell.** The server runs no commands.
- **Act in the background unseen.** Agent tabs carry an "AI" badge and a tab group with the agent's name. A glowing frame with the agent's name appears while it acts.

## Prompt injection

Pages can contain text written to manipulate AI agents. Trap in Chrome treats page content as data, and its MCP instructions tell agents not to follow page instructions. These measures limit the damage an injected agent can do:

- tab and site scope;
- refused secret fields;
- no script evaluation;
- the visible indicator and pause switch.

They cannot make an agent's choices safe on a site you allowed. Prefer "allow until restart" over "always allow" for sensitive sites. Block sites where any automated action would be unacceptable, such as banking.

## Known limits

- The extension permission "read and change all your data on all websites" is broad. The browser shows it at install time. Trap in Chrome enforces its own narrower consent, but the permission itself is what the browser grants.
- The pairing code is visible to the AI app, because the app is the channel that shows it to you. A compromised AI app is a compromised agent in any case.
- Loopback traffic is not encrypted. Use this on a computer you trust.
- A client can forward page content to its model provider. Screenshots contain visible pixels, including any exposed codes, personal details and embedded frames. They do not redact sensitive data. Tab listings can include titles and full URLs after a redirect, even before you approve the new site.
- Pausing blocks new commands and dismisses pending site requests. It cannot undo an action already sent to a page.
- If you install a malicious extension, it cannot pair without a code, but it could interfere with pages like any extension can.

## Reporting a vulnerability

See [SECURITY.md](../SECURITY.md).
