# dify-ai 架构设计文档

> 一句话定位：**dify-ai 是一个 Koishi 插件，它把「群里/私聊里发生的事」翻译成对 Dify 应用的调用，再把 Dify 的回答送回聊天平台。** 全部配置都在 koishi 控制台的插件配置页（schema）里完成——应用凭据、触发规则、回复行为、运行参数——改完即生效，剩下的交给插件。

整个插件的心智模型是一条直线流水线（2026-10 瘦身后：无 WebUI、无 SSE 流式、无本地用量统计——统计交给用户在 Dify 侧自建）：

```
聊天平台消息 ──► 【触发器 Trigger】──► 【请求器 Requester】──► Dify 应用（blocking 请求）
                "这条消息该不该触发？"    "调哪个应用、带什么"            │
                     │                        │                        │ JSON 响应
                     ▼                        ▼                        ▼
                【状态机 State】◄─────── 会话绑定（两列表）◄────── 回复渲染 ──► 聊天平台
```

- **触发器**：盯住所有过路消息（以及定时器/消息密度），判断「哪条规则命中了」，产出触发上下文（谁、在哪、说了什么）。
- **状态机**：回答「这次触发接续哪个 Dify 会话」——按**应用**维度（而非规则）把 koishi 侧会话与 Dify conversation_id 绑定，只存一张两列表。
- **请求器**：组装 blocking 请求（变量、文件、会话 id）→ 解析 JSON 响应 → 按全局「回复行为」配置渲染并发回。

## 1. 目录地图

```
external/dify-ai/
├── src/
│   ├── index.ts                插件入口：装配子系统、启动类型探测、注册维护命令
│   ├── config.ts               全量配置（四组 schema）+ normalizeConfig（schema → 内部模型）
│   ├── types.ts                领域模型：触发条件判别联合、DifyRule、FireContext…
│   ├── history.ts              每频道内存消息缓冲（历史变量 + 密度统计的数据源）
│   ├── api/
│   │   ├── client.ts           DifyClient（blocking JSON + 文件上传）+ createDifyClient 工厂
│   │   └── types.ts            blocking 响应类型 + DifyApiError
│   ├── trigger/
│   │   ├── engine.ts           中间件入口：作用域→条件→优先级→触发
│   │   ├── conditions.ts       7 种消息条件的判定 + 作用域过滤（纯函数）
│   │   ├── scheduler.ts        定时表达式计时（不做错过补跑）与按频道的间隔计时
│   │   ├── pool.ts             频道消息池（密度与定时共用，取走即清空）
│   │   └── pool-events.ts      群事件采集清单（事件条目入池 + 撤回标注）
│   ├── state/
│   │   ├── tables.ts           唯一的表：dify_conversation（会话绑定）
│   │   └── conversation.ts     会话状态机：bindingKey/difyUser 编码、扫描式重置
│   ├── requester/
│   │   ├── runner.ts           请求执行核心：prepare → dispatch（blocking）→ 回复
│   │   ├── variables.ts        变量系统：session/meta/history → Dify inputs
│   │   ├── files.ts            文件上传管线：元素提取→三源归一→限流→上传
│   │   └── render.ts           回复渲染：分段/引用/元素解析（行为由 config 驱动）
│   ├── commands/misc.ts        dify.conv.reset 维护命令（authority 3）
│   ├── utils/                  keys（频道/群键）、session-text（文本提取）、errors
│   └── locales/                zh-CN / en-US 命令文案
└── docs/                       本文档与 Dify API 调研报告
```

依赖方向自上而下：`index/commands → trigger/requester/state → api → utils`，config.ts 是唯一的配置入口（schema 定义 + 内部模型规范化）。`types.ts` 是公共词汇表，不依赖任何业务模块。

## 2. 插件生命周期

`apply(ctx, config)`（`src/index.ts`）：

1. 注册 i18n → `defineTables(ctx)` 建唯一的会话绑定表
2. `normalizeConfig(config)` 把 schema 配置规范化为应用表 + 优先级降序的规则列表
3. 构造四个单例：`MessageHistory(config.historyLimit)` → `ConversationStore` → `RequestRunner` → `TriggerEngine`（规则注入）
4. `ctx.on('ready')` 后：先读**应用类型探测缓存**（dify_app_probe 表，重载后立即按正确类型分流），再 `engine.start()`（注册消息中间件、秒级调度 tick、监听 bot 发送事件记历史），然后**后台并发探测** appType=auto 的应用（GET /info，独立 10 秒超时，结果存内存 Map 并回写缓存表，成功失败均记日志，失败回退 chat 路径；显式配置类型的应用不探测，无 auto 应用时整体跳过）——探测不阻塞触发注册，重载窗口内消息照常处理；缓存未命中且探测未完成时，该应用的首次请求会等待探测完成（最多探测超时）再分流，不再回退错端点
5. 注册 `dify.conv.reset` 维护命令（authority 3）

**配置改动即插件重载**：cordis 监听到配置变化会整体重新 apply 插件（重新规范化、重新探测、消息池与调度状态短暂复位），无需任何热重载接口。

销毁依赖 cordis 上下文自动清理；内存态（历史缓冲、消息池）随实例消亡，应用类型探测结果持久化在 dify_app_probe 表（重载复用）。

## 3. 触发器：从消息到触发

### 3.1 触发类型（9 种，判别联合 `TriggerCondition`）

| 类型 | 判定 | 触发后的 query |
|---|---|---|
| keyword-prefix | 消息以任一关键词开头 | 该条消息的统一格式（§8） |
| keyword-contains | 消息包含任一关键词 | 该条消息的统一格式（§8） |
| at-bot | @ 了机器人（koishi atSelf 优先，元素级兜底） | 该条消息的统一格式（§8） |
| at-user | @ 了 userIds 中任一用户 | 该条消息的统一格式（§8） |
| quote-bot | 引用的消息作者是机器人 | 该条消息的统一格式（§8） |
| quote-user | 引用的作者在 userIds 内 | 该条消息的统一格式（§8） |
| any-message | 作用域内的任何消息；机器人发言、群事件与已被指令处理掉的消息不算 | 该条消息的统一格式（§8） |
| command | 发送指定指令（条件里的指令名注册为顶层 koishi 指令） | 指令名之后的原文（无参由占位串兜底）。全部参数作为字符串经「指令参数」变量传入（§8），其余变量映射按来源正常取值，不做按位置绑定；显式意图，不参与冷却但受规则作用域限制 |
| cron | 定时表达式到点，或间隔到点：该频道池内有未被即时回复的真人消息才触发，已回复的消息、机器人自己的发言、群事件不构成触发理由。定时表达式到点时逐频道检查，没有就等下一个时间点；间隔按频道计时，到点没有则待命，下一条未被即时回复的消息到达时立即触发（§3.3） | 池内该频道全部消息按统一格式逐行拼接（§8） |
| frequency | 池内时效窗口内未被回复的真人消息数达到阈值即触发 | 触发即取走该频道全部池内消息，按统一格式逐行拼接（§8） |

