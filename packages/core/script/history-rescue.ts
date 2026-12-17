import { createHash } from "node:crypto"
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, rmSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { backup, DatabaseSync } from "node:sqlite"
import { HistoryCodec } from "../src/session/history-codec.js"
import { HistoryFormat } from "../src/database/history-format.js"

// Works without an OpenCode server, configuration, migration journal or worker.
// Only SQLite opens the source: copying the main file alone can lose WAL commits.
export async function rescue(input: string, output?: string) {
  const source = resolve(input)
  if (!statSync(source).isFile()) throw new Error("Expected an existing SQLite file")
  if (!output) return inspect(source)
  const directory = resolve(output)
  mkdirSync(directory, { mode: 0o700 })
  const stage = join(directory, "partial.db")
  const target = join(directory, "opencode.db")
  const db = new DatabaseSync(source, { readOnly: true })
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF; BEGIN")
    db.prepare("SELECT count(*) FROM sqlite_master").get()
    await backup(db, stage)
    db.exec("ROLLBACK")
  } finally {
    db.close()
  }
  const copy = new DatabaseSync(stage)
  const restored = restore(copy)
  const verified = inspect(stage)
  if (verified.compressed || verified.protected || restored.hash !== verified.hash)
    throw new Error("Restoration verification failed")
  const fd = openSync(stage, "r+")
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  if (["-journal", "-shm", "-wal"].some((suffix) => existsSync(stage + suffix)))
    throw new Error("Unresolved SQLite sidecars")
  // Hard link gives atomic no-replace publication even if another process raced us.
  linkSync(stage, target)
  rmSync(stage)
  if (process.platform !== "win32") {
    const handle = openSync(directory, "r")
    try {
      fsyncSync(handle)
    } finally {
      closeSync(handle)
    }
  }
  return { ...restored, output: target }
}

function check(db: DatabaseSync) {
  const rows = db.prepare("PRAGMA integrity_check").all()
  if (rows.length !== 1 || rows[0].integrity_check !== "ok" || db.prepare("PRAGMA foreign_key_check").get())
    throw new Error("SQLite integrity or foreign key check failed")
}

function inspect(source: string) {
  const db = new DatabaseSync(source, { readOnly: true })
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF; BEGIN")
    check(db)
    const result = scan(db, false)
    db.exec("ROLLBACK")
    return result
  } finally {
    db.close()
  }
}

function restore(db: DatabaseSync) {
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON; PRAGMA legacy_alter_table = OFF")
    if (db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete")
      throw new Error("Could not detach recovery copy from WAL")
    db.exec("PRAGMA synchronous = EXTRA; BEGIN IMMEDIATE")
    check(db)
    // Derive the expected digest before any UPDATE or DELETE can fire a
    // trigger. Never trust the checkpoint to enumerate the rows to restore.
    const result = scan(db, false)
    // Search is derived. Its triggers can require a different FTS runtime;
    // SessionSearchIndex.ensure rebuilds the links when opening the copy.
    const triggers = db.prepare("SELECT name,tbl_name FROM sqlite_master WHERE type='trigger'").all()
    for (const row of triggers) {
      if (typeof row.name === "string" && /^session_search_\w+$/.test(row.name)) {
        db.exec(`DROP TRIGGER "${row.name}"`)
        continue
      }
      if (
        typeof row.tbl_name === "string" &&
        /^(?:oc_history_v1_)?(?:session_message|session_part|kv)$/i.test(row.tbl_name)
      )
        throw new Error("Unexpected trigger on a recovery table")
    }
    db.exec("DROP VIEW IF EXISTS session_search_source")
    if (result.compressed) scan(db, true)
    db.prepare("DELETE FROM kv WHERE key = ?").run(HistoryFormat.key)
    if (result.protected) {
      for (const sql of HistoryFormat.release(result.legacy)) db.exec(sql)
    }
    db.exec("COMMIT")
    return result
  } finally {
    db.close()
  }
}

function scan(db: DatabaseSync, write: boolean) {
  const names = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((row) => String(row.name))
  const layout = HistoryFormat.layout(names)
  const hash = createHash("sha256")
  let rows = 0
  let compressed = 0
  for (const name of ["session_message", "session_part"]) {
    const table = layout.protected ? HistoryFormat.physical(name) : name
    if (!names.includes(table)) throw new Error("Missing history table")
    const keys = name === "session_message" ? "id" : "message_id, ordinal"
    const next = db.prepare(
      `SELECT rowid AS id, json_array(${keys}) AS identity, data FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT 1`,
    )
    const first = db.prepare(
      `SELECT rowid AS id, json_array(${keys}) AS identity, data FROM ${table} ORDER BY rowid LIMIT 1`,
    )
    const update = write ? db.prepare(`UPDATE ${table} SET data = ? WHERE rowid = ?`) : undefined
    first.setReadBigInts(true)
    next.setReadBigInts(true)
    for (let row = first.get(); row; row = next.get(row.id)) {
      if (typeof row.data !== "string" || typeof row.id !== "bigint") throw new Error("Invalid history row")
      const data = HistoryCodec.restore(row.data, name === "session_message")
      if (data !== undefined) {
        compressed++
        if (update && update.run(data, row.id).changes !== 1) throw new Error("History update failed")
      }
      const raw = data ?? row.data
      hash.update(`${name}:${row.id}:${row.identity}:${Buffer.byteLength(raw)}:`).update(raw)
      rows++
    }
  }
  return { ...layout, rows, compressed, hash: hash.digest("hex") }
}

if (import.meta.main) {
  const [command, input, output, extra] = process.argv.slice(2)
  if (!input || extra || !((command === "inspect" && !output) || (command === "restore" && output))) {
    console.error("Usage: history-rescue inspect DATABASE | restore DATABASE NEW_DIRECTORY")
    process.exitCode = 2
  } else {
    await rescue(input, output).then(
      (result) => console.log(JSON.stringify(result)),
      (error) => {
        console.error(
          "Recovery failed. Keep the original database and its sidecars.",
          error instanceof Error ? error.message : "",
        )
        process.exitCode = 1
      },
    )
  }
}
