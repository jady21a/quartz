import { QuartzConfig } from "./quartz/cfg"
import * as Plugin from "./quartz/plugins"
import { QuartzPluginData } from "./quartz/plugins/vfile"
import { isFolderPath } from "./quartz/util/path"

// 文件夹页列表排序：子文件夹在前,其余按标题降序(numeric 让 "10" 排在 "9" 后面,
// 编号笔记如 011-xxx 能按序号新→旧排列,而不是按修改日期乱跳)
const byTitleDescFolderFirst = (f1: QuartzPluginData, f2: QuartzPluginData): number => {
  const f1IsFolder = isFolderPath(f1.slug ?? "")
  const f2IsFolder = isFolderPath(f2.slug ?? "")
  if (f1IsFolder && !f2IsFolder) return -1
  if (!f1IsFolder && f2IsFolder) return 1

  const f1Title = f1.frontmatter?.title?.toLowerCase() ?? ""
  const f2Title = f2.frontmatter?.title?.toLowerCase() ?? ""
  return f2Title.localeCompare(f1Title, "zh-CN", { numeric: true })
}

// feed 的排除规则(index.xml 的摘要 feed 与 newsletter.xml 的全文 feed 共用一份,
// 免得以后加了排除目录只改一边、邮件里冒出不该发的页)
const feedExcludeFolders = [
  ".trash",
  "why-z",
  "read/dataview",
  "read/douban",
  "read/media-db",
  "templates",
  "en/",
]
const feedExcludeSlugs = [
  "library",
  "watch-list",
  "videos/topic-collection",
  "videos/video-collection",
]

/**
 * Quartz 4 Configuration
 *
 * See https://quartz.jzhao.xyz/configuration for more information.
 */
const config: QuartzConfig = {
  configuration: {
    pageTitle: "Why Z",
    pageTitleSuffix: " · Why Z",
    enableSPA: true,
    enablePopovers: true,
    // 自己看的流量分析走 Cloudflare Web Analytics(在 CF 后台对 jz21.eu.org 用 Automatic
    // setup 边缘注入 beacon,零代码)。原来的 plausible 是死配置:运行时往 plausible.io 发
    // pageview 但没那边账号 → 数据被丢弃、每次访问白 ping 第三方,故置 null 关掉。
    // 访客看的阅读量由自建 busuanzi 计数负责(见 workers/busuanzi/ + static/busuanzi.js)。
    analytics: null,
    locale: "zh-CN",
    baseUrl: "jz21.eu.org",
    // 英文版已发布：en/ 无条件进构建(线上 Cloudflare 的 `npx quartz build` 也会打包)。
    // 语言切换控件 LanguageSwitch 靠 allFiles 里有无对应 en 页决定亮不亮,自动生效。
    // 若以后想临时下线英文版,把 en/en/** 加回下面的 ignorePatterns 即可。
    // 3.Template/content-template 是本库自用的 Templater 活模板（new-video/new-topic），只在 Obsidian 用，不上站
    ignorePatterns: [
      "private",
      "templates",
      ".obsidian",
      "**/.trash",
      "**/.trash/**",
      "3.Template/content-template",
      "3.Template/content-template/**",
    ],
    defaultDateType: "modified",
    theme: {
      fontOrigin: "googleFonts",
      cdnCaching: true,
      typography: {
        header: "Schibsted Grotesk",
        body: "Source Sans Pro",
        code: "IBM Plex Mono",
      },
      colors: {
        lightMode: {
          light: "#faf8f8",
          lightgray: "#e5e5e5",
          gray: "#b8b8b8",
          darkgray: "#4e4e4e",
          dark: "#2b2b2b",
          secondary: "#284b63",
          tertiary: "#84a59d",
          highlight: "rgba(143, 159, 169, 0.15)",
          textHighlight: "#fff23688",
        },
        darkMode: {
          // 简约、不伤眼、低饱和:中灰底(非纯黑),柔和浅灰正文(对比度约 7.5:1),强调色几乎褪成灰
          light: "#2b2b2d",
          lightgray: "#434347",
          gray: "#838387",
          darkgray: "#bdbdc0",
          dark: "#d8d8da",
          secondary: "#98a6b3",
          tertiary: "#a0afa4",
          highlight: "rgba(152, 166, 179, 0.12)",
          textHighlight: "#c8b27a40",
        },
      },
    },
  },

  plugins: {
    transformers: [
      Plugin.FrontMatter(),
      Plugin.GalleryAssets(),
      Plugin.NoteSubstance(),
      Plugin.CreatedModifiedDate({
        priority: ["frontmatter", "git", "filesystem"],
      }),
      Plugin.SyntaxHighlighting({
        theme: {
          light: "github-light",
          dark: "github-dark",
        },
        keepBackground: false,
      }),
      Plugin.ObsidianFlavoredMarkdown({
        enableInHtmlEmbed: false,

        //尝试去掉空格
        mermaid: true,
        callouts: true,
        comments: true,
      }),
      Plugin.GitHubFlavoredMarkdown({
        //空格尝试
        // breaks:true,
      }),
      Plugin.TableOfContents(),
      Plugin.CrawlLinks({ markdownLinkResolution: "shortest" }),
      // 链向书影空壳页(不上线)的链接拆成纯文字,必须在 CrawlLinks 之后
      Plugin.ReadStubLinks(),
      // 专题 001「后续优化」列表拆成条目,供视频页底部 VideoUpdates 组件按本期筛选;要用 data-slug
      Plugin.VideoUpdates(),
      // 视频页「相关视频」双向显示:A 写了 B,B 也自动列出 A
      Plugin.RelatedVideos(),
      Plugin.Description(),
      Plugin.Latex({ renderEngine: "katex" }),
    ],
    filters: [Plugin.RemoveDrafts(), Plugin.RemoveScheduled(), Plugin.RemoveReadStubs()],
    emitters: [
      Plugin.AliasRedirects(),
      // URL 英文化前的旧中文 URL → 新英文 URL 重定向(页面级 + 文件夹级)
      Plugin.LegacyUrlRedirects(),
      Plugin.ComponentResources(),
      Plugin.ContentPage(),
      Plugin.FolderPage({ sort: byTitleDescFolderFirst }),
      Plugin.TagPage(),
      Plugin.ContentIndex({
        enableSiteMap: true,
        enableRSS: true,
        // 与侧栏「最新」(RandomNotes)同一套排除规则;另排除 en/ 英文镜像,避免中英重复条目
        // 段名以 slug-map.json 映射后的英文 slug 为准(linkIndex 的键是映射后 slug)
        rssExcludeFolders: feedExcludeFolders,
        rssExcludeSlugs: feedExcludeSlugs,
      }),
      // 邮件通讯用的全文 feed(/newsletter.xml):正文完整 + 所有 src/href 绝对化,
      // 由 workers/newsletter 的定时 Worker 消费。详见该插件文件头部注释。
      Plugin.NewsletterFeed({
        excludeFolders: feedExcludeFolders,
        excludeSlugs: feedExcludeSlugs,
      }),
      Plugin.Assets(),
      Plugin.Static(),
      Plugin.Favicon(),
      Plugin.NotFoundPage(),
      // CustomOgImages 已关闭以加快构建：社交分享图回退到默认 /og-image.png
      // Plugin.CustomOgImages(),

      // Plugin.Sitemap(), // 确保启用 Sitemap
    ],
  },
}

export default config
