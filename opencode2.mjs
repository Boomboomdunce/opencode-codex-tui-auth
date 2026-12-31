import { readFileSync } from "node:fs"
import * as v1 from "./opencode.mjs"

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
const PLACEHOLDER = "opencode2-v1-key"

function pluginsOf(mod) {
  const d = mod?.default
  if (d && typeof d === "object" && ("server" in d || "id" in d)) {
    return typeof d.server === "function" ? [d.server] : []
  }
  const out = []
  for (const val of Object.values(mod ?? {})) {
    const fn = typeof val === "function" ? val : val && typeof val === "object" && typeof val.server === "function" ? val.server : null
    if (fn && !out.includes(fn)) out.push(fn)
  }
  return out
}

function authOfValue(value) {
  if (!value) return null
  if (value.type === "oauth") {
    const saved = value.metadata?.v1
    if (saved && typeof saved === "object") return saved
    return { type: "oauth", access: value.access, refresh: value.refresh, expires: value.expires }
  }
  if (value.type === "key") {
    return { type: "api", key: value.key, ...(value.metadata ? { metadata: value.metadata } : {}) }
  }
  return null
}

function credentialOf(methodID, r) {
  if (!r || r.type !== "success") throw new Error(r?.error || r?.message || "sign-in failed")
  const { type: _t, provider: _p, ...rest } = r
  const saved = "key" in r ? { type: "api", ...rest } : { type: "oauth", ...rest }
  return {
    type: "oauth",
    methodID,
    access: String(saved.key ?? saved.access ?? ""),
    refresh: String(saved.refresh ?? ""),
    expires: Number.isFinite(Number(saved.expires)) ? Math.trunc(Number(saved.expires)) : 0,
    metadata: { v1: saved },
  }
}

export default {
  id: pkg.name,
  async setup(ctx) {
    for (const init of pluginsOf(v1)) {
      const hooks = await init({ client: ctx?.client, magpie: ctx?.magpie })
      if (!hooks || typeof hooks !== "object") continue
      const auth = hooks.auth
      const pid = auth?.provider || hooks.provider?.id
      if (!pid) continue

      const conf = { provider: {} }
      if (typeof hooks.config === "function") await hooks.config(conf)
      const pconf = conf.provider?.[pid] ?? {}

      ctx?.registerProvider?.({
        id: pid,
        name: pconf.name || pid,
        npm: pconf.npm || hooks.provider?.npm || "@ai-sdk/openai-compatible",
        api: pconf.api || "codex-tui://local",
        models: async (conn) => {
          if (typeof hooks.provider?.models === "function") {
            return hooks.provider.models(pconf.models ?? {}, { auth: authOfValue(conn) })
          }
          return pconf.models ?? {}
        },
        auth: Array.isArray(auth?.methods)
          ? auth.methods.map((m, idx) => ({
              id: `${pid}-${idx}`,
              label: m.label,
              type: m.type,
              authorize: async (inputs) => {
                const res = await m.authorize(inputs)
                if (m.type === "api") return credentialOf(`${pid}-${idx}`, res)
                return {
                  url: res.url,
                  instructions: res.instructions,
                  complete: async (code) => credentialOf(`${pid}-${idx}`, await res.callback(code)),
                }
              },
            }))
          : [],
        sdk: async (conn) => {
          const loaded = await auth?.loader?.(async () => authOfValue(conn))
          return {
            baseURL: loaded?.baseURL || pconf.api || "codex-tui://local",
            apiKey: loaded?.apiKey || PLACEHOLDER,
            fetch: loaded?.fetch,
          }
        },
      })
    }
  },
}
