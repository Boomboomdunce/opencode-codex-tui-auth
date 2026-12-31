import crypto from "node:crypto"
import {
  getCodexLogsSize,
  hardMaxLogDbBytes,
  maxLogDbBytes,
  pruneCodexLogs,
  writeBaselineConfig,
} from "./account.mjs"
import { ensureCodex, readCodexVersion } from "./codex-bin.mjs"
import { CodexRpcClient } from "./rpc-client.mjs"
import {
  applyToolChoice,
  buildMessageRows,
  extractInstructions,
  extractReasoningEffort,
  extractReasoningSummary,
  extractServiceTier,
  extractToolResultPayload,
  formatChatCompletion,
  formatOpenAIUsage,
  formatSseChunk,
  isClearedShareExceeded,
  isEphemeralSideCall,
  isTolerantPrefixMatch,
  messagesToInjectItems,
  messageToTurnInputs,
  normalizeDynamicTools,
  normalizeModelId,
  sha256,
  trimRowSamples,
} from "./translate.mjs"

const DEFAULT_IDLE_DAEMON_MS = 10 * 60 * 1000
const DEFAULT_PARK_TIMEOUT_MS = 30 * 60 * 1000
const DEFAULT_FINAL_GRACE_MS = 30_000
const DEFAULT_TURN_TIMEOUT_MS = 15 * 60 * 1000
const DEFAULT_IDLE_TIMEOUT_MS = 4 * 60 * 1000
const DEFAULT_THREAD_IDLE_MS = 30 * 60 * 1000
const DEFAULT_KEEPALIVE_MS = 15_000
const DEFAULT_EARLY_FAIL_MS = 2500
const DEFAULT_MAX_PARKED = 32
const INTERRUPT_WAIT_MS = 3000
const MAX_STOPPED_RETRIES = 3
const TOOL_AFTER_RESPONSE_SETTLE_MS = 300
const TOOL_NO_RAW_RESPONSE_FALLBACK_MS = 10_000
const MAX_THREADS_PER_ACCOUNT = 16
const LONG_THREAD_ROWS = 6
const LONG_THREAD_SLOTS = 8
const DEFAULT_LOG_CHECK_INTERVAL_MS = 60_000
// Tools that clients (e.g. Claude Code subagents) treat as a terminal answer
// and only send a tool result back if schema validation fails.
const FINAL_TOOLS = new Set(["StructuredOutput"])

// Distinguish genuine OpenAI token revocation/expiry from transient proxy/network failures
// during OAuth token refresh (matching codex-rs/login/src/auth/manager.rs).
const AUTH_PERMANENT_RE =
  /invalid_grant|refresh_token_(?:reused|expired|invalidated)|refresh token (?:was revoked|has expired|was already used)|log out and sign in again|logged out or signed in to another account|sign.?in.*revoked|not signed in|chatgpt authentication required|codex account authentication required|account home folder is missing|missing isolated codex_home/i
const AUTH_REFRESH_CONTEXT_RE =
  /failed to refresh token|refresh(?:ing)? (?:the )?(?:access |oauth )?token|auth\.openai\.com|\/oauth\/token/i
const TRANSIT_ERROR_RE =
  /\b50[0-4]\b|bad gateway|service unavailable|gateway time.?out|internal server error|timed? ?out|deadline exceeded|proxyconnect|\bproxy\b|econnrefused|econnreset|connection (?:refused|reset)|network is unreachable|no such host|tls handshake|\beof\b|\bsocket\b|\bdns\b/i

export function isPermanentAuthFailure(message) {
  return AUTH_PERMANENT_RE.test(String(message || ""))
}

export function isTransientAuthRefreshFailure(message) {
  const s = String(message || "")
  if (!s || isPermanentAuthFailure(s)) return false
  return AUTH_REFRESH_CONTEXT_RE.test(s) && TRANSIT_ERROR_RE.test(s)
}

function abortToolRpc(rpc, rpcId, reason) {
  if (!rpc?.alive) return
  try {
    // codex-rs app-server/src/dynamic_tools.rs treats data.reason === "turnTransition" as a clean
    // turn-state cancellation: drops its pending waiter without submitting a stale DynamicToolResponse.
    rpc.replyError(rpcId, -1, String(reason || "turn transition"), { reason: "turnTransition" })
  } catch {}
}

function traceCarry(fields) {
  if (process.env.CODEX_TUI_TRACE_CARRY !== "1") return
  try {
    console.error(`[codex-tui] carry ${JSON.stringify(fields)}`)
  } catch {}
}

function isUserLikeRole(role) {
  const r = String(role || "").toLowerCase()
  return r === "user" || r === "system" || r === "developer"
}

function envInt(name, fallback) {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v > 0 ? Math.trunc(v) : fallback
}

export class CodexTuiError extends Error {
  constructor(status, message, { type = "codex_tui_error", headers = {}, code = null } = {}) {
    super(message)
    this.name = "CodexTuiError"
    this.status = status
    this.errorType = type
    this.headers = headers
    this.code = code
  }
}

function extractHttpStatus(info) {
  if (!info || typeof info !== "object") return null
  return (
    info.httpStatusCode ??
    info.httpConnectionFailed?.httpStatusCode ??
    info.responseStreamDisconnected?.httpStatusCode ??
    info.responseStreamConnectionFailed?.httpStatusCode ??
    null
  )
}

export function classifyUpstreamError(turnError, fallbackMsg = "codex turn failed") {
  const rawMessage = typeof turnError === "string" ? turnError : turnError?.message || ""
  const extraDetail = typeof turnError === "object" && turnError ? turnError.additionalDetails || "" : ""
  const msg = String(
    (/^reconnecting/i.test(rawMessage.trim()) && extraDetail)
      ? extraDetail
      : (rawMessage && extraDetail && !rawMessage.includes(extraDetail) ? `${rawMessage}: ${extraDetail}` : rawMessage || extraDetail || fallbackMsg),
  ).trim()
  const info = turnError?.codexErrorInfo || turnError?.info || null
  const httpStatus = extractHttpStatus(info)
  const low = msg.toLowerCase()

  // Extract reset seconds if present (e.g., "try again in 45s", "resets in 2h 10m")
  let resetSecs = null
  const mSec = msg.match(/(?:try again|retry|resets?)\s+in\s+(?:(\d+)\s*h\s*)?(?:(\d+)\s*m\s*)?(?:(\d+)\s*s)?/i)
  if (mSec && (mSec[1] || mSec[2] || mSec[3])) {
    resetSecs = (Number(mSec[1] || 0) * 3600) + (Number(mSec[2] || 0) * 60) + Number(mSec[3] || 0)
  }

  if (
    info === "usageLimitExceeded" ||
    httpStatus === 429 ||
    /\b429\b|rate.?limit|usage.?limit|quota|too many requests/i.test(low)
  ) {
    const headers = {}
    if (resetSecs && resetSecs > 0) headers["Retry-After"] = String(resetSecs)
    return new CodexTuiError(429, `codex-tui: ${msg}`, {
      type: "rate_limit_error",
      headers,
      code: resetSecs ? { resets_in_seconds: resetSecs } : null,
    })
  }

  if (isTransientAuthRefreshFailure(msg)) {
    return new CodexTuiError(502, `codex-tui: ${msg}`, { type: "upstream_connection_error" })
  }

  if (
    info === "unauthorized" ||
    httpStatus === 401 ||
    isPermanentAuthFailure(msg) ||
    /\b401\b|unauthorized|token.*expired/i.test(low)
  ) {
    const permanent = isPermanentAuthFailure(msg)
    return new CodexTuiError(401, `codex-tui: ${msg}`, {
      type: "authentication_error",
      ...(permanent ? { headers: { "X-Magpie-Sign-In": "expired" } } : {}),
    })
  }

  if (
    info === "contextWindowExceeded" ||
    info === "badRequest" ||
    httpStatus === 400 ||
    /\b400\b|context_length_exceeded|invalid[_ ]request|dynamic tool (?:name|input schema|namespace)|input exceeds the maximum length|remote image urls are not supported|input schema is not supported|invalid[_ ]schema|singleton null/i.test(
      low,
    )
  ) {
    const isCtx = info === "contextWindowExceeded" || /context_length_exceeded|context window/i.test(low)
    return new CodexTuiError(400, `codex-tui: ${msg}`, {
      type: "invalid_request_error",
      headers: { "x-should-retry": "false" },
      ...(isCtx ? { code: { code: "context_length_exceeded" } } : {}),
    })
  }

  if (
    httpStatus === 529 ||
    /server_is_overloaded|servers are currently overloaded|\boverloaded\b/i.test(low)
  ) {
    return new CodexTuiError(529, `codex-tui: ${msg}`, { type: "overloaded_error" })
  }

  if (
    httpStatus === 503 ||
    /service_unavailable|temporarily unavailable/i.test(low)
  ) {
    return new CodexTuiError(503, `codex-tui: ${msg}`, { type: "service_unavailable" })
  }

  if (
    info === "responseStreamConnectionFailed" ||
    info === "httpConnectionFailed" ||
    info?.httpConnectionFailed ||
    /proxy|econnrefused|etimedout|socket/i.test(low)
  ) {
    return new CodexTuiError(502, `codex-tui: ${msg}`, { type: "upstream_connection_error" })
  }

  return new CodexTuiError(502, `codex-tui: ${msg}`, { type: "upstream_error" })
}

