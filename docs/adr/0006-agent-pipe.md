# 6. Agents reach the app through a named pipe
Status: accepted, 2026-12-30

**Context.** Agents such as Claude Code and Codex should see and restart servers. They speak MCP, start their tools per session, and may run before Motorpool does. No agent action may delete anything or reach the wrong server.

**Decision.** Each session starts `out/main/mcp.js`, run by Motorpool's own exe as plain Node (`ELECTRON_RUN_AS_NODE=1`). It holds no logic: every call is one JSON line to the app over a named pipe, whose name comes from a hash of the app's data folder. The app checks every request itself: the version, the access level the user set (`off` by default), the tool against a written-out list of five, its input, and that the server does not run from another checkout of the repository the agent works in. The pipe's default Windows permissions are the credential.

**Rejected.** HTTP on 127.0.0.1: needs a fixed port, a token in every client's config, and Origin and Host checks, and a client that starts first gives up. The whole app with a flag: meets the single-instance lock and loads Electron for every session. Tools derived from the UI contract: a new method would reach agents by accident.

**Cost.** Any program running as this user can send to the pipe, as it can already read the app's files. The commands in Settings name the exe, so moving the app means registering again. The Electron fuse that turns off `ELECTRON_RUN_AS_NODE` must stay as it is. The MCP SDK is bundled into the program and pinned.
