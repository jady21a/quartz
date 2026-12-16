// 定时发布(publishAt)的唯一口径 —— Quartz 构建(TS,经 scheduled.d.ts)和索引脚本
// (scripts/generate-*.js,纯 node)共用这一份,保证页面生成与画廊索引同进同退。
//
// 支持格式(不写时区默认按北京时间/新加坡时间 +08:00 解析,确保本地与 CI/Cloudflare UTC 环境一致):
//   - "2026-12-17"               → 2026-12-17T00:00:00+08:00
//   - "2026-12-17 20:45"         → 2026-12-17T20:45:00+08:00
//   - "2026-12-17 20:45:00"      → 2026-12-17T20:45:00+08:00
//   - "2026-12-17 20:45+08:00"   → 2026-12-17T20:45:00+08:00
//   - "2026-12-17T20:45:00+08:00" / ISO-8601 带时区字符串

export const DEFAULT_TIMEZONE_OFFSET = "+08:00"

/**
 * 解析 frontmatter.publishAt 为毫秒时间戳;未设置或格式无效时返回 null。
 * @param {unknown} raw
 * @returns {number | null}
 */
export function parsePublishAt(raw) {
  if (raw == null || raw === "") return null
  if (raw instanceof Date) {
    const ms = raw.getTime()
    return Number.isNaN(ms) ? null : ms
  }

  let s = String(raw).trim()
  if (!s) return null

  // 仅日期 YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const ms = Date.parse(`${s}T00:00:00${DEFAULT_TIMEZONE_OFFSET}`)
    return Number.isNaN(ms) ? null : ms
  }

  // 把日期和时间之间的空格归一化为 T
  s = s.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/, "$1T$2")

  // 若时间只有 HH:mm 且紧跟末尾或时区,补齐 :00 秒数
  s = s.replace(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?=$|[Zz]|[+-]\d{2}:?\d{2}$)/, "$1:00")

  // 若未显式带时区,补上默认时区(+08:00)
  if (!/(?:[Zz]|[+-]\d{2}:?\d{2})$/.test(s)) {
    s = `${s}${DEFAULT_TIMEZONE_OFFSET}`
  }

  const ms = Date.parse(s)
  return Number.isNaN(ms) ? null : ms
}

/**
 * 判断该笔记是否处于「尚未到定时发布时间」的状态。
 * @param {Record<string, any> | undefined | null} frontmatter
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function isScheduledFuture(frontmatter, nowMs = Date.now()) {
  if (!frontmatter) return false
  const publishMs = parsePublishAt(frontmatter.publishAt)
  if (publishMs === null) return false
  return nowMs < publishMs
}
