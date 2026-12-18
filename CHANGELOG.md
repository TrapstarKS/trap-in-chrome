# Changelog

## 0.1.0 (2026-12-18)

First release.

- Browser extension for Chrome and other Chromium browsers (Manifest V3), Opera GX and Firefox (Manifest V2).
- Local MCP server over stdio with no dependencies. Requires Node.js 22+.
- Loopback bridge with one-time code pairing and mutual HMAC authentication, plus origin and host checks.
- Several AI apps can share one hub, with automatic failover. Several browsers can connect at once, with `browser_select`.
- Per-session tab groups, tab sharing, per-site consent with a request window, blocked and allowed site lists, and a pause switch with an on-page Stop button.
- Tools: `browser_status`, `browser_select`, `tabs_list`, `tab_open`, `tab_select`, `tab_close`, `navigate`, `read_page`, `find`, `get_text`, `click`, `hover`, `type_text`, `fill_form`, `press_key`, `scroll`, `wait_for`, `screenshot`, `batch`.
- Reproducible release archives with SHA-256 checksums.
