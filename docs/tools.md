# Tool reference

All tools return text. `screenshot` also returns an image. Errors come back as tool results with `isError: true` and a message the agent can act on.

Page tools accept an optional `tabId`; without it they act on the session's current tab. Passing a `tabId` makes that tab current. Page results end with a line naming the tab, its title and URL (`Tab 12: Title — https://…`). The MCP server adds it from structured data sent by the extension, never from page text. `navigate` and `tab_open` name the tab in their first sentence instead.

**Which tabs.** By default the user grants every regular tab and every website they have not blocked. Agents can then use tabs the user already had open, in any normal window, without prompts. The user can restrict agents to tabs they open and tabs the user shares, and make new sites wait for approval. `browser_status` and `tabs_list` start with a line describing the access in force.

**No current tab.** With all regular tabs allowed, `read_page`, `find`, `extract_links`, `get_text`, `extract_table`, `wait_for` and `screenshot` can fall back to the tab in front of the user's most recently focused window when that tab is in scope. The result says so, and that tab becomes current. Select a tab before using `click`, `hover`, `type_text`, `fill_form`, `press_key` or `scroll`.

**Always off limits.** Blocked sites, private windows, popup and app windows, browser pages and other sessions' tabs.

**Refs.** `read_page`, `find` and `extract_links` label elements with refs such as `k3fz.e12`, made from a short page id and an element number. A ref belongs to one element in one page load. After a navigation, reload or replacement of the element, read the page again for fresh refs. Use refs with `click`, `hover`, `type_text`, `fill_form`, `press_key`, `scroll`, `wait_for`, `screenshot`, `get_text`, `read_page`, `find`, `extract_links` and `extract_table`.

**Waiting for content.** Many pages render after they load. `navigate`, `tab_open`, `click`, `press_key` and `scroll` accept `waitFor`, an object with the condition fields of `wait_for` (`text`, `textGone`, `selector`, `state`, `minCount`, `stableMs`, `timeout`). Prefer it over fixed delays:

```json
{ "url": "https://reports.example.com/sales?from=2026-12-01&to=2026-12-18", "waitFor": { "selector": "table tbody tr", "minCount": 10, "stableMs": 500 } }
```

Many apps keep filters, dates and page numbers in the URL. When the user gives such a URL, navigating to it directly is faster and more reliable than repeating the clicks.

## Connection

### `browser_status`

Shows the bridge, paired browsers (connected or offline), this session's name, other agent sessions, and this session's tabs. Sessions of apps with the same name get a short id: `Claude Code · k3f9`. When no browser is connected, it returns a pairing code for the user. No arguments.

### `browser_select`

| Argument | Type | Description |
| --- | --- | --- |
| `browser` | string, required | Browser id, id prefix (4+ characters) or name, case-insensitive. |

Use this when several browsers are connected, or to switch away from a selected browser that is offline. A selection persists across disconnects. After hub recovery, an interrupted read without an explicit selection can retry automatically only when a single saved pairing identifies the target.

## Tabs

### `tabs_list`

| Argument | Type | Description |
| --- | --- | --- |
| `query` | string | Only tabs whose title or URL contains this text (case-insensitive). |
| `offset` | integer | Skip this many tabs after filtering. Default 0. |
| `limit` | integer | Number of tabs per page, 1–100. Default 100. |

Lists the tabs this session may use, in window and tab order. `*` marks the current tab. Tags say whose tab it is and whether it is in front.

When more tabs match, the result gives the next `offset`. Keep the same `query` and `limit` when continuing. For example, `{ "query": "docs", "limit": 10, "offset": 10 }` lists matches 11 through 20. Each call checks the current tabs and permissions, so results may shift if tabs move or close. If the offset reaches or exceeds the number of matches, use `offset: 0` to start over.

```text
Access (set by the user): every regular tab in this browser; every website except sites the user blocked.
Tabs for Claude Code (* = current):
* [1843] Example Domain — https://example.com/ (window 1)
  [1802] Inbox — https://mail.example.com/ (the user's tab, in front, window 1)
  [1811] Blocked by the user; not available (the user's tab, window 1)
  [1850] Team notes — http://localhost:5173/notes (the user's tab, in front, window 2)
```