/**
 * Manages one persistent `codex app-server` daemon per isolated account CODEX_HOME,
 * along with its live threads and parked dynamic-tool turns.
 */
export class AccountRuntime {
  constructor({ home, bin, env = process.env, proxy, extraArgs = [], spawnFn, onClose = null, canPruneLogs = null } = {}) {
    this.home = home
    this.bin = bin
    this.env = env
    this.proxy = proxy
    this.extraArgs = extraArgs
    this.spawnFn = spawnFn
    this.onClose = onClose
    this.canPruneLogs = canPruneLogs

    this.rpc = null
    this.starting = null
    this.closingPromise = null
    this.idleTimer = null
    this.draining = false
    this.closing = false
    this.busyOps = 0
    this._lastLogCheckAt = 0

    // threadId -> ThreadState
    this.threads = new Map()
    // threadId -> ActiveStep (currently streaming response to an HTTP caller)
    this.activeSteps = new Map()
    // threadId -> ParkedTurn (waiting for client to return role:"tool" results)
    this.parkedTurns = new Map()
    // threadId -> { resolve, timer } awaiting turn/completed after interrupt or fast-fail
    this.pendingInterrupts = new Map()
    // Latest live rate-limit snapshot pushed by codex app-server notifications
    this.lastRateLimits = null
    this.lastRateLimitsAt = 0
    this.lastReroute = null
  }

  _canPruneHomeLogs() {
    return typeof this.canPruneLogs === "function" ? Boolean(this.canPruneLogs(this)) : true
  }

  _checkDrainOrIdle(overrideTtlMs = null) {
    if (this.draining) {
      if (this.activeSteps.size === 0 && this.parkedTurns.size === 0 && this.busyOps === 0 && !this.starting) {
        this.close().catch(() => {})
      }
      return
    }
    if (
      this.rpc?.alive &&
      this.activeSteps.size === 0 &&
      this.parkedTurns.size === 0 &&
      this.busyOps === 0 &&
      this._canPruneHomeLogs()
    ) {
      const now = Date.now()
      const checkInterval = envInt("CODEX_TUI_LOG_CHECK_INTERVAL_MS", DEFAULT_LOG_CHECK_INTERVAL_MS)
      if (now - this._lastLogCheckAt >= checkInterval) {
        this._lastLogCheckAt = now
        const limit = this.threads.size === 0 ? maxLogDbBytes(this.env) : hardMaxLogDbBytes(this.env)
        if (limit > 0 && getCodexLogsSize(this.home).totalBytes > limit) {
          this.close().catch(() => {})
          return
        }
      }
    }
    this._bumpIdle(overrideTtlMs)
  }

  retire() {
    if (this.draining) return
    this.draining = true
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    // Abort parked turns immediately: future requests for this account route to the new
    // runtime (with the updated proxy), which will cleanly cold-replay via thread/inject_items.
    for (const ptid of [...this.parkedTurns.keys()]) {
      this._abortParked(ptid, "Account proxy changed; retiring old daemon").catch(() => {})
    }
    for (const tid of [...this.threads.keys()]) {
      if (!this.activeSteps.has(tid)) {
        this._releaseThread(tid)
      }
    }
    this._checkDrainOrIdle()
  }

  async runOp(fn, { signal, idleMs = null } = {}) {
    this.busyOps++
    try {
      const rpc = await this.ensureStarted({ signal, idleMs })
      return await fn(rpc)
    } finally {
      this.busyOps--
      this._checkDrainOrIdle(idleMs)
    }
  }

  _bumpIdle(overrideTtlMs = null) {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (this.draining || this.activeSteps.size > 0 || this.parkedTurns.size > 0 || this.busyOps > 0) return
    const defaultTtl = envInt("CODEX_TUI_DAEMON_IDLE_MS", DEFAULT_IDLE_DAEMON_MS)
    // Shorten idle TTL for accounts with no live conversation threads (e.g. disabled/idle accounts
    // only woken by periodic usage/models polls) so they don't hold ~115MB RAM indefinitely.
    const ttl =
      overrideTtlMs && overrideTtlMs > 0 && this.threads.size === 0
        ? Math.min(defaultTtl, overrideTtlMs)
        : defaultTtl
    this.idleTimer = setTimeout(() => {
      if (this.activeSteps.size === 0 && this.parkedTurns.size === 0 && this.busyOps === 0) {
        this.close().catch(() => {})
      }
    }, ttl)
    this.idleTimer.unref?.()
  }

  _releaseThread(threadId) {
    if (!threadId) return
    const wait = this.pendingInterrupts.get(threadId)
    if (wait) {
      clearTimeout(wait.timer)
      this.pendingInterrupts.delete(threadId)
      wait.resolve(false)
    }
    this.threads.delete(threadId)
    if (this.rpc?.alive) {
      this.rpc.request("thread/unsubscribe", { threadId }, { timeoutMs: 3000 }).catch(() => {})
    }
  }

  _waitForTurnDrain(threadId, { interruptTurnId = null } = {}) {
    const prev = this.pendingInterrupts.get(threadId)
    if (prev) {
      clearTimeout(prev.timer)
      this.pendingInterrupts.delete(threadId)
      prev.resolve(false)
    }
    let resolveDrain
    const ready = new Promise((res) => {
      resolveDrain = res
    })
    const timer = setTimeout(() => {
      if (this.pendingInterrupts.get(threadId)?.resolve === resolveDrain) {
        this.pendingInterrupts.delete(threadId)
        this._releaseThread(threadId)
        resolveDrain(false)
      }
    }, INTERRUPT_WAIT_MS)
    timer.unref?.()
    this.pendingInterrupts.set(threadId, { resolve: resolveDrain, timer })

    if (interruptTurnId && this.rpc?.alive) {
      this.rpc
        .request("turn/interrupt", { threadId, turnId: interruptTurnId }, { timeoutMs: INTERRUPT_WAIT_MS })
        .catch((err) => {
          // If codex already finished the turn ("no active turn to interrupt"), resolve ready immediately.
          if (/no active turn/i.test(String(err?.message || err))) {
            const cur = this.pendingInterrupts.get(threadId)
            if (cur?.resolve === resolveDrain) {
              clearTimeout(cur.timer)
              this.pendingInterrupts.delete(threadId)
              resolveDrain(true)
            }
          }
        })
    }
    return ready
  }

