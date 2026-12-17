# Recover compressed history without starting OpenCode

Use the recovery utility from a build that understands the database's history format. It works without the desktop app, service, plugins or startup migrations. It requires Node 24.10+. To build a portable script from a checkout with dependencies installed:

```sh
cd packages/core
bun build script/history-rescue.ts --target=node --outfile history-rescue.mjs
```

Use Node for recovery. Bun's read-only SQLite adapter on macOS can fail to open a clean WAL database when its sidecars are absent. For a standalone executable on a machine with Node 26.5, run these additional commands in the same directory:

```sh
node --build-sea=script/history-rescue.json
# macOS only:
codesign --force --sign - history-rescue
```

You can then replace `node history-rescue.mjs` below with `./history-rescue`. The executable includes its runtime and is specific to the build machine's platform and architecture.

1. Stop all OpenCode processes using this database. Preserve the database, its matching `-wal`, `-shm` or `-journal` files if present, and the associated blob directory together. SQLite may need to create a shared-memory sidecar for a WAL database. If the backup volume is read-only, work from a complete, stopped backup in a writable directory. Leave enough space for an expanded copy and its rollback journal.
2. Run `node history-rescue.mjs inspect /path/to/opencode.db`. The output contains counts and a digest. An unsupported format requires a newer rescue tool.
3. Run `node history-rescue.mjs restore /path/to/opencode.db /path/to/new-directory`. Choose a directory that does not exist. The tool opens the source read-only, snapshots committed SQLite changes including WAL, verifies frames in both history layouts, and restores the copy without relying on worker checkpoints. It publishes `opencode.db` only after reopening it and verifying the decoded history digest, SQLite integrity and foreign keys. If interrupted, leave the original in place and retry with a fresh directory. A `partial.db` is never a recovery result.
4. Inspect the result again. Expect `compressed: 0`, `protected: false` and the same `hash`. Keep the original backup. With the service stopped, use the recovered database and its matching blob data together. Never place a new database over old SQLite sidecars or run diverging copies against the same blob directory.

This reverses history compression only. It preserves the schema, journal and references to external files. It cannot repair damaged bytes, copy missing media or undo unrelated schema changes. Use a build compatible with that schema. The output contains private data, including local account state; do not upload it.
