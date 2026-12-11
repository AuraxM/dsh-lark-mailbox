# Lark Mailbox

**把 Lark / 飞书消息接入 DeepSeek Harness 的 Agent Mailbox。**

`@local/dsh-lark-mailbox` 是 Agent Mailbox 的 Lark 来源插件。它复用本机已登录的官方 `lark-cli`，以机器人实时事件或用户身份轮询获取新消息，按身份应用会话范围，再经过发送者、消息类型和速率过滤后，归一化为统一的 Mail 事件交给 Mailbox 核心投递。

插件不直接操作 Agent、不注入提示词、不保存凭证，也不需要把任何服务暴露到公网。

`MIT` · `Node.js ≥ 20` · `DeepSeek Harness Bundle`

## 目录

- [特性](#特性)
- [环境要求](#环境要求)
- [安装](#安装)
- [快速开始](#快速开始)
- [配置](#配置)
- [身份模式](#身份模式)
- [工作原理](#工作原理)
- [安全与隐私](#安全与隐私)
- [已知限制](#已知限制)
- [常见问题](#常见问题)
- [开发](#开发)
- [目录结构](#目录结构)
- [License](#license)

## 特性

- **两种身份，自动选择**：Bot 实时事件监听全部 Bot 会话；用户身份轮询已选会话；`auto` 优先 Bot，回退用户时按已选会话。
- **默认关闭，范围明确**：来源默认禁用；Bot 身份无需会话列表，用户/自动身份启用前必须至少选择一个会话。
- **发布前过滤**：会话（用户/自动身份）、发送者、消息类型、每分钟事件预算，全部在 `publish` 之前执行。
- **稳定去重**：以 Lark `message_id` 作为事件 ID，重复投递不会产生重复 Mail。
- **零第三方依赖**：只调用本机已有的 `lark-cli`，不安装、不升级、不修改 CLI Profile。
- **Settings 集成**：在 **Settings → Agent Mailbox → Lark 来源** 中图形化选择会话、查看授权状态。
- **隐私边界**：不读取或缓存 token，不把凭证写入日志、状态或 Mail attributes。

## 环境要求

| 依赖 | 要求 |
| --- | --- |
| Node.js | `>= 20` |
| DeepSeek Harness | 已安装并启用 `agent-mailbox` 核心插件 |
| lark-cli | 已安装并完成登录（`auth login`，user 和/或 bot 身份） |
| Lark 权限 | 机器人身份要求机器人已加入目标会话；用户身份要求账号可见目标会话 |

> 本包是 Host-only Cordis Bundle，Loader 行 ID 为 `lark-mailbox`，必需注入 `agentMailbox`。

## 安装

在 Harness 中安装本包：

```text
plugin_manager action=install_bundle target=<path-to-lark-mailbox>
```

包内已包含 `cordis.patch.yml`，安装后在当前 Profile 中启用。若 Settings 页面尚未出现，刷新页面或重载 Host 即可。首次使用时来源是关闭状态，按下一节完成配置即可。

## 快速开始

1. 打开 **Settings → Agent Mailbox → Lark 来源**。
2. 打开「启用此来源」。
3. 在「允许的 Lark 会话」中至少选择一个会话。
4. 身份模式保持默认的 `auto`，保存。
5. 让 Agent 用 `mailbox_subscribe` 订阅需要的范围，例如只订阅某个会话中的阻塞类消息。

保存后立即生效：旧 runner 会停止，新配置随即启动，无需重启 Host。

## 配置

配置分两层：安装时的静态参数写在 `cordis.patch.yml`，日常使用在 Settings 中修改。

### 静态参数

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `cliPath` | `lark-cli` | CLI 可执行文件或 PATH 名称；Windows 默认优先解析 `%APPDATA%` 下的 npm 安装 |
| `profile` | `""` | 可选，使用既有 CLI profile；插件不创建、不删除、不切换 profile |
| `sourceInstance` | `main` | Mailbox 实例名，决定 Settings 中的 source key |
| `maxEventBytes` | `1048576` | 单条 NDJSON 事件上限，超限丢弃并报告 degraded |
| `pollPageLimit` | `4` | 每个会话每轮最多翻页数（页大小固定 50） |
| `reconnectInitialMs` / `reconnectMaxMs` | `1000` / `30000` | 身份探测、断线与发布重试的指数退避区间 |
| `publishRetryMaxMs` | `30000` | 单次 retryable 发布的最大退避 |
| `processStopGraceMs` | `5000` | stdin EOF 后等待退出的时间，超时才发 SIGTERM；runner 停止等待也有由其派生的有界超时 |
| `cliTimeoutMs` | `30000` | dry-run、whoami、单页轮询等短命令超时 |

### 运行时配置

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `false` | 关闭时不启动监听，也不执行轮询 |
| `identityMode` | `auto` | `auto` / `bot` / `user`；显式 `bot` 实时监听 Bot 所在全部会话 |
| `conversationAllowlist` | `[]` | `user`/`auto` 启用时必填（至少一项），按 chat_id 在发布前过滤；显式 `bot` 忽略该列表并监听全部 Bot 会话 |
| `accountAllowlist` | `[]` | 可选，发送者 open_id 白名单；Settings 默认不展示。静态与运行时名单分层取交集，空运行时名单不会清空静态限制 |
| `messageTypeAllowlist` | `["text", "post"]` | 只接收选中的消息类型 |
| `maxEventsPerMinute` | `60` | 来源级每分钟事件预算，超出部分丢弃并标记 degraded |
| `maxTextBytes` | `32768` | 单条正文 UTF-8 字节上限，最高 `65536`；超出截断并标记 `lark.truncated`，旧版较大配置保存/加载时安全 clamp |
| `pollIntervalMs` | `15000` | 用户轮询间隔，仅 user 模式使用 |

配置按 revision 保存，冲突时不会覆盖他人的修改；写入只接受本机 Settings 发起的请求，Agent 工具没有修改来源配置的能力。

## 身份模式

| 模式 | 行为 | 限制 |
| --- | --- | --- |
| `bot` | 先做只读 dry-run 探测，再消费 `im.message.receive_v1` 实时事件；显式 Bot 身份监听其所在全部会话 | 只过滤本应用自己发出的消息，其他机器人的消息照常投递；只有本地高水位，没有 Lark 侧 ack；不覆盖 Bot 未加入的会话 |
| `user` | 用 `whoami` 取得自身 open_id，按间隔轮询已选会话的历史消息 | 始终是 `degraded`；按 `id_type=app_id/open_bot_id` 过滤应用回声，按 open_id 过滤本人，不误滤其他用户；只覆盖话题根消息；不回补停机期间的消息 |
| `auto` | 先探测 bot；Bot 可用时仍按已选会话过滤；bot 不可用且 user 已登录并配置了会话白名单时降级；user 失败后重探 bot | 两者都不可用时保持 degraded 并指数退避，不伪造实时能力；全量监听请显式选择 Bot |

## 工作原理

```text
lark-cli
  ├─ event consume（bot，NDJSON 实时事件）
  └─ chat-messages-list（user，按间隔轮询）
                    │
                    ▼
      归一化 + 白名单 + 类型/速率过滤
                    │
                    ▼
      source.publish(MailEnvelopeV1)
                    │
                    ▼
  Agent Mailbox 核心：Mail → Subscription 匹配 → Delivery
```

几个关键约定：

- `eventId` 使用 Lark `message_id`；CLI 的 `event_id` 只作为 `lark.deliveryEventId` 诊断属性，不参与去重。
- `accepted` / `duplicate` 在 Mail 与 Delivery 快照落盘后才返回，来源随后才推进游标；明确过滤、拒绝或限流丢弃的记录也会安全推进，避免每轮重扫已终结前缀。
- 轮询按 `create_time` 升序且起点包含当前游标，配合 message_id `seen` 保留同时间未处理记录；跨页 continuation 不会因游标推进而丢失同时间消息。`retryable` 或中止的记录不推进。
- `retryable` 用同一 `eventId` 退避重试；`rejected` 不做原样重试。
- 正文按 UTF-8 字节截断且不切断 code point，正文预算与直接归一化都不超过 65536 字节；附件只保留有界元数据，不传 Base64。
- 静态与运行时账号白名单作为两层限制分别执行（非空时等价于交集，空交集会全部拒绝），运行时默认值不会放宽静态权限；用户/自动身份的会话白名单在发布前按 AND 执行，Bot 身份监听全部 Bot 会话。
- 每个轮询会话独立建立 baseline 和恢复异常；单会话失败只降级该会话，不阻断其他会话，也不会让未确认 baseline 的会话发布 backlog。

## 安全与隐私

- **凭证**：只继承 `lark-cli` 的既有登录态和系统钥匙串；没有 secret 配置字段，不读取、不缓存 token，不调用登录/登出命令。
- **日志**：错误信息在写入状态前会脱敏 `app_secret`、`access_token`、`Authorization`、`Bearer` 等模式。
- **网络**：配置写入只接受 loopback 请求；插件不启动公网服务，也不接收 webhook 回调。
- **数据**：Mail 正文受 `maxTextBytes` 限制；不下载附件资源，只在允许范围内传递元数据。
- **默认值**：来源默认关闭；用户/自动身份未配置会话白名单时不允许启用，Bot 身份不需要会话列表。

## 已知限制

- **不承诺 exactly-once**：事件从 CLI stdout 到 Mailbox 持久化之间存在崩溃窗口，`message_id` 去重只能处理已再次到达的重复事件。
- **user 模式不是实时**：轮询有间隔，状态始终为 degraded；只保证话题根消息，不保证所有 thread reply；Host 重启后重新建立基线，不补抓停机期间的消息。
- **bot 模式只过滤自己**：`whoami --as bot` 只返回 `appId`，而实时事件里的 `sender_id` 是 open_id，因此启动时会用 `im +chat-list` + `im +chat-members-list` 把 `app_id` 映射成自身 open_id，只抑制本应用自己发出的消息，其他机器人（含其他 Agent）的消息照常进入邮箱。映射失败时不做任何 bot 过滤，并在来源详情里标注 `own bot open_id unresolved`——这也是唯一的回声风险窗口。
- **并存开销**：同一 Profile 中若还有其它 Lark 轮询插件，会重复请求历史接口并可能产生重复通知；本插件不会停用或修改它们。
- **第一版规模**：每个会话每轮翻页数、事件预算和正文长度都有上限，适合中小流量场景。

## 常见问题

**来源一直显示「降级运行」？**

user 模式本身就是降级形态；如果使用 `auto`，通常是 bot 不可用（未安装、未登录或机器人未进群），可以运行 `lark-cli auth status --json` 查看两种身份的可用性。

**保存时提示需要会话？**

启用来源前必须至少选择一个会话。可在「允许的 Lark 会话」中点击「选择会话」勾选。

**收不到新消息？**

依次检查：来源是否启用、身份模式（Bot 监听全部 Bot 会话；用户/自动按已选会话）、消息类型是否在允许列表、发送者是否被账号白名单过滤、是否触发了每分钟预算。

**会把历史消息一次性灌进来吗？**

不会。user 模式首次启动只建立最新基线；bot 模式从启动后开始消费。

## 开发

```bash
# 语法检查
node scripts/check.mjs

# 单元测试
node --test test/*.test.js

# manifest、patch、locale、SVG 与零依赖检查
node scripts/validate.mjs
```

当前状态：17 个 JavaScript 文件通过语法检查，65 个测试全部通过。

## 目录结构

```text
.
├── index.js              Host 入口：注册来源、Settings schema、认证动作
├── lib/
│   ├── cli.js            lark-cli 调用、dry-run、whoami、会话与历史分页
│   ├── normalize.js      两种事件归一化、自身消息过滤、白名单
│   ├── source.js         身份选择、过滤、publish 分支、退避与清理
│   ├── transports.js     bot NDJSON 与 user 轮询
│   ├── config.js         静态配置与运行时配置校验
│   ├── settings.js       Settings 字段、分组与认证面板 schema
│   └── util.js           时间、UTF-8、脱敏、abort 与有界集合
├── test/                 node:test 测试与 mock CLI/transport
├── scripts/              check / validate
├── locale/               中英文显示元数据
└── cordis.patch.yml      Loader 行
```

## License

MIT
