import crypto from "node:crypto"
import { PROVIDER_ID } from "./account.mjs"

// Names reserved by codex-rs built-in / code-mode / collaboration namespaces that can trigger
// "reserved dynamic tool name" when passed directly in dynamicTools.
const RESERVED_TOOL_NAMES = new Set([
  "exec",
  "exec_command",
  "write_stdin",
  "shell",
  "shell_command",
  "container.exec",
  "local_shell",
  "apply_patch",
  "view_image",
  "image_generation",
  "web_search",
  "wait",
  "sleep",
  "request_user_input",
  "request_user_input_async",
  "send_message_to_user_async",
  "list_agent_models",
  "spawn_agent",
  "wait_agent",
  "send_message",
  "followup_task",
  "interrupt_agent",
  "list_agents",
  "update_plan",
  "tool_search",
  "mcp",
])

// Prefixes reserved by codex-rs dynamic tool validation (`dynamic tool name is reserved: mcp__*`).
const RESERVED_TOOL_PREFIXES = ["mcp__"]
// Responses API maximum function/tool name length enforced by codex-rs.
const MAX_TOOL_NAME_LEN = 128

const KNOWN_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
])
const VALID_SUMMARIES = new Set(["auto", "concise", "detailed", "none"])

export function normalizeModelId(model) {
  let s = String(model || "").trim()
  if (s.startsWith(`${PROVIDER_ID}/`)) s = s.slice(PROVIDER_ID.length + 1)
  if (s.startsWith("codex/")) s = s.slice("codex/".length)
  return s || "gpt-6.3-astra"
}

export function extractReasoningEffort(body, headerEffort = null) {
  const raw =
    body?.reasoning_effort ??
    body?.reasoningEffort ??
    body?.reasoning?.effort ??
    body?.providerOptions?.openai?.reasoningEffort ??
    headerEffort ??
    null
  if (typeof raw !== "string") return null
  const low = raw.trim().toLowerCase()
  if (!low) return null
  return KNOWN_EFFORTS.has(low) ? low : null
}

export function extractReasoningSummary(body, effort = null) {
  const explicit =
    body?.reasoning?.summary ??
    body?.reasoning_summary ??
    body?.providerOptions?.openai?.reasoningSummary ??
    process.env.CODEX_TUI_REASONING_SUMMARY ??
    null
  if (typeof explicit === "string") {
    const low = explicit.trim().toLowerCase()
    if (VALID_SUMMARIES.has(low)) return low
  }
  if (effort && effort !== "none") return "auto"
  return null
}

export function extractServiceTier(body) {
  const raw = body?.service_tier ?? body?.serviceTier ?? null
  if (typeof raw !== "string") return null
  const s = raw.trim()
  return s || null
}

export function extractTextContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return content == null ? "" : String(content)
  const parts = []
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part)
    } else if (part && typeof part === "object") {
      if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
        if (typeof part.text === "string") parts.push(part.text)
      }
    }
  }
  return parts.join("\n")
}

export function isInlineImageUrl(url) {
  return typeof url === "string" && /^data:/i.test(url.trim())
}

export function sanitizeImageDetail(detail) {
  if (typeof detail !== "string") return null
  const low = detail.trim().toLowerCase()
  if (!low) return null
  // codex 0.180.0 omits images with detail="low" ("use 'high', 'original', or 'auto'").
  if (low === "low") return "auto"
  if (low === "high" || low === "original" || low === "auto") return low
  return null
}

export function extractImageUrl(part) {
  if (!part || typeof part !== "object") return null
  if (part.type === "image_url") {
    const u = typeof part.image_url === "string" ? part.image_url : part.image_url?.url
    return typeof u === "string" && u.trim() ? u.trim() : null
  }
  if (part.type === "input_image" || part.type === "image") {
    const u = part.image_url || part.url
    if (typeof u === "string" && u.trim()) return u.trim()
    if (u && typeof u === "object" && typeof u.url === "string" && u.url.trim()) return u.url.trim()
  }
  return null
}

const EPHEMERAL_SYSTEM_PREFIXES = [
  "You are a title generator.",
  "You are a title function for a coding agent.",
  "You head coding-agent session titles with a small card.",
  "Create a concise title for an AI coding-assistant session",
  "You name conversations so the user can find them later",
  "Generate a concise, sentence-case title",
  "You are a helpful AI assistant tasked with summarizing conversations.",
  "You are a context summarization agent.",
  "You are a context summarization assistant.",
  "You are a context compaction engine.",
  "You are compacting a long conversation so it can continue WITHOUT losing context.",
  "You are UPDATING an existing conversation summary with new activity",
]

