import fs from "node:fs"
import path from "node:path"

export const PLUGIN_NPM = "@ai-sdk/openai-compatible"
const CACHE_FILENAME = "codex-tui-models.json"
const DEFAULT_CONTEXT = 272_000
const DEFAULT_OUTPUT = 128_000

// Safe default catalog shown before the first live `model/list` succeeds.
export const FALLBACK_MODELS = [
  {
    id: "gpt-6.3-astra",
    name: "GPT-6.3 Astra",
    efforts: ["low", "medium", "high", "xhigh"],
    modalities: ["text", "image"],
  },
  {
    id: "gpt-6.2-astra",
    name: "GPT-6.2 Astra",
    efforts: ["low", "medium", "high", "xhigh"],
    modalities: ["text", "image"],
  },
  {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol",
    efforts: ["low", "medium", "high", "xhigh"],
    modalities: ["text", "image"],
  },
  {
    id: "gpt-6.1-sol",
    name: "GPT-6.1 Sol",
    efforts: ["low", "medium", "high"],
    modalities: ["text", "image"],
  },
]

function normalizeEfforts(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    const val = typeof item === "string" ? item : item?.reasoningEffort || item?.effort || item?.id
    if (typeof val === "string" && val.trim() && !out.includes(val.trim())) {
      out.push(val.trim())
    }
  }
  return out
}

export function normalizeModelListResponse(resp) {
  const rows = Array.isArray(resp?.data) ? resp.data : Array.isArray(resp) ? resp : []
  const out = []
  for (const m of rows) {
    if (!m || typeof m !== "object") continue
    if (m.hidden === true) continue
    const id = String(m.model || m.id || "").trim()
    if (!id) continue
    const name = String(m.displayName || m.name || id).trim()
    const efforts = normalizeEfforts(m.supportedReasoningEfforts)
    const modalities = Array.isArray(m.inputModalities)
      ? m.inputModalities.map((x) => String(x).toLowerCase())
      : ["text", "image"]
    out.push({
      id,
      name,
      efforts,
      modalities,
      defaultEffort: typeof m.defaultReasoningEffort === "string" ? m.defaultReasoningEffort : null,
      context: Number(m.contextWindow || m.context_window || 0) || DEFAULT_CONTEXT,
      output: Number(m.maxOutputTokens || m.max_output_tokens || 0) || DEFAULT_OUTPUT,
    })
  }
  return out
}

export function toMagpieModelRecord(m) {
  const hasImage = Array.isArray(m.modalities) ? m.modalities.includes("image") : true
  const efforts = Array.isArray(m.efforts) ? m.efforts : []
  const caps = {
    toolcall: true,
    ...(efforts.length ? { reasoning: true } : {}),
    ...(hasImage ? { attachment: true, input: { text: true, image: true } } : { input: { text: true } }),
  }
  return {
    id: m.id,
    name: m.name || m.id,
    npm: PLUGIN_NPM,
    api: { id: m.id, url: "codex-tui://local", npm: PLUGIN_NPM },
    limit: {
      context: m.context || DEFAULT_CONTEXT,
      output: m.output || DEFAULT_OUTPUT,
    },
    ...(efforts.length
      ? {
          reasoning: true,
          variants: Object.fromEntries(efforts.map((e) => [e, { reasoningEffort: e }])),
        }
      : {}),
    capabilities: caps,
  }
}

export function toMagpieModelMap(list) {
  const map = {}
  for (const m of list) {
    if (!m?.id) continue
    map[m.id] = toMagpieModelRecord(m)
  }
  return map
}

export function readCachedModels(home) {
  if (!home) return null
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, CACHE_FILENAME), "utf8"))
    if (Array.isArray(raw?.models) && raw.models.length > 0) return raw
  } catch {}
  return null
}

export function writeCachedModels(home, models) {
  if (!home || !Array.isArray(models) || !models.length) return
  try {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 })
    const dest = path.join(home, CACHE_FILENAME)
    const tmp = `${dest}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: Date.now(), models }, null, 2), { mode: 0o600 })
    fs.renameSync(tmp, dest)
  } catch {}
}

export function readCodexModelsCacheMeta(home) {
  const bySlug = new Map()
  if (!home) return bySlug
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, "models_cache.json"), "utf8"))
    for (const m of Array.isArray(raw?.models) ? raw.models : []) {
      const slug = String(m?.slug || "").trim()
      if (!slug) continue
      const ctx = Number(m.context_window || m.contextWindow || 0)
      const out = Number(m.max_output_tokens || m.maxOutputTokens || 0)
      bySlug.set(slug, {
        ...(ctx > 0 ? { context: ctx } : {}),
        ...(out > 0 ? { output: out } : {}),
      })
    }
  } catch {}
  return bySlug
}

export async function fetchAccountModels(runtime, { signal } = {}) {
  const all = await runtime.runOp(
    async (rpc) => {
      const list = []
      let cursor = null
      for (let page = 0; page < 5; page++) {
        const res = await rpc.request(
          "model/list",
          { includeHidden: false, ...(cursor ? { cursor } : {}) },
          { timeoutMs: 20_000, signal },
        )
        list.push(...normalizeModelListResponse(res))
        cursor = res?.nextCursor || null
        if (!cursor) break
      }
      return list
    },
    { signal, idleMs: 60_000 },
  )
  if (all.length > 0) {
    // Enrich context_window / max_output_tokens from codex's own models_cache.json when model/list omits them
    const cacheMeta = readCodexModelsCacheMeta(runtime.home)
    for (const m of all) {
      const meta = cacheMeta.get(m.id)
      if (!meta) continue
      if (meta.context && m.context === DEFAULT_CONTEXT) m.context = meta.context
      if (meta.output && m.output === DEFAULT_OUTPUT) m.output = meta.output
    }
    writeCachedModels(runtime.home, all)
  }
  return all
}
