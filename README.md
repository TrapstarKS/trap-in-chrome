<p align="center">
  <img src="docs/assets/logo.svg" width="96" height="96" alt="Trap in Chrome logo">
</p>

<h1 align="center">Trap in Chrome</h1>

<p align="center">
  Control Chrome, Opera GX and Firefox from an MCP client on your computer.<br>
  <a href="https://github.com/TrapstarKS/trap-in-chrome/releases/latest">Download</a> · <a href="#quick-start">Quick start</a> · <a href="docs/tools.md">22 tools</a> · <a href="CONTRIBUTING.md">Contribute</a>
</p>

---

Ask your agent to open a site, list all the links in a section, fill out a form or check a layout. Trap in Chrome connects your MCP client to your existing browser profile through two components.

- **A browser extension** for Chrome, Opera GX and Firefox. Other Chromium browsers such as Edge and Brave should also work. It acts in the tabs you allow.
- **A local MCP server** (`trap-in-chrome-mcp`). Your AI app starts it over stdio. It connects to the extension through an authenticated loopback bridge.

Use it with a client that can start local MCP servers over stdio, such as Claude Code, Claude Desktop, Cursor, VS Code or Codex.

<p align="center">
  <img src="docs/assets/indicator.png" width="760" alt="A web page with a glowing edge and a floating status pill that reads Smoke Test, Waiting for Note saved, with a Stop button">
</p>

While an agent works in a tab, the page glows softly at the edges and a small pill shows **which app** is acting (the name your AI app reports, such as "Claude Code" or "Codex") and **what it is doing**. Press **Stop** on any page to pause every agent at once. The indicator is never captured in screenshots and does not block clicks on the page.

- **Full access by default.** After you pair, agents can use every regular tab in the browser and every website, without prompts. Blocked sites, private windows and browser pages stay off limits.
- **Restricted access is one click away.** In settings you can limit agents to tabs they open and tabs you share, and make every new site wait for your approval.
- **You stay in control.** Pause from the toolbar, press Stop on the page, block sites, or revoke pairing at any time.