Blocked tabs show no title or URL. In "ask" mode, a tab on a site the user has not approved shows only its origin, and `query` matches only that origin.

A last line says what was left out and why, for example `Not listed: 2 tabs of other agent sessions (Codex: 2); 3 browser pages (new tab, settings and similar).` Tabs in private windows are never listed or counted. When an AI app's server process ends, the tabs that session opened become the user's tabs again: they stay open and can be used by other sessions.

### `tab_open`

| Argument | Type | Description |
| --- | --- | --- |
| `url` | string | http(s) URL. A bare domain becomes `https://…`, and `localhost:3000` becomes `http://…`. |
| `background` | boolean | Do not bring the tab to the front. Default `false`. |
| `waitFor` | object | After the load, wait for this condition (see **Waiting for content**). |

The tab joins the session's tab group and becomes current. If the site is new, the user is asked first.

### `tab_select`

| Argument | Type | Description |
| --- | --- | --- |
| `tabId` | integer, required | A tab from `tabs_list`. |
| `focus` | boolean | Bring it to the front of its window. Default `true`. |

Any tab in scope can be selected, including the user's own tabs. Selecting does not move it into the agent's tab group.

### `tab_close`

| Argument | Type | Description |
| --- | --- | --- |
| `tabId` | integer | Defaults to the current tab. |
| `force` | boolean | Close a tab the user opened. Requires an explicit `tabId`. Only when the user asked for it. |

Closes tabs the agent opened. For tabs the user shared, it only stops using them. A tab the user opened is left open and the tool returns an error, so an agent cannot close the user's page by accident. With `tabId` and `force: true`, it closes that tab.

## Navigation

### `navigate`

| Argument | Type | Description |
| --- | --- | --- |
| `url` | string | URL to load. Opens a tab if the session has none. |
| `action` | `back` \| `forward` \| `reload` | History navigation instead of `url`. |
| `waitFor` | object | After the load, wait for this condition (see **Waiting for content**). |
| `tabId` | integer | Target tab. |

Waits for the page to load (up to 25 s), then for `waitFor`, and reports the final URL and title: `Loaded https://example.com/ in tab 12. Title: "Example Domain".` Without `waitFor`, a title that is still the URL or "Loading…" gets up to 1.5 s to settle, since single-page apps set it late. If the page loads but `waitFor` fails, the result is an error that says so. Navigation never falls back to the tab in front: without a current tab or `tabId`, `url` opens a new agent tab. A blocked destination is refused. In "ask" mode, a new site, including one reached by a redirect, needs the user's approval.

## Reading

By default, `read_page` and `get_text` include visible top-level notices outside the main content before the main region. This includes HTML dialogs and elements with `role="alert"` or `role="alertdialog"`. Use `find` with `query: "alert"` or `query: "alert dialog"` to locate them, or read one by ref.

### `read_page`

| Argument | Type | Description |
| --- | --- | --- |
| `filter` | `all` \| `interactive` | `interactive` lists only controls and headings. Default `all`. |
| `ref` | string | Read only inside this element. |
| `region` | `main` \| `all` | `main` (default) shows open dialogs and the main content first, then the rest under "Outside main:", with large menus and sidebars collapsed. `all` keeps document order and collapses nothing. |
| `maxChars` | integer | Output budget, 1000–100000. Default 20000. |

Example output:

```text
Page: "Sign in" https://example.com/login
Main content first; large navigation and sidebars are collapsed. Pass region "all" for document order with nothing collapsed.
- main [ref=k3fz.e2]
  - heading "Sign in" [ref=k3fz.e3] [level=1]
  - form
    - textbox "Email" [ref=k3fz.e4] required type=email value=""
    - textbox "Password" [ref=k3fz.e5] required type=password value=""
    - checkbox "Remember me" [ref=k3fz.e6] unchecked
    - combobox "Language" [ref=k3fz.e7] value="English" options=["English", "Deutsch", "Español"]
    - button "Sign in" [ref=k3fz.e8]
Outside main:
- banner
  - link "Home" [ref=k3fz.e1] -> /
- navigation "Docs" [ref=k3fz.e9] (collapsed: 48 links, 2 buttons; pass this ref to read it)
```

