import { spawn } from "node:child_process"
import { EventEmitter } from "node:events"
import { buildCodexEnv } from "./account.mjs"

export class RpcError extends Error {
  constructor(message, { code = -32000, data = null } = {}) {
    super(message)
    this.name = "RpcError"
    this.code = code
    this.data = data
  }
}

/**
 * JSON-RPC 2.0 client driving one official `codex app-server --listen stdio://`
 * child process bound to an isolated CODEX_HOME.
 */
export class CodexRpcClient extends EventEmitter {
  constructor({ bin, home, env = process.env, proxy, extraArgs = [], clientInfo = null, spawnFn = spawn } = {}) {
    super()
    this.bin = bin
    this.home = home
    this.baseEnv = env
    this.proxy = proxy
    this.extraArgs = Array.isArray(extraArgs) ? extraArgs : []
    this.clientInfo = clientInfo || { name: "codex_cli_rs", title: "Codex CLI", version: "0.180.0" }
    this.spawnFn = spawnFn

    this.proc = null
    this.nextId = 1
    this.pending = new Map() // id -> { resolve, reject, timer, method }
    this.buf = ""
    this.stderrTail = []
    this.closed = false
    this.initialized = false
    this.serverInfo = null
    this.serverRequestHandler = null
  }

  get alive() {
    return Boolean(this.proc && !this.closed && this.proc.exitCode === null && !this.proc.killed)
  }

  onServerRequest(fn) {
    this.serverRequestHandler = fn
  }

  async start({ timeoutMs = 15_000, signal } = {}) {
    if (this.alive && this.initialized) return this.serverInfo
    if (this.proc) await this.close()

    this.closed = false
    this.initialized = false
    this.buf = ""
    this.stderrTail = []

    const args = ["app-server", "--listen", "stdio://", ...this.extraArgs]
    const env = buildCodexEnv(this.home, this.baseEnv, { proxy: this.proxy })

    const child = this.spawnFn(this.bin, args, {
      cwd: this.home,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.proc = child

    child.stdout.setEncoding("utf8")
    child.stdout.on("data", (chunk) => this._onStdout(chunk))

    child.stderr.setEncoding("utf8")
    child.stderr.on("data", (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed) continue
        this.stderrTail.push(trimmed)
        if (this.stderrTail.length > 40) this.stderrTail.shift()
      }
    })

    child.on("error", (err) => {
      this._handleClose(new Error(`codex app-server spawn error: ${err?.message || err}`))
    })

    child.on("close", (code, sig) => {
      const tail = this.stderrTail.slice(-6).join(" | ")
      const why = tail
        ? `codex app-server exited (code=${code}, signal=${sig}): ${tail}`
        : `codex app-server exited (code=${code}, signal=${sig})`
      this._handleClose(new Error(why))
    })

    try {
      const res = await this.request(
        "initialize",
        {
          clientInfo: this.clientInfo,
          capabilities: { experimentalApi: true },
        },
        { timeoutMs, signal },
      )
      this.serverInfo = res
      this.notify("initialized", {})
      this.initialized = true
      return res
    } catch (err) {
      await this.close()
      throw err
    }
  }

  _onStdout(chunk) {
    this.buf += chunk
    let start = 0
    let nl = this.buf.indexOf("\n", start)
    while (nl !== -1) {
      const line = this.buf.slice(start, nl).trim()
      start = nl + 1
      if (line) this._dispatchLine(line)
      nl = this.buf.indexOf("\n", start)
    }
    if (start > 0) {
      this.buf = this.buf.slice(start)
    }
  }

  _dispatchLine(line) {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (!msg || typeof msg !== "object") return

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== null && msg.id !== undefined
    const hasMethod = typeof msg.method === "string"

    // 1. Response to our ClientRequest
    if (hasId && !hasMethod) {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) {
        entry.reject(
          new RpcError(msg.error.message || `RPC ${entry.method} failed`, {
            code: msg.error.code,
            data: msg.error.data ?? null,
          }),
        )
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    // 2. ServerRequest (expects us to reply with the same `id`)
    if (hasId && hasMethod) {
      this._handleServerRequest(msg)
      return
    }

    // 3. ServerNotification
    if (hasMethod) {
      this.emit("notification", msg)
      this.emit(`notify:${msg.method}`, msg.params)
    }
  }

  async _handleServerRequest(msg) {
    if (typeof this.serverRequestHandler === "function") {
      try {
        const handled = await this.serverRequestHandler(msg)
        if (handled === true) return // Handler owns replying (e.g. parked item/tool/call)
      } catch (err) {
        this.replyError(msg.id, -32603, String(err?.message || err))
        return
      }
    }
    // Safety net: never auto-approve unexpected built-in shell/file actions on the server host.
    const m = msg.method
    if (
      m === "item/commandExecution/requestApproval" ||
      m === "item/fileChange/requestApproval" ||
      m === "execCommandApproval" ||
      m === "applyPatchApproval"
    ) {
      this.reply(msg.id, { decision: "decline" })
      return
    }
    if (m === "item/permissions/requestApproval") {
      this.reply(msg.id, { permissions: {} })
      return
    }
    if (m === "item/tool/call") {
      this.reply(msg.id, { success: false, errorMessage: "No active dynamic tool handler for this call" })
      return
    }
    this.replyError(msg.id, -32601, `Unsupported server request: ${m}`)
  }

  _write(obj) {
    if (!this.alive || !this.proc?.stdin?.writable) {
      throw new Error("codex app-server stdin is not writable")
    }
    this.proc.stdin.write(JSON.stringify(obj) + "\n")
  }

  notify(method, params = {}) {
    this._write({ jsonrpc: "2.0", method, params })
  }

  reply(id, result) {
    this._write({ jsonrpc: "2.0", id, result })
  }

  replyError(id, code, message, data) {
    const error = { code, message }
    if (data !== undefined) error.data = data
    this._write({ jsonrpc: "2.0", id, error })
  }

  request(method, params = {}, { timeoutMs = 30_000, signal } = {}) {
    if (!this.alive) {
      return Promise.reject(new Error(`codex app-server is not running (cannot call ${method})`))
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`request ${method} aborted`))
    }

    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        if (signal && onAbort) signal.removeEventListener("abort", onAbort)
      }
      const onAbort = signal
        ? () => {
            if (!this.pending.has(id)) return
            this.pending.delete(id)
            cleanup()
            reject(new Error(`request ${method} aborted`))
          }
        : null
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        this.pending.delete(id)
        cleanup()
        reject(new Error(`RPC ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      if (signal) signal.addEventListener("abort", onAbort, { once: true })

      this.pending.set(id, {
        method,
        timer,
        resolve: (val) => {
          cleanup()
          resolve(val)
        },
        reject: (err) => {
          cleanup()
          reject(err)
        },
      })

      try {
        this._write({ jsonrpc: "2.0", id, method, params })
      } catch (err) {
        this.pending.delete(id)
        cleanup()
        reject(err)
      }
    })
  }

  _handleClose(err) {
    if (this.closed) return
    this.closed = true
    this.initialized = false
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(err)
    }
    this.pending.clear()
    this.emit("close", err)
  }

  async close() {
    const child = this.proc
    if (!child) return
    this.proc = null
    this._handleClose(new Error("codex app-server closed"))
    try {
      child.stdin?.end()
    } catch {}
    if (child.exitCode === null && !child.killed) {
      try {
        child.kill("SIGTERM")
      } catch {}
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { child.kill("SIGKILL") } catch {}
          resolve()
        }, 1500)
        child.once("close", () => {
          clearTimeout(t)
          resolve()
        })
      })
    }
  }
}