const EPHEMERAL_USER_PREFIXES = [
  "<title-request>\nSession UI request, not from the user.",
  "Your task is to create a detailed summary of the conversation so far",
  "You are now given a task to compact this conversation context",
  "You are now acting as a compaction engine for this AI coding assistant.",
]

const EPHEMERAL_SCHEMA_KEYS = new Set(["suggestion", "title", "summary", "description"])
const EPHEMERAL_THREAD_SOURCES = new Set([
  "thread_sample",
  "composer_predictions",
  "thread_title",
  "thread_title_reconsideration",
  "title_generation",
  "thread_description",
  "thread_summary",
  "commit_message",
  "pull_request_message",
  "commit_pull_request_message",
])

/**
 * Detect one-shot auxiliary side calls (composer predictions / thread_sample,
 * fork title generation, compaction summaries, Claude Code 3-5 word progress summaries)
 * that may carry the main conversation's history/tools and MUST NOT hijack/mutate
 * the main live thread or abort a parked tool turn.
 */
export function isEphemeralSideCall({
  developerInstructions = "",
  convo = [],
  outputSchema = null,
  clientMetadata = null,
} = {}) {
  const metaSource = String(clientMetadata?.thread_source || "").trim().toLowerCase()
  if (metaSource && EPHEMERAL_THREAD_SOURCES.has(metaSource)) return true

  const sys = String(developerInstructions || "").trimStart()
  for (const prefix of EPHEMERAL_SYSTEM_PREFIXES) {
    if (sys.startsWith(prefix)) return true
  }

  if (!Array.isArray(convo) || convo.length === 0) return false
  const last = convo[convo.length - 1]
  const lastRole = String(last?.role || "").toLowerCase()
  if (lastRole !== "user" && lastRole !== "developer" && lastRole !== "system") return false

  const lastText = extractTextContent(last.content).trim()
  if (lastText) {
    const lead = lastText.slice(0, 2048)
    for (const prefix of EPHEMERAL_USER_PREFIXES) {
      if (lastText.startsWith(prefix)) return true
    }
    if (lead.includes("You are performing a CONTEXT CHECKPOINT COMPACTION.")) return true
    if (/^Predict the user's next message\b/i.test(lastText)) return true
    if (/^Do not call any tools and do not continue the task\.\s+Write the message the user is most likely to send/i.test(lastText)) {
      return true
    }
    if (lastText.includes("NO_PREDICTION") && /(?:next message|predict|most likely to send)/i.test(lastText)) {
      return true
    }
    if (lastText.includes("Return only JSON matching this schema:") && lastText.includes('"suggestion"')) {
      return true
    }
    if (/^Describe your .{1,60} in 3-5 words\b/.test(lastText)) return true
  }

  // Single-field helper JSON schema appended to an existing multi-turn conversation
  if (convo.length >= 3 && outputSchema && typeof outputSchema === "object" && outputSchema.properties) {
    const keys = Object.keys(outputSchema.properties)
    if (keys.length === 1 && EPHEMERAL_SCHEMA_KEYS.has(keys[0])) {
      return true
    }
  }

  return false
}

export function extractInstructions(messages, { defaultBase = "You are a helpful assistant." } = {}) {
  const sysParts = []
  const devParts = []
  const convo = []
  let inLeading = true

  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== "object") continue
    const role = String(msg.role || "").toLowerCase()
    if (inLeading && role === "system") {
      const t = extractTextContent(msg.content).trim()
      if (t) sysParts.push(t)
    } else if (inLeading && role === "developer") {
      const t = extractTextContent(msg.content).trim()
      if (t) devParts.push(t)
    } else {
      // Mid-conversation system/developer messages stay in chronological order inside convo
      // so we neither scramble turn ordering nor mutate configKey & break prompt caching.
      inLeading = false
      convo.push(msg)
    }
  }

  const merged = [sysParts.join("\n\n").trim(), devParts.join("\n\n").trim()].filter(Boolean).join("\n\n")
  // Optional env override for deployments that want to keep a fixed base instruction.
  // Otherwise pass baseInstructions = "" and place client system/developer prompts in developerInstructions:
  // in codex 0.180.0 responses-lite mode, non-empty baseInstructions is emitted twice into `input[]`
  // (once via model.base_instructions and once via responses-lite serialization), doubling system prompt tokens.
  const fixedBase = process.env.CODEX_TUI_BASE_INSTRUCTIONS?.trim()
  if (fixedBase) {
    return { baseInstructions: fixedBase, developerInstructions: merged, convo }
  }
  return {
    baseInstructions: "",
    developerInstructions: merged || defaultBase,
    convo,
  }
}

/**
 * Sanitize JSON Schema for Codex / OpenAI function parameter grammar compatibility:
 * - Rewrite `oneOf` -> `anyOf`
 * - Ensure top-level schema is an object with `type: "object"` and `properties`
 */
