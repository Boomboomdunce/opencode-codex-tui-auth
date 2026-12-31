import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { readCodexModelsCacheMeta } from "../lib/models.mjs"
import { classifyUpstreamError, isPermanentAuthFailure, isTransientAuthRefreshFailure } from "../lib/pool.mjs"
import {
  applyToolChoice,
  buildMessageRows,
  extractInstructions,
  extractReasoningEffort,
  extractReasoningSummary,
  extractToolResultPayload,
  formatChatCompletion,
  formatOpenAIUsage,
  formatSseChunk,
  isClearedShareExceeded,
  isEphemeralSideCall,
  isPrefixMatch,
  isTolerantPrefixMatch,
  messageDigests,
  messagesToInjectItems,
  messageToTurnInputs,
  normalizeCallIds,
  normalizeDynamicTools,
  normalizeModelId,
  sameTextUpToMasking,
  sanitizeImageDetail,
  sanitizeSchema,
  stripTransientBlocks,
} from "../lib/translate.mjs"

test("normalizeModelId strips provider prefix and defaults cleanly", () => {
  assert.equal(normalizeModelId("codex-tui/gpt-6.3-astra"), "gpt-6.3-astra")
  assert.equal(normalizeModelId("codex/gpt-6.2-sol"), "gpt-6.2-sol")
  assert.equal(normalizeModelId("gpt-6.1-sol"), "gpt-6.1-sol")
  assert.equal(normalizeModelId(""), "gpt-6.3-astra")
})

test("extractReasoningEffort and extractReasoningSummary support all Codex 0.180+ efforts", () => {
  assert.equal(extractReasoningEffort({ reasoning_effort: "high" }), "high")
  assert.equal(extractReasoningEffort({ reasoningEffort: "xhigh" }), "xhigh")
  assert.equal(extractReasoningEffort({}, "max"), "max")
  assert.equal(extractReasoningEffort({ reasoning_effort: "low" }, "high"), "low")
  assert.equal(extractReasoningEffort({ reasoning: { effort: "low" } }), "low")
  assert.equal(extractReasoningEffort({ reasoning_effort: "max" }), "max")
  assert.equal(extractReasoningEffort({ reasoning_effort: "ultra" }), "ultra")
  assert.equal(extractReasoningEffort({ reasoning_effort: "persistent" }), "persistent")
  assert.equal(extractReasoningEffort({ reasoning_effort: "bogus" }), null)

  assert.equal(extractReasoningSummary({}, "high"), "auto")
  assert.equal(extractReasoningSummary({}, "none"), null)
  assert.equal(extractReasoningSummary({ reasoning: { summary: "concise" } }, "high"), "concise")
  assert.equal(extractReasoningSummary({ reasoning_summary: "none" }, "high"), "none")
})

test("extractInstructions puts leading prompts in developerInstructions (avoiding responses-lite duplication) and preserves mid-convo prompts", () => {
  const res = extractInstructions([
    { role: "system", content: "You are omp." },
    { role: "developer", content: "Be terse." },
    { role: "user", content: "Hello" },
    { role: "assistant", content: "Hi" },
  ])
  assert.equal(res.baseInstructions, "")
  assert.equal(res.developerInstructions, "You are omp.\n\nBe terse.")
  assert.equal(res.convo.length, 2)
  assert.equal(res.convo[0].role, "user")

  const noSys = extractInstructions([{ role: "user", content: "Ping" }])
  assert.equal(noSys.baseInstructions, "")
  assert.equal(noSys.developerInstructions, "You are a helpful assistant.")

  // Mid-conversation system/developer messages must remain in convo chronologically
  const mid = extractInstructions([
    { role: "system", content: "Base sys" },
    { role: "user", content: "Turn 1" },
    { role: "assistant", content: "Reply 1" },
    { role: "developer", content: "<system-reminder>Mid cue</system-reminder>" },
    { role: "user", content: "Turn 2" },
  ])
  assert.equal(mid.baseInstructions, "")
  assert.equal(mid.developerInstructions, "Base sys")
  assert.equal(mid.convo.length, 4)
  assert.equal(mid.convo[2].role, "developer")
  const midItems = messagesToInjectItems(mid.convo)
  assert.equal(midItems[2].role, "developer")
  assert.equal(midItems[2].content[0].text, "<system-reminder>Mid cue</system-reminder>")

  // Optional CODEX_TUI_BASE_INSTRUCTIONS env override still populates baseInstructions
  const prev = process.env.CODEX_TUI_BASE_INSTRUCTIONS
  process.env.CODEX_TUI_BASE_INSTRUCTIONS = "Fixed base"
  try {
    const ov = extractInstructions([
      { role: "system", content: "Client sys" },
      { role: "user", content: "Hi" },
    ])
    assert.equal(ov.baseInstructions, "Fixed base")
    assert.equal(ov.developerInstructions, "Client sys")
  } finally {
    if (prev === undefined) delete process.env.CODEX_TUI_BASE_INSTRUCTIONS
    else process.env.CODEX_TUI_BASE_INSTRUCTIONS = prev
  }
})

