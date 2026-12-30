import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { stateDir } from "./account.mjs"

export const MIN_CODEX_VERSION = "0.180.0"
export const CODEX_MANUAL_INSTALL = "npm install -g @openai/codex@latest"

const PLATFORM_PACKAGES = {
  "linux:x64": { pkg: "@openai/codex-linux-x64", binRel: ["vendor", "x86_64-unknown-linux-musl", "codex", "codex"] },
  "linux:arm64": { pkg: "@openai/codex-linux-arm64", binRel: ["vendor", "aarch64-unknown-linux-musl", "codex", "codex"] },
  "darwin:arm64": { pkg: "@openai/codex-darwin-arm64", binRel: ["vendor", "aarch64-apple-darwin", "codex", "codex"] },
  "darwin:x64": { pkg: "@openai/codex-darwin-x64", binRel: ["vendor", "x86_64-apple-darwin", "codex", "codex"] },
  "win32:x64": { pkg: "@openai/codex-win32-x64", binRel: ["vendor", "x86_64-pc-windows-msvc", "codex", "codex.exe"] },
  "win32:arm64": { pkg: "@openai/codex-win32-arm64", binRel: ["vendor", "aarch64-pc-windows-msvc", "codex", "codex.exe"] },
}

let customLookup = null
const versionCache = new Map()

export function setCodexLookup(fn) {
  customLookup = typeof fn === "function" ? fn : null
  versionCache.clear()
}

export function managedRoot(env = process.env, platform = process.platform) {
  return path.join(stateDir(env, platform), "codex-bin")
}

export function managedBinPath(env = process.env, platform = process.platform) {
  const exe = platform === "win32" ? "codex.exe" : "codex"
  return path.join(managedRoot(env, platform), "bin", exe)
}

export function parseSemver(text) {
  const m = String(text ?? "").match(/(\d+)\.(\d+)\.(\d+)/)
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

export function compareSemver(a, b) {
  const pa = Array.isArray(a) ? a : parseSemver(a)
  const pb = Array.isArray(b) ? b : parseSemver(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i]
  }
  return 0
}

export function isVersionSupported(version, min = MIN_CODEX_VERSION) {
  const parsed = parseSemver(version)
  if (!parsed) return false
  return compareSemver(parsed, min) >= 0
}

