export * as HistoryFormat from "./history-format.js"

export const key = "session.history.zstd.v1"
const prefix = "oc_history_v1_"
const roots = ["project", "session_v2", "session_message", "session_part"]

export const physical = (name: string) => prefix + name

// Version the names themselves. The old bootstrap requires either session or
// session_v2, and an already open handle must also lose its SQL names, including
// both cascade parents. Some upgraded installations still have the V1 table.
export function layout(tables: string[]) {
  const names = new Set(tables)
  const found = tables.filter((name) => name.startsWith("oc_history_"))
  if (!found.length) return { protected: false, legacy: names.has("session") }
  const legacy = names.has(physical("session"))
  const expected = ["guard", ...roots, ...(legacy ? ["session"] : [])].map(physical)
  if (
    expected.length !== found.length ||
    expected.some((name) => !names.has(name)) ||
    [...roots, "session"].some((name) => names.has(name))
  )
    throw new Error("Unsupported or incomplete OpenCode history format. Use a compatible history-rescue utility.")
  return { protected: true, legacy }
}

export function protect(legacy: boolean) {
  return [
    ...[...roots, ...(legacy ? ["session"] : [])].map((name) => `ALTER TABLE ${name} RENAME TO ${physical(name)}`),
    "CREATE TABLE oc_history_v1_guard (id INTEGER PRIMARY KEY)",
    ...[...roots, "session"].map((name) => `CREATE INDEX ${name} ON oc_history_v1_guard(id)`),
  ]
}

export function release(legacy: boolean) {
  return [
    "DROP TABLE oc_history_v1_guard",
    ...[...roots, ...(legacy ? ["session"] : [])].map((name) => `ALTER TABLE ${physical(name)} RENAME TO ${name}`),
  ]
}

// Route only relation references. In particular, `session` is also a column
// alias in search queries. Legacy V1 import must finish before activation.
// Parameters never pass through here. Only the local Drizzle adapter uses it.
const token = /'(?:''|[^'])*'|--[^\n]*|\/\*[\s\S]*?\*\/|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[\w$]+|[^\s]/g
const relation = new Set(["FROM", "JOIN", "INTO", "UPDATE", "REFERENCES", "ON", "TABLE"])
const modifier = new Set(["IF", "NOT", "EXISTS", "OR", "IGNORE", "ABORT", "FAIL", "ROLLBACK", "REPLACE"])
export function route(sql: string) {
  let previous = ""
  let sourceName = ""
  return sql.replace(token, (part, offset: number) => {
    if (part.startsWith("--") || part.startsWith("/*")) return part
    const source = previous
    const word = part.toUpperCase()
    if ((source === "TABLE" || source === "UPDATE") && modifier.has(word)) return part
    previous = word
    if (word === "AS") return part
    const name = '"`['.includes(part[0]) ? part.slice(1, -1) : part
    const alias = sourceName
    sourceName = relation.has(source) ? name : ""
    if (!roots.includes(name)) return part
    if (sourceName || alias === name || sql[offset + part.length] === ".") return `"${physical(name)}"`
    return part
  })
}