export function sanitizeSchema(schema, isRoot = true) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return isRoot ? { type: "object", properties: {} } : {}
  }
  const out = {}
  for (const [k, v] of Object.entries(schema)) {
    if (k === "$schema") continue
    if (k === "oneOf" && Array.isArray(v)) {
      const converted = v.map((sub) => sanitizeSchema(sub, false))
      if (Array.isArray(out.anyOf)) out.anyOf = [...out.anyOf, ...converted]
      else out.anyOf = converted
      continue
    }
    if ((k === "anyOf" || k === "allOf") && Array.isArray(v)) {
      out[k] = v.map((sub) => sanitizeSchema(sub, false))
      continue
    }
    if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
      const props = {}
      for (const [pk, pv] of Object.entries(v)) {
        props[pk] = sanitizeSchema(pv, false)
      }
      out.properties = props
      continue
    }
    if (k === "items") {
      out.items = Array.isArray(v) ? v.map((sub) => sanitizeSchema(sub, false)) : sanitizeSchema(v, false)
      continue
    }
    if ((k === "additionalProperties" || k === "not") && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = sanitizeSchema(v, false)
      continue
    }
    if ((k === "$defs" || k === "definitions") && v && typeof v === "object" && !Array.isArray(v)) {
      const defs = {}
      for (const [dk, dv] of Object.entries(v)) {
        defs[dk] = sanitizeSchema(dv, false)
      }
      out[k] = defs
      continue
    }
    out[k] = v
  }
  if (isRoot) {
    if (!out.type) out.type = "object"
    if (out.type === "object" && !out.properties) out.properties = {}
  }
  return out
}

export function normalizeDynamicTools(tools) {
  const dynamicTools = []
  const toUpstream = new Map() // clientName -> upstreamName
  const toClient = new Map() // upstreamName -> clientName
  const usedNames = new Set()

  for (const raw of Array.isArray(tools) ? tools : []) {
    if (!raw || typeof raw !== "object") continue
    const fn = raw.type === "function" && raw.function && typeof raw.function === "object" ? raw.function : raw
    const origName = typeof fn.name === "string" ? fn.name.trim() : ""
    if (!origName || toUpstream.has(origName)) continue

    let safeName = origName.replace(/[^A-Za-z0-9_-]/g, "_")
    const low = safeName.toLowerCase()
    const isReserved =
      !safeName ||
      RESERVED_TOOL_NAMES.has(low) ||
      RESERVED_TOOL_PREFIXES.some((prefix) => low.startsWith(prefix))
    if (isReserved) {
      safeName = `ext_${safeName || "tool"}`
    }
    if (safeName.length > MAX_TOOL_NAME_LEN) {
      const hash = sha256(origName).slice(0, 8)
      safeName = `${safeName.slice(0, MAX_TOOL_NAME_LEN - 9)}_${hash}`
    }
    let candidate = safeName
    let suffix = 2
    while (usedNames.has(candidate)) {
      const tag = `_${suffix++}`
      candidate = `${safeName.slice(0, MAX_TOOL_NAME_LEN - tag.length)}${tag}`
    }
    usedNames.add(candidate)
    toUpstream.set(origName, candidate)
    toClient.set(candidate, origName)

    dynamicTools.push({
      type: "function",
      name: candidate,
      description: typeof fn.description === "string" ? fn.description : "",
      inputSchema: sanitizeSchema(fn.parameters ?? fn.input_schema ?? fn.inputSchema, true),
    })
  }

  const signature = sha256(JSON.stringify(dynamicTools))
  return { dynamicTools, toUpstream, toClient, signature }
}

export function applyToolChoice(tools, toolChoice) {
  const list = Array.isArray(tools) ? tools : []
  if (toolChoice === "none") {
    return { tools: [], mode: "none", forcedName: null, hint: "" }
  }
  if (toolChoice === "required") {
    return {
      tools: list,
      mode: "required",
      forcedName: null,
      hint: list.length ? "You must call at least one available tool before giving a final answer." : "",
    }
  }
  if (toolChoice && typeof toolChoice === "object") {
    const type = String(toolChoice.type || "").toLowerCase()
    const name = String(toolChoice.function?.name || toolChoice.name || "").trim()
    if ((type === "function" || !type) && name) {
      const matched = list.filter((raw) => {
        const fn = raw?.type === "function" && raw.function && typeof raw.function === "object" ? raw.function : raw
        return String(fn?.name || "").trim() === name
      })
      return {
        tools: matched.length ? matched : list,
        mode: "function",
        forcedName: name,
        hint: `You must call the \`${name}\` tool for this request.`,
      }
    }
  }
  return { tools: list, mode: "auto", forcedName: null, hint: "" }
}

