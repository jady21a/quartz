// Local-only preview. Overlay private notes at their original relative paths,
// outside the repository. Never change the production content or static indices.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import chokidar from "chokidar"

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const source = path.join(repo, "content")
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "quartz-private-preview-"))
fs.chmodSync(temp, 0o700)
const stage = path.join(temp, "content")
const output = path.join(temp, "site")
fs.mkdirSync(stage)
const entries = new Map()
let child, watcher, timer, stopped = false, restarting = false
const ignored = new Set([".git", ".obsidian", ".trash", ".DS_Store", "node_modules", "private"])

// Identical public/private copies may share a local preview route.
// A different file (including case-only collisions) must still fail closed.
function inventory(root, relative = "", result = new Map(), identicalOverlay = false) {
  if (!fs.existsSync(root)) return result
  for (const item of fs.readdirSync(root, { withFileTypes: true })) {
    if (ignored.has(item.name)) continue
    const rel = path.join(relative, item.name), full = path.join(root, item.name)
    if (item.isSymbolicLink()) throw Error("Symbolic links are not allowed in the private preview")
    if (item.isDirectory()) inventory(full, rel, result, identicalOverlay)
    else if (item.isFile()) {
      const key = rel.normalize("NFC").toLowerCase()
      if (result.has(key)) {
        const existing = result.get(key)
        if (identicalOverlay && existing.rel === rel && fs.readFileSync(existing.full).equals(fs.readFileSync(full))) continue
        throw Error("Public/private preview filename collision; resolve it before previewing")
      }
      const st = fs.statSync(full)
      result.set(key, { rel, full, sig: full + ":" + st.size + ":" + st.mtimeMs })
    }
  }
  return result
}
function sync() {
  let removed = false
  const next = inventory(source)
  inventory(path.join(source, "private"), "", next, true)
  for (const [key,item] of entries) {
    if (!next.has(key) || next.get(key).rel !== item.rel) {
      fs.rmSync(path.join(stage, item.rel), { force: true })
      entries.delete(key)
      removed = true
    }
  }
  for (const [key,item] of next) {
    if (entries.get(key)?.sig === item.sig) continue
    const target = path.join(stage,item.rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(item.full,target)
    fs.chmodSync(target,0o600)
    entries.set(key,item)
  }
  return removed
}
async function stop(code = 0) {
  if (stopped) return
  stopped = true
  clearTimeout(timer)
  await watcher?.close()
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM")
    await new Promise(resolve => child.once("exit", resolve))
  }
  fs.rmSync(temp,{recursive:true,force:true})
  process.exit(code)
}
function fail(error) {
  console.error("Private preview stopped:",error.message)
  void stop(1)
}
function startChild() {
  child = spawn(process.execPath, [path.join(repo,"quartz/bootstrap-cli.mjs"),"build","--serve","--directory",stage,"--output",output], {
    cwd: repo, stdio: "inherit", env: { ...process.env, QUARTZ_KEEP_DRAFTS:"1" },
  })
  child.once("exit", code => { if (!restarting && !stopped) void stop(code??1) })
  child.once("error", fail)
}
// Quartz incremental deletion can leave a stale HTML file. Restart into a clean
// output directory on deletion/move so removed private pages cannot persist.
async function restart() {
  if (restarting || stopped) return
  restarting = true
  try {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once("exit", resolve))
      child.kill("SIGTERM")
      await exited
    }
    if (stopped) return
    fs.rmSync(output,{recursive:true,force:true})
    startChild()
  } finally { restarting = false }
}
try {
  sync()
  startChild()
  watcher = chokidar.watch(source,{ignoreInitial:true,ignored:p=>/[/\\](?:\.git|\.obsidian|\.trash|node_modules)(?:[/\\]|$)/.test(p)})
  watcher.on("all",()=>{clearTimeout(timer);timer=setTimeout(()=>{try{if(sync())void restart().catch(fail)}catch(e){fail(e)}},400)})
  watcher.on("error",fail)
  process.on("SIGINT",()=>void stop())
  process.on("SIGTERM",()=>void stop())
  console.log("Local private preview: http://localhost:8080 (loopback only; private files remain outside git)")
} catch (error) { fail(error) }
