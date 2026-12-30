# Git worktrees as servers

Status: accepted, 2026-12-30.

A **worktree server** is a git worktree of an existing server (its **parent**), run beside it with its own port, key and database. Nothing Motorpool does changes a tracked file.

**The idea.** The cfgs in the worktree are read, never edited. At each start Motorpool writes *run cfgs*: copies of every cfg the server would run, minus ports and database logins, kept in Motorpool's own folder. FXServer runs those from the worktree's data folder.

## Decisions

| Topic | Decision |
|---|---|
| Entry points | Both: use a worktree that exists, or make a new one. They differ by one job step. Existing ships first |
| Where | New worktrees go in `serversDir/<folder>`. Existing ones stay where they are |
| Record | An ordinary `ServerRecord` with a `worktree` link. Launch type stays `fxserver` |
| Ignored cfgs | Not copied. An `exec` target missing from the worktree is read from the parent's data folder at each start |
| Ignored resource folders | Offered as a list, none ticked. Links are recreated as links, never followed |
| Database | Clone by default, named from the parent's config. The parent may keep running |
| Teardown | Folder to Recycle Bin, then its git record. The branch always stays |
| Copying a worktree server, or a worktree of one | Refused. Use the parent |

## Shared types (`src/shared`)

```ts
// ServerRecord gains:
worktree: z.object({
  parentId: Id,
  repo: AbsPath            // the shared git folder (git rev-parse --git-common-dir)
}).nullable().default(null)

// ServerView gains:
branch: string | null      // read from the worktree's HEAD file; null when detached or not a worktree

// Source gains:
z.object({
  type: z.literal('worktree'),
  parentId: Id,
  checkout: z.discriminatedUnion('type', [
    z.object({ type: z.literal('existing'), path: AbsPath }),
    z.object({ type: z.literal('new'), branch: BranchName, from: BranchName.nullable() })
  ]),
  carry: z.array(CfgPath).max(20)   // ignored resource folders, relative to the data folder
})
// BranchName is the regex Source.git.branch uses today, given a name.
// `from: null` checks out an existing branch. Otherwise a new branch starts there.

export interface WorktreeOptions {
  repoDir: string                    // top of the parent's checkout
  currentBranch: string | null
  branches: string[]                 // local, then remote-tracking
  worktrees: { path: string; branch: string | null; problem: string | null }[]
  carry: { path: string; links: boolean }[]
}
```

Contract:
- New: `'worktrees.options': call(byId, out<WorktreeOptions>())`. The id is the parent's. Reads only. Fails with `not-git`, `no-source` (no known data folder) or `is-worktree`.
- `servers.create` accepts the new source. `folder` names the new folder and the database; for an existing worktree it names only the database. `licenseKeyId: null` keeps the parent's key. `database: 'clone'` becomes valid for `copy` and `worktree`.
- `problem` explains why a listed worktree cannot be used: already in Motorpool, folder missing, or no data folder in it.

**Old records.** `.default(null)` loads v1 files unchanged (verified with zod), so `VERSION` stays 1. v0.1.0 would strip the field if it ran afterwards. It would then refuse to start `ferry`, because no key is found in the worktree. Update the installed copy together with this change.

## Starting: run cfgs

Files, all under `<appDir>/worktrees/<id>/`:
- `motorpool.cfg`: key and connection string, written once with `privateCfg`.
- `run/`: rebuilt at every start. `run/main.cfg` is the entry; `run/<n>.cfg` are the rewritten copies.

New in `cfg.ts`:

```ts
readCfgTreeFrom(dirs: string[], cfgs: string[]): Promise<CfgTree>   // readCfgTree becomes readCfgTreeFrom([dir], cfgs)
// CfgTree gains `targets: Record<string, string>`: raw exec text -> file it opened
buildRunCfgs(tree: CfgTree, own: { port: number; hasKey: boolean; database: string | null }): { files: string[][]; problems: string[] }
```

1. Read the tree from `[worktree data, parent data]`: first match wins. Each file must really sit inside the folder it was found in, links resolved, as today.
2. In each copy, comment out every `endpoint_add_*`, every connection string, and the licence key when we supply one.
3. Point each `exec` at its copy, as a quoted absolute path with forward slashes. Comment out an `exec` whose file is missing.
4. Leave `exec @resource/file.cfg` alone, but refuse to start if that file sets a port, key or connection.
5. Refuse to start if a target was refused, or if any value left parses as a connection string (`databaseIn(value) !== null`), whatever its convar is called.
6. `main.cfg` holds, in order: our two endpoints on `127.0.0.1:<port>`, `exec motorpool.cfg`, then each cfg from `dataOf(launch).cfgs`.