除这 9 种配置条件外，还有运行时合成的触发类型 **merged**：冷却到期后把冷却期内缓存的多条触发消息合并为一次触发（§3.4），query 为各条消息统一格式逐行拼接。

**主动发言的三条共同规则**（定时、间隔、消息频率触发）：

- **所针对的消息**：窗口内最后一条未被回复、且在规则作用域内的真人消息。`user_id` / `user_name` 取它的发送者，触发条件保证了它一定存在。
- **会话按频道绑定**：每个频道有一段独立的主动发言会话，和任何人的日常对话分开；按用户绑定的规则也是这样（§4）。私聊例外：按对方用户绑定，接着这个人的日常对话。
- **发送尽量按回复**：没有会话的触发把所针对的消息作为回复锚点，适配器在有效期内（QQ 官方为 5 分钟）按回复发出，过期退回主动消息（§7）。

除指令触发外，query 一律是统一消息格式（指令触发的 query 是指令名之后的原文）；原始信息通过 content 变量映射获取（§8）——消息类触发为**消息原貌**（keyword-prefix 剥掉开头触发词，@ 与图片标签保留），密度/定时触发为精简行（只留 id 与内容，见 §8）。纯 @ / 纯引用等无文本触发用占位串兜底。

规则内多个条件是**或**关系。配置页每条条件先在下拉里选类型、再填该类型对应的参数；加载时规范化为内部判别联合，缺参数的条件直接丢弃。

### 3.2 中间件判定顺序（`engine.handleMessage`）

```
消息到达
  ├─ 是其它 bot（含自己）→ 放行
  ├─ 无 channelId → 放行
  ├─ 记入历史缓冲 + 频道消息池  ← 对所有过路消息生效
  ├─ 密度冷却中的通道顺延滑动窗口（§3.4）
  ├─ 密度判定：冷却中的密度条件跳过，其余照常
  └─ 命令优先：next(callback)        ← 先让命令链消化
       └─ 命令未处理时：遍历规则（priority 降序，只含 enabled）
          ├─ 跳过无条件/未关联应用的规则
          ├─ 作用域过滤 matchScope
          └─ 逐条件 evaluateCondition，首个命中即返回
          命中 → 消息通道冷却中：缓存该消息并顺延（到期合并触发，§3.4）
              → 否则异步 fire（一条消息最多触发一条规则）
```

### 3.3 作用域（`TriggerScope`）

内部是六份名单（platforms/selfIds/guildIds/channelIds/users/excludeUsers，留空不限）加 isDirect 布尔；配置页是一张「维度 + 值」表格（维度含会话类型，见 §12），加载时按维度聚合成这六名单。guildId 匹配用 `guildId ?? channelId` 兜底；时间窗功能已于 2026-10 移除。

**密度与定时共用频道消息池**（`MessagePool`，trigger/pool.ts）：过路消息、bot 自己的回复与**群事件条目**全量记入所属频道，密度与定时谁先满足条件谁**取走并清空**该频道全池，另一方重新积累。**密度**只作触发依据：池内时效窗口（条数阈值 + 窗口秒数）内未被回复的真人消息达到阈值即触发，bot 行、事件条目、已回复的消息与时效外条目不计入判定但会随全池进入 query；**已被即时触发消费过的消息不再计数**（防一条消息「即时回复 + 推密度」双触发），条目保留并加 `replied` 属性注记——注记只出现在**后续**窗口请求（密度/定时/合并的渲染）里，即时触发本次请求的 query 不带。池按频道保留最近 1024 条防无限增长。

**定时是「有未回复消息才触发」**：触发依据和密度同一口径——池内有未被即时回复、且在规则作用域内的真人消息。已被回复的消息、机器人自己的发言、群事件、作用域外的消息都不构成触发理由，但会随全池进入 query。不这样限定的话，机器人自己的主动发言会被下一次定时再次当成「有消息」，没人说话也会反复触发。取走窗口时，把其中最后一条未回复的真人消息作为这次发言所针对的消息（发送者进 `user_id` / `user_name`，消息本身做回复锚点）。两种计时方式：

- **定时表达式**：调度器每秒检查，到点逐个频道检查，没有未回复消息的频道跳过，等下一个时间点；不做错过的补跑。规则里配置了定时表达式，间隔就不生效。
- **间隔**：只在规则有间隔条件、没有定时表达式时生效，多个间隔条件取最小的。每个频道各自计时：频道里有消息到达时开始计时，已在计时的不打断；到点有未回复消息就触发一次并重新计时；到点没有则进入待命，这个频道的下一条未被即时回复的消息到达时立即触发并重新计时。待命时到来的消息如果命中了关键词等即时条件，由命中的条件回复，间隔从这条消息起算。

**群事件条目**（trigger/pool-events.ts）：戳一戳、入群/退群（含邀请人与操作者）、禁言/解禁、管理员设置/取消、群名片修改、红包运气王、群荣誉以结构化事件行进入池（`<event type="poke" target="…"/>` 形态，见 §8），供密度与定时摘要当上下文——事件不推高密度、不构成定时触发的理由，也不带图；**消息撤回**不新建条目，而是给池内已有消息加 `deleted` 属性。事件仅在对应平台送达时产生（如戳一戳仅 OneBot 系有），跨平台差异交给 Koishi 事件层。新增事件在 pool-events.ts 的清单里追加一个分支即可。

### 3.4 触发后冷却（`TriggerCooldown`，trigger/cooldown.ts）

「运行参数」组的**触发后冷却**全局一份（关闭 / 固定窗口 / 滑动窗口），从**触发发起时刻**开始计时——请求耗时计入冷却时间内。冷却状态按「频道 × 规则 × 通道」记录在内存，重启与配置重载清空。定时触发不参与冷却；密度与消息类各有独立通道：

| 触发条件 | 冷却期内缓冲 | 滑动窗口顺延 | 到期行为 |
|---|---|---|---|
| 关键词 / @ / 引用 / 任意消息（规则内全部消息类条件**共享**一个消息通道） | 命中该规则任意消息条件的消息进合并缓冲 | 命中的消息顺延 | 缓冲非空则合并为一次触发（triggerType=merged，session 取首条，供投递与文件上传）并重新冷却；缓冲为空恢复常规 |
| 消息频率（每个 frequency 条件**独立**冷却通道） | 消息照常入池积攒，池不清空 | 该频道全部过路消息顺延 | 按该条件的阈值与窗口复查池：达标取走全池触发并重新冷却，未达标恢复常规判定 |

