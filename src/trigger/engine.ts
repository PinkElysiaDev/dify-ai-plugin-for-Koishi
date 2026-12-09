import { Context, Next, Session } from 'koishi'
import { CooldownSetting, CommandCondition, DifyRule, FireContext } from '../types'
import {
  MessageHistory,
  buildHistoryEntry,
  formatHistoryBrief,
  formatHistoryEntries,
  formatHistoryEntry,
  HistoryEntry
} from '../history'
import { RequestRunner } from '../requester/runner'
import { ConditionMatched, evaluateCondition, matchScope } from './conditions'
import { ChannelPool, DensityFire, lastPendingOf, MessagePool, PoolIdentity, scopeSessionOf } from './pool'
import { registerPoolEvents } from './pool-events'
import { IntervalScheduler, RuleScheduler } from './scheduler'
import {
  CooldownLane,
  densityLane,
  DENSITY_LANE_PREFIX,
  ExpiredCooldown,
  PendingMessage,
  TriggerCooldown
} from './cooldown'
import { channelKeyOf } from '../utils/keys'

/** 调度器 tick 间隔 */
const SCHEDULER_TICK_MS = 1_000

/** 非空行拼接（合并触发的统一格式行与精简行共用） */
const joinNonEmpty = (parts: string[]) => parts.filter(Boolean).join('\n')

/** 收集条目合集的图片 URL（仅真人消息——bot 自己发的图不回传 Dify；同图重复由上传入口去重） */
function collectImageUrls(entries: Array<HistoryEntry | null>): string[] {
  return entries.flatMap((entry) => (entry?.role === 'user' ? entry.imageUrls ?? [] : []))
}

/** 窗口触发（密度/定时到期）的三元组：统一格式 query、精简行 content、真人图片合集 */
function windowFieldsOf(entries: HistoryEntry[]) {
  return {
    queryText: formatHistoryEntries(entries),
    contentText: formatHistoryBrief(entries),
    imageUrls: collectImageUrls(entries)
  }
}

/** 消息会话的触发身份（无群概念的平台 guildId 回退频道） */
function sessionIdentityOf(session: Session) {
  return {
    platform: session.platform,
    selfId: session.selfId,
    channelId: session.channelId,
    guildId: session.guildId ?? session.channelId,
    userId: session.userId
  }
}

/** 消息会话的频道身份：不含触发者——群聊的主动发言按频道绑定，不接到触发者名下 */
function channelIdentityOf(session: Session): PoolIdentity {
  return {
    platform: session.platform,
    selfId: session.selfId,
    channelId: session.channelId,
    guildId: session.guildId ?? session.channelId,
    isDirect: session.isDirect
  }
}

/**
 * 池条目的触发身份（定时与密度到期等无 session 投递用）。
 * 群聊 ID 与消息触发的 sessionIdentityOf 同口径：私聊或无群概念的平台回退频道 ID。
 */
function poolIdentityOf(channel: ChannelPool) {
  return {
    platform: channel.platform,
    selfId: channel.selfId,
    channelId: channel.channelId,
    guildId: channel.guildId ?? channel.channelId
  }
}

/**
 * 主动发言所针对的那条未回复消息带出的字段：发送者（供变量取值）、回复锚点（仅供投递）。
 * 私聊下发送者同时作为绑定用户——私聊的频道就是对方本人，主动发言接着这个人的对话走，不另起一段。
 * 触发条件保证了这条消息存在；平台没有下发消息 ID 时没有锚点，按主动消息投递。
 */
function targetFieldsOf(target: HistoryEntry | undefined, isDirect?: boolean) {
  if (!target) return {}
  return {
    speaker: { id: target.userId, name: target.username },
    ...(isDirect ? { userId: target.userId } : {}),
    ...(target.messageId
      ? {
          anchor: {
            messageId: target.messageId,
            timestamp: target.timestamp,
            userId: target.userId,
            username: target.username
          }
        }
      : {})
  }
}

/**
 * 指令名之后的原文参数（保留空格、换行与引号；@机器人、昵称、指令前缀与指令名已剥除）。
 * 与 koishi 指令建议中间件同一取法：stripped.content 仍含指令前缀，其首个空白分隔词即用户输入的指令名。
 * 导出供冒烟测试直测。
 */
export function commandArgsTextOf(session: Session): string {
  const stripped = session.stripped
  const body = (stripped?.content ?? '').slice(stripped?.prefix?.length ?? 0)
  return body.slice(body.split(/\s/, 1)[0].length).trim()
}

/**
 * 触发引擎：规则来自配置（normalizeConfig 已按优先级降序），
 * 配置改动由 cordis 重载插件整体生效，无需热重载接口。
 */
