# Setup guide

- [Requirements](#requirements)
- [Install the extension](#install-the-extension)
- [Install the MCP server](#install-the-mcp-server)
- [MCP clients](#mcp-clients)
- [Pair a browser](#pair-a-browser)
- [Access](#access)
- [While an agent works](#while-an-agent-works)
- [Several browsers or profiles](#several-browsers-or-profiles)
- [Several AI apps at once](#several-ai-apps-at-once)
- [Settings](#settings)
- [Command line](#command-line)
- [Uninstall and revoke](#uninstall-and-revoke)
- [Troubleshooting](#troubleshooting)

## Requirements

| Component | Supported |
| --- | --- |
| Node.js | 22 or newer (tested on 24). The server uses only the standard library. |
| Chromium browsers | Chrome 116+ (tested on 159) and Opera GX (tested). Edge and Brave should also work. |
| Firefox for desktop | 140+ (tested on 162). |
| Operating systems | Tested on macOS and Linux (Firefox). Windows has not been tested. |

Download the [0.6.0 release](https://github.com/TrapstarKS/trap-in-chrome/releases/tag/v0.6.0) for your browser and the matching MCP server. To build from source, run `npm run release` and use the archives in `dist/release/`.

Check your files against `SHA256SUMS.txt` before installing:

```sh
shasum -a 256 *.zip                       # macOS
sha256sum *.zip                            # Linux
Get-FileHash .\trap-in-chrome-mcp-0.6.0.zip  # Windows PowerShell
```

## Install the extension

### Chrome, Edge, Brave

1. Unzip `trap-in-chrome-chromium-0.6.0.zip` into a folder you will keep, for example `~/Applications/trap-in-chrome`.
2. Open `chrome://extensions` (Edge: `edge://extensions`, Brave: `brave://extensions`).
3. Turn on **Developer mode**, click **Load unpacked** and select the folder.
4. Pin **Trap in Chrome** from the puzzle-piece menu.

The browser asks for permission to "read and change all your data on all websites". The extension needs that permission to act in your tabs. After install, a welcome page explains the access a paired AI app gets and lets you switch to restricted access before you pair (see [Access](#access)).

### Opera GX

1. Unzip `trap-in-chrome-chromium-0.6.0.zip` into a folder you will keep.
2. Open `opera://extensions`, turn on **Developer mode** and click **Load unpacked**.
3. Pin the extension from the extensions button in the sidebar or toolbar.

### Firefox

Firefox only installs extensions permanently when Mozilla has signed them.

- **Try it now:** open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and choose `trap-in-chrome-firefox-0.6.0.zip`. The add-on stays until Firefox restarts.
- **Permanent install:** this release does not include a Mozilla-signed `.xpi`. Use the temporary installation above.

The Firefox build uses Manifest V2 with a persistent background page. Firefox fully supports Manifest V2, and a persistent page keeps the local connection reliable.

## Install the MCP server

Unzip `trap-in-chrome-mcp-0.6.0.zip` to a permanent location. It creates a `trap-in-chrome-mcp` folder. To print a config with the absolute paths of your install, run:

```sh
node /path/to/trap-in-chrome-mcp/bin/trap-in-chrome-mcp.js config
```

On macOS and Linux you can also run the script directly (`./bin/trap-in-chrome-mcp.js`). On Windows, use `node` with the full path. In JSON configs, write backslashes as `\\`.

When you work from a clone of this repository, use `server/bin/trap-in-chrome-mcp.js` instead.

For clients that read `mcpServers`, run the following command to print just the JSON. If you have other servers, copy the `trap-in-chrome` entry into your existing `mcpServers` object.

```sh
node /path/to/trap-in-chrome-mcp/bin/trap-in-chrome-mcp.js config --json
```

## MCP clients

Replace `/path/to/trap-in-chrome-mcp` with your folder.

### Claude Code

```sh
claude mcp add trap-in-chrome -- node /path/to/trap-in-chrome-mcp/bin/trap-in-chrome-mcp.js
```

Add `--scope user` to make it available in every project.

### Claude Desktop

Edit `claude_desktop_config.json` (Settings → Developer → Edit Config):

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

If Claude Desktop cannot find `node`, use the absolute path that `which node` (or `where node` on Windows) prints. The `config` command prints it for you.

### Cursor

Add the same `mcpServers` block to `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project).

### VS Code (GitHub Copilot agent mode)

Add to `.vscode/mcp.json`:

```json
{
  "servers": {
    "trap-in-chrome": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/trap-in-chrome-mcp/bin/trap-in-chrome-mcp.js"]
    }
  }
}
```

### Codex CLI

Generate a block with the absolute paths of Node.js and the server.

```sh
node /path/to/trap-in-chrome-mcp/bin/trap-in-chrome-mcp.js config --format codex
```

Copy the output into `~/.codex/config.toml`. If you already have a `[mcp_servers.trap-in-chrome]` section, update its `command` and `args` in place. A manual entry can also use `node` if it is on your PATH.

```toml
[mcp_servers.trap-in-chrome]
command = "node"
args = ["/path/to/trap-in-chrome-mcp/bin/trap-in-chrome-mcp.js"]
```

### Windsurf and others

Any client that launches stdio MCP servers works. Use `node` as the command and the script path as the only argument.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `TRAP_IN_CHROME_PORT` | `18727` | Loopback port of the bridge. If you change it, set the same port in the extension settings. |
| `TRAP_IN_CHROME_HOME` | per-OS config dir | Where pairings and the hub secret are stored. |
| `TRAP_IN_CHROME_LOG` | `info` | `debug`, `info`, `error` or `silent`. Logs go to stderr. |
| `TRAP_IN_CHROME_SCREENSHOT_DIR` | not set | A folder where `screenshot` may save images when the agent passes `path` (plain file names only, never overwritten). Saving is off unless set. |
| `TRAP_IN_CHROME_UPLOAD_DIR` | not set | The only folder whose files `upload_file` may add to pages (plain file names, no subfolders). Uploads are off unless set. |

The default config directory is `~/Library/Application Support/trap-in-chrome` on macOS, `%APPDATA%\trap-in-chrome` on Windows and `~/.config/trap-in-chrome` on Linux.

## Pair a browser

1. Start your AI app so it launches the server.
2. Ask it to "check the browser status". The `browser_status` tool returns a code like `K7QM-3XPA`, valid for 10 minutes.
3. Click the Trap in Chrome toolbar button, type or paste the code and press **Pair**. You can paste the entire reply when it contains one code.

The popup then shows **Connected** with the AI sessions that are using this browser and what each one is doing. Pairing is stored in the browser profile and in the server's config directory, so you only do it once.

From now on the AI app can use your tabs with the access described next. Try "summarize the tab I have open": with the default access it reads the tab in front of you without any prompt.

## Access

Pairing gives the AI app access to this browser profile. Choose how much under **Settings → Access** (the popup's **Change** link opens it).

| Setting | Default | Restricted option |
| --- | --- | --- |
| **Tabs** | **All regular tabs**: any tab in a normal window, including tabs you opened before pairing and tabs in other windows | **Only agent tabs and tabs I share**: agents use the tabs they open; share others one by one from the popup |
| **Websites** | **All websites**: no prompts; any `http`/`https` site except blocked ones | **Ask before each new site**: a small window asks you each time an agent wants a new site |

The default means an agent can read and act in pages where you are signed in. If you keep it, add sensitive sites (bank, mail, admin consoles) to the **Blocked** list. A blocked site always wins: agents cannot list, read or open it.

In **Site rules**, type part of a domain to filter both lists. Paste a full URL such as `https://shop.example.com/orders` to see whether agents can use that site and which rules match. This check stays local and leaves your rules unchanged. A rule for `example.com` includes its subdomains. Use `*.example.com` for subdomains only or `https://shop.example.com` for one origin. Paths are ignored. A port in a domain rule, even `:443` or `:80`, limits it to that port.

In every mode, private windows, browser pages (settings, extension stores, `chrome://`, `about:`), `file://` pages and other agent sessions' tabs stay out of reach, and the text tools refuse password, payment and one-time code fields.

**How agents use your tabs.** When an agent reads without naming a tab and has no current tab, it uses the tab in front of your window and tells you so. To click or type, it first selects a tab (`tab_select`) or opens its own. It closes only tabs it opened; your tabs stay open unless you ask it to close a specific one.

**Upgrading from 0.1.** If you never saved settings in 0.1, the update switches you to full access and the popup tells you so once. If you saved settings (for example an "always allow" or a blocked site), they are kept and tabs stay restricted to agent tabs and shared tabs. Click **Review access** in the popup to change it.

## While an agent works

The tab the agent is using shows a soft glow around the page edge and a small status pill at the bottom with the app's name (as your AI app reports it, for example "Claude Code" or "Codex") and the current action, such as "Loading example.com", "Clicking “Save”" or "Taking a screenshot". The toolbar button shows "AI" on that tab.

- **Stop** in the pill pauses every agent in this browser, in every tab. The pill then says the agents are paused. Turn **Agent control** back on in the popup to resume.
- The indicator does not block the page: clicks pass through everywhere except on the pill itself.
- It is hidden while the agent takes a screenshot, so captures stay clean.
- It switches to "Waiting for the next step" between actions and disappears after 20 seconds without activity, when the session ends or when you pause.
- If your system asks for reduced motion, the glow and spinner stay still.

Alternative from a terminal:

```sh
node /path/to/trap-in-chrome-mcp/bin/trap-in-chrome-mcp.js pair
```

## Several browsers or profiles

Pair each browser or profile once; each gets its own key. When more than one is connected, the agent sees them in `browser_status` and picks one with `browser_select` (by name or id). Give each browser a clear name in the extension's **Settings → This browser → Name**, for example "Work Chrome" or "Firefox testing".

## Several AI apps at once

Each AI app starts its own server process. The first one owns the port (the hub); the others join it. All of them can use the same browsers at the same time. Each session's own tabs go into a tab group named after the app, and sessions cannot touch each other's tabs. With full access, two sessions may both use one of your regular tabs; the pill shows which app acted last. When the hub process exits, another one takes over within about a second and the browsers reconnect automatically.

## Settings

Open the toolbar popup and click **Settings**:

- **Name** of this browser, shown to agents.
- **Server port**, if you changed `TRAP_IN_CHROME_PORT`.
- **Agent tabs**: open them in the current window (grouped) or in a separate window.
- **Access**: all regular tabs (default) or only agent tabs and tabs you share; all websites (default) or ask before each new site. Manage the always-allowed and blocked lists, and clear approvals that last until restart.
- **Forget pairing** removes the browser's key and asks the server to revoke it if connected.

The popup also lets you:

- see the current access and change it;
- see each connected AI app and what it is doing;
- share the current tab with agents (restricted access), or take an agent's tab back;
- set access for the current site, including blocking it;
- pause all agents at once.

## Command line

If you installed the server from a ZIP, replace `trap-in-chrome-mcp` below with `node /path/to/trap-in-chrome-mcp/bin/trap-in-chrome-mcp.js`.

```text
trap-in-chrome-mcp            Run the MCP server over stdio (what AI apps start)
trap-in-chrome-mcp pair       Print a pairing code and wait for a browser
trap-in-chrome-mcp status     Show the bridge, browsers and agent sessions
trap-in-chrome-mcp pairings   List paired browsers
trap-in-chrome-mcp revoke ID  Remove one browser (id or prefix); --all removes every browser
trap-in-chrome-mcp config     Print paths and a ready-to-paste MCP config
```

### Output for scripts

| Command | Standard output |
| --- | --- |
| `config --json` | A JSON object with the `mcpServers` entry and absolute paths. |
| `config --format codex` | A TOML section for Codex with the same paths. |
| `status --json` | A JSON object with `mode`, `hub`, `browsers` and agent `sessions`. Check each browser's `connected` flag. |
| `pairings --json` | A JSON array of saved pairings with id, label, browser details and timestamps. An empty list is `[]`. |

The config commands print snippets without modifying client files. Set any custom [environment variables](#environment-variables) in your client separately.

In `status --json`, `"mode": "peer"` means the command joined a running hub. With `"mode": "hub"`, the command started a temporary hub that closes when the command exits. Both connected and offline browsers have `browser`, `browserVersion` and `platform` fields. Offline entries use the saved pairing details. To read saved pairings without starting a bridge, use `pairings --json`.

Both reports omit pairing keys, install IDs and the hub secret. Logs and errors go to standard error. An invalid output option exits with code 2 and leaves standard output empty.

## Uninstall and revoke

- To revoke one browser, use **Settings → Forget pairing** in that browser, or `trap-in-chrome-mcp revoke <id>`.
- To revoke everything, run `trap-in-chrome-mcp revoke --all`, or delete the config directory.
- To uninstall, remove the extension from the browser's extensions page, remove the server entry from your AI app's config, and delete the `trap-in-chrome-mcp` folder.

## Troubleshooting

**The popup says "Waiting for the MCP server".** Start your AI app with the server configured. Run `trap-in-chrome-mcp status` to check for active agent sessions. The extension retries every few seconds, then every 30 seconds. Click **Retry** to connect now.

**"Port 18727 is busy but no Trap in Chrome hub answered."** Another program uses the port. Set `TRAP_IN_CHROME_PORT` to another port in your MCP config, and set the same port in the extension settings.

**"That pairing code is wrong or expired."** Codes last 10 minutes and burn after 5 wrong attempts. Ask your AI app for the status again to get a fresh code.

**The agent says the site was denied.** With "Ask before each new site", you (or the 60-second timeout) declined the request. Change the site in the popup's **Site access** menu, then ask the agent to retry.

**The agent says a tab is "not available".** The reason follows in the message. A blocked site, a private window, a browser page or another session's tab is never available. With restricted access, agents only see tabs they opened and tabs you shared: use **Share this tab with agents** in the popup, or switch to all regular tabs in **Settings → Access**.

**The agent read the wrong tab.** Without a `tabId`, reads use the agent's current tab, or the tab in front of your most recently focused window. Bring the tab to the front, or tell the agent which tab to use.

**A click does nothing on a particular site.** Some sites ignore synthetic events. Ask the agent to try a different element, `press_key` with `Enter`, or coordinates from a screenshot.

**"Tab did not respond… a dialog may be blocking it."** Check the tab for an open alert, confirmation, prompt or print dialog. Handle it in the browser and check whether the previous action already took effect before retrying. For future actions, 0.5.0 can [answer expected confirmations and prompts](tools.md#acting) during the input that opens them. Install both components from the same build, restart the MCP client and reload existing tabs after updating.

**Nothing happens after clicking Stop on a page.** Stop pauses all agents, in every tab. Turn **Agent control** back on in the popup to resume.

**The glow stays on a page.** It clears after 20 seconds without activity. Pausing clears it at once.

**Node.js errors at start-up.** Run `node --version`. Trap in Chrome needs Node.js 22 or newer.
