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

export function extractReasoningEffort(body) {
  const raw =
    body?.reasoning_effort ??
    body?.reasoningEffort ??
    body?.reasoning?.effort ??
    body?.providerOptions?.openai?.reasoningEffort ??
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
          const detail = part.image_url?.detail ?? part.detail ?? null
          inputs.push({
            type: "image",
            url,
            ...(detail ? { detail } : {}),
          })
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
              if (url) content.push({ type: "input_image", image_url: url })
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
                hasImage = true
                contentItems.push({ type: "input_image", image_url: url })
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
