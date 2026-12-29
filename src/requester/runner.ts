import { Bot, Context, h, Universal } from 'koishi'
import { AppConfigEntry, Config, resolveQuoteConfig, resolveUploadConfig } from '../config'
import { DifyRule, FireContext, isMessageTrigger } from '../types'
import { MessageHistory } from '../history'
import { createDifyClient, DifyClient } from '../api/client'
import { extractFileCandidates, extractQuotedFileCandidates, uploadCandidates } from './files'
import {
  DifyApiError,
  DifyFilePayload,
  DifyInputFileObject,
  WorkflowBlockingResponse
} from '../api/types'
import { ConversationStore } from '../state/conversation'
import { resolveVariables } from './variables'
import { renderReply } from './render'
import { annotateDroppedPlaceholders } from '../utils/session-text'
import { errorDetail, errorMessage } from '../utils/errors'

/** 一次请求的产出（blocking 响应解析后的统一形态） */
interface DifyReply {
  text: string
  files: DifyFilePayload[]
}

/** 纯 @ / 纯引用等无文本触发使用的占位 query（Dify 要求非空） */
const FALLBACK_QUERY = '（本次触发无文本内容，请参考变量中的上下文）'

/**
 * 回复锚点的投递会话：只带频道、消息 ID 与时间，供适配器按回复发出——
 * 适配器在消息有效期内会带上回复凭据（QQ 官方私聊只有这样才能发给没加好友的人），过期自动退回主动消息。
 * 只用于投递，不参与变量取值。
 */
function anchorSessionOf(bot: Bot, fireCtx: FireContext): ReturnType<Bot['session']> {
  const { anchor } = fireCtx
  return bot.session({
    channel: {
      id: fireCtx.channelId,
      type: fireCtx.isDirect ? Universal.Channel.Type.DIRECT : Universal.Channel.Type.TEXT
    },
    guild: fireCtx.guildId ? { id: fireCtx.guildId } : undefined,
    user: { id: anchor.userId, name: anchor.username },
    message: { id: anchor.messageId },
    timestamp: anchor.timestamp
  })
}

/** workflow 被视为成功的状态 */
const SUCCESS_STATUSES = ['succeeded', 'partial-succeeded']

/** 探测失败或未指定类型时的回退路径（chat 端点对 chat 系全兼容） */
const FALLBACK_APP_TYPE = 'chat'

function isFileObject(value: any): value is { url: string; type?: string } {
  return typeof value === 'object' && value !== null && typeof value.url === 'string' && value.url !== ''
}

/** 从 workflow outputs 中收集文件对象（值或数组里的 {url, type} 形态） */
function collectOutputFiles(outputs: Record<string, any> | null | undefined, files: DifyFilePayload[]) {
  if (!outputs) return
  const visit = (value: any) => {
    if (Array.isArray(value)) {
      value.forEach(visit)
    } else if (isFileObject(value)) {
      files.push({ url: value.url, type: value.type })
    }
  }
  Object.values(outputs).forEach(visit)
}

/** 从 workflow outputs 提取文本：单值字符串直接用，否则拼接全部字符串值 */
function extractTextOutputs(outputs: Record<string, any> | null | undefined): string {
  if (!outputs) return ''
  const values = Object.values(outputs)
  if (values.length === 1 && typeof values[0] === 'string') return values[0]
  return values.filter((v): v is string => typeof v === 'string' && v.length > 0).join('\n')
}

/** workflow blocking 响应 → 统一回复形态（失败/中止状态抛 DifyApiError）；导出供冒烟测试直测 */
export function parseWorkflowResponse(response: WorkflowBlockingResponse): DifyReply {
  const data = response.data
  if (!data) throw new DifyApiError('workflow 响应缺少 data', 200)
  if (data.error) throw new DifyApiError(data.error, 200)
  if (data.status && !SUCCESS_STATUSES.includes(data.status)) {
    throw new DifyApiError(`workflow ${data.status}`, 200)
  }
  const files: DifyFilePayload[] = []
  collectOutputFiles(data.outputs, files)
  return { text: extractTextOutputs(data.outputs), files }
}

/** 一次调用的上下文产物 */
interface RequestContext {
  bindingKey: string
  difyUser: string
  inputs: Record<string, any>
  uploadedFiles: DifyInputFileObject[]
}