- **固定窗口**：截止 = 触发时刻 + 冷却秒数。
- **滑动窗口**：截止 = 触发时刻 + 最小冷却秒数，此后每次顺延事件把截止推到「事件时刻 + 最小冷却秒数」，但不超过「触发时刻 + 最大冷却秒数」——聊天持续就持续等待，上限兜底。
- 消息类共享一个通道的原因：各条件独立会让先触发条件的冷却被其余条件轻易绕开；共享缓冲才能把冷却期内所有触发消息合并为一条。
- 密度冷却就是积攒期：冷却期内不做密度判定（消息只入池），到期复查保证「达标才触发」，不足阈值时不强制发送。
- 合并缓冲与消息池独立：合并触发不清池，密度/定时取池也不清合并缓冲（两者上限均为 1024 条，超出丢最旧）。
- 请求失败（含应用未配置等 warn 直退路径）同样进入冷却，防连续触发风暴。
- 到期收走除每秒 tick 外，**消息到达时也会先同步收走本频道到期的冷却通道再判定**（含构造不出条目的纯引用消息；命令链延迟判定前再收一次）——消除「已到期但尚未被 tick 收走」间隙里新触发覆盖合并缓冲、密度通道被顺延复活的竞态；已到期的通道不会被顺延推回未来。

## 4. 状态机：会话怎么绑定

**绑定维度是应用而非规则**——指向同一应用、同一会话的多条规则共享同一段 Dify 对话（不同应用的会话不能混用，这正是应用标识参与编码的原因）。

**bindingKey** 编码规则：

```
base = {应用标识}:{platform}:{selfId}

per-user（群内按用户区分）→ base:user:{guildId}:{userId}   私聊 → base:private:{userId}
per-guild（默认）          → base:guild:{guildId ?? channelId}
per-channel               → base:channel:{channelId}
global                    → {应用标识}:global
```

| 片段 | 是什么 | 来源 |
|---|---|---|
| 应用标识 | 应用配置的「应用 ID」（name 字段，填 Dify 应用 ID） | runner 以 app.name 传入 |
| `platform` | 适配器平台标识（接 QQ 为 `onebot`） | session.platform |
| `selfId` | bot 自身账号（QQ 号）；定时触发为池内最近一条消息所属的 bot | session.selfId |
| guildId | 群号；私聊/无群概念平台回退 channelId（形如 `private:{QQ号}`） | session |

**difyUser**（Dify 侧终端用户标识）不再入库，运行时按 bindingKey 字段推导：

| 粒度 | difyUser |
|---|---|
| user | 群内 `koishi:{platform}:{guildId}:{userId}`；私聊 `koishi:{platform}:private:{userId}`（private 占位，不省略段） |
| guild | `koishi:{platform}:{guildId ?? channelId}` |
| channel | `koishi:{platform}:{channelId}` |
| global | `koishi` |

> user 一致性很重要：Dify 的会话续接、文件上传等操作都校验 user 字段，全链路必须同一值。私聊恒按 user 维处理。重置时（`resetWhere`）从 bindingKey 反解出应用标识（按配置应用表反查凭据）与 difyUser（调删除接口）；private 段是独立会话，不参与按群重置。

**主动发言的会话绑定**：群聊里定时、间隔、消息频率三种主动发言不带触发者，即使规则是 per-user，`{userId}` 也取 `{channelId}`，落成频道级键 `base:user:{guildId}:{channelId}`，所以每个群有一段独立的主动发言会话，和任何人的日常对话分开。私聊里频道就是对方本人，主动发言按所针对消息的发送者绑定，落成 `base:private:{userId}`，和这个人消息触发的会话是同一段，`dify.conv.reset` 在私聊里也就能一并重置。两种场景下 `user_id` / `user_name` 都传所针对消息的发送者。

## 5. Dify API 调用说明（blocking 单一模式）

全部请求带 `Authorization: Bearer {App Key}`；`response_mode` 固定 `'blocking'`，响应就是普通 JSON（SSE 流式已整体移除）。

### 5.1 端点与请求体

| 端点 | 应用类型 | 请求体 |
|---|---|---|
| POST `/chat-messages` | chat / agent-chat / advanced-chat（及未探测默认） | `inputs`、`query`（统一消息格式；无文本触发用占位串兜底）、`response_mode`、`user`、`conversation_id`（空串=新建，携带=续接）、`files?`、`auto_generate_name` |
| POST `/workflows/run` | workflow | `inputs`、`response_mode`、`user`、`files?` |
| POST `/completion-messages` | completion | `inputs`、`response_mode`、`user`、`files?` |
| POST `/files/upload` | — | FormData：`file`（Blob+文件名+mime）+ `user`；成功状态码 201 |
| GET `/info` | — | 无；探测应用类型 |
| GET `/parameters` | — | 无；输入表单定义 |
| DELETE `/conversations/{id}` | — | `{user}`；重置时尽力清理远端会话 |

### 5.1.1 完整请求体示例

`POST /chat-messages`（chat / agent-chat / advanced-chat）：

```json
{
  "inputs": {
    "content": "今天天气怎么样",
    "chat_history": "<msg id=\"Oz8xABC\" time=\"2026-10-04 12:00:05\" name=\"张三\" user=\"10086\">\n明天去哪玩\n</msg>"
  },
  "query": "<msg id=\"Oz8xABC\" time=\"2026-10-04 12:00:05\" name=\"张三\" user=\"10086\">\n问 今天天气怎么样\n</msg>",
  "response_mode": "blocking",
  "user": "koishi:onebot:g1:u9",
  "conversation_id": "9da1ec0f-0f4a-4b7e-8f2e-2c6d1a7b9e41",
  "files": [
    { "type": "image", "transfer_method": "local_file", "upload_file_id": "c2f7a3e0-5d1b-4f8e-9a2b-7c3d5e1f8a04" }
  ],
  "auto_generate_name": true
}
```

（conversation_id 传空串 `""` 表示新建会话；files 仅在消息含可上传文件且开启上传时出现。）

`POST /workflows/run`（workflow）：

```json
{
  "inputs": { "query": "总结这段对话", "chat_history": "……" },
  "response_mode": "blocking",
  "user": "koishi:onebot:g1:u9",
  "files": [
    { "type": "image", "transfer_method": "local_file", "upload_file_id": "c2f7a3e0-…" }
  ]
}
```

`POST /completion-messages`（文本生成）：