  async ensureStarted({ signal, idleMs = null } = {}) {
    if (this.closingPromise) {
      await this.closingPromise
    }
    if (this.rpc?.alive && this.rpc.initialized) {
      this._bumpIdle(idleMs)
      return this.rpc
    }
    if (this.starting) {
      const rpc = await this.starting
      this._bumpIdle(idleMs)
      return rpc
    }

    this.starting = (async () => {
      writeBaselineConfig(this.home)
      if (this._canPruneHomeLogs()) {
        pruneCodexLogs(this.home, { env: this.env })
      }
      const bin = this.bin || (await ensureCodex({ env: this.env, signal, allowInstall: false })).bin
      if (!bin) {
        throw new CodexTuiError(503, "codex-tui: codex CLI binary not found (install @openai/codex >= 0.180.0)")
      }
      const ver = readCodexVersion(bin) || "0.180.0"
      const rpc = new CodexRpcClient({
        bin,
        home: this.home,
        env: this.env,
        proxy: this.proxy,
        extraArgs: this.extraArgs,
        clientInfo: {
          name: process.env.CODEX_TUI_ORIGINATOR?.trim() || "codex_cli_rs",
          title: "Codex CLI",
          version: ver,
        },
        ...(this.spawnFn ? { spawnFn: this.spawnFn } : {}),
      })

      rpc.on("notification", (msg) => this._onNotification(msg))
      rpc.onServerRequest((msg) => this._onServerRequest(msg))
      rpc.on("close", (err) => this._onRpcClosed(err))

      await rpc.start({ signal })
      this.rpc = rpc
      this._bumpIdle(idleMs)
      return rpc
    })()

    try {
      return await this.starting
    } finally {
      this.starting = null
      if (this.draining) this._checkDrainOrIdle(idleMs)
    }
  }

  _onRpcClosed(err) {
    for (const [, step] of this.activeSteps) {
      step.onFatal(err || new Error("codex app-server closed unexpectedly"))
    }
    this.activeSteps.clear()
    for (const [, parked] of this.parkedTurns) {
      clearTimeout(parked.timer)
    }
    this.parkedTurns.clear()
    for (const [, wait] of this.pendingInterrupts) {
      clearTimeout(wait.timer)
      wait.resolve(false)
    }
    this.pendingInterrupts.clear()
    this.threads.clear()
    this.rpc = null
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (this.draining && typeof this.onClose === "function") {
      try {
        this.onClose(this)
      } catch {}
    }
  }

  _onNotification(msg) {
    const method = msg.method
    const params = msg.params || {}
    if (method === "account/rateLimits/updated" && params.rateLimits) {
      const rl = params.rateLimits
      if (rl.primary || rl.secondary) {
        this.lastRateLimits = {
          rateLimits: rl,
          ...(params.rateLimitsByLimitId ? { rateLimitsByLimitId: params.rateLimitsByLimitId } : {}),
        }
        this.lastRateLimitsAt = Date.now()
      }
    }
    if (method === "model/rerouted") {
      this.lastReroute = {
        at: Date.now(),
        fromModel: params.fromModel || null,
        toModel: params.toModel || null,
        reason: params.reason || null,
      }
    }
    const threadId = params.threadId || params.thread?.id
    if (!threadId) return
    if (method === "turn/completed") {
      const wait = this.pendingInterrupts.get(threadId)
      if (wait) {
        clearTimeout(wait.timer)
        this.pendingInterrupts.delete(threadId)
        wait.resolve(true)
      }
    }
    const step = this.activeSteps.get(threadId)
    if (!step) return
    step.onNotification(method, params)
  }

  _onServerRequest(msg) {
    const method = msg.method
    const params = msg.params || {}
    if (method === "item/tool/call") {
      const threadId = params.threadId
      const step = threadId ? this.activeSteps.get(threadId) : null
      if (step) {
        step.onToolCallRequest(msg.id, params)
        return true // Handled (parked until client supplies tool output)
      }
      // Unexpected orphan tool call
      this.rpc?.reply(msg.id, { success: false, errorMessage: "No active listener for dynamic tool call" })
      return true
    }
    return false
  }

  findParkedTurn(callerScope, sessionKey, incomingConvo, incomingRows, configKey, extraChatChars = 0) {
    // Trailing messages must contain 1+ `role: "tool"` messages, optionally followed by 1+ user/developer/system
    // messages (e.g. OpenAI-completions image attachments from `read` or `<system-reminder>` cues).
    if (!incomingConvo.length) return null
    let userStartIdx = incomingConvo.length
    while (userStartIdx > 0 && isUserLikeRole(incomingConvo[userStartIdx - 1]?.role)) {
      userStartIdx--
    }
    let lastNonToolIdx = userStartIdx - 1
    while (lastNonToolIdx >= 0 && String(incomingConvo[lastNonToolIdx]?.role || "").toLowerCase() === "tool") {
      lastNonToolIdx--
    }
    if (lastNonToolIdx === userStartIdx - 1) return null // No tool results preceding optional trailing user msgs
    const trailingTools = incomingConvo.slice(lastNonToolIdx + 1, userStartIdx)
    const trailingUsers = incomingConvo.slice(userStartIdx)
    const trailingCallIds = new Set(trailingTools.map((m) => String(m.tool_call_id || m.call_id || "")).filter(Boolean))
    if (!trailingCallIds.size) return null

    for (const [threadId, parked] of this.parkedTurns) {
      if (parked.callerScope !== callerScope) continue
      if (parked.configKey !== configKey) continue
      if (sessionKey && parked.sessionKey && parked.sessionKey !== sessionKey) continue
      // Match all parked callIds against trailing tool messages
      let allMatch = true
      for (const callId of parked.pendingRpcByCallId.keys()) {
        if (!trailingCallIds.has(callId)) {
          allMatch = false
          break
        }
      }
      if (!allMatch) continue
      // Verify prefix up to the assistant message that requested the tools (with tolerant row matching).
      // Because dynamic tool call_ids are cryptographically unique per turn, an exact match of all
      // parked call_ids within the same callerScope safely identifies the parked turn even if the client
      // trimmed/superseded earlier tool outputs in the prompt history.
      const prefixSlice = incomingRows.slice(0, lastNonToolIdx + 1)
      if (isClearedShareExceeded(parked.prefixRows, prefixSlice, { extraChatChars })) {
        continue
      }
      const prefixOk = isTolerantPrefixMatch(parked.prefixRows, prefixSlice, { extraChatChars })
      if (prefixOk || (sessionKey && parked.sessionKey === sessionKey) || parked.pendingRpcByCallId.size > 0) {
        return { threadId, parked, trailingTools, trailingUsers }
      }
    }
    return null
  }

  findLiveThread(callerScope, sessionKey, incomingConvo, incomingRows, configKey, extraChatChars = 0) {
    // Live continuation requires trailing message to be user/system/developer.
    if (!incomingConvo.length) return null
    if (!isUserLikeRole(incomingConvo[incomingConvo.length - 1]?.role)) return null

    let best = null
    for (const [threadId, st] of this.threads) {
      if (this.activeSteps.has(threadId) || this.parkedTurns.has(threadId) || st.claiming) continue
      if (st.callerScope !== callerScope) continue
      if (st.configKey !== configKey) continue
      if (sessionKey && st.sessionKey && st.sessionKey !== sessionKey) continue

      const storedLen = st.rows.length
      if (st.stopped) {
        // Stopped (failed/interrupted) threads may match exact retry (len === storedLen)
        // or follow-up user messages appended after the stopped message (len > storedLen).
        if (incomingRows.length < storedLen) continue
      } else {
        if (incomingRows.length <= storedLen) continue
      }
      if (!isTolerantPrefixMatch(st.rows, incomingRows, { extraChatChars })) continue
      if (incomingRows.length > storedLen) {
        const tail = incomingConvo.slice(storedLen)
        if (!tail.every((m) => isUserLikeRole(m?.role))) continue
      }
      if (
        !best ||
        st.rows.length > best.rows.length ||
        (st.rows.length === best.rows.length && st.lastUsedAt > best.lastUsedAt)
      ) {
        best = st
      }
    }
    return best
  }

  _evictOldThreads() {
    const now = Date.now()
    const maxIdleMs = envInt("CODEX_TUI_THREAD_IDLE_MS", DEFAULT_THREAD_IDLE_MS)
    const maxThreads = envInt("CODEX_TUI_MAX_THREADS", MAX_THREADS_PER_ACCOUNT)
    const candidates = [...this.threads.values()]
      .filter((t) => !this.activeSteps.has(t.threadId) && !this.parkedTurns.has(t.threadId) && !t.claiming)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)

    // 1. Always reap threads idle past maxIdleMs.
    while (candidates.length && now - candidates[0].lastUsedAt > maxIdleMs) {
      const victim = candidates.shift()
      this._releaseThread(victim.threadId)
    }

