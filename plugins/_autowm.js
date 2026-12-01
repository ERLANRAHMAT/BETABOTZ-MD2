import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { downloadMediaMessage } from 'zapo-js';
import WebP from 'node-webpmux';
import fetch from 'node-fetch';
import uploadFile from '../lib/uploadFile.js';
import { stickerToMp4 } from '../lib/sticker-convert.js?v=6';
import { proto } from '../lib/simple.js';
import { addExif } from '../lib/sticker.js';

const { Image } = WebP;
const WEBP_MIME = 'image/webp';
const OPUS_MIME = 'audio/ogg; codecs=opus';
const CACHE_TTL = 60 * 60 * 1000;
const soundStickerCache = global._zapoSoundStickerCache || (global._zapoSoundStickerCache = new Map());

function saveSoundCache(sent, webpBytes, stickerObj, audioInfo) {
  const now = Date.now();
  for (const [k, v] of soundStickerCache) {
    if (now - v.ts > CACHE_TTL) soundStickerCache.delete(k);
  }

  const msgId = sent?.id || sent?.key?.id || sent?.messageId;
  if (msgId) soundStickerCache.set(`id:${msgId}`, { audioInfo, ts: now });

  if (webpBytes?.length) {
    const sha = createHash('sha256').update(webpBytes).digest('base64');
    soundStickerCache.set(`sha:${sha}`, { audioInfo, ts: now });
  }

  if (stickerObj?.fileSha256) {
    const rawSha = typeof stickerObj.fileSha256 === 'string'
      ? Buffer.from(stickerObj.fileSha256, 'base64')
      : Buffer.from(stickerObj.fileSha256);
    if (rawSha.length) {
      soundStickerCache.set(`sha:${rawSha.toString('base64')}`, { audioInfo, ts: now });
    }
  }
}

function getSoundFromCache(m, webpBytes) {
  const ids = [m?.id, m?.key?.id].filter(Boolean);
  for (const id of ids) {
    const hit = soundStickerCache.get(`id:${id}`);
    if (hit?.audioInfo) return hit.audioInfo;
  }

  if (webpBytes?.length) {
    const sha = createHash('sha256').update(webpBytes).digest('base64');
    const hit = soundStickerCache.get(`sha:${sha}`);
    if (hit?.audioInfo) return hit.audioInfo;
  }

  return null;
}

function varint(value) {
  const bytes = [];
  let rest = value;
  do {
    const chunk = rest & 0x7f;
    rest = Math.floor(rest / 128);
    bytes.push(rest ? chunk | 0x80 : chunk);
  } while (rest);
  return bytes;
}

function lengthDelimited(id, payload) {
  return Uint8Array.from([...varint((id << 3) | 2), ...varint(payload.length), ...payload]);
}

function readVarint(buf, offset = 0) {
  let value = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    value += (byte & 0x7f) * Math.pow(2, shift);
    if ((byte & 0x80) === 0) return { value, nextOffset: pos };
    shift += 7;
    if (shift > 49) break;
  }
  return null;
}

function extractFieldFromUnknowns(unknowns, targetFieldId) {
  if (!Array.isArray(unknowns)) return null;

  for (const entry of unknowns) {
    if (!entry) continue;

    if (typeof entry === 'object' && !ArrayBuffer.isView(entry) && !Array.isArray(entry)) {
      const fId = Number(entry.fieldNo ?? entry.fieldNumber ?? entry.field ?? entry.id ?? entry.number ?? 0);
      const rawData = entry.data ?? entry.value ?? entry.bytes;
      if (fId === targetFieldId && rawData) {
        return Uint8Array.from(rawData);
      }
    }

    if (ArrayBuffer.isView(entry) || Array.isArray(entry)) {
      const bytes = Uint8Array.from(entry);
      const tagInfo = readVarint(bytes, 0);
      if (!tagInfo) continue;

      const fieldId = Math.floor(tagInfo.value / 8);
      const wireType = tagInfo.value & 0x07;
      if (fieldId === targetFieldId && wireType === 2) {
        const lenInfo = readVarint(bytes, tagInfo.nextOffset);
        if (lenInfo && lenInfo.nextOffset + lenInfo.value <= bytes.length) {
          return bytes.subarray(lenInfo.nextOffset, lenInfo.nextOffset + lenInfo.value);
        }
      }
    }
  }
  return null;
}

function unwrapContainer(raw) {
  let cur = raw;
  for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
    const fpBytes = extractFieldFromUnknowns(cur.$unknowns || cur.unknownFields, 134);
    if (fpBytes && proto?.Message?.FutureProofMessage) {
      try {
        const fp = proto.Message.FutureProofMessage.decode(fpBytes);
        if (fp?.message) {
          cur = fp.message;
          continue;
        }
      } catch {}
    }

    const next =
      cur.audioStickerMessage?.message ||
      cur.futureProofMessage?.message ||
      cur.ephemeralMessage?.message ||
      cur.viewOnceMessageV2Extension?.message ||
      cur.viewOnceMessageV2?.message ||
      cur.viewOnceMessage?.message ||
      cur.documentWithCaptionMessage?.message ||
      cur.editedMessage?.message;
    if (next) {
      cur = next;
      continue;
    }

    if (cur.message && typeof cur.message === 'object' && !cur.stickerMessage) {
      cur = cur.message;
      continue;
    }
    break;
  }
  return cur || {};
}

