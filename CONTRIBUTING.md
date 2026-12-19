# Contributing

Thanks for helping. Bug reports, fixes, docs and new tools are welcome.

## Set up

You need Node.js 22 or newer. Nothing needs to be installed: the server, the extension and the tests use no third-party packages.

```sh
git clone https://github.com/TrapstarKS/trap-in-chrome.git
cd trap-in-chrome
npm test
npm run build
```

Load `dist/chromium` (Chrome: `chrome://extensions` → Developer mode → Load unpacked) or `dist/firefox` (`about:debugging` → Load Temporary Add-on → `dist/firefox/manifest.json`). After changing extension code, run `npm run build` again and reload the extension.

Point your MCP client at `server/bin/trap-in-chrome-mcp.js` while developing. Set `TRAP_IN_CHROME_LOG=debug` for verbose logs on stderr, and `TRAP_IN_CHROME_HOME=/tmp/tic-dev` to keep development pairings apart from your real ones.

## Tests

| Command | What it covers |
| --- | --- |
| `npm test` | WebSocket framing, pairing and mutual auth, origin and host policy, hub/peer routing and failover, MCP stdio handshake and tool routing (with a fake browser that uses the real extension bridge client), batch output and `$prev` refs, screenshot file saving, URL and site policy, access scope, session end and settings migration (with an in-memory WebExtension API in `tests/fake-browser.mjs`), `extract_table` paging and number parsing, grep pattern checks, the indicator and Stop (page agent in a fake DOM), client names, key parsing, manifests, deterministic zips |
| `npm run check` | Syntax check of every JavaScript file |
| `npm run smoke` | End-to-end test: builds the extension, loads it into a throwaway Chrome profile via the DevTools pipe, pairs through the popup and drives real tool calls against local fixture sites, with default (full) access and then restricted access |
| `npm run smoke -- --browser firefox` | The same in Firefox via WebDriver BiDi |
| `npm run smoke -- --browser opera` | The same in Opera GX |

Smoke options:

- `--headful` shows the browser.
- `--keep` keeps the temporary profile.
- `--shots <dir>` saves UI screenshots (`indicator.png`, `popup.png`, `access.png`, `prompt.png`). The README images in `docs/assets` come from `npm run smoke -- --shots docs/assets`.
- `--mode default|restricted|both` picks the access modes to test. Default `both`.
- `--client "Name"` sets the MCP client title shown in the indicator. Default "Smoke Test".
- `--url <https://…>` adds a timing check against a real page.
- `--show` prints sample replies of the dashboard checks (outline, text, grep, tables, batch, errors), to review what agents read.
- `CHROME_PATH`, `OPERA_PATH` and `FIREFOX_PATH` override the browser location.

The smoke test never touches your own browser profile. Its fixtures (`/`, `/notes`, `/app`, `/panel`) are local pages with fictional data: delayed rendering, the same text inside and outside a target, lazy table rows, an ARIA grid with trend icons and badges, client-side pagination, controls that change when clicked and an app whose window does not scroll. It also starts a second MCP process with the same client name to check session names and that an ended session's tabs go back to the user.

Please add or update tests with every change. Bridge and auth changes need tests in `tests/bridge.test.mjs`. Changes to the page agent should be covered by `scripts/smoke.mjs`.

## Style

- Plain modern JavaScript (ES modules). No build step, no transpiler, no dependencies unless there is a strong reason.
- Two-space indentation, single quotes, semicolons. See `.editorconfig`.
- Keep messages that agents read short, specific and actionable: say what happened and what to do next.
- Keep all repository text in clear, concise English.

## Adding a tool

1. Define it in `server/src/tools.js` (`TOOL_DEFINITIONS`): name, description, JSON schema, annotations.
2. Implement it in `extension/src/bg/tools.js`. If it touches the page, add a command to `extension/src/content.js`.
3. Keep the security model intact. Run tools only on scoped tabs after `pageTab()`. Never evaluate agent-supplied code. Never expose secrets. Give the tool readable indicator text in `activityText()` (`extension/src/lib/policy.js`).
4. Document it in `docs/tools.md` and the README table.
5. Add a smoke check.

## Releases

```sh
npm run release
```

This writes `dist/release/`:

- `trap-in-chrome-chromium-<version>.zip`
- `trap-in-chrome-firefox-<version>.zip`
- `trap-in-chrome-mcp-<version>.zip`
- `SHA256SUMS.txt`

The archives are deterministic for a given source tree and Node.js version. Bump the version in `package.json`, `server/package.json` and `extension/src/content.js` (the build checks that they match). Update `CHANGELOG.md` too.

## Reporting security issues

Do not open a public issue. See [SECURITY.md](SECURITY.md).