    // 2. Enforce maxThreads while preserving dedicated slots for long multi-turn threads
    //    so bursts of short one-shot calls don't evict active long conversations.
    const reservedLong = Math.min(LONG_THREAD_SLOTS, Math.floor(maxThreads / 2))
    while (this.threads.size > maxThreads && candidates.length) {
      let longTotal = 0
      for (const t of this.threads.values()) {
        if ((t.rows?.length || 0) >= LONG_THREAD_ROWS) longTotal++
      }
      let pickIdx = 0
      if (longTotal <= reservedLong) {
        const shortIdx = candidates.findIndex((t) => (t.rows?.length || 0) < LONG_THREAD_ROWS)
        if (shortIdx !== -1) pickIdx = shortIdx
      }
      const [victim] = candidates.splice(pickIdx, 1)
      this._releaseThread(victim.threadId)
    }
  }

  async _abortParked(threadId, reason = "superseded") {
    const parked = this.parkedTurns.get(threadId)
    if (!parked) return
    this.parkedTurns.delete(threadId)
    clearTimeout(parked.timer)
    if (this.rpc?.alive) {
      for (const [, rpcId] of parked.pendingRpcByCallId) {
        abortToolRpc(this.rpc, rpcId, reason)
      }
      try {
        await this.rpc.request("turn/interrupt", { threadId, turnId: parked.turnId }, { timeoutMs: 3000 })
      } catch {}
    }
    this._releaseThread(threadId)
    this._checkDrainOrIdle()
  }

  async startFreshThread(rpc, { model, baseInstructions, developerInstructions, dynamicTools, serviceTier, signal }) {
    const mode = (process.env.CODEX_TUI_ISOLATION || "auto").toLowerCase()
    const baseParams = {
      model,
      ephemeral: true,
      experimentalRawEvents: true,
      baseInstructions,
      developerInstructions,
      dynamicTools,
      ...(serviceTier ? { serviceTier } : {}),
    }

    if (mode !== "standard") {
      try {
        const res = await rpc.request(
          "thread/start",
          {
            ...baseParams,
            isolatedDynamicTools: true,
            environments: [],
            selectedCapabilityRoots: [],
          },
          { timeoutMs: 20_000, signal },
        )
        const tid = res?.thread?.id
        if (tid) return { threadId: tid, isolated: Boolean(res.isolatedDynamicTools) }
      } catch (err) {
        const msg = String(err?.message || err)
        const isolationUnsupported =
          /isolated|unknown field|environments|selectedCapabilityRoots/i.test(msg) &&
          !/dynamic tool/i.test(msg)
        if (mode === "isolated" || signal?.aborted || !isolationUnsupported) throw err
        // Fall through to standard mode only when an older server does not support explicit isolation.
      }
    }

    const res = await rpc.request(
      "thread/start",
      {
        ...baseParams,
        cwd: this.home,
        approvalPolicy: "never",
        sandbox: "read-only",
        config: {
          web_search: "disabled",
          features: {
            shell_tool: false,
            unified_exec: false,
            apps: false,
            plugins: false,
            view_image: false,
            sleep_tool: false,
            memories: false,
            goals: false,
            multi_agent: false,
            image_generation: false,
            browser_use: false,
            computer_use: false,
            code_mode_host: false,
          },
        },
      },
      { timeoutMs: 20_000, signal },
    )
    const tid = res?.thread?.id
    if (!tid) throw new CodexTuiError(502, "codex-tui: thread/start returned no thread id")
    return { threadId: tid, isolated: false }
  }

  /**
   * Execute one OpenAI Chat Completions request (streaming or non-streaming) on this account.
   * Returns a standard Fetch `Response`.
   */
  async handleChatCompletion(body, { callerScope = "", sessionKey = "", effortHeader = null, signal } = {}) {
    if (!body || typeof body !== "object") {
      throw new CodexTuiError(400, "codex-tui: request body must be a JSON object", {
        type: "invalid_request_error",
      })
    }

    const stream = body.stream === true
    const rawModel = String(body.model || "gpt-6.3-astra")
    const model = normalizeModelId(rawModel)
    const effort = extractReasoningEffort(body, effortHeader)
    const summary = extractReasoningSummary(body, effort)
    const serviceTier = extractServiceTier(body)
    const outputSchema = body.response_format?.type === "json_schema" ? body.response_format.json_schema?.schema : null

    const { baseInstructions, developerInstructions: rawDevInstructions, convo } = extractInstructions(body.messages)
    if (!convo.length) {
      throw new CodexTuiError(400, "codex-tui: messages must contain at least one non-system message", {
        type: "invalid_request_error",
      })
    }

    const toolChoicePlan = applyToolChoice(body.tools, body.tool_choice)
    const toolSpec = normalizeDynamicTools(toolChoicePlan.tools)
    let toolHint = toolChoicePlan.hint
    if (toolChoicePlan.mode === "function" && toolChoicePlan.forcedName) {
      // Reference the upstream (possibly aliased) tool name so the model matches its actual dynamicTools schema.
      const upstreamName = toolSpec.toUpstream.get(toolChoicePlan.forcedName) || toolChoicePlan.forcedName
      toolHint = `You must call the \`${upstreamName}\` tool for this request.`
    }
    const developerInstructions = toolHint
      ? [rawDevInstructions, toolHint].filter(Boolean).join("\n\n")
      : rawDevInstructions
    const rows = buildMessageRows(convo)
    const extraChatChars = baseInstructions.length + developerInstructions.length
    const ephemeralSideCall = isEphemeralSideCall({
      developerInstructions,
      convo,
      outputSchema,
      clientMetadata: body.client_metadata,
    })
    const configKey = sha256(
      JSON.stringify({
        model,
        baseInstructions,
        developerInstructions,
        toolsSig: toolSpec.signature,
      }),
    )

    this.busyOps++
    try {
      const rpc = await this.ensureStarted({ signal })
      const completionId = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`
      const created = Math.floor(Date.now() / 1000)

      // Decide path:
      //   A) Resume parked turn with tool outputs
      //   B) Continue existing live (or cleanly stopped) thread (skipped for ephemeral side calls)
      //   C) Create fresh thread (+ thread/inject_items for prior history) and start turn
      const parkedMatch = ephemeralSideCall
        ? null
        : this.findParkedTurn(callerScope, sessionKey, convo, rows, configKey, extraChatChars)
      let threadId = null
      let mode = "fresh"
      let carryReason = "fresh"
      let resumeTurnId = null
      let continueFromIdx = 0
      let continueStopped = null
      let stoppedRetries = 0
      let claimedLive = null

      if (parkedMatch) {
        mode = "resume_tools"
        carryReason = "parked_match"
        threadId = parkedMatch.threadId
        resumeTurnId = parkedMatch.parked.turnId
        clearTimeout(parkedMatch.parked.timer)
        this.parkedTurns.delete(threadId)
      } else {
        // Only abort a stale parked turn under the same (callerScope, sessionKey) when configKey also matches
        // and the new request isn't an ephemeral side call (prevents background helper requests with modified
        // prompts from killing the main conversation's in-flight parked tool turn).
        if (
          !ephemeralSideCall &&
          sessionKey &&
          toolChoicePlan.mode !== "none" &&
          toolSpec.dynamicTools.length > 0
        ) {
          for (const [ptid, pt] of [...this.parkedTurns.entries()]) {
            if (pt.callerScope === callerScope && pt.sessionKey === sessionKey && pt.configKey === configKey) {
              await this._abortParked(ptid, "Client started a new turn without completing tool call")
            }
          }
        }
        const live = ephemeralSideCall
          ? null
          : this.findLiveThread(callerScope, sessionKey, convo, rows, configKey, extraChatChars)
        let useLive = false
        if (live) {
          live.claiming = true
          claimedLive = live
          try {
            if (live.ready) {
              const drained = await new Promise((resolve, reject) => {
                if (signal?.aborted) {
                  reject(new CodexTuiError(499, "codex-tui: request aborted by client", { type: "cancelled_error" }))
                  return
                }
                const onAb = () => reject(new CodexTuiError(499, "codex-tui: request aborted by client", { type: "cancelled_error" }))
                signal?.addEventListener("abort", onAb, { once: true })
                live.ready.then(
                  (ok) => {
                    signal?.removeEventListener("abort", onAb)
                    resolve(ok)
                  },
                  () => {
                    signal?.removeEventListener("abort", onAb)
                    resolve(false)
                  },
                )
              })
              if (drained && rpc.alive && this.threads.has(live.threadId)) {
                live.ready = null
                useLive = true
              }
            } else if (rpc.alive && this.threads.has(live.threadId)) {
              useLive = true
            }
          } catch (err) {
            live.claiming = false
            claimedLive = null
            throw err
          }
          if (!useLive) {
            live.claiming = false
            claimedLive = null
          }
        }

        if (useLive && claimedLive) {
          mode = "continue"
          carryReason = continueStopped ? `stopped_${continueStopped}` : "live_match"
          threadId = claimedLive.threadId
          continueFromIdx = claimedLive.rows.length
          continueStopped = claimedLive.stopped || null
          stoppedRetries = claimedLive.stopped ? (claimedLive.stoppedRetries || 0) + 1 : 0
        } else {
          mode = "fresh"
          carryReason = ephemeralSideCall ? "ephemeral_side_call" : live ? "live_not_ready" : "no_live_match"
          const started = await this.startFreshThread(rpc, {
            model,
            baseInstructions,
            developerInstructions,
            dynamicTools: toolSpec.dynamicTools,
            serviceTier,
            signal,
          })
          threadId = started.threadId
        }
      }

      traceCarry({
        mode,
        reason: carryReason,
        convoLen: convo.length,
        ephemeralSideCall,
        threads: this.threads.size,
        parked: this.parkedTurns.size,
      })

      const stepRunner = this._createStepRunner({
        rpc,
        threadId,
        turnId: resumeTurnId,
        completionId,
        created,
        responseModel: rawModel,
        model,
        effort,
        summary,
        serviceTier,
        outputSchema,
        baseInstructions,
        developerInstructions,
        callerScope,
        sessionKey,
        configKey,
        toolSpec,
        convo,
        rows,
        mode,
        ephemeralSideCall,
        continueFromIdx,
        continueStopped,
        stoppedRetries,
        claimedLive,
        parkedMatch,
        stream,
        signal,
      })

      if (!stream) {
        return await stepRunner.runNonStreaming()
      }
      return await stepRunner.runStreaming()
    } finally {
      this.busyOps--
      this._checkDrainOrIdle()
    }
  }

  _createStepRunner(ctx) {
    const self = this
    const {
      rpc,
      completionId,
      created,
      responseModel,
      model,
      effort,
      summary,
      serviceTier,
      outputSchema,
      baseInstructions,
      developerInstructions,
      callerScope,
      sessionKey,
      configKey,
      toolSpec,
      convo,
      rows,
      ephemeralSideCall = false,
      continueFromIdx,
      continueStopped,
      stoppedRetries,
      claimedLive,
      parkedMatch,
      signal,
    } = ctx

    let threadId = ctx.threadId
    let mode = ctx.mode
    let turnId = ctx.turnId || null
    let turnStarted = mode === "resume_tools"
    let finished = false
    let sentRole = false
    let authRetryCount = 0
    let overloadedRetryCount = 0
    let accText = ""
    let accReasoning = ""
    let latestStepUsage = null
    let sawStepResponseItem = false
    let reroutedModel = null
    let reroutedReason = null

    // Deterministic parallel tool-call tracking for the current upstream model step:
    const expectedCallIds = [] // ordered call_ids from rawResponseItem/completed (function_call)
    let rawResponseDone = false
    const receivedToolReqs = new Map() // callId -> { rpcId, params }
    let fallbackToolTimer = null
    let turnTimeoutTimer = null
    let idleTimeoutTimer = null

    let emitSse = null // set in streaming mode
    let resolveDone = null
    let rejectDone = null

    const cleanup = ({ scheduleCheck = true } = {}) => {
      if (fallbackToolTimer) {
        clearTimeout(fallbackToolTimer)
        fallbackToolTimer = null
      }
      if (turnTimeoutTimer) {
        clearTimeout(turnTimeoutTimer)
        turnTimeoutTimer = null
      }
      if (idleTimeoutTimer) {
        clearTimeout(idleTimeoutTimer)
        idleTimeoutTimer = null
      }
      if (claimedLive) claimedLive.claiming = false
      if (signal && onAbort) signal.removeEventListener("abort", onAbort)
      self.activeSteps.delete(threadId)
      if (scheduleCheck) self._checkDrainOrIdle()
    }

    const canKeepStopped = (err) =>
      !self.draining &&
      !ephemeralSideCall &&
      mode !== "resume_tools" &&
      turnStarted &&
      !sawStepResponseItem &&
      !sentRole &&
      receivedToolReqs.size === 0 &&
      rpc.alive &&
      stoppedRetries < MAX_STOPPED_RETRIES &&
      (!err || (err.status !== 400 && err.status !== 401)) &&
      convo.length > 0 &&
      isUserLikeRole(convo[convo.length - 1]?.role)

    const preserveOrReleaseThread = ({ interrupted = false, waitTurnDrain = false, err = null } = {}) => {
      if (canKeepStopped(err)) {
        const ready =
          (interrupted && turnId) || waitTurnDrain
            ? self._waitForTurnDrain(threadId, { interruptTurnId: interrupted ? turnId : null })
            : null
        self.threads.set(threadId, {
          threadId,
          callerScope,
          sessionKey,
          configKey,
          rows: trimRowSamples(rows),
          stopped: interrupted ? "interrupted" : "failed",
          stoppedRetries,
          ready,
          claiming: false,
          lastUsedAt: Date.now(),
        })
        self._evictOldThreads()
        return
      }
      if (interrupted && turnId && rpc.alive) {
        rpc.request("turn/interrupt", { threadId, turnId }, { timeoutMs: INTERRUPT_WAIT_MS }).catch(() => {})
      }
      self._releaseThread(threadId)
    }

    const armIdleWatchdog = () => {
      if (idleTimeoutTimer) clearTimeout(idleTimeoutTimer)
      const idleMs = envInt("CODEX_TUI_IDLE_TIMEOUT_MS", DEFAULT_IDLE_TIMEOUT_MS)
      idleTimeoutTimer = setTimeout(() => {
        if (finished) return
        finished = true
        cleanup()
        const err = new CodexTuiError(
          504,
          `codex-tui: stream stalled with no progress for ${Math.round(idleMs / 1000)}s`,
          { type: "timeout_error" },
        )
        preserveOrReleaseThread({ interrupted: true, err })
        rejectDone(err)
      }, idleMs)
      idleTimeoutTimer.unref?.()
    }

    const pushDelta = (delta) => {
      if (!emitSse) return
      const payload = sentRole ? delta : { role: "assistant", ...delta }
      sentRole = true
      emitSse(formatSseChunk({ id: completionId, created, model: responseModel, delta: payload }))
    }

    const flushToolCallsAndPark = () => {
      if (finished) return
      finished = true
      cleanup({ scheduleCheck: false })

      // Order tool calls deterministically by expectedCallIds first, then arrival order.
      const orderedIds = []
      for (const cid of expectedCallIds) {
        if (receivedToolReqs.has(cid)) orderedIds.push(cid)
      }
      for (const cid of receivedToolReqs.keys()) {
        if (!orderedIds.includes(cid)) orderedIds.push(cid)
      }

      const pendingRpcByCallId = new Map()
      const openaiToolCalls = orderedIds.map((callId, index) => {
        const { rpcId, params } = receivedToolReqs.get(callId)
        pendingRpcByCallId.set(callId, rpcId)
        const upstreamName = String(params.tool || "")
        const clientName = toolSpec.toClient.get(upstreamName) || upstreamName
        const argsStr = typeof params.arguments === "string" ? params.arguments : JSON.stringify(params.arguments ?? {})
        return {
          index,
          id: callId,
          type: "function",
          function: {
            name: clientName,
            arguments: argsStr,
          },
        }
      })

      // Record assistant tool_calls row metadata so the next request's prefix matches cleanly.
      const assistantMsg = {
        role: "assistant",
        content: accText || null,
        tool_calls: openaiToolCalls.map(({ id, type, function: fn }) => ({ id, type, function: fn })),
      }
      const prefixRows = trimRowSamples(buildMessageRows([...convo, assistantMsg]))

      if (self.draining || ephemeralSideCall) {
        // Runtime is draining after a proxy change, or this is a one-shot ephemeral side call:
        // return tool_calls cleanly without parking on a doomed/throwaway thread.
        if (rpc.alive) {
          const why = self.draining
            ? "Account proxy changed; retiring old daemon"
            : "Ephemeral side call finished"
          for (const [, rpcId] of pendingRpcByCallId) {
            abortToolRpc(rpc, rpcId, why)
          }
          if (turnId) {
            rpc.request("turn/interrupt", { threadId, turnId }, { timeoutMs: INTERRUPT_WAIT_MS }).catch(() => {})
          }
        }
        self._releaseThread(threadId)
      } else {
        // Enforce global per-account parkedTurns FIFO cap so abandoned tool waits never grow unboundedly.
        const maxParked = envInt("CODEX_TUI_MAX_PARKED", DEFAULT_MAX_PARKED)
        while (self.parkedTurns.size >= maxParked) {
          const oldestId = self.parkedTurns.keys().next().value
          if (!oldestId) break
          self._abortParked(oldestId, "Evicted oldest parked turn (max parked limit reached)").catch(() => {})
        }

        const baseParkMs = envInt("CODEX_TUI_PARK_TIMEOUT_MS", DEFAULT_PARK_TIMEOUT_MS)
        const finalOnly =
          openaiToolCalls.length > 0 && openaiToolCalls.every((tc) => FINAL_TOOLS.has(tc.function.name))
        const parkTimeoutMs = finalOnly
          ? Math.min(envInt("CODEX_TUI_FINAL_GRACE_MS", DEFAULT_FINAL_GRACE_MS), baseParkMs)
          : baseParkMs
        const parkTimer = setTimeout(() => {
          self._abortParked(threadId, "Dynamic tool call timed out waiting for client result").catch(() => {})
        }, parkTimeoutMs)
        parkTimer.unref?.()

        self.parkedTurns.set(threadId, {
          threadId,
          turnId,
          callerScope,
          sessionKey,
          configKey,
          toolSpec,
          pendingRpcByCallId,
          prefixRows,
          timer: parkTimer,
          parkedAt: Date.now(),
        })
      }

      const usage = formatOpenAIUsage(latestStepUsage)
      if (emitSse) {
        for (const tc of openaiToolCalls) {
          pushDelta({ tool_calls: [tc] })
        }
        emitSse(formatSseChunk({ id: completionId, created, model: responseModel, delta: {}, finishReason: "tool_calls", usage }))
        emitSse("data: [DONE]\n\n")
      }
      resolveDone({
        content: accText,
        reasoningContent: accReasoning,
        toolCalls: openaiToolCalls.map(({ id, type, function: fn }) => ({ id, type, function: fn })),
        finishReason: "tool_calls",
        usage,
        reroutedModel,
        reroutedReason,
      })
      self._checkDrainOrIdle()
    }

    const maybeFlushTools = () => {
      if (finished || receivedToolReqs.size === 0) return
      if (rawResponseDone) {
        const allArrived =
          expectedCallIds.length === 0 || expectedCallIds.every((cid) => receivedToolReqs.has(cid))
        if (allArrived) {
          flushToolCallsAndPark()
          return
        }
        // rawResponse/completed already arrived; wait briefly for any remaining item/tool/call dispatch.
        clearTimeout(fallbackToolTimer)
        fallbackToolTimer = setTimeout(() => {
          flushToolCallsAndPark()
        }, TOOL_AFTER_RESPONSE_SETTLE_MS)
        return
      }
      // Wait for rawResponse/completed so we capture ALL parallel tool calls AND exact step usage.
      // Only arm a long safety-net timer in case a server build omits rawResponse/completed.
      clearTimeout(fallbackToolTimer)
      fallbackToolTimer = setTimeout(() => {
        flushToolCallsAndPark()
      }, TOOL_NO_RAW_RESPONSE_FALLBACK_MS)
      fallbackToolTimer.unref?.()
    }

    const handleClassifiedError = (rawErr, { interrupted = false, waitTurnDrain = false } = {}) => {
      const err = rawErr instanceof CodexTuiError ? rawErr : classifyUpstreamError(rawErr)
      const recycleDaemon =
        (err.status === 401 || err.errorType === "upstream_connection_error") &&
        self.activeSteps.size === 0 &&
        self.parkedTurns.size === 0
      if (recycleDaemon) {
        self._releaseThread(threadId)
        self.close().catch(() => {})
      } else {
        preserveOrReleaseThread({ interrupted, waitTurnDrain, err })
      }
      rejectDone(err)
    }

    const finishTextTurn = (turnObj) => {
      if (finished) return
      finished = true
      cleanup({ scheduleCheck: false })

      const status = turnObj?.status
      if (status === "failed") {
        handleClassifiedError(turnObj?.error, { interrupted: false, waitTurnDrain: false })
        self._checkDrainOrIdle()
        return
      }
      if (status === "interrupted") {
        const err = new CodexTuiError(499, "codex-tui: turn was interrupted", { type: "cancelled_error" })
        preserveOrReleaseThread({ interrupted: false, waitTurnDrain: false, err })
        rejectDone(err)
        self._checkDrainOrIdle()
        return
      }

      // Extract final text from turn items if no deltas arrived (defensive)
      if (!accText && Array.isArray(turnObj?.items)) {
        const texts = turnObj.items
          .filter((it) => it?.type === "agentMessage" && typeof it.text === "string")
          .map((it) => it.text)
        if (texts.length) accText = texts.join("")
      }

      if (self.draining || ephemeralSideCall) {
        self._releaseThread(threadId)
      } else {
        // Save live thread state for zero-replay continuation on the next user turn!
        const assistantMsg = { role: "assistant", content: accText }
        const nextRows = trimRowSamples(buildMessageRows([...convo, assistantMsg]))
        self.threads.set(threadId, {
          threadId,
          callerScope,
          sessionKey,
          configKey,
          rows: nextRows,
          stopped: null,
          stoppedRetries: 0,
          ready: null,
          claiming: false,
          lastUsedAt: Date.now(),
        })
        self._evictOldThreads()
      }

      const usage = formatOpenAIUsage(latestStepUsage)
      if (emitSse) {
        if (!sentRole) {
          pushDelta({ content: accText })
        }
        emitSse(formatSseChunk({ id: completionId, created, model: responseModel, delta: {}, finishReason: "stop", usage }))
        emitSse("data: [DONE]\n\n")
      }
      resolveDone({
        content: accText,
        reasoningContent: accReasoning,
        toolCalls: null,
        finishReason: "stop",
        usage,
        reroutedModel,
        reroutedReason,
      })
      self._checkDrainOrIdle()
    }

    const onAbort = () => {
      if (finished) return
      finished = true
      cleanup()
      // Fail any tool requests already received in this step cleanly & interrupt the turn.
      for (const [, { rpcId }] of receivedToolReqs) {
        abortToolRpc(rpc, rpcId, "Client aborted request")
      }
      const err = new CodexTuiError(499, "codex-tui: request aborted by client", { type: "cancelled_error" })
      preserveOrReleaseThread({ interrupted: true, err })
      rejectDone(err)
    }

    const step = {
      onNotification(method, params) {
        if (finished) return
        switch (method) {
          case "turn/started":
            turnStarted = true
            if (params.turn?.id) turnId = params.turn.id
            armIdleWatchdog()
            break
          case "item/started":
            armIdleWatchdog()
            break
          case "model/rerouted":
            reroutedModel = params.toModel || null
            reroutedReason = params.reason || null
            break
          case "item/reasoning/summaryPartAdded": {
            armIdleWatchdog()
            if (Number(params.summaryIndex) > 0 && accReasoning.length > 0 && !accReasoning.endsWith("\n\n")) {
              accReasoning += "\n\n"
              pushDelta({ reasoning_content: "\n\n" })
            }
            break
          }
          case "item/reasoning/summaryTextDelta":
          case "item/reasoning/textDelta": {
            const d = typeof params.delta === "string" ? params.delta : ""
            if (d) {
              armIdleWatchdog()
              sawStepResponseItem = true
              accReasoning += d
              pushDelta({ reasoning_content: d })
            }
            break
          }
          case "item/agentMessage/delta": {
            const d = typeof params.delta === "string" ? params.delta : ""
            if (d) {
              armIdleWatchdog()
              sawStepResponseItem = true
              accText += d
              pushDelta({ content: d })
            }
            break
          }
          case "rawResponseItem/completed": {
            armIdleWatchdog()
            const it = params.item
            if (it?.type === "function_call" && it.call_id) {
              sawStepResponseItem = true
              if (!expectedCallIds.includes(it.call_id)) expectedCallIds.push(it.call_id)
            } else if (it?.type === "reasoning" || (it?.type === "message" && it.role === "assistant")) {
              sawStepResponseItem = true
            }
            break
          }
          case "rawResponse/completed": {
            armIdleWatchdog()
            rawResponseDone = true
            sawStepResponseItem = true
            if (params.usage) latestStepUsage = params.usage
            if (receivedToolReqs.size > 0) maybeFlushTools()
            break
          }
          case "thread/tokenUsage/updated": {
            // Ignore the immediate previous-step tokenUsage emitted right after dynamic_tool_response
            // before this step's own model response begins; prefer rawResponse/completed when present.
            if (!latestStepUsage && (sawStepResponseItem || rawResponseDone) && params.tokenUsage?.last) {
              latestStepUsage = params.tokenUsage.last
            }
            break
          }
          case "error": {
            if (!params.error) break
            const errInfo = params.error.codexErrorInfo || params.error.info || null
            const httpStatus = extractHttpStatus(errInfo)
            const fastFailRateLimit =
              !sentRole && (errInfo === "usageLimitExceeded" || httpStatus === 429)
            let fastFailAuth = false
            if (!sentRole && (errInfo === "unauthorized" || httpStatus === 401)) {
              authRetryCount++
              // Allow 1 internal retry for automatic token refresh; fail fast on subsequent 401.
              if (authRetryCount >= 2) fastFailAuth = true
            }
            let fastFailOverloaded = false
            if (!sentRole && (httpStatus === 529 || httpStatus === 503)) {
              overloadedRetryCount++
              // Allow 1 internal retry on transient overload; then fail fast so gateway can fail over.
              if (overloadedRetryCount >= 2) fastFailOverloaded = true
            }
            if (params.willRetry === false || fastFailRateLimit || fastFailAuth || fastFailOverloaded) {
              finished = true
              cleanup()
              const needInterrupt = params.willRetry !== false
              handleClassifiedError(params.error, {
                interrupted: needInterrupt,
                waitTurnDrain: !needInterrupt,
              })
            }
            break
          }
          case "turn/completed": {
            finishTextTurn(params.turn)
            break
          }
        }
      },
      onToolCallRequest(rpcId, params) {
        if (finished) {
          try {
            rpc.reply(rpcId, { success: false, errorMessage: "Turn already finished" })
          } catch {}
          return
        }
        armIdleWatchdog()
        sawStepResponseItem = true
        if (params.turnId && !turnId) turnId = params.turnId
        const callId = String(params.callId || `call_${rpcId}`)
        receivedToolReqs.set(callId, { rpcId, params })
        maybeFlushTools()
      },
      onFatal(err) {
        if (finished) return
        finished = true
        cleanup()
        rejectDone(new CodexTuiError(502, `codex-tui: ${err?.message || err}`, { type: "upstream_error" }))
      },
    }

    const triggerExecution = async () => {
      self.activeSteps.set(threadId, step)
      if (claimedLive) claimedLive.claiming = false
      const timeoutMs = envInt("CODEX_TUI_TURN_TIMEOUT_MS", DEFAULT_TURN_TIMEOUT_MS)
      turnTimeoutTimer = setTimeout(() => {
        if (finished) return
        finished = true
        cleanup()
        const err = new CodexTuiError(504, `codex-tui: turn timed out after ${Math.round(timeoutMs / 1000)}s`, {
          type: "timeout_error",
        })
        preserveOrReleaseThread({ interrupted: true, err })
        rejectDone(err)
      }, timeoutMs)
      turnTimeoutTimer.unref?.()
      armIdleWatchdog()

      if (signal) {
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener("abort", onAbort, { once: true })
      }

      if (mode === "resume_tools") {
        // If the client appended trailing user/developer/system messages after `role: "tool"` (e.g. omp
        // image attachments or `<system-reminder>` cues), steer them into the active turn AFTER registering
        // activeSteps and BEFORE replying to `item/tool/call` so prompt_cache_key stays intact.
        let steered = true
        if (parkedMatch.trailingUsers?.length) {
          const steerInputs = parkedMatch.trailingUsers.flatMap((u) => messageToTurnInputs(u))
          try {
            if (!turnId) throw new Error("missing active turnId for turn/steer")
            await rpc.request(
              "turn/steer",
              { threadId, expectedTurnId: turnId, input: steerInputs },
              { timeoutMs: 15_000, signal },
            )
          } catch (err) {
            if (signal?.aborted) throw err
            steered = false
            for (const [, rpcId] of parkedMatch.parked.pendingRpcByCallId) {
              abortToolRpc(rpc, rpcId, "Falling back to fresh thread replay")
            }
            if (turnId && rpc.alive) {
              try {
                await rpc.request("turn/interrupt", { threadId, turnId }, { timeoutMs: 3000 })
              } catch {}
            }
            self.activeSteps.delete(threadId)
            self._releaseThread(threadId)
            const started = await self.startFreshThread(rpc, {
              model,
              baseInstructions,
              developerInstructions,
              dynamicTools: toolSpec.dynamicTools,
              serviceTier,
              signal,
            })
            threadId = started.threadId
            turnId = null
            mode = "fresh"
            self.activeSteps.set(threadId, step)
          }
        }
        if (steered) {
          // Reply to every parked item/tool/call JSON-RPC ServerRequest in order.
          const msgByCallId = new Map()
          for (const tm of parkedMatch.trailingTools) {
            const cid = String(tm.tool_call_id || tm.call_id || "")
            if (cid) msgByCallId.set(cid, tm)
          }
          for (const [callId, rpcId] of parkedMatch.parked.pendingRpcByCallId) {
            const tm = msgByCallId.get(callId)
            const payload = tm ? extractToolResultPayload(tm) : { success: false, errorMessage: "Missing tool output" }
            rpc.reply(rpcId, payload)
          }
          return
        }
      }

      if (mode === "fresh") {
        // Split history vs final user-like turn:
        // If convo ends with a user/developer/system message, inject convo[0..-2] and send convo[-1] in turn/start.
        // If convo ends with tool/assistant (e.g. cold replay after tool result), inject all convo items and send a minimal continuation cue.
        const last = convo[convo.length - 1]
        const lastIsUser = isUserLikeRole(last?.role)
        const historyMsgs = lastIsUser ? convo.slice(0, -1) : convo
        if (historyMsgs.length > 0) {
          const items = messagesToInjectItems(historyMsgs, toolSpec.toUpstream)
          if (items.length > 0) {
            await rpc.request("thread/inject_items", { threadId, items }, { timeoutMs: 30_000, signal })
          }
        }
        const turnInput = lastIsUser
          ? messageToTurnInputs(last)
          : [{ type: "text", text: "Continue based on the tool outputs and conversation history above." }]
        const res = await rpc.request(
          "turn/start",
          {
            threadId,
            input: turnInput,
            model,
            ...(effort ? { effort } : {}),
            ...(summary ? { summary } : {}),
            ...(serviceTier ? { serviceTier } : {}),
            ...(outputSchema ? { outputSchema } : {}),
          },
          { timeoutMs: 20_000, signal },
        )
        turnStarted = true
        if (res?.turn?.id) turnId = res.turn.id
        return
      }

      // mode === "continue"
      const tail = convo.slice(continueFromIdx)
      let turnInput
      if (tail.length > 0) {
        turnInput = tail.flatMap((m) => messageToTurnInputs(m))
      } else if (continueStopped === "interrupted") {
        // After turn/interrupt, codex-rs appends a <turn_aborted> marker; prompt it cleanly to answer the last turn.
        turnInput = [{ type: "text", text: "The previous turn was interrupted before responding. Please answer my last request above." }]
      } else if (continueStopped === "failed") {
        // After status:"failed", the user turn is already in codex-rs history with zero assistant output;
        // sending empty input[] retries with byte-identical upstream history & prompt_cache_key.
        turnInput = []
      } else {
        turnInput = messageToTurnInputs(convo[convo.length - 1])
      }
      const res = await rpc.request(
        "turn/start",
        {
          threadId,
          input: turnInput,
          model,
          ...(effort ? { effort } : {}),
          ...(summary ? { summary } : {}),
          ...(serviceTier ? { serviceTier } : {}),
          ...(outputSchema ? { outputSchema } : {}),
        },
        { timeoutMs: 20_000, signal },
      )
      turnStarted = true
      if (res?.turn?.id) turnId = res.turn.id
    }

    return {
      async runNonStreaming() {
        const donePromise = new Promise((res, rej) => {
          resolveDone = res
          rejectDone = rej
        })
        try {
          await triggerExecution()
        } catch (err) {
          if (!finished) {
            finished = true
            cleanup()
          }
          throw err instanceof CodexTuiError ? err : classifyUpstreamError(err)
        }
        const result = await donePromise
        const headers = { "Content-Type": "application/json" }
        if (result.reroutedModel) {
          headers["X-Codex-Rerouted-Model"] = result.reroutedModel
          if (result.reroutedReason) headers["X-Codex-Rerouted-Reason"] = String(result.reroutedReason)
        }
        const payload = formatChatCompletion({
          id: completionId,
          created,
          model: responseModel,
          content: result.content,
          reasoningContent: result.reasoningContent,
          toolCalls: result.toolCalls,
          finishReason: result.finishReason,
          usage: result.usage,
        })
        return new Response(JSON.stringify(payload), { status: 200, headers })
      },

      async runStreaming() {
        const encoder = new TextEncoder()
        let keepaliveTimer = null

        const donePromise = new Promise((res, rej) => {
          resolveDone = res
          rejectDone = rej
        })

        // Buffer any early deltas until stream controller starts, and allow fast upstream errors
        // (401/429/400) occurring before the first chunk to return proper HTTP error status codes.
        const earlyChunks = []
        let controllerRef = null
        let notifyFirstChunk = null
        const firstChunkPromise = new Promise((resolve) => {
          notifyFirstChunk = resolve
        })

        emitSse = (chunkStr) => {
          if (notifyFirstChunk) {
            const fn = notifyFirstChunk
            notifyFirstChunk = null
            fn()
          }
          if (controllerRef) {
            try {
              controllerRef.enqueue(encoder.encode(chunkStr))
            } catch {}
          } else {
            earlyChunks.push(chunkStr)
          }
        }

        try {
          await triggerExecution()
        } catch (err) {
          if (!finished) {
            finished = true
            cleanup()
          }
          throw err instanceof CodexTuiError ? err : classifyUpstreamError(err)
        }

        // Wait briefly for either the first output chunk, fast completion, or an immediate upstream error.
        const earlyFailMs = envInt("CODEX_TUI_EARLY_FAIL_MS", DEFAULT_EARLY_FAIL_MS)
        let earlyTimer = null
        const earlyOutcome = await Promise.race([
          firstChunkPromise.then(() => ({ kind: "chunk" })),
          donePromise.then(
            () => ({ kind: "done" }),
            (err) => ({ kind: "error", err }),
          ),
          new Promise((resolve) => {
            earlyTimer = setTimeout(() => resolve({ kind: "timeout" }), earlyFailMs)
          }),
        ])
        clearTimeout(earlyTimer)
        if (earlyOutcome.kind === "error" && earlyChunks.length === 0) {
          throw earlyOutcome.err instanceof CodexTuiError ? earlyOutcome.err : classifyUpstreamError(earlyOutcome.err)
        }

        const bodyStream = new ReadableStream({
          start(controller) {
            controllerRef = controller
            for (const c of earlyChunks) {
              try {
                controller.enqueue(encoder.encode(c))
              } catch {}
            }
            earlyChunks.length = 0

            const kaMs = envInt("CODEX_TUI_KEEPALIVE_MS", DEFAULT_KEEPALIVE_MS)
            keepaliveTimer = setInterval(() => {
              if (finished || !controllerRef) return
              try {
                controller.enqueue(encoder.encode(": working\n\n"))
              } catch {}
            }, kaMs)
            keepaliveTimer.unref?.()

            donePromise
              .then(() => {
                clearInterval(keepaliveTimer)
                controllerRef = null
                try {
                  controller.close()
                } catch {}
              })
              .catch((err) => {
                clearInterval(keepaliveTimer)
                controllerRef = null
                const msg = err?.message || String(err)
                const errPayload = {
                  error: {
                    message: msg,
                    type: err?.errorType || "codex_tui_error",
                    ...(err?.code && typeof err.code === "object" ? err.code : {}),
                  },
                }
                try {
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(errPayload)}\n\n`))
                  controller.enqueue(encoder.encode("data: [DONE]\n\n"))
                  controller.close()
                } catch {}
              })
          },
          cancel() {
            clearInterval(keepaliveTimer)
            controllerRef = null
            onAbort()
          },
        })

        return new Response(bodyStream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          },
        })
      },
    }
  }

  async close() {
    if (this.closingPromise) return await this.closingPromise
    const run = (async () => {
      if (this.idleTimer) {
        clearTimeout(this.idleTimer)
        this.idleTimer = null
      }
      for (const [, parked] of this.parkedTurns) {
        clearTimeout(parked.timer)
      }
      this.parkedTurns.clear()
      this.threads.clear()
      const hadRpc = Boolean(this.rpc)
      if (this.rpc) {
        const r = this.rpc
        this.rpc = null
        this.closing = true
        try {
          await r.close()
        } finally {
          this.closing = false
        }
      }
      if (typeof this.onClose === "function") {
        try {
          this.onClose(this)
        } catch {}
      }
      // Prune diagnostic logs_*.sqlite* only after the daemon has fully exited and no other runtime owns `home`.
      if ((hadRpc || !this.draining) && this._canPruneHomeLogs()) {
        pruneCodexLogs(this.home, { env: this.env })
      }
    })()
    this.closingPromise = run
    try {
      await run
    } finally {
      if (this.closingPromise === run) this.closingPromise = null
    }
  }
}

