# Access for agents and outside tools

Status: accepted, 2026-12-30.

Three things, one source. Motorpool knows nothing about who uses them.

| Part | For | Works while Motorpool is closed |
|---|---|---|
| Console log, a file | Tools that read a console, and people after a crash | Yes |
| `discovery.json`, a file | Programs that are not agents and need a port, folders and cfg paths | Yes, as last known |
| MCP server, five tools | Agents | Answers that Motorpool is closed |

The file stays because programs cannot use an agent's tools. One core function, `describeServers()`, builds both the file and `list_servers`.

## Rule: agents cannot delete

No tool deletes, or prepares to delete: no teardown or teardown plan, removing from the list, dropping databases, or removing builds, worktrees, branches or logs. The app accepts an **explicit list of five tools**, defined apart from the UI contract. Nothing maps the contract, so a new contract method is never exposed by accident. A test pins the list.

| Could delete indirectly | Handling |
|---|---|
| Raw console command | No tool. Motorpool cannot tell what a command does |
| Cancelling a job (its undo removes what it made) | No job tools |
| Creating a worktree server (may clone a database; failure undoes itself) | No tool. If one is added later, it comes without cancel |
| Starting a server | The log is no longer emptied at start. A worktree server's `run/` folder is rebuilt, as at every start: generated copies only |
| Stopping something Motorpool did not start, or a `program` server (always ended by force) | Refused. The user can do it in the app |
| Trusting a cloned server, settings, keys | No tool |

This limits what Motorpool offers. It cannot limit what an agent does with its own shell.

## 1. Console log

`<appDir>/logs/<id>.log`, always on, for every server Motorpool starts.

- **Content:** what the process printed (`out`, `err`), UTF-8, colours kept, nothing added. Typed commands (`in`) are left out because they may hold secrets, and so are Motorpool's own notes (`app`).
- **Size:** one log runs on across starts. At 10 MB it is copied to `<id>.previous.log` and emptied, so about 20 MB per server. Copy, not rename: a reader holding it open can block a rename on Windows.
- **Removal:** both files go when the user removes the server. The teardown plan says so. One that another program holds open does not fail the teardown: a notice names it, its id is kept in `left-logs.json`, and the next launch tries again, unless the server list was damaged.
- **Failure:** never stops a server. Reported once per run as an `app` line in its console.
- **Secrets:** a server can print anything, so nothing is masked. The log sits in the user's profile, like the plain-text cfgs. Rule 5 must say so.

New `core/consolelog.ts`, fed by `onConsole` in `app.ts`. Writes for one server run in order, and quitting waits for them. The supervisor gains only a public way to add an `app` line.

## 2. Discovery file

`<appDir>/discovery.json`, normally `%APPDATA%\Motorpool\discovery.json`: `{ "version": 1, "servers": [ … ] }`. Each server has:

| Field | Meaning |
|---|---|
| `id`, `name` | `id` is stable and is the `motorpool_id` convar of `fxserver` servers Motorpool starts. `name` can change and is not unique |
| `launch`, `status` | `Launch.type` and `RunState.status` |
| `port` | `ServerView.port`: game port or null |
| `rootDir`, `dataDir` | `dataDir` is null when unknown |
| `worktreeOf` | Parent's id, or null |
| `log` | Path. Current only while `status` is `starting`, `running` or `stopping` |
| `cfgs` | File only. Every cfg it runs, in order. For a worktree server, the files now in `run/`, `main.cfg` first. Never `motorpool.cfg` |

Built from this list, never by copying a record: no cfg contents, `extraArgs`, `env`, notes, client, database or crash reason. Written with `writeAtomic` at the end of `publish()` when it changed, after the first `observe()`, and before quitting. Motorpool never reads it. Changing or removing a field raises `version`.

