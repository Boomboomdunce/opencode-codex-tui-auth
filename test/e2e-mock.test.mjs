import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { spawn } from "node:child_process"
import { findSupportedCodex, isVersionSupported } from "../lib/codex-bin.mjs"
import { AccountPool, AccountRuntime } from "../lib/pool.mjs"

const found = findSupportedCodex()
const hasCodex = Boolean(found.bin && found.version && isVersionSupported(found.version))

function decodeBody(req, rawBuf) {
  const enc = String(req.headers["content-encoding"] || "").toLowerCase()
  if (enc === "zstd") {
    const out = execFileSync("zstd", ["-d"], { input: rawBuf })
    return JSON.parse(out.toString("utf8"))
  }
  return JSON.parse(rawBuf.toString("utf8"))
}

function writeSse(res, events) {
  res.writeHead(200, { "Content-Type": "text/event-stream" })
  for (const [ev, data] of events) {
    res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`)
  }
  res.end()
}

async function readSse(response) {
  const text = await response.text()
  const chunks = []
  for (const block of text.split(/\n\n+/)) {
    const line = block
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.startsWith("data: "))
    if (!line) continue
    const data = line.slice(6)
    if (data === "[DONE]") continue
    chunks.push(JSON.parse(data))
  }
  return chunks
}

function startMockUpstream(handler) {
  return new Promise((resolve) => {
    const captured = []
    const srv = http.createServer((req, res) => {
      const parts = []
      req.on("data", (c) => parts.push(c))
      req.on("end", () => {
        const buf = Buffer.concat(parts)
        let body = null
        try {
          body = decodeBody(req, buf)
        } catch {
          body = buf.toString("utf8")
        }
        const entry = { path: req.url, headers: req.headers, body }
        captured.push(entry)
        handler(entry, res, captured.length)
      })
    })
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      resolve({
        port: addr.port,
        captured,
        close: () => new Promise((r) => srv.close(() => r())),
      })
    })
  })
}

function makeTempHome(port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-tui-e2e-"))
  fs.writeFileSync(
    path.join(dir, "config.toml"),
    [
      'model_provider = "mock"',
      'model = "gpt-6.3-astra"',
      "",
      "[model_providers.mock]",
      'name = "Mock"',
      `base_url = "http://127.0.0.1:${port}/v1"`,
      'wire_api = "responses"',
      "requires_openai_auth = false",
      "",
    ].join("\n"),
    { mode: 0o600 },
  )
  return dir
}

function cleanEnv() {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (k.toUpperCase().endsWith("_PROXY") || k.toUpperCase().startsWith("MAGPIE_")) continue
    env[k] = v
  }
  env.NO_PROXY = "127.0.0.1,localhost"
  return env
}

test("E2E: streaming text + reasoning + parallel dynamic tools (including reserved `exec`) + live continuation", { skip: !hasCodex }, async () => {
  const mock = await startMockUpstream((_req, res, n) => {
    if (n === 1) {
      // Step 1: reasoning + 2 parallel tool calls (read_file + aliased ext_exec)
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: "resp_1", status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "rs_1", type: "reasoning", summary: [] } }],
        ["response.reasoning_summary_part.added", { type: "response.reasoning_summary_part.added", item_id: "rs_1", output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } }],
        ["response.reasoning_summary_text.delta", { type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index: 0, summary_index: 0, delta: "Need file and shell." }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "Need file and shell." }] } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 1, item: { id: "fc_1", type: "function_call", call_id: "call_read", name: "read_file", arguments: '{"path":"a.txt"}' } }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 1, item: { id: "fc_1", type: "function_call", call_id: "call_read", name: "read_file", arguments: '{"path":"a.txt"}' } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 2, item: { id: "fc_2", type: "function_call", call_id: "call_exec", name: "ext_exec", arguments: '{"cmd":"uname"}' } }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 2, item: { id: "fc_2", type: "function_call", call_id: "call_exec", name: "ext_exec", arguments: '{"cmd":"uname"}' } }],
        ["response.completed", { type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 20 }, output_tokens: 30, output_tokens_details: { reasoning_tokens: 10 }, total_tokens: 130 } } }],
      ])
    } else if (n === 2) {
      // Step 2: resumed parked turn -> final text
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: "resp_2", status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", content: [] } }],
        ["response.output_text.delta", { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "Done: " }],
        ["response.output_text.delta", { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "hello on Linux." }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: "Done: hello on Linux." }] } }],
        ["response.completed", { type: "response.completed", response: { id: "resp_2", status: "completed", usage: { input_tokens: 150, input_tokens_details: { cached_tokens: 90 }, output_tokens: 12, total_tokens: 162 } } }],
      ])
    } else {
      // Step 3: live continuation on same thread!
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: "resp_3", status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "msg_2", type: "message", role: "assistant", content: [] } }],
        ["response.output_text.delta", { type: "response.output_text.delta", item_id: "msg_2", output_index: 0, content_index: 0, delta: "Continued on live thread!" }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "msg_2", type: "message", role: "assistant", content: [{ type: "output_text", text: "Continued on live thread!" }] } }],
        ["response.completed", { type: "response.completed", response: { id: "resp_3", status: "completed", usage: { input_tokens: 170, input_tokens_details: { cached_tokens: 140 }, output_tokens: 8, total_tokens: 178 } } }],
      ])
    }
  })

  const home = makeTempHome(mock.port)
  const runtime = new AccountRuntime({ home, bin: found.bin, env: cleanEnv() })

  const tools = [
    { type: "function", function: { name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
    { type: "function", function: { name: "exec", description: "Run shell command", parameters: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] } } },
  ]

  try {
    // Request 1: streaming with tools -> returns reasoning + 2 parallel tool calls and parks turn
    const res1 = await runtime.handleChatCompletion(
      {
        model: "codex-tui/gpt-6.3-astra",
        stream: true,
        reasoning_effort: "high",
        tools,
        messages: [
          { role: "system", content: "You are omp assistant." },
          { role: "user", content: "Inspect a.txt and uname" },
        ],
      },
      { sessionKey: "sess-e2e-1" },
    )
    assert.equal(res1.status, 200)
    const chunks1 = await readSse(res1)
    const reasoning1 = chunks1.map((c) => c.choices?.[0]?.delta?.reasoning_content || "").join("")
    assert.equal(reasoning1, "Need file and shell.")

    const toolCalls1 = chunks1.flatMap((c) => c.choices?.[0]?.delta?.tool_calls || [])
    assert.equal(toolCalls1.length, 2)
    assert.equal(toolCalls1[0].id, "call_read")
    assert.equal(toolCalls1[0].function.name, "read_file")
    assert.equal(toolCalls1[1].id, "call_exec")
    // Verify reserved tool name `exec` was transparently restored back from `ext_exec`!
    assert.equal(toolCalls1[1].function.name, "exec")
    assert.equal(chunks1.at(-1).choices[0].finish_reason, "tool_calls")
    assert.equal(chunks1.at(-1).usage.prompt_tokens_details.cached_tokens, 20)
    assert.equal(runtime.parkedTurns.size, 1)

    // Verify upstream Req 1 had ONLY our 2 dynamic tools (zero built-in Codex tools!)
    const upTools = mock.captured[0].body.input[0].tools[0].tools.map((t) => t.name)
    assert.deepEqual(upTools, ["read_file", "ext_exec"])
    // Verify client system prompt was NOT duplicated in responses-lite input[]
    const sysMatches = mock.captured[0].body.input.filter(
      (it) => it.type === "message" && it.role === "developer" && JSON.stringify(it).includes("You are omp assistant."),
    )
    assert.equal(sysMatches.length, 1, "system prompt must appear exactly once upstream")

    // Request 2: return both tool results -> resumes parked turn on SAME thread!
    const historyAfterTools = [
      { role: "system", content: "You are omp assistant." },
      { role: "user", content: "Inspect a.txt and uname" },
      {
        role: "assistant",
        content: null,
        tool_calls: toolCalls1.map(({ id, type, function: fn }) => ({ id, type, function: fn })),
      },
      { role: "tool", tool_call_id: "call_read", content: "hello" },
      { role: "tool", tool_call_id: "call_exec", content: "Linux" },
    ]
    const res2 = await runtime.handleChatCompletion(
      {
        model: "codex-tui/gpt-6.3-astra",
        stream: true,
        reasoning_effort: "high",
        tools,
        messages: historyAfterTools,
      },
      { sessionKey: "sess-e2e-1" },
    )
    assert.equal(res2.status, 200)
    const chunks2 = await readSse(res2)
    const text2 = chunks2.map((c) => c.choices?.[0]?.delta?.content || "").join("")
    assert.equal(text2, "Done: hello on Linux.")
    assert.equal(chunks2.at(-1).choices[0].finish_reason, "stop")
    assert.equal(runtime.parkedTurns.size, 0)
    assert.equal(runtime.threads.size, 1)
    assert.equal(mock.captured[0].body.prompt_cache_key, mock.captured[1].body.prompt_cache_key)

    // Request 3: next user turn -> continues live thread directly (same prompt_cache_key / threadId!)
    const res3 = await runtime.handleChatCompletion(
      {
        model: "codex-tui/gpt-6.3-astra",
        stream: false,
        tools,
        messages: [
          ...historyAfterTools,
          { role: "assistant", content: "Done: hello on Linux." },
          { role: "user", content: "Follow up question" },
        ],
      },
      { sessionKey: "sess-e2e-1" },
    )
    assert.equal(res3.status, 200)
    const json3 = await res3.json()
    assert.equal(json3.choices[0].message.content, "Continued on live thread!")
    assert.equal(mock.captured[2].body.prompt_cache_key, mock.captured[0].body.prompt_cache_key)
    assert.equal(runtime.threads.size, 1)
  } finally {
    await runtime.close()
    await mock.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("E2E: cold-start history replay with thread/inject_items + zero-tool plain chat + AbortSignal", { skip: !hasCodex }, async () => {
  const mock = await startMockUpstream((req, res, n) => {
    if (n === 1) {
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: "r1", status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "m1", type: "message", role: "assistant", content: [] } }],
        ["response.output_text.delta", { type: "response.output_text.delta", item_id: "m1", output_index: 0, content_index: 0, delta: "Plain OK" }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "m1", type: "message", role: "assistant", content: [{ type: "output_text", text: "Plain OK" }] } }],
        ["response.completed", { type: "response.completed", response: { id: "r1", status: "completed", usage: { input_tokens: 40, output_tokens: 5, total_tokens: 45 } } }],
      ])
    } else if (n === 2) {
      // Hold open so AbortSignal interrupts cleanly
      res.writeHead(200, { "Content-Type": "text/event-stream" })
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r2", status: "in_progress" } })}\n\n`)
      const t = setTimeout(() => {
        try { res.end() } catch {}
      }, 5000)
      req.headers && res.on("close", () => clearTimeout(t))
    } else {
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: "r3", status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "m3", type: "message", role: "assistant", content: [] } }],
        ["response.output_text.delta", { type: "response.output_text.delta", item_id: "m3", output_index: 0, content_index: 0, delta: "Recovered after abort" }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "m3", type: "message", role: "assistant", content: [{ type: "output_text", text: "Recovered after abort" }] } }],
        ["response.completed", { type: "response.completed", response: { id: "r3", status: "completed", usage: { input_tokens: 30, output_tokens: 6, total_tokens: 36 } } }],
      ])
    }
  })

  const home = makeTempHome(mock.port)
  const runtime = new AccountRuntime({ home, bin: found.bin, env: cleanEnv() })

  try {
    // 1. Cold-start multi-turn replay with ZERO tools (isolatedDynamicTools + dynamicTools: [])
    const res1 = await runtime.handleChatCompletion({
      model: "gpt-6.3-astra",
      stream: false,
      messages: [
        { role: "system", content: "You are pi." },
        { role: "user", content: "First question" },
        { role: "assistant", content: "First answer" },
        { role: "user", content: "Second question" },
      ],
    })
    assert.equal(res1.status, 200)
    const j1 = await res1.json()
    assert.equal(j1.choices[0].message.content, "Plain OK")
    // Verify injected history appeared in upstream request
    const inputTexts = JSON.stringify(mock.captured[0].body.input)
    assert.ok(inputTexts.includes("First question"))
    assert.ok(inputTexts.includes("First answer"))
    assert.ok(inputTexts.includes("Second question"))

    // 2. Abort mid-turn -> daemon stays alive and handles next request!
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 250)
    await assert.rejects(
      () =>
        runtime.handleChatCompletion(
          {
            model: "gpt-6.3-astra",
            stream: false,
            messages: [{ role: "user", content: "Slow turn" }],
          },
          { signal: ac.signal },
        ),
      (err) => err.status === 499,
    )

    // 3. Subsequent request succeeds on same daemon
    const res3 = await runtime.handleChatCompletion({
      model: "gpt-6.3-astra",
      stream: false,
      messages: [{ role: "user", content: "After abort" }],
    })
    assert.equal(res3.status, 200)
    const j3 = await res3.json()
    assert.equal(j3.choices[0].message.content, "Recovered after abort")
  } finally {
    await runtime.close()
    await mock.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("E2E: fast upstream 429 and 400 before first delta reject with proper HTTP status codes", { skip: !hasCodex }, async () => {
  let mode = 429
  const mock = await startMockUpstream((_req, res) => {
    if (mode === 429) {
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "45" })
      res.end(JSON.stringify({ error: { message: "Rate limit exceeded, try again in 45s", type: "rate_limit_error" } }))
    } else {
      res.writeHead(400, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ error: { message: "Invalid request payload", type: "invalid_request_error" } }))
    }
  })

  const home = makeTempHome(mock.port)
  fs.appendFileSync(path.join(home, "config.toml"), "\n[analytics]\nenabled = false\n")
  const runtime = new AccountRuntime({ home, bin: found.bin, env: cleanEnv() })

  try {
    mode = 429
    await assert.rejects(
      () =>
        runtime.handleChatCompletion({
          model: "gpt-6.3-astra",
          stream: true,
          messages: [{ role: "user", content: "Trigger 429" }],
        }),
      (err) => err.status === 429 && err.errorType === "rate_limit_error",
    )

    mode = 400
    await assert.rejects(
      () =>
        runtime.handleChatCompletion({
          model: "gpt-6.3-astra",
          stream: true,
          messages: [{ role: "user", content: "Trigger 400" }],
        }),
      (err) => err.status === 400 && err.errorType === "invalid_request_error",
    )
  } finally {
    await runtime.close()
    await mock.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("E2E: parked tool turn with trailing user image/reminder uses turn/steer (preserves prompt_cache_key) and tool_choice=none strips tools", { skip: !hasCodex }, async () => {
  const mock = await startMockUpstream((_req, res, n) => {
    if (n === 1) {
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: "r_s1", status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "fc_s1", type: "function_call", call_id: "call_img_read", name: "read", arguments: '{"path":"swatch.png"}' } }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "fc_s1", type: "function_call", call_id: "call_img_read", name: "read", arguments: '{"path":"swatch.png"}' } }],
        ["response.completed", { type: "response.completed", response: { id: "r_s1", status: "completed", usage: { input_tokens: 100, output_tokens: 15, total_tokens: 115 } } }],
      ])
    } else if (n === 2) {
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: "r_s2", status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "m_s2", type: "message", role: "assistant", content: [] } }],
        ["response.output_text.delta", { type: "response.output_text.delta", item_id: "m_s2", output_index: 0, content_index: 0, delta: "Steered Green OK" }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "m_s2", type: "message", role: "assistant", content: [{ type: "output_text", text: "Steered Green OK" }] } }],
        ["response.completed", { type: "response.completed", response: { id: "r_s2", status: "completed", usage: { input_tokens: 140, input_tokens_details: { cached_tokens: 100 }, output_tokens: 8, total_tokens: 148 } } }],
      ])
    } else {
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: "r_s3", status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "m_s3", type: "message", role: "assistant", content: [] } }],
        ["response.output_text.delta", { type: "response.output_text.delta", item_id: "m_s3", output_index: 0, content_index: 0, delta: "No tools sent" }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "m_s3", type: "message", role: "assistant", content: [{ type: "output_text", text: "No tools sent" }] } }],
        ["response.completed", { type: "response.completed", response: { id: "r_s3", status: "completed", usage: { input_tokens: 40, output_tokens: 5, total_tokens: 45 } } }],
      ])
    }
  })

  const home = makeTempHome(mock.port)
  const runtime = new AccountRuntime({ home, bin: found.bin, env: cleanEnv() })
  const tools = [
    {
      type: "function",
      function: { name: "read", description: "Read file or image", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
    },
  ]

  try {
    const r1 = await runtime.handleChatCompletion(
      {
        model: "gpt-6.3-astra",
        stream: false,
        tools,
        messages: [
          { role: "system", content: "You are omp." },
          { role: "user", content: "Read swatch.png" },
        ],
      },
      { sessionKey: "sess-steer" },
    )
    const j1 = await r1.json()
    assert.equal(j1.choices[0].finish_reason, "tool_calls")
    assert.equal(runtime.parkedTurns.size, 1)

    // Turn 2: omp-style role:tool placeholder followed by role:user image attachment + reminder
    const r2 = await runtime.handleChatCompletion(
      {
        model: "gpt-6.3-astra",
        stream: false,
        tools,
        messages: [
          { role: "system", content: "You are omp." },
          { role: "user", content: "Read swatch.png" },
          j1.choices[0].message,
          { role: "tool", tool_call_id: "call_img_read", content: "Read image swatch.png" },
          {
            role: "user",
            content: [
              { type: "text", text: "<system-reminder>Describe the color.</system-reminder>" },
              { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
            ],
          },
        ],
      },
      { sessionKey: "sess-steer" },
    )
    const j2 = await r2.json()
    assert.equal(j2.choices[0].message.content, "Steered Green OK")
    assert.equal(runtime.parkedTurns.size, 0)
    // Crucial: turn/steer resumed the EXACT SAME thread and prompt_cache_key!
    assert.equal(mock.captured[0].body.prompt_cache_key, mock.captured[1].body.prompt_cache_key)
    const req2Inputs = mock.captured[1].body.input
    const fcoIdx = req2Inputs.findIndex((it) => it.type === "function_call_output" && it.call_id === "call_img_read")
    const steerIdx = req2Inputs.findIndex((it) => it.type === "message" && it.role === "user" && JSON.stringify(it).includes("Describe the color"))
    assert.ok(fcoIdx >= 0, "Expected function_call_output in req2")
    assert.ok(steerIdx > fcoIdx, "Expected steered user image/reminder AFTER function_call_output")

    // Turn 3: tool_choice="none" strips dynamicTools completely upstream
    const r3 = await runtime.handleChatCompletion({
      model: "gpt-6.3-astra",
      stream: false,
      tools,
      tool_choice: "none",
      messages: [{ role: "user", content: "Summarize without tools" }],
    })
    const j3 = await r3.json()
    assert.equal(j3.choices[0].message.content, "No tools sent")
    const hasAdditionalTools = (mock.captured[2].body.input || []).some((it) => it.type === "additional_tools")
    assert.equal(hasAdditionalTools, false, "tool_choice=none must not register dynamic tools")
    assert.equal(mock.captured[2].body.tools, undefined)
  } finally {
    await runtime.close()
    await mock.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("E2E: mcp__* reserved prefix tools (e.g. mcp__cua_repl__js) and >128-char names alias & round-trip cleanly", { skip: !hasCodex }, async () => {
  const mock = await startMockUpstream((_req, res, n) => {
    if (n === 1) {
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: "r_m1", status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "fc_m1", type: "function_call", call_id: "call_mcp_1", name: "ext_mcp__cua_repl__js", arguments: '{"code":"1+1"}' } }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "fc_m1", type: "function_call", call_id: "call_mcp_1", name: "ext_mcp__cua_repl__js", arguments: '{"code":"1+1"}' } }],
        ["response.completed", { type: "response.completed", response: { id: "r_m1", status: "completed", usage: { input_tokens: 60, output_tokens: 12, total_tokens: 72 } } }],
      ])
    } else {
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: "r_m2", status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "m_m2", type: "message", role: "assistant", content: [] } }],
        ["response.output_text.delta", { type: "response.output_text.delta", item_id: "m_m2", output_index: 0, content_index: 0, delta: "Result is 2" }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "m_m2", type: "message", role: "assistant", content: [{ type: "output_text", text: "Result is 2" }] } }],
        ["response.completed", { type: "response.completed", response: { id: "r_m2", status: "completed", usage: { input_tokens: 80, output_tokens: 5, total_tokens: 85 } } }],
      ])
    }
  })

  const home = makeTempHome(mock.port)
  const runtime = new AccountRuntime({ home, bin: found.bin, env: cleanEnv() })
  const longName = `mcp__server_${"z".repeat(130)}`
  const tools = [
    { type: "function", function: { name: "mcp__cua_repl__js", description: "Run JS", parameters: { type: "object", properties: { code: { type: "string" } } } } },
    { type: "function", function: { name: "exec_command", description: "Exec", parameters: { type: "object", properties: { cmd: { type: "string" } } } } },
    { type: "function", function: { name: longName, description: "Long MCP tool", parameters: { type: "object", properties: {} } } },
  ]

  try {
    const r1 = await runtime.handleChatCompletion(
      {
        model: "gpt-6.3-astra",
        stream: false,
        tools,
        messages: [{ role: "user", content: "Run 1+1 in mcp__cua_repl__js" }],
      },
      { sessionKey: "sess-mcp" },
    )
    const j1 = await r1.json()
    assert.equal(r1.status, 200)
    assert.equal(j1.choices[0].finish_reason, "tool_calls")
    // Client sees original un-aliased MCP tool name!
    assert.equal(j1.choices[0].message.tool_calls[0].function.name, "mcp__cua_repl__js")

    const r2 = await runtime.handleChatCompletion(
      {
        model: "gpt-6.3-astra",
        stream: false,
        tools,
        messages: [
          { role: "user", content: "Run 1+1 in mcp__cua_repl__js" },
          j1.choices[0].message,
          { role: "tool", tool_call_id: "call_mcp_1", content: "2" },
        ],
      },
      { sessionKey: "sess-mcp" },
    )
    const j2 = await r2.json()
    assert.equal(r2.status, 200)
    assert.equal(j2.choices[0].message.content, "Result is 2")
    assert.equal(mock.captured[0].body.prompt_cache_key, mock.captured[1].body.prompt_cache_key)
  } finally {
    await runtime.close()
    await mock.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("E2E: delayed parallel tool calls (>200ms apart) wait for rawResponse/completed with exact distinct usage per turn", { skip: !hasCodex }, async () => {
  const mock = await startMockUpstream((_req, res, n) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    if (n === 1) {
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r_d1", status: "in_progress" } })}\n\n`)
      res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "fc_a", type: "function_call", call_id: "call_delay_a", name: "tool_a", arguments: '{"k":"a"}' } })}\n\n`)
      res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "fc_a", type: "function_call", call_id: "call_delay_a", name: "tool_a", arguments: '{"k":"a"}' } })}\n\n`)
      setTimeout(() => {
        res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 1, item: { id: "fc_b", type: "function_call", call_id: "call_delay_b", name: "tool_b", arguments: '{"k":"b"}' } })}\n\n`)
        res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 1, item: { id: "fc_b", type: "function_call", call_id: "call_delay_b", name: "tool_b", arguments: '{"k":"b"}' } })}\n\n`)
      }, 200)
      setTimeout(() => {
        res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "r_d1", status: "completed", usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 200 }, output_tokens: 55, total_tokens: 1055 } } })}\n\n`)
        res.end()
      }, 360)
    } else if (n === 2) {
      // Second consecutive tool-call step with delayed response.completed (>220ms after function_call)
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r_d2", status: "in_progress" } })}\n\n`)
      res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "fc_c", type: "function_call", call_id: "call_delay_c", name: "tool_a", arguments: '{"k":"c"}' } })}\n\n`)
      res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "fc_c", type: "function_call", call_id: "call_delay_c", name: "tool_a", arguments: '{"k":"c"}' } })}\n\n`)
      setTimeout(() => {
        res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "r_d2", status: "completed", usage: { input_tokens: 1400, input_tokens_details: { cached_tokens: 950 }, output_tokens: 77, total_tokens: 1477 } } })}\n\n`)
        res.end()
      }, 250)
    } else {
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r_d3", status: "in_progress" } })}\n\n`)
      res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "m_d3", type: "message", role: "assistant", content: [] } })}\n\n`)
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "m_d3", output_index: 0, content_index: 0, delta: "All 3 tool calls done" })}\n\n`)
      res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "m_d3", type: "message", role: "assistant", content: [{ type: "output_text", text: "All 3 tool calls done" }] } })}\n\n`)
      res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "r_d3", status: "completed", usage: { input_tokens: 1600, input_tokens_details: { cached_tokens: 1350 }, output_tokens: 12, total_tokens: 1612 } } })}\n\n`)
      res.end()
    }
  })

  const home = makeTempHome(mock.port)
  const runtime = new AccountRuntime({ home, bin: found.bin, env: cleanEnv() })
  const tools = [
    { type: "function", function: { name: "tool_a", description: "A", parameters: { type: "object", properties: { k: { type: "string" } } } } },
    { type: "function", function: { name: "tool_b", description: "B", parameters: { type: "object", properties: { k: { type: "string" } } } } },
  ]

  try {
    // Turn 1: must wait for BOTH delayed parallel tool calls AND exact Turn 1 usage
    const r1 = await runtime.handleChatCompletion(
      { model: "gpt-6.3-astra", stream: false, tools, messages: [{ role: "user", content: "Run A and B" }] },
      { sessionKey: "sess-delay" },
    )
    const j1 = await r1.json()
    assert.equal(j1.choices[0].finish_reason, "tool_calls")
    assert.equal(j1.choices[0].message.tool_calls.length, 2)
    assert.deepEqual(
      j1.choices[0].message.tool_calls.map((t) => t.id),
      ["call_delay_a", "call_delay_b"],
    )
    assert.equal(j1.usage.prompt_tokens, 1000)
    assert.equal(j1.usage.completion_tokens, 55)
    assert.equal(j1.usage.prompt_tokens_details.cached_tokens, 200)

    // Turn 2: consecutive tool_calls must report Turn 2 usage (1400/77/950), NEVER stale Turn 1 usage!
    const h2 = [
      { role: "user", content: "Run A and B" },
      j1.choices[0].message,
      { role: "tool", tool_call_id: "call_delay_a", content: "resA" },
      { role: "tool", tool_call_id: "call_delay_b", content: "resB" },
    ]
    const r2 = await runtime.handleChatCompletion(
      { model: "gpt-6.3-astra", stream: false, tools, messages: h2 },
      { sessionKey: "sess-delay" },
    )
    const j2 = await r2.json()
    assert.equal(j2.choices[0].finish_reason, "tool_calls")
    assert.equal(j2.choices[0].message.tool_calls[0].id, "call_delay_c")
    assert.equal(j2.usage.prompt_tokens, 1400)
    assert.equal(j2.usage.completion_tokens, 77)
    assert.equal(j2.usage.prompt_tokens_details.cached_tokens, 950)

    // Turn 3: final answer
    const r3 = await runtime.handleChatCompletion(
      {
        model: "gpt-6.3-astra",
        stream: false,
        tools,
        messages: [...h2, j2.choices[0].message, { role: "tool", tool_call_id: "call_delay_c", content: "resC" }],
      },
      { sessionKey: "sess-delay" },
    )
    const j3 = await r3.json()
    assert.equal(j3.choices[0].message.content, "All 3 tool calls done")
    assert.equal(mock.captured[0].body.prompt_cache_key, mock.captured[2].body.prompt_cache_key)
  } finally {
    await runtime.close()
    await mock.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("E2E: tool-less side-call preserves parked turn, aliased tool_choice uses upstream name, threads unload via unsubscribe, and idle daemon exits", { skip: !hasCodex }, async () => {
  const mock = await startMockUpstream((_req, res, n) => {
    if (n === 1) {
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: "r_p1", status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "fc_p1", type: "function_call", call_id: "call_park_1", name: "ext_mcp__cua_repl__js", arguments: '{"code":"42"}' } }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "fc_p1", type: "function_call", call_id: "call_park_1", name: "ext_mcp__cua_repl__js", arguments: '{"code":"42"}' } }],
        ["response.completed", { type: "response.completed", response: { id: "r_p1", status: "completed", usage: { input_tokens: 70, output_tokens: 10, total_tokens: 80 } } }],
      ])
    } else if (n === 2) {
      // Side-call (e.g. thread_title with same sessionKey, zero tools)
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: "r_side", status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "m_side", type: "message", role: "assistant", content: [] } }],
        ["response.output_text.delta", { type: "response.output_text.delta", item_id: "m_side", output_index: 0, content_index: 0, delta: "Title: Calc" }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "m_side", type: "message", role: "assistant", content: [{ type: "output_text", text: "Title: Calc" }] } }],
        ["response.completed", { type: "response.completed", response: { id: "r_side", status: "completed", usage: { input_tokens: 20, output_tokens: 3, total_tokens: 23 } } }],
      ])
    } else {
      // Main parked turn resumes cleanly on same prompt_cache_key!
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: "r_p2", status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "m_p2", type: "message", role: "assistant", content: [] } }],
        ["response.output_text.delta", { type: "response.output_text.delta", item_id: "m_p2", output_index: 0, content_index: 0, delta: "Main resumed: 42" }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "m_p2", type: "message", role: "assistant", content: [{ type: "output_text", text: "Main resumed: 42" }] } }],
        ["response.completed", { type: "response.completed", response: { id: "r_p2", status: "completed", usage: { input_tokens: 90, input_tokens_details: { cached_tokens: 70 }, output_tokens: 6, total_tokens: 96 } } }],
      ])
    }
  })

  const home = makeTempHome(mock.port)
  const runtime = new AccountRuntime({ home, bin: found.bin, env: cleanEnv() })
  const tools = [
    { type: "function", function: { name: "mcp__cua_repl__js", description: "Run JS", parameters: { type: "object", properties: { code: { type: "string" } } } } },
  ]

  try {
    // 1. Main turn with forced aliased tool_choice parks cleanly
    const r1 = await runtime.handleChatCompletion(
      {
        model: "gpt-6.3-astra",
        stream: false,
        tools,
        tool_choice: { type: "function", function: { name: "mcp__cua_repl__js" } },
        messages: [{ role: "user", content: "Compute 42" }],
      },
      { sessionKey: "sess-side" },
    )
    const j1 = await r1.json()
    assert.equal(j1.choices[0].message.tool_calls[0].function.name, "mcp__cua_repl__js")
    // Verify developer instructions referenced the UPSTREAM aliased tool name
    assert.ok(JSON.stringify(mock.captured[0].body.input).includes("ext_mcp__cua_repl__js"))
    assert.equal(runtime.parkedTurns.size, 1)

    // 2. Tool-less side-call on the SAME sessionKey must NOT abort the parked turn
    const rSide = await runtime.handleChatCompletion(
      {
        model: "gpt-6.3-astra",
        stream: false,
        messages: [{ role: "user", content: "Generate a short title" }],
      },
      { sessionKey: "sess-side" },
    )
    const jSide = await rSide.json()
    assert.equal(jSide.choices[0].message.content, "Title: Calc")
    assert.equal(runtime.parkedTurns.size, 1, "tool-less side-call must not kill parked turn")

    // 3. Main turn resumes its parked turn on the exact same prompt_cache_key
    const r2 = await runtime.handleChatCompletion(
      {
        model: "gpt-6.3-astra",
        stream: false,
        tools,
        tool_choice: { type: "function", function: { name: "mcp__cua_repl__js" } },
        messages: [
          { role: "user", content: "Compute 42" },
          j1.choices[0].message,
          { role: "tool", tool_call_id: "call_park_1", content: "42" },
        ],
      },
      { sessionKey: "sess-side" },
    )
    const j2 = await r2.json()
    assert.equal(j2.choices[0].message.content, "Main resumed: 42")
    assert.equal(mock.captured[0].body.prompt_cache_key, mock.captured[2].body.prompt_cache_key)

    // 4. Verify thread unloading via _releaseThread actually unloads from codex app-server (delay=0)
    const loadedBefore = await runtime.rpc.request("thread/loaded/list", {})
    assert.ok(loadedBefore.data.length >= 2)
    for (const tid of [...runtime.threads.keys()]) {
      runtime._releaseThread(tid)
    }
    await new Promise((r) => setTimeout(r, 150))
    const loadedAfter = await runtime.rpc.request("thread/loaded/list", {})
    assert.deepEqual(loadedAfter.data, [], "all released threads must be unloaded from codex app-server")

    // 5. Verify ensureStarted({ idleMs }) arms idleTimer and closes unused daemon automatically
    await runtime.ensureStarted({ idleMs: 120 })
    assert.equal(runtime.rpc?.alive, true)
    await new Promise((r) => setTimeout(r, 350))
    assert.equal(runtime.rpc, null, "idle daemon must exit automatically after idleMs")
  } finally {
    await runtime.close()
    await mock.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test(
  "E2E: tolerant live-thread carry (superseded tool + stripped reminder + redaction), callerScope isolation, and keepStopped retry",
  { skip: !hasCodex },
  async () => {
    const mock = await startMockUpstream((_req, res, n) => {
      if (n === 1) {
        writeSse(res, [
          ["response.created", { type: "response.created", response: { id: "resp_tc1", status: "in_progress" } }],
          ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "fc_tc1", type: "function_call", call_id: "call_tc1", name: "read_file", arguments: '{"path":"a.txt"}' } }],
          ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "fc_tc1", type: "function_call", call_id: "call_tc1", name: "read_file", arguments: '{"path":"a.txt"}' } }],
          ["response.completed", { type: "response.completed", response: { id: "resp_tc1", status: "completed", usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 } } }],
        ])
        return
      }
      if (n === 2) {
        writeSse(res, [
          ["response.created", { type: "response.created", response: { id: "resp_tc2", status: "in_progress" } }],
          ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "msg_tc2", type: "message", role: "assistant", status: "in_progress", content: [] } }],
          ["response.output_text.delta", { type: "response.output_text.delta", item_id: "msg_tc2", output_index: 0, content_index: 0, delta: "File says alpha." }],
          ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "msg_tc2", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "File says alpha." }] } }],
          ["response.completed", { type: "response.completed", response: { id: "resp_tc2", status: "completed", usage: { input_tokens: 60, output_tokens: 10, total_tokens: 70 } } }],
        ])
        return
      }
      if (n === 3) {
        // Tolerant continuation on same thread!
        writeSse(res, [
          ["response.created", { type: "response.created", response: { id: "resp_tc3", status: "in_progress" } }],
          ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "msg_tc3", type: "message", role: "assistant", status: "in_progress", content: [] } }],
          ["response.output_text.delta", { type: "response.output_text.delta", item_id: "msg_tc3", output_index: 0, content_index: 0, delta: "Confirmed alpha." }],
          ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "msg_tc3", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Confirmed alpha." }] } }],
          ["response.completed", { type: "response.completed", response: { id: "resp_tc3", status: "completed", usage: { input_tokens: 75, output_tokens: 8, total_tokens: 83 } } }],
        ])
        return
      }
      if (n === 4) {
        // Caller B isolated fresh thread
        writeSse(res, [
          ["response.created", { type: "response.created", response: { id: "resp_tc4", status: "in_progress" } }],
          ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "msg_tc4", type: "message", role: "assistant", status: "in_progress", content: [] } }],
          ["response.output_text.delta", { type: "response.output_text.delta", item_id: "msg_tc4", output_index: 0, content_index: 0, delta: "Isolated B." }],
          ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "msg_tc4", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Isolated B." }] } }],
          ["response.completed", { type: "response.completed", response: { id: "resp_tc4", status: "completed", usage: { input_tokens: 75, output_tokens: 8, total_tokens: 83 } } }],
        ])
        return
      }
      if (n === 5) {
        // Caller A Turn 3 hits upstream 429 before any output -> keepStopped!
        res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "2" })
        res.end(JSON.stringify({ error: { message: "Rate limit exceeded", type: "rate_limit_error" } }))
        return
      }
      // n === 6: Caller A retries Turn 3 -> MUST reuse same prompt_cache_key & NOT duplicate user message!
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: "resp_tc6", status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "msg_tc6", type: "message", role: "assistant", status: "in_progress", content: [] } }],
        ["response.output_text.delta", { type: "response.output_text.delta", item_id: "msg_tc6", output_index: 0, content_index: 0, delta: "Recovered after 429." }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: "msg_tc6", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Recovered after 429." }] } }],
        ["response.completed", { type: "response.completed", response: { id: "resp_tc6", status: "completed", usage: { input_tokens: 90, output_tokens: 10, total_tokens: 100 } } }],
      ])
    })

    const home = makeTempHome(mock.port)
    const runtime = new AccountRuntime({ home, bin: found.bin, env: cleanEnv() })
    const tools = [
      { type: "function", function: { name: "read_file", description: "Read file", parameters: { type: "object", properties: { path: { type: "string" } } } } },
    ]

    try {
      // Turn 1a + 1b (Caller A): user with <system-reminder> + masked token, tool call, answer
      const r1a = await runtime.handleChatCompletion(
        {
          model: "gpt-6.3-astra",
          stream: false,
          tools,
          messages: [{ role: "user", content: "Read a.txt for {{EMAIL_1a2b3c4d}}\n<system-reminder>\nEphemeral hint.\n</system-reminder>" }],
        },
        { callerScope: "caller-A" },
      )
      const j1a = await r1a.json()
      const r1b = await runtime.handleChatCompletion(
        {
          model: "gpt-6.3-astra",
          stream: false,
          tools,
          messages: [
            { role: "user", content: "Read a.txt for {{EMAIL_1a2b3c4d}}\n<system-reminder>\nEphemeral hint.\n</system-reminder>" },
            j1a.choices[0].message,
            { role: "tool", tool_call_id: "call_tc1", content: "alpha line 1\nalpha line 2" },
          ],
        },
        { callerScope: "caller-A" },
      )
      const j1b = await r1b.json()
      assert.equal(j1b.choices[0].message.content, "File says alpha.")

      // Turn 2 (Caller A): client stripped <system-reminder>, unmasked email, rotated call_id, and superseded old tool output!
      const turn2Msgs = [
        { role: "user", content: "Read a.txt for alice@example.com" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_rotated", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] },
        { role: "tool", tool_call_id: "call_rotated", content: "[Superseded by a newer read of this file]" },
        { role: "assistant", content: "File says alpha." },
        { role: "user", content: "Confirm what it said." },
      ]
      const r2 = await runtime.handleChatCompletion(
        { model: "gpt-6.3-astra", stream: false, tools, messages: turn2Msgs },
        { callerScope: "caller-A" },
      )
      const j2 = await r2.json()
      assert.equal(j2.choices[0].message.content, "Confirmed alpha.")
      assert.equal(
        mock.captured[2].body.prompt_cache_key,
        mock.captured[0].body.prompt_cache_key,
        "tolerant live-thread carry must preserve prompt_cache_key across superseded tool + stripped reminder + redaction drift",
      )

      // Caller B sends the EXACT SAME history without sessionKey -> MUST NOT reuse Caller A's thread!
      const rB = await runtime.handleChatCompletion(
        { model: "gpt-6.3-astra", stream: false, tools, messages: turn2Msgs },
        { callerScope: "caller-B" },
      )
      const jB = await rB.json()
      assert.equal(jB.choices[0].message.content, "Isolated B.")
      assert.notEqual(
        mock.captured[3].body.prompt_cache_key,
        mock.captured[0].body.prompt_cache_key,
        "different callerScope must never reuse another caller's live thread",
      )

      // Turn 3 (Caller A): hits 429 before any output -> thread preserved as stopped
      const turn3Msgs = [
        ...turn2Msgs,
        { role: "assistant", content: "Confirmed alpha." },
        { role: "user", content: "Now summarize." },
      ]
      await assert.rejects(
        () => runtime.handleChatCompletion({ model: "gpt-6.3-astra", stream: true, tools, messages: turn3Msgs }, { callerScope: "caller-A" }),
        (err) => err.status === 429,
      )

      // Turn 3 retry (Caller A): exact retry reuses SAME prompt_cache_key and does NOT duplicate "Now summarize."
      const r3 = await runtime.handleChatCompletion(
        { model: "gpt-6.3-astra", stream: false, tools, messages: turn3Msgs },
        { callerScope: "caller-A" },
      )
      const j3 = await r3.json()
      assert.equal(j3.choices[0].message.content, "Recovered after 429.")
      assert.equal(
        mock.captured[5].body.prompt_cache_key,
        mock.captured[0].body.prompt_cache_key,
        "retry after failed turn must preserve live thread and prompt_cache_key",
      )
      const summarizeCount = mock.captured[5].body.input.filter(
        (it) => it.type === "message" && it.role === "user" && JSON.stringify(it).includes("Now summarize."),
      ).length
      assert.equal(summarizeCount, 1, "stopped-turn retry must not duplicate the user prompt")
    } finally {
      await runtime.close()
      await mock.close()
      fs.rmSync(home, { recursive: true, force: true })
    }
  },
)

