import { Schema } from 'koishi'
import {
  CooldownSetting,
  ConversationScope,
  DifyRule,
  JSON_PLACEHOLDER,
  MetaField,
  SessionField,
  TriggerCondition,
  TriggerScope,
  VariableBinding
} from './types'

/* ================= schema 形态（配置页所见） ================= */

export type AppTypeSetting = 'auto' | 'chat' | 'agent-chat' | 'advanced-chat' | 'workflow' | 'completion'

export interface AppConfigEntry {
  /** 应用标识：填 Dify 的应用 ID（沿用 name 字段名兼容既有绑定键与规则引用） */
  name: string
  apiURL: string
  apiKey: string
  appType: AppTypeSetting
}

/** 条件的 union-tagged 形态：选择分支后仅出现该分支的字段 */
export type ConditionEntry =
  | { type: 'keyword-prefix'; keywords: string }
  | { type: 'keyword-contains'; keywords: string }
  | { type: 'at-bot' }
  | { type: 'at-user'; userIds: string }
  | { type: 'quote-bot' }
  | { type: 'quote-user'; userIds: string }
  | { type: 'any-message' }
  | { type: 'command'; command: string }
  | { type: 'cron'; cron?: string; intervalMinutes?: number }
  | { type: 'frequency'; densityCount?: number; densityWindowSeconds?: number }

/** 变量映射的条件分支形态：先选来源分支，再填该分支的字段（历史消息是独立分支） */
export type VariableEntry =
  | { source: 'session'; field: string; key: string; fallback?: string }
  | { source: 'history'; field: string; limit?: number }
  | { source: 'meta'; field: string; key: string }
  | { source: 'command-args'; field: string }
  | { source: 'constant'; field: string; value: string }
  | { source: 'json'; field: string; template: string }

/** 作用域的一行：维度 + 值 */
export interface ScopeRow {
  dimension: string
  value: string
}

export interface RuleEntry {
  name: string
  enabled: boolean
  priority: number
  app: string
  conversationScope: string
  conditions: ConditionEntry[]
  scope: ScopeRow[]
  variables: VariableEntry[]
}

/** 触发后冷却的条件分支形态 */
export type CooldownEntry =
  | { mode: 'off' }
  | { mode: 'fixed'; seconds?: number }
  | { mode: 'sliding'; minSeconds?: number; maxSeconds?: number }

export interface Config {
  apps: AppConfigEntry[]
  rules: RuleEntry[]
  // 回复行为（开关与条件字段顶层平铺，条件字段在开关开启时由顶层条件 union 展示）
  parseElements: boolean
  quote: boolean
  minElapsedSeconds: number
  maxSegmentLength: number
  uploadFiles: boolean
  maxCount: number
  maxSizeMb: number
  uploadFilesForProactive: boolean
  // 运行参数
  requestTimeout: number
  historyLimit: number
  sendErrors: boolean
  debugLogging: boolean
  cooldown: CooldownEntry
}

const appTypeSchema = Schema.union([
  Schema.const('auto').description('自动探测'),
  Schema.const('chat').description('Chatbot'),
  Schema.const('agent-chat').description('Agent'),
  Schema.const('advanced-chat').description('Chatflow'),
  Schema.const('workflow').description('Workflow'),
  Schema.const('completion').description('文本生成')
])

/**
 * 存量 triggerType 改名迁移（schedule→cron、density→frequency）：
 * 旧值在服务端校验与表单回显时洗为新值，保存落盘即为新值。
 */
const renamedType = (name: string, legacy: string) =>
  Schema.union([Schema.const(name), Schema.transform(Schema.const(legacy), () => name)])

