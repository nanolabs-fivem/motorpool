# Motorpool: architecture

Motorpool is a Windows desktop app for one developer running many short-lived local FiveM servers.
It creates servers, runs them, manages the FXServer artifacts they share, and tears them down cleanly.

Out of scope for v1: remote/production hosts, Linux, multi-user access, editing resources, replacing txAdmin or fxManager.

## Facts this design rests on (checked 2026-12-24)

| Fact | Consequence |
|---|---|
| FXServer works with piped stdin/stdout and exits 1 on fatal errors | The app can own the console and detect failed boots |
| fxManager ignores stdin and `taskkill` without `/F`; it runs FXServer itself | It needs a "program" launch type with an honest force-stop |
| `changelogs-live.fivem.net/api/changelog/versions/win32/server` gives latest/recommended builds, URLs and end-of-support dates | Primary build catalogue |
| `runtime.fivem.net/artifacts/...` is gone; the docs download page embeds ~35 past builds in `__NEXT_DATA__` | Secondary, best-effort catalogue |
| `artifacts.jgscripts.com/jsonv2` lists community-reported broken builds, singly or as ranges that can overlap | Adds reported issues to builds, never builds or tags. The list works without it |
| `C:\Windows\System32\tar.exe` (bsdtar) extracts both .zip and .7z | No bundled 7-Zip |
| Artifacts are already stored as `<library>\<build>` and shared | The library keeps this layout and adopts existing builds in place |

## Layers

    src/shared/     Domain types, zod schemas, the IPC contract. No Node, no Electron, no DOM.
    src/main/core/  Services. Plain Node; every path, clock and process runner is injected. Must not import electron.
    src/main/shell/ Electron: windows, tray, IPC registration, encryption, dialogs, composition root.
    src/mcp/        The small program agents run. Knows only `shared` and the MCP SDK; asks the app over a named pipe.
    src/preload/    Exposes the contract as `window.motorpool`. Nothing else.
    src/renderer/   React UI. Knows only the contract.

Dependencies point towards `shared`. `core` never imports `shell`. What agents may ask for is in `shared/agents.ts`, which does not know the UI contract. A test enforces these rules.

## Services (core)

| Service | Owns |
|---|---|
| `Store` | One versioned JSON file per collection, validated, written atomically, serialised per file |
| `ArtifactService` | Build catalogue, download, extract, verify, usage, delete |
| `ServerService` | Registry of servers: adopt, update, duplicate, forget |
| `Provisioner` | Creating a server as an ordered list of steps, each with an undo. `worktrees.ts` holds the steps for a git worktree |
| `Teardown` | Computing a teardown plan, then executing exactly that plan |
| `Supervisor` | Start, stop, restart, console, crash detection, finding servers started outside the app |
| `DatabaseService` | One database + one restricted user per server, dump, drop |
| `Vault` | Licence keys and database admin login, encrypted via an injected cipher |
| `Jobs` | Progress, log and cancellation for anything slow |
| `ConsoleLogs` | What each server printed, in `<appDir>/logs/<id>.log`, across starts |
| `DiscoveryFile` | `<appDir>/discovery.json`, for other programs. Motorpool never reads it |
| `editors.ts` | Finding the code editors on this PC, following the user's choice, opening a folder in one |
| `Updates` | Finding, downloading and installing a newer version, one at a time. Where versions come from is injected by the shell ([ADR 7](adr/0007-self-update.md)) |
| `agents.ts`, `checkouts.ts` | Answering agents: access level, the five tools, and which server a folder may act on ([ADR 6](adr/0006-agent-pipe.md)) |

## Rules

1. **The folder on disk belongs to the user.** Adopting a server writes nothing inside it. A worktree server's cfgs are read, never edited, and nothing Motorpool does to one changes a tracked file or git's shared `info/exclude` ([ADR 5](adr/0005-worktree-run-cfgs.md)).
2. **Nothing is deleted without a plan the user has seen.** Teardown returns a plan listing every path and database, plus blockers and warnings (e.g. uncommitted git changes). Execution takes the plan id and refuses if anything changed. Agents have no tool that deletes, or prepares to.
3. **Deleted folders go to the Recycle Bin.** Artifacts are re-downloadable, so those are removed directly.
4. **Never kill by name or by bare PID.** A process is identified by PID + creation time + executable path, and tied to a server by a persisted run record, the `motorpool_id` convar, its working folder, or a path on its command line. The script that launched it counts only when none of those say anything. The build it runs from proves nothing, because builds are shared. An FXServer we cannot tie to a server is "unknown", unless its working folder shows it belongs elsewhere: never stopped, and it blocks teardown and copying of every server it might be. Command lines can hold tokens, so they are never logged or shown.
5. **Secrets never reach the renderer, logs, or a command line.** The renderer sees ids and labels only. FXServer needs its key in plain text, so it goes in a git-ignored `motorpool.cfg` in the server folder. For a worktree server that file, and the cfgs it runs, sit in `<appDir>/worktrees/<id>/` instead. One exception: a console log keeps whatever the server itself printed, unmasked, because a server can print anything. Typed commands are left out of it. A log that is in use when its server is removed is noted in `left-logs.json` and deleted at a later launch, never by comparing the folder with the server list, which can be damaged. `discovery.json` and what agents are told about a server are built field by field, never by copying a record.
6. **Failed work cleans up after itself.** Downloads land in a staging folder and are renamed into place; provisioning undoes completed steps in reverse. A journal on disk records what a creation made, so a crash is cleaned up at next launch. A new worktree is locked in git with our own reason until it is finished. Right before removing or registering it, that lock, git's record of it and the folder itself must still match; otherwise nothing is touched and the user is told.
7. **A copy never touches the original.** Only the server data is copied, always into an `fxserver` launch, from a stopped source. Cache is skipped, links are not followed, endpoints are rewritten, and creation fails if any reachable cfg still names the old database. Git worktrees inside the source are left out. A worktree server is not a copy: it starts from rewritten cfgs without its parent's ports and logins, and refuses to start if one cannot be removed. Its database may be cloned while the parent runs, if every table is InnoDB.
8. **Ports are read from the config tree, not assumed.** `exec` is followed inside the data folder. A worktree server's port is the one in its record, because its files still name the parent's. Two servers clash when their port numbers match, whatever address they bind.
9. **Roots cannot overlap.** A server root may not equal, contain or sit inside another server, the artifact library, backups or the app's own folders. One exception: a worktree may sit inside its parent, once git confirms that it is one. The parent cannot be torn down before its worktrees, and what runs in the worktree is not the parent's.
10. **Agents get five named tools and no more.** The app checks every request, whoever sends it. They may only stop what this app session started, and never a program that can only be ended by force. From a git worktree they cannot start or stop a server that runs from another checkout of the same repository. The folder an agent names and the one its session began in both count.

## Limits worth knowing

Resources run as your Windows user. A hostile repository can read your files, including anything your account can decrypt. Motorpool asks before first starting a cloned server and passes only basic environment variables, but that is a speed bump, not a sandbox.
