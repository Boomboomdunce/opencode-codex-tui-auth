import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import pluginDefault, { CodexTuiPlugin, PROVIDER_ID, shutdownPool } from "../index.mjs"
import {
  buildCodexEnv,
  getCodexLogsSize,
  hardMaxLogDbBytes,
  homeOfAuth,
  maxLogDbBytes,
  parseAuthJson,
  pruneCodexLogs,
  readStoredAccountInfo,
} from "../lib/account.mjs"
import { normalizeModelListResponse, toMagpieModelMap, writeCachedModels } from "../lib/models.mjs"
import { AccountPool, AccountRuntime } from "../lib/pool.mjs"
import { mapRateLimitsResponse, readAccountUsage } from "../lib/usage.mjs"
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

test("buildCodexEnv manages proxy overrides, direct mode, and default RUST_LOG=warn", () => {
  const baseParent = {
    PATH: "/usr/bin",
    MAGPIE_INTERNAL: "secret",
    OPENAI_API_KEY: "sk-leak",
    HTTPS_PROXY: "http://host-shell:8080",
    ALL_PROXY: "socks5://host-shell:1080",
  }

  // 1. Unmanaged proxy (older Magpie / standalone): keeps inherited proxy vars, injects RUST_LOG=warn
  const unmanaged = buildCodexEnv("/tmp/acct-1", baseParent)
  assert.equal(unmanaged.HTTPS_PROXY, "http://host-shell:8080")
  assert.equal(unmanaged.ALL_PROXY, "socks5://host-shell:1080")
  assert.equal(unmanaged.RUST_LOG, "warn")
  assert.equal(unmanaged.MAGPIE_INTERNAL, undefined)
  assert.equal(unmanaged.OPENAI_API_KEY, undefined)

  // 2. Explicit proxy from magpie.proxy(): overrides all inherited proxy vars (including ALL_PROXY)
  const proxied = buildCodexEnv("/tmp/acct-1", { ...baseParent, RUST_LOG: "debug" }, { proxy: "http://magpie:pw@127.0.0.1:34645", platform: "linux" })
  assert.equal(proxied.HTTPS_PROXY, "http://magpie:pw@127.0.0.1:34645")
  assert.equal(proxied.HTTP_PROXY, "http://magpie:pw@127.0.0.1:34645")
  assert.equal(proxied.https_proxy, "http://magpie:pw@127.0.0.1:34645")
  assert.equal(proxied.http_proxy, "http://magpie:pw@127.0.0.1:34645")
  assert.equal(proxied.ALL_PROXY, undefined)
  assert.equal(proxied.RUST_LOG, "debug")

  // 3. Direct mode (proxy === ""): strips all inherited proxy vars so direct really goes direct
  const direct = buildCodexEnv("/tmp/acct-1", baseParent, { proxy: "", platform: "linux" })
  assert.equal(direct.HTTPS_PROXY, undefined)
  assert.equal(direct.HTTP_PROXY, undefined)
  assert.equal(direct.ALL_PROXY, undefined)
  assert.equal(direct.https_proxy, undefined)
  assert.equal(direct.RUST_LOG, "warn")
})