The outline includes open and closed shadow DOM and same-origin iframes. Hidden elements are skipped. Password and payment field values are always masked. When the output is cut at `maxChars`, the note lists the refs of the sections that were left out, so you can read one with `ref`.

### `find`

Pass either `query` or `selector`. Add `ref` to limit the search to one element and its descendants.

| Argument | Type | Description |
| --- | --- | --- |
| `query` | string | Words matched against names, labels, placeholders, text and role words ("button", "link", "field", "checkbox", "menu item"). |
| `selector` | string | CSS selector instead of `query`. It reaches into shadow roots and same-origin frames. |
| `ref` | string | A visible element from `read_page` or `find`, such as a dialog or table row. The same limit applies to hints about unnamed controls. |
| `exact` | boolean | With `query`, match the entire accessible name, ignoring case and extra whitespace. Role words are literal. Default `false`. |
| `limit` | integer | 1–50. Default 10. |

```text
Matches for "search box":
- searchbox "Search docs" [ref=k3fz.e31] placeholder="Search…"
- button "Search" [ref=k3fz.e32]
```

Results outside the viewport are marked `(offscreen)`. By default, a query like "Apply button" requires a name match. Role words alone ("checkbox") list elements of that role. When a default query finds nothing, the result lists unnamed controls in view (such as icon buttons) with their refs and positions.

If several dialogs have a Save button, pass the dialog's ref to search only inside it. This example matches "Save" and skips "Save as". Exact searches return matches in page order and omit unnamed control hints.

```json
{ "ref": "k3fz.e4", "query": "Save", "exact": true }
```

To list only the dialog's buttons, use `{ "ref": "k3fz.e4", "selector": "button" }`. Use `exact` only with a query.

### `extract_links`

Read rendered links in page order without visiting their destinations. For example, to collect links to guides in the same site origin, call `extract_links` with these arguments.

```json
{ "query": "guide", "scope": "same-origin", "limit": 1 }
```

| Argument | Type | Description |
| --- | --- | --- |
| `ref` | string | Search this element and its descendants. Defaults to the entire page. |
| `query` | string | Case-insensitive substring of the accessible name or absolute URL. |
| `scope` | `all` \| `same-origin` \| `external` | Compare scheme, host and port with the top page. Default `all`. |
| `unique` | boolean | Keep the first matching link for each absolute URL, including its query and fragment. Default `true`. |
| `offset` | integer | Skip this many matches after filtering and deduplication. Default 0. |
| `limit` | integer | Return 1–100 links. Default 25. |

The JSON result comes before the usual tab details.

```json
{"links":[{"ref":"k3fz.e12","name":"Start here","url":"https://example.org/guide"}],"nextOffset":1}
```