function isStickerMessageObj(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return Boolean(
    obj.audioMessage ||
    obj.$unknowns ||
    obj.unknownFields ||
    obj.isAnimated !== undefined ||
    /webp/i.test(obj.mimetype || '') ||
    ((obj.mediaKey || obj.directPath || obj.url) && !obj.caption && !obj.ptt)
  );
}

function getAllStickerObjs(m) {
  const candidates = [
    m?.message,
    m?.fakeObj?.message,
    m?.msg
  ].filter(Boolean);

  const found = [];
  for (const cand of candidates) {
    const raw = unwrapContainer(cand);
    if (raw.stickerMessage) found.push(raw.stickerMessage);
    else if (isStickerMessageObj(raw)) found.push(raw);
  }
  return found;
}

function extractEmbeddedAudio(m) {
  const stickerObjs = getAllStickerObjs(m);

  for (const stickerObj of stickerObjs) {
    if (stickerObj.audioMessage && typeof stickerObj.audioMessage === 'object') {
      return { decoded: stickerObj.audioMessage, rawBytes: null };
    }

    const audioBytes = extractFieldFromUnknowns(stickerObj.$unknowns || stickerObj.unknownFields, 26);
    if (audioBytes?.length) {
      try {
        const decoded = proto.Message.AudioMessage.decode(audioBytes);
        return { decoded, rawBytes: audioBytes };
      } catch {
        return { decoded: null, rawBytes: audioBytes };
      }
    }
  }

  return null;
}

function looksWebp(buffer) {
  return Buffer.isBuffer(buffer) &&
    buffer.length > 29 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP';
}

function inspectWebp(buffer) {
  if (!looksWebp(buffer)) throw new Error('File bukan WebP yang valid.');
  switch (buffer.toString('latin1', 12, 16)) {
    case 'VP8 ':
      return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff, animated: false };
    case 'VP8L':
      return {
        width: 1 + (buffer[21] | ((buffer[22] & 0x3f) << 8)),
        height: 1 + ((buffer[22] >> 6) | (buffer[23] << 2) | ((buffer[24] & 0x0f) << 10)),
        animated: false
      };
    case 'VP8X':
      return {
        width: 1 + buffer.readUIntLE(24, 3),
        height: 1 + buffer.readUIntLE(27, 3),
        animated: (buffer[20] & 2) !== 0
      };
    default:
      return { width: 512, height: 512, animated: buffer.includes(Buffer.from('ANIM')) };
  }
}

async function readWebpExif(buffer) {
  try {
    const img = new Image();
    await img.load(buffer);
    if (!img.exif) return { packname: '', author: '' };
    const exifData = JSON.parse(img.exif.slice(22).toString());
    return {
      packname: exifData['sticker-pack-name'] || '',
      author: exifData['sticker-pack-publisher'] || ''
    };
  } catch {
    return { packname: '', author: '' };
  }
}

async function deliverAudioStickerWithWm(conn, chat, origin, webpBuffer, packname, author, audioInfo) {
  const stamped = await addExif(webpBuffer, packname, author).catch(() => webpBuffer);
  const finalWebp = looksWebp(stamped) ? stamped : webpBuffer;
  const meta = inspectWebp(finalWebp);

  const bridge = conn._client;
  const visual = await bridge.message.upload(finalWebp, { type: 'image' });

  let soundMessageBytes = null;
  let updatedAudioInfo = audioInfo;

  if (audioInfo?.opusBytes?.length) {
    const uploadedSound = await bridge.message.upload(audioInfo.opusBytes, { type: 'audio' });
    const soundObj = {
      ...uploadedSound,
      mimetype: OPUS_MIME,
      ptt: true
    };
    soundMessageBytes = proto.Message.AudioMessage.encode(soundObj).finish();
    updatedAudioInfo = { decoded: soundObj, rawBytes: soundMessageBytes, opusBytes: audioInfo.opusBytes };
  } else if (audioInfo?.decoded) {
    const d = audioInfo.decoded;
    let opusBuf = null;

    try {
      const bytes = await bridge.message.downloadBytes({ audioMessage: d });
      if (bytes?.length) opusBuf = Buffer.from(bytes);
    } catch {}

    if (!opusBuf && typeof downloadMediaMessage === 'function') {
      try {
        const stream = await downloadMediaMessage({ audioMessage: d });
        const chunks = [];
        for await (const chunk of stream) chunks.push(chunk);
        if (chunks.length) opusBuf = Buffer.concat(chunks);
      } catch {}
    }

    if (opusBuf?.length) {
      const uploadedSound = await bridge.message.upload(opusBuf, { type: 'audio' });
      const soundObj = {
        ...uploadedSound,
        mimetype: d.mimetype || OPUS_MIME,
        seconds: d.seconds || undefined,
        ptt: true
      };
      soundMessageBytes = proto.Message.AudioMessage.encode(soundObj).finish();
      updatedAudioInfo = { decoded: soundObj, rawBytes: soundMessageBytes, opusBytes: opusBuf };
    } else if (audioInfo?.rawBytes?.length) {
      soundMessageBytes = audioInfo.rawBytes;
    }
  } else if (audioInfo?.rawBytes?.length) {
    soundMessageBytes = audioInfo.rawBytes;
  }

  if (!soundMessageBytes?.length) return false;

  const sent = await conn.sendMessage(chat, {
    stickerMessage: {
      ...visual,
      mimetype: WEBP_MIME,
      width: meta.width || 512,
      height: meta.height || 512,
      isAnimated: meta.animated,
      $unknowns: [lengthDelimited(26, soundMessageBytes)]
    }
  }, { quoted: origin });

  saveSoundCache(sent, finalWebp, visual, updatedAudioInfo);
  return true;
}

