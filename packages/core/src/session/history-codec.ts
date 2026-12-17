export * as HistoryCodec from "./history-codec.js"

import { createHash } from "node:crypto"
import zlib from "node:zlib"
import { customType } from "drizzle-orm/sqlite-core"
import { Option, Schema } from "effect"
import { ASSET_EXTENSIONS } from "@opencode/util/media"
import { isRecord } from "@opencode/util/record"
import { Zstd } from "#zstd"

// Each part owns its frames. An ordinary projector update can replace or move a part
// without coordinating another table, and json_set(..., '$.content', ...) keeps inline frames.
export const block = 128 * 1024
export const maxBytes = 8 * 1024 * 1024

const maxFrames = maxBytes / block
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

const mediaExtension = new RegExp(
  Object.keys(ASSET_EXTENSIONS)
    .map((ext) => ext.replace(".", "\\."))
    .join("|"),
  "i",
)

export class CodecError extends Schema.TaggedError<CodecError>()("Session.HistoryCodecError", {
  reason: Schema.Literals([
    "invalid_record",
    "invalid_frame",
    "decompress_failed",
    "checksum_mismatch",
    "invalid_json",
  ]),
  message: Schema.String,
}) {}

// The v1 writer emits one standard frame per chunk. Some zlib adapters accept a
// valid prefix followed by garbage or another frame. Check the RFC 8878 frame
// boundary before asking the native decoder to allocate its output.
function decompressFrame(frame: unknown) {
  const invalid = () => new CodecError({ reason: "invalid_frame", message: "Invalid compressed history frame" })
  if (typeof frame !== "string" || frame.length > 175448) throw invalid()
  const data = Buffer.from(frame, "base64")
  if (data.length < 6 || data.toString("base64") !== frame || data.readUInt32LE() !== 0xfd2fb528) throw invalid()
  const header = data[4]
  if (header & 0x1b) throw invalid()
  const single = (header & 32) !== 0
  if (!single && data[5] > 56) throw invalid()
  const size = [single ? 1 : 0, 2, 4, 8][header >>> 6]
  const start = single ? 5 : 6
  if (size === 8 || start + size > data.length) throw invalid()
  const expected = size ? data.readUIntLE(start, size) + (size === 2 ? 256 : 0) : undefined
  if (expected !== undefined && expected > block)
    throw new CodecError({ reason: "decompress_failed", message: "History frame exceeds block size" })
  let offset = start + size
  while (true) {
    if (offset + 3 > data.length) throw invalid()
    const tag = data.readUIntLE(offset, 3)
    const type = (tag >> 1) & 3
    if (type === 3) throw invalid()
    offset += 3 + (type === 1 ? 1 : tag >>> 3)
    if (tag & 1) break
  }
  if (offset + (header & 4 ? 4 : 0) !== data.length) throw invalid()
  try {
    const raw = zlib.zstdDecompressSync(data, { maxOutputLength: block })
    if (!raw.length || (expected !== undefined && raw.length !== expected)) throw invalid()
    return raw
  } catch {
    throw new CodecError({ reason: "decompress_failed", message: "Failed to decompress history frame" })
  }
}

function decodePart(part: unknown) {
  if (!isRecord(part) || !("_oc_zstd" in part)) return { value: part, unpacked: false, bytes: 0 }
  const packed = part._oc_zstd
  if (
    !isRecord(packed) ||
    packed.version !== 1 ||
    !Array.isArray(packed.frames) ||
    packed.frames.length < 1 ||
    packed.frames.length > maxFrames ||
    typeof packed.sha256 !== "string" ||
    (packed.asset !== undefined && typeof packed.asset !== "boolean")
  ) {
    throw new CodecError({ reason: "invalid_record", message: "Invalid compressed history record" })
  }
  const frames = packed.frames.map(decompressFrame)
  if (frames.slice(0, -1).some((frame) => frame.length !== block))
    throw new CodecError({ reason: "invalid_frame", message: "Incomplete history frame" })
  const bytes = Buffer.concat(frames)
  if (bytes.byteLength > maxBytes || digest(bytes) !== packed.sha256) {
    throw new CodecError({ reason: "checksum_mismatch", message: "History checksum mismatch" })
  }
  const parsed = parseJson(bytes.toString("utf8"))
  if (
    Option.isNone(parsed) ||
    !isRecord(parsed.value) ||
    "_oc_zstd" in parsed.value ||
    !bytes.equals(Buffer.from(JSON.stringify(parsed.value)))
  ) {
    throw new CodecError({ reason: "invalid_json", message: "Invalid compressed history payload" })
  }
  if (parsed.value.type !== part.type || parsed.value.id !== part.id || parsed.value.name !== part.name) {
    throw new CodecError({ reason: "invalid_record", message: "History frame identity mismatch" })
  }
  return { value: parsed.value, unpacked: true, bytes: bytes.length }
}

