#!/usr/bin/env node
/**
 * C4 send interface for zylos-zalo
 *
 * Usage:
 *   echo "message text" | node scripts/send.js <endpoint_id>
 *   node scripts/send.js <endpoint_id> "message text"
 *   echo "[MEDIA:image]https://example.com/image.png" | node scripts/send.js <endpoint_id>
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, DATA_DIR } from '../src/lib/config.js';
import { sendAttachment, sendMessage, sendPhoto, sendSticker, setApiBaseUrl } from '../src/lib/api.js';
import { resolveOutboundImage } from '../src/lib/outbound-media.js';
import { parseEndpoint } from '../src/lib/session-group.js';
import { outboundDenialReason } from '../src/lib/outbound.js';
import { findLoggedMessage, hasLoggedGroupRecord } from '../src/lib/context.js';
import { openAttachments, parseDeliveryPacket } from '../src/lib/native-attachments.js';

const MAX_LENGTH = 2000;

const args = process.argv.slice(2);
let packet;
if (args.length === 0) {
  try {
    const raw = await readStdin(5000, true);
    packet = parseDeliveryPacket(raw);
  } catch {
    console.error('Error: invalid or incomplete C4 delivery packet');
    console.error('Usage: send.js <endpoint_id> [message] or send.js < delivery-packet.json');
    process.exit(1);
  }
}

const endpointRaw = packet?.endpoint_id ?? args[0];
const cliMessage = args.slice(1).join(' ');

function readStdin(timeoutMs, requireEof = false) {
  return new Promise((resolve, reject) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    let data = '';
    const append = chunk => { data += chunk; };
    const finish = error => {
      clearTimeout(timer);
      process.stdin.off('data', append);
      process.stdin.off('end', finish);
      process.stdin.off('error', finish);
      process.stdin.pause();
      if (error) reject(error);
      else resolve(data);
    };
    const timer = setTimeout(() => finish(requireEof ? new Error('Timed out reading delivery packet') : undefined),
      timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', append);
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

function safeCorrelationId(raw) {
  if (!raw) return null;
  return String(raw).replace(/[^a-zA-Z0-9_:-]/g, '_');
}

const parsed = parseEndpoint(endpointRaw);
const chatId = parsed.chatId;
const correlationId = safeCorrelationId(parsed.req);

if (!chatId) {
  console.error('Error: invalid endpoint (missing chatId)');
  process.exit(1);
}

const config = loadConfig();
setApiBaseUrl(config.apiBaseUrl);
const botToken = config.botToken;
if (!botToken) {
  console.error('Error: botToken not set in config.json');
  process.exit(1);
}

const INTERNAL_TOKEN_PATH = path.join(DATA_DIR, '.internal-token');
const INTERNAL_ENDPOINT_PATH = path.join(DATA_DIR, '.internal-endpoint.json');

function readInternalToken() {
  try {
    return fs.readFileSync(INTERNAL_TOKEN_PATH, 'utf8').trim();
  } catch {
    return null;
  }
}

function readInternalPort() {
  try {
    const data = JSON.parse(fs.readFileSync(INTERNAL_ENDPOINT_PATH, 'utf8'));
    return data.port || null;
  } catch {
    return null;
  }
}

const INTERNAL_TOKEN = readInternalToken();
const INTERNAL_PORT = readInternalPort();

if (!INTERNAL_TOKEN || !INTERNAL_PORT) {
  console.error('Error: service not running or internal token unavailable');
  process.exit(1);
}

function splitMessage(text, maxLen) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }
    let breakAt = maxLen;
    const chunk = remaining.substring(0, breakAt);
    const lastParaBreak = chunk.lastIndexOf('\n\n');
    if (lastParaBreak > maxLen * 0.3) breakAt = lastParaBreak + 1;
    else {
      const lastNewline = chunk.lastIndexOf('\n');
      if (lastNewline > maxLen * 0.3) breakAt = lastNewline;
      else {
        const lastSpace = chunk.lastIndexOf(' ');
        if (lastSpace > maxLen * 0.3) breakAt = lastSpace;
      }
    }
    if (/[\uD800-\uDBFF]/u.test(remaining[breakAt - 1]) &&
        /[\uDC00-\uDFFF]/u.test(remaining[breakAt])) breakAt--;
    const part = remaining.substring(0, breakAt).trim();
    remaining = remaining.substring(breakAt).trim();
    if (part.length > 0) chunks.push(part);
  }
  return chunks;
}

function stripMarkdown(text) {
  return text
    .replace(/```[\s\S]*?```/g, (match) => match.slice(3, -3).replace(/^\w*\n/, ''))
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/\*(.+?)\*/g, '$1')
    .replace(/_(.+?)_/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s/gm, '- ')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)');
}

function markTypingDone() {
  if (!correlationId) return;
  try {
    const typingDir = path.join(DATA_DIR, 'typing');
    fs.mkdirSync(typingDir, { recursive: true });
    fs.writeFileSync(path.join(typingDir, `${correlationId}.done`), String(Date.now()));
  } catch {}
}

