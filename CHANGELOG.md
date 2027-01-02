# Changelog

## 0.6.0 (2027-01-02)

- New tool [`upload_file`](docs/tools.md#upload_file) adds images, videos and other files to a page's file input, up to 1 GB, including hidden inputs behind a button. It is off until the user sets `TRAP_IN_CHROME_UPLOAD_DIR`, and only files in that folder can be added. See [Files to upload](docs/security.md#files-to-upload).
- Both components must be updated. Older extensions reject uploads before anything is sent. No browser permissions or dependencies were added.

## 0.5.0 (2027-01-01)

- `click`, `hover`, `type_text`, `fill_form` and `press_key` can [answer native JavaScript dialogs](docs/tools.md#acting) during input. Accept or cancel a confirmation, send text, accept a prompt's default or cancel it. Omit `dialogs` for manual control.
- Responses apply to one action and can require an exact message. Unexpected dialogs cancel and discard the remaining responses. Results report decisions without copying prompt answers or defaults into the dialog summary.
- Both components must support dialog responses. Older extensions reject requests with plans before acting. No browser permissions or dependencies were added.

## 0.4.0 (2026-12-31)

Use the 0.4.0 extension and MCP server together. This version keeps the existing access defaults and adds no browser permissions or dependencies.

### Alerts and dialogs

- `click`, `hover`, `type_text`, `fill_form` and `press_key` now acknowledge synchronous native `alert()` calls in the top page and report the messages. Pass `alerts: "manual"` to let the user handle them. Confirmations, prompts and delayed alerts remain manual.
- Page readers prioritize visible notices outside the main region. Search for an `alert` or `alert dialog` by role. Escape respects the focused HTML dialog, its close policy and canceled close requests.
- A command queued behind a dialog expires with its original deadline. A removed form control now reports an error instead of a successful navigation. Native text edits no longer send an extra change event before blur.

### Finding and using page content

- New tool [`extract_links`](docs/tools.md#extract_links) lists rendered link names, absolute URLs and refs without visiting the destinations. Filter by element, text or origin, keep duplicates when needed and page through the results.
- `find` accepts a scope ref and exact accessible names. `tabs_list` paginates filtered results. In `batch`, `$step.1.0` reuses the first ref from step 1 even after intervening steps. Invalid refs fail the step before any field is changed.
- Table conversion handles Brazilian currency, regional digit grouping and small decimals more precisely. It preserves long identifiers and ambiguous numbers as text. Output limits count serialized UTF-8 bytes and stop pagination when another row cannot fit.
- Form and keyboard actions detect disabled options, ambiguous labels, canceled edits and unexpected focus changes. Sensitive field protections cover select controls. Waits track changes within the matched elements and report clipping more accurately.

### Browser controls

- Paste a pairing reply into the popup, retry failed connections and pause while editing site access. Settings can filter rules and check how they apply to a URL. Both screens improve keyboard focus, error feedback and narrow layouts.
- Site rules handle international domains and explicit default ports. Concurrent settings edits preserve other changes. Sharing checks the displayed origin, and pending approvals end on Stop, blocking, session end or disconnect.
- Pausing interrupts delays and pending captures. Screenshots keep Stop available during cooldown. Coordinate clicks account for pixel rounding, and navigation clears stored screenshot coordinates.

### Local server and testing

- Get Codex TOML with `config --format codex` or use machine-readable [CLI reports](docs/setup.md#output-for-scripts) for configuration, status and saved pairings.
- Hub recovery keeps explicit browser selections even when a browser disconnects. Read retries stop if the target is ambiguous. The server handles split Unicode, oversized messages and pending replies at shutdown.
- Expanded unit, integration and browser tests cover the new tools, popup pairing, rule lookup, interrupted actions and restricted access. Firefox smoke tests can save UI screenshots with `--shots`.

## 0.3.0 (2026-12-19)

Install the 0.3.0 extension and server together: element refs changed format, and the server now adds the tab line below results. Read **Upgrading** below.

### Reading pages

- `read_page` shows open dialogs and the main content first, then the rest of the page under "Outside main:". Large navigation menus and sidebars are collapsed to one line with a ref to read them. `region: "all"` gives the old document order with nothing collapsed. Truncation notes list the section refs to read next.
- `get_text` reads the main content by default (`role="main"` or `<main>`, otherwise the page without navigation, sidebars and trees). `region: "all"` reads everything and `ref` still reads one element.
- `get_text` adds `grep` (a case-insensitive pattern with `context` lines around each match) and `near` (start at the first occurrence of a text). `grep` runs its own matcher for a documented regular-expression subset, never the browser's engine, so no pattern can backtrack or hang the page; back-references and lookaround are refused with a clear message.
- Tables in `get_text` skip hidden text and empty rows, show image alt text once (also in `read_page` names), turn trend icons into ↑ or ↓ only from unambiguous labels, classes or `data-testid` (otherwise `[icon]`), separate a percent badge from the value with ` · ` whichever comes first (`↓40.3% · 89`) and read ARIA grids. Empty rows that load when scrolled into view are reported with the ref of the first one and a pointer to `extract_table`.

### New tool: `extract_table`

- Reads an HTML table or ARIA grid into JSON (`{ columns, rows, pages, complete }`) or CSV. Waits for delayed rows (`waitRows`, `timeout`), scrolls lazy rows into view and converts numbers only when unambiguous: `"1,234.5"` becomes `1234.5`, `"89 -40.3%"` and `"↓ 40.3% 89"` both become `{ "value": 89, "delta": "-40.3%" }`, empty cells become `null`, never `0`. Repeated or empty column names are made unique.
- `pages: { next: "Next page", max: 5 }` clicks the named next-page button or link and waits for the table to change, until the control is disabled or missing or `max` pages were read. Scope, site and pause are checked again before each click; a missing table never leads to a click. An unchanged page stops the run, and pages that repeat earlier rows, also after a page load, are not added again. At `maxRows` or `pages.max` it only checks whether more is available. The result says when it is incomplete and why (`maxRows`, `pages.max`, too few rows, empty rows, `aria-rowcount` or `aria-rowindex` gaps, time, a pause). One call has at most 150 s and stops before the server's timeout.
- CSV output neutralizes values a spreadsheet would run as formulas.

### Waiting

- `wait_for`: `text` and `textGone` with `selector` or `ref` count only inside the matching element. New `state: "inViewport"` (also not cut off by a scrolling panel), `minCount` (at least N matches) and `stableMs` (the matched elements hold with no changes inside them; updates next to them are ignored). Timeouts explain what was found instead, for example that the text appears only elsewhere.
- `navigate` and `tab_open` take `waitFor` with the same fields, for pages that render after load. Errors after redirects or access checks are reported, and a single-page app's title is read again after the wait. Without `waitFor`, a title that is still the URL or "Loading" gets a short moment to settle. A late redirect, after the load or during the wait, is checked again before any title or URL is shown: a blocked site is reported without either.
- `click`, `press_key` and `scroll` take an optional `waitFor` too.

### Acting

- `find` with role words and a name ("Apply button") requires the name to match, so unrelated buttons are not listed. With no match it lists unnamed controls in view with their refs and coordinates. Role-only searches ("checkbox", "menu item") still list that role.
- `click` describes the control as it was before the click and reports what changed: checked, expanded, selected, renamed, disabled or enabled, or removed from the page.
- An action whose page navigates away mid-call (for example Enter submitting a form) is reported as a navigation in Chrome too, instead of sometimes as "shows a browser error page".
- `scroll` without a ref scrolls the main scroll container when the window itself does not scroll (apps with a scrolling panel), and reports the window and that container.
- `screenshot` adds `clip` (a rectangle in CSS pixels; click coordinates still map correctly), `focus: false` (refuses instead of bringing a background tab forward) and `path` (see Security). Screenshot text reports the scroll position of the window and the main scroll container.

### Refs

- Refs now carry a short id of the page load: `k3fz.e12` instead of `e12`. A ref from an earlier load of the page or from another tab fails with a message that says so and how to get fresh refs.
- In `batch`, `"$prev.0"` (or `"$prev.1"`, …) in a `ref` argument, including `fill_form` fields, uses a ref the previous step returned. Refs come from the extension's structured results, never from page text.

### Batch output

- Steps are separated by blank lines, also in clients that join text blocks. The tab line (`Tab 12: Title — URL`) appears when the tab or URL changes, not after every step, and never twice for `navigate` and `tab_open`, which name the tab themselves.
- New `output`: `"all"` (default), `"last"` (the last step and any failures) or `"errors"` (failures only). Images are always kept, and failures, step numbers and stopping work as before.

### Sessions and tabs

- When an AI app's server process ends, the tabs that session opened go back to the user: they stay open, keep their "· done" group and can be used by other sessions. This also covers sessions that ended while the browser's background worker was asleep.
- Sessions with the same app name get a short, stable id in tab groups, the popup, `tabs_list` and `browser_status` ("Claude Code · k3f9"). The on-page indicator keeps the plain app name.
- `tabs_list` says what it leaves out and why: tabs of other agent sessions (by session), browser pages and tabs in popup or app windows. Private windows are never counted. With no websites open it suggests that the user may mean another browser or profile.

### Security

- `screenshot` is no longer annotated read-only, since `path` can write a file. `path` is handled only by the local MCP server, and only when the user sets `TRAP_IN_CHROME_SCREENSHOT_DIR`. It accepts a plain file name ending in `.png`, `.jpg` or `.jpeg`, never overwrites or follows links, checks that the data really is an image, writes with owner-only permissions and never sends the path to the browser.
- No new browser permissions, no runtime dependencies. Access defaults, blocked sites, private windows, other sessions' tabs, pause and Stop, sensitive fields and capture safeguards are unchanged.

### Upgrading

- **Update the extension and the server together.** A 0.2 server with a 0.3 extension (or the reverse) shows no tab line or rejects new arguments.
- **Refs:** read refs again after updating; old `e12`-style refs are refused with a hint. Tools and prompts that hard-code `e\d+` patterns need `[a-z0-9]{4}\.e\d+`.
- **`get_text` and `read_page` start with the main content.** Pass `region: "all"` where you relied on navigation or sidebar text.
- The tab line is now added by the server below the result, after a blank line, instead of by the extension.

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
