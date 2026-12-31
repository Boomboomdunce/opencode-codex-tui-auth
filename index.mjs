import fs from "node:fs"
import {
  emailOfAuth,
  homeOfAuth,
  PROVIDER_ID,
  PROVIDER_NAME,
  readStoredAccountInfo,
} from "./lib/account.mjs"
import {
  CODEX_MANUAL_INSTALL,
  ensureCodex,
  findSupportedCodex,
  installCodex,
  isVersionSupported,
} from "./lib/codex-bin.mjs"
import {
  importAuthJsonText,
  startBrowserOAuthLogin,
  startDeviceCodeLogin,
} from "./lib/login.mjs"
import {
  FALLBACK_MODELS,
  fetchAccountModels,
  PLUGIN_NPM,
  readCachedModels,
  toMagpieModelMap,
} from "./lib/models.mjs"
import { AccountPool, CodexTuiError, isPermanentAuthFailure } from "./lib/pool.mjs"
import { sha256 } from "./lib/translate.mjs"
import { readAccountUsage } from "./lib/usage.mjs"

export { PROVIDER_ID, PROVIDER_NAME }

const pool = new AccountPool()

let shutdownWired = false
function wireShutdown() {
  if (shutdownWired) return
  shutdownWired = true
  const stop = () => {
    pool.closeAll().catch(() => {})
  }
  process.once("beforeExit", stop)
  process.once("exit", () => {
    for (const rt of pool.allRuntimes()) {
      try {
        rt.rpc?.proc?.kill("SIGTERM")
      } catch {}
    }
  })
}

export function shutdownPool() {
  return pool.closeAll()
}

function jsonErrorResponse(err, home = null) {
  const status = err instanceof CodexTuiError ? err.status : 502
  const type = err instanceof CodexTuiError ? err.errorType : "codex_tui_error"
  const message = err?.message || String(err)
  const headers = {
    "Content-Type": "application/json",
    ...(err instanceof CodexTuiError ? err.headers : {}),
  }
  if (status === 401 && !("X-Magpie-Sign-In" in headers)) {
    const stored = home ? readStoredAccountInfo(home) : null
    const expired = isPermanentAuthFailure(message) || !stored?.signedIn || stored.hasRefreshToken === false
    headers["X-Magpie-Sign-In"] = expired ? "expired" : "kept"
  }
  const extra = err instanceof CodexTuiError && err.code && typeof err.code === "object" ? err.code : {}
  return new Response(
    JSON.stringify({
      error: {
        message,
        type,
        ...extra,
      },
    }),
    { status, headers },
  )
}

function headerValue(headers, name) {
  if (!headers) return ""
  if (typeof headers.get === "function") return String(headers.get(name) || "").trim()
  const low = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === low) return String(Array.isArray(v) ? v[0] : v || "").trim()
  }
  return ""
}

async function parseRequestBody(init) {
  const raw = init?.body
  if (raw == null) return null
  if (typeof raw === "string") return JSON.parse(raw)
  if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) {
    return JSON.parse(Buffer.from(raw).toString("utf8"))
  }
  if (typeof raw === "object") return raw
  return JSON.parse(String(raw))
}

const PROXY_PROBE_URL = "https://chatgpt.com/"