export function codexCandidates(env = process.env, home = os.homedir(), platform = process.platform) {
  const out = []
  const push = (p) => {
    if (!p || typeof p !== "string") return
    const trimmed = p.trim()
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }

  const explicit = env.CODEX_PATH || env.CODEX_TUI_BIN
  if (explicit) push(explicit)

  // Plugin-managed binary takes precedence after explicit override so VPS/Docker installs stay deterministic.
  push(managedBinPath(env, platform))

  const exeNames = platform === "win32" ? ["codex.exe", "codex.cmd", "codex.bat"] : ["codex"]
  const pathVal = env.PATH || env.Path || ""
  for (const dir of pathVal.split(path.delimiter).filter(Boolean)) {
    for (const exe of exeNames) push(path.join(dir, exe))
  }

  if (platform !== "win32") {
    for (const dir of [
      path.join(home, ".local", "bin"),
      path.join(home, ".bun", "bin"),
      path.join(home, ".npm-global", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
    ]) {
      push(path.join(dir, "codex"))
    }
  }
  return out
}

function isExecutable(filePath, platform = process.platform) {
  try {
    const st = fs.statSync(filePath)
    if (!st.isFile()) return false
    if (platform === "win32") return true
    fs.accessSync(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function findCodex(env = process.env, platform = process.platform) {
  if (customLookup) return customLookup()
  for (const cand of codexCandidates(env, os.homedir(), platform)) {
    if (isExecutable(cand, platform)) return cand
  }
  return null
}

export function readCodexVersion(binPath) {
  if (!binPath) return null
  let stamp = ""
  try {
    const st = fs.statSync(binPath)
    stamp = `${st.mtimeMs}:${st.size}`
    const cached = versionCache.get(binPath)
    if (cached && cached.stamp === stamp) return cached.version
  } catch {
    versionCache.delete(binPath)
    return null
  }
  try {
    const out = execFileSync(binPath, ["--version"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const m = String(out).match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/)
    const ver = m ? m[1] : null
    if (ver) versionCache.set(binPath, { stamp, version: ver })
    return ver
  } catch {
    return null
  }
}

export function findSupportedCodex(env = process.env, platform = process.platform) {
  if (customLookup) {
    const p = customLookup()
    if (!p) return { bin: null, version: null }
    return { bin: p, version: readCodexVersion(p) }
  }
  let fallback = { bin: null, version: null }
  for (const cand of codexCandidates(env, os.homedir(), platform)) {
    if (!isExecutable(cand, platform)) continue
    const ver = readCodexVersion(cand)
    if (ver && isVersionSupported(ver)) return { bin: cand, version: ver }
    if (!fallback.bin) fallback = { bin: cand, version: ver }
  }
  return fallback
}

function walkFindExecutable(dir, targetName) {
  const stack = [dir]
  while (stack.length) {
    const cur = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name)
      if (ent.isDirectory()) {
        stack.push(full)
      } else if (ent.isFile() && ent.name === targetName) {
        return full
      }
    }
  }
  return null
}

function runCmd(cmd, args, { cwd, signal, timeoutMs = 180_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      signal,
    })
    let stdout = ""
    let stderr = ""
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL") } catch {}
      reject(new Error(`${cmd} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.stdout.on("data", (d) => { stdout += d.toString() })
    child.stderr.on("data", (d) => { stderr += d.toString() })
    child.on("error", (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      if (code === 0) resolve({ stdout, stderr })
      else reject(new Error(`${cmd} exited with code ${code}: ${(stderr || stdout).trim().slice(0, 400)}`))
    })
  })
}

export async function installCodex({ env = process.env, platform = process.platform, arch = process.arch, signal, progress } = {}) {
  const key = `${platform}:${arch}`
  const spec = PLATFORM_PACKAGES[key]
  if (!spec) {
    throw new Error(`codex-tui: unsupported platform ${key}; install manually via \`${CODEX_MANUAL_INSTALL}\``)
  }

  const registry = (env.CODEX_TUI_NPM_REGISTRY || "https://registry.npmjs.org").replace(/\/+$/, "")
  progress?.("Fetching @openai/codex release metadata...")

  const metaRes = await fetch(`${registry}/${encodeURIComponent("@openai/codex")}/latest`, { signal })
  if (!metaRes.ok) {
    throw new Error(`failed to query npm registry (${metaRes.status})`)
  }
  const meta = await metaRes.json()
  const version = String(meta?.version || "").trim()
  if (!version || !isVersionSupported(version)) {
    throw new Error(`@openai/codex latest version ${version || "unknown"} is older than required ${MIN_CODEX_VERSION}`)
  }

  const optSpec = meta?.optionalDependencies?.[spec.pkg]
  // Resolve tarball URL from either npm alias `npm:@openai/codex@<ver>-<platform>` or direct platform package.
  let tarballUrl = ""
  if (typeof optSpec === "string" && optSpec.startsWith("npm:")) {
    const rest = optSpec.slice(4)
    const at = rest.lastIndexOf("@")
    const pkgName = rest.slice(0, at)
    const pkgVer = rest.slice(at + 1)
    const pRes = await fetch(`${registry}/${encodeURIComponent(pkgName)}/${encodeURIComponent(pkgVer)}`, { signal })
    if (!pRes.ok) throw new Error(`failed to fetch platform package metadata (${pRes.status})`)
    const pMeta = await pRes.json()
    tarballUrl = pMeta?.dist?.tarball || ""
  } else {
    const pRes = await fetch(`${registry}/${encodeURIComponent(spec.pkg)}/latest`, { signal })
    if (!pRes.ok) throw new Error(`failed to fetch ${spec.pkg} metadata (${pRes.status})`)
    const pMeta = await pRes.json()
    tarballUrl = pMeta?.dist?.tarball || ""
  }

  if (!tarballUrl) {
    throw new Error(`could not resolve tarball URL for ${spec.pkg}`)
  }

  progress?.(`Downloading codex ${version} (${key})...`)
  const tgzRes = await fetch(tarballUrl, { signal })
  if (!tgzRes.ok) {
    throw new Error(`failed to download codex tarball (${tgzRes.status})`)
  }
  const bytes = new Uint8Array(await tgzRes.arrayBuffer())

  const root = managedRoot(env, platform)
  const stage = path.join(root, `.stage-${process.pid}-${Date.now()}`)
  const tgzPath = path.join(stage, "codex.tgz")
  const extractDir = path.join(stage, "pkg")
  fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 })

  try {
    fs.writeFileSync(tgzPath, bytes)
    progress?.("Extracting codex binary...")
    await runCmd("tar", ["-xzf", tgzPath, "-C", extractDir], { cwd: stage, signal })

    const targetExe = platform === "win32" ? "codex.exe" : "codex"
    const direct = path.join(extractDir, "package", ...spec.binRel)
    const found = fs.existsSync(direct) ? direct : walkFindExecutable(extractDir, targetExe)
    if (!found) {
      throw new Error(`extracted archive did not contain ${targetExe}`)
    }

    const dest = managedBinPath(env, platform)
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 })
    const tmpDest = `${dest}.${process.pid}.tmp`
    fs.copyFileSync(found, tmpDest)
    if (platform !== "win32") fs.chmodSync(tmpDest, 0o755)
    fs.renameSync(tmpDest, dest)
    versionCache.delete(dest)

    const ver = readCodexVersion(dest)
    if (!ver) {
      throw new Error(`installed codex binary at ${dest} failed --version check`)
    }
    progress?.(`Installed codex ${ver}`)
    return { bin: dest, version: ver }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
}

export async function ensureCodex({ env = process.env, platform = process.platform, signal, progress, allowInstall = true } = {}) {
  const found = findSupportedCodex(env, platform)
  if (found.bin && found.version && isVersionSupported(found.version)) {
    return found
  }
  if (!allowInstall) {
    if (found.bin && found.version) {
      return {
        bin: null,
        version: found.version,
        error: `codex-tui requires codex >= ${MIN_CODEX_VERSION}, found ${found.version} at ${found.bin}. Upgrade via \`${CODEX_MANUAL_INSTALL}\`.`,
      }
    }
    return {
      bin: null,
      version: null,
      error: `codex binary not found. Install via \`${CODEX_MANUAL_INSTALL}\` or set CODEX_PATH.`,
    }
  }
  try {
    return await installCodex({ env, platform, signal, progress })
  } catch (err) {
    return { bin: null, version: found.version, error: `codex-tui: ${err?.message || err}` }
  }
}