```json
{
  "inputs": { "query": "把这段聊天改写成日报", "chat_history": "……" },
  "response_mode": "blocking",
  "user": "koishi:onebot:g1:u9"
}
```

`POST /files/upload`（multipart，非 JSON；成功返回 201）：

| 字段 | 内容 |
|---|---|
| file | 文件 Blob（带文件名与 MIME 类型） |
| user | 终端用户标识，与会话请求的 user 一致 |

`DELETE /conversations/{conversation_id}`：

```json
{ "user": "koishi:onebot:g1:u9" }
```

### 5.2 响应体结构（逐字段）

**`/chat-messages`（blocking）**：

```json
{
  "event": "message",
  "task_id": "uuid",
  "id": "uuid",
  "message_id": "uuid",
  "conversation_id": "uuid",
  "mode": "chat",
  "answer": "完整回复文本",
  "metadata": {
    "usage": { "prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3,
                "total_price": "0.001", "currency": "USD", "latency": 1.2 },
    "retriever_resources": [ { "dataset_name": "...", "content": "...", "score": 0.9 } ]
  },
  "created_at": 1700000000
}
```

（★ 本插件消费 `answer` 与 `conversation_id`；`metadata.usage` 不再消费，统计在 Dify 侧自建。）

**`/workflows/run`（blocking）**——结果都在 `data` 内：

```json
{
  "workflow_run_id": "uuid",
  "task_id": "uuid",
  "data": {
    "id": "uuid",
    "workflow_id": "uuid",
    "status": "succeeded",
    "outputs": {
      "result": "工作流输出",
      "file": { "type": "image", "url": "https://..." }
    },
    "error": null,
    "elapsed_time": 1.5,
    "total_tokens": 100,
    "total_steps": 3,
    "created_at": 1700000000,
    "finished_at": 1700000001
  }
}
```

（★ `status`：succeeded/failed/stopped/partial-succeeded/paused；`outputs` 是工作流输出变量，文本与文件从这里取；`error` 失败原因。）

**`/completion-messages`（blocking）**：与 chat 同构但**没有 conversation_id**（文本生成应用无会话）：

```json
{
  "event": "message",
  "task_id": "uuid",
  "id": "uuid",
  "message_id": "uuid",
  "mode": "completion",
  "answer": "完整回复文本",
  "metadata": {
    "usage": { "prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3,
                "total_price": "0.001", "currency": "USD", "latency": 1.2 },
    "retriever_resources": [ { "dataset_name": "...", "content": "...", "score": 0.9 } ]
  },
  "created_at": 1700000000
}
```

**`/files/upload`（201）**：

```json
{
  "id": "uuid",                // ★ 文件唯一 ID，请求体 files 里用 upload_file_id 引用它
  "conversation_id": null,     // 关联会话 ID（可空）
  "name": "photo.png",         // 文件名
  "size": 102400,              // 文件大小（字节）
  "extension": "png",          // 扩展名（可空）
  "mime_type": "image/png",    // MIME 类型（可空）
  "created_by": "uuid",        // 上传者终端用户 ID（即请求里的 user，可空）
  "created_at": 1700000000,    // 上传时间戳（Unix 秒）
  "original_url": null,        // 原始 URL（可空）
  "preview_url": null,         // 预览 URL（可空）
  "source_url": "https://...", // 下载用签名 URL
  "file_key": null,            // 未使用，恒 null
  "reference": null,           // agent/tool 挂附件的内部引用，本端点恒 null
  "tenant_id": "uuid",         // 租户 ID（可空）
  "user_id": null              // 未使用，恒 null
}
```

（旧版 Dify 会包一层 `{data: {id}}`，客户端两种形态都兼容。）

**`/info`**：

```json
{
  "name": "我的应用",           // 应用名称
  "description": "……",        // 应用描述
  "tags": ["客服", "FAQ"],      // 应用标签
  "mode": "advanced-chat",     // ★ 应用类型，即启动探测的结果：
                               //   chat（Chatbot）/ agent-chat（Agent）/ advanced-chat（Chatflow）
                               //   / workflow（工作流）/ completion（文本生成）
  "author_name": "作者"        // 作者名
}
```

**错误体**（所有端点统一三字段）：

```json
{ "code": "not_chat_app", "message": "...", "status": 400 }
```

完整错误码表。先是全部端点通用项：

| 状态码 | code | 说明 |
|---|---|---|
| 401 | unauthorized | App Key 缺失或错误（官方 OpenAPI 规范未记录此项，实测存在） |

再按端点分组：

`POST /chat-messages`

| 状态码 | code | 说明 |
|---|---|---|
| 400 | app_unavailable | 应用不可用或未发布 |
| 400 | not_chat_app | 非 Chat 类应用调用了本端点 |
| 400 | provider_not_initialize | 模型供应商未配置 |
| 400 | provider_quota_exceeded | 模型配额不足 |
| 400 | model_currently_not_support | 当前模型不支持该调用 |
| 400 | completion_request_error | 补全请求失败 |
| 400 | bad_request | 草稿版本、workflow_id 格式错、Agent 应用用 blocking 等 |
| 400 | invalid_param | 参数错误 |
| 400 | agent_not_published | Agent 应用未发布 |
| 400 | conversation_completed | 会话已结束 |
| 403 | workflow_version_execution_not_allowed | 该工作流版本不允许执行 |
| 404 | not_found | 会话或 workflow_id 不存在 |
| 429 | too_many_requests / rate_limit_error | 限流 |
| 500 | internal_server_error | 服务端错误 |

`POST /workflows/run`

| 状态码 | code | 说明 |
|---|---|---|
| 400 | not_workflow_app | 非 Workflow 应用调用了本端点 |
| 400 | provider_not_initialize | 模型供应商未配置 |
| 400 | provider_quota_exceeded | 模型配额不足 |
| 400 | model_currently_not_support | 当前模型不支持该调用 |
| 400 | completion_request_error | 补全请求失败 |
| 400 | invalid_param | 参数错误 |
| 403 | trigger_workflow_service_mode_unavailable | 触发器启动的工作流不能经 API 运行 |
| 429 | too_many_requests / rate_limit_error | 限流 |
| 500 | internal_server_error | 服务端错误 |

`POST /completion-messages`

| 状态码 | code | 说明 |
|---|---|---|
| 400 | app_unavailable | 应用不可用或未发布 |
| 400 | provider_not_initialize | 模型供应商未配置 |
| 400 | provider_quota_exceeded | 模型配额不足 |
| 400 | model_currently_not_support | 当前模型不支持该调用 |
| 400 | completion_request_error | 补全请求失败 |
| 400 | invalid_param | 参数错误（如缺 user） |
| 429 | too_many_requests / rate_limit_error | 限流 |
| 500 | internal_server_error | 服务端错误 |

