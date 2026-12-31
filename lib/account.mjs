import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const PROVIDER_ID = "codex-tui"
export const PROVIDER_NAME = "Codex (codex TUI)"
export const STATE_DIR_NAME = "codex-tui"

export function stateDir(env = process.env, platform = process.platform) {
  const override = env.CODEX_TUI_STATE_DIR?.trim()
  if (override) return path.resolve(override)
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
    return path.join(base, STATE_DIR_NAME)
  }
  const xdg = env.XDG_STATE_HOME?.trim()
  if (xdg) return path.join(xdg, STATE_DIR_NAME)
  return path.join(os.homedir(), ".local", "state", STATE_DIR_NAME)
}

export function accountsDir(env = process.env, platform = process.platform) {
  return path.join(stateDir(env, platform), "accounts")
}

export function sanitizeAccountId(raw) {
  const s = String(raw || "").trim()
  if (!s || !/^[A-Za-z0-9._-]{1,80}$/.test(s) || s === "." || s === "..") return null
  return s
}

export function homeOf(accountId, env = process.env, platform = process.platform) {
  const safe = sanitizeAccountId(accountId)
  if (!safe) return null
  return path.join(accountsDir(env, platform), safe)
}

export function accountIdOfAuth(auth) {
  if (!auth || typeof auth !== "object") return null
  const md = auth.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  const fromMeta = sanitizeAccountId(md.codexHome || md.accountHome)
  if (fromMeta) return fromMeta
  const key = typeof auth.key === "string" ? auth.key : typeof auth.access === "string" ? auth.access : ""
  if (key.startsWith(`${PROVIDER_ID}:`)) {
    return sanitizeAccountId(key.slice(PROVIDER_ID.length + 1))
  }
  return null
}

export function homeOfAuth(auth, env = process.env, platform = process.platform) {
  const id = accountIdOfAuth(auth)
  return id ? homeOf(id, env, platform) : null
}

export function createAccountHome(env = process.env, platform = process.platform) {
  const id = `acct-${crypto.randomBytes(6).toString("hex")}`
  const home = homeOf(id, env, platform)
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  writeBaselineConfig(home)
  return { id, home }
}

export function authFilePath(home) {
  return path.join(home, "auth.json")
}

export function configFilePath(home) {
  return path.join(home, "config.toml")
}

export function writeBaselineConfig(home) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const cfgPath = configFilePath(home)
  if (!fs.existsSync(cfgPath)) {
    // Keep config.toml minimal and clean so isolatedDynamicTools works without inherited workspace/tool settings.
    // Force file-based credential storage so isolated accounts never touch or collide with the OS keyring.
    // Set thread_unload_delay_secs = 0 so unsubscribed ephemeral threads free Rust memory immediately.
    fs.writeFileSync(
      cfgPath,
      'cli_auth_credentials_store = "file"\nthread_unload_delay_secs = 0\n\n[analytics]\nenabled = false\n',
      { mode: 0o600 },
    )
    return
  }
  // Upgrade existing account config.toml in place to ensure immediate thread unloading.
  try {
    const existing = fs.readFileSync(cfgPath, "utf8")
    if (!/^\s*thread_unload_delay_secs\s*=/m.test(existing)) {
      const tmp = `${cfgPath}.${process.pid}.tmp`
      fs.writeFileSync(tmp, `thread_unload_delay_secs = 0\n${existing}`, { mode: 0o600 })
      fs.renameSync(tmp, cfgPath)
    }
  } catch {}
}

export function decodeJwtClaims(token) {
  if (typeof token !== "string") return null
  const parts = token.split(".")
  if (parts.length !== 3) return null
  try {
    const payload = parts[1].replace(/-/g, "+").replace(/_/g, "/")
    const pad = "=".repeat((4 - (payload.length % 4)) % 4)
    const json = Buffer.from(payload + pad, "base64").toString("utf8")
    const obj = JSON.parse(json)
    return obj && typeof obj === "object" ? obj : null
  } catch {
    return null
  }
}