/** 变量里的图片标签与 query 对应同一批上传文件：给 inputs 中所有字符串值注记被丢弃的图片（嵌套对象与数组递归） */
function annotateDroppedInputs(inputs: Record<string, any>, dropped: string[]) {
  for (const key of Object.keys(inputs)) {
    const value = inputs[key]
    if (typeof value === 'string') inputs[key] = annotateDroppedPlaceholders(value, dropped)
    else if (value && typeof value === 'object') annotateDroppedInputs(value, dropped)
  }
}

export class RequestRunner {
  constructor(
    private ctx: Context,
    private config: Config,
    private conversationStore: ConversationStore,
    private history: MessageHistory,
    /** 配置的应用表（name → 凭据） */
    private apps: Map<string, AppConfigEntry>,
    /** 启动探测结果（name → Dify mode），由 index 在 ready 后填充 */
    private appTypes: Map<string, string>
  ) {}

  /** 启动期类型探测任务：auto 应用首次请求在探测完成前等待它（settle 即放行，失败仍回退 chat） */
  probeTask?: Promise<void>

  /** 应用类型：schema 显式指定优先，auto 时用探测结果（未探测到回退 chat） */
  private appTypeOf(app: AppConfigEntry): string {
    return app.appType !== 'auto' ? app.appType : this.appTypes.get(app.name) ?? FALLBACK_APP_TYPE
  }

  async run(fireCtx: FireContext): Promise<void> {
    const startedAt = Date.now()
    const { rule } = fireCtx
    const app = this.apps.get(rule.app)
    if (!app) {
      this.ctx.logger.warn('规则 %s 引用的应用 %s 未在配置中定义', rule.name, rule.app)
      return
    }
    const client = createDifyClient(this.ctx, app, this.config.requestTimeout)
    if (!client) return

    const requestCtx: RequestContext = {
      bindingKey: this.conversationStore.computeBindingKey(app.name, rule, fireCtx),
      difyUser: this.conversationStore.computeDifyUser(rule, fireCtx),
      inputs: resolveVariables(rule, fireCtx, this.history, this.ctx),
      uploadedFiles: []
    }

    await this.uploadTriggerFiles(fireCtx, client, requestCtx)

    let reply: DifyReply
    try {
      reply = await this.dispatch(app, client, fireCtx, requestCtx)
    } catch (error) {
      if (this.config.debugLogging) {
        this.ctx.logger.debug('规则 %s 请求失败详情：%s', rule.name, errorDetail(error))
      }
      this.ctx.logger.warn('规则 %s 请求失败：%s', rule.name, errorMessage(error))
      if (this.config.sendErrors && fireCtx.session) {
        await fireCtx.session
          .send(fireCtx.session.text('dify-ai.errors.request-failed', [errorMessage(error)]))
          .catch(() => {})
      }
      return
    }

    if (!reply.text && !reply.files.length) {
      this.ctx.logger.warn('规则 %s 的请求未返回任何内容', rule.name)
      return
    }

    const messages = renderReply({
      text: reply.text,
      files: reply.files,
      quoteMessageId: this.shouldQuoteReply(fireCtx, startedAt) ? fireCtx.session?.messageId : undefined,
      config: this.config
    })
    await this.deliver(fireCtx, messages)
  }

  /**
   * 文件上传管线：消息触发取会话元素候选（含音视频文件）与被引用消息的文件，
   * 窗口类触发（合并/密度/定时）经 fireCtx.imageUrls 补齐相关消息的图片；同 URL 重复由上传入口去重；
   * 被丢弃图片在 query 与变量的占位符上注明已丢弃，模型可感知缺图原因。
   * 消息频率与定时触发是否上传由子开关决定，关闭时与总开关关闭一致。
   * 注意：workflow 的「文件型输入变量」（inputs 内嵌文件对象）不在本管线范围内，
   * 顶层 files 已覆盖视觉模型组合输入的主场景。
   */
  private async uploadTriggerFiles(fireCtx: FireContext, client: DifyClient, requestCtx: RequestContext) {
    const upload = resolveUploadConfig(this.config)
    if (!upload.enabled) return
    if (!upload.proactiveEnabled && !isMessageTrigger(fireCtx.triggerType)) return
    const session = fireCtx.session
    // 被引用消息的文件排在触发消息自己的文件之后：数量上限先紧着用户自己发的
    const sessionCandidates = session ? extractFileCandidates(session) : []
    const quoteCandidates = session ? extractQuotedFileCandidates(session) : []
    const urlCandidates = (fireCtx.imageUrls ?? []).map((url) => ({ source: url, type: 'image' as const }))
    const { files, dropped } = await uploadCandidates(
      this.ctx,
      client,
      [...sessionCandidates, ...quoteCandidates, ...urlCandidates],
      requestCtx.difyUser,
      { maxCount: upload.maxCount, maxSizeMb: upload.maxMb }
    )
    requestCtx.uploadedFiles = files
    if (dropped.length) {
      fireCtx.queryText = annotateDroppedPlaceholders(fireCtx.queryText, dropped)
      annotateDroppedInputs(requestCtx.inputs, dropped)
    }
  }

