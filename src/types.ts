import type { Session } from 'koishi'

/** 消息驱动的触发原因（merged = 冷却期内多条触发消息合并为一次触发） */
export type MessageTriggerType =
  | 'keyword-prefix'
  | 'keyword-contains'
  | 'at-bot'
  | 'at-user'
  | 'quote-bot'
  | 'quote-user'
  | 'any-message'
  | 'merged'
  | 'command'

/** 非消息驱动的触发原因（triggerType 值 0.1.12 起 schedule→cron、density→frequency） */
export type ProactiveTriggerType = 'cron' | 'frequency'

export type TriggerType = MessageTriggerType | ProactiveTriggerType

/** 是否由消息触发（合并触发也算）：定时与消息频率触发没有单一触发消息 */
export function isMessageTrigger(type: TriggerType): boolean {
  return type !== 'cron' && type !== 'frequency'
}

/** 关键词条件（prefix 触发时剥离关键词作为 query，contains 保留全文） */
export interface KeywordCondition {
  type: 'keyword-prefix' | 'keyword-contains'
  keywords: string[]
}

/** @ 指定用户 / 引用指定用户的消息 */
export interface UserCondition {
  type: 'at-user' | 'quote-user'
  userIds: string[]
}

/** @ 机器人（无参数） */
export interface AtBotCondition {
  type: 'at-bot'
}

/** 引用机器人自己的消息（无参数） */
export interface QuoteBotCondition {
  type: 'quote-bot'
}

/** 任意消息（无参数）：作用域内的任何消息都命中 */
export interface AnyMessageCondition {
  type: 'any-message'
}

/** 指令触发：指令名注册为顶层 koishi 指令，指令名之后的原文经「指令参数」变量传入 */
export interface CommandCondition {
  type: 'command'
  command: string
}

/** 定时触发（cron）：cron（服务器本地时区）与固定间隔分钟数二选一 */
export interface ScheduleCondition {
  type: 'cron'
  cron?: string
  intervalMinutes?: number
}

/** 消息频率触发：窗口内消息条数达到阈值即触发 */
export interface DensityCondition {
  type: 'frequency'
  densityCount: number
  densityWindowSeconds: number
}

/**
 * 触发条件（判别联合）。规则内多个条件为「或」关系：任一命中即触发。
 * 由 normalizeConfig 保证加载形态合法，消费方无需再兜底必填字段。
 */
export type TriggerCondition =
  | KeywordCondition
  | UserCondition
  | AtBotCondition
  | QuoteBotCondition
  | AnyMessageCondition
  | CommandCondition
  | ScheduleCondition
  | DensityCondition

/** 触发作用域：留空的维度不做限制 */
export interface TriggerScope {
  platforms?: string[]
  selfIds?: string[]
  guildIds?: string[]
  channelIds?: string[]
  users?: string[]
  excludeUsers?: string[]
  /** true 仅私聊 / false 仅群聊 / 不设置则两者皆可 */
  isDirect?: boolean
}

/** 变量来源：从会话上下文取值 */
export type SessionField =
  | 'userId'
  | 'botId'
  | 'botName'
  | 'guildId'
  | 'channelId'
  | 'platform'
  | 'messageId'
  | 'content'
  | 'quoteContent'
  | 'quoteAuthorId'
  | 'username'
  | 'timestamp'
  | 'isDirect'

/** 变量来源：触发元信息 */
export type MetaField = 'triggerType' | 'ruleName' | 'triggerTime'

export type VariableSource =
  | { type: 'session'; key: SessionField }
  | { type: 'history'; limit?: number }
  | { type: 'meta'; key: MetaField }
  /** 指令名之后的原文参数（仅指令触发有值） */
  | { type: 'command-args' }
  | { type: 'constant'; value: string }
  | { type: 'json'; template: string }

/**
 * JSON 对象模板里的占位符：{{变量名}} 或 {{history:条数}}，
 * 可用竖线指定取不到值时的默认值：{{变量名|默认值}}（加载校验与运行时插值共用）
 */
export const JSON_PLACEHOLDER = /\{\{\s*(\w+)(?::(\d+))?(?:\s*\|\s*([^{}]*?))?\s*\}\}/g

/** 一条变量映射：Dify inputs 字段名 ← 来源 */
export interface VariableBinding {
  field: string
  source: VariableSource
  /** 会话字段映射的默认值：变量取不到值时按变量类型转换后使用 */
  fallback?: string
}

/** Dify 会话绑定粒度 */
export type ConversationScope = 'per-user' | 'per-guild' | 'per-channel' | 'global'

/** 触发后冷却设置（schema 规范化后的内部形态；null 表示关闭） */
export type CooldownSetting =
  | { mode: 'fixed'; ms: number }
  | { mode: 'sliding'; minMs: number; maxMs: number }

/** 触发规则（配置页 schema 规范化后的内部形态；身份即 name，按优先级降序排列） */
export interface DifyRule {
  name: string
  enabled: boolean
  priority: number
  /** 关联应用名（Config.apps 里的 name） */
  app: string
  conditions: TriggerCondition[]
  scope: TriggerScope
  variables: VariableBinding[]
  conversationScope: ConversationScope
}

/** 一次触发运行的完整上下文（消息触发与主动发言通用） */
export interface FireContext {
  /** 消息触发与频率即时触发时存在；定时类与频率到期复查触发时为空 */
  session?: Session
  platform: string
  selfId: string
  channelId: string
  guildId?: string
  /** 触发者用户 ID，会话绑定读它：消息类触发取发消息的人；主动发言在群聊不设（会话按频道绑定），在私聊取所针对消息的发送者 */
  userId?: string
  /** 主动发言所针对的那条未回复消息的发送者：供变量取值；私聊下它同时作为 userId 参与会话绑定 */
  speaker?: { id: string; name?: string }
  /**
   * 无会话的主动发言的回复锚点（所针对消息的 ID 与时间）：仅供投递，
   * 适配器在有效期内按回复发出，过期退回主动消息；不参与变量取值
   */
  anchor?: { messageId: string; timestamp: number; userId: string; username: string }
  triggerType: TriggerType
  rule: DifyRule
  /** 发给 Dify 的 query：统一消息格式（消息触发为单行，窗口触发为逐行拼接） */
  queryText: string
  /** content 变量的值：消息触发为消息原貌（keyword-prefix 已剥掉开头触发词），窗口触发为精简行拼接 */
  contentText: string
  /** 本次触发相关消息的图片 URL（合并/密度/定时的池或缓冲条目合集）：供上传管线补齐非首条消息的图片 */
  imageUrls?: string[]
  /** 无 session 的主动触发（定时/频率到期）从消息池透传的私聊标记：会话绑定与 isDirect 变量用 */
  isDirect?: boolean
  /** 指令触发时指令名之后的原文参数（「指令参数」变量的值）；非指令触发为空 */
  commandArgs?: string
}