`POST /files/upload`（成功返回 201）

| 状态码 | code | 说明 |
|---|---|---|
| 400 | no_file_uploaded | 未上传文件 |
| 400 | too_many_files | 文件数超限 |
| 400 | filename_not_exists_error | 文件名缺失 |
| 400 | invalid_param | 文件名含 / 或 \ 等非法字符 |
| 400 | file_extension_blocked | 扩展名被禁 |
| 413 | file_too_large | 超过大小上限（message 为空串是已知怪癖，按 code 判断） |
| 415 | unsupported_file_type | 不支持的文件类型 |

`GET /info` 与 `GET /parameters`

| 状态码 | code | 说明 |
|---|---|---|
| 400 | app_unavailable | 应用不可用或未发布 |
| 400 | agent_not_published | Agent 应用未发布（仅 /parameters） |

### 5.3 响应消费（`runner.dispatch` + `parseWorkflowResponse`）

- **chat**：取 `answer` 为正文；`conversation_id` 与本地绑定不同则回写绑定表（首次即新建）。
- **workflow**：`data.error` 非空或 status 不在 succeeded/partial-succeeded → 抛 DifyApiError；否则从 `outputs` 提取文本（单字符串值直接用，否则拼接全部字符串值）与文件（递归收集 `{url,type}` 形态）。
- **completion**：取 `answer`。

## 6. 请求器：一次调用的路径

`RequestRunner.run(fireCtx)`：

1. 从配置应用表取凭据（规则引用的应用 ID 未定义时 warn 返回）→ `createDifyClient(ctx, app, config.requestTimeout)`
2. 计算 bindingKey / difyUser → `resolveVariables` 构造 inputs → `config.uploadFiles` 开启时跑文件上传管线，消息频率与定时触发另受 `uploadFilesForProactive` 控制（§7）
3. **dispatch**（按应用类型分流——schema 显式指定优先，auto 用启动探测结果；见 §5.3）；失败记日志，`sendErrors` 开启时向会话发错误提示
4. 空回复记 warn 返回；否则 `renderReply`（行为读全局 config）→ `deliver`

超时只有一道：请求级 `requestTimeout`（blocking 无流空闲概念）。

## 7. 回复行为（独立配置，使用哪些 koishi 服务）

回复行为在 koishi 插件配置的「回复行为」组里全局设定，不再按规则区分：

| 配置 | 用的 koishi 服务/机制 | 说明 |
|---|---|---|
| `parseElements` | `h.parse(text)` vs `h.text(text)` | 开启时回复文本按消息元素解析（可输出图片/At 等）；关闭时用 `h.text` 保证 LLM 输出里的尖括号按字面发送不被转义 |
| `quote` | `h.quote(messageId)` | **布尔开关**：开启后**回复耗时达到阈值秒数才引用**触发消息（`minElapsedSeconds` 条件字段，0 或 -1 总是引用），引用加在回复首段。**定时与密度触发不引用**（没有单一触发消息），与元素解析互不干扰 |
| `maxSegmentLength` | 多条消息逐条发送 | 超长回复按长度切成多段（单行超长硬切），每段独立成一条消息发出；0 或 -1 不分段 |
| `uploadFiles` | 消息元素 `session.elements` | **布尔开关，默认关闭**：开启后提取消息里的 img/audio/video/file 元素上传给 Dify（§9）；`maxCount` / `maxSizeMb` 条件字段，0 或 -1 均为不限（大小仍受 Dify 各类型上限约束）；被丢弃的图片在 query 的 `<img/>` 标签上追加 `dropped` 属性；`uploadFilesForProactive` 条件字段，默认开启：消息频率和定时触发是否上传文件，关闭后这两类触发不带文件 |

`quote` 的耗时从请求发起计到拿到响应（渲染前判定）， messageId 即触发消息的 `session.messageId`（OneBot 场景就是 message_id）；合并触发（merged）引用缓冲内首条消息。0.1.x 的布尔开关 `quoteTrigger` 在配置层透传保留时自动迁移（false → 关闭，true/缺省 → 开启且总是引用）。0.1.7 的对象形态（`quote`/`uploadFiles` 为 `{mode: on|off, ...}`）在 schema 层自动洗回布尔（`off` → 关，其余 → 开），对象内嵌的阈值/上限回落默认值。

**投递通道**（`deliver`）：

- **消息触发**：`session.send(elements)` —— koishi core 把元素渲染为平台消息段，adapter-onebot 发 `send_group_msg`/`send_private_msg`（详见 §10）
- **主动发言**（定时、间隔、消息频率到期复查触发，无 session，频道来自消息池记录）：优先用触发凭据里那个 `platform` / `selfId` 的 bot，离线才回退同平台任一 bot。有所针对的消息时带上它的会话发送，适配器在有效期内（QQ 官方为 5 分钟）带上回复凭据、按回复发出，过期自动退回主动消息；没有可依的消息时就是 `bot.sendMessage(channelId, elements)`

## 8. 变量系统（`resolveVariables`）

规则里每条变量映射是「Dify inputs 字段名 + 来源」，运行时把来源的值填进 `inputs[字段名]` 发给 Dify。配置时先选来源（会话字段 / 历史消息 / 触发元信息 / 指令参数 / 常量文本 / JSON 对象），只显示该来源的配置项；变量下拉默认「无」表示尚未选择，留存的「无」条目不生效。历史消息是独立分支，自带「条数」配置（0 用全局）。可用变量如下。

### 会话字段

| 变量 | 内容 |
|---|---|
| userId | 发送者用户 ID；主动发言（定时、间隔、消息频率触发）取所针对消息的发送者 |
| botId | 机器人自身账号 ID |
| botName | 机器人昵称（适配器登录信息，平台未提供时为账号 ID） |
| guildId | 群聊 ID，私聊或无群概念的平台为频道 ID |
| channelId | 频道 ID（私聊形如 private:12345） |
| platform | 平台标识，如 onebot |
| messageId | 触发消息的 ID；主动发言为空（回复锚点只用于发送，不进变量） |
| content | 触发文本：指令触发为指令名之后的原文，其余触发为**消息原貌**（satori 标签形态：@ 渲染为 `<at id name/>`、图片为 `<img src/>` 标签，@ 机器人自身与 @ 其他人都保留）；keyword-prefix 已剥掉开头触发词（图片/@ 开头的消息做前缀感知剥离，保留前缀标签与 @；剥离为空时回退原貌全文）；合并触发为各条原貌逐行拼接；定时与密度触发为池内消息的精简行拼接（`<msg id>内容</msg>`，不带时间与作者属性） |
| quoteContent | 被引用消息的引用段形态（`<quote time name user>内容</quote>`，与统一格式行同源，不带消息 ID；无引用或主动触发为空）。适配器给不出作者时省略 name 与 user，连内容也拿不到时是空引用段 |
| quoteAuthorId | 被引用消息的作者 ID（主动触发或适配器给不出作者时为空） |
| username | 发送者用户名，缺省回退 userId；主动发言取所针对消息的发送者 |
| timestamp | 触发时刻，ISO 8601 字符串 |
| isDirect | 是否私聊，true / false |