export function messageToTurnInputs(msg) {
  const inputs = []
  if (!msg || typeof msg !== "object") return inputs

  const content = msg.content
  if (typeof content === "string") {
    if (content.length > 0) inputs.push({ type: "text", text: content })
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === "string") {
        if (part.length > 0) inputs.push({ type: "text", text: part })
        continue
      }
      if (!part || typeof part !== "object") continue
      if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
        if (typeof part.text === "string" && part.text.length > 0) {
          inputs.push({ type: "text", text: part.text })
        }
      } else {
        const url = extractImageUrl(part)
        if (url) {
          // codex-rs turn/start and turn/steer reject remote http(s) image URLs (`remote image URLs are not supported`).
          if (isInlineImageUrl(url)) {
            const detail = sanitizeImageDetail(part.image_url?.detail ?? part.detail ?? null)
            inputs.push({
              type: "image",
              url,
              ...(detail ? { detail } : {}),
            })
          } else {
            inputs.push({ type: "text", text: `[image: ${url}]` })
          }
        }
      }
    }
  }

  if (!inputs.length) {
    inputs.push({ type: "text", text: " " })
  }
  return inputs
}

export function messagesToInjectItems(messages, toUpstream = new Map()) {
  const items = []
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== "object") continue
    const role = String(msg.role || "").toLowerCase()

    if (role === "user" || role === "system" || role === "developer") {
      const content = []
      if (typeof msg.content === "string") {
        content.push({ type: "input_text", text: msg.content })
      } else if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (typeof part === "string") {
            content.push({ type: "input_text", text: part })
          } else if (part && typeof part === "object") {
            if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
              content.push({ type: "input_text", text: String(part.text ?? "") })
            } else {
              const url = extractImageUrl(part)
              if (url) {
                if (isInlineImageUrl(url)) {
                  content.push({ type: "input_image", image_url: url })
                } else {
                  content.push({ type: "input_text", text: `[image: ${url}]` })
                }
              }
            }
          }
        }
      }
      if (!content.length) content.push({ type: "input_text", text: "" })
      items.push({ type: "message", role: role === "user" ? "user" : "developer", content })
      continue
    }

    if (role === "assistant") {
      const text = extractTextContent(msg.content)
      if (text) {
        items.push({
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text }],
        })
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (!tc || typeof tc !== "object") continue
          const origName = tc.function?.name || tc.name || ""
          const mappedName = toUpstream.get(origName) || origName
          const rawArgs = tc.function?.arguments ?? tc.arguments ?? "{}"
          const argsStr = typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs)
          items.push({
            type: "function_call",
            call_id: String(tc.id || tc.call_id || `call_${crypto.randomBytes(6).toString("hex")}`),
            name: mappedName,
            arguments: argsStr,
          })
        }
      }
      continue
    }

    if (role === "tool") {
      const callId = String(msg.tool_call_id || msg.call_id || "")
      if (!callId) continue
      if (Array.isArray(msg.content)) {
        const contentItems = []
        let hasImage = false
        for (const part of msg.content) {
          if (typeof part === "string") {
            contentItems.push({ type: "input_text", text: part })
          } else if (part && typeof part === "object") {
            if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
              contentItems.push({ type: "input_text", text: String(part.text ?? "") })
            } else {
              const url = extractImageUrl(part)
              if (url) {
                if (isInlineImageUrl(url)) {
                  hasImage = true
                  contentItems.push({ type: "input_image", image_url: url })
                } else {
                  contentItems.push({ type: "input_text", text: `[image: ${url}]` })
                }
              }
            }
          }
        }
        if (hasImage) {
          items.push({
            type: "function_call_output",
            call_id: callId,
            output: contentItems,
          })
          continue
        }
        if (contentItems.length) {
          items.push({
            type: "function_call_output",
            call_id: callId,
            output: contentItems.map((it) => it.text).join("\n"),
          })
          continue
        }
      }
      const outText = extractTextContent(msg.content)
      items.push({
        type: "function_call_output",
        call_id: callId,
        output: outText,
      })
    }
  }
  return items
}

export function extractToolResultPayload(msg) {
  const items = []
  const content = msg?.content
  if (typeof content === "string") {
    items.push({ type: "inputText", text: content })
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === "string") {
        items.push({ type: "inputText", text: part })
      } else if (part && typeof part === "object") {
        if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
          items.push({ type: "inputText", text: String(part.text ?? "") })
        } else {
          const url = extractImageUrl(part)
          if (url) {
            // codex-rs dynamic tool responses only accept inline data: URLs (`remote image URLs are not supported`).
            if (/^data:/i.test(url)) {
              items.push({ type: "inputImage", imageUrl: url })
            } else {
              items.push({ type: "inputText", text: `[image: ${url}]` })
            }
          }
        }
      }
    }
  } else if (content != null) {
    items.push({ type: "inputText", text: JSON.stringify(content) })
  }
  if (!items.length) {
    items.push({ type: "inputText", text: "" })
  }
  return { success: true, contentItems: items }
}