/** 条件分支：下拉选类型，仅显示所选类型的字段 */
const conditionSchema = Schema.union([
  Schema.object({
    type: Schema.const('keyword-prefix').required(),
    keywords: Schema.string().role('textarea').required().description('关键词，每行一个')
  }).default({ type: 'keyword-prefix', keywords: '' }).description('关键词开头'),
  Schema.object({
    type: Schema.const('keyword-contains').required(),
    keywords: Schema.string().role('textarea').required().description('关键词，每行一个')
  }).default({ type: 'keyword-contains', keywords: '' }).description('包含关键词'),
  Schema.object({
    type: Schema.const('at-bot').required()
  }).default({ type: 'at-bot' }).description('@ 机器人'),
  Schema.object({
    type: Schema.const('at-user').required(),
    userIds: Schema.string().role('textarea').required().description('用户 ID，每行一个')
  }).default({ type: 'at-user', userIds: '' }).description('@ 指定用户'),
  Schema.object({
    type: Schema.const('quote-bot').required()
  }).default({ type: 'quote-bot' }).description('引用机器人'),
  Schema.object({
    type: Schema.const('quote-user').required(),
    userIds: Schema.string().role('textarea').required().description('用户 ID，每行一个')
  }).default({ type: 'quote-user', userIds: '' }).description('引用指定用户'),
  Schema.object({
    type: Schema.const('any-message').required()
  }).default({ type: 'any-message' }).description('任意消息'),
  Schema.object({
    type: Schema.const('command').required(),
    command: Schema.string().required().description('指令名')
  }).default({ type: 'command', command: '' }).description('指令'),
  Schema.object({
    type: renamedType('cron', 'schedule').required(),
    cron: Schema.string().default('').description('Cron 表达式'),
    intervalMinutes: Schema.number().default(-1).min(-1).description('间隔分钟')
  }).default({ type: 'cron', cron: '', intervalMinutes: 0 }).description('定时'),
  Schema.object({
    type: renamedType('frequency', 'density').required(),
    densityCount: Schema.natural().default(5).description('条数阈值'),
    densityWindowSeconds: Schema.natural().default(60).description('窗口秒数')
  }).default({ type: 'frequency', densityCount: 5, densityWindowSeconds: 60 }).description('消息频率')
])

/**
 * 会话字段变量的下拉选项（与 types.SessionField 一一对应）。
 * 默认值是哨兵「无」：任何真实变量都不与默认值相等，避免表单运行时
 * 「值等于默认值即置 null」的机制吞掉真实选择。
 */
const sessionKeySchema = Schema.union([
  Schema.const('none').description('无'),
  Schema.const('userId').description('用户 ID'),
  Schema.const('botId').description('Bot ID'),
  Schema.const('botName').description('Bot 昵称'),
  Schema.const('guildId').description('群聊 ID'),
  Schema.const('channelId').description('频道 ID'),
  Schema.const('platform').description('平台'),
  Schema.const('messageId').description('消息 ID'),
  Schema.const('content').description('触发文本'),
  Schema.const('quoteContent').description('被引用内容'),
  Schema.const('quoteAuthorId').description('被引用作者'),
  Schema.const('username').description('用户名'),
  Schema.const('timestamp').description('触发时间'),
  Schema.const('isDirect').description('是否私聊')
])

/** 触发元信息变量的下拉选项（与 types.MetaField 一一对应；默认哨兵「无」） */
const metaKeySchema = Schema.union([
  Schema.const('none').description('无'),
  Schema.const('triggerType').description('触发类型'),
  Schema.const('ruleName').description('规则名'),
  Schema.const('triggerTime').description('触发时间')
])

/**
 * 变量映射分支：选来源后仅显示该来源的配置项（纯对象结构）。
 * 历史消息是独立分支，条数只在选中该分支时显示——值驱动的条件显示
 * 在表单运行时不可实现（intersect 结构两度实证丢值），分支选择是条件下唯一联动方式。
 */
const variableSchema = Schema.union([
  Schema.object({
    source: Schema.const('session').required(),
    field: Schema.string().required().description('字段名'),
    key: sessionKeySchema.default('none').description('变量'),
    fallback: Schema.string().default('').description('默认值')
  }).default({ source: 'session', field: '', key: 'none', fallback: '' }).description('会话字段'),
  Schema.object({
    source: Schema.const('history').required(),
    field: Schema.string().required().description('字段名'),
    limit: Schema.number().default(-1).min(-1).max(100).description('条数，0 用全局')
  }).default({ source: 'history', field: '', limit: 0 }).description('历史消息'),
  Schema.object({
    source: Schema.const('meta').required(),
    field: Schema.string().required().description('字段名'),
    key: metaKeySchema.default('none').description('变量')
  }).default({ source: 'meta', field: '', key: 'none' }).description('触发元信息'),
  Schema.object({
    source: Schema.const('command-args').required(),
    field: Schema.string().required().description('参数名')
  }).default({ source: 'command-args', field: '' }).description('指令参数'),
  Schema.object({
    source: Schema.const('constant').required(),
    field: Schema.string().required().description('字段名'),
    value: Schema.string().role('textarea').required().description('固定文本')
  }).default({ source: 'constant', field: '', value: '' }).description('常量文本'),
  Schema.object({
    source: Schema.const('json').required(),
    field: Schema.string().required().description('字段名'),
    template: Schema.string().role('textarea').required().description('JSON 对象')
  }).default({ source: 'json', field: '', template: '' }).description('JSON 对象')
])