function decodeWithMeta(raw: string, inline: boolean) {
  const parsed = parseJson(raw)
  if (Option.isNone(parsed)) {
    throw new CodecError({ reason: "invalid_json", message: "Invalid history JSON" })
  }
  const data = parsed.value
  if (!isRecord(data) || (inline && "_oc_zstd" in data))
    throw new CodecError({ reason: "invalid_record", message: "Invalid history envelope" })
  if (!inline) {
    const decoded = decodePart(data)
    return { data: decoded.value, unpacked: decoded.unpacked }
  }
  if (!Array.isArray(data.content)) return { data, unpacked: false }
  // The writer bounds the original inline row, not just each of its parts.
  let total = 0
  const parts = data.content.map((part) => {
    const decoded = decodePart(part)
    if (decoded.unpacked) total += decoded.bytes
    if (total > maxBytes) throw new CodecError({ reason: "invalid_record", message: "Inline history exceeds limit" })
    return decoded
  })
  if (!parts.some((item) => item.unpacked)) return { data, unpacked: false }
  return {
    data: { ...data, content: parts.map((item) => item.value) },
    unpacked: true,
  }
}

export function decode<T = unknown>(raw: string, inline: boolean): T {
  return decodeWithMeta(raw, inline).data as T
}

// Keep input and nested Code Mode calls intact. If those fields alone are
// large, serve the full part: a shortened command could be copied and run.
export function summary(part: Record<string, unknown>) {
  const state = part.state
  if (
    part.type !== "tool" ||
    !["shell", "bash", "execute"].includes(String(part.name)) ||
    !isRecord(state) ||
    state.status !== "completed" ||
    !isRecord(state.input) ||
    !Array.isArray(state.content) ||
    !state.content.every((item) => isRecord(item) && item.type === "text" && typeof item.text === "string") ||
    !state.content.some((item) => item.text.length >= 4096)
  )
    return
  const fields = { input: state.input, ...(state.metadata !== undefined ? { metadata: state.metadata } : {}) }
  if (Buffer.byteLength(JSON.stringify(fields)) <= 4096) return fields
}

export function readPart(part: unknown) {
  return decodePart(part).value
}

function assertWritable(data: unknown, inline: boolean) {
  if (!isRecord(data)) {
    throw new CodecError({ reason: "invalid_record", message: "History column requires an object value" })
  }
  const hasStub = inline
    ? Array.isArray(data.content) && data.content.some((item) => isRecord(item) && "_oc_zstd" in item)
    : "_oc_zstd" in data
  if (hasStub) {
    throw new CodecError({
      reason: "invalid_record",
      message: "Compressed history stubs cannot be written via Drizzle",
    })
  }
}

// Drizzle's synchronous column reader is also used inside projection transactions.
// Reading old and new rows must never depend on whether new writes are enabled.
export const column = (inline: boolean) =>
  customType<{ data: unknown; driverData: string; driverOutput: string }>({
    dataType: () => "text",
    toDriver: (data) => {
      assertWritable(data, inline)
      return JSON.stringify(data)
    },
    fromDriver: (raw) => decode(raw, inline),
  })()

function hasAssetHint(part: Record<string, unknown>, rawText: string, inline: boolean) {
  if (inline && mediaExtension.test(rawText)) return true
  if (part.type !== "tool") return false
  if (rawText.includes('"type":"file"')) return true
  if (part.name === "write" || rawText.includes('"tool":"write"')) return true
  return (part.name === "read" || rawText.includes('"tool":"read"')) && mediaExtension.test(rawText)
}

