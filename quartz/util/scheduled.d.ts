// scheduled.js 的类型声明(实现是纯 JS,索引脚本要直接 import)
export declare const DEFAULT_TIMEZONE_OFFSET: string
export declare function parsePublishAt(raw: unknown): number | null
export declare function isScheduledFuture(
  frontmatter: Record<string, any> | undefined | null,
  nowMs?: number,
): boolean
