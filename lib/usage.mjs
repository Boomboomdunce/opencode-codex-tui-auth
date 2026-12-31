import { readStoredAccountInfo } from "./account.mjs"
import { isPermanentAuthFailure, isTransientAuthRefreshFailure } from "./pool.mjs"

function formatWindowName(windowMinutes, fallbackName) {
  const mins = Number(windowMinutes)
  if (!Number.isFinite(mins) || mins <= 0) return fallbackName
  if (mins >= 10080 && mins % 1440 === 0) return `${mins / 1440} days`
  if (mins >= 60 && mins % 60 === 0) return `${mins / 60} hours`
  return `${mins} min`
}

function toWindow(raw, fallbackName) {
  if (!raw || typeof raw !== "object") return null
  const used = Number(raw.usedPercent ?? raw.used_percent)
  if (!Number.isFinite(used)) return null

  const resetsRaw = raw.resetsAt ?? raw.resets_at
  let resetsAt = ""
  let resetSecs = 0
  if (typeof resetsRaw === "number" && Number.isFinite(resetsRaw) && resetsRaw > 0) {
    const ms = resetsRaw > 1e12 ? resetsRaw : resetsRaw * 1000
    resetsAt = new Date(ms).toISOString()
    resetSecs = Math.max(0, Math.round((ms - Date.now()) / 1000))
  } else if (typeof resetsRaw === "string" && resetsRaw.trim()) {
    const ms = Date.parse(resetsRaw)
    if (Number.isFinite(ms)) {
      resetsAt = new Date(ms).toISOString()
      resetSecs = Math.max(0, Math.round((ms - Date.now()) / 1000))
    }
  }

  const windowMins = raw.windowDurationMins ?? raw.window_duration_mins ?? raw.limitWindowSeconds / 60
  return {
    name: formatWindowName(windowMins, fallbackName),
    used: Math.max(0, used),
    ...(resetsAt ? { resetsAt } : {}),
    ...(resetSecs > 0 ? { resetSecs } : {}),
    ...(Number.isFinite(Number(windowMins)) && Number(windowMins) > 0 ? { span: Number(windowMins) * 60 } : {}),
  }
}

export function mapRateLimitsResponse(resp, { email = "", fallbackPlan = "" } = {}) {
  const snap = resp?.rateLimits || {}
  const windows = []

  const primary = toWindow(snap.primary, "5 hours")
  if (primary) windows.push(primary)

  const secondary = toWindow(snap.secondary, "7 days")
  if (secondary) windows.push(secondary)

  // Include any extra named limit buckets (e.g. model-specific quotas) if present.
  if (resp?.rateLimitsByLimitId && typeof resp.rateLimitsByLimitId === "object") {
    for (const [limitId, bucket] of Object.entries(resp.rateLimitsByLimitId)) {
      if (!bucket || typeof bucket !== "object" || limitId === "codex" || limitId === snap.limitId) continue
      const label = bucket.limitName || limitId
      const p = toWindow(bucket.primary, `${label} · 5h`)
      if (p) {
        p.name = `${label} · ${p.name}`
        windows.push(p)
      }
      const s = toWindow(bucket.secondary, `${label} · 7d`)
      if (s) {
        s.name = `${label} · ${s.name}`
        windows.push(s)
      }
    }
  }

  const plan = String(snap.planType || fallbackPlan || "").trim()
  const credits = snap.credits
  let balance = ""
  if (credits && credits.hasCredits && credits.balance != null && !credits.unlimited) {
    balance = String(credits.balance)
  }

  return {
    kind: "subscription",
    ...(plan ? { plan } : {}),
    ...(email ? { user: email } : {}),
    ...(balance ? { balance } : {}),
    windows,
    signIn: "kept",
  }
}

const STALE_PUSHED_MS = 10 * 60 * 1000

export async function readAccountUsage(runtime, { auth = null, signal, timed = false } = {}) {
  const stored = readStoredAccountInfo(runtime.home)
  if (!stored?.signedIn) {
    return {
      windows: [],
      error: "codex-tui: this account is signed out; sign in again.",
      signIn: "expired",
    }
  }

  const email = stored.email || auth?.metadata?.email || ""
  const fallbackPlan = stored.plan || auth?.metadata?.plan || ""

  try {
    const params = timed ? { excludeResetCreditDetails: true } : {}
    const res = await runtime.runOp(
      (rpc) => rpc.request("account/rateLimits/read", params, { timeoutMs: 15_000, signal }),
      { signal, idleMs: 60_000 },
    )
    return mapRateLimitsResponse(res, { email, fallbackPlan })
  } catch (err) {
    const msg = String(err?.message || err)
    const transientRefresh = isTransientAuthRefreshFailure(msg)
    const netFail =
      transientRefresh ||
      /proxy|proxyconnect|connect|econn|etimedout|timed? ?out|socket|network|tls|dns|bad gateway|service unavailable|\b50[0-4]\b/i.test(
        msg,
      )
    // Only mark signIn: "expired" when OpenAI/Codex explicitly reports a revoked/invalid refresh token
    // or the stored account has no refresh_token to renew with; keep sign-in on proxy/network blips.
    const expired =
      !transientRefresh &&
      !netFail &&
      (isPermanentAuthFailure(msg) || (!stored.hasRefreshToken && /\b401\b|unauthorized|token.*expired/i.test(msg)))
    if ((expired || netFail) && runtime.activeSteps.size === 0 && runtime.parkedTurns.size === 0 && runtime.busyOps === 0) {
      runtime.close().catch(() => {})
    }
    if (!expired && runtime.lastRateLimits && Date.now() - runtime.lastRateLimitsAt < STALE_PUSHED_MS) {
      return mapRateLimitsResponse(runtime.lastRateLimits, { email, fallbackPlan })
    }
    return {
      windows: [],
      ...(fallbackPlan ? { plan: fallbackPlan } : {}),
      ...(email ? { user: email } : {}),
      error: `codex-tui: failed to read usage: ${msg}`,
      signIn: expired ? "expired" : "kept",
    }
  }
}