### 默认值

变量取不到值时可以用默认值代替，有两种写法：

- **会话字段映射的「默认值」**：每条会话字段映射都可以填，只作用于这一条映射。
- **JSON 对象模板里的竖线**：`{{username|群聊}}`，历史消息可以带条数 `{{history:12|暂无聊天记录}}`。

有值时一律用实际值。取不到值时，默认值按变量类型转换：

| 变量类型 | 取不到值指 | 默认值 |
|---|---|---|
| 字符串 | 空串 | 填写的文字原样采用 |
| 是否私聊 | 会话与触发信息都没有给出 | 填了为 true，没填为 false |
| 数字 | 未给出 | 数字保留，每个非数字字符换成 1；没填为 0 |

目前会话变量里没有数字类型，数字规则留作以后使用。默认值首尾空白不算内容；竖线默认值里不能有花括号，引号按 JSON 写成 `\"`。默认值只影响发给 Dify 的值，不影响会话绑定。

### 历史消息

独立来源分支，字段名 + 条数（0 用全局「历史消息条数」）。值 = 该频道最近聊天记录按下方统一消息格式逐行拼接；定时与密度触发的 content 变量同样是池内消息的统一格式拼接。

### 触发元信息

| 变量 | 内容 |
|---|---|
| triggerType | 触发类型：keyword-prefix / keyword-contains / at-bot / at-user / quote-bot / quote-user / merged（冷却合并触发）/ command / cron / frequency（0.1.12 起 schedule→cron、density→frequency，存量条件自动迁移） |
| ruleName | 命中的规则名 |
| triggerTime | 触发时刻，ISO 8601 字符串 |

### 指令参数

独立来源分支，只填**参数名**。值是指令名之后的全部内容，作为一个字符串注入 `inputs[参数名]`；参数名留空的条目不生效。

- 原有空格、换行、引号都保留，以 `-` 开头的内容不会丢
- 同一规则的其它变量映射照常生效，各按自己的来源取值，不会被参数覆盖
- 不带参数时为空串；规则被非指令条件触发时也是空串
- 引用回复时发指令，被引用的内容不在指令参数里，用「被引用内容」「被引用作者」变量取
- 同一规则可以配多条，参数名不同时值相同

指令触发的 `query` 与「触发文本」变量也是这份原文。指令消息本身不进历史记录与消息池，机器人的回复照常进。

规则配 `prompt` ← 指令参数、`uid` ← 用户 ID，用户发送 `draw 一只猫 水彩` 时：

```
inputs = { "prompt": "一只猫 水彩", "uid": "发送者用户 ID" }
```

### 常量文本

独立来源分支，字段名 + 固定文本（大号字符框，可多行）。值原样透传给 Dify（不裁剪空白），适合放系统提示词、角色设定等静态内容；文本为空的条目不生效。

### JSON 对象注入

独立来源分支，配置一个**字段名**与大号字符框里的 JSON 模板——整个 JSON 对象作为**单一变量**注入 `inputs[字段名]`（适配 Dify 的 json_object 输入特性，字段名即 Dify 侧该 object 变量的名字），规则如下：

- **结构**：顶层必须是对象（数组 / 标量条目在加载时丢弃，与 Dify 输入端对齐）；嵌套结构完全由用户自定义，插件不做任何语义约束。
- **静态值**：number / boolean / null / array / object 原样注入。
- **插值（类型保真）**：字符串值恰好是一个占位符（裸占位符，如 `"is_private": "{{isDirect}}"`）时替换为**原生 JSON 值**——`{{isDirect}}` 得布尔 `true` / `false`，字符串变量得原生字符串；占位符与其他文字混合（如 `"你好 {{username}}"`）时按字符串拼接，值中的引号 / 换行等会做转义，多行历史文本不会破坏结构。
- **可用变量与类型**：

| 占位符 | 类型 |
|---|---|
| `{{isDirect}}` | 布尔 |
| `{{userId}}` `{{botId}}` `{{guildId}}` `{{channelId}}` `{{platform}}` `{{messageId}}` `{{content}}` `{{quoteContent}}` `{{quoteAuthorId}}` `{{username}}` `{{timestamp}}` | 字符串 |
| `{{triggerType}}` `{{ruleName}}` `{{triggerTime}}` | 字符串 |
| `{{history}}` / `{{history:N}}` | 字符串（统一消息格式逐行文本，N 覆盖全局条数） |

未知变量名替换为空串（裸占位符场景得空字符串值）。取不到值时可以用竖线指定默认值，写法 `{{变量|默认值}}`，转换规则见上方「默认值」。
- **注入顺序**：JSON 条目先注入，单条映射后注入覆盖同名字段（对象被整体替换）。
- **失败路径**：加载时校验字段名非空与结构（占位符替换占位文本后解析，非法或顶层非对象丢弃条目）；运行时插值后解析失败该条目整体跳过。

示例（字段名 `payload`，Dify 侧建同名 json_object 变量接收）：

```json
{
  "bot_id": "{{botId}}",
  "user_id": "{{userId}}",
  "group_id": "{{guildId}}",
  "user_name": "{{username}}",
  "is_private": "{{isDirect}}",
  "history": "{{history:12}}",
  "trigger_reason": "{{triggerType}}",
  "quoted_message": "{{quoteContent}}",
  "user_query": "{{content}}"
}
```

### 历史消息（统一消息格式）

历史消息变量、各触发的 query（消息触发为该格式的单条形态）、定时摘要、密度触发全部按同一格式逐条拼接，采用 **satori 标签风格**（与 Koishi 消息元素同构，正文中的标签可被 `h.parse` 解析回元素）：

```
<msg id="Oz8xABC" time="2026-10-04 12:00:05" name="张三" user="10086">
<quote time="2026-10-04 11:58:40" name="李四" user="10010">有人吗</quote>你看这条 <img src="9f86d081"/> 怎么样
</msg>
<msg id="Oz9xDEF" time="2026-10-04 12:00:10" name="王五" user="10011">大家好
</msg>
<msg id="Oz7xGHI" time="2026-10-04 12:00:15" name="洛雪" user="bot1" role="bot">已收到
</msg>
<event time="2026-10-04 12:00:20" name="张三" user="10086" type="poke" target="bot1"/>
```

