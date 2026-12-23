import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { proto } from '../lib/simple.js';
import { addExif } from '../lib/sticker.js';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const MAX_SECONDS = 20;
const WEBP_LIMIT = 980 * 1024; // Batas aman stiker animasi di iOS & Android
const STATIC_WEBP_LIMIT = 100 * 1024; // Batas ukuran stiker statis WhatsApp
const IMAGE_INNER = 496; // Sisa padding tipis 8px per sisi di kanvas 512x512
const PROXY_MAX = 640; // Resolusi proxy untuk deteksi trim (hemat RAM)
const ALPHA_THRESHOLD = 32; // Abaikan piksel transparan tipis / residu brush
const CACHE_TTL = 60 * 60 * 1000;
const SCRATCH_DIR = path.join(process.cwd(), 'tmp', 'autosticker');
const OPUS_MIME = 'audio/ogg; codecs=opus';
const WEBP_MIME = 'image/webp';

const soundStickerCache = global._zapoSoundStickerCache || (global._zapoSoundStickerCache = new Map());

const STATIC_QUALITIES = [88, 78, 66, 52, 40];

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
  { fps: 15, quality: 45, comp: 1 }, // 1-6 detik
  { fps: 12, quality: 22, comp: 1 }, // 7-12 detik
  { fps: 10, quality: 16, comp: 1 }, // 13-20 detik
  { fps: 6, quality: 10, comp: 1 }, // fallback video sangat ramai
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

function detectImageCrop(inFile) {
  return new Promise((resolve) => {
    const worker = spawn(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-i', inFile,
      '-frames:v', '1',
      '-vf', `scale=w='min(${PROXY_MAX},iw)':h='min(${PROXY_MAX},ih)':force_original_aspect_ratio=decrease:flags=area,format=rgba`,
      '-c:v', 'pam',
      '-f', 'image2pipe',
      'pipe:1'
    ], { stdio: ['ignore', 'pipe', 'ignore'] });

    const chunks = [];
    let totalLen = 0;
    let settled = false;
    const maxBytes = 4 * 1024 * 1024;

    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try { worker.kill('SIGKILL'); } catch {}
      done(null);
    }, 15000);

    worker.stdout.on('data', (chunk) => {
      totalLen += chunk.length;
      if (totalLen > maxBytes) {
        try { worker.kill('SIGKILL'); } catch {}
        return done(null);
      }
      chunks.push(chunk);
    });

    worker.once('error', () => done(null));
    worker.once('close', (code) => {
      if (code !== 0 || !chunks.length) return done(null);

      try {
        const buf = Buffer.concat(chunks);
        const marker = Buffer.from('ENDHDR\n');
        const headerEnd = buf.subarray(0, 256).indexOf(marker);
        if (headerEnd === -1) return done(null);

        const header = buf.subarray(0, headerEnd).toString('ascii');
        const width = Number(header.match(/^WIDTH\s+(\d+)/m)?.[1] || 0);
        const height = Number(header.match(/^HEIGHT\s+(\d+)/m)?.[1] || 0);
        const depth = Number(header.match(/^DEPTH\s+(\d+)/m)?.[1] || 0);
        if (!width || !height || width < 16 || height < 16 || depth !== 4) return done(null);

        const pixels = buf.subarray(headerEnd + marker.length);
        const total = width * height;
        if (pixels.length < total * 4) return done(null);

        // Tandai piksel solid (alpha > ALPHA_THRESHOLD)
        const mask = new Uint8Array(total);
        let opaqueCount = 0;
        for (let i = 0; i < total; i++) {
          if (pixels[i * 4 + 3] > ALPHA_THRESHOLD) {
            mask[i] = 1;
            opaqueCount++;
          }
        }

        // Gambar tanpa latar transparan (mis. JPG biasa) tidak di-crop
        if (opaqueCount === 0 || opaqueCount > total * 0.99) return done(null);

        // Buang titik nyasar kecil terisolasi dengan BFS 8-arah
        const visited = new Uint8Array(total);
        const queue = new Int32Array(total);
        const minComponentPixels = Math.max(16, Math.round(total * 0.00005));

        let minX = width;
        let minY = height;
        let maxX = -1;
        let maxY = -1;
        let keptPixels = 0;

        for (let i = 0; i < total; i++) {
          if (!mask[i] || visited[i]) continue;

          let head = 0;
          let tail = 0;
          queue[tail++] = i;
          visited[i] = 1;

          let cMinX = width;
          let cMinY = height;
          let cMaxX = -1;
          let cMaxY = -1;

          while (head < tail) {
            const idx = queue[head++];
            const x = idx % width;
            const y = (idx - x) / width;

            if (x < cMinX) cMinX = x;
            if (x > cMaxX) cMaxX = x;
            if (y < cMinY) cMinY = y;
            if (y > cMaxY) cMaxY = y;

            for (let dy = -1; dy <= 1; dy++) {
              const ny = y + dy;
              if (ny < 0 || ny >= height) continue;
              const rowOffset = ny * width;
              for (let dx = -1; dx <= 1; dx++) {
                if (dx === 0 && dy === 0) continue;
                const nx = x + dx;
                if (nx < 0 || nx >= width) continue;
                const nIdx = rowOffset + nx;
                if (mask[nIdx] && !visited[nIdx]) {
                  visited[nIdx] = 1;
                  queue[tail++] = nIdx;
                }
              }
            }
          }

          if (tail >= minComponentPixels) {
            keptPixels += tail;
            if (cMinX < minX) minX = cMinX;
            if (cMaxX > maxX) maxX = cMaxX;
            if (cMinY < minY) minY = cMinY;
            if (cMaxY > maxY) maxY = cMaxY;
          }
        }

        if (!keptPixels || maxX < minX || maxY < minY) return done(null);

        // Margin pengaman 2 px di proxy agar anti-aliasing tepi tidak terpotong
        const pad = 2;
        const sx = Math.max(0, minX - pad);
        const sy = Math.max(0, minY - pad);
        const ex = Math.min(width - 1, maxX + pad);
        const ey = Math.min(height - 1, maxY + pad);

        if (sx <= 2 && sy <= 2 && ex >= width - 3 && ey >= height - 3) return done(null);

        const rx = Math.floor((sx / width) * 1e6) / 1e6;
        const ry = Math.floor((sy / height) * 1e6) / 1e6;
        const rw = Math.min(
          Math.floor((1 - rx) * 1e6) / 1e6,
          Math.floor(((ex - sx + 1) / width) * 1e6) / 1e6
        );
        const rh = Math.min(
          Math.floor((1 - ry) * 1e6) / 1e6,
          Math.floor(((ey - sy + 1) / height) * 1e6) / 1e6
        );

        if (rw * width < 4 || rh * height < 4) return done(null);
        done({ rx, ry, rw, rh });
      } catch {
        done(null);
      }
    });
  });
}

