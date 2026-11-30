import { downloadMediaMessage } from 'zapo-js';
import {
  MEDIA_TYPES,
  installViewOnce,
  saveViewOnceMessage,
  collectViewOnceCandidates,
  normalizeMediaBody
} from '../lib/viewonce.js';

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

  const caption = resolvedBody?.caption || '';
  const filename = getFileName(resolvedType, resolvedBody);

  await conn.sendFile(m.chat, mediaBuffer, filename, caption, m);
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
handler.premium = false;
handler.register = false;
handler.fail = null;

export default handler;