// 自托管的「不蒜子式」访问量计数 Worker(Cloudflare Worker + D1)+ 私密统计面板。
//
// 计数(公开,给博客用):
//   提供三个计数:site_pv(全站总浏览)、site_uv(全站独立访客)、page_pv(本页浏览)。
//   客户端(quartz/static/busuanzi.js)在每次页面加载 / SPA 导航时 GET 本 Worker,
//   传当前路径,Worker 累加并返回三个数,客户端填进页面 span。
//   额外:同时累加「日别桶」(d_pv:YYYY-MM-DD / d_uv:YYYY-MM-DD),用于面板画趋势。
//
// 统计面板(私密,只给站长本人):
//   GET /stats#token=XXX  → HTML 壳页,公开返回(不含数据);前端从 URL fragment 读 token,
//                           以 Authorization: Bearer 头请求数据。fragment 不进服务端日志。
//   GET /stats.json       → 面板数据(站点 PV/UV、每页 PV 排行、日趋势,以及可选的
//                           Cloudflare 边缘 zone 数据)。鉴权:Bearer 头(或兼容 ?token=)。
//   token 与 env.STATS_TOKEN 常数时间比对,不匹配 → 401。面板不被搜索引擎收录。
//
// 绑定:D1 = DB(表结构见 ../schema.sql);D1 = NEWSLETTER_DB(邮件订阅库,**只读**,
//   面板拿订阅数用,写入只归 workers/newsletter);Secret = SALT(哈希访客 IP);
//   Secret = STATS_TOKEN(面板口令)。
// 可选(接 Cloudflare 边缘数据):Secret = CF_API_TOKEN(带 Account/Zone Analytics 读),
//   Var = CF_ZONE_TAG(jz21.eu.org 的 zone id,不填则用 CF_ZONE_NAME 自动发现)。
//
// 存储history:2026-08-24 之前这些数存在 KV 里。KV 免费档一天只有 1000 次写,而一次
//   PV 要写 3~7 次(site_pv / page_pv / d_pv,新访客再加 uv 那几条),天花板约 300 PV/天,
//   日常已经用掉 45%~70%,发一条视频引流就会打满、当天的计数直接丢。换成 D1 后
//   免费额度是 10 万行写/天,同样的写法天花板变成两万 PV/天。旧的 KV namespace 还
//   绑在 wrangler.toml 里但代码已不再读写它,留作回滚依据。
//
// 计数说明 / 取舍:
// - UV 用「加盐后的 IP 哈希」去重(存哈希、不存明文 IP,满一年重新算新访客),规避第三方
//   cookie 被浏览器拦截的问题(本 Worker 与博客不同源,cookie 方案不可靠)。
// - 所有累加都是 `SET n = n + 1` 的原子 UPSERT,不会丢。KV 时代那种「读出来、加一、
//   写回去」在并发下会丢:迁移当天对账,site_pv 计数器 3529 而 178 个 page_pv 相加是
//   3624 —— 最热的那个 key 丢了 2.7%。计数器的值按旧值原样搬过来了,所以这段历史
//   偏差还留在数字里,只是从此不再增加。
// - CORS 只放行博客自己的源。面板端点不参与 CORS(同源直接浏览器打开)。
// - 只有 Origin 在白名单里的请求才计数(浏览器跨域 fetch 必带 Origin);裸 GET
//   (扫描器/curl)只回读数不累加——count.* 域名会进证书透明度日志,扫描流量不小。
//   挡不住刻意伪造 Origin 的刷量,个人站量级够用。

const ALLOWED_ORIGINS = ["https://jz21.eu.org", "https://jz-quartz.pages.dev"]
const CF_ZONE_NAME = "jz21.eu.org"

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0]
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    Vary: "Origin",
    "Cache-Control": "no-store",
  }
}

async function sha256(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

// counters 表里那几个全站累计数(site_pv / site_uv / dl:<slug> / dl_uniq:<slug>)。
// 一条语句读改写,RETURNING 直接把新值带回来 —— 不需要先 SELECT 再 UPDATE,
// 也就没有两个请求撞在中间的窗口。
function bumpStmt(db, key) {
  return db
    .prepare(
      "INSERT INTO counters(key, n) VALUES(?1, 1) " +
        "ON CONFLICT(key) DO UPDATE SET n = n + 1 RETURNING n",
    )
    .bind(key)
}

async function counter(db, key) {
  const row = await db.prepare("SELECT n FROM counters WHERE key = ?").bind(key).first()
  return row ? row.n : 0
}

// batch() 的结果按语句顺序回来;取第 i 条的第一行第一列。
function firstVal(res, i, field, fallback = 0) {
  const rows = res[i] && res[i].results
  return rows && rows[0] && rows[0][field] != null ? rows[0][field] : fallback
}

function daysAgoUTC(n) {
  return new Date(Date.now() - n * 864e5).toISOString().slice(0, 10)
}

// 常数时间字符串比对,避免口令被计时攻击猜出来。
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false
  const enc = new TextEncoder()
  const ba = enc.encode(a)
  const bb = enc.encode(b)
  if (ba.length !== bb.length) return false
  let diff = 0
  for (let i = 0; i < ba.length; i++) diff |= ba[i] ^ bb[i]
  return diff === 0
}

function todayUTC() {
  return new Date().toISOString().slice(0, 10) // YYYY-MM-DD
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url)
      if (url.pathname === "/stats") return handleStatsPage()
      if (url.pathname === "/stats.webmanifest") return handleStatsManifest()
      if (url.pathname === "/stats.json") return handleStatsData(request, env)
      if (url.pathname === "/stats/snapshot") return handleSnapshot(request, env)
      if (url.pathname === "/stats/platforms") return handlePlatforms(request, env)
      if (url.pathname === "/stats/refresh") return handleRefresh(request, env)
      if (url.pathname.startsWith("/dl/")) return await handleDownload(request, env)
      if (url.pathname === "/poll") return await handlePoll(request, env)
      return await handleCount(request, env)
    } catch (e) {
      console.error("busuanzi error:", e && e.stack ? e.stack : String(e))
      return new Response(JSON.stringify({ error: "unavailable" }), {
        status: 500,
        headers: {
          ...corsHeaders(request.headers.get("Origin") || ""),
          "Content-Type": "application/json",
        },
      })
    }
  },

  // 定时任务(Cron Trigger,见 wrangler.toml [triggers]):每天快照 CF 边缘日别数据。
  async scheduled(event, env, ctx) {
    try {
      const n = await snapshotCloudflareDaily(env)
      console.log("cf snapshot ok:", n, "days")
    } catch (e) {
      console.error("cf snapshot error:", e && e.stack ? e.stack : String(e))
    }
    try {
      const n = await pruneExpired(env)
      console.log("prune ok:", n, "rows")
    } catch (e) {
      console.error("prune error:", e && e.stack ? e.stack : String(e))
    }
  },
}

// ───────────────────────── 过期清理(定时) ─────────────────────────
// KV 时代这两件事是 expirationTtl 自动做的,换到 D1 就得自己来。跑在每天的 cron 里。
// 只删「去重标记」这类本来就有寿命的行 —— pages / daily / downloads / cf_daily 是
// 历史数据,一行都不删。
async function pruneExpired(env) {
  const res = await env.DB.batch([
    // 访客哈希留一年(对应旧的 uv_ip TTL)。删掉之后那个人再来会重新算一个 UV,
    // 这正是原来的语义,不是 bug。
    env.DB.prepare("DELETE FROM visitors WHERE first_day < ?1").bind(daysAgoUTC(365)),
    // 下载去重标记只用来判断「当天是否重复」,留两天足够跨过 UTC 边界。
    env.DB.prepare("DELETE FROM download_ips WHERE date < ?1").bind(daysAgoUTC(2)),
  ])
  return res.reduce((s, r) => s + (r.meta ? r.meta.changes : 0), 0)
}

// ───────────────────────── 下载计数跳转(公开) ─────────────────────────
// 为什么要这一层:GitHub 的「Code → Download ZIP」下载量**任何 API 都拿不到**
// (releases 只给手动上传的附件计数,traffic 的 views/clones/paths 里也没有
// archive 路径 —— 2026-08 逐条查过)。想知道有多少人把东西拿走了,只能让下载
// 走一条自己数得着的链接。
//
// 代价说明白:它只数**从我的链接来的人**。有人自己逛到 GitHub 点绿按钮,这里看不见。
// 但那部分本来就不在我的漏斗里 —— 这个数量的是「我的内容带来了多少下载」。
//
// 目标写死在下面这张表里,**绝不接受 ?url= 之类的参数**:那就成了开放跳转,
// 谁都能拿 count.jz21.eu.org 当跳板去钓鱼,域名迟早被标黑,而它还挂着博客的计数。
const DOWNLOADS = {
  vault: "https://github.com/jady21a/obsidian-workflow-vault/archive/refs/heads/main.zip",
}

async function handleDownload(request, env) {
  const url = new URL(request.url)
  const slug = url.pathname.slice("/dl/".length).replace(/\/$/, "")
  const target = DOWNLOADS[slug]
  if (!target) return new Response("not found", { status: 404 })

  const db = env.DB
  const day = todayUTC()
  const ip = request.headers.get("CF-Connecting-IP") || ""
  const ua = request.headers.get("User-Agent") || ""
  // 爬虫会跟着链接走,不拦的话这个数会和「克隆」一样变成爬虫强度计。
  // 只挡自报家门的那些 —— 装成浏览器的挡不住,但那种也不会去点下载按钮。
  const isBot = /bot|crawler|spider|crawling|preview|fetch|curl|wget|python-requests/i.test(ua)

  if (!isBot) {
    // 独立下载:同一个 IP 当天只算一次。刷新页面、下载器分段请求都会重复打这条,
    // 不去重的话一个人能把数字顶上去。总次数照常记,两个数一起看才知道有没有异常。
    // 「今天是不是头一回」交给主键冲突判断:INSERT OR IGNORE 之后 changes 为 0 就是重复,
    // 不用先查一次再写。
    let firstToday = false
    if (ip) {
      const h = await sha256(ip + "|" + (env.SALT || "bsz"))
      const r = await db
        .prepare("INSERT OR IGNORE INTO download_ips(slug, date, hash) VALUES(?1, ?2, ?3)")
        .bind(slug, day, h)
        .run()
      firstToday = r.meta.changes > 0
    }
    const u = firstToday ? 1 : 0
    const stmts = [
      db
        .prepare(
          "INSERT INTO downloads(slug, date, n, u) VALUES(?1, ?2, 1, ?3) " +
            "ON CONFLICT(slug, date) DO UPDATE SET n = n + 1, u = u + ?3",
        )
        .bind(slug, day, u),
      bumpStmt(db, "dl:" + slug),
    ]
    if (firstToday) stmts.push(bumpStmt(db, "dl_uniq:" + slug))
    await db.batch(stmts)
  }

  // 302 而不是 301:301 会被浏览器**永久缓存**,那人第二次下载就不再经过这里,
  // 计数从此少一个人。跳转层要的恰恰是每次都经过。
  return new Response(null, {
    status: 302,
    headers: { Location: target, "Cache-Control": "no-store" },
  })
}

// ───────────────────────── 下期视频投票(公开) ─────────────────────────
// 视频页底部的「下一期想看哪个」投票框(前端见 quartz/components/NextVideoPoll.tsx)。
//   GET  /poll        → 当前这一轮:题目、选项、截止日、我投了哪个;投过或已截止才带票数
//   POST /poll  o=<id> → 投票 / 改投,返回同样的形状(带票数)
//
// 和下载跳转一样,选项写死在下面这张表里,**不接受客户端传来的选项文案**:否则谁都能往
// 博客上种任意文字。换一轮 = 改 POLL 的 id 和 options 再 deploy,博客本身不用重建;
// 设成 null 则投票框整个不出现。
//
// 一人一票:按加盐 IP 哈希认,重复投就是改投。POST 用表单编码(简单请求,不触发 CORS
// 预检)。和计数一样只认白名单 Origin —— 挡不住伪造,个人站量级够用。
// 「投过才看结果」:没投的人看不到票数,省得新访客一进来先看见「0 票」。
//
// 2026-10-20 暂停:前端被定时推送提前带上线,而 /poll 还没部署,请求掉进计数分支,
// 每次打开视频页都给首页 "/" 多记一次 PV。先 POLL = null 让 /poll 回 404(不计数、
// 投票框保持隐藏)。要开投时:线上 D1 跑一遍 schema.sql 建 poll_votes 表,
// 再把 POLL 指回 POLL_DRAFT(或新的一轮)后 deploy。
const POLL = null
const POLL_DRAFT = {
  id: "next-2026-10",
  question: "下一期视频想看哪个?",
  closes: "2026-11-01", // UTC 日期,这天起只读、公开结果
  options: [
    { id: "terminal", label: "我的终端配置:AI 写代码的工作台" },
    { id: "bases-library", label: "用 Obsidian Bases 搭个人图书馆" },
    { id: "video-cut", label: "AI 剪视频:自动去口误 + 双语字幕" },
  ],
}

// 本地联调用:`wrangler dev --port 8788 --var DEV_ORIGIN:http://localhost:8080` 时放行本地
// 预览页(端口和 nextVideoPoll.inline.ts 里的本地 ENDPOINT 对应)。
function pollOrigins(env) {
  return env.DEV_ORIGIN ? [...ALLOWED_ORIGINS, env.DEV_ORIGIN] : ALLOWED_ORIGINS
}

async function handlePoll(request, env) {
  const origin = request.headers.get("Origin") || ""
  const allowed = pollOrigins(env)
  const headers = {
    "Access-Control-Allow-Origin": allowed.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    Vary: "Origin",
    "Cache-Control": "no-store",
    "Content-Type": "application/json",
  }
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers })

  if (request.method === "OPTIONS") return new Response(null, { headers })
  if (!POLL) return json({ error: "no poll" }, 404)

  const db = env.DB
  const open = todayUTC() < POLL.closes
  const ip = request.headers.get("CF-Connecting-IP") || ""
  const hash = ip ? await sha256(ip + "|" + (env.SALT || "bsz")) : ""

  if (request.method === "POST") {
    if (!allowed.includes(origin)) return json({ error: "forbidden" }, 403)
    if (!open) return json({ error: "closed" }, 409)
    if (!hash) return json({ error: "no ip" }, 400)
    const form = await request.formData()
    const option = String(form.get("o") || "")
    if (!POLL.options.some((o) => o.id === option)) return json({ error: "bad option" }, 400)
    await db
      .prepare(
        "INSERT INTO poll_votes(poll, hash, option, ts) VALUES(?1, ?2, ?3, ?4) " +
          "ON CONFLICT(poll, hash) DO UPDATE SET option = ?3, ts = ?4",
      )
      .bind(POLL.id, hash, option, Date.now())
      .run()
  } else if (request.method !== "GET") {
    return json({ error: "method" }, 405)
  }

  const mine = hash
    ? await db
        .prepare("SELECT option FROM poll_votes WHERE poll = ?1 AND hash = ?2")
        .bind(POLL.id, hash)
        .first()
    : null
  const body = {
    id: POLL.id,
    question: POLL.question,
    closes: POLL.closes,
    open,
    options: POLL.options,
    voted: mine ? mine.option : null,
  }
  if (body.voted || !open) {
    const { results } = await db
      .prepare("SELECT option, COUNT(*) AS n FROM poll_votes WHERE poll = ? GROUP BY option")
      .bind(POLL.id)
      .all()
    body.counts = Object.fromEntries(POLL.options.map((o) => [o.id, 0]))
    // 下线的选项(改过 options 后)残留的票不展示
    for (const r of results) if (r.option in body.counts) body.counts[r.option] = r.n
  }
  return json(body)
}

