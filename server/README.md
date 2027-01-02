# trap-in-chrome-mcp

Local MCP server for [Trap in Chrome](https://github.com/TrapstarKS/trap-in-chrome). It lets AI apps use your browser through the Trap in Chrome extension.

- Requires Node.js 22 or newer. There are no dependencies to install.
- Speaks MCP over stdio. Your AI app starts it.
- Connects to the browser extension through an authenticated bridge on `127.0.0.1:18727`.

## Use

Print a ready-to-paste config for your AI app:

```sh
node bin/trap-in-chrome-mcp.js config
```

Use `config --json` for the standalone JSON object. For Codex, run `node bin/trap-in-chrome-mcp.js config --format codex` and paste the resulting section into `~/.codex/config.toml`. Both formats use absolute paths.

Claude Code:

```sh
claude mcp add trap-in-chrome -- node /absolute/path/to/trap-in-chrome-mcp/bin/trap-in-chrome-mcp.js
```

Other clients (JSON):

```json
{
  "mcpServers": {
    "trap-in-chrome": {
      "command": "node",
      "args": ["/absolute/path/to/trap-in-chrome-mcp/bin/trap-in-chrome-mcp.js"]
    }
  }
}
```

Then install the browser extension. Ask your AI app to check the browser status, and enter the pairing code it shows in the extension popup.

By default a paired app can use every regular tab and every website except the ones you block. You can restrict it in the extension's settings. The browser shows your app's name (from the MCP `initialize` message) in the page while it works, with a Stop button.

## Commands

```text
trap-in-chrome-mcp            Run the MCP server over stdio
trap-in-chrome-mcp pair       Print a pairing code and wait for a browser
trap-in-chrome-mcp status     Show browsers and agent sessions
trap-in-chrome-mcp pairings   List paired browsers
trap-in-chrome-mcp revoke ID  Remove a paired browser (--all for every browser)
trap-in-chrome-mcp config     Print paths and an MCP config snippet
```

For scripts, `status --json` prints the bridge mode, hub, browsers and agent sessions. Mode `peer` means a hub was running. Mode `hub` means the command started a temporary hub. Check each browser's `connected` flag. Use `pairings --json` to read the array of saved pairings without starting a bridge. Both reports omit credentials and send logs to standard error.

Configure the server with `TRAP_IN_CHROME_PORT`, `TRAP_IN_CHROME_HOME`, `TRAP_IN_CHROME_LOG`, `TRAP_IN_CHROME_SCREENSHOT_DIR` and `TRAP_IN_CHROME_UPLOAD_DIR`. Set these in the client separately if needed.

Full documentation is in the [repository](https://github.com/TrapstarKS/trap-in-chrome): setup, tools and security model.

## License

MIT
