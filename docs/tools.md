# Tool reference

All tools return text. `screenshot` also returns an image. Errors come back as tool results with `isError: true` and a message the agent can act on.

Page tools accept an optional `tabId`; without it they act on the session's current tab. Passing a `tabId` makes that tab current. Each page result ends with a line naming the tab, its title and URL.

**Refs.** `read_page` and `find` label elements with refs such as `e12`. Refs stay valid while the page is loaded, even if the DOM changes around them. They are cleared on navigation. Use them with `click`, `hover`, `type_text`, `fill_form`, `press_key`, `scroll`, `wait_for`, `screenshot`, `get_text` and `read_page`.

## Connection

### `browser_status`

Shows the bridge, paired browsers (connected or offline), other agent sessions, and this session's tabs. When no browser is connected, it returns a pairing code for the user. No arguments.

### `browser_select`

| Argument | Type | Description |
| --- | --- | --- |
| `browser` | string, required | Browser id, id prefix (4+ characters) or name, case-insensitive. |

You only need it when several browsers are connected.

## Tabs

### `tabs_list`

Lists the tabs this session may use. `*` marks the current tab.

```text
Tabs for Claude Code (* = current):
* [1843] Example Domain — https://example.com/
  [1850] Pricing — https://example.com/pricing
  [1802] Inbox — https://mail.example.com/ (shared by user)
```

### `tab_open`

| Argument | Type | Description |
| --- | --- | --- |
| `url` | string | http(s) URL. A bare domain becomes `https://…`, and `localhost:3000` becomes `http://…`. |
| `background` | boolean | Do not bring the tab to the front. Default `false`. |

The tab joins the session's tab group and becomes current. If the site is new, the user is asked first.

### `tab_select`

| Argument | Type | Description |
| --- | --- | --- |
| `tabId` | integer, required | A tab from `tabs_list`. |
| `focus` | boolean | Bring it to the front of its window. Default `true`. |

### `tab_close`

| Argument | Type | Description |
| --- | --- | --- |
| `tabId` | integer | Defaults to the current tab. |

Closes tabs the agent opened. For tabs the user shared, it only stops using them.

## Navigation

### `navigate`

| Argument | Type | Description |
| --- | --- | --- |
| `url` | string | URL to load. Opens a tab if the session has none. |
| `action` | `back` \| `forward` \| `reload` | History navigation instead of `url`. |
| `tabId` | integer | Target tab. |

Waits for the page to load (up to 25 s) and reports the final URL and title. If a redirect lands on a new site, the user is asked for that site too.

## Reading

### `read_page`

| Argument | Type | Description |
| --- | --- | --- |
| `filter` | `all` \| `interactive` | `interactive` lists only controls and headings. Default `all`. |
| `ref` | string | Read only inside this element. |
| `maxChars` | integer | Output budget, 1000–100000. Default 20000. |

Example output:

```text
Page: "Sign in" https://example.com/login
- banner
  - link "Home" [ref=e1] -> /
- main
  - heading "Sign in" [ref=e2] [level=1]
  - form
    - textbox "Email" [ref=e3] required type=email value=""
    - textbox "Password" [ref=e4] required type=password value=""
    - checkbox "Remember me" [ref=e5] unchecked
    - combobox "Language" [ref=e6] value="English" options=["English", "Deutsch", "Español"]
    - button "Sign in" [ref=e7]
  - paragraph [ref=e8]: Forgot your password? Reset it from the help page.
```

The outline includes open and closed shadow DOM and same-origin iframes. Hidden elements are skipped. Password and payment field values are always masked.

### `find`

| Argument | Type | Description |
| --- | --- | --- |
| `query` | string | Words matched against names, labels, placeholders, text and role words ("button", "link", "field"). |
| `selector` | string | CSS selector instead of `query`. It reaches into shadow roots and same-origin frames. |
| `limit` | integer | 1–50. Default 10. |

```text
Matches for "search box":
- searchbox "Search docs" [ref=e31] placeholder="Search…"
- button "Search" [ref=e32]
```

Results outside the viewport are marked `(offscreen)`.

### `get_text`

| Argument | Type | Description |
| --- | --- | --- |
| `ref` | string | Only text inside this element. |
| `links` | boolean | Render links as `[text](url)`. Default `false`. |
| `offset` | integer | Character offset to continue from. |
| `maxChars` | integer | 500–100000. Default 15000. |

Returns headings as `#`, list items as `-`, and table rows as `| a | b |`. Long pages end with a note giving the next `offset`.

### `screenshot`

