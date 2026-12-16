import { QuartzFilterPlugin } from "../types"
import { isScheduledFuture } from "../../util/scheduled"

// 定时发布过滤器:frontmatter 含 publishAt 且时间未到时暂不上线。
// 与 RemoveDrafts 共用 QUARTZ_KEEP_DRAFTS=1 开关,本地 `npm run serve` 可在
// public-drafts/ 里预览定时文章,线上构建(不带该变量)则自动隐藏直到发布时间到达。
const keepDrafts = process.env.QUARTZ_KEEP_DRAFTS === "1"

export const RemoveScheduled: QuartzFilterPlugin<{}> = () => ({
  name: "RemoveScheduled",
  shouldPublish(_ctx, [_tree, vfile]) {
    if (keepDrafts) return true
    return !isScheduledFuture(vfile.data?.frontmatter)
  },
})