function normalizeDigestContent(content) {
  if (typeof content === "string") return content
  if (content == null) return ""
  if (!Array.isArray(content)) return content
  const normalized = []
  let allText = true
  for (const part of content) {
    if (typeof part === "string") {
      normalized.push(part)
    } else if (part && typeof part === "object") {
      if (part.type === "text" || part.type === "input_text" || part.type === "output_text") {
        normalized.push(String(part.text ?? ""))
      } else {
        allText = false
        const url = extractImageUrl(part)
        normalized.push(url ? { type: "image", url } : part)
      }
    }
  }
  return allText ? normalized.join("\n") : normalized
}

export function canonicalMessageDigest(msg) {
  if (!msg || typeof msg !== "object") return ""
  const role = String(msg.role || "").toLowerCase()
  if (role === "tool") {
    return sha256(
      JSON.stringify({
        role,
        id: String(msg.tool_call_id || msg.call_id || ""),
        content: normalizeDigestContent(msg.content),
      }),
    )
  }
  if (role === "assistant") {
    const tcs = Array.isArray(msg.tool_calls)
      ? msg.tool_calls.map((tc) => ({
          id: String(tc?.id || ""),
          name: String(tc?.function?.name || tc?.name || ""),
          args: typeof tc?.function?.arguments === "string" ? tc.function.arguments : JSON.stringify(tc?.function?.arguments ?? {}),
        }))
      : []
    return sha256(
      JSON.stringify({
        role,
        text: extractTextContent(msg.content),
        tool_calls: tcs,
      }),
    )
  }
  return sha256(JSON.stringify({ role, content: normalizeDigestContent(msg.content) }))
}

export function messageDigests(messages) {
  return (Array.isArray(messages) ? messages : []).map(canonicalMessageDigest)
}

export function isPrefixMatch(storedDigests, incomingDigests) {
  if (!Array.isArray(storedDigests) || !Array.isArray(incomingDigests)) return false
  if (incomingDigests.length < storedDigests.length) return false
  for (let i = 0; i < storedDigests.length; i++) {
    if (storedDigests[i] !== incomingDigests[i]) return false
  }
  return true
}

const CALL_NOTE_RE = /\[From the result of (?:([^\n[\]]*?) \(tool call ([^\s()[\]]+)\)|tool call ([^\s()[\]]+)):\]/g
const MASK_TOKEN_TEST_RE = /\{\{[A-Z0-9_]+_[0-9a-fA-F]{6,16}\}\}/
const MASK_TOKEN_SPLIT_RE = /(\{\{[A-Z0-9_]+_[0-9a-fA-F]{6,16}\}\})/g
const TRANSIENT_BLOCK_RE =
  /(?:^|\n)[ \t]*(?:<system-reminder>[\s\S]*?<\/system-reminder>|<system-notice>[\s\S]*?<\/system-notice>|<chrome-tab\b[^>]*\/>)[ \t]*(?=\n|$)/gi
const SUPERSEDED_TOOL_RE = /^\s*\[[^\n\r]{3,240}\]\s*$/
const REMOVED_IMAGE_LINE = "[screenshot removed to save context]"
const REMOVED_IMAGE_FLAT_PREFIX = "[screenshot removed] "
const CLEARED_SHARE = 0.25
const CLEARED_MIN_BYTES = 32_768
const MAX_MASK_SAMPLE_LEN = 65_536
const MAX_THREAD_SAMPLES_LEN = 512 * 1024
const MAX_MASK_SUBSTITUTION_LEN = 512

/**
 * Rewrite tool_call IDs and matching role:"tool" tool_call_ids (plus Magpie's
 * "[From the result of ... (tool call <id>):]" notes) to first-seen ordinals (#0, #1, ...)
 * so clients/gateways that synthesize fresh synthetic call IDs each turn still match.
 */