Command, with working folder `<worktree>/<data folder>`:

```
FXServer.exe +set motorpool_id <id> +set onesync <on|off> <extra args without exec, ports, key, connection> +exec "<appDir>/worktrees/<id>/run/main.cfg"
```

- **Parent's port:** endpoints come only from cfg commands and arguments, and none naming it remain. A second server on a taken UDP port dies with a fatal error, so a mistake here is loud.
- **Parent's database:** its login is in no file or argument FXServer is given, and the new database user has rights on its own database only.
- **Not covered:** a resource with a login written in its own code, or one that calls `exec` while running.

`supervisor.doStart` awaits a new `prepare(server)` after `checkPorts` and before the final no-await section. It writes one console line per file taken from the parent, by name only.

**Every reader of config facts must use the run view.** Reading the worktree directly reports port 30120 and no key. `cfgFactsOf`, `portsOf` and `problemsOf` take a context that can find the parent. The record's `port` is the source of truth.

**These must never run on a worktree server**, because they edit files in place: `rewriteCfgTree` (from `servers.setKey` and `Provisioner.configure`), `appendEndpoints` and `excludeFromGit`. `setKey` changes only `<appDir>/worktrees/<id>/motorpool.cfg`. `privatePathOf` returns that path for worktree servers of either origin.

`servers.update` on a worktree server allows `build`, `onesync` and `extraArgs` within `launch`, and changes to `launch` or `port` only while stopped.

`problemsOf` also reports: parent not in the list; folder no longer a worktree of `repo`.

## Rule 9: nested roots

`rootProblem` gains `parentId?: string` in its context. One exemption: a candidate **strictly inside** the root of server `parentId` is allowed. The caller passes `parentId` only after git confirms that:
- `--show-toplevel` is the candidate itself;
- `--git-dir` differs from `--git-common-dir`;
- the common dir equals the parent's.

Everything else still applies, including the reverse direction: a parent's root containing a worktree server is still a problem, which is what protects its teardown. `servers.adopt` refuses a worktree of a registered server and points to New server.

**Parent teardown**
- Any registered worktree server, nested or not, is a blocker with or without deleting files: "Tear down ferry first. It is a worktree of this server."
- Unregistered linked worktrees from `git worktree list`, inside or outside the root, are a blocker when deleting files: their work or their git data would go too. If git cannot list them, that is a blocker as well. Name each one. Without deleting files they do not matter.

**Parent copy.** `copyTree` skips any git worktree inside the source. Today it copies the contents and drops only `.git`. Running worktree servers do not block the copy.

**Process attribution.** `motorpool_id` already decides for servers we start. In `serversAt`, when one path lies in both a worktree server and its parent, drop the parent for that path. Different paths may still point at both; that stays "unknown" for both, which stops nothing. `processes.ts` needs no change.

Known limit, unchanged: an FXServer started by hand in an *unregistered* nested worktree still counts as the parent.

## Creating

Lock: `server:<parentId>`. It stops the parent being started, copied or torn down meanwhile, and stops two jobs taking the same worktree. A running parent keeps running, but a restart must wait.

1. Install the build, if needed.
2. **Check out the worktree** (new only). Write the journal entry, then:
   `git worktree add --lock --reason "motorpool-creating <id>" --no-track [-b <branch>] <rootDir> <from|branch>`, with the existing `SAFE` options so no hook runs.
   *Undo:* delete the folder, `git worktree remove --force --force <rootDir>`, then `git update-ref -d refs/heads/<branch> <base>` if we made the branch. That refuses if the branch has moved.
   *Existing:* confirm it is a worktree of the parent. Its undo does nothing.
3. **Bring over the ticked folders.** Refuse a target that exists or is not ignored in the worktree. Journal each path before making it. Copy files; recreate each link as a junction to the same target. *Undo:* remove exactly those folders.
4. **Clone the database.** Existing step and undo, reading the name from the parent's config. Fail if it names more than one.
5. **Write the private config** to `<appDir>/worktrees/<id>/`, then build the run cfgs once so problems show now. *Undo:* remove that folder.
6. **Add it to the list**, `git worktree unlock` (new only), close the journal.

Data folder: `<worktree root>/<parent data folder relative to its repo top>`. `origin` is `created` for new and `adopted` for existing. `trusted` comes from the parent.

**Database while the parent runs.** The dump uses `--single-transaction`, which is consistent for InnoDB only. If the parent is not down, first list its non-InnoDB tables; if there are any, fail with "Stop X first". A schema change during the dump makes it fail, and the job is undone.

**Crash.** `Journal` entries gain `worktree: { repo, base, branch: string | null, isNew: boolean, carried: AbsPath[], gitDir: AbsPath | null } | null`, default null. At next launch:

