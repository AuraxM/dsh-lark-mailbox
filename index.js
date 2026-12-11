import { Config, RUNTIME_DEFAULTS, validateConfig, validateRuntimeConfig } from './lib/config.js';
import { LarkCli } from './lib/cli.js';
import { LARK_SETTINGS } from './lib/settings.js';
import { IdentitySelector, LarkMailboxRunner } from './lib/source.js';
import { BotEventTransport, UserPollingTransport } from './lib/transports.js';
import { bounded, safeError } from './lib/util.js';

export { Config };
export const inject = ['agentMailbox'];
export const name = 'lark-mailbox';

const SOURCE_DEFINITION = Object.freeze({
  sourceId: 'lark',
  displayName: 'Lark',
  kinds: ['message.received'],
  filterFields: ['sourceId', 'sourceInstance', 'kinds', 'conversationIds', 'textContainsAny', 'textContainsAll'],
  capabilities: { reply: false, threadContext: false },
});

function mask(value) {
  const raw = String(value || '');
  if (raw.length <= 8) return raw ? `${raw.slice(0, 2)}...` : '';
  return `${raw.slice(0, 4)}...${raw.slice(-4)}`;
}

function identityLabel(identity) {
  return identity === 'user'
    ? { zh: '用户身份', en: 'User identity' }
    : { zh: '机器人身份', en: 'Bot identity' };
}

function registerSource(ctx, instance, actions, validateSubscription) {
  return ctx.agentMailbox.registerSource({
    ...SOURCE_DEFINITION,
    instance,
    ...(actions === undefined ? {} : {
      settings: LARK_SETTINGS,
      defaultConfig: RUNTIME_DEFAULTS,
      validateConfig: validateRuntimeConfig,
      validateSubscription,
      actions,
    }),
  });
}

export function createRunner(ctx, config, options = {}) {
  config = validateConfig(config);
  const cli = options.cli || new LarkCli({ ...config, env: options.env });
  const selector = options.selector || new IdentitySelector(cli, config);
  const transportFactory = options.transportFactory || ((selection) => selection.identity === 'bot'
    ? new BotEventTransport(cli, { ...config, selfOpenId: selection.selfOpenId, selfAppId: selection.selfAppId })
    : new UserPollingTransport(cli, { ...config, selfOpenId: selection.selfOpenId }));
  const source = options.source || registerSource(ctx, config.sourceInstance);
  const runner = new LarkMailboxRunner({
    source,
    config,
    selector,
    transportFactory,
    sleep: options.sleep,
    now: options.now,
    accountAllowlists: options.accountAllowlists,
    stopTimeoutMs: options.stopTimeoutMs,
  });
  return { runner, source, cli };
}

function buildActions(staticConfig, getRuntimeConfig, options) {
  const cliFor = () => options.createCli
    ? options.createCli({ ...staticConfig, ...getRuntimeConfig(), env: options.env })
    : new LarkCli({ ...staticConfig, ...getRuntimeConfig(), env: options.env });
  return {
    async authStatus() {
      const cli = cliFor();
      const identities = [];
      for (const identity of ['user', 'bot']) {
        try {
          const info = await cli.whoami(identity);
          identities.push({
            id: identity,
            label: identityLabel(identity),
            available: true,
            status: info.tokenStatus || 'ready',
            account: info.displayName || mask(info.selfOpenId),
            detail: info.detail,
          });
        } catch (error) {
          identities.push({
            id: identity,
            label: identityLabel(identity),
            available: false,
            status: 'unavailable',
            account: '',
            detail: safeError(error),
          });
        }
      }
      return {
        identities,
        checkedAt: new Date().toISOString(),
        profile: staticConfig.profile || 'default',
      };
    },
    async listChats(input = {}) {
      const cli = cliFor();
      const page = await cli.listChats({
        query: bounded(input.query || '', 64),
        pageToken: bounded(input.pageToken || '', 512),
        pageSize: 100,
      });
      return {
        items: page.chats.map((chat) => ({
          value: chat.chatId,
          label: chat.name || '',
          description: chat.description || '',
        })),
        hasMore: page.hasMore,
        nextToken: page.nextToken,
      };
    },
  };
}

export async function apply(ctx, rawConfig, options = {}) {
  const staticConfig = validateConfig(rawConfig);
  let currentRuntimeConfig = validateRuntimeConfig(RUNTIME_DEFAULTS);
  let source;
  let activeRunner = null;
  let disposed = false;
  let configChain = Promise.resolve();
  const actions = buildActions(staticConfig, () => currentRuntimeConfig, options);
  function validateSubscription(match) {
    if (currentRuntimeConfig.identityMode === 'bot') return;
    const requested = Array.isArray(match.conversationIds) ? match.conversationIds : [];
    if (requested.length === 0) return;
    const allowed = new Set(currentRuntimeConfig.conversationAllowlist || []);
    if (requested.some((id) => !allowed.has(id))) {
      throw new Error('The requested conversation is outside the Lark source scope. Add it in Settings -> Agent Mailbox -> 允许的 Lark 会话, or subscribe to the source\'s already configured scope.');
    }
  }
  source = registerSource(ctx, staticConfig.sourceInstance, actions, validateSubscription);

  async function stopRunner() {
    const runner = activeRunner;
    activeRunner = null;
    if (runner) await runner.stop();
  }

  async function applyRuntimeConfig(input) {
    currentRuntimeConfig = validateRuntimeConfig(input);
    await stopRunner();
    if (disposed) return;
    if (!currentRuntimeConfig.enabled) {
      try {
        source.setStatus({ state: 'disconnected', detail: 'disabled in Mailbox Settings' });
      } catch {
        // Source disposed during teardown.
      }
      return;
    }
    const merged = validateConfig({ ...staticConfig, ...currentRuntimeConfig });
    const built = createRunner(ctx, merged, {
      ...options,
      source,
      accountAllowlists: [staticConfig.accountAllowlist, currentRuntimeConfig.accountAllowlist],
    });
    activeRunner = built.runner;
    try {
      source.setStatus({ state: 'degraded', detail: 'starting with saved Mailbox Settings' });
      built.runner.start();
    } catch (error) {
      activeRunner = null;
      try {
        source.setStatus({ state: 'error', detail: `listener failed to start: ${safeError(error)}` });
      } catch {
        // Source disposed during teardown.
      }
      throw error;
    }
  }

  // Put initial activation on the same chain before subscribing. Some source
  // implementations deliver the newest saved revision synchronously from
  // onConfigChange; it must never overlap the initial runner construction.
  const initialWork = Promise.resolve().then(() => applyRuntimeConfig(source.getConfig()));
  configChain = initialWork.catch(() => {});
  const offConfig = source.onConfigChange((next) => {
    const work = configChain.then(() => applyRuntimeConfig(next));
    configChain = work.catch(() => {});
    return work;
  });
  ctx.effect(() => async () => {
    disposed = true;
    try {
      offConfig();
      await configChain;
    } finally {
      try {
        await stopRunner();
      } finally {
        source.dispose();
      }
    }
  }, 'lark-mailbox teardown');
  await initialWork;
  await configChain;
}