export function normalizeCallIds(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return []
  const seen = new Map()
  let next = 0
  const remap = (id) => {
    const s = String(id || "")
    if (!s) return ""
    let mapped = seen.get(s)
    if (!mapped) {
      mapped = `#${next++}`
      seen.set(s, mapped)
    }
    return mapped
  }
  const remapNote = (text) => {
    if (typeof text !== "string" || !seen.size || !text.includes("[From the result of ")) return text
    return text.replace(CALL_NOTE_RE, (full, name, namedId, bareId) => {
      const mapped = seen.get(namedId ?? bareId)
      if (!mapped) return full
      return name != null ? `[From the result of ${name} (tool call ${mapped}):]` : `[From the result of tool call ${mapped}:]`
    })
  }
  return messages.map((m) => {
    if (!m || typeof m !== "object") return m
    const role = String(m.role || "").toLowerCase()
    if (role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      return {
        ...m,
        tool_calls: m.tool_calls.map((tc) => (tc && typeof tc === "object" ? { ...tc, id: remap(tc.id) } : tc)),
      }
    }
    if (role === "tool") {
      const cid = String(m.tool_call_id || m.call_id || "")
      const mapped = cid ? seen.get(cid) : null
      if (!mapped) return m
      return m.tool_call_id ? { ...m, tool_call_id: mapped } : { ...m, call_id: mapped }
    }
    if (role === "user") {
      if (typeof m.content === "string") {
        const nextText = remapNote(m.content)
        return nextText === m.content ? m : { ...m, content: nextText }
      }
      if (Array.isArray(m.content)) {
        let changed = false
        const nextContent = m.content.map((p) => {
          if (!p || typeof p !== "object" || (p.type !== "text" && p.type !== "input_text" && p.type !== "output_text")) {
            return p
          }
          const nextText = remapNote(p.text)
          if (nextText === p.text) return p
          changed = true
          return { ...p, text: nextText }
        })
        return changed ? { ...m, content: nextContent } : m
      }
    }
    return m
  })
}

export function stripTransientBlocks(text) {
  if (typeof text !== "string" || !text) return ""
  if (!text.includes("<system-reminder") && !text.includes("<system-notice") && !text.includes("<chrome-tab")) {
    return text
  }
  return text.replace(TRANSIENT_BLOCK_RE, "\n").replace(/\n{3,}/g, "\n\n").trim()
}

function matchesMaskTemplate(maskedStr, otherStr) {
  const parts = maskedStr.split(MASK_TOKEN_SPLIT_RE)
  if (parts.length < 3) return false
  const literals = []
  for (let i = 0; i < parts.length; i += 2) {
    literals.push(parts[i])
  }
  const first = literals[0]
  const last = literals[literals.length - 1]
  if (!otherStr.startsWith(first)) return false
  if (last && !otherStr.endsWith(last)) return false
  const endBound = otherStr.length - last.length
  if (endBound < first.length) return false

  let pos = first.length
  for (let i = 1; i < literals.length - 1; i++) {
    const lit = literals[i]
    if (!lit) continue
    const idx = otherStr.indexOf(lit, pos)
    if (idx === -1 || idx > endBound) return false
    const gap = otherStr.slice(pos, idx)
    if (gap.length > MAX_MASK_SUBSTITUTION_LEN || gap.includes("\n")) return false
    pos = idx + lit.length
  }
  const finalGap = otherStr.slice(pos, endBound)
  return finalGap.length <= MAX_MASK_SUBSTITUTION_LEN && !finalGap.includes("\n")
}

/**
 * Linear-time check whether two message texts differ only by Magpie privacy
 * redaction placeholders (`{{KIND_xxxxxxxx}}`) vs original single-line values.
 */
export function sameTextUpToMasking(a, b) {
  if (a === b) return true
  if (typeof a !== "string" || typeof b !== "string") return false
  if (a.length > MAX_MASK_SAMPLE_LEN || b.length > MAX_MASK_SAMPLE_LEN) return false
  const aMasked = MASK_TOKEN_TEST_RE.test(a)
  const bMasked = MASK_TOKEN_TEST_RE.test(b)
  if (!aMasked && !bMasked) return false
  if (aMasked && bMasked) {
    const aNorm = a.replace(MASK_TOKEN_SPLIT_RE, "\u0000")
    const bNorm = b.replace(MASK_TOKEN_SPLIT_RE, "\u0000")
    if (aNorm === bNorm) return true
  }
  if (aMasked && matchesMaskTemplate(a, b)) return true
  if (bMasked && matchesMaskTemplate(b, a)) return true
  return false
}

function stripDigestContent(content) {
  if (typeof content === "string") return stripTransientBlocks(content)
  if (!Array.isArray(content)) return content
  return content.map((p) => (typeof p === "string" ? stripTransientBlocks(p) : p))
}

function stripRemovedImageLines(text) {
  if (typeof text !== "string" || !text.includes(REMOVED_IMAGE_LINE)) return null
  const kept = text
    .split("\n")
    .filter((line) => line.trim() !== REMOVED_IMAGE_LINE)
    .join("\n")
    .trim()
  return kept
}

