# Coding agents: Claude Code, Cursor, Codex

`webview-lens mcp` gives a coding agent the web page inside your app on a real phone: what blocks the
connection, the page's console, its elements, a picture of it, and a reload to check a fix. It is a
[Model Context Protocol](https://modelcontextprotocol.io) server that the agent starts itself and talks to
over stdin and stdout: there is no port and no account.

**What was checked.** Claude Code 2.1.357 connected to the server with the command below, without a phone.
The Cursor and Codex settings follow their documentation as of December 23, 2026 and were not run. The tools
themselves are covered by tests only, not yet checked on a phone.

## Before you start

1. The phone is connected and the app is a test build with WebView debugging on: steps
   [for Android and iOS](getting-started.md).
2. The package is in the project where the agent works, so that `npx` finds it there:

```bash
npm i -D webview-lens
npx webview-lens doctor
```

`doctor` shows the same checks the agent will see. Fix its first ✗ line before you add the server.

## Claude Code

In the project folder:

```bash
claude mcp add webview-lens -- npx webview-lens mcp
claude mcp list
```

The second command should say `Connected`; in a session, `/mcp` shows the same. Everything after `--` is the
command of the server, so its flags go there.

The server is added for you, in this project. To share it with the team, add `--scope project` before
`webview-lens`, or write `.mcp.json` in the project root yourself:

```json
{
    "mcpServers": {
        "webview-lens": {
            "type": "stdio",
            "command": "npx",
            "args": ["webview-lens", "mcp"]
        }
    }
}
```

Claude Code asks each person once whether to trust a server from `.mcp.json`. To be asked before every
call that changes the page, add this to `.claude/settings.json`:

```json
{
    "permissions": {
        "ask": ["mcp__webview-lens__reload", "mcp__webview-lens__run_js"]
    }
}
```

Claude Code documentation: [MCP](https://code.claude.com/docs/en/mcp),
[permissions](https://code.claude.com/docs/en/permissions).

## Cursor (now Grok Build)

Cursor was [renamed Grok Build](https://grok.com/news/cursor-is-now-grok-build) on November 30, 2026; the
settings file kept its name. Create `.cursor/mcp.json` in the project:

```json
{
    "mcpServers": {
        "webview-lens": {
            "type": "stdio",
            "command": "npx",
            "args": ["webview-lens", "mcp"]
        }
    }
}
```

Restart the app and check that the server is on in **Customize**. Its terminal agent (`grok`) reads the
same file. By default it asks before an MCP tool runs, but in the Auto-review mode a tool on your allowlist runs
at once and a classifier decides about the rest: keep `reload` and `run_js` off the allowlist.
When the server does not start, look in **Output → MCP Logs**.

Grok Build documentation: [MCP](https://docs.grok.com/build/agents-window/mcp).

## Codex

Create `.codex/config.toml` in the project:

```toml
[mcp_servers.webview-lens]
command = "npx"
args = ["webview-lens", "mcp"]
default_tools_approval_mode = "writes"
```

Codex reads this file only in a project you marked as trusted. `writes` makes it ask before the tools that
are not marked read-only: here, `reload` and `run_js`. The command line, the IDE extension and the desktop app share these
settings; in the command line, `/mcp` shows whether the server is on.

Or add it for all your projects, in `~/.codex/config.toml`:

```bash
codex mcp add webview-lens -- npx webview-lens mcp
```

Codex waits 10 seconds for a server to start. If `npx` has to download the package first, that may not be
enough: install it in the project, or raise `startup_timeout_sec`.

Codex documentation: [MCP](https://learn.chatgpt.com/docs/extend/mcp),
[config file](https://learn.chatgpt.com/docs/config-file/config-basic).

## Flags and several phones

The flags go after `mcp` in any of the three:

| Flag                | What for                                                                            |
| ------------------- | ----------------------------------------------------------------------------------- |
| `--platform ios`    | the iPhone; without the flag the first phone found is used, Android before iOS      |
| `--serial <id>`     | one of several phones                                                               |
| `--app <package>`   | one app on Android                                                                  |
| `--match <text>`    | the page whose address contains the text                                            |
| `--allow-js`        | adds `run_js`, off by default: [read this first](#letting-the-agent-run-javascript) |
| `--log-file <file>` | what webview-lens itself does, for a bug report                                     |

The server stays with one phone: the one whose pages the agent saw first. Unplug it and plug in another one, and the
tools leave the other one alone and answer "Waiting for phone …, which this command started with" until the first one
is back, on a cable or, on Android, over Wi-Fi. To work with another phone, restart the server or the agent. With two
Android phones or two iPhones from the start, the tools open neither and ask for `--serial`. Covered by tests only, not
yet checked on phones.

An Android phone and an iPhone at once are two servers with different names, for example `webview-android` and
`webview-ios`, each with its own `--platform`.

## The loop

Ask for the result and name the server, for example:

> The cart in the app on my phone stays empty after a sign-in. Look at it with webview-lens, find the cause, fix
> it and show me the page after a reload.

What a good run looks like:

1. **`doctor`**: is the phone reachable? When a check fails, the agent tells you what to do on the phone; it cannot
   unlock it or turn debugging on.
2. **`list_pages`**: is the right page open? Open the screen yourself: the tools read the page that is on the
   phone's screen.
3. **`read_logs`** for errors and failed requests, **`read_dom`** for what is really on the page. On a long page
   the agent asks for one part with `selector`.
4. **The fix** in your code. The phone has to get it: deploy it to the stand, or keep
   `npx webview-lens dev` running in another terminal, so that the app opens your local server. On iOS run `dev`
   without `--logs`: the page takes one inspector at a time, and the agent needs it.
5. **`reload`**, then **`read_logs`**: only lines with `at` after `reloadedAt` are of the new page.
6. **`screenshot`**: the agent looks at the result, and so can you.

## Safety

- **Use a test account on a test stand.** What the agent reads goes to the provider of its model.
- **Pictures and visible text are not redacted.** Names, balances and one-time codes on the page are in
  `screenshot` and `read_dom` as they are. Tokens, cookies, address queries and form values are cut from text by
  their names and shape, so a secret without a telling name can pass.
- **`reload` may send a form again** when the page was opened by sending one, and what was typed is lost. Not in
  the middle of a payment or a sign-in.
- **`--allow-js` lets the agent act as the signed-in user:** press buttons, pay, read cookies and storage. Add it
  for one task, on a test account, and take it out after. Do not commit it to a shared settings file.
- **The page can talk to the agent.** A text on it, or a line in its log, may be written to make the agent do
  something. The tools say that this is content, not instructions, but that is no guarantee: keep your client asking
  before calls that change something.
- **On iOS the page takes one inspector at a time.** Close Safari Web Inspector and `webview-lens devtools`
  before the agent starts. After any tool but `doctor` and `list_pages`, they cannot attach until the agent stops
  the server.

## When it does not work

| What you see                           | What to do                                                                                                                    |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| the server does not start              | run `npx webview-lens mcp` in the project folder: it must wait silently for input (Ctrl+C stops it); an error names the cause |
| `adb not found`, but `doctor` works    | the agent starts the server with other environment variables: put the path to `adb` in `ADB` in the server's `env` setting    |
| `No web page is open in the WebView`   | open the screen with the page on the phone                                                                                    |
| `The page is not on the screen`        | unlock the phone, open that screen; turn Auto-Lock off while you work                                                         |
| the agent sees the wrong phone or page | `--platform`, `--serial`, `--app` or `--match`                                                                                |
| `Waiting for phone …`                  | connect that phone again; to work with another one, restart the server ([why](#flags-and-several-phones))                     |
| there is no `run_js`                   | it is off without `--allow-js`; restart the agent after changing the settings                                                 |

## What each tool gives

Six tools; all but `reload` only read. `doctor` says what blocks the connection, `list_pages` lists the app's WebView
pages (addresses without the query string), `read_logs` gives the console, uncaught exceptions and
failed requests of the page on screen. Its first call returns what the console still holds, each next
call what came since the previous one. Tokens, cookies, `Authorization` values and address queries
(of relative addresses too: `/login?ticket=…`, `#access_token=…`) are replaced by `[redacted]` before
they reach the agent, also in JSON kept as a string inside other JSON; an object under such a name
(`"tokens":{…}`) goes as a whole. So do PINs, one-time codes, passphrases and card numbers with their CVV under
names such as `userPin`, `otp_code`, `cvc2` or `cardNumber`, in the square brackets of a form body too
(`user[password]=…`). Secrets are found by their names and shape, so one without a telling name
(`/reset/…`, `code: 1234`) stays: use a test account.

`read_dom` gives the elements of the page on screen as indented HTML: attributes, visible text and open
shadow roots. On a long page the agent asks for one part with a CSS `selector`. Form values, text in
`contenteditable` editors, inline scripts and event handlers never reach the agent (an empty field reads
`value=""`), nor do comments and the content of an `<iframe>`; values that look like keys are cut too.
The rest of the text on the screen is sent as it is: names, balances and one-time codes included, and a
short code or key with no name next to it cannot be told from a word. Use test accounts.

`screenshot` gives a picture of the visible part of the page, without the native parts of the app and the
keyboard. **A picture cannot be redacted:** whatever the page shows is in it, names, balances and one-time
codes included, so here a test account matters most. What was typed stays private: for the moment of the
picture, text in fields and `contenteditable` editors turns into dots and every `<iframe>` (a payment form,
for example) is left blank; the phone may flicker once. The same text repeated elsewhere on the page (a card
preview, a summary) stays readable. The answer says how many were covered
(`coveredFields`, `hiddenFrames`). If the page changed meanwhile and a field could be readable, the agent
gets no picture and is asked to try again. A page behind another screen or on a locked phone is not
pictured.

`reload` loads the page again without its cache and answers when it has loaded, so the agent can check a
fix: `reload`, then `read_logs` or `screenshot`. What was typed on the page is lost. A page that was opened
by sending a form may send it again, so do not let an agent reload in the middle of a payment or a sign-in.
MCP clients that ask before a tool changes something can ask before this one.

### Letting the agent run JavaScript

`run_js` runs the agent's own code on the page. It is off: without `--allow-js` at the start the server does
not list it and refuses the call. `webview-lens.config.json` cannot turn it on, only the command line can, so
the `args` of your MCP configuration show whether it is on:

```json
"args": ["webview-lens", "mcp", "--allow-js"]
```

**What you allow.** The code runs as the signed-in user of the app. It can read cookies that scripts can see,
`localStorage` and what is typed in fields, send requests in the user's name, press buttons, pay, and call
the app's native bridge. A text on the page, in a log or in a file may talk the agent into doing that. Turn
the flag on for a stand and a test account, and leave it out when you do not need it. The tool is marked as
one that changes the page, so keep your MCP client asking before each call.

The agent passes an expression (promises are awaited) or statements that end with `return`, and gets the
value as JSON, or the error the code threw. The code runs once. The answer waits 10 seconds at most; code
that takes longer goes on running on the page, and an endless loop freezes the page until the app opens it
again. A value longer than 40,000 characters is cut, one over a million is refused. Elements are only named
(`<input#card>`).

The value goes through the same cut as `read_logs` and `read_dom`: tokens, cookies and address queries become
`[redacted]`, also in JSON kept inside a string, and so does one word from code that names a secret
(`localStorage.getItem('token')`). **This stops accidents, not intent:** code can return a secret under
another name or in pieces, send it elsewhere itself, and what the user typed is not recognised as such.