export class AccountPool {
  constructor({ env = process.env, extraArgs = [], spawnFn } = {}) {
    this.env = env
    this.extraArgs = extraArgs
    this.spawnFn = spawnFn
    this.runtimes = new Map() // home -> AccountRuntime
    this.draining = new Set() // retired AccountRuntimes draining in-flight turns after proxy change
  }

  hasOtherLiveRuntime(home, excludeRt) {
    const cur = this.runtimes.get(home)
    if (cur && cur !== excludeRt && (cur.rpc?.alive || cur.starting || cur.closing)) return true
    for (const d of this.draining) {
      if (d !== excludeRt && d.home === home && (d.rpc?.alive || d.starting || d.closing)) return true
    }
    return false
  }

  _retire(home, rt) {
    if (this.runtimes.get(home) === rt) {
      this.runtimes.delete(home)
    }
    this.draining.add(rt)
    rt.retire()
  }

  get(home, { bin, proxy } = {}) {
    let rt = this.runtimes.get(home)
    if (rt && proxy !== undefined) {
      const mismatch = rt.proxy !== proxy
      if (mismatch) {
        const idleNotStarted =
          !rt.rpc && !rt.starting && rt.activeSteps.size === 0 && rt.parkedTurns.size === 0 && rt.busyOps === 0
        if (idleNotStarted) {
          rt.proxy = proxy
        } else {
          this._retire(home, rt)
          rt = null
        }
      }
    }
    if (!rt) {
      rt = new AccountRuntime({
        home,
        bin,
        env: this.env,
        proxy,
        extraArgs: this.extraArgs,
        spawnFn: this.spawnFn,
        onClose: (closedRt) => {
          this.draining.delete(closedRt)
        },
        canPruneLogs: (targetRt) => !this.hasOtherLiveRuntime(home, targetRt),
      })
      this.runtimes.set(home, rt)
    } else if (bin && !rt.bin) {
      rt.bin = bin
    }
    return rt
  }

  allRuntimes() {
    return [...this.runtimes.values(), ...this.draining]
  }

  async restart(home) {
    const rt = this.runtimes.get(home)
    if (!rt) return
    this.runtimes.delete(home)
    await rt.close()
  }

  async closeAll() {
    const all = this.allRuntimes()
    this.runtimes.clear()
    this.draining.clear()
    await Promise.allSettled(all.map((rt) => rt.close()))
  }
}