Pass `nextOffset` as `offset` with the same filters to continue. A value of `null` means there are no more matches. Each call reads the current page, so changes to the page may shift the results. Use a returned ref with `click` or in a [batch](#batch).

The tool resolves relative URLs against each document's base URL, including in same-origin frames. It skips hidden links, empty or malformed addresses, non-HTTP(S) schemes, embedded credentials and addresses longer than 8192 characters. Display names are shortened to 200 characters. Destinations are page content and may point to sites you cannot access.

### `get_text`

| Argument | Type | Description |
| --- | --- | --- |
| `ref` | string | Only text inside this element. Overrides `region`. |
| `region` | `main` \| `all` | `main` (default): the main content (`role="main"` or `<main>`), or the page without navigation, sidebars and trees when there is none. `all`: the whole page. |
| `grep` | string | Only lines matching this case-insensitive pattern (a regular-expression subset, below), at most 200 characters. |
| `context` | integer | Lines of context around each `grep` match, 0–10. Default 0. |
| `near` | string | Start at the first occurrence of this text. |
| `links` | boolean | Render links as `[text](url)`. Default `false`. |
| `offset` | integer | Character offset to continue from. |
| `maxChars` | integer | 500–100000. Default 15000. |

Returns headings as `#`, list items as `-`, and table rows as `| a | b |`. Long pages end with a note giving the next `offset`.

Tables skip hidden text and empty rows. Image alt text that repeats the cell text appears once. Trend icons become ↑ or ↓ only when their label, title, class or `data-testid` says so unambiguously; other icons next to numbers show as `[icon]`, and a direction is never guessed. A percent badge and the value are separated by ` · `, whichever comes first and even when the page puts no space between them: `89 · ↓40.3%`, `↓40.3% · 89`, `↑>1,000.0% · 12,345`. When rows are still empty because they load on scroll, a note gives the ref of the first one; `extract_table` loads them for you.

With `grep`, each match is shown with its line number and offset (pass the offset to read around it):

```text
2 matching lines for /order #100[12]/i in the main content:
--- line 47 (offset 632)
  | --- | --- |
> | Order #1001 | 1,250.00 |
> | Order #1002 | 1,260.00 |
  | Order #1003 | 1,270.00 |
```

`grep` runs its own matcher, not the browser's regular-expression engine, so no pattern can backtrack: each line takes time proportional to its length times the pattern size, and the time limit (about 1 s per call) is checked while matching. Supported:

- literal text (matched case-insensitively), `.`, `\d \D \w \W \s \S`, `\b \B`, `\t \n \r \f \v \0 \xHH \uHHHH \u{H…}`, `\p{…} \P{…}` and other escaped punctuation such as `\.` or `\$`;
- classes such as `[a-z0-9_]`, `[^,]`, `[\w-]`;
- `^` and `$` (start and end of a line), groups `( )`, `(?: )` and `(?<name> )`, alternatives `|`;
- repeats `*`, `+`, `?`, `{n}`, `{n,}`, `{n,m}` (counts up to 1000; lazy forms such as `*?` find the same lines).

Back-references (`\1`, `\k<name>`) and lookahead or lookbehind (`(?=…)`, `(?<!…)`) are refused with an explanation, as are patterns that grow past 2000 states once `{n,m}` copies are counted. When the time limit ends the search, the result says how many lines were searched.

### `extract_table`

| Argument | Type | Description |
| --- | --- | --- |
| `selector` | string | CSS selector of the table or grid (or of an element containing one). Default: every visible table and grid, in page order. |
| `ref` | string | The table, or an element inside it. |
| `index` | integer | Which match, from 0. Default 0. |
| `scrollIntoView` | boolean | Scroll the table, and rows that are still empty, into view so lazy content loads. Default `true`. |
| `waitRows` | integer | Wait until the table has at least this many data rows. Default 1. |
| `timeout` | number | Seconds to wait for rows, per page, 0.5–60. Default 15. |
| `format` | `json` \| `csv` | Default `json`. |
| `pages` | object | `{ "next": "Next page", "max": 5 }`: the exact name of the next-page button or link, and the page limit (default 5, at most 50). |
| `maxRows` | integer | Stop after this many rows, 1–5000. Default 500. |

Reads HTML tables and ARIA grids (`role="grid"`, `role="table"`, `role="treegrid"`). The first line summarizes; JSON keeps one row per line:

```text
Table "Orders" [ref=k3fz.e40]: 12 rows × 3 columns from 3 pages, complete.
{"columns":["Order","Total","Change"],"rows":[
{"Order":"Order #1001","Total":1250,"Change":{"value":89,"delta":"-40.3%"}},
…
],"pages":3,"complete":true}
```

- Numbers are converted only when unambiguous: `1,234.5` → `1234.5`, `(1,200)` → `-1200`, `$89` → `89`. With a page language that writes decimal commas (`de`, `pt-BR`, …), `1.234,5` → `1234.5`. Codes with leading zeros, versions, dates and ambiguous values such as `1,5` on an English page stay text. Empty cells are `null`, never `0`.
- A value with a percent change, before or after it, becomes `{ "value": 89, "delta": "-40.3%" }`. The sign comes from the text or a trend arrow; without either, the delta has no sign, and an unnamed icon stays visible (`"[icon] 7.5%"`). Qualifiers and grouping are kept: `↑ >1,000.0% 12,345` → `{ "value": 12345, "delta": ">+1,000.0%" }`. A bare percent before a number with no arrow, sign or qualifier (`40% 3`) stays text.
- Column names are kept unique: an empty header becomes `Column 3`, a repeated one `Visits (2)`, so no column is lost.
- With `pages`, the tool clicks the control named exactly `next` that is nearest to the table, waits for the table to change, and repeats until the control is disabled or missing or `max` pages were read. Before each click it checks again that the tab is still in scope, on an allowed site and not paused. If the table is gone, it stops without clicking anything. A page that does not change stops the run, and a page whose rows equal an earlier page (pages that wrap around, or a reload with the same rows) is not added again. At `maxRows` or `pages.max` it only checks whether the next control is still enabled, without clicking it. A control that navigates to a new URL works with `selector`, not `ref`.
- One call has at most 150 s in all, and less when the MCP server waits less; pages that do not fit are left out with a note.
- `complete` is `false` when rows stayed empty, fewer than `waitRows` rows (or none) appeared, `maxRows` or `pages.max` cut the run while more was available, the table did not change or repeated, time ran out, or the user paused agents; `notes` say why. In CSV, notes come on the line before the header.
- Grids that render only the rows in view are detected when they say so: `aria-rowcount` larger than the rows in the page, or gaps in `aria-rowindex`. The result is then marked incomplete; filter the grid, or scroll it and extract again. A grid that recycles rows without these attributes cannot be told apart from a short table.
- Output is limited to 5000 rows, 200 columns, 2000 characters per cell and about 3 MB of UTF-8 per call. The size includes repeated JSON keys or CSV quoting. The tool reports partial results when the next row will not fit.
- CSV fields that a spreadsheet would run as formulas (`=`, `+`, `-`, `@` followed by text) are prefixed with `'`.

### `screenshot`

| Argument | Type | Description |
| --- | --- | --- |
| `ref` | string | Capture only this element (scrolled into view). |
| `clip` | object | `{ "x", "y", "width", "height" }` in CSS pixels of the viewport: capture only this rectangle. Not with `ref`. |
| `format` | `jpeg` \| `png` | Default `jpeg`, or the format of `path`. |
| `quality` | integer | JPEG quality 10–100. Default 75. |
| `focus` | boolean | Default `true`: bring the tab to the front if needed. `false` returns an error instead when the tab is not showing. |
| `path` | string | Also save the image under this file name in the folder the user configured (see below). |

Captures the visible viewport. The image uses CSS pixels and is scaled down so the longest side is at most 1568 px. `click` coordinates measured in a scaled or clipped image are converted automatically. The text reports the scroll position of the window and of the main scroll container. The tab is brought to the front of its own window first unless `focus` is `false`; other windows are not touched.

**Saving to a file.** `path` works only when the user starts the MCP server with `TRAP_IN_CHROME_SCREENSHOT_DIR` set to a folder. It takes a plain file name such as `checkout.png` (letters, digits, spaces, dots, dashes and underscores, ending in `.png`, `.jpg` or `.jpeg`); folders, `..` and absolute paths are refused. Existing files and links are never overwritten. The server writes the file itself after checking that the data is an image of the right format; the browser never sees the path. The image is still returned inline. The on-page activity indicator is hidden during capture, so it never appears in the image. Visible content is not redacted. A tab switch during capture discards the image.

## Acting

**Confirmations and prompts (0.5.0).** Use the optional `dialogs` argument on `click`, `hover`, `type_text`, `fill_form` or `press_key`. It answers native `confirm()` and `prompt()` calls made synchronously in the top page during that action. Supply zero to eight responses in the order the page will ask for them, including across multiple key presses or form fields in one call. For example, these `press_key` arguments accept a confirmation and enter a list name.

```json
{
  "ref": "k3fz.e12",
  "keys": "Enter",
  "dialogs": [
    { "type": "confirm", "action": "accept", "message": "Create list?" },
    { "type": "prompt", "action": "accept", "message": "List name", "text": "Shopping" }
  ]
}
```

| Response | What the page receives |
| --- | --- |
| `{"type":"confirm","action":"accept"}` | `true` |
| `{"type":"confirm","action":"cancel"}` | `false` |
| `{"type":"prompt","action":"accept","text":"Ana"}` | `"Ana"` |
| `{"type":"prompt","action":"accept","text":""}` | An empty string, even when the page offers a default |
| `{"type":"prompt","action":"accept"}` | The page's default text, or an empty string if omitted |
| `{"type":"prompt","action":"cancel"}` | `null` |

- Add `message` to require an exact match, including case, spaces and line breaks. Otherwise the next dialog of the specified type matches any text. Use exact messages whenever possible. The limits are 512 UTF-16 code units for `message` and 4096 for `text`. Only an accepted prompt takes `text`.
- Omit `dialogs` to let the user answer. Pass `dialogs: []` to cancel and report unexpected confirmations or prompts. An unexpected type, message or extra dialog cancels that dialog, discards remaining answers and reports an error. Already running page code can continue. Unused answers also produce an error. Look at the page before retrying because the action may have already taken effect.
- Only supply answers authorized by the user. The result lists dialog messages and decisions. It omits the supplied answers and defaults, but the page can display or repeat them. Never send passwords, one-time codes, payment details or other secrets. In a batch, give each step its own responses.

**JavaScript alerts.** `click`, `hover`, `type_text`, `fill_form` and `press_key` accept `alerts`. The default `"report"` acknowledges native `window.alert()` calls made synchronously by handlers in the top page during input. The result quotes up to three messages of 300 characters each and counts any others. Treat the text as untrusted page content. To keep the browser's normal behavior for an action, use `"manual"`.

```json
{ "ref": "k3fz.e12", "alerts": "manual" }
```

Alerts do not consume entries in `dialogs`. Already open dialogs, calls in frames, asynchronous callbacks, saved copies of native functions and custom dialog functions can still require user interaction. Use normal page tools for HTML dialogs. If navigation interrupts reporting, check the destination before repeating the action.

### `click`

| Argument | Type | Description |
| --- | --- | --- |
| `ref` | string | Element to click (preferred). |
| `x`, `y` | number | Coordinates in the last screenshot of this tab, instead of `ref`. |
| `button` | `left` \| `right` \| `middle` | Default `left`. |
| `clickCount` | integer | `2` for a double click. |
| `modifiers` | array | Any of `Alt`, `Control`, `Meta`, `Shift`. |
| `waitFor` | object | Afterwards, wait for this condition (see **Waiting for content**). |

The element is scrolled into view, then receives pointer and mouse events and a click. If another element covers it, the result says so. Links with `target="_blank"` (and Ctrl, Meta or middle clicks) open in a new agent tab, which becomes current. The result names the control as it was before the click and reports what changed: `Clicked menuitemcheckbox "Show totals" [ref=k3fz.e14] unchecked; it is now checked.`, `… it is now disabled`, `… it was removed from the page`, and any navigation or new tab.

### `hover`

`ref`, or `x` and `y`. Moves the pointer over the element so that menus and tooltips driven by script appear.

### `type_text`

| Argument | Type | Description |
| --- | --- | --- |
| `text` | string, required | Text to type. |
| `ref` | string | Field to type into. Defaults to the focused element. |
| `mode` | `replace` \| `append` | Default `replace`. |
| `submit` | boolean | Press Enter afterwards. |

Works with inputs, text areas and `contenteditable` editors. Typing goes through the browser's editing commands, so frameworks such as React and rich editors see normal input events. Password, one-time-code and payment fields are refused.

### `fill_form`

| Argument | Type | Description |
| --- | --- | --- |
| `fields` | array, required | `[{ "ref": "k3fz.e3", "value": … }]`, up to 50 items. |

Values by control type:

| Control | Value |
| --- | --- |
| Text input, text area, editor | string |
| `<select>` | option value or visible label; array for multi-select |
| Checkbox, switch, radio | `true` or `false` |
| Date, time, range, color | string in the input's format, for example `2026-12-31` |

Fields are filled in order. If a control disappears, an option is disabled or ambiguous, or the page cancels or immediately reverses an edit, the tool stops and reports the fields completed so far and the one that failed. Earlier changes remain in place. Password, payment and one-time code protections also apply to recognized sensitive select controls.

### `upload_file`

| Argument | Type | Description |
| --- | --- | --- |
| `files` | array, required | Plain file names inside the upload folder, for example `["photo.jpg"]`. Up to 20. |
| `ref` | string | The file input, its button or label, or the area around it. Without it, the page's only file input is used, even a hidden one. |
| `waitFor` | object | Wait afterwards, for example until the page shows the finished upload. |
| `tabId` | integer | See `tabs_list`. |

Adds images, videos, documents or any other files to an `<input type="file">`, as if you had picked them, and sends the input's `input` and `change` events. Most pages start uploading at once. The tool does not submit the form.

**Turning it on.** It works only when the user starts the MCP server with `TRAP_IN_CHROME_UPLOAD_DIR` set to a folder. Names with folders, hidden files and links are refused. A wrong name lists the files in the folder. See [Files to upload](security.md#files-to-upload).

The files may have up to 1 GB in total. The page sees them only after every byte has arrived, so a failed or stopped transfer adds nothing. If several file inputs match, the error lists them with refs. Pages that only accept a drop, and inputs that take a folder, are not supported.

### `press_key`

| Argument | Type | Description |
| --- | --- | --- |
| `keys` | string, required | Key names or combos separated by spaces: `Enter`, `Tab`, `Shift+Tab`, `Escape`, `Backspace`, `ArrowDown`, `PageDown`, `Home`, `F5`, `Control+A`, `a`. |
| `ref` | string | Focus this element first. |
| `repeat` | integer | Repeat the whole sequence, 1–50. |
| `waitFor` | object | Afterwards, wait for this condition (see **Waiting for content**). |

The tool dispatches keyboard events, then performs the usual browser default when the page does not cancel it:

- **Enter** submits forms, activates buttons and links, and adds line breaks in text areas.
- **Tab** moves focus.
- **Space** toggles controls.
- **Arrows** change `<select>` values and move the caret.
- **Page keys** scroll.
- **Escape** asks the focused HTML dialog or a single unambiguous modal to close. It respects the dialog's `closedby` setting and canceled events, and reports whether the dialog stayed open.
- **Control+A / Meta+A** selects all.

Clipboard shortcuts are not performed. Tab can leave a sensitive field, but key presses that would edit it or submit it with Enter are refused. Arrow keys skip disabled options and disabled option groups.

### `scroll`

| Argument | Type | Description |
| --- | --- | --- |
| `direction` | `up` \| `down` \| `left` \| `right` | Default `down`. |
| `amount` | integer | Pixels. Default 80% of the visible size. |
| `ref` | string | Scroll inside this element's scroll container. With no direction, scroll the element into view. |
| `waitFor` | object | Afterwards, wait for this condition, for example rows that load on scroll. |

Without `ref`, scrolls the window, or the main scroll container when the window does not scroll (apps with a scrolling panel). Reports what scrolled, the position, the percentage and whether the end was reached, for example `Scrolled down 650px in main [ref=k3fz.e1]. Scroll container main [ref=k3fz.e1]: 650 of 3303 px (20%). Window: does not scroll.`

### `wait_for`

| Argument | Type | Description |
| --- | --- | --- |
| `text` | string | Wait until the text appears (case-insensitive). With `selector` or `ref`, only inside the matching element. |
| `textGone` | string | Wait until it disappears (inside `selector` or `ref` when given). |
| `selector` | string | Wait for a CSS selector to match. |
| `ref` | string | Wait for an element. |
| `state` | `visible` \| `inViewport` \| `hidden` | For `selector` and `ref`. `visible`: rendered, possibly scrolled out of view. `inViewport`: rendered and on screen, not cut off by a scrolling panel, an `overflow` clip or a frame. Default `visible`. |
| `minCount` | integer | With `selector`: at least this many matches, 1–1000. |
| `stableMs` | integer | Also wait until the matched elements have held with no changes inside them for this long, 0–10000 ms. Changes next to them (a ticking clock, an animation) do not count; a match that is replaced, added or removed does. |
| `seconds` | number | Plain delay (0–30 s) when no condition is given. |
| `timeout` | number | Seconds before giving up, 0.5–60. Default 10. |

If the page navigates while waiting, the wait continues on the new page (not with `ref`, which belongs to the old page). Pressing Stop ends the wait. On timeout, the result says what was found instead:

```text
Timed out after 1 s waiting for "#card-a". "#card-a" matches 1 element (1 visible). None contains "Ready". "Ready" does appear elsewhere on the page, outside "#card-a"; the wait only counts text inside it.
```

### `batch`

| Argument | Type | Description |
| --- | --- | --- |
| `steps` | array, required | Up to 25 `{ "tool": "...", "args": { … } }` items. |
| `stopOnError` | boolean | Default `true`. |
| `output` | `all` \| `last` \| `errors` | `all` (default): every step. `last`: the last step and any failures. `errors`: failures only. Images are always included. |

```json
{
  "steps": [
    { "tool": "find", "args": { "query": "First name", "exact": true } },
    { "tool": "find", "args": { "query": "Email", "exact": true } },
    { "tool": "fill_form", "args": { "fields": [
      { "ref": "$step.1.0", "value": "Ada" },
      { "ref": "$prev.0", "value": "ada@example.com" }
    ] } },
    { "tool": "find", "args": { "query": "Join", "exact": true } },
    { "tool": "click", "args": { "ref": "$prev.0", "waitFor": { "text": "Welcome" } } }
  ],
  "output": "last"
}
```

In a `ref` argument, use `"$prev.0"` (or `"$prev"`) for the first ref from the previous step. Use `"$step.1.0"` for the first ref from step 1 or `"$step.2.1"` for the second ref from step 2. Step numbers start at 1 and ref indexes start at 0. In the example, `fill_form` uses refs from both searches. Field values and other text stay literal.

Only structured results from earlier successful steps in the same batch can supply refs. Page text cannot supply them. Hidden and failed steps still count toward step numbers. If any placeholder points to a missing or invalid ref, the entire step is skipped and reported as failed, including all fields in a `fill_form` step. After navigation or reload, find the element again for a fresh ref.

Steps are separated by blank lines. The tab line appears once, and again only when the tab or URL changes.

## Errors the agent should expect

| Message | Meaning |
| --- | --- |
| "No browser is connected" + pairing code | Pass the code to the user. |
| "The user denied access to …" | Do not retry; ask the user. |
| "… is not available to this session" | The reason follows: blocked site, private window, browser page, another session's tab, or (restricted access) not opened by the agent or shared by the user. |
| "… is the user's own tab, so it was left open" | `tab_close` on a user tab. Close it only if the user asked, with `tabId` and `force: true`. |
| "No current tab" | Action tools need `tab_select`, `tab_open` or a `tabId` first. |
| "Element … is no longer on the page" | Call `read_page` or `find` again. |
| "Ref … comes from another page or an earlier load of this page" / "Ref … is from tab N" | The page reloaded or navigated, or the ref belongs to another tab. Read the page again, or pass that `tabId`. |
| "The user paused agent control" / "The user paused all agents" | The user pressed Stop or the toolbar switch. Wait for the user to resume. |
| "Only http and https pages can be used" | Browser pages, files and data URLs are out of scope. |
