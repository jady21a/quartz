// 视频源可用性检查:逐期问 B站 / YouTube「这个视频还在不在、能不能嵌进网站播」。
//
// 补 smoke.mjs 的盲区:smoke 只看本站渲染(编号格式对、播放器出来了),
// 管不到「编号对,但平台那边删了 / 设私密 / 关了嵌入 / 下架了」。
// 由 ~/quartz-smoke.sh 每天跟线上巡检一起跑,失败走同一个弹窗。
//
// 只认平台给出的明确答复;网络不通、被风控限流这类「问不到」只记警告不报错——
// 本机不开代理时 YouTube 本来就连不上,不能因此天天误报。
//
// 清单来自 quartz/static/video-index.json(只含已发布的期,编号已规范化)。
// 退出码:0 = 全部正常或只有警告;1 = 有视频确定不可用。

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const INDEX =
  process.env.VIDEO_INDEX || fileURLToPath(new URL("../quartz/static/video-index.json", import.meta.url))
const TIMEOUT_MS = 15000
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"

// B站 view 接口里「问不到」而非「视频坏了」的码:-412 请求被拦截、-352 风控校验失败、-509 限流
const BILI_UNKNOWN = new Set([-412, -352, -509, -799])
const BILI_MSG = {
  "-400": "编号无效",
  "-403": "无权访问",
  "-404": "视频不存在(已删除)",
  62002: "稿件不可见",
  62004: "稿件审核中",
  62012: "仅 UP 主自己可见",
}

async function fetchWithTimeout(url) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    return await fetch(url, { headers: { "User-Agent": UA }, signal: ctrl.signal })
  } finally {
    clearTimeout(timer)
  }
}

// 返回 { ok: true } / { ok: false, msg } / { unknown: msg }
async function checkBilibili(bvid) {
  try {
    const res = await fetchWithTimeout(
      "https://api.bilibili.com/x/web-interface/view?bvid=" + encodeURIComponent(bvid),
    )
    const body = await res.json()
    if (BILI_UNKNOWN.has(body.code)) return { unknown: `被 B站风控拦了(code ${body.code})` }
    if (body.code !== 0)
      return { ok: false, msg: BILI_MSG[body.code] || `code ${body.code} ${body.message || ""}` }
    // state < 0 是各种未通过/锁定/删除状态;0 正常,1 橙色通过也算能播
    const state = body.data?.state ?? 0
    if (state < 0) return { ok: false, msg: `稿件状态异常(state ${state})` }
    return { ok: true }
  } catch (e) {
    return { unknown: `连不上 B站接口(${e.name === "AbortError" ? "超时" : e.message})` }
  }
}

async function checkYouTube(id) {
  try {
    const watch = "https://www.youtube.com/watch?v=" + encodeURIComponent(id)
    const res = await fetchWithTimeout(
      "https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent(watch),
    )
    if (res.ok) return { ok: true }
    // oEmbed:404 不存在/已删除,401 私密或关了「允许嵌入」,400 编号格式不对
    if (res.status === 404) return { ok: false, msg: "视频不存在(已删除或编号错)" }
    if (res.status === 401 || res.status === 403)
      return { ok: false, msg: "设成了私密,或关掉了「允许嵌入」" }
    if (res.status === 400) return { ok: false, msg: "编号无效" }
    return { unknown: `YouTube 返回 HTTP ${res.status}` }
  } catch (e) {
    return { unknown: `连不上 YouTube(${e.name === "AbortError" ? "超时" : e.message},多半是没开代理)` }
  }
}

const videos = JSON.parse(readFileSync(INDEX, "utf8"))
const failures = []
const warnings = []

await Promise.all(
  videos.map(async (v) => {
    const name = (v.title || v.file || "").slice(0, 3) || v.title
    const s = v.sources || {}
    const checks = []
    if (s.bilibili) checks.push(["B站", s.bilibili, checkBilibili(s.bilibili)])
    if (s.youtube) checks.push(["YouTube", s.youtube, checkYouTube(s.youtube)])
    for (const [platform, id, p] of checks) {
      const r = await p
      if (r.unknown) warnings.push(`${name} ${platform} ${id}:${r.unknown}`)
      else if (!r.ok) failures.push(`${name} ${platform} ${id}:${r.msg}`)
    }
  }),
)

for (const w of warnings.sort()) console.log("警告(没问到,不算失败) " + w)
if (failures.length) {
  failures.sort()
  for (const f of failures) console.log("不可用 " + f)
  // 最后一行给 quartz-smoke.sh 的弹窗当摘要
  console.log(`视频源检查失败:${failures.length} 处不可用——${failures.join(";")}`)
  process.exit(1)
}
console.log(`视频源检查通过:${videos.length} 期${warnings.length ? `(${warnings.length} 条没问到,见上)` : ""}`)