test("sanitizeSchema converts oneOf to anyOf and guarantees root object", () => {
  const cleaned = sanitizeSchema({
    $schema: "http://json-schema.org/draft-07/schema#",
    properties: {
      value: {
        oneOf: [{ type: "string" }, { type: "number" }],
      },
    },
  })
  assert.equal(cleaned.$schema, undefined)
  assert.equal(cleaned.type, "object")
  assert.equal(cleaned.properties.value.oneOf, undefined)
  assert.equal(cleaned.properties.value.anyOf.length, 2)
})

test("normalizeDynamicTools aliases reserved Codex names and maps back cleanly", () => {
  const spec = normalizeDynamicTools([
    {
      type: "function",
      function: {
        name: "exec",
        description: "Run shell",
        parameters: { type: "object", properties: { cmd: { type: "string" } } },
      },
    },
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    },
    {
      type: "function",
      function: {
        name: "wait",
        description: "Wait for jobs",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "mcp__cua_repl__js",
        description: "Run JS in CUA REPL MCP",
        parameters: { type: "object", properties: { code: { type: "string" } } },
      },
    },
    {
      type: "function",
      function: {
        name: `mcp__very_long_server_${"x".repeat(130)}`,
        description: "Oversized MCP tool name",
        parameters: { type: "object", properties: {} },
      },
    },
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Duplicate read_file ignored",
        parameters: { type: "object", properties: {} },
      },
    },
  ])

  assert.equal(spec.dynamicTools.length, 5)
  assert.equal(spec.toUpstream.get("exec"), "ext_exec")
  assert.equal(spec.toClient.get("ext_exec"), "exec")
  assert.equal(spec.toUpstream.get("read_file"), "read_file")
  assert.equal(spec.toUpstream.get("wait"), "ext_wait")
  assert.equal(spec.toClient.get("ext_wait"), "wait")
  assert.equal(spec.toUpstream.get("mcp__cua_repl__js"), "ext_mcp__cua_repl__js")
  assert.equal(spec.toClient.get("ext_mcp__cua_repl__js"), "mcp__cua_repl__js")
  const longOrig = `mcp__very_long_server_${"x".repeat(130)}`
  const longMapped = spec.toUpstream.get(longOrig)
  assert.ok(longMapped && longMapped.length <= 128 && /^[A-Za-z0-9_-]+$/.test(longMapped))
  assert.equal(spec.toClient.get(longMapped), longOrig)
})