export function buildMessageRows(messages) {
  const norm = normalizeCallIds(messages)
  return norm.map((msg) => {
    if (!msg || typeof msg !== "object") {
      return {
        role: "",
        digest: "",
        strippedDigest: null,
        textOnlyDigest: null,
        hasImage: false,
        removedImagePlaceholder: false,
        removedImageTextDigest: null,
        supersededPlaceholder: false,
        toolCallIdOrd: "",
        toolCallsDigest: "",
        size: 0,
        hasMask: false,
        maskSample: null,
      }
    }
    const role = String(msg.role || "").toLowerCase()
    const digest = canonicalMessageDigest(msg)
    const normContent = normalizeDigestContent(msg.content)
    const textForChecks = typeof normContent === "string" ? normContent : extractTextContent(msg.content)
    const hasImage =
      Array.isArray(normContent) &&
      normContent.some((p) => p && typeof p === "object" && p.type === "image")

    let strippedDigest = null
    if (
      role !== "assistant" &&
      typeof textForChecks === "string" &&
      (textForChecks.includes("<system-reminder") ||
        textForChecks.includes("<system-notice") ||
        textForChecks.includes("<chrome-tab"))
    ) {
      const strippedContent = stripDigestContent(normContent)
      const sd =
        role === "tool"
          ? sha256(JSON.stringify({ role, id: String(msg.tool_call_id || msg.call_id || ""), content: strippedContent }))
          : sha256(JSON.stringify({ role, content: strippedContent }))
      if (sd !== digest) strippedDigest = sd
    }

    const toolCallIdOrd = role === "tool" ? String(msg.tool_call_id || msg.call_id || "") : ""
    const supersededPlaceholder = role === "tool" && typeof normContent === "string" && SUPERSEDED_TOOL_RE.test(normContent)

    // Support clients (e.g. Hermes) that strip old images from multimodal tool results in place.
    const textOnlyDigest =
      role === "tool" && hasImage
        ? sha256(JSON.stringify({ role, id: toolCallIdOrd, content: String(textForChecks || "").trim() }))
        : null
    let removedImagePlaceholder = false
    let removedImageTextDigest = null
    if (role === "tool" && typeof normContent === "string") {
      if (
        normContent.startsWith(REMOVED_IMAGE_FLAT_PREFIX) &&
        normContent.length <= REMOVED_IMAGE_FLAT_PREFIX.length + 220
      ) {
        removedImagePlaceholder = true
      } else if (normContent.includes(REMOVED_IMAGE_LINE)) {
        const cleaned = stripRemovedImageLines(normContent)
        if (cleaned != null) {
          removedImageTextDigest = sha256(JSON.stringify({ role, id: toolCallIdOrd, content: cleaned }))
        }
      }
    }

    let toolCallsDigest = ""
    if (role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      const tcs = msg.tool_calls.map((tc) => ({
        id: String(tc?.id || ""),
        name: String(tc?.function?.name || tc?.name || ""),
        args: typeof tc?.function?.arguments === "string" ? tc.function.arguments : JSON.stringify(tc?.function?.arguments ?? {}),
      }))
      toolCallsDigest = sha256(JSON.stringify(tcs))
    }

    const size =
      typeof textForChecks === "string"
        ? textForChecks.length
        : 0
    const hasMask = typeof textForChecks === "string" && MASK_TOKEN_TEST_RE.test(textForChecks)
    const maskSample = typeof normContent === "string" && normContent.length <= MAX_MASK_SAMPLE_LEN ? normContent : null

    return {
      role,
      digest,
      strippedDigest,
      textOnlyDigest,
      hasImage,
      removedImagePlaceholder,
      removedImageTextDigest,
      supersededPlaceholder,
      toolCallIdOrd,
      toolCallsDigest,
      size,
      hasMask,
      maskSample,
    }
  })
}

/**
 * Cap total retained maskSample text per stored thread (keeping newest rows first)
 * so long multi-turn threads keep negligible memory overhead.
 */
export function trimRowSamples(rows, maxTotalChars = MAX_THREAD_SAMPLES_LEN) {
  if (!Array.isArray(rows) || !rows.length) return []
  let total = 0
  for (const r of rows) {
    if (r?.maskSample) total += r.maskSample.length
  }
  if (total <= maxTotalChars) return rows
  const out = rows.map((r) => ({ ...r }))
  let budget = maxTotalChars
  for (let i = out.length - 1; i >= 0; i--) {
    const s = out[i].maskSample
    if (!s) continue
    if (s.length <= budget) {
      budget -= s.length
    } else {
      out[i].maskSample = null
    }
  }
  return out
}