  /** 引用判定：开关开启、回复耗时达到阈值、且由消息触发（定时与密度没有单一触发消息） */
  private shouldQuoteReply(fireCtx: FireContext, startedAt: number): boolean {
    const quote = resolveQuoteConfig(this.config)
    if (!quote.enabled) return false
    return (
      (Date.now() - startedAt) / 1000 >= quote.minElapsedSeconds && isMessageTrigger(fireCtx.triggerType)
    )
  }

  /** 按应用类型分流：workflow/completion 无会话，chat 系续接 conversation_id */
  private async dispatch(
    app: AppConfigEntry,
    client: DifyClient,
    fireCtx: FireContext,
    requestCtx: RequestContext
  ): Promise<DifyReply> {
    // auto 应用探测未完成时等一次探测（最多探测超时），避免窗口期走错端点被 Dify 400 拒绝
    if (app.appType === 'auto' && !this.appTypes.has(app.name) && this.probeTask) {
      await this.probeTask.catch(() => {})
    }
    const base = {
      inputs: requestCtx.inputs,
      response_mode: 'blocking' as const,
      user: requestCtx.difyUser,
      ...(requestCtx.uploadedFiles.length ? { files: requestCtx.uploadedFiles } : {})
    }
    const appType = this.appTypeOf(app)
    if (appType === 'workflow') {
      return parseWorkflowResponse(await client.runWorkflow(base))
    }
    if (appType === 'completion') {
      const response = await client.runCompletion(base)
      return { text: response.answer, files: [] }
    }
    // chat / agent-chat / advanced-chat，以及未探测类型的默认路径
    const conversationId = await this.conversationStore.getConversationId(requestCtx.bindingKey)
    const response = await client.runChat({
      ...base,
      query: fireCtx.queryText || FALLBACK_QUERY,
      // 空串表示新建会话
      conversation_id: conversationId ?? '',
      auto_generate_name: true
    })
    if (response.conversation_id && response.conversation_id !== conversationId) {
      await this.conversationStore
        .saveConversationId(requestCtx.bindingKey, response.conversation_id)
        .catch((error) => this.ctx.logger.warn('会话回写失败：%s', error))
    }
    return { text: response.answer, files: [] }
  }

  /** 逐条发送，单条失败仅告警不中断 */
  private async sendAll(messages: h[][], send: (message: h[]) => Promise<unknown>) {
    for (const message of messages) {
      await send(message).catch((error) => this.ctx.logger.warn(error))
    }
  }

  private async deliver(fireCtx: FireContext, messages: h[][]) {
    if (!messages.length) return
    if (fireCtx.session) {
      await this.sendAll(messages, (message) => fireCtx.session.send(message))
      return
    }
    // 主动发言（定时类与频率到期复查触发，无 session）：优先用触发凭据里的 bot 账号，离线才回退同平台任一 bot
    const bots = Object.values(this.ctx.bots)
    const bot =
      bots.find((b) => b.platform === fireCtx.platform && b.selfId === fireCtx.selfId) ??
      bots.find((b) => b.platform === fireCtx.platform)
    if (!bot) {
      this.ctx.logger.warn('平台 %s 上没有可用 bot，无法发送主动消息', fireCtx.platform)
      return
    }
    // 有回复锚点时带上锚点消息的会话发送（与会话发送同一调用，适配器据此按回复发出），没有锚点才是主动消息
    const anchor = fireCtx.anchor ? anchorSessionOf(bot, fireCtx) : undefined
    await this.sendAll(messages, (message) =>
      anchor
        ? bot.sendMessage(fireCtx.channelId, message, undefined, { session: anchor })
        : bot.sendMessage(fireCtx.channelId, message)
    )
  }
}