- 消息条目：开标签与闭标签各自独立成行，**正文（含换行）原样保留在中间**；属性序 `id`（缺消息 ID 省略）→ `time`（本地时区秒级）→ `name` → `user` → `role="bot"`（bot 自身发言）→ 裸布尔状态属性（`replied` 已回复 / `deleted` 已撤回）
- 引用段 `<quote time name user>内容</quote>` 作为正文前缀同行衔接，不展示消息 ID；适配器给不出作者时省略 name 与 user，连内容也拿不到时是空引用段
- 正文文本转义 `&` `<` `>`（属性值另转 `"`）；@ 元素渲染为 `<at id="…" name="…"/>`（缺 name 只留 id）：统一格式行（query、历史消息）、content 变量与精简行用的是同一份文本，@ 机器人自身与 @ 其他人都保留
- 图片元素渲染为 `<img src="URL摘要"/>`（URL 的 SHA-1 前 8 位十六进制，同 URL 同标识，无 URL 退回 `<img/>`）——query 与变量里的标签和随请求上传的文件按标识对应，被引用消息里的图片同样上传；本次上传中被丢弃的图片（数量截断 / 大小超限 / 下载或上传失败）标签追加 `dropped` 属性
- bot 自己的回复同样入记录（历史变量与消息池均含），name 为 bot 昵称（适配器登录信息，缺省回退 bot 账号）、身份靠 `role="bot"` 属性标注
- 群事件条目为自闭合 `<event time name user type …事件参数/>`：poke（target）、lucky-king、honor、admin-set / admin-unset、ban（duration）/ unban、nickname、join（invitedBy）、leave（operator，被移出时）
- 精简行（窗口触发的 content 变量）：`<msg id>内容</msg>` 只留 id 与消息原貌，不带时间与作者属性；事件条目与完整行一致
- 条数在历史消息分支里指定，0 用全局「历史消息条数」；缓冲容量为全局值 ×2（下限 64）
- 纯内存，重启清空

## 9. 文件上传管线（`uploadMessageFiles`）

元素提取（img/audio/video/file，按来源去重）→ **数量上限截断**（按消息元素顺序取前 N，0 不限）→ 三源归一（data: URL / http(s) 下载 / 本地路径读取）→ mime→Dify 类型（元素类型兜底）→ 大小限制 → FormData 上传 `/files/upload` → 以 `{type, transfer_method:'local_file', upload_file_id}` 注入请求体 `files`。单文件失败只记日志跳过。workflow 的「文件型输入变量」（inputs 内嵌）不在此管线范围。

文件类型与文件名的判定：data URL 取声明的类型，本地文件按扩展名，远程文件取响应的 `content-type`，响应头缺失或只是通用类型时按文件头判断——QQ 等平台的图片地址没有扩展名，不能靠地址猜类型。文件名在地址里的名字带扩展名且与类型一致时沿用，否则为 `dify_file.<扩展名>`。Dify 原样记录上传时的类型并传给模型，扩展名从文件名里取。

大小限制取两者较小值：用户配置的单文件大小上限 MB（0 不限）与 Dify 各类型上限（image 10MB / audio 50MB / video 100MB / 文档 15MB）。被丢弃的候选（截断 / 超限 / 失败，原因不区分）以来源 URL 记入丢弃集合，请求发起前把 query 与变量里对应的 `<img src/>` 标签追加 `dropped` 属性，模型可感知缺图原因。

上传候选覆盖范围：消息类触发取触发消息的全部元素（图片/音视频/文件），以及被引用消息的全部元素——不看作者，bot 自己发的图被引用时同样上传，排在触发消息自己的文件之后；合并、密度、定时触发取相关消息（缓冲或池内条目）的**真人消息全部图片**——bot 自己发的图不回传（标签仍在 query 可见）。条目入池时随行记录图片 URL 列表，与 `<img/>` 标签顺序一致；同 URL 候选（多条消息同图、会话元素与条目 URL 重叠、同 URL 双元素类型）在入口按来源 URL 去重（同一 URL 即同一文件），数量与大小限制作用于去重后的全集——主动触发建议配置数量上限，防长窗口大量图片串行上传拖慢请求。消息频率与定时触发是否上传由 `uploadFilesForProactive` 决定，默认上传；关闭后这两类触发不带文件，图片标签仍留在 query 里。

## 10. 消息链路：Koishi ↔ NapCat

> 链路中只有「本插件」一层的两件事属于 dify-ai；标注外部的部分由各自模块实现，本插件不接触 QQ 协议、不碰 WebSocket、不写 SQL。

| 层 | 模块 | 职责 |
|---|---|---|
| QQ 协议端 | NapCat（外部） | QQ NT 侧的 OneBot 11 实现，WS 收发真实 QQ 消息 |
| 协议适配 | koishi-plugin-adapter-onebot（外部） | 收向：OneBot 事件 → koishi Session；发向：bot API → `send_group_msg`/`send_private_msg` |
| 框架 | koishi core（外部） | Session、中间件链、元素系统、minato ORM |
| 业务 | dify-ai（本插件） | ① 中间件链里挂 `engine.handleMessage` 判定触发；② 回复时调 `session.send` / `bot.sendMessage` |

**收**：QQ 消息 → NapCat 推 OneBot 事件 → adapter-onebot 构造 Session（platform='onebot'、selfId=bot QQ、channelId=群号或 `private:{QQ号}`、guildId=群号、userId=发送者 QQ、elements、messageId）→ 中间件链 → 本插件 engine。

**发**：Dify JSON 响应 → `renderReply` 产元素（h.text/h.parse/h.quote/h.image）→ `session.send(elements)` 或 `bot.sendMessage(channelId, elements)` → koishi core 渲染为 OneBot 消息段 → adapter 发 `send_group_msg {group_id, message}` / `send_private_msg {user_id, message}` → NapCat 发出。

| OneBot 字段 | 内容来源 |
|---|---|
| `group_id` / `user_id` | 消息触发 ← session.channelId；定时摘要 ← 消息池记录的频道 |
| `message` 段数组 | renderReply 产出的元素逐段翻译；image 段 url ← Dify outputs 的文件 url |
| reply 段 | `quote` 开启时 `h.quote(quoteMessageId)`，quoteMessageId ← session.messageId |
| 发送身份 | 消息触发=收到消息的那个 bot；定时摘要=该平台任一在线 bot |

## 11. 数据库与表结构

**落库机制**（外部模块实现）：koishi core 的 minato ORM，本插件只 `ctx.model.extend()` 声明结构；宿主启用 `@koishijs/plugin-database-sqlite`，数据落 `data/koishi.db`（string(n)/char(n)→TEXT、timestamp→datetime）。

