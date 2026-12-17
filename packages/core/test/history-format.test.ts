import { expect, test } from "bun:test"
import { DatabaseSync } from "node:sqlite"
import { join } from "node:path"
import { Effect, Layer } from "effect"
import { sql } from "drizzle-orm"
import { Global } from "@opencode/util/global"
import { Database } from "@opencode/core/database/database"
import { HistoryFormat } from "@opencode/core/database/history-format"
import { SessionMessageTable, SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { ProjectTable } from "@opencode/core/project/sql"
import { SessionSearchIndex } from "@opencode/core/session/search-index"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

test("versioned identifiers leave column aliases, literals, paths and comments alone", () => {
  expect(
    HistoryFormat.route(`SELECT 'session_part' AS session, 'a''project' AS project, message.id
    FROM "session_message" message JOIN project ON project.id = message.id /* FROM project */`),
  ).toBe(
    `SELECT 'session_part' AS session, 'a''project' AS project, message.id
    FROM "oc_history_v1_session_message" message JOIN "oc_history_v1_project" ON "oc_history_v1_project".id = message.id /* FROM project */`,
  )
  expect(HistoryFormat.route("SELECT project.id FROM project AS project")).toBe(
    'SELECT "oc_history_v1_project".id FROM "oc_history_v1_project" AS "oc_history_v1_project"',
  )
  expect(HistoryFormat.route("UPDATE OR IGNORE session_part SET data=?")).toContain('"oc_history_v1_session_part"')
  expect(HistoryFormat.route("DROP TABLE IF EXISTS session_message")).toContain('"oc_history_v1_session_message"')
  expect(() => HistoryFormat.layout(["oc_history_v2_guard"])).toThrow("Unsupported")
  expect(() => HistoryFormat.layout(["session_v2", "oc_history_v1_session_message"])).toThrow("Unsupported")
})

it.live("rejects old SQL including cached statements and cascading deletes until the names are restored", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const file = join(dir.path, "history.db")
    const database = Database.layer({ path: file }).pipe(
      Layer.provide(Layer.succeed(Global.Service, Global.make({ data: dir.path }))),
    )
    const open = Database.Service.use(({ db }) =>
      Effect.gen(function* () {
        yield* db.select().from(ProjectTable).all()
        yield* db.select().from(SessionTable).all()
        yield* db.select().from(SessionMessageTable).all()
        yield* db.select().from(SessionPartTable).all()
        yield* SessionSearchIndex.ensure(db)
        yield* db.all(sql`SELECT * FROM session_search_source`)
      }),
    ).pipe(Effect.provide(database), Effect.scoped)
    yield* open
    const old = new DatabaseSync(file)
    const next = new DatabaseSync(file)
    try {
      next.exec("PRAGMA foreign_keys=ON; PRAGMA legacy_alter_table=OFF; CREATE TABLE session (id TEXT)")
      const queries = [
        "SELECT * FROM session_message",
        "UPDATE session_part SET data='{}'",
        "DELETE FROM session_v2",
        "DELETE FROM project",
      ].map((query) => old.prepare(query))
      for (const query of queries) query.all()
      old.exec("BEGIN; SELECT * FROM session_part")
      next.exec("BEGIN IMMEDIATE")
      for (const statement of HistoryFormat.protect(true)) next.exec(statement)
      next.exec("COMMIT")
      expect(() => old.exec("DELETE FROM project")).toThrow()
      old.exec("ROLLBACK")
      for (const query of queries) expect(() => query.all()).toThrow()
      expect(() => old.exec("CREATE TABLE IF NOT EXISTS session_part(id)")).toThrow()
      yield* open
      next.exec("BEGIN IMMEDIATE")
      for (const statement of HistoryFormat.release(true)) next.exec(statement)
      next.exec("COMMIT")
      for (const query of queries) query.all()
      yield* open
    } finally {
      next.close()
      old.close()
    }
  }),
)

it.live("an already open reader follows a different connection through protect and release", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const file = join(dir.path, "history.db")
    const layer = Database.layer({ path: file }).pipe(
      Layer.provide(Layer.succeed(Global.Service, Global.make({ data: dir.path }))),
    )
    yield* Database.Service.use(({ db }) =>
      Effect.gen(function* () {
        const statement = db.select().from(SessionMessageTable).all()
        expect(yield* statement).toEqual([])
        const writer = new DatabaseSync(file)
        try {
          for (const statements of [HistoryFormat.protect(false), HistoryFormat.release(false)]) {
            writer.exec("PRAGMA legacy_alter_table=OFF; BEGIN IMMEDIATE")
            for (const sql of statements) writer.exec(sql)
            writer.exec("COMMIT")
            expect(yield* statement).toEqual([])
          }
        } finally {
          writer.close()
        }
      }),
    ).pipe(Effect.provide(layer), Effect.scoped)
  }),
)
