// scripts/check-scheduled.mjs
// 检查是否有非草稿文章的 publishAt 刚刚到期(上次提交时间 < publishAt <= 当前时间)。
// 供 .github/workflows/scheduled-publish.yaml 调用:
//   - 有文章刚到期 → 打印到期列表并退出 0,设置 GITHUB_OUTPUT has_due=true
//   - 无文章到期   → 打印提示并退出 0,设置 GITHUB_OUTPUT has_due=false

import fs from "fs"
import path from "path"
import { execSync } from "child_process"
import { fileURLToPath } from "url"
import matter from "gray-matter"
import { parsePublishAt } from "../quartz/util/scheduled.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(__dirname, "..")
const CONTENT_DIR = path.join(REPO, "content")

function walkMd(dir, list = []) {
  if (!fs.existsSync(dir)) return list
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(".")) continue
    const full = path.join(dir, name)
    const st = fs.statSync(full)
    if (st.isDirectory()) walkMd(full, list)
    else if (name.endsWith(".md")) list.push(full)
  }
  return list
}

function getLastCommitMs() {
  try {
    const out = execSync("git log -1 --format=%ct", { cwd: REPO, encoding: "utf-8" }).trim()
    const sec = Number(out)
    return Number.isFinite(sec) ? sec * 1000 : 0
  } catch {
    return 0
  }
}

const nowMs = Date.now()
const lastCommitMs = getLastCommitMs()
const due = []
const upcoming = []

for (const fp of walkMd(CONTENT_DIR)) {
  try {
    const { data: fm } = matter(fs.readFileSync(fp, "utf-8"))
    if (fm.draft === true || fm.draft === "true") continue
    const publishMs = parsePublishAt(fm.publishAt)
    if (publishMs === null) continue

    const rel = path.relative(REPO, fp)
    if (publishMs > lastCommitMs && publishMs <= nowMs) {
      due.push({ rel, publishAt: fm.publishAt, publishIso: new Date(publishMs).toISOString() })
    } else if (publishMs > nowMs) {
      upcoming.push({ rel, publishAt: fm.publishAt, publishIso: new Date(publishMs).toISOString() })
    }
  } catch {
    // 忽略无法解析 frontmatter 的文件
  }
}

if (due.length > 0) {
  console.log(`⏰ 发现 ${due.length} 篇定时文章已到发布时间:`)
  for (const item of due) {
    console.log(`   - ${item.rel} (publishAt: ${item.publishAt})`)
  }
} else {
  console.log("✅ 当前没有刚到期的定时文章")
}

if (upcoming.length > 0) {
  console.log(`📅 待发布定时文章(${upcoming.length} 篇):`)
  for (const item of upcoming) {
    console.log(`   - ${item.rel} (publishAt: ${item.publishAt})`)
  }
}

if (process.env.GITHUB_OUTPUT) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `has_due=${due.length > 0 ? "true" : "false"}\n`)
}
