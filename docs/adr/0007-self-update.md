# 7. Motorpool updates itself from GitHub releases
Status: accepted, 2026-12-31

**Context.** Releases come often, and each one meant finding and running an installer by hand. The installer ends everything that runs from the app's folder, so running servers must be stopped properly first.

**Decision.** `electron-updater` reads the newest release of the public repository, without a login. `Updates` in `core` decides what happens when; `shell/updater.ts` only talks to the library. Motorpool checks shortly after it opens and every few hours. Nothing is downloaded until the user clicks Update, and nothing is stopped until they agree. The question also comes up when typed text would be lost. Then the order is fixed: refuse new jobs and stop agents and servers, make sure none is left, start the installer, quit. If a step fails, the app opens for use again and the update can be retried. Prereleases and older versions are never offered.

**What protects an update.** HTTPS to GitHub, and a sha512 in `latest.yml` that the download must match before it is run. Both come from the same release, so this catches damage and tampering on the way, not a bad release. Motorpool is not code-signed: whoever can publish a release in the repository, or push a tag that does, can run code on every PC that updates. Guard those rights accordingly.

**Rejected.** The library's `quitAndInstall`: it quits even when the installer did not start, and the app is simply gone. Installing on quit: a user who only wants to quit would get an update. A token for a private repository: it would ship inside the app.

**Cost.** Each release must carry the installer, its `.blockmap` and `latest.yml`, and the installer's name may not contain spaces, because GitHub changes them. The release workflow checks this. Connected agents lose their Motorpool tools at an update until their session is restarted. `resources/installer.nsh` ends their helper programs, because electron-builder's own check misses a single one. Once the installer runs, Motorpool cannot see it fail. If a file of the old version is in use, that version stays and has to be opened by hand. But the installer removes the old version before it copies the new one in, so a full disk, for example, can leave neither. Then the installer must be downloaded and run by hand. Servers, settings and keys are kept elsewhere and are not touched.