test(
  "E2E: stream idle stall watchdog returns 504 and CODEX_TUI_MAX_PARKED evicts oldest parked turn FIFO",
  { skip: !hasCodex },
  async () => {
    const heldResponses = []
    const mock = await startMockUpstream((_req, res, n) => {
      if (n === 1) {
        // Hang after response.created to trigger idle stall watchdog
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_stall", status: "in_progress" } })}\n\n`)
        heldResponses.push(res)
        return
      }
      // Requests 2, 3, 4: each triggers a parked tool call on distinct sessions
      const cid = `call_cap_${n}`
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: `resp_cap_${n}`, status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: `fc_${n}`, type: "function_call", call_id: cid, name: "ping", arguments: "{}" } }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: `fc_${n}`, type: "function_call", call_id: cid, name: "ping", arguments: "{}" } }],
        ["response.completed", { type: "response.completed", response: { id: `resp_cap_${n}`, status: "completed", usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 } } }],
      ])
    })

    const home = makeTempHome(mock.port)
    const runtime = new AccountRuntime({ home, bin: found.bin, env: cleanEnv() })
    const prevIdle = process.env.CODEX_TUI_IDLE_TIMEOUT_MS
    const prevMaxParked = process.env.CODEX_TUI_MAX_PARKED
    const tools = [{ type: "function", function: { name: "ping", description: "Ping", parameters: { type: "object", properties: {} } } }]

    try {
      // 1. Idle watchdog fires 504 on stalled stream
      process.env.CODEX_TUI_IDLE_TIMEOUT_MS = "350"
      await assert.rejects(
        () =>
          runtime.handleChatCompletion({
            model: "gpt-6.3-astra",
            stream: true,
            messages: [{ role: "user", content: "Stall test" }],
          }),
        (err) => err.status === 504 && /stalled/i.test(err.message),
      )

      // 2. MAX_PARKED=2 evicts oldest parked turn FIFO when 3rd turn parks
      process.env.CODEX_TUI_IDLE_TIMEOUT_MS = "10000"
      process.env.CODEX_TUI_MAX_PARKED = "2"
      for (const s of ["s1", "s2", "s3"]) {
        const resp = await runtime.handleChatCompletion(
          { model: "gpt-6.3-astra", stream: false, tools, messages: [{ role: "user", content: `ping ${s}` }] },
          { sessionKey: s, callerScope: `scope-${s}` },
        )
        assert.equal(resp.status, 200)
      }
      assert.equal(runtime.parkedTurns.size, 2, "parkedTurns must be capped at CODEX_TUI_MAX_PARKED")
      const keptSessions = [...runtime.parkedTurns.values()].map((p) => p.sessionKey)
      assert.deepEqual(keptSessions, ["s2", "s3"], "oldest parked turn s1 must be evicted FIFO")
    } finally {
      for (const r of heldResponses) {
        try { r.end() } catch {}
      }
      if (prevIdle === undefined) delete process.env.CODEX_TUI_IDLE_TIMEOUT_MS
      else process.env.CODEX_TUI_IDLE_TIMEOUT_MS = prevIdle
      if (prevMaxParked === undefined) delete process.env.CODEX_TUI_MAX_PARKED
      else process.env.CODEX_TUI_MAX_PARKED = prevMaxParked
      await runtime.close()
      await mock.close()
      fs.rmSync(home, { recursive: true, force: true })
    }
  },
)

