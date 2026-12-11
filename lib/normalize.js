import { MAX_TEXT_BYTES } from './config.js';
import { bounded, isoWithOffset, messageTime, text, truncateUtf8 } from './util.js';

function requiredId(value, name) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > 512) {
    throw new Error(`Lark message is missing ${name}`);
  }
  return value;
}

function messageContent(raw) {
  if (typeof raw.content === 'string') return raw.content;
  if (raw.content && typeof raw.content === 'object') return JSON.stringify(raw.content);
  if (typeof raw.body?.content === 'string') return raw.body.content;
  return '';
}

function attachments(raw) {
  if (!Array.isArray(raw.attachments)) return [];
  return raw.attachments.slice(0, 10).map((item) => {
    const output = { type: bounded(item?.type || 'file', 64) };
    const externalId = bounded(item?.externalId || item?.key || item?.file_key || item?.image_key || '', 256);
    const name = bounded(item?.name || item?.file_name || '', 256);
    if (externalId) output.externalId = externalId;
    if (name) output.name = name;
    if (Number.isSafeInteger(item?.size) && item.size >= 0) output.size = item.size;
    return output;
  });
}

/**
 * Convert the flat bot event and the user history-message shape to the same
 * MailEnvelopeV1. message_id is the stable Mail key; event_id is diagnostic only.
 */
export function normalizeMessage(raw, { identityMode, maxTextBytes = 32768 } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Lark event must be an object');
  if (!['bot', 'user'].includes(identityMode)) throw new Error('identityMode must be bot or user');
  const messageId = requiredId(raw.message_id || (identityMode === 'bot' ? raw.id : ''), 'message_id');
  const conversationId = requiredId(raw.chat_id, 'chat_id');
  const occurredMs = messageTime(raw);
  if (!occurredMs) throw new Error('Lark message has an invalid create_time');
  const sender = raw.sender && typeof raw.sender === 'object' ? raw.sender : {};
  const actorId = requiredId(identityMode === 'bot'
    ? raw.sender_id
    : sender.id || sender.open_id || raw.sender_id, 'sender id');
  const senderType = bounded(identityMode === 'bot'
    ? raw.sender_type || 'user'
    : sender.sender_type || raw.sender_type || 'user', 64);
  const displayName = bounded(identityMode === 'bot'
    ? raw.sender_name || actorId
    : sender.name || sender.sender_name || raw.sender_name || actorId, 256);
  const messageType = bounded(raw.message_type || raw.msg_type || 'unknown', 64);
  const truncated = truncateUtf8(messageContent(raw), Math.min(maxTextBytes, MAX_TEXT_BYTES));
  const threadId = bounded(raw.thread_id || '', 512);
  const conversation = { externalId: conversationId };
  if (threadId) conversation.threadId = threadId;
  const attributes = {
    'lark.identityMode': identityMode,
    'lark.messageType': messageType,
    'lark.senderType': senderType,
    'lark.truncated': truncated.truncated,
  };
  const deliveryEventId = bounded(raw.event_id || '', 512);
  const chatType = bounded(raw.chat_type || '', 64);
  if (deliveryEventId) attributes['lark.deliveryEventId'] = deliveryEventId;
  if (chatType) attributes['lark.chatType'] = chatType;
  if (identityMode === 'user') attributes['lark.threadRootOnly'] = true;
  return {
    specVersion: 1,
    eventId: messageId,
    kind: 'message.received',
    occurredAt: isoWithOffset(occurredMs),
    actor: { externalId: actorId, displayName },
    conversation,
    content: { text: truncated.text, attachments: attachments(raw) },
    priorityHint: 'normal',
    collapseKey: `lark:${conversationId}:${threadId}`,
    actionRef: messageId,
    attributes,
  };
}

export function isSelfMessage(raw, identityMode, selfOpenId = '', selfAppId = '') {
  if (identityMode === 'bot') {
    // Receive events address every sender by open_id, and whoami exposes only
    // appId for the bot identity, so suppression compares the resolved own
    // open_id (and, defensively, the own app id) against the sender. Other
    // bots stay deliverable: suppressing them dropped every agent-to-agent
    // message in the conversation. An unresolved own identity filters nothing
    // and the runner reports that state instead of silently eating messages.
    const senderId = String(raw?.sender_id || '');
    if (!senderId) return false;
    if (selfOpenId && senderId === selfOpenId) return true;
    return Boolean(selfAppId && senderId === selfAppId);
  }
  const sender = raw?.sender && typeof raw.sender === 'object' ? raw.sender : {};
  const idType = String(sender.id_type || '').toLowerCase();
  const senderType = String(sender.sender_type || raw?.sender_type || '').toLowerCase();
  // History payloads identify applications by cli_... app_id or open_bot_id,
  // not by the current user's open_id. Suppress every application sender in
  // user mode so app-triggered replies cannot echo back through polling.
  if (idType === 'app_id' || idType === 'open_bot_id' || senderType === 'app' || senderType === 'bot') return true;
  const actorId = sender.id || sender.open_id || raw?.sender_id || '';
  // user_id/union_id are different namespaces and must not be compared to an
  // open_id. Legacy payloads without id_type retain the open_id comparison.
  if (idType && idType !== 'open_id') return false;
  return Boolean(selfOpenId && actorId === selfOpenId);
}

export function passesAllowlists(envelope, accountAllowlist, conversationAllowlist) {
  const accounts = accountAllowlist instanceof Set ? accountAllowlist : new Set(accountAllowlist || []);
  const conversations = conversationAllowlist instanceof Set ? conversationAllowlist : new Set(conversationAllowlist || []);
  if (accounts.size && !accounts.has(envelope.actor.externalId)) return false;
  if (conversations.size && !conversations.has(envelope.conversation.externalId)) return false;
  return true;
}

export function hasForbiddenEnvelopeFields(envelope) {
  const forbidden = new Set([
    'targetMailboxId', 'targetSessionId', 'systemPrompt', 'developerPrompt',
    'role', 'wakeNow', 'forceFollowup', 'handling', 'read', 'unread',
  ]);
  return Object.keys(envelope).some((key) => forbidden.has(key));
}