export class TriggerEngine {
  private scheduler: RuleScheduler
  private intervals = new IntervalScheduler()
  /** 带间隔计时的规则（没有定时表达式、有间隔条件），sync 后固定 */
  private intervalRules: DifyRule[] = []
  private pool: MessagePool
  private cooldown: TriggerCooldown

  constructor(
    private ctx: Context,
    private runner: RequestRunner,
    private history: MessageHistory,
    private rules: DifyRule[],
    cooldown: CooldownSetting | null
  ) {
    this.scheduler = new RuleScheduler(ctx, (rule) => this.fireSchedule(rule))
    this.pool = new MessagePool()
    this.cooldown = new TriggerCooldown(cooldown)
  }

  start() {
    this.ctx.middleware((session, next) => this.handleMessage(session, next))
    // 秒级 tick 驱动定时触发、间隔到点检查与冷却到期扫描；cordis timer 随上下文自动清理
    this.ctx.setInterval(() => {
      this.scheduler.tick()
      this.tickIntervals()
      this.tickCooldown()
    }, SCHEDULER_TICK_MS)
    // bot 自己发出的回复也入历史与消息池：历史变量双向可见，摘要/密度 query 里标注为机器人发言
    this.ctx.on('send', (session) => {
      const entry = session.channelId ? buildHistoryEntry(session, 'assistant') : null
      if (!entry) return
      const key = channelKeyOf(session.platform, session.channelId)
      this.history.recordEntry(key, entry)
      this.pool.record(session, entry)
    })
    // 群事件（戳一戳/入退群等）入池当上下文，不进历史变量
    registerPoolEvents(this.ctx, this.pool)
    this.registerCommands()
    this.scheduler.sync(this.rules)
    this.intervals.sync(this.rules)
    this.intervalRules = this.intervals.tracking
    this.ctx.logger.info('已加载 %d 条启用规则', this.rules.length)
  }

  /** 把规则内的指令条件注册为顶层 koishi 指令（同名只注册首个，指令触发是显式意图不参与冷却） */
  private registerCommands() {
    const registered = new Set<string>()
    for (const rule of this.rules) {
      for (const condition of rule.conditions) {
        if (condition.type !== 'command') continue
        if (registered.has(condition.command)) {
          this.ctx.logger.warn('指令 %s 已被注册，跳过后续规则', condition.command)
          continue
        }
        registered.add(condition.command)
        this.ctx.command(condition.command).action(({ session }) => {
          if (session) this.fireCommand(rule, session)
        })
      }
    }
  }

  /** 指令触发：指令名之后的原文作为 query、触发文本与「指令参数」变量，其余变量按来源正常取值 */
  private fireCommand(rule: DifyRule, session: Session) {
    if (!matchScope(rule.scope, session)) return
    const argsText = commandArgsTextOf(session)
    this.run({
      session,
      ...sessionIdentityOf(session),
      triggerType: 'command',
      rule,
      // 无参时空串由请求器占位兜底
      queryText: argsText,
      contentText: argsText,
      commandArgs: argsText
    })
  }

  private handleMessage(session: Session, next: Next) {
    // 忽略其它 bot（含自己）的消息与无频道消息
    if (this.ctx.bots[session.uid] || !session.channelId) return next()
    const channelKey = channelKeyOf(session.platform, session.channelId)
    // 先同步收走本频道到期的冷却通道，再顺延与判定：消除「已到期但 tick 未收走」窗口里
    // beginCooldown 覆盖旧缓冲、密度通道被顺延复活的竞态。放在 entry 判定之前，
    // 纯引用等构造不出条目的消息同样先收走（quote 类条件仍可命中）。
    this.tickCooldown(channelKey)
    // 历史 / 消息池对所有过路消息生效，无论是否命中规则；entry 统一构造一次共用
    const entry = buildHistoryEntry(session)
    // 作用域内的间隔规则：消息到达即起算（待命中的频道不动，等判定后再定）
    const intervalRules = entry ? this.intervalRules.filter((rule) => matchScope(rule.scope, session)) : []
    if (entry) {
      this.history.recordEntry(channelKey, entry)
      this.pool.record(session, entry)
      for (const rule of intervalRules) this.intervals.touch(rule.name, channelKey)
      const now = session.timestamp ?? Date.now()
      // 密度冷却期即积攒期：消息照常入池，且全部过路消息顺延滑动窗口
      this.cooldown.extendDensityLanes(channelKey, now)
      // 冷却中的密度条件不参与判定，其余照常
      for (const fire of this.pool.checkDensity(this.rules, session, (rule, _condition, index) =>
        this.cooldown.isCooling(channelKey, rule.name, densityLane(index), now)
      )) {
        this.fireDensity(fire, session)
      }
    }
    // 命令优先：先让命令链处理，未被处理的消息再评估触发
    return next(async (nextMiddleware) => {
      // 命令链可能延迟判定，覆盖中间件执行期间到期的通道后再判定
      this.tickCooldown(channelKey)
      const matched = this.matchRule(session)
      // 没被即时条件消费的消息才轮到待命中的间隔规则；被命中的消息由命中的条件回复
      if (!matched) {
        if (entry) this.fireArmedIntervals(intervalRules, channelKey)
        return nextMiddleware()
      }
      // 被即时条件消费（立即回复或冷却缓冲）：待命中的间隔规则结束待命，从这条消息起算
      for (const rule of intervalRules) this.intervals.consume(rule.name, channelKey)
      // 消息通道冷却中：缓存命中消息并顺延滑动窗口，到期合并为一次触发
      if (this.cooldown.isCooling(channelKey, matched.rule.name, 'message', Date.now())) {
        this.cooldown.bufferMessage(channelKey, matched.rule.name, {
          session,
          entry,
          contentText: matched.condition.contentText
        })
        this.cooldown.extend(channelKey, matched.rule.name, 'message', Date.now())
        return
      }
      // 已命中规则：异步执行，不阻塞中间件链，也不再向后传递
      this.fireMessage(matched.rule, session, matched.condition, entry)
    })
  }