async function recordOutgoing(text) {
  try {
    const body = JSON.stringify({ chatId, text: text.substring(0, 500) });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    await fetch(`http://127.0.0.1:${INTERNAL_PORT}/internal/record-outgoing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Internal-Token': INTERNAL_TOKEN },
      body,
      signal: controller.signal
    });
    clearTimeout(timer);
  } catch {}
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// Pull the message id out of a Zalo API send result, tolerant of field naming.
function extractMessageId(result) {
  if (!result || typeof result !== 'object') return null;
  return result.message_id ?? result.msg_id ?? result.messageId ?? result.id ?? null;
}

// Emit a single machine-parseable delivery receipt for C4 correlation.
function emitReceipt({ status, type, messageIds = [], chunks, attachments, attachmentsSent, error }) {
  const receipt = { status, type, chatId, correlationId, messageIds, ts: Date.now() };
  if (chunks !== undefined) receipt.chunks = chunks;
  if (attachments !== undefined) {
    receipt.attachments = attachments;
    receipt.attachmentsSent = attachmentsSent;
  }
  if (error) receipt.error = error;
  console.log('RECEIPT ' + JSON.stringify(receipt));
}

function formatReceiptError(err) {
  if (!err || typeof err !== 'object') return String(err || 'unknown error');
  const parts = [err.message || 'unknown error'];
  const details = [];
  if (err.code !== undefined && err.code !== null) details.push(`code=${err.code}`);
  if (err.status !== undefined && err.status !== null) details.push(`status=${err.status}`);
  if (err.method) details.push(`method=${err.method}`);
  if (details.length) parts.push(`(${details.join(', ')})`);
  if (err.response !== undefined && err.response !== null) {
    parts.push(`response=${formatErrorResponse(err.response)}`);
  }
  return parts.join(' ');
}

function formatErrorResponse(response) {
  try {
    return truncateForLog(JSON.stringify(response));
  } catch {
    return truncateForLog(String(response));
  }
}

function truncateForLog(value, maxLength = 1000) {
  const text = String(value || '');
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength - 3)}...`;
}

async function sendText(text, messageIds = []) {
  const chunks = splitMessage(stripMarkdown(text), MAX_LENGTH);
  for (let i = 0; i < chunks.length; i++) {
    const result = await sendMessage(botToken, chatId, chunks[i]);
    const id = extractMessageId(result);
    if (id !== null) messageIds.push(id);
    console.log(`Sent chunk ${i + 1}/${chunks.length}`);
    if (i < chunks.length - 1) await sleep(500);
  }
  return { chunks: chunks.length, messageIds };
}

async function sendNativeAttachments(attachments, message, delivery) {
  const files = await openAttachments(attachments);
  try {
    const plainText = stripMarkdown(message).trim();
    const overflow = plainText.length > MAX_LENGTH;
    if (overflow) {
      await sendText(message, delivery.messageIds);
      await recordOutgoing(message);
    }
    for (const [index, file] of files.entries()) {
      const caption = index === 0 && !overflow ? plainText : '';
      const result = await sendAttachment(botToken, chatId, file, caption);
      const id = extractMessageId(result);
      if (id !== null) delivery.messageIds.push(id);
      delivery.attachmentsSent++;
      await recordOutgoing(caption || (file.kind === 'image' ? '[sent a photo]' : '[sent a file]'));
    }
  } finally {
    await Promise.allSettled(files.map(file => file.handle.close()));
  }
}

async function main() {
  const message = packet ? packet.content.trim() : (await readStdin(cliMessage ? 100 : 5000)).trim() || cliMessage;
  const attachments = packet?.attachments;

  if (!message && !attachments) {
    console.error('Error: no message provided');
    process.exit(1);
  }

  let receiptType = attachments ? 'attachments' : 'text';
  const attachmentDelivery = attachments
    ? { attachments: attachments.length, attachmentsSent: 0, messageIds: [] }
    : {};
  try {
    if (!attachments && message.trim() === '[SKIP]') {
      markTypingDone();
      emitReceipt({ status: 'skipped', type: 'text' });
      console.log('Skipped (smart mode)');
      return;
    }

    // Destination check against live config, before any send, record or receipt.
    const denied = outboundDenialReason(config, parsed, findLoggedMessage, hasLoggedGroupRecord);
    if (denied) {
      markTypingDone();
      emitReceipt({ status: 'failed', type: receiptType, ...attachmentDelivery, error: `outbound blocked: ${denied}` });
      console.error(`Error: outbound blocked: ${denied}`);
      process.exit(1);
    }

    if (attachments) {
      await sendNativeAttachments(attachments, message, attachmentDelivery);
      markTypingDone();
      emitReceipt({ status: 'sent', type: receiptType, ...attachmentDelivery });
      return;
    }

    if (message.startsWith('[MEDIA:image]')) {
      receiptType = 'photo';
      const imageSource = message.substring('[MEDIA:image]'.length).trim();
      const resolvedImage = await resolveOutboundImage(imageSource, { config });
      const result = await sendPhoto(botToken, chatId, resolvedImage.url);
      markTypingDone();
      await recordOutgoing('[sent a photo]');
      const id = extractMessageId(result);
      emitReceipt({ status: 'sent', type: 'photo', messageIds: id !== null ? [id] : [] });
      console.log('Photo sent successfully');
      return;
    }

    if (message.startsWith('[MEDIA:sticker]')) {
      receiptType = 'sticker';
      const sticker = message.substring('[MEDIA:sticker]'.length).trim();
      if (!sticker) throw new Error('Sticker id is required');
      const result = await sendSticker(botToken, chatId, sticker);
      markTypingDone();
      await recordOutgoing('[sent a sticker]');
      const id = extractMessageId(result);
      emitReceipt({ status: 'sent', type: 'sticker', messageIds: id !== null ? [id] : [] });
      console.log('Sticker sent successfully');
      return;
    }

    const { chunks, messageIds } = await sendText(message);
    markTypingDone();
    await recordOutgoing(message);
    emitReceipt({ status: 'sent', type: 'text', messageIds, chunks });
    console.log('Message sent successfully');
  } catch (err) {
    markTypingDone();
    const error = formatReceiptError(err);
    emitReceipt({ status: 'failed', type: receiptType, ...attachmentDelivery, error });
    console.error(`Error: ${error}`);
    process.exit(1);
  }
}

main();
