# 4. Three launch types
Status: accepted, 2026-12-24

- `fxserver`: a chosen artifact runs `server.cfg` directly. Full console.
- `txadmin`: a chosen artifact starts with no `+exec`, so its bundled txAdmin takes over. This also gives us Qbox/ESX/QBCore recipes without writing a recipe engine.
- `program`: any executable with a working folder, such as fxManager. It picks its own artifact, so the user records which one it uses, only so that build is protected from deletion.

Only server data can be copied. fxManager's `panel.db` stores the absolute path of its server data, so a copied manager would run and edit the original.