export function parseAuthJson(text) {
  let obj
  try {
    obj = typeof text === "string" ? JSON.parse(text) : text
  } catch (err) {
    throw new Error(`invalid auth.json: ${err?.message || err}`)
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error("invalid auth.json: expected a JSON object")
  }
  // Support importing either Codex's native auth.json ({ auth_mode, tokens: { access_token, refresh_token, id_token, account_id } })
  // or a Magpie login entry ({ auth: { ... } }).
  if (obj.auth && typeof obj.auth === "object" && obj.auth.tokens) {
    obj = obj.auth
  }
  const tokens = obj.tokens && typeof obj.tokens === "object" ? obj.tokens : null
  const access = tokens?.access_token
  const refresh = tokens?.refresh_token
  const idToken = tokens?.id_token
  if (typeof access !== "string" || !access.trim()) {
    throw new Error("invalid auth.json: missing tokens.access_token")
  }
  const idClaims = decodeJwtClaims(idToken) || {}
  const accessClaims = decodeJwtClaims(access) || {}
  const oai = idClaims["https://api.openai.com/auth"] || accessClaims["https://api.openai.com/auth"] || {}
  const profile = idClaims["https://api.openai.com/profile"] || accessClaims["https://api.openai.com/profile"] || {}

  const email = String(idClaims.email || profile.email || obj.email || "").trim()
  const plan = String(oai.chatgpt_plan_type || obj.plan || "").trim()
  const chatgptAccountId = String(tokens?.account_id || oai.chatgpt_account_id || "").trim()
  const exp = typeof accessClaims.exp === "number" ? accessClaims.exp * 1000 : 0

  const normalized = {
    OPENAI_API_KEY: obj.OPENAI_API_KEY ?? null,
    auth_mode: obj.auth_mode || "chatgpt",
    last_refresh: obj.last_refresh || new Date().toISOString(),
    tokens: {
      id_token: idToken || "",
      access_token: access,
      refresh_token: typeof refresh === "string" ? refresh : "",
      account_id: chatgptAccountId,
    },
  }

  return {
    normalized,
    email,
    plan,
    accountId: chatgptAccountId,
    expires: exp,
  }
}

export function readStoredAccountInfo(home) {
  if (!home) return null
  try {
    const raw = fs.readFileSync(authFilePath(home), "utf8")
    const parsed = parseAuthJson(raw)
    return {
      signedIn: true,
      email: parsed.email,
      plan: parsed.plan,
      accountId: parsed.accountId,
      expires: parsed.expires,
      hasRefreshToken: Boolean(parsed.normalized?.tokens?.refresh_token),
    }
  } catch {
    return null
  }
}

