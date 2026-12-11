export const MAX_TEXT_BYTES = 65536;

const STATIC_DEFAULTS = Object.freeze({
  cliPath: 'lark-cli',
  profile: '',
  sourceInstance: 'main',
  maxEventBytes: 1048576,
  pollPageLimit: 4,
  reconnectInitialMs: 1000,
  reconnectMaxMs: 30000,
  publishRetryMaxMs: 30000,
  processStopGraceMs: 5000,
  cliTimeoutMs: 30000,
});

export const RUNTIME_DEFAULTS = Object.freeze({
  enabled: false,
  identityMode: 'auto',
  conversationAllowlist: Object.freeze([]),
  accountAllowlist: Object.freeze([]),
  messageTypeAllowlist: Object.freeze(['text', 'post']),
  maxEventsPerMinute: 60,
  maxTextBytes: 32768,
  pollIntervalMs: 15000,
});

const RUNTIME_KEYS = new Set(Object.keys(RUNTIME_DEFAULTS));
const MESSAGE_TYPES = Object.freeze([
  'text', 'post', 'image', 'file', 'audio', 'media', 'interactive',
  'share_chat', 'merge_forward', 'sticker', 'location', 'system',
]);

const DEFAULTS = Object.freeze({
  ...STATIC_DEFAULTS,
  ...RUNTIME_DEFAULTS,
});

const INTEGER_RULES = {
  maxTextBytes: [256, MAX_TEXT_BYTES],
  maxEventBytes: [1024, 4194304],
  pollIntervalMs: [1000, 3600000],
  pollPageLimit: [1, 20],
  reconnectInitialMs: [100, 60000],
  reconnectMaxMs: [100, 300000],
  publishRetryMaxMs: [100, 300000],
  processStopGraceMs: [100, 60000],
  cliTimeoutMs: [1000, 120000],
  maxEventsPerMinute: [1, 600],
};

function issue(issues, message, path) {
  issues.push({ message, path: path ? [path] : undefined });
}

function stringField(value, path, issues, { max = 256, pattern, allowEmpty = false } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && value.trim() === '') || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    issue(issues, `${path} must be a ${allowEmpty ? 'bounded' : 'non-empty bounded'} string without controls`, path);
    return;
  }
  if (value.trim() !== value) issue(issues, `${path} must not have surrounding whitespace`, path);
  if (pattern && value && !pattern.test(value)) issue(issues, `${path} has an invalid format`, path);
}

function stringList(value, path, issues, { maxEntries = 256, maxLength = 256 } = {}) {
  if (!Array.isArray(value) || value.length > maxEntries) {
    issue(issues, `${path} must be an array with at most ${maxEntries} entries`, path);
    return [];
  }
  const result = [];
  const seen = new Set();
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (typeof entry !== 'string' || entry.trim() === '' || entry.length > maxLength || entry.trim() !== entry || /[\u0000-\u001f\u007f]/u.test(entry)) {
      issue(issues, `${path}[${index}] must be a non-empty bounded string without controls`, path);
      continue;
    }
    if (seen.has(entry)) issue(issues, `${path} must not contain duplicate entries`, path);
    else {
      seen.add(entry);
      result.push(entry);
    }
  }
  return result;
}

function checkMessageTypes(value, path, issues) {
  const types = stringList(value, path, issues, { maxEntries: 32, maxLength: 64 });
  for (const item of types) {
    if (!MESSAGE_TYPES.includes(item) && !/^[a-z][a-z0-9_]{0,63}$/.test(item)) {
      issue(issues, `${path} contains an unsupported Lark message type: ${item}`, path);
    }
  }
  if (types.length === 0) issue(issues, `${path} must contain at least one message type`, path);
  return types;
}

