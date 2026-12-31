<a id="readme-top"></a>

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/banner-light.png">
    <img src="docs/images/banner-light.png" alt="Motorpool: create, run and tear down local FiveM servers" width="100%">
  </picture>

  <p>
    A Windows desktop app for FiveM developers who keep more than one server on their PC.
    <br>
    Start and stop them from one window, run a git branch beside its server, and remove what you no longer need.
  </p>

  <p>
    <img src="https://img.shields.io/badge/platform-Windows-4a4d52" alt="Platform: Windows">
  </p>

  <p>
    <a href="https://github.com/nanolabs-fivem/motorpool/releases"><strong>Download</strong></a>
    &middot;
    <a href="#getting-started">Get started</a>
    &middot;
    <a href="#good-to-know">Limits</a>
    &middot;
    <a href="https://github.com/nanolabs-fivem/motorpool/issues">Report a bug or ask for a feature</a>
  </p>
</div>

<details>
  <summary>Contents</summary>
  <ol>
    <li>
      <a href="#about">About</a>
      <ul>
        <li><a href="#built-with">Built with</a></li>
      </ul>
    </li>
    <li>
      <a href="#getting-started">Getting started</a>
      <ul>
        <li><a href="#prerequisites">Prerequisites</a></li>
        <li><a href="#installation">Installation</a></li>
        <li><a href="#first-run">First run</a></li>
        <li><a href="#build-from-source">Build from source</a></li>
      </ul>
    </li>
    <li>
      <a href="#usage">Usage</a>
      <ul>
        <li><a href="#create-a-server">Create a server</a></li>
        <li><a href="#run-a-branch-beside-its-server">Run a branch beside its server</a></li>
        <li><a href="#start-stop-and-read-the-console">Start, stop and read the console</a></li>
        <li><a href="#manage-artifacts">Manage artifacts</a></li>
        <li><a href="#tear-down">Tear down</a></li>
        <li><a href="#connect-an-agent">Connect an agent</a></li>
        <li><a href="#files-for-other-tools">Files for other tools</a></li>
      </ul>
    </li>
    <li><a href="#good-to-know">Good to know</a></li>
    <li><a href="#contributing">Contributing</a></li>
    <li><a href="#licence">Licence</a></li>
    <li><a href="#acknowledgments">Acknowledgments</a></li>
  </ol>
</details>

## About

<img src="docs/images/servers.png" alt="Motorpool's main window: the list of servers on the left, and a running server with its console on the right" width="100%">

One local server is easy to look after. With several, two want the same port, a copied `server.cfg` still points at the original's database, and nobody remembers which artifact folder is safe to delete.

Motorpool keeps them in one list:

- **Add the servers you have.** Adding a folder only reads it. FXServer, txAdmin and fxManager setups are recognised.
- **Create new ones** from a blank template, a git repository, a copy of another server, a git worktree or a txAdmin recipe.
- **Keep copies apart.** Each copy gets its own port, and its own database or none. It never keeps the original's database connection.
- **Share artifacts** between servers, and see which server uses which build.
- **See what will be deleted** before you remove a server.

### Built with