test(
  "E2E: AccountPool rotates daemon cleanly on proxy change while draining in-flight stream & prunes oversized logs_2.sqlite",
  { skip: !hasCodex },
  async () => {
    let releaseSlowReq1 = null
    const req1Started = new Promise((r) => {
      releaseSlowReq1 = r
    })
    let finishReq1Stream = null

    const mock = await startMockUpstream((_req, res, n) => {
      if (n === 1) {
        // Hold Req 1 mid-stream after first text delta so proxy switches while Req 1 is actively streaming!
        res.writeHead(200, { "Content-Type": "text/event-stream" })
        res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_p1", status: "in_progress" } })}\n\n`)
        res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "m_p1", type: "message", role: "assistant", content: [] } })}\n\n`)
        res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "m_p1", output_index: 0, content_index: 0, delta: "Proxy1-" })}\n\n`)
        releaseSlowReq1()
        finishReq1Stream = () => {
          res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "m_p1", output_index: 0, content_index: 0, delta: "done" })}\n\n`)
          res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "m_p1", type: "message", role: "assistant", content: [{ type: "output_text", text: "Proxy1-done" }] } })}\n\n`)
          res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_p1", status: "completed", usage: { input_tokens: 15, output_tokens: 4, total_tokens: 19 } } })}\n\n`)
          res.end()
        }
        return
      }
      writeSse(res, [
        ["response.created", { type: "response.created", response: { id: `resp_p${n}`, status: "in_progress" } }],
        ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: `m_p${n}`, type: "message", role: "assistant", content: [] } }],
        ["response.output_text.delta", { type: "response.output_text.delta", item_id: `m_p${n}`, output_index: 0, content_index: 0, delta: `Reply-${n}` }],
        ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: `m_p${n}`, type: "message", role: "assistant", content: [{ type: "output_text", text: `Reply-${n}` }] } }],
        ["response.completed", { type: "response.completed", response: { id: `resp_p${n}`, status: "completed", usage: { input_tokens: 15, output_tokens: 3, total_tokens: 18 } } }],
      ])
    })

    const home = makeTempHome(mock.port)
    // Seed an oversized stale logs_2.sqlite (1.5 MiB) with CODEX_TUI_MAX_LOG_DB_MB=1 so startup prunes it cleanly.
    const staleLogPath = path.join(home, "logs_2.sqlite")
    fs.writeFileSync(staleLogPath, Buffer.alloc(1.5 * 1024 * 1024, 0x41))

    const spawnedEnvs = []
    const recordingSpawn = (bin, args, opts) => {
      spawnedEnvs.push({
        HTTPS_PROXY: opts?.env?.HTTPS_PROXY,
        HTTP_PROXY: opts?.env?.HTTP_PROXY,
        ALL_PROXY: opts?.env?.ALL_PROXY,
        RUST_LOG: opts?.env?.RUST_LOG,
      })
      return spawn(bin, args, opts)
    }

    const baseEnv = {
      ...cleanEnv(),
      HTTPS_PROXY: "http://stale-host-proxy:9999",
      CODEX_TUI_MAX_LOG_DB_MB: "1",
    }
    const pool = new AccountPool({ env: baseEnv, spawnFn: recordingSpawn })

    try {
      // 1. Start Req 1 on proxy A (streaming; pauses after first delta)
      const rt1 = pool.get(home, { bin: found.bin, proxy: "http://127.0.0.1:11111" })
      const res1Promise = rt1.handleChatCompletion({
        model: "gpt-6.3-astra",
        stream: true,
        messages: [{ role: "user", content: "Turn on proxy A" }],
      })
      await req1Started
      const res1 = await res1Promise
      assert.equal(res1.status, 200)
      assert.equal(spawnedEnvs.length, 1)
      assert.equal(spawnedEnvs[0].HTTPS_PROXY, "http://127.0.0.1:11111")
      assert.equal(spawnedEnvs[0].RUST_LOG, "warn")
      // Verify stale 1.5 MiB logs_2.sqlite was pruned before codex started (fresh DB is << 1 MiB)
      assert.ok(fs.statSync(staleLogPath).size < 512 * 1024, "oversized stale logs_2.sqlite must be pruned before spawn")

      // 2. Switch proxy to B while Req 1 is STILL streaming on rt1!
      const rt2 = pool.get(home, { bin: found.bin, proxy: "http://127.0.0.1:22222" })
      assert.notEqual(rt2, rt1)
      assert.equal(rt1.draining, true)
      assert.equal(pool.draining.has(rt1), true)
      assert.equal(rt1.rpc?.alive, true, "draining daemon must stay alive until Req 1 finishes")

      // Req 2 runs immediately on rt2 with the new proxy B
      const res2 = await rt2.handleChatCompletion({
        model: "gpt-6.3-astra",
        stream: false,
        messages: [{ role: "user", content: "Turn on proxy B" }],
      })
      assert.equal(res2.status, 200)
      const j2 = await res2.json()
      assert.equal(j2.choices[0].message.content, "Reply-2")
      assert.equal(spawnedEnvs.length, 2)
      assert.equal(spawnedEnvs[1].HTTPS_PROXY, "http://127.0.0.1:22222")

      // 3. Finish Req 1 stream -> completes cleanly with full text, then rt1 auto-closes & exits draining
      finishReq1Stream()
      const chunks1 = await readSse(res1)
      const text1 = chunks1.map((c) => c.choices?.[0]?.delta?.content || "").join("")
      assert.equal(text1, "Proxy1-done")
      assert.equal(chunks1.at(-1).choices[0].finish_reason, "stop")

      // Wait briefly for draining rt1 to finish SIGTERM close
      const deadline = Date.now() + 3000
      while (pool.draining.size > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.equal(pool.draining.size, 0, "retired daemon must close automatically once its last turn finishes")
      assert.equal(rt1.rpc, null)

      // 4. Switch proxy to Direct ("") -> spawns rt3 with NO proxy env vars (even though baseEnv had stale HTTPS_PROXY)
      const rt3 = pool.get(home, { bin: found.bin, proxy: "" })
      assert.notEqual(rt3, rt2)
      const res3 = await rt3.handleChatCompletion({
        model: "gpt-6.3-astra",
        stream: false,
        messages: [{ role: "user", content: "Turn on direct" }],
      })
      assert.equal(res3.status, 200)
      assert.equal(spawnedEnvs.length, 3)
      assert.equal(spawnedEnvs[2].HTTPS_PROXY, undefined)
      assert.equal(spawnedEnvs[2].HTTP_PROXY, undefined)
      assert.equal(spawnedEnvs[2].ALL_PROXY, undefined)
    } finally {
      await pool.closeAll()
      await mock.close()
      fs.rmSync(home, { recursive: true, force: true })
    }
  },
)