> [!IMPORTANT]
> With full access, an agent can read and act in pages where you are signed in: email, banking, admin consoles. Use restricted access, or block those sites, if you do not want that. See [Choosing access](#choosing-access).

<p align="center">
  <img src="docs/assets/popup.png" width="300" alt="Extension popup showing full access, a connected agent session and its current action">
  &nbsp;
  <img src="docs/assets/access.png" width="430" alt="Access settings with tab and website options">
</p>

## Contents

- [Quick start](#quick-start)
- [Choosing access](#choosing-access)
- [Tools](#tools)
- [How it works](#how-it-works)
- [Safety model](#safety-model)
- [Limitations](#limitations)
- [Development](#development)
- [Documentation](#documentation)

## Quick start

Version 0.6.0 can add images, videos and other files to a page from one folder you allow. Install its extension and MCP server together, restart your MCP client and reload open tabs after updating.

You need **Node.js 22 or newer** (tested on 24) and a supported browser: Chrome or another Chromium browser 116+, or Firefox for desktop 140+.

### 1. Download

Download **one browser package** and **the MCP server** from the [latest release](https://github.com/TrapstarKS/trap-in-chrome/releases/latest).

| File | For |
| --- | --- |
| [`trap-in-chrome-chromium-0.6.0.zip`](https://github.com/TrapstarKS/trap-in-chrome/releases/download/v0.6.0/trap-in-chrome-chromium-0.6.0.zip) | Chrome, Opera GX and other Chromium browsers |
| [`trap-in-chrome-firefox-0.6.0.zip`](https://github.com/TrapstarKS/trap-in-chrome/releases/download/v0.6.0/trap-in-chrome-firefox-0.6.0.zip) | Firefox |
| [`trap-in-chrome-mcp-0.6.0.zip`](https://github.com/TrapstarKS/trap-in-chrome/releases/download/v0.6.0/trap-in-chrome-mcp-0.6.0.zip) | The MCP server (all platforms) |
| [`SHA256SUMS.txt`](https://github.com/TrapstarKS/trap-in-chrome/releases/download/v0.6.0/SHA256SUMS.txt) | Checksums |

To verify just the files you downloaded, compare `shasum -a 256 *.zip` on macOS, `sha256sum *.zip` on Linux or `Get-FileHash *.zip` in PowerShell with the entries in `SHA256SUMS.txt`.

### 2. Install the extension

**Chrome (or Edge, Brave):** unzip the Chromium archive into a folder you will keep. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose that folder.

**Opera GX:** unzip the Chromium archive. Open `opera://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the folder.

**Firefox:** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and pick the Firefox zip. Temporary add-ons are removed when Firefox restarts. For a permanent install, the add-on must be signed by Mozilla; see [docs/setup.md](docs/setup.md#firefox).

Then pin the extension so its toolbar button stays visible.

### 3. Add the MCP server to your AI app

Unzip the MCP server archive to a permanent location. Run the following command to print a config with absolute paths. Add `--json` for JSON alone or `--format codex` for Codex TOML.

```sh
node /path/to/trap-in-chrome-mcp/bin/trap-in-chrome-mcp.js config
```

**Claude Code**

```sh
claude mcp add trap-in-chrome -- node /path/to/trap-in-chrome-mcp/bin/trap-in-chrome-mcp.js
```

**Claude Desktop, Cursor, Windsurf and other JSON configs**

```json
{
  "mcpServers": {
    "trap-in-chrome": {
      "command": "node",
      "args": ["/path/to/trap-in-chrome-mcp/bin/trap-in-chrome-mcp.js"]
    }
  }
}
```

More clients (VS Code, Codex) are covered in [docs/setup.md](docs/setup.md#mcp-clients).

### 4. Pair

Ask your AI app to *check the browser status*. It calls `browser_status` and replies with a code such as `K7QM-3XPA`. Click the Trap in Chrome toolbar button and enter the code. You can paste the whole reply if it contains one pairing code. Pairing happens once per browser profile.

You can also pair from a terminal:

```sh
node /path/to/trap-in-chrome-mcp/bin/trap-in-chrome-mcp.js pair
```

That's it. Ask your AI to "summarize the tab I have open" or "open example.com and check the pricing page". With the default access, no further prompts appear.

## Choosing access

Open the extension's settings and go to **Access**, or click **Change** in the popup.

Under **Site rules**, type part of a domain to filter the lists or paste a URL to check which rules apply without opening the page.

| Setting | Default | Restricted option |
| --- | --- | --- |
| **Tabs** | Every regular tab: tabs you already have open, new tabs, all normal windows | Only tabs the agent opens and tabs you share from the popup |
| **Websites** | Every website, except sites you block | Ask before each new site: allow until restart, always allow, or deny |

Some things never change with these settings:

- **Blocked sites always win.** An agent cannot read, act in, open or capture a blocked site, or see its title and address, even with full access.
- Private (incognito) windows, browser pages such as settings or extension stores, `file://` pages and internal addresses are never available.
- Text tools refuse password fields and recognized payment and one-time code fields.
- An agent session never sees another session's tabs.
- `tab_close` only closes tabs the agent opened. It leaves your own tabs open unless the agent names the exact tab and passes `force: true`, which it should do only when you ask.

**Upgrading to 0.4.** Update the extension and the MCP server together, then restart your MCP client to refresh its tool list. Access defaults are unchanged. If you're coming from a version before 0.3, element refs now look like `k3fz.e12`, and `read_page` and `get_text` start with the main content (pass `region: "all"` for menus and sidebars). See the [changelog](CHANGELOG.md).

**Upgrading from 0.1.** If you never saved settings in 0.1, the update switches you to full access, and the popup tells you so once. If you saved settings in 0.1 (for example, you chose "always allow" or blocked a site), those choices are kept and agents stay limited to their own tabs and tabs you share. The popup's **Review access** button takes you to the new options.

## Tools

| Tool | What it does |
| --- | --- |
| `browser_status` | Shows connected browsers and this session's tabs. Shows a pairing code when no browser is connected. |
| `browser_select` | Chooses a browser when several are connected. |
| `tabs_list` | Lists the tabs this session may use, with a text filter and pagination. |
| `tab_open` | Opens a tab in the agent's tab group, optionally with a URL. |
| `tab_select` | Makes any available tab the current one, including tabs you opened. |
| `tab_close` | Closes an agent tab. Leaves your own tabs open unless asked explicitly. |
| `navigate` | Loads a URL, or goes back, forward or reloads. Reports redirects and can wait for content that renders late. |
| `read_page` | Returns a compact accessibility outline with element refs like `k3fz.e12`, main content first. |
| `find` | Searches by words, exact accessible name or CSS selector, optionally within one element. |
| `extract_links` | Lists link names, absolute URLs and clickable refs without visiting the destinations. Filters by text or origin and skips duplicates by default. |
| `get_text` | Returns readable text of the main content as light Markdown, paginated, or only lines matching `grep`. |
| `extract_table` | Reads a table or grid as JSON or CSV, with lazy rows, numbers and pagination. |
| `click` | Clicks by ref or screenshot coordinates. Can answer expected JavaScript dialogs and report control changes, new tabs and navigation. |
| `hover` | Sends pointer events to an element. |
| `type_text` | Types into inputs, text areas and rich editors. |
| `fill_form` | Sets many fields in one call: text, selects, checkboxes, radios, dates. |
| `upload_file` | Adds images, videos or documents from a folder you choose to a file input. Off until you set the folder. |
| `press_key` | Presses keys and combos such as `Enter`, `Tab` or `Control+A`. |
| `scroll` | Scrolls the page, an app's scrolling panel or an element, or scrolls an element into view. |
| `wait_for` | Waits for text (inside an element if given), a number of matches, stable content, or a delay. |
| `screenshot` | Captures the viewport, one element or a rectangle as JPEG or PNG; can save to a folder you configure. |
| `batch` | Runs several steps in one call. Reuse refs from the last step (`$prev.0`) or an earlier one (`$step.1.0`). |

Full parameters and examples: [docs/tools.md](docs/tools.md).

### Answering confirmations and prompts

With 0.5.0, the agent can answer a sequence of JavaScript dialogs as part of the input that opens them. For example, the following `click` confirms a rename and enters the new name.

```json
{
  "ref": "k3fz.e12",
  "dialogs": [
    { "type": "confirm", "message": "Rename this list?", "action": "accept" },
    { "type": "prompt", "message": "New name", "action": "accept", "text": "Weekend plans" }
  ]
}
```

Use `"action": "cancel"` to cancel either dialog. Responses expire with the input. Without `dialogs`, the user stays in control of confirmations and prompts. See [dialog handling](docs/tools.md#acting) for matching, cancellation and limits.

## How it works

```
AI app ──stdio/MCP──▶ trap-in-chrome-mcp ──ws://127.0.0.1:18727──▶ extension ──▶ your tabs
                       (hub or peer)          (paired, mutually authenticated)
```

- The first server process takes the loopback port and becomes the **hub**. More AI apps can run at the same time: each starts its own server process, which joins the hub as a **peer**. If the hub exits, a peer takes over and browsers reconnect on their own.
- Each browser profile pairs once and gets a 256-bit key. Every connection uses HMAC challenge and response **in both directions**, so the extension also checks it is talking to your server.
- Each AI session gets its own tab group for the tabs it opens, named after the app (for example "Claude Code"). Your own tabs are not regrouped. While an agent is acting in a tab, that tab shows the glowing edge and the status pill with a **Stop** button.

Details: [docs/architecture.md](docs/architecture.md).

## Safety model

- **Loopback only.** The bridge listens on `127.0.0.1`. It rejects web-page origins, unexpected `Host` headers (DNS rebinding) and unauthenticated clients.
- **Pairing.** One-time 8-character codes expire after 10 minutes and burn after 5 wrong attempts. Both sides prove they know the code before a key is issued.
- **Access you choose.** By default agents may use every regular tab and every site you have not blocked. In restricted mode they use only tabs they opened or you shared, and each new site (origin) needs your approval; redirects to a new origin ask again. Blocked sites, private windows and browser pages are always off limits.
- **Page access.** The tools work on HTTP and HTTPS pages. Agents cannot run shell commands, execute arbitrary JavaScript or access the cookie API. Text input tools reject password fields and recognized payment and one-time code fields.
- **Files to upload.** Agents cannot read local files, except to add files from one folder to a page after you set [`TRAP_IN_CHROME_UPLOAD_DIR`](docs/security.md#files-to-upload).
- **Screenshot files.** Screenshots are returned to the MCP client. To let the server save images as well, set [`TRAP_IN_CHROME_SCREENSHOT_DIR`](docs/security.md#screenshot-files) to an existing folder. The server only creates new images in that folder.
- **Visible and revocable.** The tab an agent is using carries an "AI" badge and the on-page indicator with the app's name. Stop on any page, or the toolbar switch, pauses all agents. You can revoke pairing in settings, or run `trap-in-chrome-mcp revoke --all`.

**Privacy.** The bridge runs locally and sends no telemetry. Your MCP client receives tool results and may forward them to a model provider. Screenshots can include anything visible in the tab, including sensitive information. With full access this applies to every tab you have open. Review the [security model](docs/security.md) and consider restricted access or blocked sites for sensitive accounts.

## Limitations

- Input is synthetic (DOM events), so pages see `isTrusted: false`. Most sites work, but a few ignore synthetic events, and CSS `:hover` styles do not react.
- Page tools cannot inspect the DOM of cross-origin iframes. Same-origin iframes and open or closed shadow DOM are supported.
- Screenshots capture the visible viewport and bring the tab to the front of its window (with `focus: false` they refuse instead).
- Tables whose rows are virtualized (rows are removed while scrolling) are read as far as they are in the page. `extract_table` marks the result incomplete when the grid advertises more rows (`aria-rowcount`, `aria-rowindex`); a grid that recycles rows without saying so cannot be detected.
- `get_text` `grep` supports a regular-expression subset (no back-references or lookaround); see [docs/tools.md](docs/tools.md#get_text).
- Input tools handle native JavaScript dialogs synchronously in the top page. They report `alert()` by default. Delayed dialogs, frames, saved function references and dialogs already on screen may still need your attention.
- `upload_file` works with file inputs in the page. Drop areas without one, folder pickers, downloads and browser UI are out of scope.
- Firefox needs a signed build for permanent installs. The release archive can be loaded temporarily or submitted to addons.mozilla.org.
- The extension is not yet in the Chrome Web Store or addons.mozilla.org.

## Development

```sh
npm test            # unit and integration tests (no dependencies to install)
npm run build       # builds dist/chromium and dist/firefox
npm run smoke       # end-to-end test in a throwaway Chrome profile (full and restricted access)
npm run smoke -- --browser firefox   # or opera
npm run release     # builds the release archives and SHA256SUMS.txt in dist/release
```

Load `dist/chromium` or `dist/firefox` as an unpacked extension. Run the server from the repository with `node server/bin/trap-in-chrome-mcp.js`. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Documentation

- [Setup guide](docs/setup.md): browsers, MCP clients, pairing, several browsers, troubleshooting
- [Tool reference](docs/tools.md)
- [Security model](docs/security.md)
- [Architecture and bridge protocol](docs/architecture.md)
- [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Security policy](SECURITY.md)

## License

[MIT](LICENSE)

Trap in Chrome is an independent project. It is not affiliated with Google, Opera, Mozilla or Anthropic. Chrome is a trademark of Google LLC.