| Argument | Type | Description |
| --- | --- | --- |
| `ref` | string | Capture only this element (scrolled into view). |
| `format` | `jpeg` \| `png` | Default `jpeg`. |
| `quality` | integer | JPEG quality 10–100. Default 75. |

Captures the visible viewport. The image uses CSS pixels and is scaled down so the longest side is at most 1568 px. The tab is brought to the front of its own window first; other windows are not touched. The on-page activity indicator is hidden during capture. Visible content is not redacted. A tab switch during capture discards the image.

## Acting

### `click`

| Argument | Type | Description |
| --- | --- | --- |
| `ref` | string | Element to click (preferred). |
| `x`, `y` | number | Coordinates in the last screenshot of this tab, instead of `ref`. |
| `button` | `left` \| `right` \| `middle` | Default `left`. |
| `clickCount` | integer | `2` for a double click. |
| `modifiers` | array | Any of `Alt`, `Control`, `Meta`, `Shift`. |

The element is scrolled into view, then receives pointer and mouse events and a click. If another element covers it, the result says so. Links with `target="_blank"` (and Ctrl, Meta or middle clicks) open in a new agent tab, which becomes current. The result reports any navigation or new tab.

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
| `fields` | array, required | `[{ "ref": "e3", "value": … }]`, up to 50 items. |

Values by control type:

| Control | Value |
| --- | --- |
| Text input, text area, editor | string |
| `<select>` | option value or visible label; array for multi-select |
| Checkbox, switch, radio | `true` or `false` |
| Date, time, range, color | string in the input's format, for example `2026-12-31` |

Fields are filled in order. On failure, the result lists the fields that were filled and the one that failed.

### `press_key`

| Argument | Type | Description |
| --- | --- | --- |
| `keys` | string, required | Key names or combos separated by spaces: `Enter`, `Tab`, `Shift+Tab`, `Escape`, `Backspace`, `ArrowDown`, `PageDown`, `Home`, `F5`, `Control+A`, `a`. |
| `ref` | string | Focus this element first. |
| `repeat` | integer | Repeat the whole sequence, 1–50. |

The tool dispatches keyboard events, then performs the usual browser default when the page does not cancel it:

- **Enter** submits forms, activates buttons and links, and adds line breaks in text areas.
- **Tab** moves focus.
- **Space** toggles controls.
- **Arrows** change `<select>` values and move the caret.
- **Page keys** scroll.
- **Escape** closes `<dialog>`.
- **Control+A / Meta+A** selects all.

Clipboard shortcuts are not performed.

### `scroll`

| Argument | Type | Description |
| --- | --- | --- |
| `direction` | `up` \| `down` \| `left` \| `right` | Default `down`. |
| `amount` | integer | Pixels. Default 80% of the visible size. |
| `ref` | string | Scroll inside this element's scroll container. With no direction, scroll the element into view. |

Reports the position, the percentage scrolled and whether the end was reached.

### `wait_for`

| Argument | Type | Description |
| --- | --- | --- |
| `text` | string | Wait until the page text contains it (case-insensitive). |
| `textGone` | string | Wait until it disappears. |
| `selector` | string | Wait for a CSS selector to match. |
| `ref` | string | Wait for an element. |
| `state` | `visible` \| `hidden` | For `selector` and `ref`. Default `visible`. |
| `seconds` | number | Plain delay (0–30 s) when no condition is given. |
| `timeout` | number | Seconds before giving up, 0.5–60. Default 10. |

If the page navigates while waiting, the wait continues on the new page.

### `batch`

| Argument | Type | Description |
| --- | --- | --- |
| `steps` | array, required | Up to 25 `{ "tool": "...", "args": { … } }` items. |
| `stopOnError` | boolean | Default `true`. |

```json
{
  "steps": [
    { "tool": "fill_form", "args": { "fields": [{ "ref": "e3", "value": "ada@example.com" }] } },
    { "tool": "click", "args": { "ref": "e7" } },
    { "tool": "wait_for", "args": { "text": "Welcome" } }
  ]
}
```

## Errors the agent should expect

| Message | Meaning |
| --- | --- |
| "No browser is connected" + pairing code | Pass the code to the user. |
| "The user denied access to …" | Do not retry; ask the user. |
| "… is not available to this session" | The tab was not opened by the agent or shared by the user. |
| "Element eN is no longer on the page" | Call `read_page` or `find` again. |
| "The user paused agent control" | Wait for the user to resume. |
| "Only http and https pages can be used" | Browser pages, files and data URLs are out of scope. |