**全库只剩一张表**——应用与规则已全部搬进 koishi schema 配置，数据库仅承担「koishi 会话 ↔ Dify conversation_id」的运行时绑定持久化。

### dify_conversation —— 会话绑定（状态机持久层，仅两列）

| 字段 | 类型 | 说明 |
|---|---|---|
| bindingKey | string(255) PK | 见 §4 |
| difyConversationId | char(64) nullable | Dify 侧 conversation_id；workflow/completion 恒空 |

> difyUser 由 bindingKey 推导不入库；按频道重置通过全表读回 + 解析 bindingKey 完成（行数量级小）。dify_app / dify_rule / dify_usage 表已随全量 schema 化移除。

## 12. 配置项（全量在 koishi 插件配置页）

四组配置：应用配置 / 触发规则 / 回复行为 / 运行参数，改动保存即生效。

**触发条件是条件分支**：每条条件先在下拉里选类型，下方只显示该类型的配置项——关键词类填关键词（每行一个）、@/引用指定用户填用户 ID、定时填 Cron 表达式或间隔分钟、消息密度填条数阈值与窗口秒数、@ 机器人、引用机器人和任意消息无附加项。同一规则多条条件任一命中即触发。

**作用域是一张可增行的表格**：每行选一个维度（平台 / Bot 账号 / 群聊 / 频道 / 用户 / 排除用户 / 会话类型）再填一个值，同维度多行自动合并。会话类型维度的值填 私聊 或 群聊，也接受 true 和 false，true 是私聊，false 是群聊——只写一条即限定该类型，两条都写等于不限，不写不限。

| 分组 | 字段 |
|---|---|
| 应用配置 | 应用列表：应用 ID（name 字段，填 Dify 应用 ID）/ API 地址 / App Key / 应用类型（默认自动探测） |
| 触发规则 | 规则名 / 启用 / 优先级（大者先匹配）/ 应用 ID / 会话粒度 + 条件分支 + 作用域表格 + 变量映射 |
| 回复行为 | 解析回复中的消息元素 / 引用触发消息（布尔开关，开启时展示「回复耗时多少秒才引用」，0 或 -1 总是引用）/ 分段长度（0 或 -1 不分段）/ 上传消息中的文件（布尔开关，开启时展示「数量上限」「单文件大小上限 MB」与「消息频率和定时触发是否上传文件」，上限 0 或 -1 均为不限，子开关默认开启）——开关与条件字段均为顶层平铺 |
| 运行参数 | 请求超时（默认 300000ms）/ 历史消息条数（默认 20）/ 失败时提示错误 / 触发后冷却（条件分支：关闭，或固定窗口 + 冷却秒数，或滑动窗口 + 最小/最大冷却秒数，默认关闭） |

变量映射每条先选来源（会话字段 / 历史消息 / 触发元信息 / 指令参数 / 常量文本 / JSON 对象），只显示该来源的配置项；变量下拉默认「无」，会话字段分支可另填默认值，历史消息分支自带条数（0 表示用全局值），指令参数分支填参数名，常量文本分支自带大号文本框，JSON 对象分支填字段名与整个模板（作为单一变量注入，见 §8）。

koishi.yml 等价示例（配置页填写后生成同样的数据）：

```yaml
dify-ai:
  apps:
    - name: app-xxxxxxxx            # 应用 ID（Dify 控制台的应用 ID）
      apiURL: https://api.dify.ai/v1
      apiKey: app-xxxxxxxx
      appType: auto
  rules:
    - name: 群聊助手
      enabled: true
      priority: 10
      app: my-flow
      conversationScope: per-guild
      conditions:
        - type: keyword-prefix
          keywords: 问
      scope:
        - { dimension: platform, value: onebot }
        - { dimension: guildId, value: '123456' }
        - { dimension: isDirect, value: 群聊 }
      variables:
        - { source: session, field: content, key: content }
        - { source: history, field: chat_history, limit: 0 }
        - { source: meta, field: scene, key: triggerType }
        - { source: constant, field: persona, value: '你是一名群聊助手' }
    - name: 画图指令
      enabled: true
      priority: 0
      app: my-flow
      conversationScope: per-user
      conditions:
        - type: command
          command: draw
      variables:
        - { source: command-args, field: prompt }
        - { source: session, field: user_id, key: userId }
  parseElements: false
  quote: true
  minElapsedSeconds: 10
  maxSegmentLength: 0
  uploadFiles: true
  maxCount: 4
  maxSizeMb: 8
  requestTimeout: 300000
  historyLimit: 20
  sendErrors: false
  cooldown:
    mode: sliding
    minSeconds: 30
    maxSeconds: 120
```

**命令只剩一个**：`dify.conv.reset`（authority 3，重置当前频道的会话绑定：覆盖 guild / 群内 user / channel 段，私聊中执行时另覆盖 private 段；global 段跨频道，不随单频道重置）。

## 13. 已知设计取舍

- **配置即全部**：应用/规则/行为均在 koishi schema，配置改动触发插件整体重载（消息池、调度与冷却状态短暂复位）；数据库仅存会话绑定。
- **blocking 单一模式**：放弃流式逐字输出（换实现简单与稳定）；长任务受 requestTimeout 约束。
- **会话绑定维度是应用**：同一应用同一会话的规则共享 Dify 对话；需要隔离时应建不同应用或调整 conversationScope。
- **历史是内存态**：重启清空；密度与历史变量短暂退化。
- **冷却从触发发起时计时**：请求耗时计入冷却，不做「请求完成后才计时」的回传；请求失败同样冷却。密度到期复查达标才触发，不强制发送。
- **合并触发的文件只取首条消息**：合并缓冲按消息保存 session，文件上传管线只见首条；需要完整文件时应缩短冷却或关闭合并。
- **群聊的主动发言按频道绑定**：定时、间隔、消息频率触发是频道级事件（统计的是一个频道内的消息），会话落在频道级键上，按用户绑定的规则也不例外；私聊里频道就是对方本人，按对方用户绑定。
- **「已回复」只认本插件的规则**：定时与频率触发的依据是未被即时回复的真人消息，这里的已回复只包括 dify-ai 自己的规则回复过的；被别的插件回复过的消息仍算未回复。
- **回复锚点有有效期**：主动发言尽量以回复所针对消息的形式发出，但只有该消息还在有效期内才行（QQ 官方为 5 分钟）；固定时间点的定时触发所针对的消息多半已过期，仍是主动消息。
- **统计外移**：token/费用/调用次数在 Dify 控制台（应用日志/分析）查看，本地不再落 usage 表。
