import { Session } from 'koishi'
import { MessageTriggerType, TriggerCondition, TriggerScope } from '../types'
import { extractText, extractTextWithPlaceholders, IMAGE_HASH_LENGTH } from '../utils/session-text'

export interface ConditionMatched {
  type: MessageTriggerType
  /** content 变量的文本：消息原貌，保留 @ 与图片标签（query 由引擎按统一消息格式另行构造） */
  contentText: string
}

function hasAt(session: Session, id: string): boolean {
  return session.elements?.some((element) => element.type === 'at' && element.attrs?.['id'] === id) ?? false
}

/** 原貌开头的非正文前缀（@ 标签 / 图片标签 / 空白）序列；标签形态与 extractTextWithPlaceholders 同源 */
const NON_TEXT_PREFIX = new RegExp(
  `^(?:<at[^>]*/>|<img(?: src="[0-9a-f]{${IMAGE_HASH_LENGTH}}")?/>|\\s)*`
)

/**
 * 前缀感知剥离：原貌以「非正文前缀 + 关键词」开头时剥掉关键词并保留前缀
 * （如 `<img src="a1b2c3d4"/> 查这张` → `<img src="a1b2c3d4"/> 这张`）；不匹配返回 null。
 */
function stripPrefixKeyword(verbatim: string, keyword: string): string | null {
  const prefix = NON_TEXT_PREFIX.exec(verbatim)?.[0] ?? ''
  const rest = verbatim.slice(prefix.length)
  if (!rest.startsWith(keyword)) return null
  // 前缀尾部与关键词之后的行内空白合成一个空格（各留一个会拼出两个空格），换行原样保留
  const body = rest.slice(keyword.length).replace(/^[^\S\n]+/, '')
  return body ? `${prefix.replace(/[^\S\n]+$/, '')} ${body}` : prefix.trimEnd()
}

/** 评估单个消息条件；返回 null 表示未命中（匹配基于纯文本，@ 元素不参与判定） */
export function evaluateCondition(
  condition: TriggerCondition,
  session: Session
): ConditionMatched | null {
  const text = extractText(session)
  // content 变量为消息原貌（含 @ 与图片标签），与 query 通道的统一格式行是同一份文本
  const verbatim = extractTextWithPlaceholders(session)
  switch (condition.type) {
    case 'keyword-prefix': {
      const keyword = condition.keywords.find((k) => k && text.startsWith(k))
      if (!keyword) return null
      // 原貌域剥离优先（含前缀感知），保住 @ 与图片占位；均不匹配才退回纯文本剥离
      const rest = verbatim.startsWith(keyword)
        ? verbatim.slice(keyword.length).trim()
        : stripPrefixKeyword(verbatim, keyword) ?? text.slice(keyword.length).trim()
      return { type: 'keyword-prefix', contentText: rest || verbatim }
    }
    case 'keyword-contains': {
      const keyword = condition.keywords.find((k) => k && text.includes(k))
      if (!keyword) return null
      return { type: 'keyword-contains', contentText: verbatim }
    }
    case 'at-bot': {
      const botId = session.bot?.userId
      if (!botId) return null
      // 首选 koishi 内置的 atSelf（含「@ 在句首」语义），元素级判定兜底（@ 在任意位置）
      if (!session.stripped?.atSelf && !hasAt(session, botId)) return null
      return { type: 'at-bot', contentText: verbatim }
    }
    case 'at-user': {
      const isAtAnyUser = condition.userIds.some((id) => hasAt(session, id))
      if (!isAtAnyUser) return null
      return { type: 'at-user', contentText: verbatim }
    }
    case 'quote-bot': {
      const botId = session.bot?.userId
      if (!botId || session.quote?.user?.id !== botId) return null
      return { type: 'quote-bot', contentText: verbatim }
    }
    case 'quote-user': {
      const author = session.quote?.user?.id
      if (!author || !condition.userIds.includes(author)) return null
      return { type: 'quote-user', contentText: verbatim }
    }
    case 'any-message':
      // 作用域内的任何消息都命中；冷却、合并与优先级在引擎里，与其它消息条件同一条路径
      return { type: 'any-message', contentText: verbatim }
    default:
      // cron / frequency 不是消息条件，由调度器与消息池处理
      return null
  }
}

/** 作用域过滤：留空的维度不做限制 */
export function matchScope(scope: TriggerScope, session: Session): boolean {
  const guildId = session.guildId ?? session.channelId
  const dimensions: Array<[string[] | undefined, string]> = [
    [scope.platforms, session.platform],
    [scope.selfIds, session.selfId],
    [scope.channelIds, session.channelId],
    [scope.guildIds, guildId],
    [scope.users, session.userId]
  ]
  if (dimensions.some(([allowed, value]) => allowed?.length && !allowed.includes(value))) return false
  if (scope.excludeUsers?.length && scope.excludeUsers.includes(session.userId)) return false
  if (scope.isDirect != null && scope.isDirect !== !!session.isDirect) return false
  return true
}