| Found | Action |
|---|---|
| Server is in the list | Unlock if the reason is ours, close the entry |
| New, listed by git at `rootDir` with our lock reason | Trash the folder, remove its git record, delete the branch if still at `base` |
| New, folder exists without our lock reason | Touch nothing in it, tell the user |
| Existing | Remove only `carried`. Never trash the folder |
| Any | Drop the database and remove `<appDir>/worktrees/<id>` as well |

No marker file is written in any worktree: it would show up as an untracked file.

## Teardown of a worktree server

Defaults: new ones delete folder and database. Existing ones keep the folder, need the typed name to delete it, and still offer to drop the database Motorpool made.

1. Check nothing changed.
2. Back up the database.
3. Move the folder to the Recycle Bin.
4. `git --git-dir <repo> worktree remove --force <rootDir>`. With the folder gone this clears only this worktree's record, unlike `prune`. Skip if git no longer lists it.
5. Drop the database.
6. Remove `<appDir>/worktrees/<id>`, then the record.

A failure at 3 (a program has the folder open) or 4 stops before the database is dropped, and can be retried. Without "delete files", steps 3 and 4 are skipped and the worktree stays usable.

- **Blocker:** git reports the worktree locked by someone else. Show the reason.
- **Unsaved work:** for the worktree's own root, `repoRisk` counts changed and untracked files, plus commits only a detached HEAD holds (`git log HEAD --not --branches --remotes --tags`). Stashes and other branches belong to the parent and are not counted. Nested repos keep today's full check.
- **Shown as an action, not a warning:** "Keep branch feat/ferry, with 3 commits not pushed."
- **Restoring from the Recycle Bin** brings back files, not a git checkout.

## Evidence

| Claim | Status |
|---|---|
| `exec` opens paths relative to the working folder, whatever file it is in | Verified, source: `ServerInstance.cpp`, `vfs-impl-server/Manager.cpp` |
| `exec` accepts an absolute path | Verified live on build 38435: absolute, nested, quoted, with spaces |
| `exec` runs its file in place, before the next line | Verified, source: `Console.cpp` (a cfg using `wait` differs) |
| Configs run twice: an early pass for convars, then the real one | Verified, source. Run cfgs behave the same in both |
| Endpoints add up; no code found that removes one | Verified, source: `TcpListenManager.cpp` |
| Taken UDP port is fatal, taken TCP port is only logged | Verified, source: `GameServerNet.ENet.cpp`, `TcpServerManager.cpp` |
| The source read (`master`) matches build 38435 | **Unproven** |
| Lock reason is on disk before checkout starts | Verified, git 2.56.1, temp repo |
| `worktree remove` on a missing folder clears that record and keeps the branch | Verified, temp repo |
| Removing a tree with a junction leaves the target intact | Verified for Node `rm`. **Recycle Bin unproven** |
| Two servers can share one licence key | **Unproven**, see below |

**Licence key.** Sharing one is likely to work for local play but is not safe to rely on. Community answers on the Cfx.re forum advise against it, saying the backend can show one server in place of the other; one user reported both starting without an error. No official statement was found. The form suggests a second saved key and allows sharing. Do not use `sv_lan` to avoid it: that skips key checks, and its effect on escrowed resources is unknown.

## Rejected

- **Override on the command line** (`+exec` ours, then the real `server.cfg`): endpoints add up, so it would also bind 30120.
- **Edit the cfgs and hide it** (`skip-worktree`): breaks on pull and checkout, and hides real edits from the user.
- **A shadow data folder** outside the worktree with a junction to `resources`: the strongest alternative, same isolation. It adds a junction to maintain and tear down, moves the working folder that process attribution relies on, and hides other files in the data folder from resources.
- **Copying `secrets.cfg` into the worktree:** it holds the parent's login, so starting that folder by hand would reach the parent's database.

Not carried over: resource key-value data (`db/`), so a worktree server starts with it empty.

## Rulings after review

- Run from the checkout, not from a materialised copy. Live editing is the point, and files a resource writes (e.g. economy values) belong on the branch.
- Reading cfgs fails closed: hitting the 200-file cap is a problem that stops a worktree server starting.
- The teardown fingerprint must notice changed work even when counts stay equal: include the raw git status and HEAD.
- Never write to the shared `info/exclude` for a worktree.
- Carried folders default to none, so nothing git ignores comes along unless ticked.
- `from: null` with a remote-tracking name such as `origin/x` makes local `x` following it, journalled as a branch we made. It fails if `x` exists, and never checks out detached. Symbolic refs such as `origin/HEAD` are not offered.
