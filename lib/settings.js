import { MAX_TEXT_BYTES, MESSAGE_TYPES, RUNTIME_DEFAULTS } from './config.js';

const T = (zh, en) => ({ zh, en });

/**
 * Presentation schema for the generic Agent Mailbox Settings page. It is
 * intentionally data-only: executable validators and actions are registered
 * separately with the Mailbox Host service.
 */
export const LARK_SETTINGS = Object.freeze({
  version: 1,
  titleI18n: T('Lark 来源', 'Lark source'),
  descriptionI18n: T(
    'Bot 身份监听机器人所在全部会话；用户/自动身份指定可进入 Agent Mailbox 的会话和消息类型。关闭时不会启动 lark-cli 监听。',
    'Bot identity listens to every conversation visible to the bot; user/auto identities choose conversations and message types. No lark-cli listener runs while disabled.',
  ),
  groups: [
    {
      id: 'access',
      titleI18n: T('接收范围', 'Intake scope'),
      descriptionI18n: T(
        'Bot 身份使用实时事件流监听全部 Bot 会话；用户和自动身份只接收已选会话，其他会话在发布前丢弃。',
        'Bot identity listens to all bot-visible conversations through the event stream. User and auto identities receive only selected conversations; all others are dropped before publishing.',
      ),
      fields: [
        {
          key: 'enabled',
          type: 'boolean',
          labelI18n: T('启用此来源', 'Enable this source'),
          hintI18n: T('关闭后停止实时监听和轮询。', 'Stops the real-time listener and polling when off.'),
          required: true,
        },
        {
          key: 'identityMode',
          type: 'select',
          labelI18n: T('监听身份', 'Listener identity'),
          hintI18n: T(
            'Bot 身份监听所在全部会话，实时事件流；用户身份按下方已选会话降级轮询；自动身份优先 Bot，但仍按已选会话过滤。',
            'Bot identity listens to every bot-visible conversation through real-time events; user identity polls selected conversations; auto prefers bot and still filters by the selected conversations.',
          ),
          options: [
            { value: 'auto', labelI18n: T('自动（Bot 优先，按已选会话）', 'Auto (bot first, selected conversations)') },
            { value: 'bot', labelI18n: T('Bot 身份（全部会话，实时）', 'Bot identity (all conversations, real time)') },
            { value: 'user', labelI18n: T('用户身份（已选会话，降级轮询）', 'User identity (selected conversations, degraded polling)') },
          ],
        },
        {
          key: 'conversationAllowlist',
          type: 'string-list',
          labelI18n: T('允许的 Lark 会话', 'Allowed Lark conversations'),
          hintI18n: T(
            '用户和自动身份至少选择一个会话；Bot 身份监听全部 Bot 会话，无需选择。',
            'User and auto identities require at least one conversation; bot identity listens to all bot-visible conversations without a list.',
          ),
          suggestionsAction: 'listChats',
          visibleWhen: { key: 'identityMode', in: ['user', 'auto'] },
          required: true,
        },
        {
          key: 'messageTypeAllowlist',
          type: 'multi-select',
          labelI18n: T('允许的消息类型', 'Allowed message types'),
          hintI18n: T(
            '默认只接收文本和富文本。取消全部类型会阻止保存。',
            'Text and rich text are enabled by default. An empty selection cannot be saved.',
          ),
          required: true,
          options: MESSAGE_TYPES.map((value) => ({
            value,
            labelI18n: T(value === 'post' ? '富文本 post' : value, value),
          })),
        },
      ],
    },
    {
      id: 'limits',
      titleI18n: T('流量与内容限制', 'Volume and content limits'),
      descriptionI18n: T(
        '这些限制由来源插件在发布前执行，用于避免消息洪峰、超长正文和无效轮询。',
        'The source enforces these limits before publishing to avoid floods, oversized text, and wasteful polling.',
      ),
      fields: [
        {
          key: 'maxEventsPerMinute',
          type: 'number',
          labelI18n: T('每分钟最多事件数', 'Maximum events per minute'),
          hintI18n: T('超过后丢弃本分钟剩余事件，并在来源状态中提示。', 'Excess events in the current minute are dropped with a degraded status.'),
          min: 1,
          max: 600,
          step: 1,
          required: true,
        },
        {
          key: 'maxTextBytes',
          type: 'number',
          labelI18n: T('单条正文上限（字节）', 'Maximum text bytes per message'),
          hintI18n: T('超出部分截断并标记 lark.truncated；最高 65536 字节，旧版较大配置会安全收紧。', 'Longer text is truncated and marked with lark.truncated; capped at 65536 bytes, with larger legacy values safely clamped.'),
          min: 256,
          max: MAX_TEXT_BYTES,
          step: 256,
          required: true,
        },
        {
          key: 'pollIntervalMs',
          type: 'number',
          labelI18n: T('用户轮询间隔（毫秒）', 'User polling interval (ms)'),
          hintI18n: T('仅用户身份降级轮询使用；机器人实时模式忽略。', 'Used only by degraded user polling; ignored by real-time bot mode.'),
          min: 1000,
          max: 3600000,
          step: 1000,
        },
      ],
    },
  ],
  auth: {
    action: 'authStatus',
    titleI18n: T('Lark 身份与授权', 'Lark identity and authorization'),
    hintI18n: T(
      '这里只读取本机 lark-cli 的既有登录态，不保存 token，也不执行登录/退出。需要重新登录时请在终端运行 lark-cli auth。',
      'This only reads the existing local lark-cli session. It stores no token and does not sign in or out. Run lark-cli auth in a terminal when re-authentication is needed.',
    ),
    refreshLabelI18n: T('检查授权状态', 'Check authorization'),
  },
});

export { RUNTIME_DEFAULTS };