export function writeAuthJson(home, authObject) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  writeBaselineConfig(home)
  const dest = authFilePath(home)
  const tmp = `${dest}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(authObject, null, 2) + "\n", { mode: 0o600 })
  fs.renameSync(tmp, dest)
}

export function emailOfAuth(auth, env = process.env, platform = process.platform) {
  if (!auth || typeof auth !== "object") return ""
  const md = auth.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  for (const cand of [md.email, auth.email, auth.accountId]) {
    if (typeof cand === "string" && cand.includes("@")) return cand.trim()
  }
  const home = homeOfAuth(auth, env, platform)
  if (!home) return ""
  return readStoredAccountInfo(home)?.email || ""
}

const DEFAULT_MAX_LOG_DB_MB = 16
const LOG_DB_FILE_RE = /^logs_\d+\.sqlite(?:-wal|-shm|-journal)?$/i
const PROXY_ENV_KEYS = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"])

export function maxLogDbBytes(env = process.env) {
  const raw = env?.CODEX_TUI_MAX_LOG_DB_MB
  if (raw !== undefined && String(raw).trim() !== "") {
    const n = Number(raw)
    if (n === 0) return 0
    if (Number.isFinite(n) && n > 0) return Math.trunc(n * 1024 * 1024)
  }
  return DEFAULT_MAX_LOG_DB_MB * 1024 * 1024
}

export function hardMaxLogDbBytes(env = process.env) {
  const soft = maxLogDbBytes(env)
  if (soft <= 0) return 0
  const raw = env?.CODEX_TUI_MAX_LOG_DB_HARD_MB
  if (raw !== undefined && String(raw).trim() !== "") {
    const n = Number(raw)
    if (n === 0) return 0
    if (Number.isFinite(n) && n > 0) return Math.max(soft, Math.trunc(n * 1024 * 1024))
  }
  return soft * 4
}

export function getCodexLogsSize(home) {
  if (!home) return { totalBytes: 0, files: [] }
  let entries
  try {
    entries = fs.readdirSync(home)
  } catch {
    return { totalBytes: 0, files: [] }
  }
  let totalBytes = 0
  const files = []
  for (const name of entries) {
    if (!LOG_DB_FILE_RE.test(name)) continue
    const full = path.join(home, name)
    try {
      const st = fs.statSync(full)
      if (!st.isFile()) continue
      totalBytes += st.size
      files.push(full)
    } catch {}
  }
  return { totalBytes, files }
}

/**
 * Remove oversized Codex diagnostic SQLite log files (`logs_*.sqlite*`) when no
 * `codex app-server` daemon is currently holding `home` open.
 * Never touches `auth.json`, `installation_id`, `config.toml`, `models_cache.json`, or `state_*.sqlite`.
 */
export function pruneCodexLogs(home, { env = process.env, maxBytes } = {}) {
  const limit = maxBytes !== undefined ? maxBytes : maxLogDbBytes(env)
  if (!home || !Number.isFinite(limit) || limit <= 0) {
    return { pruned: false, freedBytes: 0 }
  }
  const { totalBytes, files } = getCodexLogsSize(home)
  if (totalBytes <= limit || files.length === 0) {
    return { pruned: false, freedBytes: 0 }
  }
  let freedBytes = 0
  for (const f of files) {
    try {
      const sz = fs.statSync(f).size
      fs.unlinkSync(f)
      freedBytes += sz
    } catch {}
  }
  return { pruned: freedBytes > 0, freedBytes }
}

export function buildCodexEnv(home, parent = process.env, { proxy, platform = process.platform } = {}) {
  // Strip MAGPIE_* internal variables and OPENAI_API_KEY/OPENAI_BASE_URL so codex app-server
  // always uses this account's isolated ChatGPT OAuth sign-in in CODEX_HOME.
  const manageProxy = typeof proxy === "string"
  const out = {}
  let hasRustLog = false
  for (const [k, v] of Object.entries(parent)) {
    if (v === undefined) continue
    const up = k.toUpperCase()
    if (up.startsWith("MAGPIE_")) continue
    if (up === "OPENAI_API_KEY" || up === "OPENAI_BASE_URL" || up === "OPENAI_ORG_ID" || up === "OPENAI_PROJECT_ID") continue
    if (up === "CODEX_API_KEY" || up === "CODEX_HOME") continue
    if (manageProxy && PROXY_ENV_KEYS.has(up)) continue
    if (up === "RUST_LOG") hasRustLog = true
    out[k] = v
  }
  if (manageProxy && proxy !== "") {
    out.HTTPS_PROXY = proxy
    out.HTTP_PROXY = proxy
    if (platform !== "win32") {
      out.https_proxy = proxy
      out.http_proxy = proxy
    }
  }
  if (!hasRustLog) {
    out.RUST_LOG = "warn"
  }
  out.CODEX_HOME = home
  // Disable Codex self-update checks inside managed background daemons.
  out.CODEX_DISABLE_UPDATE_CHECK = "1"
  return out
}