/**
 * 0.1.7 开关的 union-tagged 对象形态迁移：布尔透传，对象按 mode 归并。
 * 不设 hidden：表单 union 对 transform 分支执行回调，旧对象在配置页打开时
 * 即洗值为布尔，下次保存落盘的就是布尔，无需手改配置文件。
 */
const legacySwitch = Schema.transform(
  Schema.any(),
  (value: any) => (typeof value === 'boolean' ? value : value?.mode !== 'off')
)

/**
 * 开关字段：boolean 分支必须带与外层一致的 default——表单把等于默认值的一侧
 * 折叠为 null，分支无 default 时开关落入三态中间态（无/开/关）；第二分支迁移旧对象。
 */
function switchSchema(defaultValue: boolean) {
  return Schema.union([Schema.boolean().default(defaultValue), legacySwitch]).default(defaultValue)
}

/**
 * 引用开关与耗时阈值成组（嵌套 intersect，multi-bot-controller 范式）：
 * 开关段在前、条件分支紧随其后，阈值渲染在开关正下方。
 * 判别不设 required：开关默认开与判别同向，required 会让 null/缺键
 * （表单「值等于默认值即置 null」机制与未保存键的常态）掉入空分支，开关开着字段却不显示。
 * 阈值默认 -1：规避「值等于默认值即置 null」的表单机制吞掉 0（-1 与 0 同为总是引用）。
 */
const quoteSwitchSchema = Schema.intersect([
  Schema.object({
    quote: switchSchema(true).description('引用触发消息')
  }),
  Schema.union([
    Schema.object({
      quote: Schema.const(true),
      minElapsedSeconds: Schema.number().min(-1).default(-1).description('回复耗时多少秒才引用，0 总是引用')
    }),
    Schema.object({})
  ])
])

/**
 * 上传开关与数量、大小上限成组（同引用组的嵌套结构）。
 * 判别 required 方向与 default 配合（null 须落向与 default 语义一致的分支）：
 * 开关默认关与判别反向，required 让 null/缺键掉入空分支＝关（与引用组方向相反）。
 * 上限默认 -1 规避 0 被表单默认值机制吞掉（-1 与 0 同为不限，仍受 Dify 各类型上限约束）。
 */
const uploadSwitchSchema = Schema.intersect([
  Schema.object({
    uploadFiles: switchSchema(false).description('上传消息中的文件')
  }),
  Schema.union([
    Schema.object({
      uploadFiles: Schema.const(true).required(),
      maxCount: Schema.number().min(-1).default(-1).description('数量上限，0 不限'),
      maxSizeMb: Schema.number().min(-1).default(-1).description('单文件大小上限 MB，0 不限'),
      uploadFilesForProactive: Schema.boolean().default(true).description('消息频率和定时触发是否上传文件')
    }),
    Schema.object({})
  ])
])

/**
 * 触发后冷却分支：全局一份，作用于所有规则。
 * 关键词/@/引用类条件在规则内共享冷却并合并触发消息；
 * 密度条件独立冷却（冷却期即积攒期，到期复查达标才触发）；定时不受冷却影响。
 */
const cooldownSchema = Schema.union([
  Schema.object({
    mode: Schema.const('off').required()
  }).default({ mode: 'off' }).description('关闭'),
  Schema.object({
    mode: Schema.const('fixed').required(),
    seconds: Schema.natural().default(30).min(1).description('冷却秒数')
  }).default({ mode: 'fixed', seconds: 30 }).description('固定窗口'),
  Schema.object({
    mode: Schema.const('sliding').required(),
    minSeconds: Schema.natural().default(30).min(1).description('最小冷却秒数'),
    maxSeconds: Schema.natural().default(120).min(1).description('最大冷却秒数')
  }).default({ mode: 'sliding', minSeconds: 30, maxSeconds: 120 }).description('滑动窗口')
])

