import { Context, Session } from 'koishi'
import { EventPayload, HistoryEntry } from '../history'
import { channelKeyOf } from '../utils/keys'
import { MessagePool } from './pool'

/**
 * 事件缓冲池采集：把群事件构造为 role='event' 条目（结构化 EventPayload）写入消息池，供密度与定时摘要当上下文。
 * 事件条目不推高密度（计数只认 user 消息）、不带图、不进历史变量；撤回走 markDeleted 标注已有条目。
 * 新增事件：在 buildNoticeEntry / buildMemberEntry 追加 subtype 分支，
 * 或在 registerPoolEvents 增加监听——koishi 标准事件名跨平台，adapter 扩展名（notice / guild-member）
 * 仅对应平台触发，其它平台收不到该事件就没有条目，无需平台判断。
 */

/** 事件条目：结构化载荷经统一格式行渲染为 <event/> 行 */
function eventEntry(session: Session, event: EventPayload): HistoryEntry {
  return {
    role: 'event',
    userId: session.userId ?? '',
    username: session.username || session.userId || '',
    content: '',
    contentText: '',
    event,
    timestamp: session.timestamp ?? Date.now()
  }
}

/** OneBot 扩展 notice：戳一戳 / 红包运气王 / 群荣誉 */
function buildNoticeEntry(session: Session): HistoryEntry | null {
  switch (session.subtype) {
    case 'poke': {
      // 被戳者在非标准字段 targetId（adapter-onebot 设置），戳 bot 时也是 bot 账号
      const target = (session as any).targetId
      if (!target) return null
      return eventEntry(session, { type: 'poke', attrs: { target: String(target) } })
    }
    case 'lucky-king':
      return eventEntry(session, { type: 'lucky-king' })
    case 'honor':
      return eventEntry(session, { type: 'honor' })
    default:
      return null
  }
}

/** OneBot 扩展 guild-member：管理员 / 禁言 / 群名片（细节字段在 onebot 原始载荷上） */
function buildMemberEntry(session: Session): HistoryEntry | null {
  const payload = (session as any).onebot ?? {}
  switch (session.subtype) {
    // set/remove 被 adapter 覆盖为 role，原始值只在载荷
    case 'role':
      return eventEntry(session, { type: payload.sub_type === 'remove' ? 'admin-unset' : 'admin-set' })
    case 'ban': {
      if (payload.sub_type === 'lift_ban') return eventEntry(session, { type: 'unban' })
      const seconds = Number(payload.duration) || 0
      return eventEntry(
        session,
        seconds > 0 ? { type: 'ban', attrs: { duration: String(seconds) } } : { type: 'ban' }
      )
    }
    case 'nickname':
      return eventEntry(session, { type: 'nickname' })
    default:
      return null
  }
}

/** 入群（标准事件，subtype active 主动 / passive 受邀） */
function buildJoinEntry(session: Session): HistoryEntry | null {
  const invitedBy = session.subtype === 'passive' && session.operatorId
  return eventEntry(
    session,
    invitedBy ? { type: 'join', attrs: { invitedBy: String(session.operatorId) } } : { type: 'join' }
  )
}

/** 退群（标准事件，subtype active 主动 / passive 被移出） */
function buildLeaveEntry(session: Session): HistoryEntry | null {
  if (session.subtype === 'passive' && session.operatorId) {
    return eventEntry(session, { type: 'leave', attrs: { operator: String(session.operatorId) } })
  }
  return eventEntry(session, { type: 'leave' })
}

/** 可入池的事件会话：有频道定位且主体不是 bot 自身（bot 进出群是独立的 guild-added/removed 事件，不采集） */
function recordable(session: Session): boolean {
  return !!session.channelId && !!session.userId && session.userId !== session.selfId
}

export function registerPoolEvents(ctx: Context, pool: MessagePool) {
  const collect = (build: (session: Session) => HistoryEntry | null) => (session: Session) => {
    if (!recordable(session)) return
    const entry = build(session)
    if (entry) pool.record(session, entry)
  }
  ctx.on('notice' as any, collect(buildNoticeEntry))
  ctx.on('guild-member' as any, collect(buildMemberEntry))
  ctx.on('guild-member-added', collect(buildJoinEntry))
  ctx.on('guild-member-removed', collect(buildLeaveEntry))
  ctx.on('message-deleted', (session: Session) => {
    if (!session.channelId || !session.messageId) return
    pool.markDeleted(channelKeyOf(session.platform, session.channelId), session.messageId)
  })
}
