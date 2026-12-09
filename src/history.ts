import { Session } from 'koishi'
import { escapeAttr, extractImageUrls, extractTextWithPlaceholders } from './utils/session-text'
import { channelKeyOf } from './utils/keys'

/** 被引用消息的呈现所需字段（无消息 ID，与格式规范一致）；适配器给不出作者时没有 author */
export interface QuotedMessage {
  timestamp: number
  author?: {
    id: string
    name: string
  }
  content: string
}

/** 群事件条目的结构化形态：type 为事件标识，attrs 为各事件的自解释参数 */
export interface EventPayload {
  type: string
  attrs?: Record<string, string>
}

export interface HistoryEntry {
  /** event 为群事件条目（戳一戳/入退群等，结构化呈现，不进历史变量） */
  role: 'user' | 'assistant' | 'event'
  userId: string
  username: string
  messageId?: string
  /** 原貌（satori 标签形态，含 @bot 渲染与图片标签）：统一格式行（query/历史变量）用；event 条目为空串 */
  content: string
  /** 剔除 @bot 的原貌：content 变量与精简行用；event 条目为空串 */
  contentText: string
  /** role='event' 时的结构化事件载荷（消息条目无此字段） */
  event?: EventPayload
  /** 图片元素 URL（按元素序，与 content 中 img 标签的 src 序一致）：窗口类触发的上传依据 */
  imageUrls?: string[]
  timestamp: number
  quote?: QuotedMessage
  /** 即时触发已消费过该消息（密度计数排除，replied 属性注记） */
  replied?: boolean
  /** 该消息已被撤回（deleted 属性注记） */
  deleted?: boolean
}

/** 缓存容量相对默认条数的放大倍数与下限（防长窗口的密度统计被截断） */
const HISTORY_CAPACITY_MULTIPLIER = 2
const MIN_HISTORY_CAPACITY = 64

/** 消息时间戳 → 本地时区 YYYY-MM-DD HH:mm:ss */
function formatTimestamp(timestamp: number): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  const date = new Date(timestamp)
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  )
}

/** 标签属性片段：key="value"，值做属性转义 */
const attr = (key: string, value: string) => `${key}="${escapeAttr(value)}"`

/**
 * 统一消息格式（历史消息变量 / 定时摘要 / 密度触发共用，satori 标签形态）：
 * 开标签独立成行，属性序 id → time → name → user → role="bot"（bot 自身发言）
 * → 裸布尔状态属性（replied 已回复 / deleted 已撤回）；正文（含换行）原样在中间，
 * 闭标签独立成行。正文内 @ 渲染为 <at id name/>、图片为 <img src/>（URL 摘要）。
 */
/** 事件行：<event time name user type …事件参数/>（自闭合，无正文） */
function formatEventEntry(entry: HistoryEntry): string {
  const attrs = [
    attr('time', formatTimestamp(entry.timestamp)),
    attr('name', entry.username),
    attr('user', entry.userId),
    attr('type', entry.event.type),
    ...Object.entries(entry.event.attrs ?? {}).map(([key, value]) => attr(key, value))
  ].join(' ')
  return `<event ${attrs}/>`
}

/** 引用段：<quote time name user>内容</quote>（quoteContent 变量与统一格式行同源，不带消息 ID）；作者取不到时省略 name 与 user */
export function formatQuotedMessage(quote: QuotedMessage): string {
  const author = quote.author ? ` ${attr('name', quote.author.name)} ${attr('user', quote.author.id)}` : ''
  return `<quote ${attr('time', formatTimestamp(quote.timestamp))}${author}>${quote.content}</quote>`
}

export function formatHistoryEntry(entry: HistoryEntry): string {
  // 事件条目走结构化事件行，不套消息模板
  if (entry.role === 'event') return formatEventEntry(entry)
  const attrs = [
    ...(entry.messageId ? [attr('id', entry.messageId)] : []),
    attr('time', formatTimestamp(entry.timestamp)),
    attr('name', entry.username),
    attr('user', entry.userId),
    ...(entry.role === 'assistant' ? ['role="bot"'] : []),
    ...(entry.replied ? ['replied'] : []),
    ...(entry.deleted ? ['deleted'] : [])
  ].join(' ')
  // 引用段作为正文前缀（同一行衔接），后接消息原貌
  const quote = entry.quote ? formatQuotedMessage(entry.quote) : ''
  return `<msg ${attrs}>\n${quote}${entry.content}\n</msg>`
}

