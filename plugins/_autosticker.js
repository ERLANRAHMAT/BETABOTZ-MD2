import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { proto } from '../lib/simple.js';
import { addExif } from '../lib/sticker.js';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const MAX_SECONDS = 20;
const WEBP_LIMIT = 980 * 1024; // Batas aman stiker animasi di iOS & Android
const CACHE_TTL = 60 * 60 * 1000;
const SCRATCH_DIR = path.join(process.cwd(), 'tmp', 'autosticker');
const OPUS_MIME = 'audio/ogg; codecs=opus';
const WEBP_MIME = 'image/webp';

const soundStickerCache = global._zapoSoundStickerCache || (global._zapoSoundStickerCache = new Map());

const OPUS_ARGS = [
  '-vn',
  '-map_metadata', '-1',
  '-af', 'aresample=async=1:first_pts=0',
  '-c:a', 'libopus',
  '-application', 'voip',
  '-b:a', '48k',
  '-vbr', 'on',
  '-ar', '48000',
  '-ac', '1',
  '-f', 'ogg'
];

// Kanvas output SELALU 512x512 (syarat wajib iOS), hanya skala konten dalam yang disesuaikan
const WEBP_PROFILES = [
  { inner: 512, fps: 15, quality: 62 },
  { inner: 480, fps: 12, quality: 52 },
  { inner: 420, fps: 12, quality: 44 },
  { inner: 360, fps: 10, quality: 38 },
  { inner: 320, fps: 10, quality: 32 }
];

function saveSoundCache(sent, webpBytes, visualObj, audioInfo) {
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

  if (visualObj?.fileSha256) {
    const rawSha = typeof visualObj.fileSha256 === 'string'
      ? Buffer.from(visualObj.fileSha256, 'base64')
      : Buffer.from(visualObj.fileSha256);
    if (rawSha.length) {
      soundStickerCache.set(`sha:${rawSha.toString('base64')}`, { audioInfo, ts: now });
    }
  }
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

function parseOggOpusDuration(oggBuffer) {
  if (!Buffer.isBuffer(oggBuffer) || oggBuffer.length < 28) return 0;
  let pos = oggBuffer.length;
  while (pos > 0) {
    const idx = oggBuffer.lastIndexOf('OggS', pos - 1);
    if (idx === -1) break;
    if (idx + 14 <= oggBuffer.length) {
      const granule = oggBuffer.readBigUInt64LE(idx + 6);
      if (granule > 0n && granule !== 0xffffffffffffffffn) {
        return Math.max(1, Math.min(MAX_SECONDS, Math.ceil(Number(granule) / 48000)));
      }
    }
    pos = idx;
  }
  return 0;
}

function buildWaveform(seed = 1) {
  return Uint8Array.from({ length: 64 }, (_, i) => {
    const wave = Math.sin((i + seed) * 0.45) * 24 + Math.cos(i * 0.9) * 14 + 46;
    return Math.max(12, Math.min(92, Math.round(wave)));
  });
}

function transcode(source, recipe, extension, timeout = 60000) {
  fs.mkdirSync(SCRATCH_DIR, { recursive: true });
  const tag = randomUUID();
  const inFile = path.join(SCRATCH_DIR, `${tag}.src`);
  const outFile = path.join(SCRATCH_DIR, `${tag}.${extension}`);
  fs.writeFileSync(inFile, source);

  return new Promise((resolve, reject) => {
    const worker = spawn(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-threads', '2',
      '-i', inFile,
      ...recipe,
      outFile
    ]);

    let log = '';
    let settled = false;

    const settle = (error, output) => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      for (const file of [inFile, outFile]) {
        try { fs.unlinkSync(file); } catch {}
      }
      if (error) reject(error);
      else resolve(output);
    };

    const guard = setTimeout(() => {
      try { worker.kill('SIGKILL'); } catch {}
    }, timeout);

    worker.stderr?.on('data', (chunk) => { log += chunk.toString(); });
    worker.once('error', (error) => settle(error));
    worker.once('close', (code) => {
      if (code !== 0) {
        const tail = log.trim().slice(-180);
        return settle(new Error(`ffmpeg exit ${code}${tail ? ': ' + tail : ''}`));
      }
      try {
        if (!fs.existsSync(outFile)) return settle(new Error('ffmpeg tidak menghasilkan berkas'));
        settle(null, fs.readFileSync(outFile));
      } catch (error) {
        settle(error);
      }
    });
  });
}

function motionRecipe({ inner, fps, quality }) {
  const vf = [
    `fps=${fps}`,
    `scale=${inner}:${inner}:force_original_aspect_ratio=decrease:flags=lanczos`,
    'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
    'format=yuva420p'
  ].join(',');

  return [
    '-t', String(MAX_SECONDS),
    '-an',
    '-vf', vf,
    '-c:v', 'libwebp',
    '-lossless', '0',
    '-compression_level', '4',
    '-q:v', String(quality),
    '-loop', '0',
    '-f', 'webp'
  ];
}

const toMotion = (source, profile) => transcode(source, motionRecipe(profile), 'webp', 60000);