export const CodexTuiPlugin = async ({ client, magpie } = {}) => {
  wireShutdown()

  const resolveProxy = async () => {
    if (typeof magpie?.proxy !== "function") return undefined
    try {
      const p = await magpie.proxy(PROXY_PROBE_URL)
      return typeof p === "string" ? p.trim() : ""
    } catch {
      return undefined
    }
  }

  const rememberAccount = async (auth, home) => {
    if (!auth || !home || typeof client?.auth?.set !== "function") return
    const info = readStoredAccountInfo(home)
    if (!info?.signedIn) return
    const md = auth.metadata && typeof auth.metadata === "object" && !Array.isArray(auth.metadata) ? auth.metadata : {}
    const patch = {}
    if (info.email && !md.email) patch.email = info.email
    if (info.plan && md.plan !== info.plan) patch.plan = info.plan
    if (info.accountId && !md.accountId) patch.accountId = info.accountId
    if (!Object.keys(patch).length) return
    try {
      await client.auth.set({
        path: { id: PROVIDER_ID },
        body: { ...auth, metadata: { ...md, ...patch } },
      })
    } catch {}
  }

  const getRuntimeForAuth = async (auth, { signal, allowInstall = false, proxy } = {}) => {
    const home = homeOfAuth(auth)
    if (!home) {
      throw new CodexTuiError(401, "codex-tui: account is not signed in (missing isolated CODEX_HOME)", {
        type: "authentication_error",
      })
    }
    if (!fs.existsSync(home)) {
      throw new CodexTuiError(401, "codex-tui: account home folder is missing; sign in again", {
        type: "authentication_error",
      })
    }
    const found = await ensureCodex({ signal, allowInstall })
    if (!found.bin) {
      throw new CodexTuiError(503, found.error || "codex-tui: codex CLI is not installed")
    }
    return pool.get(home, { bin: found.bin, proxy })
  }

  return {
    auth: {
      provider: PROVIDER_ID,
      same: (a, b) => {
        const ea = emailOfAuth(a)
        const eb = emailOfAuth(b)
        return ea && eb ? ea.toLowerCase() === eb.toLowerCase() : undefined
      },
      cli: {
        name: "Codex CLI",
        manual: CODEX_MANUAL_INSTALL,
        installed: async () => {
          const found = findSupportedCodex()
          return Boolean(found.bin && found.version && isVersionSupported(found.version))
        },
        install: async ({ signal, progress } = {}) => {
          const installed = await installCodex({ signal, progress })
          if (!installed?.bin) {
            throw new Error("codex was installed, but the plugin could not locate the executable")
          }
        },
      },
      importFrom: "Codex CLI auth.json (~/.codex/auth.json)",
      importFroms: {
        zh: "Codex CLI 的 auth.json（~/.codex/auth.json）",
        "zh-TW": "Codex CLI 的 auth.json（~/.codex/auth.json）",
      },
      import: async (texts, { signal } = {}) => {
        const list = Array.isArray(texts) ? texts : [texts]
        const found = findSupportedCodex()
        const bin = found.bin && found.version && isVersionSupported(found.version) ? found.bin : null
        const results = []
        for (const text of list) {
          if (typeof text !== "string" || !text.trim()) continue
          results.push(await importAuthJsonText(text, { bin, verify: false, signal }))
        }
        return results
      },
      methods: [
        {
          type: "oauth",
          label: "Sign in with ChatGPT (Device Code)",
          labels: {
            zh: "使用 ChatGPT 登录（设备码，推荐 VPS）",
            "zh-TW": "使用 ChatGPT 登入（裝置碼，推薦 VPS）",
          },
          authorize: async (_inputs, ctx = {}) => {
            const found = await ensureCodex({ signal: ctx.signal, allowInstall: true })
            if (!found.bin) return { type: "failed", error: found.error }
            return startDeviceCodeLogin(found.bin, { signal: ctx.signal })
          },
        },
        {
          type: "oauth",
          label: "Sign in with ChatGPT (Browser)",
          labels: {
            zh: "使用 ChatGPT 登录（本机浏览器）",
            "zh-TW": "使用 ChatGPT 登入（本機瀏覽器）",
          },
          authorize: async (_inputs, ctx = {}) => {
            const found = await ensureCodex({ signal: ctx.signal, allowInstall: true })
            if (!found.bin) return { type: "failed", error: found.error }
            return startBrowserOAuthLogin(found.bin, { signal: ctx.signal })
          },
        },
        {
          type: "api",
          label: "Import Codex auth.json",
          labels: {
            zh: "导入 Codex auth.json",
            "zh-TW": "匯入 Codex auth.json",
          },
          prompts: [
            {
              type: "text",
              key: "authJson",
              message: "Paste the contents of ~/.codex/auth.json",
              placeholder: '{"auth_mode":"chatgpt","tokens":{...}}',
            },
          ],
          authorize: async (inputs = {}, ctx = {}) => {
            const raw = String(inputs?.authJson || "").trim()
            if (!raw) return { type: "failed", error: "auth.json content is required" }
            const found = findSupportedCodex()
            const bin = found.bin && found.version && isVersionSupported(found.version) ? found.bin : null
            return importAuthJsonText(raw, { bin, verify: false, signal: ctx.signal })
          },
        },
      ],
      usage: async (getAuth, _provider, { signal, timed } = {}) => {
        const auth = typeof getAuth === "function" ? await getAuth() : getAuth
        const home = homeOfAuth(auth)
        if (!home) {
          return {
            windows: [],
            error: "codex-tui: account is not signed in; sign in again.",
            signIn: "expired",
          }
        }
        await rememberAccount(auth, home)
        const found = await ensureCodex({ signal, allowInstall: false })
        if (!found.bin) {
          return { windows: [], error: found.error, signIn: "kept" }
        }
        const proxy = await resolveProxy()
        const runtime = pool.get(home, { bin: found.bin, proxy })
        return readAccountUsage(runtime, { auth, signal, timed: timed === true })
      },
      loader: async (getAuth) => {
        const auth = typeof getAuth === "function" ? await getAuth() : getAuth
        const home = homeOfAuth(auth)
        if (home) await rememberAccount(auth, home)

        return {
          baseURL: "codex-tui://local",
          apiKey: "codex-tui",
          fetch: async (input, init = {}) => {
            try {
              const hdrs = init?.headers ?? (input instanceof Request ? input.headers : undefined)
              const callerId = headerValue(hdrs, "x-magpie-caller-id")
              const callerVia = headerValue(hdrs, "x-magpie-caller-via")
              const callerAgent = headerValue(hdrs, "x-magpie-caller-agent") || headerValue(hdrs, "x-codex-tui-caller")
              const subagentId = headerValue(hdrs, "x-magpie-subagent")
              const effortHeader = headerValue(hdrs, "x-magpie-effort") || null
              if (process.env.CODEX_TUI_REQUIRE_CALLER === "1" && !callerId) {
                return jsonErrorResponse(
                  new CodexTuiError(403, "codex-tui: shared mode requires an authenticated Magpie gateway caller key", {
                    type: "permission_error",
                  }),
                )
              }
              const proxy = await resolveProxy()
              const runtime = await getRuntimeForAuth(auth, { signal: init.signal, allowInstall: false, proxy })
              const body = await parseRequestBody(init)
              const baseSession =
                headerValue(hdrs, "x-codex-tui-session") ||
                headerValue(hdrs, "x-magpie-session") ||
                headerValue(hdrs, "x-magpie-conversation") ||
                headerValue(hdrs, "session-id") ||
                String(body?.prompt_cache_key || "").trim()
              const sessionKey = baseSession && subagentId ? `${baseSession}::${subagentId}` : baseSession || subagentId
              const callerScope =
                callerId || callerVia || callerAgent || subagentId
                  ? sha256(JSON.stringify([callerId, callerVia, callerAgent, subagentId]))
                  : ""
              return await runtime.handleChatCompletion(body, {
                callerScope,
                sessionKey,
                effortHeader,
                signal: init.signal,
              })
            } catch (err) {
              return jsonErrorResponse(err, home)
            }
          },
        }
      },
    },
    "chat.headers": async (input, output) => {
      if (!output || !output.headers) return
      const sid = typeof input?.sessionID === "string" ? input.sessionID.trim() : ""
      if (sid) output.headers["X-Codex-Tui-Session"] = sid
      const callerAgent = typeof input?.caller?.agent === "string" ? input.caller.agent.trim() : ""
      if (callerAgent) output.headers["X-Codex-Tui-Caller"] = callerAgent
    },
    config: async (cfg) => {
      cfg.provider ??= {}
      const prev = cfg.provider[PROVIDER_ID] ?? {}
      cfg.provider[PROVIDER_ID] = {
        npm: PLUGIN_NPM,
        ...prev,
        name: prev.name || PROVIDER_NAME,
        api: prev.api || "codex-tui://local",
        models: prev.models && Object.keys(prev.models).length ? prev.models : toMagpieModelMap(FALLBACK_MODELS),
      }
    },
    provider: {
      id: PROVIDER_ID,
      npm: PLUGIN_NPM,
      localModels: true,
      models: async (_given, ctx = {}) => {
        const home = homeOfAuth(ctx?.auth)
        const local = ctx?.local === true
        const fellBack = () => {
          const out = {}
          out[Symbol.for("magpie.fellBack")] = true
          return out
        }

        const cached = home ? readCachedModels(home) : null
        if (local) {
          if (cached?.models?.length) return toMagpieModelMap(cached.models)
          return fellBack()
        }

        if (!home || !readStoredAccountInfo(home)?.signedIn) {
          if (cached?.models?.length) return toMagpieModelMap(cached.models)
          return toMagpieModelMap(FALLBACK_MODELS)
        }

        try {
          const found = findSupportedCodex()
          if (!found.bin || !found.version || !isVersionSupported(found.version)) {
            return cached?.models?.length ? toMagpieModelMap(cached.models) : toMagpieModelMap(FALLBACK_MODELS)
          }
          const proxy = await resolveProxy()
          const runtime = pool.get(home, { bin: found.bin, proxy })
          const list = await fetchAccountModels(runtime, { signal: ctx?.signal })
          if (list.length > 0) return toMagpieModelMap(list)
        } catch {}

        if (cached?.models?.length) return toMagpieModelMap(cached.models)
        return toMagpieModelMap(FALLBACK_MODELS)
      },
    },
  }
}

export default { id: PROVIDER_ID, server: CodexTuiPlugin }