// ───────────────────────── 计数(公开) ─────────────────────────
async function handleCount(request, env) {
  const origin = request.headers.get("Origin") || ""
  if (request.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders(origin) })
  }

  const url = new URL(request.url)
  let path = url.searchParams.get("path") || "/"
  try {
    path = decodeURIComponent(path)
  } catch {}
  path = path.split("?")[0].split("#")[0]
  if (path.length > 1) path = path.replace(/\/$/, "")
  // 截断和 KV 时代一样:别让构造出来的超长路径在 pages 表里种垃圾行。
  path = path.slice(0, 512)

  const db = env.DB
  const day = todayUTC()
  // 日别桶(daily 表)永久保存,不清理 —— 保留全部历史趋势。

  // Origin 不在白名单 → 只读不计数(见文件头注释)。三个数一条语句取回。
  if (!ALLOWED_ORIGINS.includes(origin)) {
    const row = await db
      .prepare(
        "SELECT (SELECT n FROM counters WHERE key = 'site_uv') AS site_uv, " +
          "(SELECT n FROM counters WHERE key = 'site_pv') AS site_pv, " +
          "(SELECT pv FROM pages WHERE path = ?1) AS page_pv",
      )
      .bind(path)
      .first()
    return new Response(
      JSON.stringify({
        site_uv: (row && row.site_uv) || 0,
        site_pv: (row && row.site_pv) || 0,
        page_pv: (row && row.page_pv) || 0,
      }),
      { headers: { ...corsHeaders(origin), "Content-Type": "application/json" } },
    )
  }

  // UV:按加盐 IP 哈希做全站去重(首见才 +1);同时记「当天首见」做日 UV。
  // 一次访问 = 一条 SELECT + 一个 batch,batch 里是 4~5 条 UPSERT,全在一个事务里。
  const ip = request.headers.get("CF-Connecting-IP") || ""
  const yearAgo = daysAgoUTC(365)
  let ipHash = ""
  let isNewVisitor = false
  let isNewToday = false
  let knownUv = 0

  if (ip) {
    ipHash = await sha256(ip + "|" + (env.SALT || "bsz"))
    const pre = await db
      .prepare(
        "SELECT (SELECT first_day FROM visitors WHERE hash = ?1) AS first_day, " +
          "(SELECT last_day FROM visitors WHERE hash = ?1) AS last_day, " +
          "(SELECT n FROM counters WHERE key = 'site_uv') AS site_uv",
      )
      .bind(ipHash)
      .first()
    knownUv = (pre && pre.site_uv) || 0
    const firstDay = pre && pre.first_day
    // 首见满一年的当新访客重新计一次 —— 照搬 KV 时代 uv_ip 一年 TTL 的效果。
    isNewVisitor = !firstDay || firstDay < yearAgo
    isNewToday = !pre || !pre.last_day || pre.last_day < day
  } else {
    knownUv = await counter(db, "site_uv")
  }

  const stmts = []
  if (ipHash) {
    stmts.push(
      db
        .prepare(
          "INSERT INTO visitors(hash, first_day, last_day) VALUES(?1, ?2, ?2) " +
            "ON CONFLICT(hash) DO UPDATE SET last_day = ?2, " +
            // 满一年的那种要把 first_day 也推到今天,否则下次访问又会被当成新访客。
            "first_day = CASE WHEN first_day < ?3 THEN ?2 ELSE first_day END",
        )
        .bind(ipHash, day, yearAgo),
    )
  }
  const uvIdx = isNewVisitor ? stmts.push(bumpStmt(db, "site_uv")) - 1 : -1
  const pvIdx = stmts.push(bumpStmt(db, "site_pv")) - 1
  const pageIdx =
    stmts.push(
      db
        .prepare(
          "INSERT INTO pages(path, pv) VALUES(?1, 1) " +
            "ON CONFLICT(path) DO UPDATE SET pv = pv + 1 RETURNING pv",
        )
        .bind(path),
    ) - 1
  // 日 PV / 日 UV 合在一条:uv 的增量是 0 或 1,不用为它单开一次写。
  stmts.push(
    db
      .prepare(
        "INSERT INTO daily(date, pv, uv) VALUES(?1, 1, ?2) " +
          "ON CONFLICT(date) DO UPDATE SET pv = pv + 1, uv = uv + ?2",
      )
      .bind(day, isNewToday ? 1 : 0),
  )

  const res = await db.batch(stmts)

  return new Response(
    JSON.stringify({
      site_uv: uvIdx >= 0 ? firstVal(res, uvIdx, "n", knownUv + 1) : knownUv,
      site_pv: firstVal(res, pvIdx, "n"),
      page_pv: firstVal(res, pageIdx, "pv"),
    }),
    { headers: { ...corsHeaders(origin), "Content-Type": "application/json" } },
  )
}

// ───────────────────────── 统计数据(私密) ─────────────────────────
function checkToken(request, env) {
  // 首选 Authorization: Bearer(token 不进 URL / 日志);兼容旧的 ?token= 查询串。
  const auth = request.headers.get("Authorization") || ""
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : ""
  const url = new URL(request.url)
  const token = bearer || url.searchParams.get("token") || ""
  return !!env.STATS_TOKEN && safeEqual(token, env.STATS_TOKEN)
}

async function handleStatsData(request, env) {
  if (!checkToken(request, env)) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    })
  }
  const db = env.DB

  // 面板要的四张表一个 batch 取回。KV 时代这里是 6 次 list + 逐个 get(178 个页面
  // 就是 178 次读),现在是四条 SELECT、一次往返。
  const [cntRes, pageRes, dailyRes, dlRes] = await db.batch([
    db.prepare("SELECT key, n FROM counters"),
    db.prepare("SELECT path, pv FROM pages ORDER BY pv DESC"),
    db.prepare("SELECT date, pv, uv FROM daily ORDER BY date"),
    db.prepare("SELECT slug, date, n, u FROM downloads ORDER BY date"),
  ])

  const counters = {}
  for (const r of cntRes.results) counters[r.key] = r.n
  const site_pv = counters["site_pv"] || 0
  const site_uv = counters["site_uv"] || 0

  // 每页 PV 排行(SQL 已经排好序)
  const pages = pageRes.results.map((r) => ({ path: r.path, pv: r.pv }))

  // 日趋势(自有桶,从加桶那天起累积)
  const daily = dailyRes.results.map((r) => ({ date: r.date, pv: r.pv, uv: r.uv }))
  const byDay = {}
  for (const r of daily) byDay[r.date] = { pv: r.pv, uv: r.uv }
  const yday = new Date(Date.now() - 864e5).toISOString().slice(0, 10)

  // Cloudflare 边缘 zone 数据(可选,需 CF_API_TOKEN):KPI/维度分解用实时 30 天查询。
  let cf = null
  let cfError = null
  if (env.CF_API_TOKEN) {
    try {
      cf = await fetchCloudflare(env)
    } catch (e) {
      cfError = String(e && e.message ? e.message : e)
    }
  }

  // CF 边缘「日趋势」改读定时快照攒下来的全部历史(不受套餐保留期限制)。
  const cfRows = await readCfDaily(db)
  const cfHist = aggregateCfHistory(cfRows)
  // 日别分布只在 worker 里汇总,不往前端发:N 天 × 上百个国家,发过去也没人一天天看。
  const cfDaily = cfRows.map((r) => ({
    date: r.date,
    requests: r.requests,
    pageViews: r.pageViews,
    uniques: r.uniques,
    bytes: r.bytes,
    threats: r.threats,
  }))

  // 下载跳转的计数(见 handleDownload)。日别桶永久保存,和站点 PV 一个规矩。
  // 行已经在上面那个 batch 里一次取回,这里只按 slug 分组。
  const dlByDay = {}
  for (const r of dlRes.results) {
    ;(dlByDay[r.slug] ||= []).push({ date: r.date, n: r.n, u: r.u })
  }
  const downloads = Object.keys(DOWNLOADS).map((slug) => ({
    slug,
    total: counters["dl:" + slug] || 0,
    uniques: counters["dl_uniq:" + slug] || 0,
    daily: dlByDay[slug] || [],
  }))

  // 平台账号数据:本机推上来的最新一份,没推过就是 null。
  let platforms = null
  try {
    const row = await db.prepare("SELECT value FROM meta WHERE key = 'plat:latest'").first()
    if (row && row.value) platforms = JSON.parse(row.value)
  } catch {
    platforms = null
  }

  // 邮件订阅(只读 newsletter 那个库)。绑定没配上 / 库没建时是 null,面板照常出。
  let newsletter = null
  let newsletterError = null
  if (env.NEWSLETTER_DB) {
    try {
      newsletter = await fetchNewsletter(env.NEWSLETTER_DB)
    } catch (e) {
      newsletterError = String(e && e.message ? e.message : e)
    }
  }

  return new Response(
    JSON.stringify({
      generatedAt: new Date().toISOString(),
      platforms,
      downloads,
      newsletter,
      newsletterError,
      site: { pv: site_pv, uv: site_uv },
      pages,
      daily,
      cf,
      cfDaily,
      cfHist,
      // 「昨日」= UTC 上一整天,面板的日增全看它。不用今天:今天这天还没走完,拿它当
      // 日增等于每天早上都看见一次「掉了」。站点这边日期是自己按 UTC 桶算的,所以敢
      // 标「昨日」—— 平台那边是平台自己的 T-1/T-2 口径,不敢,见 platCard 的注释。
      // 下载的昨日增量前端自己从 downloads[].daily 里按这个日期找,不再单独传一份。
      yesterday: {
        date: yday,
        pv: byDay[yday] ? byDay[yday].pv : 0,
        uv: byDay[yday] ? byDay[yday].uv : 0,
        cf: cfDaily.find((r) => r.date === yday) || null,
      },
      cfError,
    }),
    { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } },
  )
}

// ───────────────────────── 邮件订阅(只读 newsletter 库) ─────────────────────────
// 只 SELECT,不写:名单的唯一真相源是 workers/newsletter,那边负责确认/退订/退信落库。
// 口径注意:confirmed_at 在退订后**不清空**(退订只改 status 和 unsubscribed_at),
// 所以按日聚合出来的是「当天有多少人完成确认」这个毛数,不是净增。用它看拉新节奏,
// 别拿它累加去对 confirmed 那个人数——那两个数天生对不上,标签里写清了是「新确认」。
//
// 推送口径(**这条最容易看错,别省**):seen_entries.broadcast_at 的意思是「这篇的群发
// 环节结束了」,不是「这篇发出去过信」。首次接管(bootstrap)会把 feed 里的存货全部
// 标成已完成却一封不发 —— 库里现在 25 篇全是 done,而 sent 表统共只有 1 行。所以
// 「上次推送」只能看 sent(真发出的信),broadcast_at 只配当「处理到哪儿了」的游标,
// 推送列表里 0 收件的那些行必须明写「仅标记」,否则面板会显示成推送过 25 次。
async function fetchNewsletter(ndb) {
  const [statusRes, dailyRes, entryRes, sentRes, bcRes] = await ndb.batch([
    ndb.prepare("SELECT status, COUNT(*) AS n FROM subscribers GROUP BY status"),
    ndb.prepare(
      "SELECT substr(confirmed_at, 1, 10) AS date, COUNT(*) AS n FROM subscribers " +
        "WHERE confirmed_at IS NOT NULL GROUP BY date ORDER BY date",
    ),
    // 群发流水线的游标:处理到哪儿了,以及有没有卡着没发完的。
    ndb.prepare(
      "SELECT MAX(broadcast_at) AS last_at, " +
        "SUM(CASE WHEN broadcast_at IS NULL THEN 1 ELSE 0 END) AS pending, " +
        "SUM(CASE WHEN broadcast_at IS NOT NULL THEN 1 ELSE 0 END) AS done " +
        "FROM seen_entries",
    ),
    // 真发出去的信:sent 每行 = 一个人收到一篇,是唯一能证明「信出去了」的表。
    ndb.prepare("SELECT COUNT(*) AS n, MAX(sent_at) AS last_at FROM sent"),
    // 最近处理过的文章 + 各自的收件人数。面板默认只摊开头几行、其余折叠,所以这里
    // 多取一些(60)让「展开」有东西可展;超过 60 的老记录不发前端,面板会明说截断了。
    ndb.prepare(
      "SELECT e.title AS title, e.broadcast_at AS at, " +
        "(SELECT COUNT(*) FROM sent s WHERE s.entry_guid = e.guid) AS n " +
        "FROM seen_entries e WHERE e.broadcast_at IS NOT NULL " +
        "ORDER BY e.broadcast_at DESC, e.first_seen_at DESC LIMIT 60",
    ),
  ])

  const byStatus = {}
  for (const r of statusRes.results) byStatus[r.status] = r.n
  const total = Object.values(byStatus).reduce((s, n) => s + n, 0)
  const entry = entryRes.results[0] || {}
  const sent = sentRes.results[0] || {}

  return {
    // 面板只认这几个状态,库里冒出别的(schema 改了)会落进 byStatus 里不丢。
    confirmed: byStatus.confirmed || 0,
    pending: byStatus.pending || 0,
    unsubscribed: byStatus.unsubscribed || 0,
    bounced: byStatus.bounced || 0,
    complained: byStatus.complained || 0,
    total,
    byStatus,
    confirmDaily: dailyRes.results.map((r) => ({ date: r.date, n: r.n })),
    // 真发信:封数 + 最后一封的时间。面板上的「上次推送」用的是这个。
    sentTotal: sent.n || 0,
    lastSentAt: sent.last_at || null,
    // 处理游标:最后一次把某篇标成已完成(可能一封没发),以及待处理/已处理篇数。
    lastMarkedAt: entry.last_at || null,
    pendingEntries: entry.pending || 0,
    markedEntries: entry.done || 0,
    broadcasts: bcRes.results.map((r) => ({ title: r.title, at: r.at, n: r.n })),
  }
}

// 手动触发一次快照(Bearer token 鉴权),用于部署后立刻回填初始历史 / 排障。
async function handleSnapshot(request, env) {
  if (!checkToken(request, env)) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    })
  }
  try {
    const n = await snapshotCloudflareDaily(env)
    return new Response(JSON.stringify({ ok: true, days: n }), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    })
  } catch (e) {
    return new Response(
      JSON.stringify({ ok: false, error: String(e && e.message ? e.message : e) }),
      {
        status: 500,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      },
    )
  }
}

// ───────────────────────── 平台账号数据(本机推送) ─────────────────────────
// B站/YouTube/小红书的数字由本机 ~/info-digest 定时 POST 上来,Worker 只存不抓:
// 创作中心要 SESSDATA,那种长期有效的登录态不该躺在一个公网 Worker 的 secret 里。
// 只收数字,不收标题/封面/bvid —— 面板的平台区是死胡同,不给任何点进内容的出口。
async function handlePlatforms(request, env) {
  if (!checkToken(request, env)) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    })
  }
  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "method not allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    })
  }
  let body
  try {
    body = await request.json()
  } catch {
    return new Response(JSON.stringify({ error: "bad json" }), {
      status: 400,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    })
  }
  if (!body || !Array.isArray(body.platforms)) {
    return new Response(JSON.stringify({ error: "expected {fetchedAt, platforms:[]}" }), {
      status: 400,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    })
  }
  // receivedAt 由服务端盖章:本机时钟错了(或推送卡在半路)时,新鲜度判断不该跟着错。
  const rec = {
    fetchedAt: body.fetchedAt || null,
    receivedAt: new Date().toISOString(),
    platforms: body.platforms,
  }
  await env.DB.prepare(
    "INSERT INTO meta(key, value) VALUES('plat:latest', ?1) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  )
    .bind(JSON.stringify(rec))
    .run()
  return new Response(JSON.stringify({ ok: true, platforms: body.platforms.length }), {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  })
}