/**
 * 上传消息文件：布尔开关驱动分支（开=可配数量与单文件大小上限，关=空分支），官方 union-tagged 写法。
 * 上限默认 -1 规避 0 被表单默认值机制吞掉（-1 与 0 同为不限，仍受 Dify 各类型上限约束）。
 */
export const Config: Schema<Config> = Schema.intersect([
  Schema.object({
    apps: Schema.array(
      Schema.object({
        name: Schema.string().required().description('应用 ID'),
        apiURL: Schema.string().required().role('link').description('API 地址'),
        apiKey: Schema.string().required().role('secret').description('App Key'),
        appType: appTypeSchema.default('auto').description('应用类型')
      })
    )
      .role('table')
      .default([])
      .description('应用列表')
  }).description('应用配置'),

  Schema.object({
    rules: Schema.array(
      Schema.object({
        name: Schema.string().required().description('规则名'),
        enabled: Schema.boolean().default(true).description('启用'),
        priority: Schema.number().default(-1).description('优先级，大者先匹配'),
          app: Schema.string().required().description('应用 ID'),
        conversationScope: Schema.union([
          Schema.const('per-guild').description('按群聊'),
          Schema.const('per-user').description('按用户'),
          Schema.const('per-channel').description('按频道'),
          Schema.const('global').description('全局')
        ])
          .default('per-guild')
          .description('会话粒度'),
        conditions: Schema.array(conditionSchema)
          .role('list')
          .default([])
          .description('触发条件，任一命中即触发'),
        scope: Schema.array(
          Schema.object({
            dimension: Schema.union([
              Schema.const('platform').description('平台'),
              Schema.const('selfId').description('Bot 账号'),
              Schema.const('guildId').description('群聊'),
              Schema.const('channelId').description('频道'),
              Schema.const('user').description('用户'),
              Schema.const('excludeUser').description('排除用户'),
              Schema.const('isDirect').description('会话类型，值为私聊或群聊')
            ])
              .required()
              .description('维度'),
            value: Schema.string().required().description('值')
          })
        )
          .role('table')
          .default([])
          .description('作用域'),
        variables: Schema.array(variableSchema)
          .role('list')
          .default([])
          .description('变量映射')
      })
    )
      .role('list')
      .default([])
      .description('触发规则')
  }).description('触发规则'),

  Schema.object({
    parseElements: Schema.boolean().default(false).description('解析回复中的消息元素'),
    maxSegmentLength: Schema.number().min(-1).default(-1).description('分段长度，0 不分段')
  }).description('回复行为'),

  quoteSwitchSchema,
  uploadSwitchSchema,

  Schema.object({
    requestTimeout: Schema.natural().role('ms').default(300000).description('请求超时'),
    historyLimit: Schema.natural().default(20).min(1).description('历史消息条数'),
    sendErrors: Schema.boolean().default(false).description('失败时提示错误'),
    debugLogging: Schema.boolean().default(false).description('输出错误调试日志'),
    cooldown: cooldownSchema.default({ mode: 'off' }).description('触发后冷却')
  }).description('运行参数')
]) as Schema<Config>

/* ================= schema → 内部模型 ================= */

const CONVERSATION_SCOPES: ConversationScope[] = ['per-user', 'per-guild', 'per-channel', 'global']

