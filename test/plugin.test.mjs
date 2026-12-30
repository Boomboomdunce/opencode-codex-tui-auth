import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import pluginDefault, { CodexTuiPlugin, PROVIDER_ID, shutdownPool } from "../index.mjs"
import { homeOfAuth, parseAuthJson, readStoredAccountInfo } from "../lib/account.mjs"
import { normalizeModelListResponse, toMagpieModelMap, writeCachedModels } from "../lib/models.mjs"
import { mapRateLimitsResponse } from "../lib/usage.mjs"
import opencode2 from "../opencode2.mjs"

function fakeJwt(payload) {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url")
  return `${b64({ alg: "none", typ: "JWT" })}.${b64(payload)}.sig`
}

function makeFakeAuthJson({ email = "alice@example.com", plan = "promax", accountId = "acct-123" } = {}) {
  return JSON.stringify({
    OPENAI_API_KEY: null,
    auth_mode: "chatgpt",
    last_refresh: "2026-12-30T00:00:00Z",
    tokens: {
      id_token: fakeJwt({
        email,
        "https://api.openai.com/auth": {
          chatgpt_plan_type: plan,
          chatgpt_account_id: accountId,
        },
      }),
      access_token: fakeJwt({
        exp: Math.floor(Date.now() / 1000) + 3600,
        "https://api.openai.com/auth": { chatgpt_plan_type: plan },
      }),
      refresh_token: "rt_fake_token_value",
      account_id: accountId,
    },
  })
}

test("parseAuthJson extracts email, plan, accountId from JWT without leaking secrets", () => {
  const raw = makeFakeAuthJson({ email: "dev@example.org", plan: "plus", accountId: "org-99" })
  const parsed = parseAuthJson(raw)
  assert.equal(parsed.email, "dev@example.org")
  assert.equal(parsed.plan, "plus")
  assert.equal(parsed.accountId, "org-99")
  assert.equal(parsed.normalized.auth_mode, "chatgpt")
})

test("plugin hooks: config, auth.import, auth.same, localModels cache, chat.headers, and opencode2", async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), "codex-tui-state-"))
  const prevState = process.env.CODEX_TUI_STATE_DIR
  process.env.CODEX_TUI_STATE_DIR = tmpState

  try {
    assert.equal(pluginDefault.id, PROVIDER_ID)
    const hooks = await CodexTuiPlugin({})
    assert.equal(hooks.auth.provider, PROVIDER_ID)
    assert.equal(hooks.auth.methods.length, 3)

    // config() populates provider metadata & fallback models
    const cfg = {}
    await hooks.config(cfg)
    assert.equal(cfg.provider[PROVIDER_ID].npm, "@ai-sdk/openai-compatible")
    assert.ok(cfg.provider[PROVIDER_ID].models["gpt-6.3-astra"])

    // auth.import writes isolated CODEX_HOME auth.json
    const imported = await hooks.auth.import([makeFakeAuthJson({ email: "user@example.com", plan: "promax" })])
    assert.equal(imported.length, 1)
    assert.equal(imported[0].type, "success")
    assert.equal(imported[0].metadata.email, "user@example.com")
    assert.equal(imported[0].metadata.plan, "promax")

    const home = homeOfAuth(imported[0])
    assert.ok(home && fs.existsSync(path.join(home, "auth.json")))
    assert.equal(readStoredAccountInfo(home).email, "user@example.com")

    // auth.same dedupes case-insensitively by email
    assert.equal(
      hooks.auth.same(imported[0], { metadata: { email: "USER@EXAMPLE.COM" } }),
      true,
    )
    assert.equal(
      hooks.auth.same(imported[0], { metadata: { email: "other@example.com" } }),
      false,
    )

    // provider.models local=true returns fellBack when uncached, then cached list after writeCachedModels
    const uncached = await hooks.provider.models({}, { auth: imported[0], local: true })
    assert.equal(uncached[Symbol.for("magpie.fellBack")], true)

    const sampleModels = normalizeModelListResponse({
      data: [
        {
          id: "gpt-6.3-astra",
          model: "gpt-6.3-astra",
          displayName: "GPT-6.3 Astra",
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          inputModalities: ["text", "image"],
        },
      ],
    })
    writeCachedModels(home, sampleModels)
    const cached = await hooks.provider.models({}, { auth: imported[0], local: true })
    assert.equal(cached["gpt-6.3-astra"].reasoning, true)
    assert.deepEqual(Object.keys(cached["gpt-6.3-astra"].variants), ["low", "high"])
    assert.equal(toMagpieModelMap(sampleModels)["gpt-6.3-astra"].capabilities.toolcall, true)

    // chat.headers forwards session & caller
    const hdrOut = { headers: {} }
    await hooks["chat.headers"]({ sessionID: "s-42", caller: { agent: "omp" } }, hdrOut)
    assert.equal(hdrOut.headers["X-Codex-Tui-Session"], "s-42")
    assert.equal(hdrOut.headers["X-Codex-Tui-Caller"], "omp")

    // opencode2 adapter registers provider cleanly
    let registered = null
    await opencode2.setup({
      registerProvider: (p) => {
        registered = p
      },
    })
    assert.equal(registered.id, PROVIDER_ID)
    assert.equal(registered.auth.length, 3)
  } finally {
    await shutdownPool()
    if (prevState === undefined) delete process.env.CODEX_TUI_STATE_DIR
    else process.env.CODEX_TUI_STATE_DIR = prevState
    fs.rmSync(tmpState, { recursive: true, force: true })
  }
})

test("mapRateLimitsResponse converts primary/secondary/extra windows and credits cleanly", () => {
  const futureUnix = Math.floor(Date.now() / 1000) + 3600
  const mapped = mapRateLimitsResponse(
    {
      rateLimits: {
        limitId: "codex",
        planType: "promax",
        primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: futureUnix },
        secondary: { usedPercent: 34, windowDurationMins: 10080, resetsAt: futureUnix + 86400 },
        credits: { hasCredits: true, unlimited: false, balance: "15.50" },
      },
      rateLimitsByLimitId: {
        spark: {
          limitName: "Spark",
          primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: futureUnix },
        },
      },
    },
    { email: "alice@example.com" },
  )

  assert.equal(mapped.kind, "subscription")
  assert.equal(mapped.plan, "promax")
  assert.equal(mapped.user, "alice@example.com")
  assert.equal(mapped.balance, "15.50")
  assert.equal(mapped.windows.length, 3)
  assert.equal(mapped.windows[0].name, "5 hours")
  assert.equal(mapped.windows[0].used, 12)
  assert.equal(mapped.windows[1].name, "7 days")
  assert.equal(mapped.windows[1].used, 34)
  assert.equal(mapped.windows[2].name, "Spark · 5 hours")
})

test("CODEX_TUI_REQUIRE_CALLER=1 rejects requests without X-Magpie-Caller-Id", async () => {
  const prev = process.env.CODEX_TUI_REQUIRE_CALLER
  process.env.CODEX_TUI_REQUIRE_CALLER = "1"
  try {
    const hooks = await CodexTuiPlugin()
    const loaded = await hooks.auth.loader(async () => ({ type: "oauth", access: "home:/tmp/nonexistent", refresh: "home:/tmp/nonexistent" }))
    const res = await loaded.fetch("codex-tui://local/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.3-astra", messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 403)
    const err = await res.json()
    assert.match(err.error.message, /caller/i)
  } finally {
    if (prev === undefined) delete process.env.CODEX_TUI_REQUIRE_CALLER
    else process.env.CODEX_TUI_REQUIRE_CALLER = prev
    await shutdownPool()
  }
})
