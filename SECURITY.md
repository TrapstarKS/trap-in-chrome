# Security policy

Trap in Chrome controls a real browser, so security reports get priority.

## Reporting

Please report vulnerabilities privately through GitHub's **Report a vulnerability** button on the repository's Security tab. Do not open a public issue. Include:

- affected version, browser and OS;
- steps to reproduce or a proof of concept;
- the impact you expect, for example "a web page can send commands to the bridge".

Please leave out pairing codes, keys and private browsing data. Mention whether you want public credit for the report.

## Scope

In scope:

- anything that lets a web page, another extension, another local user or a remote party reach the bridge, pair, or control the browser;
- anything that gets around tab scope, site consent, blocked sites, private-window exclusion, the pause switch or Stop, or secret-field protections;
- anything that lets a page fake, hide or press the activity indicator's Stop button in a way that misleads the user;
- anything that leaks pairing keys or the hub secret;
- anything that makes the MCP server write outside the folder set by `TRAP_IN_CHROME_SCREENSHOT_DIR`, overwrite a file or follow a link when saving a screenshot;
- anything that lets one agent session use another live session's tabs.

The design and its known limits are described in [docs/security.md](docs/security.md).

## Supported versions

Only the latest release gets security fixes.