test("messagesToInjectItems preserves multimodal user inputs, aliased tool calls, and tool outputs", () => {
  const spec = normalizeDynamicTools([
    { type: "function", function: { name: "exec", description: "run", parameters: { type: "object", properties: {} } } },
  ])
  const items = messagesToInjectItems(
    [
      {
        role: "user",
        content: [
          { type: "text", text: "Check screenshot" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      },
      {
        role: "assistant",
        content: "Running check",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "exec", arguments: '{"cmd":"ls"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "file1.txt" },
      {
        role: "tool",
        tool_call_id: "call_2",
        content: [
          { type: "text", text: "img output" },
          { type: "image_url", image_url: { url: "data:image/png;base64,DDDD" } },
        ],
      },
      { role: "assistant", content: "Done" },
    ],
    spec.toUpstream,
  )

  assert.equal(items.length, 6)
  assert.equal(items[0].type, "message")
  assert.equal(items[0].content[1].type, "input_image")
  assert.equal(items[1].type, "message")
  assert.equal(items[1].role, "assistant")
  assert.equal(items[2].type, "function_call")
  assert.equal(items[2].name, "ext_exec")
  assert.equal(items[3].type, "function_call_output")
  assert.equal(items[3].call_id, "call_1")
  assert.equal(items[3].output, "file1.txt")
  assert.equal(items[4].type, "function_call_output")
  assert.equal(items[4].call_id, "call_2")
  assert.deepEqual(items[4].output, [
    { type: "input_text", text: "img output" },
    { type: "input_image", image_url: "data:image/png;base64,DDDD" },
  ])
  assert.equal(items[5].type, "message")
})

test("applyToolChoice handles none, required, specific function, and auto", () => {
  const tools = [
    { type: "function", function: { name: "read", parameters: { type: "object", properties: {} } } },
    { type: "function", function: { name: "grep", parameters: { type: "object", properties: {} } } },
  ]
  const none = applyToolChoice(tools, "none")
  assert.equal(none.mode, "none")
  assert.deepEqual(none.tools, [])
  assert.equal(none.hint, "")

  const req = applyToolChoice(tools, "required")
  assert.equal(req.mode, "required")
  assert.equal(req.tools.length, 2)
  assert.ok(req.hint.includes("at least one"))

  const fn = applyToolChoice(tools, { type: "function", function: { name: "grep" } })
  assert.equal(fn.mode, "function")
  assert.equal(fn.tools.length, 1)
  assert.equal(fn.tools[0].function.name, "grep")
  assert.ok(fn.hint.includes("grep"))

  const auto = applyToolChoice(tools, "auto")
  assert.equal(auto.mode, "auto")
  assert.equal(auto.tools.length, 2)
  assert.equal(auto.hint, "")
})

test("messageToTurnInputs and extractToolResultPayload handle text + image content", () => {
  const turnInputs = messageToTurnInputs({
    role: "user",
    content: [
      { type: "text", text: "Look at this" },
      { type: "image_url", image_url: { url: "data:image/png;base64,BBBB", detail: "high" } },
    ],
  })
  assert.deepEqual(turnInputs, [
    { type: "text", text: "Look at this" },
    { type: "image", url: "data:image/png;base64,BBBB", detail: "high" },
  ])

  const toolRes = extractToolResultPayload({
    role: "tool",
    tool_call_id: "c1",
    content: [
      { type: "text", text: "screenshot ready" },
      { type: "output_text", text: "extra line" },
      { type: "image_url", image_url: { url: "data:image/png;base64,CCCC" } },
      { type: "image_url", image_url: { url: "https://example.com/remote.png" } },
    ],
  })
  assert.equal(toolRes.success, true)
  assert.deepEqual(toolRes.contentItems, [
    { type: "inputText", text: "screenshot ready" },
    { type: "inputText", text: "extra line" },
    { type: "inputImage", imageUrl: "data:image/png;base64,CCCC" },
    { type: "inputText", text: "[image: https://example.com/remote.png]" },
  ])
})

test("prefix digests and OpenAI usage/SSE/completion formatters work accurately", () => {
  const m1 = [
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
  ]
  const m1Arr = [
    { role: "user", content: [{ type: "text", text: "hi" }] },
    { role: "assistant", content: [{ type: "text", text: "hello" }] },
  ]
  assert.deepEqual(messageDigests(m1), messageDigests(m1Arr))
  assert.deepEqual(
    messageDigests([{ role: "tool", tool_call_id: "c1", content: "ok" }]),
    messageDigests([{ role: "tool", tool_call_id: "c1", content: [{ type: "text", text: "ok" }] }]),
  )
  const m2 = [...m1, { role: "user", content: "next" }]
  assert.equal(isPrefixMatch(messageDigests(m1), messageDigests(m2)), true)
  assert.equal(isPrefixMatch(messageDigests(m2), messageDigests(m1)), false)

  const usage = formatOpenAIUsage({
    inputTokens: 120,
    cachedInputTokens: 40,
    outputTokens: 30,
    reasoningOutputTokens: 12,
    totalTokens: 150,
  })
  assert.deepEqual(usage, {
    prompt_tokens: 120,
    completion_tokens: 30,
    total_tokens: 150,
    prompt_tokens_details: { cached_tokens: 40 },
    completion_tokens_details: { reasoning_tokens: 12 },
  })

  const chunk = formatSseChunk({ id: "c1", created: 100, model: "gpt-6.3-astra", delta: { content: "ok" } })
  assert.ok(chunk.startsWith("data: "))
  assert.ok(chunk.endsWith("\n\n"))

  const comp = formatChatCompletion({
    id: "c1",
    created: 100,
    model: "gpt-6.3-astra",
    content: "ok",
    reasoningContent: "thought",
    toolCalls: null,
    finishReason: "stop",
    usage,
  })
  assert.equal(comp.choices[0].message.reasoning_content, "thought")
  assert.equal(comp.choices[0].finish_reason, "stop")
})

test("classifyUpstreamError maps 429 (with reset), 401, 400, 529, and 503 properly", () => {
  const e429 = classifyUpstreamError({ message: "Rate limit exceeded, try again in 1m 30s", codexErrorInfo: "usageLimitExceeded" })
  assert.equal(e429.status, 429)
  assert.equal(e429.headers["Retry-After"], "90")
  assert.deepEqual(e429.code, { resets_in_seconds: 90 })

  const e529 = classifyUpstreamError({ message: "Our servers are currently overloaded", codexErrorInfo: { httpStatusCode: 529 } })
  assert.equal(e529.status, 529)
  assert.equal(e529.errorType, "overloaded_error")

  const e503 = classifyUpstreamError({ message: "service_unavailable", codexErrorInfo: { httpStatusCode: 503 } })
  assert.equal(e503.status, 503)
  assert.equal(e503.errorType, "service_unavailable")

  const e401 = classifyUpstreamError({ message: "Unauthorized sign-in revoked", codexErrorInfo: "unauthorized" })
  assert.equal(e401.status, 401)

  const e400 = classifyUpstreamError({ message: "context_length_exceeded", codexErrorInfo: "contextWindowExceeded" })
  assert.equal(e400.status, 400)
  assert.equal(e400.headers["x-should-retry"], "false")
  assert.deepEqual(e400.code, { code: "context_length_exceeded" })
})

test("readCodexModelsCacheMeta reads context_window from codex models_cache.json", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-tui-mc-"))
  try {
    fs.writeFileSync(
      path.join(dir, "models_cache.json"),
      JSON.stringify({
        models: [
          { slug: "gpt-6.2-sol", context_window: 500000 },
          { slug: "gpt-6.3-astra", context_window: 272000 },
        ],
      }),
    )
    const meta = readCodexModelsCacheMeta(dir)
    assert.equal(meta.get("gpt-6.2-sol")?.context, 500000)
    assert.equal(meta.get("gpt-6.3-astra")?.context, 272000)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("normalizeCallIds, stripTransientBlocks, sameTextUpToMasking, and tolerant prefix matching", () => {
  // 1. Call ID rotation + Magpie tool-result note normalization
  const a = [
    { role: "user", content: "read a.txt" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_aaa", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_aaa", content: "file content line 1\nline 2" },
    { role: "user", content: "[From the result of read (tool call call_aaa):]\nSee image" },
    { role: "assistant", content: "Done." },
  ]
  const b = [
    { role: "user", content: "read a.txt" },
    { role: "assistant", content: null, tool_calls: [{ id: "call_zzz", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_zzz", content: "[Superseded by a newer read of this file]" },
    { role: "user", content: "[From the result of read (tool call call_zzz):]\nSee image" },
    { role: "assistant", content: "Done." },
    { role: "user", content: "Next question" },
  ]
  const normA = normalizeCallIds(a)
  assert.equal(normA[1].tool_calls[0].id, "#0")
  assert.equal(normA[2].tool_call_id, "#0")
  assert.ok(normA[3].content.includes("(tool call #0)"))

  assert.equal(isTolerantPrefixMatch(buildMessageRows(a), buildMessageRows(b)), true)

  // 2. Transient <system-reminder> removed on next turn
  assert.equal(stripTransientBlocks("Fix bug\n<system-reminder>\nToday is Monday.\n</system-reminder>"), "Fix bug")
  const remStored = buildMessageRows([
    { role: "user", content: "Fix bug\n<system-reminder>\nToday is Monday.\n</system-reminder>" },
    { role: "assistant", content: "Fixed." },
  ])
  const remNext = buildMessageRows([
    { role: "user", content: "Fix bug" },
    { role: "assistant", content: "Fixed." },
    { role: "user", content: "Verify it" },
  ])
  assert.equal(isTolerantPrefixMatch(remStored, remNext), true)

  // 3. Magpie privacy redaction drift
  assert.equal(sameTextUpToMasking("Contact {{EMAIL_a1b2c3d4}} now", "Contact alice@example.com now"), true)
  assert.equal(sameTextUpToMasking("Contact {{EMAIL_a1b2c3d4}} now", "Contact {{EMAIL_deadbeef}} now"), true)
  assert.equal(sameTextUpToMasking("Contact {{EMAIL_a1b2c3d4}} now", "Different text"), false)
  const maskStored = buildMessageRows([
    { role: "user", content: "Email {{EMAIL_a1b2c3d4}} about deploy" },
    { role: "assistant", content: "Sent." },
  ])
  const maskNext = buildMessageRows([
    { role: "user", content: "Email alice@example.com about deploy" },
    { role: "assistant", content: "Sent." },
    { role: "user", content: "Thanks" },
  ])
  assert.equal(isTolerantPrefixMatch(maskStored, maskNext), true)

  // 4. Rejects real substantive edits in user or assistant messages
  const editedUser = buildMessageRows([
    { role: "user", content: "Fix a DIFFERENT bug" },
    { role: "assistant", content: "Fixed." },
    { role: "user", content: "Verify it" },
  ])
  assert.equal(isTolerantPrefixMatch(remStored, editedUser), false)

  const editedAsst = buildMessageRows([
    { role: "user", content: "Fix bug" },
    { role: "assistant", content: "Different reply." },
    { role: "user", content: "Verify it" },
  ])
  assert.equal(isTolerantPrefixMatch(remStored, editedAsst), false)
})

test("v0.1.6: bare mcp alias, remote image URL downgrade, detail=low sanitization, and new error classifications", () => {
  const spec = normalizeDynamicTools([
    { type: "function", function: { name: "mcp", description: "Generic MCP caller", parameters: { type: "object", properties: {} } } },
  ])
  assert.equal(spec.toUpstream.get("mcp"), "ext_mcp")
  assert.equal(spec.toClient.get("ext_mcp"), "mcp")

  // detail="low" -> "auto"; valid high/original/auto preserved; remote http(s) images downgraded to text
  assert.equal(sanitizeImageDetail("low"), "auto")
  assert.equal(sanitizeImageDetail("HIGH"), "high")
  assert.equal(sanitizeImageDetail("original"), "original")
  assert.equal(sanitizeImageDetail("unknown"), null)

  const turnInputs = messageToTurnInputs({
    role: "user",
    content: [
      { type: "text", text: "Compare" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "low" } },
      { type: "image_url", image_url: { url: "https://example.com/pic.png", detail: "high" } },
    ],
  })
  assert.deepEqual(turnInputs, [
    { type: "text", text: "Compare" },
    { type: "image", url: "data:image/png;base64,AAAA", detail: "auto" },
    { type: "text", text: "[image: https://example.com/pic.png]" },
  ])

  const injected = messagesToInjectItems([
    {
      role: "user",
      content: [
        { type: "text", text: "User remote" },
        { type: "image_url", image_url: { url: "https://example.com/u.png" } },
      ],
    },
    {
      role: "tool",
      tool_call_id: "c_remote_only",
      content: [
        { type: "text", text: "Tool remote" },
        { type: "image_url", image_url: { url: "http://example.com/t.png" } },
      ],
    },
  ])
  assert.deepEqual(injected[0].content, [
    { type: "input_text", text: "User remote" },
    { type: "input_text", text: "[image: https://example.com/u.png]" },
  ])
  assert.equal(injected[1].output, "Tool remote\n[image: http://example.com/t.png]")

  // Transient OAuth refresh failure -> 502 upstream_connection_error (not 401!)
  const refreshNet = classifyUpstreamError({
    message: "Failed to refresh token via https://auth.openai.com/oauth/token: 502 Bad Gateway",
  })
  assert.equal(refreshNet.status, 502)
  assert.equal(refreshNet.errorType, "upstream_connection_error")
  assert.equal(isTransientAuthRefreshFailure("Failed to refresh token: proxyconnect tcp: connection refused"), true)
  assert.equal(isTransientAuthRefreshFailure("Failed to refresh token: invalid_grant (502)"), false)

  // Permanent auth errors -> 401 with X-Magpie-Sign-In: expired
  const perm = classifyUpstreamError({
    message: "Your refresh token was already used (refresh_token_reused). Please log out and sign in again.",
  })
  assert.equal(perm.status, 401)
  assert.equal(perm.headers["X-Magpie-Sign-In"], "expired")
  assert.equal(isPermanentAuthFailure(perm.message), true)

  // Generic 401 without permanent marker does not force expired header inside classifyUpstreamError
  const generic401 = classifyUpstreamError({ message: "401 Unauthorized", codexErrorInfo: { httpStatusCode: 401 } })
  assert.equal(generic401.status, 401)
  assert.equal(generic401.headers["X-Magpie-Sign-In"], undefined)

  // codex-rs validation errors -> 400 with x-should-retry: false
  for (const msg of [
    "input exceeds the maximum length of 1048576 characters",
    "remote image URLs are not supported",
    "dynamic tool namespace 'mcp' is reserved",
    "singleton null input schema is not supported",
  ]) {
    const e = classifyUpstreamError({ message: msg })
    assert.equal(e.status, 400, msg)
    assert.equal(e.headers["x-should-retry"], "false", msg)
  }
})

test("v0.1.6: isEphemeralSideCall detects side calls accurately without false positives", () => {
  const baseChat = [
    { role: "user", content: "Fix the retry bug" },
    { role: "assistant", content: "Fixed in pool.mjs." },
  ]
  assert.equal(
    isEphemeralSideCall({ convo: [...baseChat, { role: "user", content: "Predict the user's next message." }] }),
    true,
  )
  assert.equal(
    isEphemeralSideCall({
      convo: [
        ...baseChat,
        {
          role: "user",
          content:
            "Do not call any tools and do not continue the task. Write the message the user is most likely to send you next. Reply NO_PREDICTION only if done.",
        },
      ],
    }),
    true,
  )
  assert.equal(
    isEphemeralSideCall({
      convo: [...baseChat, { role: "user", content: "<title-request>\nSession UI request, not from the user.\nName this chat." }],
    }),
    true,
  )
  assert.equal(
    isEphemeralSideCall({
      convo: [...baseChat, { role: "user", content: "Describe your most recent action in 3-5 words. Do not use tools." }],
    }),
    true,
  )
  assert.equal(
    isEphemeralSideCall({
      convo: [...baseChat, { role: "user", content: "You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff." }],
    }),
    true,
  )
  assert.equal(
    isEphemeralSideCall({
      convo: [...baseChat, { role: "user", content: "Give a suggestion" }],
      outputSchema: { type: "object", properties: { suggestion: { type: ["string", "null"] } } },
    }),
    true,
  )
  assert.equal(
    isEphemeralSideCall({
      convo: [{ role: "user", content: "hello" }],
      clientMetadata: { thread_source: "thread_sample" },
    }),
    true,
  )
  assert.equal(
    isEphemeralSideCall({
      developerInstructions: "You are a title function for a coding agent.\nOutput 3 words.",
      convo: [{ role: "user", content: "Fix bug" }],
    }),
    true,
  )

  // Non-side calls must NOT match
  assert.equal(
    isEphemeralSideCall({
      developerInstructions: "You are omp coding assistant.",
      convo: [...baseChat, { role: "user", content: "Now run the unit tests please." }],
    }),
    false,
  )
  assert.equal(
    isEphemeralSideCall({
      convo: [...baseChat, { role: "user", content: "Return structured result" }],
      outputSchema: { type: "object", properties: { answer: { type: "string" }, confidence: { type: "number" } } },
    }),
    false,
  )
})

test("v0.1.6: Hermes removed-image matching and CLEARED_SHARE 25% cap in isTolerantPrefixMatch", () => {
  // 1. Hermes removed screenshot line & flat placeholder match stored multimodal tool row
  const storedImg = buildMessageRows([
    { role: "user", content: "Inspect screenshot" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "screenshot", arguments: "{}" } }] },
    {
      role: "tool",
      tool_call_id: "c1",
      content: [
        { type: "text", text: "Captured 1280x720" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    },
    { role: "assistant", content: "Looks good." },
  ])
  const incomingLineRemoved = buildMessageRows([
    { role: "user", content: "Inspect screenshot" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "screenshot", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "Captured 1280x720\n[screenshot removed to save context]" },
    { role: "assistant", content: "Looks good." },
    { role: "user", content: "Next step" },
  ])
  assert.equal(isTolerantPrefixMatch(storedImg, incomingLineRemoved), true)

  const incomingFlatRemoved = buildMessageRows([
    { role: "user", content: "Inspect screenshot" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "screenshot", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "[screenshot removed] image omitted to save tokens" },
    { role: "assistant", content: "Looks good." },
    { role: "user", content: "Next step" },
  ])
  assert.equal(isTolerantPrefixMatch(storedImg, incomingFlatRemoved), true)

  // 2. CLEARED_SHARE 25% cap: clearing >32KiB and >25% of incoming prompt breaks carry to free context
  const hugeTool = "x".repeat(60_000)
  const storedHuge = buildMessageRows([
    { role: "user", content: "Read huge.log" },
    { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c2", content: hugeTool },
    { role: "assistant", content: "Done." },
  ])
  const incomingCleared = buildMessageRows([
    { role: "user", content: "Read huge.log" },
    { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c2", content: "[Superseded by a newer read of this file]" },
    { role: "assistant", content: "Done." },
    { role: "user", content: "Continue" },
  ])
  assert.equal(isClearedShareExceeded(storedHuge, incomingCleared), true)
  assert.equal(isTolerantPrefixMatch(storedHuge, incomingCleared), false)
  // When remaining prompt is large enough (>240KiB) so 60KiB cleared is <= 25%, carry still holds
  assert.equal(isTolerantPrefixMatch(storedHuge, incomingCleared, { extraChatChars: 300_000 }), true)
})
