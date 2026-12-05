import { Context } from 'koishi'
import { CronExpressionParser } from 'cron-parser'
import { DifyRule } from '../types'

const MS_PER_MINUTE = 60_000

/** 规则里的定时表达式；规则里只要配置了定时表达式，间隔条件就一律不生效（沿用既有设计） */
function cronExpressions(rule: DifyRule): string[] {
  if (!rule.conditions.some((condition) => condition.type === 'cron' && condition.cron)) return []
  return rule.conditions.flatMap((condition) =>
    condition.type === 'cron' && condition.cron ? [condition.cron] : []
  )
}

/** 规则的间隔时长：规则里配置了定时表达式则不生效；多个间隔条件取最小的 */
function intervalMsOf(rule: DifyRule): number | null {
  if (cronExpressions(rule).length) return null
  const intervals = rule.conditions.flatMap((condition) =>
    condition.type === 'cron' && condition.intervalMinutes ? [condition.intervalMinutes] : []
  )
  return intervals.length ? Math.min(...intervals) * MS_PER_MINUTE : null
}

interface ScheduleEntry {
  rule: DifyRule
  nextRunAt: number
}

/**
 * 定时表达式调度器：秒级 tick，到点回调 fire(rule)。
 * 规则本身是消息摘要模型——发往哪些频道由 engine 从消息窗口决定，这里只管计时。
 * 不做错过的补跑：到点即触发一次，然后从当前时刻重算下次运行。
 * 间隔条件不在这里（见 IntervalScheduler）。
 */
export class RuleScheduler {
  private entries: ScheduleEntry[] = []

  constructor(
    private ctx: Context,
    private fire: (rule: DifyRule) => void
  ) {}

  sync(rules: DifyRule[]) {
    // 插件整体重载模型下 sync 只在启动时调用一次，直接全量计算
    this.entries = rules
      .map((rule) => ({ rule, nextRunAt: this.computeNextRun(rule) }))
      .filter((entry): entry is ScheduleEntry => entry.nextRunAt != null)
  }

  tick() {
    const now = Date.now()
    const survivors: ScheduleEntry[] = []
    for (const entry of this.entries) {
      if (entry.nextRunAt > now) {
        survivors.push(entry)
        continue
      }
      try {
        this.fire(entry.rule)
      } catch (error) {
        this.ctx.logger.warn('定时规则 %s 触发失败：%s', entry.rule.name, error)
      }
      // 规则条件被改掉 schedule 后不再入列，而不是永驻数组
      const next = this.computeNextRun(entry.rule)
      if (next != null) survivors.push({ rule: entry.rule, nextRunAt: next })
    }
    this.entries = survivors
  }

  /** 单个定时表达式的下次触发时刻；无效表达式记 warn 跳过 */
  private nextRunOf(cron: string): number | null {
    try {
      return CronExpressionParser.parse(cron, { currentDate: new Date() }).next().getTime()
    } catch (error) {
      this.ctx.logger.warn('定时表达式无效（%s），已跳过：%s', cron, error)
      return null
    }
  }

  /** 规则下一次触发时刻：各定时表达式里最早的一个；没有定时表达式返回 null */
  private computeNextRun(rule: DifyRule): number | null {
    let next: number | null = null
    for (const cron of cronExpressions(rule)) {
      const candidate = this.nextRunOf(cron)
      if (candidate != null && (next == null || candidate < next)) next = candidate
    }
    return next
  }
}

/** 一条规则的间隔状态：最小间隔 + 各频道的计时 */
interface IntervalRule {
  rule: DifyRule
  ms: number
  /** 频道 → 下次到点时刻 */
  due: Map<string, number>
  /** 到点时没有未回复消息的频道：下一条消息到达即触发 */
  armed: Set<string>
}

/**
 * 间隔触发的频道级计时，只管没有定时表达式、带间隔条件的规则。
 * 每个频道自有节拍：消息到达时起算；到点时有未回复消息则由 engine 触发并重新计时，
 * 到点没有则待命——该频道的下一条消息立即触发并重新计时；
 * 待命时到来的消息若被即时条件消费，则结束待命、从这条消息起算。
 * 纯状态机：时钟由构造器注入；到点是否有消息、触发本身由 engine 决定。
 */
export class IntervalScheduler {
  /** 规则名 → 间隔状态 */
  private rules = new Map<string, IntervalRule>()

  constructor(private now: () => number = Date.now) {}

  /** 有间隔计时的规则（启动时调用一次） */
  sync(rules: DifyRule[]) {
    this.rules = new Map()
    for (const rule of rules) {
      const ms = intervalMsOf(rule)
      if (ms != null && !this.rules.has(rule.name)) {
        this.rules.set(rule.name, { rule, ms, due: new Map(), armed: new Set() })
      }
    }
  }

  get tracking(): DifyRule[] {
    return [...this.rules.values()].map((state) => state.rule)
  }

  /**
   * 消息到达：还没在计时的频道从此刻起算。
   * 待命中的频道不动——这条消息归不归间隔触发，要等调用方判定它有没有被即时条件消费。
   */
  touch(ruleName: string, channelKey: string) {
    const state = this.rules.get(ruleName)
    if (!state || state.due.has(channelKey) || state.armed.has(channelKey)) return
    state.due.set(channelKey, this.now() + state.ms)
  }

  /** 消息到达且没有被即时条件消费：待命中的频道立即触发（取走窗口与发请求由调用方负责），并重新计时 */
  takeArmed(ruleName: string, channelKey: string): boolean {
    const state = this.rules.get(ruleName)
    if (!state || !state.armed.delete(channelKey)) return false
    this.restart(ruleName, channelKey)
    return true
  }

  /** 消息被即时条件消费（立即回复或冷却缓冲）：待命中的频道结束待命，从这条消息起算；已在计时的不打断 */
  consume(ruleName: string, channelKey: string) {
    const state = this.rules.get(ruleName)
    if (!state || !state.armed.delete(channelKey)) return
    state.due.set(channelKey, this.now() + state.ms)
  }

  /** 取出到点的频道，交由调用方决定触发还是待命 */
  takeDue(now: number): Array<{ rule: DifyRule; channelKey: string }> {
    const due: Array<{ rule: DifyRule; channelKey: string }> = []
    for (const state of this.rules.values()) {
      for (const [channelKey, at] of state.due) {
        if (at > now) continue
        state.due.delete(channelKey)
        due.push({ rule: state.rule, channelKey })
      }
    }
    return due
  }

  /** 到点时没有未回复消息：进入待命 */
  markIdle(ruleName: string, channelKey: string) {
    const state = this.rules.get(ruleName)
    if (!state) return
    state.due.delete(channelKey)
    state.armed.add(channelKey)
  }

  /** 触发后重新计时 */
  restart(ruleName: string, channelKey: string) {
    const state = this.rules.get(ruleName)
    if (!state) return
    state.armed.delete(channelKey)
    state.due.set(channelKey, this.now() + state.ms)
  }
}