test("pruneCodexLogs removes oversized logs_*.sqlite* without touching auth/state files and respects 0=disabled", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-tui-logprune-"))
  try {
    fs.writeFileSync(path.join(dir, "auth.json"), '{"auth_mode":"chatgpt"}\n')
    fs.writeFileSync(path.join(dir, "config.toml"), 'cli_auth_credentials_store = "file"\n')
    fs.writeFileSync(path.join(dir, "state_5.sqlite"), Buffer.alloc(4096, 1))
    fs.writeFileSync(path.join(dir, "logs_2.sqlite"), Buffer.alloc(6000, 2))
    fs.writeFileSync(path.join(dir, "logs_2.sqlite-wal"), Buffer.alloc(5000, 3))
    fs.writeFileSync(path.join(dir, "logs_2.sqlite-shm"), Buffer.alloc(1024, 4))

    // Below threshold -> kept
    assert.equal(getCodexLogsSize(dir).totalBytes, 12024)
    const keep = pruneCodexLogs(dir, { maxBytes: 20_000 })
    assert.equal(keep.pruned, false)
    assert.ok(fs.existsSync(path.join(dir, "logs_2.sqlite")))

    // Disabled via CODEX_TUI_MAX_LOG_DB_MB=0 -> kept
    assert.equal(maxLogDbBytes({ CODEX_TUI_MAX_LOG_DB_MB: "0" }), 0)
    const disabled = pruneCodexLogs(dir, { env: { CODEX_TUI_MAX_LOG_DB_MB: "0" } })
    assert.equal(disabled.pruned, false)
    assert.ok(fs.existsSync(path.join(dir, "logs_2.sqlite")))

    // Above threshold -> removes logs_2.sqlite* only, preserves auth.json/config.toml/state_5.sqlite
    const res = pruneCodexLogs(dir, { maxBytes: 8000 })
    assert.equal(res.pruned, true)
    assert.equal(res.freedBytes, 12024)
    assert.equal(fs.existsSync(path.join(dir, "logs_2.sqlite")), false)
    assert.equal(fs.existsSync(path.join(dir, "logs_2.sqlite-wal")), false)
    assert.equal(fs.existsSync(path.join(dir, "logs_2.sqlite-shm")), false)
    assert.equal(fs.existsSync(path.join(dir, "auth.json")), true)
    assert.equal(fs.existsSync(path.join(dir, "config.toml")), true)
    assert.equal(fs.existsSync(path.join(dir, "state_5.sqlite")), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("AccountPool swaps runtime on proxy change and retains draining state until in-flight op completes", async () => {
  const pool = new AccountPool()
  const home = "/tmp/codex-tui-pool-unit"
  try {
    // Same proxy reuses runtime
    const rt1 = pool.get(home, { bin: "/usr/bin/codex", proxy: "http://127.0.0.1:1111" })
    const rt1Again = pool.get(home, { bin: "/usr/bin/codex", proxy: "http://127.0.0.1:1111" })
    assert.equal(rt1, rt1Again)

    // Unstarted idle runtime updates proxy in place without creating draining entry
    const rtUpdated = pool.get(home, { bin: "/usr/bin/codex", proxy: "http://127.0.0.1:2222" })
    assert.equal(rtUpdated, rt1)
    assert.equal(rt1.proxy, "http://127.0.0.1:2222")
    assert.equal(pool.draining.size, 0)

    // Simulate active runtime with in-flight work -> proxy switch detaches & marks draining
    let closed = false
    rt1.rpc = {
      alive: true,
      initialized: true,
      close: async () => {
        closed = true
      },
      request: async () => ({}),
    }
    rt1.busyOps = 1
    const rt2 = pool.get(home, { bin: "/usr/bin/codex", proxy: "http://127.0.0.1:3333" })
    assert.notEqual(rt2, rt1)
    assert.equal(rt2.proxy, "http://127.0.0.1:3333")
    assert.equal(rt1.draining, true)
    assert.equal(pool.draining.has(rt1), true)
    assert.equal(closed, false, "draining runtime must stay open while busyOps > 0")

    // Once in-flight work finishes, draining runtime closes and removes itself from pool.draining
    rt1.busyOps = 0
    rt1._checkDrainOrIdle()
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(closed, true)
    assert.equal(pool.draining.has(rt1), false)
  } finally {
    await pool.closeAll()
  }
})

test("CodexTuiPlugin queries magpie.proxy('https://chatgpt.com/') inside loader.fetch on each request", async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), "codex-tui-magpie-proxy-"))
  const prevState = process.env.CODEX_TUI_STATE_DIR
  const prevCodexPath = process.env.CODEX_PATH
  process.env.CODEX_TUI_STATE_DIR = tmpState
  // Provide a tiny stub codex binary so this unit test stays deterministic on CI runners without codex installed.
  const stubBin = path.join(tmpState, process.platform === "win32" ? "codex.cmd" : "codex")
  fs.writeFileSync(
    stubBin,
    process.platform === "win32" ? "@echo codex-cli 0.180.0\r\n" : "#!/bin/sh\necho 'codex-cli 0.180.0'\n",
    { mode: 0o755 },
  )
  process.env.CODEX_PATH = stubBin
  const probedUrls = []
  let activeProxy = "http://127.0.0.1:41001"
  try {
    const hooks = await CodexTuiPlugin({
      magpie: {
        proxy: async (url) => {
          probedUrls.push(url)
          return activeProxy
        },
      },
    })
    const imported = await hooks.auth.import([makeFakeAuthJson({ email: "proxytest@example.com" })])
    const loaded = await hooks.auth.loader(async () => imported[0])

    // Send malformed body so fetch reaches getRuntimeForAuth (and resolves proxy) cleanly before hitting upstream
    const r1 = await loaded.fetch("codex-tui://local/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.3-astra", messages: [] }),
    })
    assert.equal(r1.status, 400)

    activeProxy = "http://127.0.0.1:41002"
    const r2 = await loaded.fetch("codex-tui://local/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.3-astra", messages: [] }),
    })
    assert.equal(r2.status, 400)

    assert.deepEqual(probedUrls, ["https://chatgpt.com/", "https://chatgpt.com/"])
  } finally {
    await shutdownPool()
    if (prevState === undefined) delete process.env.CODEX_TUI_STATE_DIR
    else process.env.CODEX_TUI_STATE_DIR = prevState
    if (prevCodexPath === undefined) delete process.env.CODEX_PATH
    else process.env.CODEX_PATH = prevCodexPath
    fs.rmSync(tmpState, { recursive: true, force: true })
  }
})