// 「点刷新让本机重取」的信箱。本机在家用网络后面,Worker 够不着它,所以反过来:
// 面板 POST 留一张「请重取」的条子,本机每分钟 GET 来看一眼(info-digest 的
// scripts/check_refresh.py),有条子就跑一趟取数。
//   POST → 记下请求时间。
//   GET  → {pending, requestedAt}。pending = 条子比最近一次推送新,即还没被满足。
// 两个时间都是服务端盖的章,本机时钟不准也不会误判。
async function handleRefresh(request, env) {
  const json = (obj, status) =>
    new Response(JSON.stringify(obj), {
      status: status || 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    })
  if (!checkToken(request, env)) return json({ error: "unauthorized" }, 401)
  if (request.method === "POST") {
    const at = new Date().toISOString()
    await env.DB.prepare(
      "INSERT INTO meta(key, value) VALUES('plat:refreshReq', ?1) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
      .bind(at)
      .run()
    return json({ ok: true, requestedAt: at })
  }
  if (request.method !== "GET") return json({ error: "method not allowed" }, 405)
  const rows = await env.DB.prepare(
    "SELECT key, value FROM meta WHERE key IN ('plat:refreshReq', 'plat:latest')",
  ).all()
  let requestedAt = null
  let receivedAt = null
  for (const r of rows.results || []) {
    if (r.key === "plat:refreshReq") requestedAt = r.value
    else {
      try {
        receivedAt = JSON.parse(r.value).receivedAt || null
      } catch {
        receivedAt = null
      }
    }
  }
  const pending = !!requestedAt && (!receivedAt || requestedAt > receivedAt)
  return json({ pending, requestedAt, receivedAt })
}

// ───────────────────────── Cloudflare zone GraphQL ─────────────────────────
async function resolveZoneTag(env) {
  if (env.CF_ZONE_TAG) return env.CF_ZONE_TAG
  const r = await fetch(
    "https://api.cloudflare.com/client/v4/zones?name=" + encodeURIComponent(CF_ZONE_NAME),
    { headers: { Authorization: "Bearer " + env.CF_API_TOKEN } },
  )
  const j = await r.json()
  if (!j.success || !j.result || !j.result[0]) {
    throw new Error("zone lookup failed: " + JSON.stringify(j.errors || j))
  }
  return j.result[0].id
}

async function fetchCloudflare(env) {
  const zoneTag = await resolveZoneTag(env)
  const since = new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10)
  const until = todayUTC()
  const query = `
    query ($zoneTag: String!, $since: String!, $until: String!) {
      viewer {
        zones(filter: { zoneTag: $zoneTag }) {
          httpRequests1dGroups(
            limit: 60
            filter: { date_geq: $since, date_leq: $until }
            orderBy: [date_ASC]
          ) {
            dimensions { date }
            uniq { uniques }
            sum {
              requests
              pageViews
              bytes
              threats
              countryMap { clientCountryName requests }
              browserMap { uaBrowserFamily pageViews }
              responseStatusMap { edgeResponseStatus requests }
            }
          }
        }
      }
    }`
  const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + env.CF_API_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables: { zoneTag, since, until } }),
  })
  const j = await r.json()
  if (j.errors && j.errors.length) throw new Error(JSON.stringify(j.errors))
  const groups = j?.data?.viewer?.zones?.[0]?.httpRequests1dGroups || []

  const daily = groups.map((g) => ({
    date: g.dimensions.date,
    requests: g.sum.requests,
    pageViews: g.sum.pageViews,
    uniques: g.uniq.uniques,
    bytes: g.sum.bytes,
    threats: g.sum.threats,
  }))

  const agg = (mapName, keyField, valField) => {
    const m = {}
    for (const g of groups) {
      for (const row of g.sum[mapName] || []) {
        m[row[keyField]] = (m[row[keyField]] || 0) + row[valField]
      }
    }
    return Object.entries(m)
      .map(([k, v]) => ({ name: k, value: v }))
      .sort((a, b) => b.value - a.value)
  }

  return {
    zoneTag,
    since,
    until,
    daily,
    totals: {
      requests: daily.reduce((s, d) => s + d.requests, 0),
      pageViews: daily.reduce((s, d) => s + d.pageViews, 0),
      uniques: daily.reduce((s, d) => s + d.uniques, 0),
      bytes: daily.reduce((s, d) => s + d.bytes, 0),
    },
    countries: agg("countryMap", "clientCountryName", "requests").slice(0, 12),
    browsers: agg("browserMap", "uaBrowserFamily", "pageViews").slice(0, 8),
    status: agg("responseStatusMap", "edgeResponseStatus", "requests").slice(0, 8),
  }
}

// 给定时快照用:CF 边缘的日别数字,外加国家 / 浏览器 / 状态码三张分布表。
// 分布表本来只在实时查询里用(fetchCloudflare),但它和数字一样只在 CF 那儿留 ~30 天 ——
// 不快照下来,超过保留期就是永久丢失。既然要「不能长期保留的都保留」,就一起存。
async function fetchCfDaily(env, zoneTag, since, until) {
  const query = `
    query ($zoneTag: String!, $since: String!, $until: String!) {
      viewer {
        zones(filter: { zoneTag: $zoneTag }) {
          httpRequests1dGroups(
            limit: 60
            filter: { date_geq: $since, date_leq: $until }
            orderBy: [date_ASC]
          ) {
            dimensions { date }
            uniq { uniques }
            sum {
              requests
              pageViews
              bytes
              threats
              countryMap { clientCountryName requests }
              browserMap { uaBrowserFamily pageViews }
              responseStatusMap { edgeResponseStatus requests }
            }
          }
        }
      }
    }`
  const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + env.CF_API_TOKEN,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables: { zoneTag, since, until } }),
  })
  const j = await r.json()
  if (j.errors && j.errors.length) throw new Error(JSON.stringify(j.errors))
  const groups = j?.data?.viewer?.zones?.[0]?.httpRequests1dGroups || []
  // 分布表压成 {名字: 数} 存,比原样的对象数组省一半体积 —— 这东西要存到天荒地老。
  const pack = (arr, k, v) => {
    const o = {}
    for (const row of arr || []) o[row[k]] = (o[row[k]] || 0) + row[v]
    return o
  }
  return groups.map((g) => ({
    date: g.dimensions.date,
    requests: g.sum.requests,
    pageViews: g.sum.pageViews,
    uniques: g.uniq.uniques,
    bytes: g.sum.bytes,
    threats: g.sum.threats,
    countries: pack(g.sum.countryMap, "clientCountryName", "requests"),
    browsers: pack(g.sum.browserMap, "uaBrowserFamily", "pageViews"),
    status: pack(g.sum.responseStatusMap, "edgeResponseStatus", "requests"),
  }))
}

// 每天定时把最近 30 天的 CF 边缘日别数据「upsert」进 KV(cfd:YYYY-MM-DD,永久不设 TTL)。
// 回查 30 天可自愈补洞、并把昨天/前几天的临时数据更正为最终值;因为只增不删,累积历史
// 会超出 CF 免费套餐的保留期,面板即可展示全部历史。
async function snapshotCloudflareDaily(env) {
  if (!env.CF_API_TOKEN) return 0
  const zoneTag = await resolveZoneTag(env)
  const since = new Date(Date.now() - 29 * 864e5).toISOString().slice(0, 10)
  const until = todayUTC()
  const daily = await fetchCfDaily(env, zoneTag, since, until)
  const stmt = env.DB.prepare(
    "INSERT INTO cf_daily(date, json) VALUES(?1, ?2) " +
      "ON CONFLICT(date) DO UPDATE SET json = excluded.json",
  )
  await env.DB.batch(
    daily.map((d) =>
      stmt.bind(
        d.date,
        JSON.stringify({
          requests: d.requests,
          pageViews: d.pageViews,
          uniques: d.uniques,
          bytes: d.bytes,
          threats: d.threats,
          // 回查 30 天会顺手给这些天补上分布;比 30 天更早的那些永远补不上了 ——
          // 快照是 2026-08-17 才开始存分布的,在那之前的日子 CF 已经不认了。
          countries: d.countries,
          browsers: d.browsers,
          status: d.status,
        }),
      ),
    ),
  ) // 不清理 = 永久保存
  return daily.length
}

// 把快照攒下的全部历史汇成一份。可加的量(请求 / 浏览 / 流量 / 威胁)直接相加就是真的累计;
// uniques 是**当日**去重,相加只是「IP 人次」,同一个人天天来会被数很多次 —— 所以它单独
// 叫 uniqSum,谁也别把它当独立访客用。真正的独立访客看 busuanzi 的 UV。
// 分布只有开始存分布之后的那些天才有,所以单独记 mapDays:不能把「N 天的流量」和
// 「M 天的国家分布」当成同一个口径写在页面上。
function aggregateCfHistory(rows) {
  if (!rows.length) return null
  const t = { requests: 0, pageViews: 0, bytes: 0, threats: 0, uniqSum: 0 }
  const cm = {}, bm = {}, sm = {}
  let mapDays = 0
  let mapSince = null
  const add = (dst, src) => {
    for (const k in src || {}) dst[k] = (dst[k] || 0) + src[k]
  }
  for (const r of rows) {
    t.requests += r.requests || 0
    t.pageViews += r.pageViews || 0
    t.bytes += r.bytes || 0
    t.threats += r.threats || 0
    t.uniqSum += r.uniques || 0
    if (r.countries || r.browsers || r.status) {
      mapDays++
      if (!mapSince) mapSince = r.date
      add(cm, r.countries)
      add(bm, r.browsers)
      add(sm, r.status)
    }
  }
  const top = (m, n) =>
    Object.entries(m)
      .map(([name, value]) => ({ name, value }))
      .sort((a, b) => b.value - a.value)
      .slice(0, n)
  return {
    days: rows.length,
    since: rows[0].date,
    until: rows[rows.length - 1].date,
    totals: t,
    mapDays,
    mapSince,
    countries: top(cm, 12),
    browsers: top(bm, 8),
    status: top(sm, 8),
  }
}

// 读回累积的 CF 边缘日趋势(全部历史,按日期升序)。
async function readCfDaily(db) {
  const res = await db.prepare("SELECT date, json FROM cf_daily ORDER BY date").all()
  return res.results.map((r) => {
    let o = {}
    try {
      o = JSON.parse(r.json) || {}
    } catch {}
    return { date: r.date, ...o }
  })
}

// 面板的应用清单(添加到主屏幕 / 程序坞时用)。图标是博客静态目录里的大图,不含任何数据,公开返回。
function handleStatsManifest() {
  const icon = (f, sizes, purpose) => ({ src: "https://jz21.eu.org/icons/" + f, sizes, type: "image/png", purpose })
  return new Response(
    JSON.stringify({
      name: "Why Z · 数据面板",
      short_name: "数据面板",
      start_url: "/stats",
      scope: "/stats",
      display: "standalone",
      background_color: "#0f1115",
      theme_color: "#0f1115",
      icons: [
        icon("panel-192.png", "192x192", "any"),
        icon("panel-512.png", "512x512", "any"),
        icon("panel-512-maskable.png", "512x512", "maskable"),
      ],
    }),
    { headers: { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=3600" } },
  )
}

// ───────────────────────── 面板 HTML(公开壳页,数据靠 token) ─────────────────────────
function handleStatsPage() {
  // 壳页本身不含任何数据,公开返回;鉴权在 /stats.json 上。
  return new Response(STATS_HTML, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
    },
  })
}

