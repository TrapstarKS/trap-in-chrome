# Changelog

## 0.2.0 (2026-12-18)

Access defaults change in this release. Read **Upgrading** below.

### Access

- After pairing, agents get **every regular tab and every website** by default, with no prompts: tabs that were open before pairing, new tabs and tabs in every normal window. Blocked sites always win.
- New **Tabs** setting: all regular tabs (default) or only agent tabs and tabs the user shares. The **Websites** setting now defaults to all websites; "ask before each new site" is still available.
- Reading tools (`read_page`, `find`, `get_text`, `wait_for`, `screenshot`) without a `tabId` or current tab use the tab in front of the user's window and say so. Actions still need a selected tab.
- `tab_select` and `tabId` work with any tab in scope, in any window. `tabs_list` lists them in window order with tags ("the user's tab", "in front", "window 2") and accepts a `query` filter.
- `tab_close` no longer closes a tab the user opened unless the call names it and passes `force: true`.
- Unchanged in every mode: private windows, popup and app windows, browser pages, `file://` and internal pages, other sessions' tabs, password, payment and one-time code fields, loopback pairing and authentication, origin and capture checks.
- Blocked tabs appear in `tabs_list` without title or URL. In "ask" mode, unapproved tabs show only their origin and the page agent is never injected into them.
- The welcome page, popup and settings state the default access and the risk of signed-in pages, and offer restricted access in one click.

### Activity indicator

- New on-page indicator: a soft animated edge glow and a compact pill with the **AI app's real name** (from the MCP `initialize` message, for example "Claude Code" or "Codex") and a readable action such as "Clicking “Save”" or "Loading example.com".
- Follows the tab actually in use, including the user's own tabs, screenshot-only and navigation work. Turns idle between steps and clears after 20 seconds idle, on pause and when the session ends.
- **Stop** works on every tab in scope, accepts only trusted clicks, pauses all agents, ends in-page waits and shows a short "paused" confirmation. Pausing from the toolbar also ends in-page waits.
- Never captured in screenshots, never blocks page clicks, works on pages with a strict CSP, supports reduced motion, forced colors, narrow viewports and print.
- The popup shows what each session is doing; the toolbar badge and tooltip name the working app.

### Other

- MCP server instructions and tool descriptions explain the access model, the tab-in-front fallback and when not to close tabs.
- Known MCP clients get their product name (`client-name.js`).
- The smoke test covers full and restricted access (`--mode`), pre-existing tabs, blocked tabs, Stop and indicator safety, in Chrome, Opera GX and Firefox.

### Upgrading

- 0.1 saved settings only after you changed one. **If you never did**, 0.2 applies the new full-access defaults and the popup tells you once.
- **If you saved settings in 0.1** (for example "always allow" or a blocked site), your site mode and lists are kept and tabs stay limited to agent tabs and shared tabs. The popup offers **Review access**.

## 0.1.0 (2026-12-18)

First release.

- Browser extension for Chrome and other Chromium browsers (Manifest V3), Opera GX and Firefox (Manifest V2).
- Local MCP server over stdio with no dependencies. Requires Node.js 22+.
- Loopback bridge with one-time code pairing and mutual HMAC authentication, plus origin and host checks.
- Several AI apps can share one hub, with automatic failover. Several browsers can connect at once, with `browser_select`.
- Per-session tab groups, tab sharing, per-site consent with a request window, blocked and allowed site lists, and a pause switch with an on-page Stop button.
- Tools: `browser_status`, `browser_select`, `tabs_list`, `tab_open`, `tab_select`, `tab_close`, `navigate`, `read_page`, `find`, `get_text`, `click`, `hover`, `type_text`, `fill_form`, `press_key`, `scroll`, `wait_for`, `screenshot`, `batch`.
- Reproducible release archives with SHA-256 checksums.
