import fs from "node:fs"
import {
  createAccountHome,
  parseAuthJson,
  PROVIDER_ID,
  readStoredAccountInfo,
  writeAuthJson,
} from "./account.mjs"
import { readCodexVersion } from "./codex-bin.mjs"
import { CodexRpcClient } from "./rpc-client.mjs"

function waitLoginCompleted(rpc, loginId, { signal, timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (fn, val) => {
      if (done) return
      done = true
      clearTimeout(timer)
      rpc.off("notify:account/login/completed", onNotify)
      rpc.off("close", onClose)
      if (signal && onAbort) signal.removeEventListener("abort", onAbort)
      fn(val)
    }

    const onNotify = (params) => {
      if (loginId && params?.loginId && params.loginId !== loginId) return
      if (params?.success) finish(resolve, params)
      else finish(reject, new Error(params?.error || "ChatGPT login did not complete"))
    }
    const onClose = (err) => finish(reject, err || new Error("codex app-server closed during login"))
    const onAbort = signal
      ? () => {
          if (loginId && rpc.alive) {
            rpc.request("account/login/cancel", { loginId }, { timeoutMs: 3000 }).catch(() => {})
          }
          finish(reject, new Error("sign-in cancelled"))
        }
      : null

    const timer = setTimeout(() => {
      if (loginId && rpc.alive) {
        rpc.request("account/login/cancel", { loginId }, { timeoutMs: 3000 }).catch(() => {})
      }
      finish(reject, new Error("ChatGPT sign-in timed out"))
    }, timeoutMs)

    rpc.on("notify:account/login/completed", onNotify)
    rpc.on("close", onClose)
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener("abort", onAbort, { once: true })
    }
  })
}

async function finalizeAccountFromRpc(rpc, account, { signal } = {}) {
  let accountInfo = null
  try {
    accountInfo = await rpc.request("account/read", { refreshToken: false }, { timeoutMs: 15_000, signal })
  } catch {}

  const stored = readStoredAccountInfo(account.home) || {}
  const acct = accountInfo?.account || {}
  const email = String(acct.email || stored.email || "").trim()
  const plan = String(acct.planType || stored.plan || "").trim()
  const accountId = String(stored.accountId || "").trim()

  return {
    type: "success",
    key: `${PROVIDER_ID}:${account.id}`,
    metadata: {
      codexHome: account.id,
      ...(email ? { email } : {}),
      ...(plan ? { plan } : {}),
      ...(accountId ? { accountId } : {}),
    },
  }
}

export async function startDeviceCodeLogin(bin, { env = process.env, signal } = {}) {
  const account = createAccountHome(env)
  const ver = readCodexVersion(bin) || "0.180.0"
  const rpc = new CodexRpcClient({
    bin,
    home: account.home,
    env,
    clientInfo: { name: "codex_cli_rs", title: "Codex CLI", version: ver },
  })

  const cleanupFail = async (message) => {
    await rpc.close().catch(() => {})
    fs.rmSync(account.home, { recursive: true, force: true })
    return { type: "failed", error: message }
  }

  try {
    await rpc.start({ signal })
    const res = await rpc.request("account/login/start", { type: "chatgptDeviceCode" }, { timeoutMs: 20_000, signal })
    const url = res?.verificationUrl || ""
    const userCode = res?.userCode || ""
    const loginId = res?.loginId || null
    if (!url || !userCode) {
      return await cleanupFail("codex app-server did not return a device verification URL and code")
    }

    return {
      url,
      instructions: `Enter code: ${userCode}`,
      method: "auto",
      cancel: async () => {
        if (loginId && rpc.alive) {
          await rpc.request("account/login/cancel", { loginId }, { timeoutMs: 3000 }).catch(() => {})
        }
        await rpc.close().catch(() => {})
        fs.rmSync(account.home, { recursive: true, force: true })
      },
      callback: async (_unused, opts = {}) => {
        try {
          await waitLoginCompleted(rpc, loginId, { signal: opts.signal })
          const out = await finalizeAccountFromRpc(rpc, account, { signal: opts.signal })
          await rpc.close().catch(() => {})
          return out
        } catch (err) {
          return await cleanupFail(err?.message || String(err))
        }
      },
    }
  } catch (err) {
    return await cleanupFail(err?.message || String(err))
  }
}

export async function startBrowserOAuthLogin(bin, { env = process.env, signal } = {}) {
  const account = createAccountHome(env)
  const ver = readCodexVersion(bin) || "0.180.0"
  const rpc = new CodexRpcClient({
    bin,
    home: account.home,
    env,
    clientInfo: { name: "codex_cli_rs", title: "Codex CLI", version: ver },
  })

  const cleanupFail = async (message) => {
    await rpc.close().catch(() => {})
    fs.rmSync(account.home, { recursive: true, force: true })
    return { type: "failed", error: message }
  }

  try {
    await rpc.start({ signal })
    const res = await rpc.request("account/login/start", { type: "chatgpt" }, { timeoutMs: 20_000, signal })
    const url = res?.authUrl || ""
    const loginId = res?.loginId || null
    if (!url) {
      return await cleanupFail("codex app-server did not return an OAuth URL")
    }

    return {
      url,
      instructions: "Complete ChatGPT sign-in in your browser.",
      method: "auto",
      cancel: async () => {
        if (loginId && rpc.alive) {
          await rpc.request("account/login/cancel", { loginId }, { timeoutMs: 3000 }).catch(() => {})
        }
        await rpc.close().catch(() => {})
        fs.rmSync(account.home, { recursive: true, force: true })
      },
      callback: async (_unused, opts = {}) => {
        try {
          await waitLoginCompleted(rpc, loginId, { signal: opts.signal })
          const out = await finalizeAccountFromRpc(rpc, account, { signal: opts.signal })
          await rpc.close().catch(() => {})
          return out
        } catch (err) {
          return await cleanupFail(err?.message || String(err))
        }
      },
    }
  } catch (err) {
    return await cleanupFail(err?.message || String(err))
  }
}

export async function importAuthJsonText(text, { bin = null, env = process.env, verify = false, signal } = {}) {
  let parsed
  try {
    parsed = parseAuthJson(text)
  } catch (err) {
    return { type: "failed", error: err?.message || String(err) }
  }

  const account = createAccountHome(env)
  try {
    writeAuthJson(account.home, parsed.normalized)

    if (verify && bin) {
      const ver = readCodexVersion(bin) || "0.180.0"
      const rpc = new CodexRpcClient({
        bin,
        home: account.home,
        env,
        clientInfo: { name: "codex_cli_rs", title: "Codex CLI", version: ver },
      })
      try {
        await rpc.start({ signal })
        const out = await finalizeAccountFromRpc(rpc, account, { signal })
        await rpc.close().catch(() => {})
        return out
      } catch (err) {
        await rpc.close().catch(() => {})
        fs.rmSync(account.home, { recursive: true, force: true })
        return { type: "failed", error: `imported auth.json failed verification: ${err?.message || err}` }
      }
    }

    return {
      type: "success",
      key: `${PROVIDER_ID}:${account.id}`,
      metadata: {
        codexHome: account.id,
        ...(parsed.email ? { email: parsed.email } : {}),
        ...(parsed.plan ? { plan: parsed.plan } : {}),
        ...(parsed.accountId ? { accountId: parsed.accountId } : {}),
      },
    }
  } catch (err) {
    fs.rmSync(account.home, { recursive: true, force: true })
    return { type: "failed", error: err?.message || String(err) }
  }
}
