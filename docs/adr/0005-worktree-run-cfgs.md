# 5. Worktree servers run from rewritten cfgs
Status: accepted, 2026-12-30

**Context.** A git worktree of a server holds the parent's port in tracked files and lacks the ignored files with its key and database login. Editing its cfgs, as a copy does, would dirty the branch.

**Decision.** At each start Motorpool reads the cfgs from the worktree, then from the parent for those git ignores, and writes copies to `<appDir>/worktrees/<id>/run/` without ports, connection strings and, when it has its own, the licence key. FXServer runs those from the worktree's data folder. Reading fails closed: a login under an unknown name, `vstr`, a file outside the data folder, a cfg inside a resource that sets any of these or cannot be found, syntax we read differently from FXServer (control characters, `/*` after the start of a command, JSON that has escaped quotes or does not end on its line), or more than 200 files stops the start. So does a data folder that is a link out of the worktree, or that another server uses.

**Rejected.** Overriding on the command line: endpoints add up, so the parent's port would be bound too. Editing with `skip-worktree`: breaks on pull and hides real edits. A shadow data folder with a junction to `resources`: same isolation, but one more link to maintain and tear down, and it hides other files from resources. Copying the ignored cfgs in: starting that folder by hand would reach the parent's database.

**Cost.** Our reading of a cfg must match FXServer's parser (`Console.cpp`), so a new way to set a port or login there needs a change here. The parent's other secrets are in plain text in the app folder too. A login written in a resource's code is not covered.