export function checkRuntimeConfig(input) {
  const issues = [];
  if (input === undefined || input === null) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { issues: [{ message: 'source config must be an object' }] };
  }
  for (const key of Object.keys(input)) {
    if (!RUNTIME_KEYS.has(key)) issue(issues, `unknown runtime config field: ${key}`, key);
  }
  const value = { ...RUNTIME_DEFAULTS, ...input };
  if (Number.isInteger(value.maxTextBytes)) value.maxTextBytes = Math.min(value.maxTextBytes, MAX_TEXT_BYTES);
  if (typeof value.enabled !== 'boolean') issue(issues, 'enabled must be boolean', 'enabled');
  if (!['auto', 'user', 'bot'].includes(value.identityMode)) issue(issues, 'identityMode must be auto, user, or bot', 'identityMode');
  value.conversationAllowlist = stringList(value.conversationAllowlist, 'conversationAllowlist', issues, { maxEntries: 100, maxLength: 256 });
  value.accountAllowlist = stringList(value.accountAllowlist, 'accountAllowlist', issues, { maxEntries: 100, maxLength: 256 });
  value.messageTypeAllowlist = checkMessageTypes(value.messageTypeAllowlist, 'messageTypeAllowlist', issues);
  for (const key of ['maxEventsPerMinute', 'maxTextBytes', 'pollIntervalMs']) {
    const [minimum, maximum] = INTEGER_RULES[key];
    if (!Number.isInteger(value[key]) || value[key] < minimum || value[key] > maximum) {
      issue(issues, `${key} must be an integer from ${minimum} to ${maximum}`, key);
    }
  }
  if (value.enabled && value.identityMode !== 'bot' && value.conversationAllowlist.length === 0) {
    issue(issues, 'enabled user/auto sources require at least one conversation in conversationAllowlist; the bot identity listens to all bot-visible conversations', 'conversationAllowlist');
  }
  if (issues.length) return { issues };
  return {
    value: {
      enabled: value.enabled,
      identityMode: value.identityMode,
      conversationAllowlist: value.conversationAllowlist,
      accountAllowlist: value.accountAllowlist,
      messageTypeAllowlist: value.messageTypeAllowlist,
      maxEventsPerMinute: value.maxEventsPerMinute,
      maxTextBytes: value.maxTextBytes,
      pollIntervalMs: value.pollIntervalMs,
    },
  };
}

export function validateRuntimeConfig(input) {
  const result = checkRuntimeConfig(input);
  if (result.issues) {
    const error = new TypeError('invalid lark-mailbox source config:\n' + result.issues.map((entry) => ` - ${entry.message}`).join('\n'));
    error.issues = result.issues;
    throw error;
  }
  return result.value;
}

/** Static Loader config, merged with runtime source settings for an actual transport. */
export function checkConfig(input) {
  const issues = [];
  if (input === undefined || input === null) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { issues: [{ message: 'config must be an object' }] };
  }
  const allowed = new Set(Object.keys(DEFAULTS));
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) issue(issues, `unknown config field: ${key}`, key);
  }
  const value = { ...DEFAULTS, ...input };
  if (Number.isInteger(value.maxTextBytes)) value.maxTextBytes = Math.min(value.maxTextBytes, MAX_TEXT_BYTES);
  stringField(value.cliPath, 'cliPath', issues, { max: 4096 });
  stringField(value.profile, 'profile', issues, { allowEmpty: true, pattern: /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/ });
  if (typeof value.enabled !== 'boolean') issue(issues, 'enabled must be boolean', 'enabled');
  if (!['auto', 'user', 'bot'].includes(value.identityMode)) issue(issues, 'identityMode must be auto, user, or bot', 'identityMode');
  stringField(value.sourceInstance, 'sourceInstance', issues, { pattern: /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/ });
  value.accountAllowlist = stringList(value.accountAllowlist, 'accountAllowlist', issues);
  value.conversationAllowlist = stringList(value.conversationAllowlist, 'conversationAllowlist', issues);
  value.messageTypeAllowlist = checkMessageTypes(value.messageTypeAllowlist, 'messageTypeAllowlist', issues);
  for (const [key, [minimum, maximum]] of Object.entries(INTEGER_RULES)) {
    if (!Number.isInteger(value[key]) || value[key] < minimum || value[key] > maximum) {
      issue(issues, `${key} must be an integer from ${minimum} to ${maximum}`, key);
    }
  }
  if (Number.isInteger(value.maxTextBytes) && Number.isInteger(value.maxEventBytes) && value.maxEventBytes < value.maxTextBytes) {
    issue(issues, 'maxEventBytes must be at least maxTextBytes', 'maxEventBytes');
  }
  if (Number.isInteger(value.reconnectInitialMs) && Number.isInteger(value.reconnectMaxMs) && value.reconnectMaxMs < value.reconnectInitialMs) {
    issue(issues, 'reconnectMaxMs must be at least reconnectInitialMs', 'reconnectMaxMs');
  }
  if (value.enabled && value.identityMode !== 'bot' && value.conversationAllowlist.length === 0) {
    issue(issues, 'enabled user/auto sources require at least one conversation in conversationAllowlist; the bot identity listens to all bot-visible conversations', 'conversationAllowlist');
  }
  if (issues.length) return { issues };
  return { value };
}

export function validateConfig(input) {
  const result = checkConfig(input);
  if (result.issues) {
    const error = new TypeError('invalid lark-mailbox config:\n' + result.issues.map((entry) => ` - ${entry.message}`).join('\n'));
    error.issues = result.issues;
    throw error;
  }
  return result.value;
}

/** Standard Schema consumed directly by Cordis; no runtime schema dependency. */
export const Config = Object.freeze({
  '~standard': Object.freeze({
    version: 1,
    vendor: '@local/dsh-lark-mailbox',
    validate: checkConfig,
  }),
});

export { DEFAULTS, STATIC_DEFAULTS, MESSAGE_TYPES };