async function siftAudio(source) {
  try {
    const output = await transcode(source, ['-t', String(MAX_SECONDS), ...OPUS_ARGS], 'ogg', 45000);
    return output?.length ? output : null;
  } catch {
    return null;
  }
}

function looksWebp(buffer) {
  return Buffer.isBuffer(buffer) &&
    buffer.length > 29 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP';
}

function inspectWebp(buffer) {
  if (!looksWebp(buffer)) throw new Error('Hasil konversi bukan WebP yang sah');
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
      throw new Error('Chunk WebP tidak dikenali');
  }
}

async function stampExif(buffer) {
  try {
    if (!looksWebp(buffer)) return buffer;
    const stamped = await addExif(buffer, global.packname, global.author);
    return looksWebp(stamped) ? stamped : buffer;
  } catch {
    return buffer;
  }
}

async function buildMotionSticker(source, hintSeconds = 0) {
  const raw = Buffer.from(source);
  const startIdx = hintSeconds > 14 ? 3 : hintSeconds > 8 ? 1 : 0;
  let bestBytes = null;

  for (let i = startIdx; i < WEBP_PROFILES.length; i++) {
    const encoded = await toMotion(raw, WEBP_PROFILES[i]);
    const stamped = await stampExif(encoded);
    bestBytes = stamped.length <= WEBP_LIMIT ? stamped : encoded;
    if (bestBytes.length <= WEBP_LIMIT) break;
  }

  return { bytes: bestBytes, meta: inspectWebp(bestBytes) };
}

async function deliverStickerAudio(conn, chat, origin, sticker) {
  if (!sticker.track?.length) {
    await conn.sendMessage(chat, { sticker: sticker.bytes, mimetype: WEBP_MIME }, { quoted: origin });
    return;
  }

  const bridge = conn._client;
  const [sound, visual] = await Promise.all([
    bridge.message.upload(sticker.track, { type: 'audio', mimetype: OPUS_MIME }),
    bridge.message.upload(sticker.bytes, { type: 'image', mimetype: WEBP_MIME })
  ]);

  const oggDuration = parseOggOpusDuration(sticker.track);
  const fallbackDuration = Math.min(MAX_SECONDS, Math.ceil(Number(sticker.seconds || 0)));
  const durationSec = oggDuration || fallbackDuration || 1;

  const soundObj = {
    ...sound,
    mimetype: OPUS_MIME,
    seconds: durationSec,
    ptt: true,
    waveform: buildWaveform(durationSec)
  };
  const soundMessage = proto.Message.AudioMessage.encode(soundObj).finish();

  const sent = await conn.sendMessage(chat, {
    stickerMessage: {
      ...visual,
      mimetype: WEBP_MIME,
      width: 512,
      height: 512,
      isAnimated: sticker.meta.animated,
      $unknowns: [lengthDelimited(26, soundMessage)]
    }
  }, { quoted: origin });

  saveSoundCache(sent, sticker.bytes, visual, {
    decoded: soundObj,
    rawBytes: soundMessage,
    opusBytes: sticker.track
  });
}

let handler = m => m;

handler.all = async function (m) {
  const conn = this || global.conn;
  if (!m || !conn || m.isZapo || m.fromMe) return !0;

  const chat = global.db?.data?.chats?.[m.chat];
  const user = global.db?.data?.users?.[m.sender];

  if (!chat?.autosticker || chat?.isBanned || user?.banned) return !0;

  // Abaikan media yang dikirim dengan caption command (seperti .sa, .smeme, .sacustom)
  const caption = String(m.text || m.msg?.caption || '').trim();
  if (/^[.!#/]/.test(caption)) return !0;

  const payload = m.msg || m;
  const mime = payload.mimetype || '';
  const mtype = m.mtype || '';

  if (/webp/i.test(mime) || mtype === 'stickerMessage') return !0;

  const isVideo = mime.startsWith('video/') || mtype === 'videoMessage';
  const isImage = (mime.startsWith('image/') && !mime.includes('webp')) || mtype === 'imageMessage';

  if (!isImage && !isVideo) return !0;

  if (isImage) {
    try {
      const img = await m.download();
      if (!img?.length) return !0;

      const encmedia = await conn.sendImageAsSticker(m.chat, img, m, {
        packname: global.packname,
        author: global.author
      });
      if (typeof encmedia === 'string' && fs.existsSync(encmedia)) fs.unlinkSync(encmedia);
    } catch (e) {
      console.error('[AUTOSTICKER IMAGE]', e);
    }
    return !0;
  }

  if (isVideo) {
    const seconds = Number(payload.seconds || 0);
    if (seconds > MAX_SECONDS) {
      await conn.reply(m.chat, `Maksimal durasi video untuk autosticker adalah ${MAX_SECONDS} detik!`, m);
      return !0;
    }

    try {
      const raw = await m.download();
      if (!raw?.length) return !0;

      const [sticker, track] = await Promise.all([
        buildMotionSticker(raw, seconds),
        siftAudio(raw)
      ]);

      await deliverStickerAudio(conn, m.chat, m, {
        bytes: sticker.bytes,
        meta: sticker.meta,
        track,
        seconds
      });
    } catch (e) {
      console.error('[AUTOSTICKER VIDEO]', e);
    }
    return !0;
  }

  return !0;
};

export default handler;