export function isTolerantRowMatch(storedRow, incomingRow) {
  if (!storedRow || !incomingRow) return false
  // Fast path: exact normalized-call-id digest match.
  if (storedRow.digest === incomingRow.digest) return true
  if (storedRow.role !== incomingRow.role) return false

  // 1. In-place compacted/superseded tool output (e.g. omp "[Superseded by a newer read of this file]").
  if (
    storedRow.role === "tool" &&
    incomingRow.supersededPlaceholder &&
    (!storedRow.toolCallIdOrd || !incomingRow.toolCallIdOrd || storedRow.toolCallIdOrd === incomingRow.toolCallIdOrd)
  ) {
    return true
  }

  // 1b. Client removed old screenshot/image from a multimodal tool result in place (e.g. Hermes).
  if (
    storedRow.role === "tool" &&
    storedRow.hasImage &&
    (!storedRow.toolCallIdOrd || !incomingRow.toolCallIdOrd || storedRow.toolCallIdOrd === incomingRow.toolCallIdOrd)
  ) {
    if (incomingRow.removedImagePlaceholder) return true
    if (storedRow.textOnlyDigest && incomingRow.removedImageTextDigest === storedRow.textOnlyDigest) return true
  }

  // 2. Transient XML reminder/notice blocks added or removed in non-assistant history.
  if (storedRow.role !== "assistant" && (storedRow.strippedDigest || incomingRow.strippedDigest)) {
    const sCore = storedRow.strippedDigest ?? storedRow.digest
    const iCore = incomingRow.strippedDigest ?? incomingRow.digest
    if (sCore === iCore) return true
  }

  // 3. Magpie privacy redaction drift (`{{KIND_xxxxxxxx}}` vs original value), also tolerant of transient reminder blocks.
  if ((storedRow.hasMask || incomingRow.hasMask) && storedRow.maskSample != null && incomingRow.maskSample != null) {
    if (storedRow.role === "assistant" && storedRow.toolCallsDigest !== incomingRow.toolCallsDigest) {
      return false
    }
    const aSample = storedRow.role !== "assistant" ? stripTransientBlocks(storedRow.maskSample) : storedRow.maskSample
    const bSample = incomingRow.role !== "assistant" ? stripTransientBlocks(incomingRow.maskSample) : incomingRow.maskSample
    if (sameTextUpToMasking(aSample, bSample)) return true
  }

  return false
}

export function isClearedShareExceeded(storedRows, incomingRows, { extraChatChars = 0 } = {}) {
  if (!Array.isArray(storedRows) || !Array.isArray(incomingRows)) return false
  const n = Math.min(storedRows.length, incomingRows.length)
  let clearedChars = 0
  for (let i = 0; i < n; i++) {
    const s = storedRows[i]
    const inc = incomingRows[i]
    if (s && inc && s.digest !== inc.digest && s.role === "tool" && inc.supersededPlaceholder) {
      const removed = (s.size || 0) - (inc.size || 0)
      if (removed > 0) clearedChars += removed
    }
  }
  if (clearedChars <= CLEARED_MIN_BYTES) return false
  let incomingChars = Number(extraChatChars) || 0
  for (const r of incomingRows) incomingChars += r?.size || 0
  return incomingChars > 0 && clearedChars > incomingChars * CLEARED_SHARE
}

export function isTolerantPrefixMatch(storedRows, incomingRows, { extraChatChars = 0 } = {}) {
  if (!Array.isArray(storedRows) || !Array.isArray(incomingRows)) return false
  if (incomingRows.length < storedRows.length) return false
  for (let i = 0; i < storedRows.length; i++) {
    if (!isTolerantRowMatch(storedRows[i], incomingRows[i])) return false
  }
  if (isClearedShareExceeded(storedRows, incomingRows, { extraChatChars })) return false
  return true
}

export function sha256(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex")
}

export function formatOpenAIUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== "object") return null
  const input = Number(rawUsage.inputTokens ?? rawUsage.input_tokens ?? 0) || 0
  const cached = Number(rawUsage.cachedInputTokens ?? rawUsage.cached_tokens ?? 0) || 0
  const output = Number(rawUsage.outputTokens ?? rawUsage.output_tokens ?? 0) || 0
  const reasoning = Number(rawUsage.reasoningOutputTokens ?? rawUsage.reasoning_tokens ?? 0) || 0
  const total = Number(rawUsage.totalTokens ?? rawUsage.total_tokens ?? input + output) || input + output

  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: total,
    ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    ...(reasoning > 0 ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
  }
}

export function formatSseChunk({ id, created, model, delta = {}, finishReason = null, usage = null }) {
  const payload = {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [
      {
        index: 0,
        delta,
        finish_reason: finishReason,
      },
    ],
  }
  if (usage) payload.usage = usage
  return `data: ${JSON.stringify(payload)}\n\n`
}

export function formatChatCompletion({ id, created, model, content, reasoningContent, toolCalls, finishReason, usage }) {
  const message = {
    role: "assistant",
    content: content || (toolCalls?.length ? null : ""),
  }
  if (reasoningContent) message.reasoning_content = reasoningContent
  if (toolCalls?.length) message.tool_calls = toolCalls
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReason || (toolCalls?.length ? "tool_calls" : "stop"),
      },
    ],
    ...(usage ? { usage } : {}),
  }
}