let handler = m => m;

handler.all = async function (m) {
  const conn = this || global.conn;
  if (!m || !conn) return !0;

  const chat = global.db?.data?.chats?.[m.chat];
  const user = global.db?.data?.users?.[m.sender];

  if (!chat?.autowm) return !0;
  if (chat?.isBanned || user?.banned || m.isZapo || m.fromMe) return !0;

  const stickerObjs = getAllStickerObjs(m);
  const primarySticker = stickerObjs[0] || null;
  const mime = (m.msg || m).mimetype || '';
  const mtype = m.mtype || '';
  const isSticker = Boolean(primarySticker) || /webp|sticker/i.test(mime) || /sticker/i.test(mtype);

  if (!isSticker) return !0;

  try {
    let stickerBuffer = await m.download?.().catch(() => null);
    if ((!stickerBuffer || !stickerBuffer.length) && primarySticker && conn._client?.message?.downloadBytes) {
      const bytes = await conn._client.message.downloadBytes({ stickerMessage: primarySticker }).catch(() => null);
      if (bytes?.length) stickerBuffer = Buffer.from(bytes);
    }
    if (!stickerBuffer || !stickerBuffer.length) return !0;

    const targetPack = global.packname || '';
    const targetAuthor = global.author || '';

    // Lewati jika stiker sudah memakai watermark bot
    const currentExif = await readWebpExif(stickerBuffer);
    if (currentExif.packname === targetPack && currentExif.author === targetAuthor) {
      return !0;
    }

    // 1. Jika stiker memiliki audio (Sound Sticker), ubah WM tanpa menghilangkan suaranya
    const embeddedAudio = extractEmbeddedAudio(m) || getSoundFromCache(m, stickerBuffer);
    if (embeddedAudio && looksWebp(stickerBuffer)) {
      const ok = await deliverAudioStickerWithWm(
        conn,
        m.chat,
        m,
        stickerBuffer,
        targetPack,
        targetAuthor,
        embeddedAudio
      );
      if (ok) return !0;
    }

    // 2. Stiker animasi atau stiker gambar biasa
    const webpMeta = looksWebp(stickerBuffer) ? inspectWebp(stickerBuffer) : { animated: false };
    const isAnimated = webpMeta.animated || m.isAnimated || (m.msg && m.msg.isAnimated) || false;

    if (isAnimated) {
      let videoResult = null;
      const apiKey = typeof lann !== 'undefined' ? lann : (global.lann || '');

      try {
        const mediaUrl = await uploadFile(stickerBuffer);
        if (mediaUrl) {
          const res = await fetch(`https://api.betabotz.eu.org/api/tools/webp2mp4?url=${encodeURIComponent(mediaUrl)}&apikey=${apiKey}`);
          const json = await res.json();
          if (json && json.result) {
            videoResult = json.result;
          }
        }
      } catch (apiErr) {
        console.warn('API Betabotz autowm gagal, beralih ke konversi lokal...', apiErr?.message || apiErr);
      }

      if (!videoResult) {
        try {
          videoResult = await stickerToMp4(stickerBuffer);
        } catch (localErr) {
          console.error('Konversi lokal autowm gagal:', localErr);
        }
      }

      if (videoResult) {
        const out = await conn.sendVideoAsSticker(m.chat, videoResult, m, {
          packname: targetPack,
          author: targetAuthor
        });
        if (typeof out === 'string' && fs.existsSync(out)) fs.unlinkSync(out);
      }
    } else {
      const out = await conn.sendImageAsSticker(m.chat, stickerBuffer, m, {
        packname: targetPack,
        author: targetAuthor
      });
      if (typeof out === 'string' && fs.existsSync(out)) fs.unlinkSync(out);
    }
  } catch (e) {
    console.error('Error pada Auto-WM:', e);
  }

  return !0;
};

export default handler;