  private matchRule(session: Session): { rule: DifyRule; condition: ConditionMatched } | null {
    for (const rule of this.rules) {
      if (!rule.conditions.length || !rule.app) continue
      if (!matchScope(rule.scope, session)) continue
      for (const condition of rule.conditions) {
        const result = evaluateCondition(condition, session)
        if (result) return { rule, condition: result }
      }
    }
    return null
  }

  /** 异步执行一次请求；错误由请求器与这里的兜底记录 */
  private run(fireCtx: FireContext) {
    void this.runner.run(fireCtx).catch((error) => this.ctx.logger.warn(error))
  }

  /** 登记冷却（定时触发不调用；冷却关闭时零开销直退） */
  private beginCooldown(channelKey: string, ruleName: string, lane: CooldownLane) {
    this.cooldown.begin(channelKey, ruleName, lane, Date.now())
  }

  private fireMessage(rule: DifyRule, session: Session, condition: ConditionMatched, entry: HistoryEntry | null) {
    // query 先渲染再标记：本次请求不该看到 replied 属性，注记是给后续密度/定时窗口的
    const queryText = entry ? formatHistoryEntry(entry) : ''
    // 即时触发即消费：entry 与池内条目同引用，密度计数不再累计、条目标记 replied
    if (entry) entry.replied = true
    this.beginCooldown(channelKeyOf(session.platform, session.channelId), rule.name, 'message')
    this.run({
      session,
      ...sessionIdentityOf(session),
      triggerType: condition.type,
      rule,
      // query 为该条消息的统一格式条目；纯 @ / 纯引用等无文本消息 entry 为空，由请求器占位兜底
      queryText,
      contentText: condition.contentText
    })
  }

  private fireDensity(fire: DensityFire, session: Session) {
    // 密度只作触发依据：query 为取走的该频道全池消息（统一格式），content 用精简行。
    // 发送者只进变量不进会话绑定：群聊的主动发言按频道走，私聊按对方用户绑定
    this.beginCooldown(channelKeyOf(session.platform, session.channelId), fire.rule.name, densityLane(fire.conditionIndex))
    this.run({
      session,
      ...channelIdentityOf(session),
      ...targetFieldsOf(lastPendingOf(fire.rule, channelIdentityOf(session), fire.entries), session.isDirect),
      triggerType: 'frequency',
      rule: fire.rule,
      ...windowFieldsOf(fire.entries)
    })
  }

  /** 冷却到期：把缓冲内的触发消息合并为一次触发，session 取首条（供投递与文件上传） */
  private fireMerged(rule: DifyRule, buffer: PendingMessage[]) {
    // 渲染先行：本次合并请求的 query/content 不带 replied 属性
    const queryText = joinNonEmpty(buffer.map((item) => (item.entry ? formatHistoryEntry(item.entry) : '')))
    const contentText = joinNonEmpty(buffer.map((item) => item.contentText))
    // 合并触发即消费：缓冲条目与池内同引用，标记已回复
    for (const item of buffer) {
      if (item.entry) item.entry.replied = true
    }
    const first = buffer[0]
    this.beginCooldown(channelKeyOf(first.session.platform, first.session.channelId), rule.name, 'message')
    this.run({
      session: first.session,
      ...sessionIdentityOf(first.session),
      triggerType: 'merged',
      rule,
      queryText,
      contentText,
      // 补齐缓冲内非首条消息的图片（首条由 session 元素提取，重复由上传入口去重）
      imageUrls: collectImageUrls(buffer.map((item) => item.entry))
    })
  }