**Rules for a reader**
1. Read it at each use. Missing, unreadable or another version means no servers.
2. `status` is a hint: after a crash it still says `running`. Connect to `127.0.0.1:<port>`.
3. Before acting, have the tool's resource return `GetConvar('motorpool_id', '')`. For an `fxserver` entry that is `starting` or `running` it must equal `id`. It is empty for managers and servers started outside Motorpool.
4. Find a token by looking for your own convar in `cfgs`. Absent, or two different values: report it. Never read ports there.

A worktree server shares its parent's token. The same Windows account can read both, so a second one protects nothing. Rule 3 stops a call reaching the wrong server. "Bring over" stays as it is.

## 3. MCP server

**Shape.** Each agent starts a small stdio program, `out/main/mcp.js`, run by Motorpool's own exe as plain Node (`ELECTRON_RUN_AS_NODE=1`), so Node need not be installed and the single-instance lock does not apply. For each call it opens the app's named pipe, sends one JSON line, and reads one back.

- Pipe: `\\.\pipe\motorpool-<first 16 hex of sha256(appDir, lower case)>`. The program works out `appDir` as the app does: `MOTORPOOL_DATA`, else `%APPDATA%\Motorpool`.
- Request: `{ v: 1, tool, cwd, input }`, at most 64 KB, checked with zod. Reply: the existing `Reply` type. Unknown errors are not shown raw.
- Closed: the tools are still listed, and a call answers "Motorpool is not running. Ask the user to open it." It works once the app is open, with no reconnect. It never opens the app itself.
- Another `v`: "Motorpool was updated. Restart this session." Installing an update ends these programs, because the installer closes everything running from its folder.

**Tools.** `server` is an id or an exact name, always required. A name two servers share is an error that lists their ids. `folder` is the full path the agent is working in.

| Tool | Input | Output |
|---|---|---|
| `list_servers` | `folder?` | `folder`: the one used, `here: { id, name } \| null`, `note: string \| null`, `servers`: the fields above without `cfgs` |
| `read_console` | `server`, `after?`, `limit?` (1 to 500, default 100) | `server`, `status`, `lines: string[]`, `next`, `missed: boolean` |
| `start_server` | `server`, `folder` | `server: { id, name, rootDir }`, `status`, `port`, `reason: string \| null`, `next` |
| `stop_server` | `server`, `folder` | same |
| `restart_server` | `server`, `folder` | same |

- `list_servers` without `folder` uses the program's own working folder. The last three always need `folder`, because a subagent's differs; without it the error says what to pass.
- Codex shows a model only the server's `instructions`, cut at about 250 characters, until it looks a tool up. So they say what the tools need, and errors say how to call again.
- Results are one JSON text block, with no output schema, so nothing is sent twice. Failures set `isError`.
- `after` and `next` are opaque cursors holding the app session and line number. Without `after` you get the last lines, with it the first ones after it. `missed` is true when lines were dropped or the app restarted. At most 20,000 characters, colours removed, `in` lines left out. It reads the console in memory, not the log.
- The last three return when the server is running, stopped or crashed, or after 45 s with the current status, while the work goes on (Codex gives a tool 60 s by default). `next` points to just before the action. "Running" means its port answers; resources may still be loading.
- Stop and restart need a server that Motorpool itself has running.
- The first two are marked `readOnlyHint`; stop and restart are marked `destructiveHint`.

**Tools, not resources.** Both clients can read resources, but in MCP the application decides when to use them, while the model calls tools itself. The file as a resource would repeat `list_servers`.

**Picking the right server**
- There is never a default. Every reply names the server acted on.
- `here` is the server whose root contains `folder`, deepest first. If `folder` is in a linked git worktree, only a server at the top of that worktree counts, never the parent around it. Otherwise `here` is null and `note` says, for example, "This folder is a git worktree of X, but not a server in Motorpool."
- **Guard:** from a git worktree, start, stop and restart refuse any other server of the same repository. Both `folder` and the program's own working folder are checked, because a subagent may work in a worktree while its session began in the parent. Reading is not limited.
- Worktrees are recognised from `.git` files (`isLinkedWorktree`, `repoAbove`), so it holds without git installed.