function isSettledPart(part: Record<string, unknown>, state: Record<string, unknown> | undefined) {
  if (part.type === "reasoning") return !isRecord(part.time) || part.time.completed != null
  if (part.type === "tool") return state?.status === "completed" || state?.status === "error"
  return false
}

async function encodePart(part: unknown, inline: boolean) {
  if (!isRecord(part)) return part
  if ("_oc_zstd" in part) {
    decodePart(part)
    return part
  }
  const state = isRecord(part.state) ? part.state : undefined
  if (!isSettledPart(part, state)) return part
  const rawText = JSON.stringify(part)
  const raw = Buffer.from(rawText)
  if (raw.length < 1024 || raw.length > maxBytes) return part
  const offsets = Array.from({ length: Math.ceil(raw.length / block) }, (_, index) => index * block)
  const frames = await offsets.reduce<Promise<string[]>>(async (pending, offset) => {
    const list = await pending
    const frame = await Zstd.compress(raw.subarray(offset, offset + block), 3)
    list.push(frame.toString("base64"))
    return list
  }, Promise.resolve([]))
  // Keep fields queried by SQL (projector, stats, sweep, restart). Omit required detail fields so
  // an older binary cannot silently interpret a partial tool result as a complete one.
  const metadata = isRecord(state?.metadata) ? state.metadata : undefined
  const jobID = typeof metadata?.jobID === "string" ? metadata.jobID : undefined
  const asset = hasAssetHint(part, rawText, inline)
  const packed = {
    type: part.type,
    ...(part.id !== undefined ? { id: part.id } : {}),
    ...(part.name !== undefined ? { name: part.name } : {}),
    ...(part.time !== undefined ? { time: part.time } : {}),
    ...(part.type === "tool"
      ? {
          state: {
            status: state?.status,
            ...(jobID !== undefined ? { metadata: { jobID } } : {}),
          },
        }
      : {}),
    _oc_zstd: {
      version: 1,
      ...(part.type === "reasoning" && typeof part.text === "string" ? { textLength: part.text.length } : {}),
      preview: summary(part),
      ...(asset ? { asset: true } : {}),
      frames,
      sha256: digest(raw),
    },
  }
  if (Buffer.byteLength(JSON.stringify(packed)) >= (raw.length * 7) / 8) return part
  if (JSON.stringify(decodePart(packed).value) !== rawText) {
    throw new CodecError({ reason: "checksum_mismatch", message: "Compressed history round-trip mismatch" })
  }
  return packed
}

export async function encode(raw: string, inline: boolean) {
  if (raw.length < 256 || Buffer.byteLength(raw) > maxBytes) return
  const parsed = parseJson(raw)
  if (Option.isNone(parsed)) throw new CodecError({ reason: "invalid_json", message: "Invalid history JSON" })
  if (!isRecord(parsed.value)) return
  // Preserve even the byte representation of legacy JSON. Skip noncanonical rows.
  if (JSON.stringify(parsed.value) !== raw) return
  const data = parsed.value
  if (inline) {
    if (!isRecord(data.time) || data.time.completed == null) return
    if (!Array.isArray(data.content) || data.content.length === 0) return
    const content = await data.content.reduce<Promise<unknown[]>>(async (pending, item) => {
      const list = await pending
      list.push(await encodePart(item, true))
      return list
    }, Promise.resolve([]))
    const next = JSON.stringify({ ...data, content })
    if (next === raw || Buffer.byteLength(next) >= Buffer.byteLength(raw)) return
    return next
  }
  const encoded = await encodePart(data, false)
  if (encoded === data) return
  const next = JSON.stringify(encoded)
  if (next === raw || Buffer.byteLength(next) >= Buffer.byteLength(raw)) return
  return next
}

export function restore(raw: string, inline: boolean) {
  const decoded = decodeWithMeta(raw, inline)
  if (!decoded.unpacked) return
  const next = JSON.stringify(decoded.data)
  if (next !== raw) return next
}