  /** 密度冷却到期复查达标：无当前消息，用池身份构造上下文（投递同定时路径） */
  private fireDensityExpiry(rule: DifyRule, conditionIndex: number, channel: ChannelPool) {
    this.beginCooldown(channelKeyOf(channel.platform, channel.channelId), rule.name, densityLane(conditionIndex))
    // 复查达标才走到这里：池内有足够的未回复真人消息，取其中最后一条作为这次发言所针对的消息
    this.run({
      ...poolIdentityOf(channel),
      ...targetFieldsOf(lastPendingOf(rule, channel, channel.entries), channel.isDirect),
      triggerType: 'frequency',
      rule,
      ...windowFieldsOf(channel.entries),
      isDirect: channel.isDirect
    })
  }

  /**
   * 定时表达式触发：到点把消息池内该规则作用域有未回复真人消息的频道各发一次请求（取走即清空全池）。
   * 没有未回复消息的频道跳过，等下一个时间点。定时不受冷却影响。
   */
  private fireSchedule(rule: DifyRule) {
    for (const channel of this.pool.takeSchedule(rule)) this.fireScheduled(rule, channel)
  }

  /** 间隔到点检查：有未回复消息的频道触发并重新计时，没有的进入待命 */
  private tickIntervals() {
    if (!this.intervalRules.length) return
    for (const { rule, channelKey } of this.intervals.takeDue(Date.now())) {
      const channel = this.pool.takeScheduleChannel(rule, channelKey)
      if (!channel) {
        this.intervals.markIdle(rule.name, channelKey)
        continue
      }
      this.intervals.restart(rule.name, channelKey)
      this.fireScheduled(rule, channel)
    }
  }

  /**
   * 待命中的间隔规则被一条未被即时条件消费的消息唤起：立即触发并重新计时。
   * 窗口只有一个，先到的规则取走并发请求，其余待命规则只重新计时。
   */
  private fireArmedIntervals(intervalRules: DifyRule[], channelKey: string) {
    let taken = false
    for (const rule of intervalRules) {
      if (!this.intervals.takeArmed(rule.name, channelKey)) continue
      const channel = taken ? null : this.pool.takeScheduleChannel(rule, channelKey)
      taken = taken || channel != null
      if (channel) this.fireScheduled(rule, channel)
    }
  }

  /**
   * 定时类触发（定时表达式到点 / 间隔到点 / 待命后立即）：调用前已确认窗口里有未回复的真人消息并取走全池。
   * 取其中最后一条作为这次发言所针对的消息；会话按频道绑定，私聊按对方用户绑定。
   */
  private fireScheduled(rule: DifyRule, channel: ChannelPool) {
    this.run({
      ...poolIdentityOf(channel),
      ...targetFieldsOf(lastPendingOf(rule, channel, channel.entries), channel.isDirect),
      triggerType: 'cron',
      rule,
      ...windowFieldsOf(channel.entries),
      isDirect: channel.isDirect
    })
  }

  /** 扫描冷却到期（带频道只扫该频道，消息路径用；每秒 interval 全量扫描）：消息通道合并触发，密度通道复查池 */
  private tickCooldown(channelKey?: string) {
    if (!this.cooldown.enabled) return
    const now = Date.now()
    for (const expired of this.cooldown.collectExpired(now, channelKey)) {
      this.onCooldownExpired(expired, now)
    }
  }

  private onCooldownExpired(expired: ExpiredCooldown, now: number) {
    // 配置重载即整体重建引擎，冷却态不会跨规则集存活；名字对不上属异常路径
    const rule = this.rules.find((item) => item.name === expired.ruleName)
    if (!rule) return
    if (expired.lane === 'message') {
      // 缓冲为空：状态已被取走，恢复常规触发
      if (expired.buffer.length) this.fireMerged(rule, expired.buffer)
      return
    }
    // 密度通道到期复查：达标才触发并重新冷却，未达标恢复常规判定
    const index = Number(expired.lane.slice(DENSITY_LANE_PREFIX.length))
    const condition = rule.conditions[index]
    if (condition?.type !== 'frequency') return
    const channel = this.pool.takeDensityChannel(rule, condition, expired.channelKey, now)
    if (channel) this.fireDensityExpiry(rule, index, channel)
  }
}
