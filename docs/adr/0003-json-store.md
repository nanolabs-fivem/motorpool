# 3. JSON files, not SQLite
Status: accepted, 2026-12-24

Tens of records, one writer, no queries. Validated JSON in `%APPDATA%\Motorpool`, written to a temp file and renamed, with the previous version kept as `.bak`. A file that fails validation is moved aside, the backup is tried, and the user is told; it is never silently replaced with an empty list. A single-instance lock guarantees one writer.