/** 多行文本 → 非空行数组 */
function splitLines(value: string | undefined): string[] {
  return (value ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

/** 条件分支 → 判别联合；缺必填参数的条件返回 null（丢弃） */
function toCondition(entry: ConditionEntry): TriggerCondition | null {
  switch (entry.type) {
    case 'keyword-prefix':
    case 'keyword-contains': {
      const keywords = splitLines(entry.keywords)
      return keywords.length ? { type: entry.type, keywords } : null
    }
    case 'at-user':
    case 'quote-user': {
      const userIds = splitLines(entry.userIds)
      return userIds.length ? { type: entry.type, userIds } : null
    }
    case 'at-bot':
    case 'quote-bot':
    case 'any-message':
      return { type: entry.type }
    case 'command': {
      const command = entry.command?.trim()
      if (!command) return null
      return { type: 'command', command }
    }
    case 'cron': {
      const cron = entry.cron?.trim()
      const intervalMinutes = Number(entry.intervalMinutes)
      if (!cron && !(intervalMinutes > 0)) return null
      return {
        type: 'cron',
        ...(cron ? { cron } : {}),
        ...(intervalMinutes > 0 ? { intervalMinutes } : {})
      }
    }
    case 'frequency':
      return {
        type: 'frequency',
        densityCount: Math.max(1, Number(entry.densityCount) || 1),
        densityWindowSeconds: Math.max(1, Number(entry.densityWindowSeconds) || 1)
      }
    default:
      return null
  }
}

/** 会话类型的值：私聊/群聊（兼容 true/false） */
function parseDirect(value: string): boolean | undefined {
  const normalized = value.trim()
  if (['私聊', 'true'].includes(normalized)) return true
  if (['群聊', 'false'].includes(normalized)) return false
  return undefined
}

/** 作用域表格行 → 内部 TriggerScope：按维度聚合；私聊/群聊同时出现视为不限 */
function toScope(rows: ScopeRow[]): TriggerScope {
  const buckets: Record<string, string[]> = {
    platform: [],
    selfId: [],
    guildId: [],
    channelId: [],
    user: [],
    excludeUser: []
  }
  let hasPrivate = false
  let hasGroup = false
  for (const row of rows ?? []) {
    const value = row.value?.trim()
    if (!value) continue
    if (row.dimension === 'isDirect') {
      const direct = parseDirect(value)
      if (direct === true) hasPrivate = true
      if (direct === false) hasGroup = true
      continue
    }
    buckets[row.dimension]?.push(value)
  }
  const prune = (values: string[]) => (values.length ? values : undefined)
  const isDirect = hasPrivate && !hasGroup ? true : hasGroup && !hasPrivate ? false : undefined
  return {
    platforms: prune(buckets.platform),
    selfIds: prune(buckets.selfId),
    guildIds: prune(buckets.guildId),
    channelIds: prune(buckets.channelId),
    users: prune(buckets.user),
    excludeUsers: prune(buckets.excludeUser),
    ...(isDirect === undefined ? {} : { isDirect })
  }
}

function toVariable(entry: VariableEntry): VariableBinding | null {
  if (entry.source === 'json') {
    // JSON 对象作为单一变量注入 inputs[field]（适配 Dify json_object 特性）；
    // 结构校验：占位符替换为占位文本后须为合法 JSON 对象
    const field = entry.field?.trim()
    const template = entry.template ?? ''
    if (!field || !template.trim()) return null
    try {
      const probe = JSON.parse(template.replace(JSON_PLACEHOLDER, '0'))
      if (typeof probe !== 'object' || probe === null || Array.isArray(probe)) return null
    } catch {
      return null
    }
    return { field, source: { type: 'json', template } }
  }
  const field = entry.field?.trim()
  if (!field) return null
  if (entry.source === 'constant') {
    // 空文本无意义，条目不生效；非空值原样保留（不 trim，保留多行原貌）
    if (!entry.value) return null
    return { field, source: { type: 'constant', value: entry.value } }
  }
  if (entry.source === 'meta') {
    // 哨兵「无」表示尚未选择变量，条目不生效
    if (entry.key === 'none') return null
    return { field, source: { type: 'meta', key: entry.key as MetaField } }
  }
  if (entry.source === 'history') {
    const limit = Number(entry.limit)
    return { field, source: { type: 'history', ...(limit > 0 ? { limit } : {}) } }
  }
  if (entry.source === 'command-args') {
    // 参数名即 Dify 侧接收指令参数的变量名
    return { field, source: { type: 'command-args' } }
  }
  // 「无」未选择；历史消息塞在会话字段下拉里的旧形态（≤0.1.2 与 intersect 试验期）不做兼容
  if (entry.key === 'none' || entry.key === 'history') return null
  // 默认值首尾空白不算内容：纯空格等同没填（布尔默认值靠「是否填写」判定）
  const fallback = entry.fallback?.trim()
  return {
    field,
    source: { type: 'session', key: entry.key as SessionField },
    ...(fallback ? { fallback } : {})
  }
}

/**
 * 上传消息文件配置（平铺开关，默认关闭：显式开启才上传）。数量与单文件大小
 * 0 与 -1 均为不限，大小仍与 Dify 各类型上限取较小值。
 * 消息频率与定时触发的子开关默认开启，显式关闭才不上传；表单把等于默认值的开关存成空值，缺键与 null 都算开启。
 */
export function resolveUploadConfig(config: Config): {
  enabled: boolean
  maxCount: number
  maxMb: number
  proactiveEnabled: boolean
} {
  if (config.uploadFiles !== true) return { enabled: false, maxCount: 0, maxMb: 0, proactiveEnabled: true }
  return {
    enabled: true,
    maxCount: Number(config.maxCount) || 0,
    maxMb: Number(config.maxSizeMb) || 0,
    proactiveEnabled: config.uploadFilesForProactive !== false
  }
}

/**
 * 引用触发消息配置（平铺开关，含 0.1.x quoteTrigger 透传迁移：
 * 旧布尔被保留且开关与阈值均未被改动时以旧布尔为准）。阈值 -1 与 0 同为总是引用。
 */
export function resolveQuoteConfig(config: Config): { enabled: boolean; minElapsedSeconds: number } {
  const threshold = Number(config.minElapsedSeconds) || 0
  const untouched = config.quote !== false && !(threshold > 0)
  const legacy = (config as any).quoteTrigger
  if (typeof legacy === 'boolean' && untouched) {
    return { enabled: legacy, minElapsedSeconds: 0 }
  }
  return { enabled: config.quote !== false, minElapsedSeconds: threshold }
}

/** 冷却分支 → 内部设置；off 或形态缺失返回 null（关闭），max 小于 min 时取 min 兜底（schema 表不了交叉约束） */
function toCooldown(entry: CooldownEntry | undefined): CooldownSetting | null {
  if (entry?.mode === 'fixed') {
    return { mode: 'fixed', ms: Number(entry.seconds) * 1000 }
  }
  if (entry?.mode === 'sliding') {
    const minSeconds = Number(entry.minSeconds)
    const maxSeconds = Number(entry.maxSeconds)
    return { mode: 'sliding', minMs: minSeconds * 1000, maxMs: Math.max(minSeconds, maxSeconds) * 1000 }
  }
  return null
}

/**
 * 配置规范化：应用表 + 按优先级降序的规则列表 + 冷却设置。
 * 坏条件/无名变量直接丢弃；引用不存在应用的规则保留但运行时会 warn 跳过。
 */
export function normalizeConfig(
  config: Config
): { apps: Map<string, AppConfigEntry>; rules: DifyRule[]; cooldown: CooldownSetting | null } {
  // schema 校验失败时 cordis 仍会以 null config 调用 apply，兜底为空配置
  config ??= {} as Config
  const apps = new Map<string, AppConfigEntry>()
  for (const app of config.apps ?? []) {
    if (app.name?.trim() && !apps.has(app.name)) apps.set(app.name, app)
  }

  const rules: DifyRule[] = []
  const seenNames = new Set<string>()
  for (const entry of config.rules ?? []) {
    if (!entry.name?.trim() || entry.enabled === false) continue
    // 重名规则会让冷却通道与到期回调错位到另一条规则，保首条弃其余
    const name = entry.name.trim()
    if (seenNames.has(name)) continue
    seenNames.add(name)
    // 条目可能为 null：表单缺陷时期保存的脏数据形态，跳过即可
    const conditions = (entry.conditions ?? [])
      .filter((condition): condition is ConditionEntry => condition != null)
      .map(toCondition)
      .filter((condition): condition is TriggerCondition => condition != null)
    const variables = (entry.variables ?? [])
      .filter((variable): variable is VariableEntry => variable != null)
      .map(toVariable)
      .filter((variable): variable is VariableBinding => variable != null)
    rules.push({
      name,
      enabled: true,
      priority: Number(entry.priority) || 0,
      app: entry.app?.trim() ?? '',
      conditions,
      scope: toScope(entry.scope ?? []),
      variables,
      conversationScope: CONVERSATION_SCOPES.includes(entry.conversationScope as ConversationScope)
        ? (entry.conversationScope as ConversationScope)
        : 'per-guild'
    })
  }
  rules.sort((a, b) => b.priority - a.priority)
  return { apps, rules, cooldown: toCooldown(config.cooldown) }
}