**Security**
- No port is opened, so web pages cannot reach it and Origin checks, Host checks and tokens are not needed. The pipe's Windows permissions are the credential: only this account, administrators and the system can send to it.
- Setting `agents`: `off` (default), `read` (first two tools) or `control` (all five), enforced in the app. Settings shows it with a command to copy for each client.
- An untrusted cloned server cannot be started: the supervisor already refuses, and the answer sends the agent to the user.
- Console text and names are untrusted. The tool descriptions say they are data, not instructions.
- Each start, stop and restart adds an `app` line: "Restarted by an agent in <folder>."

**Registering once** (user scope; Settings fills in the paths):
```
claude mcp add motorpool -s user -e ELECTRON_RUN_AS_NODE=1 -- "<Motorpool.exe>" "<app.asar>\out\main\mcp.js"
codex mcp add motorpool --env ELECTRON_RUN_AS_NODE=1 -- "<Motorpool.exe>" "<app.asar>\out\main\mcp.js"
```

**Line with in-game tools.** Motorpool covers the server **process**: which exist, start, stop, and why one did not come up. Anything inside a running server (resources, commands, players, clients, SQL) belongs to a tool that runs there. `read_console` overlaps, so its description says: "Use for start-up failures and crashes. For a running server's resources, prefer a tool that runs inside it."

**Reuse.** `shared/agents.ts`: the five tools as zod schemas. `core/agents.ts`: guards, then the existing `CoreHandlers`. `core/pipe.ts`: `node:net`. `src/mcp/index.ts`: imports only `shared` and the SDK; extend the layer test. Use the official SDK (`@modelcontextprotocol/server` 2.x) as a dev dependency, bundled: about 420 KB. It serves both current protocol versions, which we should not maintain by hand.

**Trap:** in zod 4, `Settings.partial()` fills in defaults, so saving any other setting would switch `agents` back to `off`. `SettingsPatch` in `shared/domain.ts` leaves the default out. Keep a test on it.

## Rejected

- **HTTP on 127.0.0.1 in the app** (strongest alternative: no extra program). If the app is closed when a session starts, Claude Code tries three times and marks the server failed. It needs a fixed port, a token in every client's config, and Origin and Host checks. It also cannot see the agent's folder: MCP Roots is deprecated.
- **`Motorpool.exe --mcp` as a full app:** meets the single-instance lock and loads Electron for every session.
- **A default server from the working folder:** a subagent in a worktree would silently act on the parent.
- **Writing another tool's server list, or naming its token convar:** ties Motorpool to that tool.

## Evidence (checked 2026-12-30)

| Claim | Source |
|---|---|
| Claude Code 2.1.356 and Codex 0.180.0 start the program in the session's folder, pass `APPDATA`, and speak MCP 2026-07-28 | Tested with throwaway configs |
| Codex lists tools and gets the "not running" answer while the pipe is closed, and a real answer once open | Tested. For Claude Code only connecting was tested |
| Packaged 0.1.0 runs as plain Node, can list `app.asar`, uses about 25 MB and exits when stdin closes | Tested. Running a script from inside `app.asar`: **unproven** |
| Default pipe permissions: others can only read | Tested, and [Microsoft](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights) |
| Three tries, then failed; the model can read resources | [Claude Code](https://code.claude.com/docs/en/mcp); Codex has [resource handlers](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/mcp_resource.rs) |
| Codex 60 s tool limit | [Codex](https://learn.chatgpt.com/docs/config-file/config-reference) |
| Origin checks required for HTTP; Roots deprecated; who controls tools and resources | MCP: [HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http), [deprecated](https://modelcontextprotocol.io/specification/2026-07-28/deprecated), [tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) |