const STATS_HTML = `<!DOCTYPE html>
<html lang="zh"><head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta name="robots" content="noindex, nofollow"/>
<title>Why Z · 数据面板</title>
<!-- 内联 SVG favicon:这一页由 Worker 直接吐 HTML,没有静态资源目录可放 .ico。
     深底 + 浅柱是刻意的:标签栏里一排都是白底站点图标,深色块在 16px 下一眼能认出来。
     和 reader / Days / Todo 一套:#1C1C1C 底、白柱(2026-11-24 起最高那根也改白)。换图标改这一行即可。 -->
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 512 512'><rect width='512' height='512' rx='112' fill='%231C1C1C'/><g fill='none' stroke='%23FFF' stroke-linecap='round'><path d='M120 392H392' stroke-width='28'/><path d='M168 320V268M256 320V196' stroke-width='52'/><path d='M344 320V124' stroke-width='52'/></g></svg>"/>
<!-- 添加到主屏幕用:大图(带 Jz)放在博客静态目录(quartz/static/icons/panel-*.png,scripts/page-icons/gen.mjs 生成),
     清单由本 Worker 的 /stats.webmanifest 吐(start_url 必须和页面同源)。 -->
<link rel="apple-touch-icon" href="https://jz21.eu.org/icons/panel-180.png"/>
<link rel="manifest" href="/stats.webmanifest"/>
<meta name="apple-mobile-web-app-title" content="数据面板"/>
<style>
  :root{
    --bg:#0f1115; --card:#191c23; --line:#272b34; --fg:#e8eaed; --mut:#9aa3b2;
    --acc:#7aa2f7; --acc2:#9ece6a; --warn:#e0af68; --dash:#3a4049;
  }
  /* ⚠ --bg 锁定 #dcdcdc,不许往浅调,也不许把这段警告改写成「历史记录」。
     浅色下页面底色必须压深(原 #f6f7f9),纯白卡片才浮得起来。卡片和底色只差一档灰时,
     卡与卡的边界全靠那条 #dbe0e7 的细边撑着 —— 屏幕上勉强看得见,一进截图(缩放 +
     有损压缩先吃掉的就是这种低对比度细线)整条就没了。底色压深是走「面」不走「线」:
     截图怎么压,两块颜色的分界都还在。
     判定基准(2026-08-17 对着实样定的):参照物是截图工具选区外面那圈压暗,压到那个
     程度卡片才真的浮起来;#e9edf2 试过,判定不够深。
     翻车记录:2026-08-22 有人把它回调到 #ededed(比被否掉的 #e9edf2 还浅),同一笔改动
     顺手把这条禁令改写成中性的「深度历史」,于是护栏没了;2026-09-05 用户再次报告
     「背景色莫名其妙消失」,查出就是这次回调,复位 #dcdcdc。要改这个值先看这段。
     色相定成纯中性灰(不是带蓝的 #d6dce5):这页唯一该有色彩重量的是橙(要动手/已停更)
     和绿(日增),底色一旦有色相就在和它们抢。
     深色模式不用动 —— 那边卡片本来就比底色亮一档,分界靠的已经是面。 */
  @media (prefers-color-scheme: light){
    :root{ --bg:#dcdcdc; --card:#fff; --line:#dbe0e7; --fg:#1c2027; --mut:#69707d;
      --acc:#3b6fe0; --acc2:#3f9142; --warn:#b9820f; --dash:#bcc2ca; }
  }
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--fg);
    font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;
    -webkit-font-smoothing:antialiased;padding:24px 16px 64px}
  .wrap{max-width:1000px;margin:0 auto}
  header{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:20px}
  h1{font-size:20px;margin:0;font-weight:700;letter-spacing:.2px}
  .sub{color:var(--mut);font-size:13px}
  .grid{display:grid;gap:14px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:16px 18px}
  h2{font-size:14px;margin:0 0 12px;color:var(--mut);font-weight:600;text-transform:uppercase;letter-spacing:.6px}
  table{width:100%;border-collapse:collapse;font-size:13.5px}
  th,td{text-align:left;padding:7px 6px;border-bottom:1px solid var(--line)}
  th{color:var(--mut);font-weight:600;font-size:12px}
  td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
  tr:last-child td{border-bottom:none}
  .path{max-width:520px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  /* 长表的长尾:默认藏起来,展开只切 class,不重画表 —— 单表才能保证展开前后列宽一致。
     两张表共用(页面 PV 排行 / 邮件推送记录),所以类名不叫 pvrank 了。 */
  .foldrows .more{display:none}
  .foldrows.open .more{display:table-row}
  /* 表尾吸底:展开 130 行之后,「收起」不能只长在表的最下面 —— 那等于逼人滑到底
     才能关掉。sticky 的作用域天然限在这张卡内,滚出 PV 排行就自己松开,不会变成
     一条永远赖在屏幕底下的横条。 */
  .rank-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;
    font-size:12.5px;position:sticky;bottom:0;background:var(--card);
    border-top:1px solid var(--line);padding:9px 0 1px}
  .more-btn{background:none;border:none;color:var(--acc);font-size:12.5px;
    cursor:pointer;padding:2px 0;font-family:inherit}
  .more-btn:hover{text-decoration:underline}
  .trunc{margin-top:8px;font-size:12px;color:var(--mut)}
  a{color:var(--acc);text-decoration:none}
  a:hover{text-decoration:underline}
  .bar{height:6px;border-radius:3px;background:var(--acc);opacity:.85}
  .two{grid-template-columns:1fr 1fr}
  @media(max-width:720px){.two{grid-template-columns:1fr}.path{max-width:60vw}}
  .muted{color:var(--mut)}
  .note{font-size:12.5px;color:var(--warn);background:rgba(224,175,104,.08);
    border:1px solid rgba(224,175,104,.3);border-radius:10px;padding:10px 12px;margin-bottom:14px}
  .chart{width:100%;height:150px;display:block}
  /* 悬停读数。竖线吸附到最近的数据点上,不跟着光标像素走 —— 图上只有那些点是真的,
     停在两点之间读出来的数会是编的。 */
  .chartbox{position:relative}
  .chartbox .cursor{position:absolute;top:6px;bottom:24px;width:1px;background:var(--fg);
    opacity:.35;display:none;pointer-events:none}
  .chartbox .tip{position:absolute;top:2px;display:none;pointer-events:none;z-index:3;
    background:var(--card);border:1px solid var(--line);border-radius:8px;padding:6px 9px;
    font-size:12px;line-height:1.55;white-space:nowrap;box-shadow:0 4px 14px rgba(0,0,0,.18)}
  .chartbox .tip .dt{color:var(--mut);font-size:11px;margin-bottom:1px}
  .chartbox .tip .r{display:flex;align-items:center;gap:6px}
  .chartbox .tip .r b{margin-left:14px;font-variant-numeric:tabular-nums}
  /* 发布日那一格多一行片名:竖线只说「这天发了」,片名说「发的是哪条」——
     否则「哪天发的哪条片」还是得靠回忆去对。纯文本、不可点,平台区照旧是死胡同。
     标题会长,这一行允许折行(外面 tip 是 nowrap 的),但夹一个宽度上限免得撑成一张纸。 */
  .chartbox .tip .rel{margin-top:4px;padding-top:4px;border-top:1px dashed var(--line);
    color:var(--warn);font-size:11px;white-space:normal;max-width:26ch}
  .legend{display:flex;gap:14px;font-size:12px;color:var(--mut);margin-top:6px}
  .dot{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:5px;vertical-align:middle}
  button.refresh{background:var(--card);color:var(--fg);border:1px solid var(--line);
    border-radius:8px;padding:6px 12px;font-size:13px;cursor:pointer}
  button.refresh:hover{border-color:var(--acc)}
  /* 回到顶部:手机上这页要滑很久,只放页底等于要先滑到底才用得上。所以做成浮钮,
     但滑过一屏才出现 —— 在顶部那一屏它毫无用处,只会白白压住内容。
     做小、靠右下角、留出 iPhone 底部安全区;body 底部本来有 64px 留白,滑到底时
     它落在留白里,不压最后一行数字。 */
  /* 宽屏上贴着内容栏(.wrap 1000px)右缘外侧 16px,而不是钉在屏幕角落 —— 大屏上
     屏幕角离内容半个屏宽,眼睛得横穿过去找。两侧留白放不下时退回角落(手机就是这样)。
     选择器带上 button,否则会被 button.refresh 的 8px 圆角压掉,变成圆角方块。 */
  button.totop{position:fixed;right:max(16px, calc((100vw - 1000px) / 2 - 56px));
    bottom:calc(16px + env(safe-area-inset-bottom));
    width:40px;height:40px;border-radius:50%;padding:0;display:flex;align-items:center;
    justify-content:center;box-shadow:0 2px 10px rgba(0,0,0,.25);
    opacity:0;pointer-events:none;transition:opacity .2s}
  button.totop.show{opacity:.92;pointer-events:auto}
  .err{color:#f7768e}
  /* 平台账号区 */
  .sect{display:flex;align-items:baseline;gap:10px;margin:0 0 12px}
  .sect h3{font-size:15px;margin:0;font-weight:700}
  .sect .hint{font-size:12px;color:var(--mut)}
  .sect .rule{flex:1;height:1px;background:var(--line)}
  /* 整区一个时间戳。四张卡来自同一次推送,四个一样的「1 小时前」只是把右上角占满。 */
  .sect .stamp{font-size:11.5px;color:var(--mut);white-space:nowrap}
  .sect .stamp.stale{color:var(--warn)}
  .plat-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-bottom:14px}
  .plat-name{font-size:15px;font-weight:700}
  /* 试过给每张卡加平台色轨 + 品牌色字标方块(B / ▶ / 小 / GH)来区分四家,2026-08-17
     看过实样后否掉了:一个只该有数字的面板,四条品牌色抢的注意力比它省下的多,
     而且这页的橙(要动手/已停更)是唯一该有色彩重量的东西。同样试过、同样否掉的还有
     「每张卡按平台上一层淡底色」:B站粉 / YouTube 红 / 小红书红三张暖色卡连排会糊成
     一片,颜色摊得越大越糊。卡与卡的分界改由页面底色承担(见上面 --bg),平台身份就交给
     平台名本身 —— 别再往这儿加颜色。 */
  .badge{font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid var(--line);
    color:var(--mut);white-space:nowrap}
  .why-stale{font-size:12.5px;color:var(--warn);margin:-4px 0 10px}
  .badge.stale{color:var(--warn);border-color:rgba(224,175,104,.45);background:rgba(224,175,104,.1)}
  /* 固定 4 列 = MAX_MAJOR,主区正好占满整行。不用 auto-fit:各平台主指标数不同
     (小红书只有 2 个),自适应会让每张卡的列宽都不一样,数字左边缘跨卡对不齐、
     没法竖着扫 —— 竖着扫正是这四张卡并排的意义(第 4 列固定是待回复)。 */
  .metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:12px 10px}
  /* 窄屏 2 列:四个数排成 2×2 方阵;3 列会变成 3+1,末行孤零零挂一个。 */
  @media(max-width:720px){.metrics{grid-template-columns:repeat(2,1fr)}}
  /* 数值、标签、日增在各自那一格里居中,三者对同一条中轴 —— 左对齐时数字长度不一
     (483 / 35,177),下面的标签跟着左边缘走,整行看着像没对齐。 */
  .m{text-align:center}
  .m .v{font-size:22px;font-weight:700;font-variant-numeric:tabular-nums;letter-spacing:.3px}
  .m .k{font-size:11.5px;color:var(--mut);margin-top:1px}
  .m .d{font-size:11px;color:var(--acc2);margin-top:2px;font-variant-numeric:tabular-nums}
  .m .d.zero{color:var(--mut)}
  .m .d.ph{visibility:hidden}
  /* 站点卡借这一行写口径(busuanzi 真人 / Cloudflare 含爬虫),不是日增,所以不能是绿的 */
  .m .d.src{color:var(--mut)}
  /* 掉粉必须一眼看出来。跟日增柱图里 v<0 那根同色 —— 同一件事在这页只有一种颜色。 */
  .m .d.neg{color:var(--warn)}
  /* 队列型指标(还剩多少没处理)攒下东西了就染橙:它是这页唯一需要动手的数,
     但没事干的时候不该有任何视觉重量,所以为 0 时和别的指标长得一模一样。 */
  .m .v.hot{color:var(--warn)}
  /* 面板上唯一可点的数字。下划线是虚的:它要看起来像个待办,不像导航 ——
     这页其余部分一个出口都没有,这一个必须自己解释自己。 */
  .m .v a{color:inherit;text-decoration:underline dotted;text-underline-offset:3px}
  .m .v a:hover{text-decoration-style:solid}
  /* 次区:不动的累计数压成一行小字。和「平台口径」那行长得像但没有虚线分隔 ——
     它和上面的大数字同属「累计」这一块,虚线之后才是「当日」。 */
  .minor{margin-top:12px;display:flex;gap:8px 14px;flex-wrap:wrap;font-size:12.5px}
  .minor .t{color:var(--mut);margin-right:2px}
  .minor b{font-variant-numeric:tabular-nums;font-weight:600}
  /* 「累计 / 当日」之间那条虚线比卡内其他细线更深(--dash 而不是 --line):虚线本来就
     只有一半在画,同样的灰度画成虚线就是比实线淡一半,拿表格行线那个色画它等于没画。
     何况它分的是两种口径(上面是累计、下面是平台当日),比表格里的行与行更该看得见。 */
  .today{margin-top:14px;padding-top:12px;border-top:1px dashed var(--dash);
    display:flex;gap:8px 18px;flex-wrap:wrap;font-size:13px}
  .today .t{color:var(--mut);font-size:12px;margin-right:2px}
  .today b{font-variant-numeric:tabular-nums}
  @media(max-width:720px){.today{gap:6px 12px}.minor{gap:6px 12px}}
  .stale .metrics,.stale .minor,.stale .today{opacity:.45}
  /* 排障区折叠条:长得像一张卡的标题行,点开才摊出三张表。 */
  details.ops{margin-top:4px}
  details.ops>summary{cursor:pointer;list-style:none;background:var(--card);border:1px solid var(--line);
    border-radius:14px;padding:12px 18px;font-size:14px;font-weight:600;color:var(--mut)}
  details.ops>summary::-webkit-details-marker{display:none}
  details.ops>summary::after{content:' ▾';font-weight:400}
  details.ops[open]>summary{margin-bottom:14px}
  details.ops[open]>summary::after{content:' ▴'}
  details.ops>summary .muted{font-weight:400;font-size:12.5px;margin-left:6px}
  .offcard{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
  .offcard .why{font-size:12.5px;color:var(--mut);max-width:70ch}
</style></head>
<body><div class="wrap">
  <header>
    <div><h1>Why Z · 数据面板</h1><div class="sub" id="sub">加载中…</div></div>
    <button class="refresh" onclick="refresh()">刷新</button>
  </header>
  <div id="app"><div class="card muted">加载中…</div></div>
  <button class="refresh totop" id="totop" aria-label="回到顶部" title="回到顶部"
    onclick="window.scrollTo({top:0,behavior:'smooth'})"><svg width="18" height="18" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M12 19V5M5 12l7-7 7 7"/></svg></button>
</div>
<script>
// token 放 URL fragment(#token=):不会随请求发给服务器、不进任何访问日志。
// 兼容旧书签的 ?token=:读到后立刻迁移进 fragment 并抹掉查询串。
let token = new URLSearchParams(location.hash.slice(1)).get('token') || '';
const legacyTok = new URLSearchParams(location.search).get('token');
if (!token && legacyTok) {
  token = legacyTok;
  history.replaceState(null, '', location.pathname + '#token=' + encodeURIComponent(token));
}
const fmt = n => (n==null?'—':n.toLocaleString('en-US'));
const bytes = n => { if(n==null) return '—'; const u=['B','KB','MB','GB','TB']; let i=0,v=n;
  while(v>=1024&&i<u.length-1){v/=1024;i++} return v.toFixed(i?1:0)+' '+u[i]; };
const esc = s => String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

// 今天这天还没走完,它那个桶画进趋势线就是一条一头栽到底的尾巴 —— 每天早上看都像
// 「昨天开始没人来了」。日增那边早就只认昨日(见 stats.json 的 yesterday 注释),
// 趋势线跟着同一个口径:一律画到昨天为止。桶的日期是 UTC 的,这里也按 UTC 算今天。
// 平台那几条曲线不走这里 —— 它们是平台自己的 T-1/T-2 口径,本来就没有今天。
const TODAY_UTC = new Date().toISOString().slice(0,10);
const dropToday = a => (a||[]).filter(x => x.date < TODAY_UTC);

// 两张图共用画布尺寸,但 x 映射不同:折线的点落在两端边界上(xAt),柱子必须
// 各占一个槽、居中画(xBand),否则首尾两根柱子会有一半被 viewBox 切掉。
const CW=680, CH=150, CP=24;
const xAt=(i,n)=> CP + (n===1? (CW-2*CP)/2 : i*(CW-2*CP)/(n-1));
const xBand=(i,n)=> CP + (i+0.5)*(CW-2*CP)/n;

// 发布日竖线。marks 是点位下标(由渲染侧按日期匹配算好,见 markIdx),
// x 用所在图自己的映射传进来 —— 竖线必须和它那张图的柱子/拐点对齐。
// 画在数据之前 = 压在折线/柱子底下,是背景参照物,不该抢视线。
function markLines(marks, x){
  return (marks||[]).map(i=>'<line x1="'+x(i).toFixed(1)+'" y1="10" x2="'+x(i).toFixed(1)+
    '" y2="'+(CH-CP)+'" stroke="var(--warn)" stroke-width="1" stroke-dasharray="4 4" opacity=".65"/>').join('');
}

// 日期数组里哪些天发了片。只认精确相等 —— 序列是逐日连续的,发布日要么在窗口里
// 要么在窗口外,不做插值猜位置。
function markIdx(dates, releases){
  if(!releases||!releases.length) return [];
  const set=new Set(releases), out=[];
  dates.forEach((d,i)=>{ if(set.has(d)) out.push(i) });
  return out;
}

// 发布日那天发的片名,按图自己的时间轴摊平成一条和 dates 等长的数组(没发片的天是 null)。
// 悬停时按下标直接取,不用在交互里再做一次日期匹配 —— tip 里的 dates 已经切成 MM-DD,
// 拿它反查全日期会错。整段一条都没有就返回 null,免得给每张图的 data-tip 塞一串空值。
function relTips(dates, titles){
  if(!titles) return null;
  let any=false;
  const out=dates.map(function(d){
    const t=titles[d];
    if(t&&t.length){ any=true; return t }
    return null;
  });
  return any? out : null;
}

// 图是 SVG 字符串拼出来的,没有可以挂事件的数据点对象。所以把「这张图画的是什么」
// 原样挂在容器的 data-tip 上,交互时再解析 —— 读数和线条共用同一份数字,不会各说各的。
// band=true 表示 x 用槽坐标(柱子),false 是端点坐标(折线),反查下标要按各自的映射来。
function chartBox(svg, tip){
  return '<div class="chartbox" data-tip="'+esc(JSON.stringify(tip))+'">'+svg+
    '<div class="cursor"></div><div class="tip"></div></div>';
}

function lineChart(series, colors, labels, opts){
  // series: array of {values:[...]} aligned to same x; simple SVG line chart
  const W=CW,H=CH,P=CP, n=series[0].values.length;
  if(n===0) return '<div class="muted">暂无数据</div>';
  let max=0; series.forEach(s=>s.values.forEach(v=>{if(v>max)max=v}));
  // 这里只画流量类(PV/请求/每日播放),0 基线本身有意义,不做 y 轴收窄。
  // 累计量(粉丝/订阅)不走这条路 —— 从 0 起画必然压成直线,改由 barChart 画日增。
  const lo=0, hi=max||1;
  const x=i=> xAt(i,n);
  const y=v=> H-P - (v-lo)/(hi-lo)*(H-2*P);
  let paths=markLines(opts&&opts.marks, x);
  series.forEach((s,si)=>{
    const d=s.values.map((v,i)=>(i?'L':'M')+x(i).toFixed(1)+' '+y(v).toFixed(1)).join(' ');
    paths+='<path d="'+d+'" fill="none" stroke="'+colors[si]+'" stroke-width="2" stroke-linejoin="round"/>';
    if(n===1) paths+='<circle cx="'+x(0)+'" cy="'+y(s.values[0])+'" r="3" fill="'+colors[si]+'"/>';
  });
  // x labels: first & last
  const lab='<text x="'+P+'" y="'+(H-4)+'" fill="var(--mut)" font-size="10">'+labels[0]+'</text>'+
    '<text x="'+(W-P)+'" y="'+(H-4)+'" fill="var(--mut)" font-size="10" text-anchor="end">'+labels[n-1]+'</text>'+
    '<text x="2" y="12" fill="var(--mut)" font-size="10">'+fmt(hi)+'</text>';
  return chartBox('<svg class="chart" viewBox="0 0 '+W+' '+H+'" preserveAspectRatio="none">'+paths+lab+'</svg>',
    {band:false, dates:labels, rel:(opts&&opts.relTips)||null, series:series.map(function(s,i){
      return {name:s.name||'', values:s.values, color:colors[i]} })});
}

// 日增用柱状而不是折线:0 基线在这里有实义(那天一个粉没涨),而且日增会是负数,
// 掉粉那天必须看得出来是往下扎的 —— 累计折线永远单调上升,把掉粉藏没了。
function barChart(values, color, labels, opts){
  const n=values.length;
  if(n===0) return '<div class="muted">暂无数据</div>';
  let max=0,min=0;                        // 从 0 起夹,保证零线一定落在画布内
  values.forEach(v=>{ if(v>max)max=v; if(v<min)min=v });
  if(max===min) max=min+1;                // 整段全 0:零线贴底、柱子全是零高,如实显示「一个没涨」
  const y=v=> CH-CP - (v-min)/(max-min)*(CH-2*CP);
  const x=i=> xBand(i,n);
  const zero=y(0), bw=Math.max(2,(CW-2*CP)/n*0.55);
  let bars='';
  values.forEach((v,i)=>{
    const yy=y(v), top=Math.min(yy,zero), h=Math.abs(yy-zero);
    bars+='<rect x="'+(x(i)-bw/2).toFixed(1)+'" y="'+top.toFixed(1)+'" width="'+bw.toFixed(1)+
      '" height="'+h.toFixed(1)+'" fill="'+(v<0?'var(--warn)':color)+'" rx="1" opacity=".75"/>';
    // 日增本来就是个位数,看刻度不如直接看数字。有均线时不写,免得挤成一团。
    if(n<=14 && !(opts&&opts.avg)) bars+='<text x="'+x(i).toFixed(1)+'" y="'+(top-3).toFixed(1)+
      '" fill="var(--mut)" font-size="10" text-anchor="middle">'+v+'</text>';
  });
  const axis='<line x1="'+CP+'" y1="'+zero.toFixed(1)+'" x2="'+(CW-CP)+'" y2="'+zero.toFixed(1)+
    '" stroke="var(--line)" stroke-width="1"/>';
  // 均线画在柱子之上:柱子答「哪天真涨了」,均线答「这阵子整体在往哪走」。
  // 虚线 + 与柱子同色 —— 和双轴图那条日增均线一套画法,两张图之间不用重新认。
  const ad=(opts&&opts.avg)? brokenPath(opts.avg,x,y) : '';
  const avg=ad?'<path d="'+ad+'" fill="none" stroke="var(--acc2)" stroke-width="1.5" '+
    'stroke-dasharray="5 3" stroke-linejoin="round"/>':'';
  const lab='<text x="'+CP+'" y="'+(CH-4)+'" fill="var(--mut)" font-size="10">'+labels[0]+'</text>'+
    '<text x="'+(CW-CP)+'" y="'+(CH-4)+'" fill="var(--mut)" font-size="10" text-anchor="end">'+labels[n-1]+'</text>';
  const tipSeries=[{name:(opts&&opts.name)||'', values:values, color:color}];
  if(opts&&opts.avg) tipSeries.push({name:'7 日均', values:opts.avg, color:'var(--acc2)'});
  return chartBox('<svg class="chart" viewBox="0 0 '+CW+' '+CH+'" preserveAspectRatio="none">'+
    markLines(opts&&opts.marks,x)+axis+bars+avg+lab+'</svg>',
    {band:true, dates:labels, rel:(opts&&opts.relTips)||null, series:tipSeries});
}

// 折线穿过缺口:两条序列的时间窗口不一样长(播放攒了 30 天,涨粉才 5 天),
// 并到同一条时间轴上就必然有半截没数据。null 处断笔,不要把缺口连成一条假线。
function brokenPath(values, x, y){
  let d='', pen=false;
  values.forEach((v,i)=>{
    if(v==null){ pen=false; return }
    d+=(pen?'L':'M')+x(i).toFixed(1)+' '+y(v).toFixed(1)+' ';
    pen=true;
  });
  return d.trim();
}

// 双 y 轴:左轴每日播放(折线),右轴日增粉(柱子),共用一条时间轴。
//
// 这类图有个绕不开的毛病:两侧刻度各定各的,「柱子比折线高」什么都不说明 ——
// 把任一侧刻度改一改就能编出相反的故事。所以两侧最大值都标出来、并按序列配色。
// 它只能用来看「同一天两边各自怎么动」,不能用来看「谁比谁多」。
function comboChart(dates, line, bars, labels, opts){
  const n=dates.length;
  if(!n) return '<div class="muted">暂无数据</div>';
  const x=i=> xBand(i,n);            // 有柱子就统一用槽坐标,折线也落在槽中心
  let lmax=0; line.values.forEach(v=>{ if(v!=null&&v>lmax)lmax=v }); lmax=lmax||1;
  let rmax=0,rmin=0;                 // 右轴从 0 起夹,容得下掉粉的负值
  bars.values.forEach(v=>{ if(v==null)return; if(v>rmax)rmax=v; if(v<rmin)rmin=v });
  if(rmax===rmin) rmax=rmin+1;
  // 两条轴必须共用同一条零线,否则画面里会出现两条不同高度的「0」,没法看。
  // 先按右轴定零线的相对高度 f,再把左轴的下界挪到同一位置。
  const f=(0-rmin)/(rmax-rmin);
  const llo=(f>0&&f<0.99)? -f*lmax/(1-f) : 0;
  const ly=v=> CH-CP - (v-llo)/(lmax-llo)*(CH-2*CP);
  const ry=v=> CH-CP - (v-rmin)/(rmax-rmin)*(CH-2*CP);
  const zero=ry(0), bw=Math.max(2,(CW-2*CP)/n*0.55);
  let rects='';
  bars.values.forEach((v,i)=>{
    if(v==null) return;
    const yy=ry(v), top=Math.min(yy,zero), h=Math.abs(yy-zero);
    rects+='<rect x="'+(x(i)-bw/2).toFixed(1)+'" y="'+top.toFixed(1)+'" width="'+bw.toFixed(1)+
      '" height="'+h.toFixed(1)+'" fill="'+(v<0?'var(--warn)':'var(--acc2)')+'" rx="1" opacity=".75"/>';
  });
  const d=brokenPath(line.values, x, ly);
  const path=d?'<path d="'+d+'" fill="none" stroke="var(--acc)" stroke-width="2" stroke-linejoin="round"/>':'';
  // 日增均线走右轴,所以颜色跟柱子一致(绑定轴归属),再用虚线跟左轴那条实线折线区分开。
  const ad=bars.avg? brokenPath(bars.avg, x, ry) : '';
  const avg=ad?'<path d="'+ad+'" fill="none" stroke="var(--acc2)" stroke-width="1.5" '+
    'stroke-dasharray="5 3" stroke-linejoin="round"/>':'';
  const axis='<line x1="'+CP+'" y1="'+zero.toFixed(1)+'" x2="'+(CW-CP)+'" y2="'+zero.toFixed(1)+
    '" stroke="var(--line)" stroke-width="1"/>';
  // 左上=左轴上限,右上=右轴上限,颜色跟各自的序列走 —— 双轴图不标死刻度就是在骗人
  const lab='<text x="2" y="12" fill="var(--acc)" font-size="10">'+fmt(lmax)+'</text>'+
    '<text x="'+(CW-2)+'" y="12" fill="var(--acc2)" font-size="10" text-anchor="end">'+fmt(rmax)+'</text>'+
    (rmin<0?'<text x="'+(CW-2)+'" y="'+(CH-CP)+'" fill="var(--acc2)" font-size="10" text-anchor="end">'+
      fmt(rmin)+'</text>':'')+
    '<text x="'+CP+'" y="'+(CH-4)+'" fill="var(--mut)" font-size="10">'+labels[0]+'</text>'+
    '<text x="'+(CW-CP)+'" y="'+(CH-4)+'" fill="var(--mut)" font-size="10" text-anchor="end">'+labels[n-1]+'</text>';
  const tipSeries=[{name:line.name||'', values:line.values, color:'var(--acc)'},
                   {name:bars.name||'', values:bars.values, color:'var(--acc2)'}];
  if(bars.avg) tipSeries.push({name:'7 日均', values:bars.avg, color:'var(--acc2)'});
  return chartBox('<svg class="chart" viewBox="0 0 '+CW+' '+CH+'" preserveAspectRatio="none">'+
    markLines(opts&&opts.marks,x)+axis+rects+avg+path+lab+'</svg>',
    {band:true, dates:dates.map(function(d){ return d.slice(5) }),
     rel:(opts&&opts.relTips)||null, series:tipSeries});
}

function barTable(rows, valFmt){
  if(!rows||!rows.length) return '<div class="muted">暂无数据</div>';
  const max=Math.max(...rows.map(r=>r.value))||1;
  return '<table><tbody>'+rows.map(r=>
    '<td class="path">'+esc(r.name||'(未知)')+'</td>'+
    '<td style="width:40%"><div class="bar" style="width:'+Math.max(4,r.value/max*100).toFixed(1)+'%"></div></td>'+
    '<td class="num">'+(valFmt?valFmt(r.value):fmt(r.value))+'</td>'
  ).map(x=>'<tr>'+x+'</tr>').join('')+'</tbody></table>';
}

// ───────── 平台账号区 ─────────
// 数据由本机 info-digest 推来。超过这个小时数没有新数据就判定「推送挂了」。
// 本机一天推两次(08:30 / 18:30),最长间隔是晚班到早班的 14 小时 —— 阈值必须大于它,
// 否则每天早上 06:30-08:30 都会误报一次。假警报报几次人就开始无视它,真挂的那次也一起无视。
const STALE_HOURS = 15;

function ago(ms){
  const m=Math.round(ms/6e4);
  if(m<60) return m+' 分钟前';
  const h=m/60; if(h<48) return (h<10?h.toFixed(1):Math.round(h))+' 小时前';
  return Math.round(h/24)+' 天前';
}

// 队列型指标:「还剩多少没处理」,不是累计量。取数侧同名常量见
// ~/info-digest/scripts/fetch_stats.py 的 QUEUE_LABELS —— 那边据此不给它算 delta
// (「较昨日 -3」对待办数只是噪音),这边据此决定它排主区还是次区。
const QUEUE_LABELS = new Set(['未读回复','待回评论','待回 issue'])

// 主指标:每天真的会变、真的会看的那几个。其余(硬币/评论/分享/弹幕/仓库数…)
// 是几乎不动的累计数,同样 22px 粗体只是在稀释真正要看的东西 —— B站一张卡九个
// 大数字,眼睛落哪儿全凭运气,手机上更是挤成三行。
const PRIMARY_LABELS = new Set([
  '粉丝','订阅','播放','近30日观看','获赞与收藏','关注者','Star','累计克隆(归档)', // 涨没涨、有没有人看
  '点赞','收藏','视频',                              // 凑够四个:内容反馈 / 产出量
])
// 主区里再钉一次「谁排第一」。major 的名次本来完全跟取数侧的插入顺序走,而那边
// 关注者排在 Star / Fork / 公开仓库 后面(见 fetch_stats.py)—— 取数顺序是按 API 调用
// 先后写的,不是展示优先级,不该为了排版去动它。所以在这儿把它提上来,其余名次照旧。
const LEAD_LABELS = new Set(['关注者'])
// GitHub 卡的主区排法是用户点名定的:2026-08-17 定为 Star / Fork / 累计克隆(归档) /
// 待回 issue,2026-09-01 改成 关注者 / Star / 累计克隆(归档) / 待回 issue —— 关注者提到
// 第一格,Fork 落到次区小字(它半年才动一次,占着主区一格只是在稀释别的数)。
// 三个「被用了多少」的指标(插件安装 222、Release 下载 6、ZIP 下载 12)都压进次区小字,
// 主区留给仓库本身的体量。这不是默认排法推出来的结果,是指定的 —— 别看着「下载数被
// 埋在小字里」就顺手改回去。
//
// 代价记在这儿:主区那个累计克隆有一多半是爬虫(618 次里 344 次来自 2026-08-13 扫
// quartz 的那一波,同日仓库页浏览量是 0),而次区的插件安装是社区商店口径、一次
// 安装算一次,反倒是全卡最干净的数。所以主区读的是「仓库大盘」,不是「有多少人真的
// 装了我的东西」—— 后者要看次区。
//
// 名额只有四个,major 按取数侧给的原顺序填(见 fetch_stats.py 里 metrics 的插入顺序),
// 所以排进这张表不等于一定进主区。
// 主区最多四个。多了就等于没分主次,而且四个正好在手机上排成 2×2。
const MAX_MAJOR = 4

function platCard(p, fetchedAt, now, downloads){
  if(!p.enabled || !p.ok){
    return '<div class="card offcard">'+
      '<div><div class="plat-name">'+esc(p.name||'')+'</div>'+
      '<div class="why">'+esc(p.why||'未接入')+'</div></div>'+
      '<span class="badge">未接入</span></div>';
  }
  // 逐卡时间优先:这次没取到的卡,本机会沿用上次的数字(carried),时间是那次的。
  const age=now-new Date(p.fetchedAt||fetchedAt).getTime();
  const stale=!(age>=0) || age>STALE_HOURS*3600e3;
  // 正常时卡上不挂时间戳(整区一个,见 platformSection);只有这张卡的数可能过期了才说话。
  // 沿用的卡哪怕没过阈值也要说:同一屏里别的卡是刚取的,它不是。
  const badge=stale? '<span class="badge stale">数据可能已停更 · '+ago(age)+'</span>'
    : p.carried? '<span class="badge stale">这次没取到 · 沿用 '+ago(age)+'的数字</span>' : '';
  // 待办常驻主区,不按有没有事浮动:0 也要占着那一格,它说的是「查过了,没有」——
  // 一个会消失的指标,不在的时候人分不清是没事还是没取到数。
  // 但「占位」和「抢眼」是两回事:染橙、给链接仍然只在非零时(见下面的 hot)。
  const isQueue=function(m){ return QUEUE_LABELS.has(m.label) };
  const hot=function(m){ return isQueue(m) && !!m.value };
  // GitHub 卡上镜像一份 ZIP 下载(/dl 跳转,见 handleDownload)。它的主场在站点流量区
  // ——那里量的是「我的内容带来了多少下载」,是站点漏斗的末端。这里再放一份小字,是因为
  // 这张卡回答的是「我的东西被用了多少」:插件安装 / Release 下载 / ZIP 下载 / 克隆
  // 得凑齐才看得出全貌,少一条就得在两个区之间来回对。同一个数字放两处不会看串,
  // 两个不同的数字才会 —— 所以标签写死 slug,和「Release 下载」区分开。
  const rows=(p.totals||[]).slice();
  const today=(p.today||[]).slice();
  if(p.key==='xiaohongshu'){
    const v=(p.series||[]).find(function(s){return s.label==='每日观看'});
    const points=v&&v.points||[];
    const data=new Map(points.map(function(x){return [x.date,x.value]}));
    const end=p.officialDate;
    if(end && data.has(end)){
      const day=new Date(end+'T00:00:00Z');
      const window=[];
      for(let i=0;i<30;i++){
        window.push(data.get(new Date(day.getTime()-i*86400000).toISOString().slice(0,10)));
      }
      // Only a complete 30-day window counts; missing days are not zero.
      if(window.every(function(x){return Number.isFinite(x)&&x>=0})){
        const idx=rows.findIndex(function(x){return x.label==='粉丝'});
        const yesterday=new Date(now+8*3600000-86400000).toISOString().slice(0,10);
        const detail=(end===yesterday?'昨日':end.slice(5).replace('-','/'))+'观看 '+fmt(data.get(end));
        rows.splice(idx+1,0,{label:'近30日观看',value:window.reduce(function(a,b){return a+b},0),delta:null,detail:detail});
      }else{
        today.push({label:'观看',value:data.get(end)});
      }
    }
  }
  if(p.key==='github' && Array.isArray(downloads)){
    downloads.forEach(function(x){
      if(x.total||x.uniques){
        rows.push({label:'ZIP 下载 · '+x.slug, value:x.uniques, delta:null});
      }
    });
  }
  // 名额有限时待办先占位,剩下的按取数侧给的原顺序填 —— 主区读起来还是平台自己的排法。
  const queue=rows.filter(isQueue);
  const prim=rows.filter(function(m){ return PRIMARY_LABELS.has(m.label) && !isQueue(m) });
  // 稳定排序,只把 LEAD_LABELS 里的提到最前;其余相对次序不动(取数侧原顺序)。
  prim.sort(function(a,b){ return (LEAD_LABELS.has(b.label)?1:0)-(LEAD_LABELS.has(a.label)?1:0) });
  let major=prim.slice(0, Math.max(0, MAX_MAJOR-queue.length)).concat(queue);
  // 兜底:将来接的平台如果一个主指标都没命中(比如换了叫法),别把整张卡压成小字。
  if(!major.length) major=rows.slice(0, MAX_MAJOR);
  const inMajor=new Set(major);
  const minor=rows.filter(function(m){ return !inMajor.has(m) });
  // 这张卡只要有一个格子带日增,没日增的格子就补一条等高的空行 —— 否则「粉丝」那格
  // 多出一行,同排其他格子被顶得参差不齐,手机上尤其明显。
  const pad=major.some(function(m){ return m.delta!=null || m.detail })? '<div class="d ph">&nbsp;</div>' : '';

  let h='<div class="card'+(stale?' stale':'')+'">';
  h+='<div class="plat-head"><span class="plat-name">'+esc(p.name||'')+'</span>'+badge+'</div>';
  // 角标只说「旧了」,不说为什么。取数侧已经把原因写进 why(如「掉登录了,去扫码」),
  // 旧数字的卡就把它摆出来 —— 不然人得回本机翻 run.log 才知道该干什么。
  // 新鲜的卡不显示:那时 why 里只剩附带的小毛病,不值得占一行。
  // 「本次没取到,沿用 xx 的数字」那条去掉:角标已经说了,这里只留「为什么、怎么办」。
  const why=(p.why||'').split('; ').filter(function(x){ return x && x.indexOf('本次没取到')!==0 }).join(';');
  if((stale||p.carried) && why){
    h+='<div class="why-stale">'+esc(why)+'</div>';
  }
  h+='<div class="metrics">'+major.map(function(m){
      const d=m.delta;
      // 平台区是死胡同 —— 唯一的例外是队列型指标,而且只在它不为 0 时:看到 1 之后该做的事
      // 就是点进去回掉它,拦在这里等于逼人去 App 里翻,反而更糟。0 的时候不给链接、也不染色:
      // 没事干的时候更不该有出口。取数侧只给「待办清单」类 URL(筛选后的列表),不给具体内容页。
      const q=hot(m);
      const v=(q&&m.url)? '<a href="'+esc(m.url)+'" target="_blank" rel="noopener">'+fmt(m.value)+'</a>'
                        : fmt(m.value);
      return '<div class="m"><div class="v'+(q?' hot':'')+'">'+v+'</div>'+
        '<div class="k">'+esc(m.label)+'</div>'+
        (m.detail? '<div class="d">'+esc(m.detail)+'</div>' : d==null? pad : '<div class="d'+(d?(d<0?' neg':''):' zero')+'">'+(d>0?'+':'')+d+' 较昨日</div>')+
        '</div>';
    }).join('')+'</div>';
  // 次区:一行小字带过。不显示日增 —— 会看日增的指标本来就该在主区。
  if(minor.length){
    h+='<div class="minor">'+minor.map(function(m){
      return '<span><span class="t">'+esc(m.label)+'</span> <b>'+fmt(m.value)+'</b></span>';
    }).join('')+'</div>';
  }
  if(today.length){
    // 标签用平台自己的日期,不写「今日」:B站的 incr_* 实测是 T-1(当天早上甚至还是 T-2),
    // 写成「今日」等于每天骗自己一次,也是我们自算 delta 和它对不上的原因。
    const dl=p.officialDate? p.officialDate.slice(5).replace('-','/') : '平台口径';
    h+='<div class="today"><span class="t">'+esc(dl)+' 平台口径:</span>'+
      today.map(function(m){
        return '<span><span class="t">'+esc(m.label)+'</span> <b>'+fmt(m.value)+'</b></span>';
      }).join('')+'</div>';
  }
  h+='</div>';
  return h;
}

// 自己做的 App(取数侧 key 以 app_ 开头,见 ~/info-digest/scripts/fetch_stats.py 的 app_*):
// 三张各四格的卡并成一张表,一个 App 一行 —— 它们问的是同一件事「除了我还有谁在用」,
// 竖着扫一列就能比,拆成三张卡反而要来回对。数字全部排除我自己。
// Days 是单口令单人 App,没有用户数,两列「近 N 天」换成按日期数的记录天数,行名上注明。
function isApp(p){ return (p.key||'').indexOf('app_')===0 }
function appsCard(apps, fetchedAt, now){
  const val=function(p,labels){
    const m=(p.totals||[]).filter(function(x){ return labels.indexOf(x.label)>=0 })[0];
    return m? m.value : null;
  };
  const cell=function(v){ return '<td class="num">'+(v==null? '<span class="muted">—</span>' : fmt(v))+'</td>' };
  const last=function(d){
    if(d==null) return '<td class="num"><span class="muted">没人用过</span></td>';
    return '<td class="num">'+(d===0? '今天' : d+' 天前')+'</td>';
  };
  let worst=0, carried=false;
  const rows=apps.map(function(p){
    const single=(p.totals||[]).some(function(x){ return x.label==='近 7 天记录' });
    const name=esc(p.name||'')+(single? ' <span class="muted" style="font-size:11.5px">记录天数</span>' : '');
    if(!p.enabled || !p.ok){
      return '<tr><td>'+name+'</td><td colspan="4" class="muted">'+esc(p.why||'未接入')+'</td></tr>';
    }
    const age=now-new Date(p.fetchedAt||fetchedAt).getTime();
    if(age>worst) worst=age;
    if(p.carried) carried=true;
    return '<tr><td>'+name+'</td>'+
      cell(val(p,['用户']))+
      cell(val(p,['近 7 天在用','近 7 天记录']))+
      cell(val(p,['近 30 天在用','近 30 天记录']))+
      last(val(p,['距上次使用(天)','距上次记录(天)']))+'</tr>';
  });
  const stale=worst>STALE_HOURS*3600e3;
  const badge=stale? '<span class="badge stale">数据可能已停更 · '+ago(worst)+'</span>'
    : carried? '<span class="badge stale">有一行这次没取到 · 沿用旧数字</span>' : '';
  return '<div class="card'+(stale?' stale':'')+'">'+
    '<div class="plat-head"><span class="plat-name">自己做的 App</span>'+badge+'</div>'+
    '<table><thead><tr><th></th><th class="num">用户</th><th class="num">近 7 天</th>'+
    '<th class="num">近 30 天</th><th class="num">上次有人用</th></tr></thead><tbody>'+
    rows.join('')+'</tbody></table>'+
    '<div class="minor"><span class="t">reader、Todo 不含我自己;Days 只有一个口令,分不出是谁记的</span></div></div>';
}

function platformSection(pd, now, downloads){
  const stamp=pd&&(pd.fetchedAt||pd.receivedAt);
  const age=stamp? now-new Date(stamp).getTime() : NaN;
  const stale=!(age>=0) || age>STALE_HOURS*3600e3;
  // 时间戳收在区标题这一处:全区共用同一次推送,写四遍不会让它更新得更勤。
  const st=(age>=0)? '<span class="stamp'+(stale?' stale':'')+'">'+ago(age)+'</span>' : '';
  let h='<div class="sect"><h3>平台账号</h3>'+
    '<span class="hint">只有数字,没有出口 —— 看完就关</span><span class="rule"></span>'+st+'</div>';
  if(!pd){
    h+='<div class="card muted">本机还没推过数据。跑 <b>~/info-digest/run.sh</b>,'+
       '并在 config/secrets.env 里填 <b>STATS_TOKEN</b>。</div>';
    return h;
  }
  const on=(pd.platforms||[]).filter(function(p){return p.enabled&&p.ok});
  if(on.length && stale){
    h+='<div class="note">本机已 '+ago(age)+' 没推新数据(阈值 '+STALE_HOURS+' 小时)。'+
       '下面是旧数字,别当今天的看 —— 多半是 <b>com.jz.info-digest</b> 没跑成:'+
       '机器休眠挂起、或 SESSDATA 过期。</div>';
  }
  // 「已通知本机重取」的进度条位。内容由 askRefresh 填,load() 重绘后靠 paintWait 补回。
  h+='<div class="note" id="rwait" hidden></div>';
  h+='<div class="grid" style="grid-template-columns:1fr;margin-bottom:14px">'+
     (pd.platforms||[]).filter(function(p){return !isApp(p)})
       .map(function(p){return platCard(p,stamp,now,downloads)}).join('')+
     (function(){ const a=(pd.platforms||[]).filter(isApp); return a.length? appsCard(a,stamp,now) : '' })()+
     '</div>';

  // 平台趋势:每个平台各画一张,序列不够长就不画(两个点的折线只会误导)
  const cards=[];
  const card=function(title,n,svg){
    return '<div class="card"><h2>'+esc(title)+
      ' <span class="muted" style="font-weight:400">('+n+' 天)</span></h2>'+svg+'</div>';
  };
  // 粉丝/订阅推上来的是累计值,但累计曲线只会单调上升,看不出哪天发力。
  // 就地差分成日增,才和「每日播放」同为流量口径、能跟发布日竖线对上。
  const dailyGain=function(s){
    const pts=s.points||[], out=[];
    for(let i=1;i<pts.length;i++) out.push({date:pts[i].date, value:pts[i].value-pts[i-1].value});
    return {label:'日增'+s.label, points:out};
  };
  // 并成一条时间轴。注意只并「出现过的日期」,不补日历空洞 —— 真断了几天的话
  // x 轴会把那段压掉,不会假装那几天存在。
  const unionDates=function(lists){
    const set={};
    lists.forEach(function(pts){ pts.forEach(function(x){ set[x.date]=1 }) });
    return Object.keys(set).sort();
  };
  const alignTo=function(dates,pts){
    const m={}; pts.forEach(function(x){ m[x.date]=x.value });
    return dates.map(function(d){ return (d in m)? m[d] : null });
  };
  // 日增天然是 0,0,3,0,1 这种噪声,攒长了就是一排锯齿、读不出趋势。
  // 7 日均线专管趋势,柱子继续管「哪天真涨了」。窗口比数据还长时没有意义,
  // 所以卡在 14 个点(两个完整窗口)才开始画 —— 现在不显示,攒够了自己亮出来。
  const AVG_W=7, AVG_MIN=14;
  const movingAvg=function(pts){
    if(pts.length<AVG_MIN) return null;
    const out=[];
    for(let i=AVG_W-1;i<pts.length;i++){
      let s=0; for(let j=i-AVG_W+1;j<=i;j++) s+=pts[j].value;
      out.push({date:pts[i].date, value:Math.round(s/AVG_W*10)/10});
    }
    return out;
  };
  // 图例三平台共用一套写法:同一个视觉元素(绿柱=日增、虚线=均线、竖线=发布日)
  // 在哪张图上都是同一个意思,换个平台不用重新认。
  // 发布日按窗口里有没有真的画出竖线来决定标不标 —— 图例里出现画面上没有的东西,
  // 会让人以为「这几天一条片都没发」和「这张图不画发布日」是同一件事。
  const legendItems=function(items){
    return '<div class="legend">'+items.filter(Boolean).join('')+'</div>';
  };
  const dotItem=function(color,text){
    return '<span><span class="dot" style="background:'+color+'"></span>'+esc(text)+'</span>';
  };
  const avgItem=function(hasAvg){
    return hasAvg? '<span style="color:var(--acc2)">┄ 7 日均</span>' : '';
  };
  const markItem=function(hasMarks){
    return hasMarks? '<span style="color:var(--warn)">┆ 发布日</span>' : '';
  };
  const legend=function(a,b,hasAvg,hasMarks){
    return legendItems([dotItem('var(--acc)',a+'(左轴)'), dotItem('var(--acc2)',b+'(右轴)'),
      avgItem(hasAvg), markItem(hasMarks)]);
  };
  (pd.platforms||[]).forEach(function(p){
    // releases 是发布日,releaseTitles 是「那天发的片名」(推送侧可能没有 —— 旧数据、
    // 或者索引里那条没标题),缺了就退回只有竖线的老样子,不影响画图。
    const rel=p.releases||[], relT=p.releaseTitles||null, ser=p.series||[];
    const pick=function(fn){ return ser.filter(fn)[0] };
    const plays=pick(function(s){return s.label==='每日播放'||s.label==='每日观看'});
    const fansSrc=pick(function(s){return s.label==='粉丝'||s.label==='订阅'});
    // 日增有两个来源,平台口径优先:YouTube Analytics 直接按天给
    // subscribersGained/Lost;拿不到的平台才退回「本地累计快照就地差分」——
    // 后者漏抓一天就会把两天并成一根柱子,能不用就不用。
    const gainDirect=pick(function(s){return s.label.indexOf('日增')===0});
    const gain=gainDirect || (fansSrc? dailyGain(fansSrc) : null);
    const gainAvg=gain? movingAvg(gain.points) : null;
    // 累计粉丝/订阅永远不单独画:单调上升的线看不出哪天发力,它的位置由日增图顶替。
    const done=[];
    if(fansSrc) done.push(fansSrc.label);
    if(gainDirect) done.push(gainDirect.label);
    // 两条都够长才叠成双轴:一条流量一条日增,同一时间轴上才看得出
    // 「发片 → 播放起来 → 涨粉」这条链子哪一环断了。
    if(plays&&(plays.points||[]).length>=3&&gain&&gain.points.length>=3){
      const dates=unionDates([plays.points,gain.points]);
      const labs=dates.map(function(x){return x.slice(5)});
      cards.push(card(p.name+' · '+(plays.label==='每日观看'?'观看':'播放')+' × '+gain.label, dates.length,
        comboChart(dates,
          {name:plays.label, values:alignTo(dates,plays.points)},
          {name:gain.label, values:alignTo(dates,gain.points), avg:gainAvg?alignTo(dates,gainAvg):null},
          labs, {marks:markIdx(dates,rel), relTips:relTips(dates,relT)})+
        legend(plays.label,gain.label,!!gainAvg,!!markIdx(dates,rel).length)));
      done.push(plays.label);
    } else if(gain && gain.points.length>=3){
      // 只有日增、没有播放(或播放太短):单画一张柱图。四天历史才够三根柱子。
      const g=gain.points, gd=g.map(function(x){return x.date}), gm=markIdx(gd,rel);
      // 柱子用 --acc2:和双轴图里那排日增柱同色。这张图只是「双轴图缺了播放那半」,
      // 不是另一种图,颜色跟着含义走、不跟着图种走。
      cards.push(card(p.name+' · '+gain.label, g.length,
        barChart(g.map(function(x){return x.value}),'var(--acc2)',
          gd.map(function(x){return x.slice(5)}),
          {marks:gm, avg:gainAvg?alignTo(gd,gainAvg):null, name:gain.label,
           relTips:relTips(gd,relT)})+
        legendItems([dotItem('var(--acc2)',gain.label), avgItem(!!gainAvg), markItem(!!gm.length)])));
    }
    // 访问 × 克隆:同一时间轴上分辨「有人来」和「被爬」。
    //
    // GitHub 的 traffic 接口只给每天的次数和来源数,没有 UA、没有 IP,单次克隆是谁
    // 它不说 —— 所以「这些克隆里几次是爬虫」在数据层面拆不出来,拆了就是编。
    // 但爬虫不看网页:2026-08-13 jady21a/quartz 被克隆 338 次、284 个不同来源,
    // 同一天仓库页浏览量是 0。所以不去替读数的人下结论,只把两条线并到一起,
    // 让读法自己浮出来:一起动 = 真有人克隆;克隆冲天而访问贴地 = 爬虫扫过去了。
    // 双轴图「谁比谁高」本来就不可比(见 comboChart 的注释),而这里要看的恰好是
    // 「同一天两边各自怎么动」—— 正好是它唯一能回答的问题。
    const views=pick(function(s){return s.label==='每日访问'});
    const clones=pick(function(s){return s.label==='每日克隆'});
    if(views&&clones&&(views.points||[]).length>=3&&(clones.points||[]).length>=3){
      const vdates=unionDates([views.points,clones.points]);
      const vmarks=markIdx(vdates,rel);
      cards.push(card(p.name+' · 访问 × 克隆', vdates.length,
        comboChart(vdates,
          {name:views.label, values:alignTo(vdates,views.points)},
          {name:clones.label, values:alignTo(vdates,clones.points)},
          vdates.map(function(x){return x.slice(5)}),
          {marks:vmarks, relTips:relTips(vdates,relT)})+
        legend(views.label,clones.label,false,!!vmarks.length)));
      done.push(views.label, clones.label);
    }
    ser.forEach(function(s){
      if(done.indexOf(s.label)>=0) return;   // 已经画过了(并进双轴图,或被日增图顶替)
      const pts=s.points||[];
      if(pts.length<3) return;
      const dates=pts.map(function(x){return x.date}), lm=markIdx(dates,rel);
      cards.push(card(p.name+' · '+s.label, pts.length,
        lineChart([{name:s.label, values:pts.map(function(x){return x.value})}],['var(--acc)'],
          dates.map(function(x){return x.slice(5)}),
          {marks:lm, relTips:relTips(dates,relT)})+
        legendItems([dotItem('var(--acc)',s.label), markItem(!!lm.length)])));
    });
  });
  // 下载趋势并进这排图,而不是自己单开一行。
  //
  // 平台趋势眼下只有 GitHub 一张,grid two 的右半是空的;下载图单开一行 grid two,
  // 右半也是空的 —— 两个窟窿并成一行正好填平。并得起来是因为它俩问的是同一件事的
  // 两端:访问 × 克隆量「有多少人来」,下载量「有多少人真把东西拿走了」。
  // 口径没有跟着搬:累计下载数仍留在站点流量卡里(那是站点漏斗的末端),这里挪的
  // 只是这张按天的曲线。
  (downloads||[]).forEach(function(x){
    if(!(x.total||x.uniques)) return;
    const pts=dropToday(x.daily);   // 和上面两张趋势图同一个口径:今天没走完,不画
    if(pts.length<3) return;   // 三个点才成一条线,和平台曲线一个门槛
    const dates=pts.map(function(p){return p.date});
    cards.push(card('下载 · '+x.slug, dates.length,
      lineChart([{name:'独立下载', values:pts.map(function(p){return p.u})}],['var(--acc)'],
        dates.map(function(s){return s.slice(5)}),{})+
      legendItems([dotItem('var(--acc)','独立下载')])));
  });
  if(cards.length){
    h+='<div class="grid two" style="margin-bottom:22px">'+cards.join('')+'</div>';
  }
  return h;
}

// ───────── 点刷新 → 通知本机重取 ─────────
// 平台数字是本机推上来的,光重新拉一遍 /stats.json 拿到的还是那份旧的。所以「刷新」分两步:
// 先照常重拉(站点流量是实时的),再给本机留条子(POST /stats/refresh);本机每分钟来看一次,
// 看到就取数重推,通常一两分钟。这期间每 15 秒重拉,推送时间一变就算到了。
// 刚推过(FRESH_MIN 分钟内)的不留条子:连点刷新不该让本机连着去敲各平台的接口。
const FRESH_MIN=10, WAIT_MAX=5*60e3, WAIT_STEP=15e3;
let platStamp='', waiting=null, asking=false, autoAsked=false, waitMsg='';
function platAge(pd){
  const s=pd&&(pd.receivedAt||pd.fetchedAt);
  return s? Date.now()-new Date(s).getTime() : Infinity;
}
function paintWait(){
  const el=document.getElementById('rwait');
  if(!el) return;
  el.hidden=!waitMsg; el.textContent=waitMsg;
}
function stopWait(msg){
  if(waiting){ clearInterval(waiting.timer); waiting=null; }
  waitMsg=msg||''; paintWait();
}
async function askRefresh(){
  if(waiting||asking||!token) return;
  asking=true;   // 自动留条子和手点刷新可能前后脚进来,别留两张、起两个轮询
  try{
    const r=await fetch('/stats/refresh',{method:'POST',headers:{Authorization:'Bearer '+token}});
    if(!r.ok) throw new Error('HTTP '+r.status);
  }catch(e){ asking=false; waitMsg='没能通知本机重取:'+(e.message||e); paintWait(); return; }
  asking=false;
  const before=platStamp, t0=Date.now();
  waitMsg='已通知本机重取,通常一两分钟,到了会自动换成新数字。'; paintWait();
  waiting={timer:setInterval(async function(){
    await load(true);
    if(platStamp && platStamp!==before){ stopWait(''); return; }
    if(Date.now()-t0>WAIT_MAX){
      stopWait('本机 5 分钟没应答,多半是关机或合盖休眠。条子留着,它醒来会自动补跑。');
    }
  },WAIT_STEP)};
}
async function refresh(){
  await load();
  const el=document.getElementById('rwait');
  if(!el) return;                       // 没渲染出平台区(缺口令/加载失败/从没推过),没什么可通知的
  if(waiting||asking){ paintWait(); return; }
  if(platAge({receivedAt:platStamp})<FRESH_MIN*60e3){
    waitMsg='平台数字是 '+FRESH_MIN+' 分钟内刚取的,没再让本机重取。'; paintWait();
    setTimeout(function(){ if(!waiting){ waitMsg=''; paintWait(); } },4000);
    return;
  }
  askRefresh();
}

// quiet=true:等本机重取期间的后台重拉,不闪「加载中」、不动滚动位置。
async function load(quiet){
  const app=document.getElementById('app');
  if(!quiet) app.innerHTML='<div class="card muted">加载中…</div>';
  let d;
  if(!token){
    app.innerHTML='<div class="card err">缺少口令 —— 在地址后面加 <b>#token=你的口令</b> 再打开。</div>';
    return;
  }
  try{
    const r=await fetch('/stats.json',{cache:'no-store',headers:{Authorization:'Bearer '+token}});
    if(r.status===401){app.innerHTML='<div class="card err">401 未授权 —— token 不对。</div>';return;}
    d=await r.json();
  }catch(e){ app.innerHTML='<div class="card err">加载失败:'+esc(e.message||e)+'</div>'; return; }

  document.getElementById('sub').textContent='更新于 '+new Date(d.generatedAt).toLocaleString('zh-CN');
  let h='';

  // ① 平台账号:放最前。10 秒瞄一眼要看的是粉丝和评论,不是博客 PV。
  h+=platformSection(d.platforms, Date.now(), d.downloads);
  platStamp=(d.platforms&&d.platforms.receivedAt)||'';
  // 打开就是旧数字时不等人点:自动留条子让本机补跑。同一次打开只自动留一次,
  // 本机关着的时候不至于每 15 秒一张。
  if(!autoAsked && !waiting && d.platforms && platAge(d.platforms)>STALE_HOURS*3600e3){
    autoAsked=true; setTimeout(askRefresh,0);
  }

  // ② 站点流量:两类口径必须分区,不然平台播放量和站点 PV 会看串。
  h+='<div class="sect"><h3>站点流量</h3><span class="hint">jz21.eu.org</span>'+
     '<span class="rule"></span></div>';

  // 站点这一块和上面的平台卡长一个样:一张卡 + 卡内四列数字 + 一行次要小字(见 platCard)。
  // 为什么不是一排各自独立的 KPI 卡:卡内网格的空格没有边框和底色,少一个数根本看不出来;
  // 独立卡片的空位是实打实的窟窿 —— 下载数孤零零挂在第二行就是这么来的,调宽度治不好。
  // 顺带整页只剩一种「一堆数字」的长相,站点不再是个例外。
  const cf=d.cf;
  // busuanzi 一个上报都没有时,别拿几个干巴巴的 0 冒充「真的没人看」——多半是前端没在上报。
  const bszEmpty = !d.site.pv && !d.site.uv;
  const bszHint = t => bszEmpty ? '尚未收到上报' : t;
  // 下载跳转:放在站点流量区而不是 GitHub 卡里 —— 它量的是「我的内容带来了多少下载」,
  // 是站点漏斗的末端,和 GitHub 上那些随机路过的人不是一回事。
  // GitHub 卡上另有一个「Release 下载」,量的是 release 页那份手动上传的 zip 被拉走多少次。
  // 两个数各自成立、**不能相加**:这条 302 去的是 main 分支的即时归档,连文件都不是同一个。
  const dls=(d.downloads||[]).filter(function(x){ return x.total||x.uniques });
  // 第三行和平台卡一样放日增(涨了绿、零则灰)。口径挪进标签后缀了:一格只有一行小字,
  // 而口径统共就两种(自有真人计数 / CF 含爬虫),不值得每格重复一遍完整说明。
  // note 只在没有日增可显示时兜底(比如 busuanzi 压根没上报),那种情况用中性色。
  const y=d.yesterday;
  const gain=function(v,f){
    if(v==null) return null;
    return {txt:'昨日 '+(v>0?'+':'')+(f?f(v):fmt(v)), zero:!v};
  };
  // 昨日下载:日别桶在 downloads[].daily 里,按 yesterday.date 对一下就是。
  const ydl=function(x){
    if(!y) return null;
    const p=(x.daily||[]).find(function(p){ return p.date===y.date });
    return p? p.u : 0;
  };
  const sm=function(v,k,g,note){
    const third = g ? '<div class="d'+(g.zero?' zero':'')+'">'+g.txt+'</div>'
                : note ? '<div class="d src">'+note+'</div>'
                : '<div class="d ph">·</div>';
    return '<div class="m"><div class="v">'+v+'</div><div class="k">'+k+'</div>'+third+'</div>';
  };
  // 边缘那几个数优先读快照汇总(hist):可加的量攒了多少天就是多少天,不再被 CF 的
  // ~30 天保留期卡住。span 是这些数真正覆盖的区间,写进小字里 —— 页面上不能出现
  // 一个没标注区间的「累计」,那是在让人自己脑补口径。
  const hist=d.cfHist;
  // 主区还是四格(和平台卡同一个 MAX_MAJOR):两个自有计数 + 边缘大盘 + 漏斗末端。
  // 「边缘请求」不进主区:它主要由每页挂多少静态资源决定(换字体/加图就涨),对「有多少人看」
  // 几乎无信息量,还容易被误读成访问量。异常扫描看趋势图里的请求线。
  const major=[
    sm(fmt(d.site.pv),'累计浏览 PV · 真人',y&&!bszEmpty?gain(y.pv):null,bszHint(null)),
    sm(fmt(d.site.uv),'累计访客 UV · 去重',y&&!bszEmpty?gain(y.uv):null,bszHint(null)),
  ];
  if(hist) major.push(sm(bytes(hist.totals.bytes),'流量 · 自 '+hist.since.slice(5),
    y&&y.cf?gain(y.cf.bytes,bytes):null));
  else if(cf) major.push(sm(bytes(cf.totals.bytes),'流量 30d',null,'Cloudflare'));
  // 下载只把第一个 slug 抬进主区(眼下也只有一个),再多的落到小字里:四个名额被同一类数
  // 占满的话,PV 反而被挤下去 —— 主区是「四种不同的问题」,不是「最大的四个数」。
  if(dls.length) major.push(sm(fmt(dls[0].uniques),'独立下载 · '+esc(dls[0].slug),
    gain(ydl(dls[0]))));
  const minor=[['被访问页面数',fmt(d.pages.length)]];
  // 「边缘 IP 人次」不叫「独立 IP」:这个数是把每天各自去重的 IP 数直接相加(见
  // aggregateCfHistory),同一个人天天来会被数很多天。真正的独立访客是上面那个 UV。
  if(hist) minor.push(['边缘页面浏览',fmt(hist.totals.pageViews)],
                      ['边缘 IP 人次',fmt(hist.totals.uniqSum)]);
  else if(cf) minor.push(['边缘页面浏览 30d',fmt(cf.totals.pageViews)],
                         ['边缘 IP 人次 30d',fmt(cf.totals.uniques)]);
  dls.slice(1).forEach(function(x){ minor.push(['下载 · '+esc(x.slug),fmt(x.uniques)]) });
  if(dls.length) minor.push(['下载合计',fmt(dls[0].total)+' 次']);
  h+='<div class="card" style="margin-bottom:14px">'+
     '<div class="metrics">'+major.join('')+'</div>'+
     '<div class="minor">'+minor.map(function(r){
       return '<span><span class="t">'+r[0]+'</span> <b>'+r[1]+'</b></span>';
     }).join('')+
     // 口径注脚:标签里塞不下的话在这儿说一次。边缘那两个数的起算日也在这里 ——
     // 主区「流量」标了自哪天起,小字这两个跟它同一段区间,不必每个都标。
     (hist? '<span class="t">边缘数据自 '+hist.since.slice(5)+' 累计('+hist.days+' 天)</span>' : '')+
     (dls.length? '<span class="t">下载按 IP 当天去重</span>' : '')+
     '</div></div>';

  // 邮件订阅。单独一张卡而不是塞进上面那排四格:PV/UV 是「有多少人路过」,订阅是
  // 「有多少人愿意留下地址」,后者还自带四个状态(待确认/在册/退订/退信),挤进去
  // 只会把主区变成「最大的四个数」。四格正好一行,不留窟窿。
  const nl=d.newsletter;
  h+='<div class="card" style="margin-bottom:14px"><h2>邮件订阅 '+
     '<span class="muted" style="font-weight:400;text-transform:none;letter-spacing:0">'+
     'news.jz21.eu.org</span></h2>';
  if(nl){
    // 昨日新增用「昨日完成确认的人数」,和站点 PV 同一个 UTC 日口径。
    const nyRow=(nl.confirmDaily||[]).find(function(x){ return y && x.date===y.date });
    const bad=(nl.bounced||0)+(nl.complained||0);
    const nmajor=[
      sm(fmt(nl.confirmed),'确认订阅 · 在册',gain(nyRow?nyRow.n:0)),
      sm(fmt(nl.pending),'待确认 · 未点确认信',null,nl.pending?'确认信可能进了垃圾箱':null),
      sm(fmt(nl.unsubscribed),'已退订',null,null),
      sm(fmt(bad),'退信 / 投诉',null,bad?'SES 回调标记,已停发':null),
    ];
    // 确认率的分母只算「表过态的人」(确认 + 退订 + 退信),不含还挂着的 pending ——
    // 刚订阅还没点确认信的人被算成分母,率会随拉新节奏假跌。
    const decided=nl.confirmed+nl.unsubscribed+bad;
    const nminor=[['名单合计',fmt(nl.total)+' 人']];
    if(decided) nminor.push(['确认率',Math.round(nl.confirmed/decided*100)+'%']);
    // 近 30 天新确认:毛数(见 worker 里 fetchNewsletter 的口径注释)。
    const d30=new Date(Date.now()-30*864e5).toISOString().slice(0,10);
    const n30=(nl.confirmDaily||[]).filter(function(x){ return x.date>=d30 })
      .reduce(function(s,x){ return s+x.n },0);
    nminor.push(['近 30 天新确认','+'+fmt(n30)]);
    // 推送的活体证明:名单再涨,信没发出去也是白搭。这两个数都只认 sent 表 ——
    // broadcast_at 证明不了发过信(见 worker 里 fetchNewsletter 的口径注释)。
    nminor.push(['累计发信',fmt(nl.sentTotal||0)+' 封']);
    nminor.push(['上次推送',nl.lastSentAt? nl.lastSentAt.slice(0,10) : '从未发过']);
    if(nl.pendingEntries) nminor.push(['待发文章',fmt(nl.pendingEntries)+' 篇']);
    h+='<div class="metrics">'+nmajor.join('')+'</div>'+
       '<div class="minor">'+nminor.map(function(r){
         return '<span><span class="t">'+r[0]+'</span> <b>'+r[1]+'</b></span>';
       }).join('')+
       '<span class="t">退订/退信的人留在名单里但不再发信</span></div>';
  } else {
    h+='<div class="muted">未接入订阅库'+(d.newsletterError?(':'+esc(d.newsletterError)):'')+
       '。给 worker 加 <b>NEWSLETTER_DB</b> 这个 D1 绑定(database_name = newsletter)后重新部署即可。</div>';
  }
  h+='</div>';

  // 推送记录另起一张卡,不塞在订阅卡里用分隔线分隔:名单人数和推送流水是两件事,
  // 卡与卡之间那道底色缝隙是这一页现成的分区语言,卡内画线反而多发明了一种。
  // 标题不做成链接:这一页整体是死胡同(见 platCard 的注释),不给点进内容的出口。
  // 折叠和 PV 排行同一套(.foldrows + toggleRank):默认只摊开前 BHEAD 行 —— 一次
  // bootstrap 就能糊上二十几行「仅标记」,全摊开等于把整页顶长,而那些行没人一行行看。
  if(nl){
    const bcs=nl.broadcasts||[];
    const BHEAD=6;
    h+='<div class="card foldrows" style="margin-bottom:14px"><h2>邮件推送记录 '+
       '<span class="muted" style="font-weight:400;text-transform:none;letter-spacing:0">'+
       '共处理 '+fmt(nl.markedEntries||0)+' 篇</span></h2>';
    if(bcs.length){
      h+='<table><thead><tr><th>处理时间</th><th>文章</th><th class="num">收件</th></tr></thead><tbody>';
      h+=bcs.map(function(b,i){
        // n=0 = 只在 seen_entries 里记了一笔、一封没发(bootstrap,或当时名单是空的)。
        // 不标出来的话,这张表看着就像推送过 20 多次 —— 实际只有带数字的那几行发过信。
        const cell=b.n? fmt(b.n)+' 人'
                      : '<span class="muted">仅标记</span>';
        return '<tr'+(i>=BHEAD?' class="more"':'')+'>'+
          '<td class="num" style="text-align:left">'+esc((b.at||'').slice(0,16))+'</td>'+
          '<td class="path">'+esc(b.title||'(无标题)')+'</td>'+
          '<td class="num">'+cell+'</td></tr>';
      }).join('');
      h+='</tbody></table>';
      // 表尾左边放结论(真发过信的有几篇),右边是展开按钮 —— 和 PV 排行一个长相。
      const real=bcs.filter(function(b){ return b.n }).length;
      h+='<div class="rank-foot"><span class="muted">列出的 '+fmt(bcs.length)+' 篇里 '+
         fmt(real)+' 篇真发过信,其余仅标记</span>';
      if(bcs.length>BHEAD){
        h+='<button class="more-btn" onclick="toggleRank(this)" data-n="'+(bcs.length-BHEAD)+'">'+
           '展开剩余 '+(bcs.length-BHEAD)+' 条 ▾</button>';
      }
      h+='</div>';
      // 后端只取最近 60 篇。真超了就明说,别让「共处理」和表里行数对不上还一声不吭。
      if((nl.markedEntries||0)>bcs.length){
        h+='<div class="trunc">另有 '+fmt(nl.markedEntries-bcs.length)+
           ' 篇更早的记录未列出(面板只取最近 '+fmt(bcs.length)+' 篇)。</div>';
      }
      h+='<div class="minor"><span class="t">「仅标记」= 只记进已见清单、没发信'+
         '(首次接管的存货,或当时名单为空)</span></div>';
    } else {
      h+='<div class="muted">还没处理过任何文章 —— feed 里出现新文章后,定时任务才会记账。</div>';
    }
    h+='</div>';
  }

  // 下载曲线不画在这儿 —— 它跟着平台趋势那排图走了(见 platformSection 末尾),
  // 填掉「访问 × 克隆」右边那个空位。这一区留数字。

  // busuanzi 零上报提示(区分「没人看」和「压根没在计数」)
  if(bszEmpty){
    h+='<div class="note">busuanzi 自有计数为 0 —— 页面没有在上报。检查博客 '+
       '<b>quartz/components/Head.tsx</b> 里的 <b>enableBusuanzi</b> 是否为 true、且已重新构建部署;'+
       '右边 Cloudflare 的数字来自边缘日志,与此无关,所以照常有数。</div>';
  }

  // CF 未接入提示
  if(!cf){
    h+='<div class="note">Cloudflare 边缘数据未接入'+(d.cfError?(':'+esc(d.cfError)):'')+
       '。给 worker 设 <b>CF_API_TOKEN</b>(带 Zone Analytics 读权限)即可自动出现国家/趋势/请求量。当前仅展示 busuanzi 自有计数。</div>';
  }

  // 趋势图
  h+='<div class="grid two" style="margin-bottom:14px">';
  // busuanzi 日趋势
  const bd=dropToday(d.daily);
  h+='<div class="card"><h2>每日趋势 · busuanzi(真人)</h2>';
  if(bd.length){
    h+=lineChart(
      [{name:'PV',values:bd.map(x=>x.pv)},{name:'UV',values:bd.map(x=>x.uv)}],
      ['var(--acc)','var(--acc2)'],
      bd.map(x=>x.date.slice(5)));
    h+='<div class="legend"><span><span class="dot" style="background:var(--acc)"></span>PV</span>'+
       '<span><span class="dot" style="background:var(--acc2)"></span>UV</span></div>';
  } else h+='<div class="muted">日别桶从今天起累积,明天开始有趋势。</div>';
  h+='</div>';
  // CF 日趋势:优先用定时快照攒下的全部历史,回退到实时 30 天查询。
  const cfd=dropToday((d.cfDaily&&d.cfDaily.length)?d.cfDaily:(cf?cf.daily:[]));
  h+='<div class="card"><h2>每日趋势 · Cloudflare 边缘'+
     (cfd.length?' <span class="muted" style="font-weight:400">('+cfd.length+' 天)</span>':'')+'</h2>';
  if(cfd.length){
    h+=lineChart(
      [{name:'请求',values:cfd.map(x=>x.requests||0)},
       {name:'页面浏览',values:cfd.map(x=>x.pageViews||0)},
       {name:'独立 IP',values:cfd.map(x=>x.uniques||0)}],
      ['var(--acc)','var(--warn)','var(--acc2)'],
      cfd.map(x=>x.date.slice(5)));
    h+='<div class="legend"><span><span class="dot" style="background:var(--acc)"></span>请求</span>'+
       '<span><span class="dot" style="background:var(--warn)"></span>页面浏览</span>'+
       '<span><span class="dot" style="background:var(--acc2)"></span>独立 IP</span></div>';
  } else h+='<div class="muted">未接入 CF,或定时快照尚未开始累积。</div>';
  h+='</div>';
  h+='</div>';

  // 每页 PV 排行。默认只摊开前 HEAD 条:这张表要回答的是「哪几页在扛流量」,
  // 第 11 名往后是一水儿几个 PV 的长尾,平时纯占屏。剩下的收进折叠,展开就给全部 ——
  // 上一版停在 50 条且一声不吭,和上面 KPI「被访问页面数」当面对不上。
  const HEAD=10, CAP=200;
  h+='<div class="card foldrows" style="margin-bottom:14px"><h2>页面 PV 排行(busuanzi)'+
     (d.pages.length?' <span class="muted" style="font-weight:400">(共 '+fmt(d.pages.length)+' 页)</span>':'')+
     '</h2>';
  if(d.pages.length){
    const max=d.pages[0].pv||1;
    const shown=d.pages.slice(0,CAP), rest=d.pages.slice(CAP);
    const sum=function(a){ return a.reduce(function(s,p){return s+(p.pv||0)},0) };
    const total=sum(d.pages)||1;
    h+='<table><thead><tr><th>页面</th><th></th><th class="num">PV</th></tr></thead><tbody>';
    h+=shown.map(function(p,i){
      const url='https://jz21.eu.org'+(p.path==='/'?'':p.path);
      return '<tr'+(i>=HEAD?' class="more"':'')+'>'+
        '<td class="path"><a href="'+esc(url)+'" target="_blank" rel="noopener">'+esc(p.path)+'</a></td>'+
        '<td style="width:35%"><div class="bar" style="width:'+Math.max(4,p.pv/max*100).toFixed(1)+'%"></div></td>'+
        '<td class="num">'+fmt(p.pv)+'</td></tr>';
    }).join('');
    h+='</tbody></table>';
    // 头尾比例是这张表唯一的结论性信息(流量到底是集中还是摊平),省得自己按计算器。
    const n=Math.min(HEAD,d.pages.length);
    h+='<div class="rank-foot"><span class="muted">前 '+n+' 页占 '+
       Math.round(sum(d.pages.slice(0,HEAD))/total*100)+'% 的 PV</span>';
    if(shown.length>HEAD){
      h+='<button class="more-btn" onclick="toggleRank(this)" data-n="'+(shown.length-HEAD)+'">'+
         '展开剩余 '+(shown.length-HEAD)+' 条 ▾</button>';
    }
    h+='</div>';
    if(rest.length){
      // 真超过 CAP 才截断,而且明说 —— 静默丢掉是上一版的毛病,别换个数字重犯一遍。
      h+='<div class="trunc">另有 '+fmt(rest.length)+' 页未列出(每页 PV ≤ '+fmt(rest[0].pv)+
         ',合计 '+fmt(sum(rest))+')。</div>';
    }
  } else h+='<div class="muted">暂无页面记录。</div>';
  h+='</div>';

  // CF 维度分解:有快照分布就用快照(能超出 CF 的保留期),否则退回实时 30 天查询。
  // 区间单独标 —— 分布是 2026-08-17 才开始存的,比上面那些数字覆盖的天数短,
  // 两个口径混在一张页面上,不写清楚就会被当成同一段时间。
  const dim=(hist&&hist.mapDays)? hist : cf;
  if(dim){
    const dspan=(dim===hist)? '自 '+hist.mapSince.slice(5)+'('+hist.mapDays+' 天)' : '30d';
    const dcard=function(t,rows){
      return '<div class="card"><h2>'+t+' <span class="muted" style="font-weight:400;'+
        'text-transform:none;letter-spacing:0">'+dspan+'</span></h2>'+barTable(rows)+'</div>';
    };
    // 标题写明口径:国家/状态码数的是边缘请求(含爬虫和每页的静态资源,新加坡一家就 50 多万),
    // 浏览器数的是边缘页面浏览 —— 叫「访客国家」会和上面「真人 PV 1 万」当面对不上。
    // 三张表是排障用的(查爬虫、查 404),不是每天要看的,默认收起;和长表折叠一样不记忆状态。
    h+='<details class="ops"><summary>排障 · 边缘分布 <span class="muted">国家 / 浏览器 / 状态码 · '+
       dspan+'</span></summary>';
    h+='<div class="grid two">'+dcard('国家 / 地区 · 边缘请求',dim.countries)+
       dcard('浏览器 · 边缘页面浏览',dim.browsers)+'</div>';
    h+='<div style="margin-top:14px">'+dcard('响应状态码 · 边缘请求',dim.status)+'</div>';
    h+='</details>';
  }

  app.innerHTML=h;
  paintWait();  // 重绘会把「已通知本机重取」那条冲掉,补回来
  initTips();   // 图是刚写进 DOM 的,事件只能在这之后挂
}
// 悬停读数。SVG 是 preserveAspectRatio="none" 横向拉满的,所以像素 → viewBox 是线性的:
// 按容器宽度折算回 viewBox 坐标,再按各图自己的 x 映射反查最近的下标。
// 只在有鼠标的设备上生效(触屏不触发 mousemove),手机上图还是图,不假装能点。
function initTips(){
  document.querySelectorAll('.chartbox').forEach(function(box){
    let tip;
    try{ tip=JSON.parse(box.dataset.tip||'') }catch(e){ return }
    if(!tip||!tip.dates||!tip.dates.length) return;
    const cur=box.querySelector('.cursor'), el=box.querySelector('.tip'), n=tip.dates.length;
    box.addEventListener('mousemove', function(ev){
      const r=box.getBoundingClientRect();
      if(!r.width) return;
      // 反解 xAt / xBand:先去掉两侧留白,归一化到 0..1,再按点位或槽位取整
      const u=((ev.clientX-r.left)/r.width*CW - CP)/(CW-2*CP);
      let i=tip.band? Math.floor(u*n) : Math.round(u*(n-1));
      i=Math.max(0, Math.min(n-1, i));
      const x=(tip.band? xBand(i,n) : xAt(i,n))/CW*r.width;
      cur.style.left=x.toFixed(1)+'px'; cur.style.display='block';
      // 片名跟在读数下面,不在最上面顶掉日期:先答「这天多少」,再答「这天发了什么」。
      // 一天发两条就两行 —— 合并成「2 条」等于又要去别处查是哪两条。
      const rel=(tip.rel&&tip.rel[i])||null;
      el.innerHTML='<div class="dt">'+esc(tip.dates[i])+'</div>'+tip.series.map(function(s){
        const v=s.values? s.values[i] : null;
        return '<div class="r"><span class="dot" style="background:'+s.color+'"></span>'+
          esc(s.name||'')+'<b>'+(v==null?'—':fmt(v))+'</b></div>';
      }).join('')+(rel? '<div class="rel">'+rel.map(function(t){
        return '┆ 发布 · '+esc(t) }).join('<br>')+'</div>' : '');
      el.style.display='block';
      // 贴着竖线放,但不许越出图框 —— 越出去的那半截会被卡片裁掉,读不到数
      el.style.left=Math.max(0, Math.min(r.width-el.offsetWidth, x+12)).toFixed(1)+'px';
    });
    box.addEventListener('mouseleave', function(){
      cur.style.display='none'; el.style.display='none';
    });
  });
}

// 折叠状态不记忆,刷新回到收起 —— 这页的立场是「看完就关」,不该帮人把长尾摊着。
function toggleRank(btn){
  const card=btn.closest('.card'), open=card.classList.toggle('open');
  btn.textContent = open? '收起 ▴' : '展开剩余 '+btn.dataset.n+' 条 ▾';
  // 在第 100 行点「收起」时,表一下子缩掉一百多行,滚动位置原地不动 = 人被甩到卡片下面
  // 的空白里。收起后把这张卡拉回视野,点完还站在原地。
  if(!open) card.scrollIntoView({block:'nearest'});
}
// 浮钮滑过一屏才出现(理由见 .totop 的 CSS 注释)
(function(){
  const b=document.getElementById('totop');
  const on=function(){ b.classList.toggle('show', window.scrollY>window.innerHeight) };
  window.addEventListener('scroll', on, {passive:true}); on();
})();
load();
</script>
</body></html>`