/** 多条消息逐条拼接（条目间空行分隔，正文换行不与相邻条目粘连） */
export function formatHistoryEntries(entries: HistoryEntry[]): string {
  return entries.map(formatHistoryEntry).join('\n')
}

/** 精简行：只留 id 属性与剔除 @bot 的原貌内容，不带时间与作者——窗口触发的 content 变量用 */
export function formatHistoryBrief(entries: HistoryEntry[]): string {
  return entries
    .map((entry) => {
      if (entry.role === 'event') return formatEventEntry(entry)
      const id = entry.messageId ? ` ${attr('id', entry.messageId)}` : ''
      return `<msg${id}>\n${entry.contentText}\n</msg>`
    })
    .join('\n')
}

/** 从会话的引用对象构造引用段数据（quoteContent 变量与消息条目共用）；无引用返回 undefined，作者取不到时不带 author */
export function buildQuote(session: Session): QuotedMessage | undefined {
  const quote = session.quote
  if (!quote) return undefined
  return {
    timestamp: quote.timestamp ? quote.timestamp * 1000 : Date.now(),
    ...(quote.user?.id ? { author: { id: quote.user.id, name: quote.user.name || quote.user.id } } : {}),
    // 被引用内容优先用适配器给的元素（文字原样转义，不会把尖括号文本当成标签丢掉），没有元素才按文本解析
    content: extractTextWithPlaceholders({
      ...session,
      elements: quote.elements?.length ? quote.elements : undefined,
      content: quote.content
    } as Session)
  }
}

/** 从会话消息构造记录条目（历史缓冲 / 消息池共用）；assistant 行经 role="bot" 属性标注为机器人自己的发言 */
export function buildHistoryEntry(session: Session, role: 'user' | 'assistant' = 'user'): HistoryEntry | null {
  const content = extractTextWithPlaceholders(session)
  if (!content) return null
  const imageUrls = extractImageUrls(session)
  return {
    role,
    userId: role === 'assistant' ? session.selfId : session.userId ?? '未知用户',
    // bot 昵称取适配器登录信息（与 botName 变量同源），缺省回退 bot 账号
    username:
      role === 'assistant'
        ? session.bot?.user?.name || session.bot?.user?.nick || session.selfId
        : session.username || session.userId,
    messageId: session.messageId,
    content,
    contentText: extractTextWithPlaceholders(session, { excludeBotAt: true }),
    ...(imageUrls.length ? { imageUrls } : {}),
    timestamp: session.timestamp ?? Date.now(),
    quote: role === 'user' ? buildQuote(session) : undefined
  }
}

/**
 * 每个频道在内存中保留最近消息（含 bot 自己的回复），
 * 供「历史消息注入」变量与密度触发使用。重启后清空，属可接受损耗。
 */
export class MessageHistory {
  private buffers = new Map<string, HistoryEntry[]>()

  constructor(public limit = 20) {}

  recordEntry(channelKey: string, entry: HistoryEntry) {
    let buffer = this.buffers.get(channelKey)
    if (!buffer) {
      buffer = []
      this.buffers.set(channelKey, buffer)
    }
    buffer.push(entry)
    const capacity = Math.max(this.limit * HISTORY_CAPACITY_MULTIPLIER, MIN_HISTORY_CAPACITY)
    if (buffer.length > capacity) buffer.splice(0, buffer.length - capacity)
  }

  get(channelKey: string, limit = this.limit): HistoryEntry[] {
    return (this.buffers.get(channelKey) ?? []).slice(-limit)
  }

  /** 序列化为统一消息格式的逐条拼接（变量值即完整聊天记录文本） */
  toVariable(entries: HistoryEntry[]): string {
    return formatHistoryEntries(entries)
  }
}
