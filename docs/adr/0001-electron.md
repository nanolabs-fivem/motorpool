# 1. Electron, TypeScript and React
Status: accepted, 2026-12-24

**Context.** The job is mostly process supervision, streams, files and HTTP. The machine has Node and pnpm; it has no Rust, .NET SDK or MSVC toolchain.

**Decision.** Electron with TypeScript throughout, built by electron-vite. Renderer is sandboxed with context isolation.

**Rejected.** Tauri: smaller and lighter, but adds a Rust toolchain and a second language for a one-person tool. A local web server plus browser tab: no tray, no lifecycle ownership, and an open port that can launch processes.

**Cost.** Roughly 100 MB+ installed and more idle memory.
