import { DatabaseSync } from "node:sqlite"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "bun:test"
import { HistoryCodec } from "@opencode/core/session/history-codec"
import { HistoryFormat } from "@opencode/core/database/history-format"
import { rescue } from "../script/history-rescue"
import { tmpdir } from "./fixture/tmpdir"

async function source(dir: string) {
  const file = join(dir, "source.db")
  const db = new DatabaseSync(file)
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE project(id TEXT PRIMARY KEY);
    CREATE TABLE session_v2(id TEXT PRIMARY KEY);
    CREATE TABLE session_message(id TEXT PRIMARY KEY, data TEXT);
    CREATE TABLE session_part(message_id TEXT, ordinal INTEGER, data TEXT, PRIMARY KEY(message_id,ordinal));
    CREATE TABLE kv(key TEXT PRIMARY KEY,value TEXT);
    INSERT INTO kv VALUES ('session.history.zstd.v1','broken checkpoint'),('keep','other data');`)
  const raw = JSON.stringify({ type: "reasoning", text: "λ".repeat(131072) })
  const packed = await HistoryCodec.encode(raw, false)
  if (!packed) throw new Error("Expected a frame")
  const inline = `{"content":[${packed}]}`
  db.prepare("INSERT INTO session_message VALUES ('m',?)").run(inline)
  db.prepare("INSERT INTO session_part VALUES ('m',0,?)").run(packed)
  db.exec(`INSERT INTO session_part(rowid,message_id,ordinal,data) VALUES (-1,'m',1,'{ "text": "_oc_zstd" }')`)
  return { file, db, packed, raw }
}

test("restores the committed WAL snapshot to a new, independently readable file without touching the source", async () => {
  await using dir = await tmpdir()
  const f = await source(dir.path)
  const out = join(dir.path, "restored")
  try {
    for (const statement of HistoryFormat.protect(false)) f.db.exec(statement)
    const before = readFileSync(f.file)
    const wal = readFileSync(f.file + "-wal")
    const inspected = await rescue(f.file)
    expect(inspected).toMatchObject({ protected: true, compressed: 2, rows: 3 })
    const result = await rescue(f.file, out)
    expect(result.hash).toBe(inspected.hash)
    const file = join(out, "opencode.db")
    expect(await rescue(file)).toMatchObject({ protected: false, compressed: 0, hash: inspected.hash })
    expect(readFileSync(f.file).equals(before)).toBeTrue()
    expect(readFileSync(f.file + "-wal").equals(wal)).toBeTrue()
    await expect(rescue(f.file, out)).rejects.toThrow()
    const copy = new DatabaseSync(file, { readOnly: true })
    try {
      expect(copy.prepare("SELECT data FROM session_part WHERE ordinal=0").get()?.data === f.raw).toBeTrue()
      expect(copy.prepare("SELECT data FROM session_message").get()?.data === `{"content":[${f.raw}]}`).toBeTrue()
      expect(copy.prepare("SELECT key FROM kv").all()).toEqual([{ key: "keep" }])
    } finally {
      copy.close()
    }
  } finally {
    f.db.close()
  }
})

test("refuses corrupt, unknown and incomplete formats and never publishes a partial recovery", async () => {
  await using dir = await tmpdir()
  const f = await source(dir.path)
  try {
    for (const [index, raw] of [
      f.packed.replace('"version":1', '"version":2'),
      f.packed.replace('"sha256":"', '"sha256":"0'),
      f.packed.replace('"_oc_zstd"', '"\\u005foc_zstd"').replace('"version":1', '"version":3'),
      "{",
    ].entries()) {
      f.db.prepare("UPDATE session_part SET data=? WHERE ordinal=0").run(raw)
      const out = join(dir.path, String(index))
      await expect(rescue(f.file, out)).rejects.toThrow()
      expect(existsSync(join(out, "opencode.db"))).toBeFalse()
    }
    f.db.exec("ALTER TABLE session_part RENAME TO oc_history_v2_session_part")
    await expect(rescue(f.file)).rejects.toThrow("Unsupported")
  } finally {
    f.db.close()
  }
})

test("a trigger changing later history during restoration cannot redefine the expected digest", async () => {
  await using dir = await tmpdir()
  const f = await source(dir.path)
  const out = join(dir.path, "restored")
  try {
    f.db.exec(`CREATE TRIGGER unexpected AFTER UPDATE ON session_message BEGIN
      UPDATE session_part SET data='{"text":"different"}' WHERE ordinal=0;
    END`)
    await expect(rescue(f.file, out)).rejects.toThrow()
    expect(existsSync(join(out, "opencode.db"))).toBeFalse()
    expect(f.db.prepare("SELECT data FROM session_part WHERE ordinal=0").get()?.data).toBe(f.packed)
  } finally {
    f.db.close()
  }
})