[![Electron](https://img.shields.io/badge/Electron-2b2e3a?logo=electron&logoColor=9feaf9)](https://www.electronjs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![React](https://img.shields.io/badge/React-20232a?logo=react&logoColor=61dafb)](https://react.dev)
[![Vite](https://img.shields.io/badge/Vite-646cff?logo=vite&logoColor=white)](https://vite.dev)

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Getting started

### Prerequisites

- 64-bit Windows. There is no Linux or macOS version.
- A [Cfx.re licence key](https://portal.cfx.re) for the servers you create.
- [Git](https://git-scm.com/download/win), if you want servers from repositories or worktrees.
- [MariaDB](https://mariadb.org/download/), if you want Motorpool to create, copy or back up databases.

You don't need to download FXServer first. Motorpool can install it.

### Installation

1. Download the `.exe` installer from the [Releases page](https://github.com/nanolabs-fivem/motorpool/releases).
2. Run it. It installs for your Windows user only.

The installer is not code-signed, so Windows may warn you and ask you to confirm. If you would rather not run it, [build it yourself](#build-from-source).

Motorpool looks for a newer release by itself and offers it in the sidebar. **Update** downloads it, asks before stopping any running server, then installs it and opens Motorpool again. You can also check in **Settings**.

Version 0.3.1 and older can't update themselves. For those, download and run the newest installer once. Stop your servers first, because installing closes the app.

### First run

1. Open **Settings** and check the three folders: new servers, artifacts and database backups. They start out under `FiveM` in your user folder. If you already keep artifacts in one folder, with a subfolder per build, pick that one.
2. Add your licence key.
3. If you use MariaDB, add a login that may create databases.
4. Choose **Add existing folder** in the sidebar. You can pick one server, or a folder that holds several. Or choose **New server**.

### Build from source

You need Git, [Node.js](https://nodejs.org) 22.12 or later in the 22 line, 24, or 26 and up, and [pnpm](https://pnpm.io/installation).

```sh
git clone https://github.com/nanolabs-fivem/motorpool.git
cd motorpool
pnpm install
pnpm run dist
```

`pnpm run dist` runs the type check and tests, then puts the installer in `release\`. To run the app without installing it, use `pnpm dev`.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Usage

### Create a server

Choose **New server** and pick what to start from:

| Source | What you get |
|---|---|
| Blank | An empty server with the standard resources |
| Git repository | A clone of a repository you can reach |
| Copy a server | The server data of one you have, without its cache. The original must be stopped |
| txAdmin recipe | A server that opens txAdmin's setup, where you pick Qbox, ESX, QBCore or another recipe |
| Git worktree | Another branch of a server you have, running beside it |

If the build you pick isn't installed, it is downloaded first. If creating a server fails, Motorpool removes what it had made.

### Run a branch beside its server

<img src="docs/images/new-server.png" alt="The New server form with Git worktree selected as the source" width="100%">

Use a git worktree you already have, or let Motorpool make one for a branch. It gets its own port, and its own copy of the database or none, so you can run it while the main server is up. No tracked file is changed.

By default it uses the same licence key as the main server. Sharing a key between two running servers may cause trouble, so pick a second key if you have one.

### Start, stop and read the console

The console has colours, search, an errors filter and command input. **Connect in game** opens FiveM on the game build and pure level the server asks for, and joins it.

**Open in editor** uses the editor you pick in **Settings**, such as Zed or VS Code. You can also choose any other program (`.exe`) there.

If another server is using the port, Motorpool names it and offers to swap them:

<img src="docs/images/port-conflict.png" alt="A notice that another server is using this server's port, with the button Stop it and start this" width="100%">

Closing the window keeps servers running in the tray. Quitting stops them, after asking.

### Manage artifacts

Install any build Cfx.re still lists. For each one you can see when support ends and which servers use it. If the community has reported a problem with a build, the reason is shown under it. A build can be removed once no server uses it.

### Tear down

<img src="docs/images/tear-down.png" alt="The tear-down dialog, listing each thing that will happen to the server's folder and database" width="100%">

Before anything is removed, you see exactly what will go, with a warning about uncommitted or unpushed work. Motorpool can back up the database first. The folder goes to the Recycle Bin, and tearing down a worktree always keeps its branch.

### Connect an agent

Motorpool can let Claude Code or Codex see your servers, through a built-in [MCP](https://modelcontextprotocol.io) server.

1. In **Settings**, under **Agents**, pick what they may do:
   - **Off** (the default).
   - **Look only:** list servers and read consoles.
   - **Look, start and stop.**
2. Copy the command for your client and run it once in a terminal.
3. Start a new session in the client. Motorpool must be open while the agent uses it. After Motorpool updates itself, start a new session again.

Agents can never delete anything through Motorpool. They also can't stop a server that Motorpool didn't start, or one that can only be force stopped.

### Files for other tools

Both are in `%APPDATA%\Motorpool` and are written whether or not agents are on.

- `discovery.json` lists your servers with their status, port and folders, for scripts and other programs. The format and the rules for reading it are in [Access for agents and outside tools](docs/specs/agent-access.md).
- `logs\<id>.log` holds what each server printed, including from before a crash. At 10 MB it is copied to `<id>.previous.log` and emptied. Nothing in it is hidden, so check for keys and passwords before sharing one.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Good to know

- **It is not a sandbox.** Resources run as your Windows user and can read your files. Motorpool asks before it first starts a cloned repository, but only run code you trust.
- **Some keys are in plain text.** Motorpool encrypts the keys and passwords it saves for your Windows account. Servers it creates also hold theirs in `motorpool.cfg`, because FXServer needs plain text.
- **fxManager can only be force stopped,** and its console can't be typed into from outside. Use its panel.
- **If Motorpool crashes, the servers it started stop with it.** A game server started by a manager such as fxManager may keep running.
- **It is for local servers.** It doesn't manage remote or production hosts.
- **Its own data is in `%APPDATA%\Motorpool`.** Uninstalling leaves that folder in place.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Contributing

Found a bug or missing something? [Open an issue](https://github.com/nanolabs-fivem/motorpool/issues). For a bug, say which Motorpool version and FXServer build you use, and remove keys and passwords from any log you attach.

To change the code, fork the repository, make a branch, run `pnpm check` and open a pull request. Read [Architecture and rules](docs/ARCHITECTURE.md) first: it says what Motorpool must never do to someone's files.

<details>
  <summary>Commands, tests and design documents</summary>

```sh
pnpm install
pnpm dev          # run with live reload
pnpm check        # typecheck, tests, build
pnpm smoke        # drive the real app against a copy of a real server
pnpm run dist     # check, then build the installer
```

`pnpm smoke` needs two environment variables: `SMOKE_SOURCE`, a working server folder that is only read, and `SMOKE_ARTIFACTS`, an artifact library holding its build. It works in a temporary folder. Run it sparingly, because Cfx.re's licence check refuses servers that restart too often.

The database tests start their own private MariaDB from `C:\Program Files\MariaDB 13.1`. Without that version they are skipped.

To release, raise `version` in `package.json`, commit, then push a matching tag such as `v0.3.0`. GitHub Actions runs the checks, builds the installer and publishes the release. Installed copies then find it by themselves, so a pushed tag reaches every user. A tag with a prerelease part, such as `v0.5.0-beta.1`, is published as a prerelease and offered to nobody. The release must keep all three files: the installer, its `.blockmap` and `latest.yml`.

- [Architecture and rules](docs/ARCHITECTURE.md)
- [Decisions](docs/adr)
- [Design](docs/DESIGN.md)
- Specs: [git worktrees](docs/specs/worktrees.md), [agents and outside tools](docs/specs/agent-access.md)

</details>

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Licence

Copyright (C) 2026 NanoLabs

Motorpool is free software under the [GNU General Public License, version 3](LICENSE). You may use, change and share it. If you share a changed version, you must share its source under the same licence. It comes with no warranty.

The licence covers Motorpool itself, not the servers and resources you run with it.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

## Acknowledgments

- [cfx-server-data](https://github.com/citizenfx/cfx-server-data), the standard resources in a blank server
- [JG Scripts' artifact database](https://github.com/jgscripts/fivem-artifacts-db), the reported issues shown on builds
- [Geist and Geist Mono](https://github.com/vercel/geist-font), the fonts
- [Lucide](https://lucide.dev), the icons
- [Best-README-Template](https://github.com/othneildrew/Best-README-Template), the structure of this page

Motorpool is not affiliated with or endorsed by Cfx.re or Rockstar Games.
