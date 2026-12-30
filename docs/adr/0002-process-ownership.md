# 2. The app owns server processes, and lives in the tray
Status: accepted, 2026-12-24

**Decision.** FXServer is spawned as a child with piped stdio. Closing the window hides to the tray and servers keep running. Quitting with servers running asks, then stops them. If the app dies, Windows ends its direct children with it (tested 2026-12-24), so an FXServer we started stops too. What a manager such as fxManager started can survive. Anything found running on next launch is shown as running "outside Motorpool": it can be stopped, but has no console until restarted.

**Rejected.** A background service or detached broker that outlives the UI. It would keep consoles across app restarts, but adds a second process, a protocol and an upgrade problem for dev servers that take seconds to restart.

**Stopping.** `fxserver` and `txadmin` launches get `quit` on stdin, then a tree kill after a grace period. `program` launches (fxManager) can only be force-stopped, and the UI says so.