test("v0.1.6: readAccountUsage distinguishes transient refresh/network failures from permanent revocation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-tui-usage-err-"))
  try {
    fs.writeFileSync(path.join(dir, "auth.json"), makeFakeAuthJson({ email: "renew@example.com", plan: "promax" }))
    const info = readStoredAccountInfo(dir)
    assert.equal(info.hasRefreshToken, true)

    const makeFakeRuntime = (errMsg) => ({
      home: dir,
      activeSteps: new Set(),
      parkedTurns: new Map(),
      busyOps: 0,
      lastRateLimits: null,
      lastRateLimitsAt: 0,
      closed: false,
      close: async function () {
        this.closed = true
      },
      runOp: async () => {
        throw new Error(errMsg)
      },
    })

    // 1. Transient proxy/502 refresh blip keeps signIn="kept" and recycles idle daemon
    const rtNet = makeFakeRuntime("Failed to refresh token via auth.openai.com: 502 Bad Gateway")
    const resNet = await readAccountUsage(rtNet)
    assert.equal(resNet.signIn, "kept")
    assert.equal(rtNet.closed, true)

    // 2. Generic 401 while refresh_token is still stored keeps signIn="kept"
    const rt401 = makeFakeRuntime("HTTP 401 Unauthorized")
    const res401 = await readAccountUsage(rt401)
    assert.equal(res401.signIn, "kept")

    // 3. Explicit revocation / refresh_token_reused marks signIn="expired"
    const rtRevoked = makeFakeRuntime("refresh_token_reused: Your refresh token was already used. Please log out and sign in again.")
    const resRevoked = await readAccountUsage(rtRevoked)
    assert.equal(resRevoked.signIn, "expired")
    assert.equal(rtRevoked.closed, true)

    // 4. Generic 401 when refresh_token is missing marks signIn="expired"
    const noRefresh = JSON.parse(makeFakeAuthJson({ email: "norefresh@example.com" }))
    noRefresh.tokens.refresh_token = ""
    fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify(noRefresh))
    assert.equal(readStoredAccountInfo(dir).hasRefreshToken, false)
    const rtNoRt = makeFakeRuntime("HTTP 401 Unauthorized")
    const resNoRt = await readAccountUsage(rtNoRt)
    assert.equal(resNoRt.signIn, "expired")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("v0.1.6: LONG_THREAD_SLOTS protects long conversations during LRU eviction and hard log cap prunes busy daemon", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-tui-evict-log-"))
  const prevMaxThreads = process.env.CODEX_TUI_MAX_THREADS
  const prevInterval = process.env.CODEX_TUI_LOG_CHECK_INTERVAL_MS
  try {
    // 1. Verify hardMaxLogDbBytes defaults & overrides
    assert.equal(hardMaxLogDbBytes({ CODEX_TUI_MAX_LOG_DB_MB: "10" }), 40 * 1024 * 1024)
    assert.equal(hardMaxLogDbBytes({ CODEX_TUI_MAX_LOG_DB_MB: "10", CODEX_TUI_MAX_LOG_DB_HARD_MB: "25" }), 25 * 1024 * 1024)
    assert.equal(hardMaxLogDbBytes({ CODEX_TUI_MAX_LOG_DB_MB: "10", CODEX_TUI_MAX_LOG_DB_HARD_MB: "5" }), 10 * 1024 * 1024)
    assert.equal(hardMaxLogDbBytes({ CODEX_TUI_MAX_LOG_DB_MB: "0" }), 0)

    // 2. Eviction protection: maxThreads=6 reserves 3 long slots; short burst evicts short threads before old long threads
    process.env.CODEX_TUI_MAX_THREADS = "6"
    const rt = new AccountRuntime({
      home: dir,
      bin: "/usr/bin/codex",
      env: { ...process.env, CODEX_TUI_MAX_LOG_DB_MB: "1", CODEX_TUI_MAX_LOG_DB_HARD_MB: "1" },
    })
    const now = Date.now()
    for (let i = 1; i <= 2; i++) {
      rt.threads.set(`long-${i}`, {
        threadId: `long-${i}`,
        rows: new Array(8).fill({}),
        lastUsedAt: now - 10_000 + i * 10,
      })
    }
    for (let i = 1; i <= 6; i++) {
      rt.threads.set(`short-${i}`, {
        threadId: `short-${i}`,
        rows: new Array(2).fill({}),
        lastUsedAt: now - 5_000 + i * 10,
      })
    }
    rt._evictOldThreads()
    assert.equal(rt.threads.size, 6)
    assert.equal(rt.threads.has("long-1"), true, "oldest long thread must be protected by reserved long slots")
    assert.equal(rt.threads.has("long-2"), true, "second long thread must be protected by reserved long slots")
    assert.equal(rt.threads.has("short-1"), false, "oldest short thread must be evicted first")
    assert.equal(rt.threads.has("short-2"), false, "second short thread must be evicted first")

    // 3. Hard log cap recycles daemon and prunes logs_2.sqlite even while warm threads remain (between turns)
    process.env.CODEX_TUI_LOG_CHECK_INTERVAL_MS = "0"
    let closedRpc = false
    rt.rpc = {
      alive: true,
      initialized: true,
      close: async () => {
        closedRpc = true
      },
      request: async () => ({}),
    }
    const logPath = path.join(dir, "logs_2.sqlite")
    fs.writeFileSync(logPath, Buffer.alloc(1.2 * 1024 * 1024, 0x42))
    rt._checkDrainOrIdle()
    // Wait for async close + prune
    await rt.closingPromise
    assert.equal(closedRpc, true, "hard log cap must trigger daemon close even when warm threads exist")
    assert.equal(rt.threads.size, 0)
    assert.equal(fs.existsSync(logPath), false, "logs_2.sqlite must be pruned after daemon exits")
  } finally {
    if (prevMaxThreads === undefined) delete process.env.CODEX_TUI_MAX_THREADS
    else process.env.CODEX_TUI_MAX_THREADS = prevMaxThreads
    if (prevInterval === undefined) delete process.env.CODEX_TUI_LOG_CHECK_INTERVAL_MS
    else process.env.CODEX_TUI_LOG_CHECK_INTERVAL_MS = prevInterval
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