test(
  "E2E v0.1.6: ephemeral side-calls preserve main thread/parked turn, turnTransition unloads cleanly, StructuredOutput uses short grace, remote image+low detail succeed",
  { skip: !hasCodex },
  async () => {
    const mock = await startMockUpstream((_req, res, n) => {
      const replyText = (id, text) =>
        writeSse(res, [
          ["response.created", { type: "response.created", response: { id, status: "in_progress" } }],
          ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: `m_${id}`, type: "message", role: "assistant", content: [] } }],
          ["response.output_text.delta", { type: "response.output_text.delta", item_id: `m_${id}`, output_index: 0, content_index: 0, delta: text }],
          ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: `m_${id}`, type: "message", role: "assistant", content: [{ type: "output_text", text }] } }],
          ["response.completed", { type: "response.completed", response: { id, status: "completed", usage: { input_tokens: 40, output_tokens: 6, total_tokens: 46 } } }],
        ])
      const replyTool = (id, callId, name, args = "{}") =>
        writeSse(res, [
          ["response.created", { type: "response.created", response: { id, status: "in_progress" } }],
          ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: `fc_${id}`, type: "function_call", call_id: callId, name, arguments: args } }],
          ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: `fc_${id}`, type: "function_call", call_id: callId, name, arguments: args } }],
          ["response.completed", { type: "response.completed", response: { id, status: "completed", usage: { input_tokens: 45, output_tokens: 8, total_tokens: 53 } } }],
        ])

      if (n === 1) return replyText("r1", "Main turn 1 done.")
      if (n === 2) return replyText("r2", '{"suggestion":"Run tests"}')
      if (n === 3) return replyText("r3", "Main turn 2 continued!")
      if (n === 4) return replyTool("r4", "call_main_park", "ping", "{}")
      if (n === 5) return replyText("r5", "Different-config helper done")
      if (n === 6) return replyText("r6", "Main parked resumed!")
      if (n === 7) return replyTool("r7", "call_so_1", "StructuredOutput", '{"ok":true}')
      return replyText(`r${n}`, "Fallback")
    })

    const home = makeTempHome(mock.port)
    const runtime = new AccountRuntime({ home, bin: found.bin, env: cleanEnv() })
    const prevFinalGrace = process.env.CODEX_TUI_FINAL_GRACE_MS
    const prevPark = process.env.CODEX_TUI_PARK_TIMEOUT_MS
    const tools = [
      { type: "function", function: { name: "ping", description: "Ping", parameters: { type: "object", properties: {} } } },
      { type: "function", function: { name: "StructuredOutput", description: "Emit final JSON", parameters: { type: "object", properties: { ok: { type: "boolean" } } } } },
    ]

    try {
      // 1. Main turn 1 with remote https image URL + inline data image with detail="low"
      const r1 = await runtime.handleChatCompletion(
        {
          model: "gpt-6.3-astra",
          stream: false,
          tools,
          messages: [
            { role: "system", content: "You are main assistant." },
            {
              role: "user",
              content: [
                { type: "text", text: "Check both images" },
                { type: "image_url", image_url: { url: "https://example.com/remote.png" } },
                { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=", detail: "low" } },
              ],
            },
          ],
        },
        { sessionKey: "sess-v016" },
      )
      assert.equal(r1.status, 200)
      assert.equal((await r1.json()).choices[0].message.content, "Main turn 1 done.")
      const mainKey = mock.captured[0].body.prompt_cache_key
      assert.equal(runtime.threads.size, 1)
      assert.ok(JSON.stringify(mock.captured[0].body.input).includes("[image: https://example.com/remote.png]"))

      // 2. Ephemeral composer_predictions / thread_sample fork on the SAME sessionKey & tools
      //    MUST run on a separate throwaway thread and MUST NOT mutate/evict the main live thread!
      const rSample = await runtime.handleChatCompletion(
        {
          model: "gpt-6.3-astra",
          stream: false,
          tools,
          messages: [
            { role: "system", content: "You are main assistant." },
            {
              role: "user",
              content: [
                { type: "text", text: "Check both images" },
                { type: "image_url", image_url: { url: "https://example.com/remote.png" } },
                { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=", detail: "low" } },
              ],
            },
            { role: "assistant", content: "Main turn 1 done." },
            { role: "user", content: 'Predict the user\'s next message.\n\nReturn only JSON matching this schema: {"type":"object","properties":{"suggestion":{"type":["string","null"]}}}.' },
          ],
        },
        { sessionKey: "sess-v016" },
      )
      assert.equal(rSample.status, 200)
      assert.equal((await rSample.json()).choices[0].message.content, '{"suggestion":"Run tests"}')
      assert.notEqual(mock.captured[1].body.prompt_cache_key, mainKey, "ephemeral side call must not reuse/pollute main live thread")
      assert.equal(runtime.threads.size, 1, "ephemeral side call must release its thread immediately")

      // 3. Real main turn 2 continues the ORIGINAL main live thread (exact same prompt_cache_key!)
      const r2 = await runtime.handleChatCompletion(
        {
          model: "gpt-6.3-astra",
          stream: false,
          tools,
          messages: [
            { role: "system", content: "You are main assistant." },
            {
              role: "user",
              content: [
                { type: "text", text: "Check both images" },
                { type: "image_url", image_url: { url: "https://example.com/remote.png" } },
                { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=", detail: "low" } },
              ],
            },
            { role: "assistant", content: "Main turn 1 done." },
            { role: "user", content: "Continue main task" },
          ],
        },
        { sessionKey: "sess-v016" },
      )
      assert.equal(r2.status, 200)
      assert.equal((await r2.json()).choices[0].message.content, "Main turn 2 continued!")
      assert.equal(mock.captured[2].body.prompt_cache_key, mainKey, "main live thread must still match after side-call fork")

      // 4. Main turn 3 parks a dynamic tool call; a mismatched-configKey helper with tools on the SAME sessionKey
      //    MUST NOT abort the main parked turn!
      const r3 = await runtime.handleChatCompletion(
        {
          model: "gpt-6.3-astra",
          stream: false,
          tools,
          messages: [
            { role: "system", content: "You are main assistant." },
            { role: "user", content: "Call ping now" },
          ],
        },
        { sessionKey: "sess-park-guard" },
      )
      const j3 = await r3.json()
      assert.equal(j3.choices[0].finish_reason, "tool_calls")
      assert.equal(runtime.parkedTurns.size, 1)
      const parkedCacheKey = mock.captured[3].body.prompt_cache_key

      const rHelper = await runtime.handleChatCompletion(
        {
          model: "gpt-6.3-astra",
          stream: false,
          tools,
          messages: [
            { role: "system", content: "You are a separate background helper with a different system prompt." },
            { role: "user", content: "Helper ping" },
          ],
        },
        { sessionKey: "sess-park-guard" },
      )
      assert.equal((await rHelper.json()).choices[0].message.content, "Different-config helper done")
      assert.equal(runtime.parkedTurns.size, 1, "different-configKey request on same sessionKey must not abort main parked turn")

      const r3Resume = await runtime.handleChatCompletion(
        {
          model: "gpt-6.3-astra",
          stream: false,
          tools,
          messages: [
            { role: "system", content: "You are main assistant." },
            { role: "user", content: "Call ping now" },
            j3.choices[0].message,
            { role: "tool", tool_call_id: "call_main_park", content: "pong" },
          ],
        },
        { sessionKey: "sess-park-guard" },
      )
      assert.equal((await r3Resume.json()).choices[0].message.content, "Main parked resumed!")
      assert.equal(mock.captured[5].body.prompt_cache_key, parkedCacheKey)

      // 5. StructuredOutput terminal tool uses short CODEX_TUI_FINAL_GRACE_MS and unloads cleanly via turnTransition!
      for (const tid of [...runtime.threads.keys()]) runtime._releaseThread(tid)
      process.env.CODEX_TUI_PARK_TIMEOUT_MS = "60000"
      process.env.CODEX_TUI_FINAL_GRACE_MS = "180"
      const rSo = await runtime.handleChatCompletion(
        {
          model: "gpt-6.3-astra",
          stream: false,
          tools,
          messages: [{ role: "user", content: "Finish with StructuredOutput" }],
        },
        { sessionKey: "sess-so" },
      )
      const jSo = await rSo.json()
      assert.equal(jSo.choices[0].message.tool_calls[0].function.name, "StructuredOutput")
      assert.equal(runtime.parkedTurns.size, 1)

      const deadline = Date.now() + 2500
      while (runtime.parkedTurns.size > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40))
      }
      assert.equal(runtime.parkedTurns.size, 0, "StructuredOutput must reap after CODEX_TUI_FINAL_GRACE_MS")
      await new Promise((r) => setTimeout(r, 150))
      const loadedAfter = await runtime.rpc.request("thread/loaded/list", {})
      assert.deepEqual(loadedAfter.data, [], "turnTransition abort must unload thread cleanly from codex app-server")
      assert.equal(
        runtime.rpc.stderrTail.some((l) => l.includes("No pending dynamic tool call found")),
        false,
        "turnTransition abort must avoid stale DynamicToolResponse warnings",
      )
    } finally {
      if (prevFinalGrace === undefined) delete process.env.CODEX_TUI_FINAL_GRACE_MS
      else process.env.CODEX_TUI_FINAL_GRACE_MS = prevFinalGrace
      if (prevPark === undefined) delete process.env.CODEX_TUI_PARK_TIMEOUT_MS
      else process.env.CODEX_TUI_PARK_TIMEOUT_MS = prevPark
      await runtime.close()
      await mock.close()
      fs.rmSync(home, { recursive: true, force: true })
    }
  },
)