function transcodeImage(inFile, quality, crop) {
  const outFile = path.join(SCRATCH_DIR, `${randomUUID()}.webp`);
  const inner = crop ? IMAGE_INNER : 512;

  // format=rgba sebelum pad agar padding gambar non-alpha (mis. JPG) tetap transparan
  const filter = [
    ...(crop ? [`crop=trunc(iw*${crop.rw}):trunc(ih*${crop.rh}):trunc(iw*${crop.rx}):trunc(ih*${crop.ry})`] : []),
    'format=rgba',
    `scale=${inner}:${inner}:force_original_aspect_ratio=decrease:flags=lanczos`,
    'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000'
  ].join(',');

  return new Promise((resolve, reject) => {
    const worker = spawn(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-i', inFile,
      '-frames:v', '1',
      '-an',
      '-vf', filter,
      '-c:v', 'libwebp',
      '-lossless', '0',
      '-compression_level', '6',
      '-q:v', String(quality),
      '-f', 'webp',
      outFile
    ]);

    let log = '';
    let settled = false;
    const timer = setTimeout(() => {
      try { worker.kill('SIGKILL'); } catch {}
    }, 30000);

    const finish = (error, output) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { fs.unlinkSync(outFile); } catch {}
      if (error) reject(error);
      else resolve(output);
    };

    worker.stderr?.on('data', (chunk) => { log += chunk.toString(); });
    worker.once('error', (error) => finish(error));
    worker.once('close', (code) => {
      if (code !== 0) {
        const tail = log.trim().slice(-180);
        return finish(new Error(`ffmpeg exit ${code}${tail ? ': ' + tail : ''}`));
      }
      try {
        if (!fs.existsSync(outFile)) return finish(new Error('ffmpeg tidak menghasilkan berkas'));
        finish(null, fs.readFileSync(outFile));
      } catch (error) {
        finish(error);
      }
    });
  });
}

async function makeImageSticker(source) {
  fs.mkdirSync(SCRATCH_DIR, { recursive: true });
  const inFile = path.join(SCRATCH_DIR, `${randomUUID()}.src`);
  fs.writeFileSync(inFile, source);

  try {
    const crop = await detectImageCrop(inFile);
    let bestBytes = null;

    for (const quality of STATIC_QUALITIES) {
      const encoded = await transcodeImage(inFile, quality, crop);
      const stamped = await stampExif(encoded);
      bestBytes = stamped.length <= STATIC_WEBP_LIMIT ? stamped : encoded;
      if (bestBytes.length <= STATIC_WEBP_LIMIT) break;
    }

    return bestBytes;
  } finally {
    try { fs.unlinkSync(inFile); } catch {}
  }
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

function motionRecipe({ fps, quality }) {
  const vf = [
    `fps=${fps}`,
    'scale=512:512:force_original_aspect_ratio=decrease:flags=bilinear',
    'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
    'format=yuva420p'
  ].join(',');

  return [
    '-t', String(MAX_SECONDS),
    '-an',
    '-vf', vf,
    '-c:v', 'libwebp',
    '-lossless', '0',
    '-compression_level', '1',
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
  const startIdx = hintSeconds > 12 ? 2 : hintSeconds > 6 ? 1 : 0;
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

  const isGif = mime === 'image/gif';
  const isVideo = mime.startsWith('video/') || mtype === 'videoMessage' || isGif;
  const isImage = !isGif && (
    (mime.startsWith('image/') && !mime.includes('webp')) ||
    mtype === 'imageMessage'
  );

  if (!isImage && !isVideo) return !0;

  if (isImage) {
    try {
      const img = await m.download();
      if (!img?.length) return !0;

      const sticker = await makeImageSticker(img);
      await conn.sendMessage(m.chat, { sticker, mimetype: WEBP_MIME }, { quoted: m });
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