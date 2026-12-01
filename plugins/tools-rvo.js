import { downloadMediaMessage } from 'zapo-js';
import {
  MEDIA_TYPES,
  installViewOnce,
  saveViewOnceMessage,
  collectViewOnceCandidates,
  normalizeMediaBody
} from '../lib/viewonce.js';

// Konfigurasi pencegahan anti-suspend
const ROUTE_GROUP_TO_PM = false; // true = hasil RVO di grup dikirim ke PM peminta (lebih aman untuk grup)
const USER_COOLDOWN_MS = 15_000; // Jeda minimal per user (15 detik)
const CHAT_COOLDOWN_MS = 5_000;  // Jeda minimal per chat/grup (5 detik)

const cooldownState = globalThis.__rvoCooldown ??= {
  users: new Map(),
  chats: new Map()
};

if (global.conn) {
  installViewOnce(global.conn._client || global.conn);
}

function checkCooldown(userJid, chatJid) {
  const now = Date.now();

  for (const [k, exp] of cooldownState.users) {
    if (exp <= now) cooldownState.users.delete(k);
  }
  for (const [k, exp] of cooldownState.chats) {
    if (exp <= now) cooldownState.chats.delete(k);
  }

  const userExp = cooldownState.users.get(userJid) || 0;
  if (userExp > now) {
    return Math.ceil((userExp - now) / 1000);
  }

  const chatExp = cooldownState.chats.get(chatJid) || 0;
  if (chatExp > now) {
    return Math.ceil((chatExp - now) / 1000);
  }

  return 0;
}

function setCooldown(userJid, chatJid) {
  const now = Date.now();
  cooldownState.users.set(userJid, now + USER_COOLDOWN_MS);
  cooldownState.chats.set(chatJid, now + CHAT_COOLDOWN_MS);
}

function randomDelay(minMs = 1500, maxMs = 3000) {
  const ms = Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getFileName(type, body) {
  if (type === 'documentMessage' && body?.fileName) return body.fileName;
  const mime = String(body?.mimetype || '').toLowerCase();
  if (type === 'imageMessage') return mime.includes('png') ? 'viewonce.png' : 'viewonce.jpg';
  if (type === 'videoMessage' || type === 'ptvMessage') return 'viewonce.mp4';
  if (type === 'audioMessage') return mime.includes('mpeg') ? 'viewonce.mp3' : 'viewonce.ogg';
  if (type === 'stickerMessage') return 'viewonce.webp';
  return 'viewonce.bin';
}

async function downloadFromProto(client, protoMsg) {
  if (typeof client?.message?.downloadBytes === 'function') {
    try {
      const bytes = await client.message.downloadBytes(protoMsg);
      if (bytes?.length) return Buffer.from(bytes);
    } catch {}
  }

  if (typeof client?.message?.download === 'function') {
    try {
      const stream = await client.message.download(protoMsg);
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      if (buf.length) return buf;
    } catch {}
  }

  if (typeof downloadMediaMessage === 'function') {
    try {
      const stream = await downloadMediaMessage(protoMsg);
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk);
      const buf = Buffer.concat(chunks);
      if (buf.length) return buf;
    } catch {}
  }

  return null;
}

let handler = async (m, { conn }) => {
  const client = conn?._client || conn;
  installViewOnce(client);

  const q = m.quoted ? m.quoted : m;
  if (!q || q === m) {
    return m.reply('Balas pesan *view once* (foto/video/VN) yang ingin dibuka.');
  }

  const waitSec = checkCooldown(m.sender, m.chat);
  if (waitSec > 0) {
    return m.reply(`Tunggu *${waitSec} detik* sebelum menggunakan perintah ini lagi.`);
  }

  const stanzaId =
    q.id ||
    q.key?.id ||
    m.msg?.contextInfo?.stanzaId ||
    m.quoted?.id ||
    m.quoted?.key?.id ||
    null;

  const quotedMessage =
    m.msg?.contextInfo?.quotedMessage ||
    q.message ||
    q.fakeObj?.message ||
    (q.msg && typeof q.msg === 'object' && q.mtype ? { [q.mtype]: q.msg } : null);

  const candidates = collectViewOnceCandidates({
    id: stanzaId,
    quotedMessage,
    chat: m.chat
  });

  let mediaBuffer = null;
  let resolvedType = null;
  let resolvedBody = null;

  for (const cand of candidates) {
    const type = cand.parsed?.type;
    const rawBody = cand.parsed?.body;
    if (!type || !rawBody || !MEDIA_TYPES.has(type)) continue;

    const cleanBody = normalizeMediaBody(rawBody);
    delete cleanBody.viewOnce;

    if (!cleanBody.mediaKey && !cleanBody.directPath && !cleanBody.url) continue;

    const downloaded = await downloadFromProto(client, { [type]: cleanBody });
    if (downloaded?.length) {
      mediaBuffer = downloaded;
      resolvedType = type;
      resolvedBody = cleanBody;
      break;
    }
  }

  if (!mediaBuffer && typeof q.download === 'function') {
    try {
      const fallback = await q.download();
      if (fallback?.length) {
        mediaBuffer = Buffer.isBuffer(fallback) ? fallback : Buffer.from(fallback);
      }
    } catch {}
  }

  if (!mediaBuffer || !mediaBuffer.length) {
    return m.reply('Media gagal dimuat!');
  }

  setCooldown(m.sender, m.chat);

  const targetJid = (m.isGroup && ROUTE_GROUP_TO_PM) ? m.sender : m.chat;
  const caption = resolvedBody?.caption || '';
  const filename = getFileName(resolvedType, resolvedBody);

  // Simulasi presence & jeda natural sebelum mengunggah ulang media
  await conn.sendPresenceUpdate?.('composing', targetJid).catch(() => {});
  await randomDelay(1500, 3000);

  // Kirim tanpa quoting stub view-once (quoted = null)
  await conn.sendFile(targetJid, mediaBuffer, filename, caption, null);
  await conn.sendPresenceUpdate?.('paused', targetJid).catch(() => {});

  if (m.isGroup && ROUTE_GROUP_TO_PM) {
    await m.reply('Media berhasil dibuka dan dikirim ke *private chat* kamu.');
  }
};

handler.before = async function (m, { conn }) {
  const client = conn?._client || conn;
  installViewOnce(client);

  const rawMsg = m?.message || m?.fakeObj?.message;
  if (rawMsg) {
    saveViewOnceMessage(m.key, rawMsg, m.messageTimestamp);
  }
};

handler.help = ['readviewonce'];
handler.tags = ['tools'];
handler.command = /^(readviewonce|read|rvo|liat|readvo)$/i;
handler.limit = true;
handler.fail = null;

export default handler;