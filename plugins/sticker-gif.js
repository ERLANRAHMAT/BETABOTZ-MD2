import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { randomUUID, createHash } from 'crypto';
import fetch from 'node-fetch';
import sharp from 'sharp';
import uploader from '../lib/uploadFile.js';
import { proto } from '../lib/simple.js';
import { stickerToImage, stickerToGif, stickerToMp4, detectStickerKind, STICKER_KIND } from '../lib/sticker-convert.js?v=6';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || (
    FFMPEG === 'ffmpeg' ? 'ffprobe' : path.join(path.dirname(FFMPEG), 'ffprobe')
);
const CACHE_TTL = 60 * 60 * 1000;
const API_TIMEOUT_MS = 15000;
const soundStickerCache = global._zapoSoundStickerCache || (global._zapoSoundStickerCache = new Map());

const EXT_BY_FORMAT = {
    mp4: 'mp4',
    webm: 'webm',
    mov: 'mov',
    gif: 'gif',
    png: 'png',
    jpeg: 'jpg',
    webp: 'webp'
};

function cleanupFiles(files = []) {
    for (const f of files) {
        if (!f) continue;
        try { fs.unlinkSync(f); } catch {}
    }
}

function normalizeShaBase64(raw) {
    if (!raw) return null;
    if (typeof raw === 'string') {
        const clean = raw.trim();
        return clean || null;
    }
    if (Buffer.isBuffer(raw)) return raw.toString('base64');
    if (ArrayBuffer.isView(raw)) {
        return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('base64');
    }
    if (Array.isArray(raw)) return Buffer.from(raw).toString('base64');
    return null;
}

function safeDetectKind(buffer) {
    try {
        return detectStickerKind(buffer);
    } catch {
        return 'unknown';
    }
}

function detectMediaFormat(buf) {
    if (!buf || buf.length < 12) return 'unknown';
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'gif';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
    if (
        buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
        buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
    ) return 'webp';
    if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) return 'mp4';
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm';
    return 'unknown';
}

function isAnimatedWebp(buf) {
    if (detectMediaFormat(buf) !== 'webp') return false;
    let offset = 12;
    while (offset + 8 <= buf.length) {
        const fourCC = buf.subarray(offset, offset + 4).toString('ascii');
        const chunkSize = buf.readUInt32LE(offset + 4);
        const dataStart = offset + 8;

        if (fourCC === 'VP8X' && dataStart < buf.length) {
            if ((buf[dataStart] & 0x02) !== 0) return true;
        } else if (fourCC === 'ANIM' || fourCC === 'ANMF') {
            return true;
        }

        const next = dataStart + chunkSize + (chunkSize & 1);
        if (next <= offset) break;
        offset = next;
    }
    return false;
}

function countGifFrames(buf) {
    if (detectMediaFormat(buf) !== 'gif' || buf.length < 13) return 0;
    const packed = buf[10];
    const hasGCT = (packed & 0x80) !== 0;
    const gctSize = hasGCT ? 3 * (1 << ((packed & 0x07) + 1)) : 0;
    let pos = 13 + gctSize;
    let frames = 0;

    const skipSubBlocks = () => {
        while (pos < buf.length) {
            const len = buf[pos++];
            if (len === 0) break;
            pos += len;
        }
    };

    while (pos < buf.length) {
        const introducer = buf[pos++];
        if (introducer === 0x3b) break; // Trailer
        if (introducer === 0x21) { // Extension
            pos++; // label
            skipSubBlocks();
        } else if (introducer === 0x2c) { // Image Descriptor
            if (pos + 9 > buf.length) break;
            frames++;
            if (frames > 1) return frames;
            const imgPacked = buf[pos + 8];
            pos += 9;
            if ((imgPacked & 0x80) !== 0) {
                pos += 3 * (1 << ((imgPacked & 0x07) + 1));
            }
            if (pos >= buf.length) break;
            pos++; // LZW min code size
            skipSubBlocks();
        } else {
            break;
        }
    }
    return frames;
}

async function fetchWithTimeout(url, timeoutMs = API_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

function saveSoundCache(m, webpBytes, stickerObj, audioInfo) {
    const now = Date.now();
    for (const [k, v] of soundStickerCache) {
        if (now - v.ts > CACHE_TTL) soundStickerCache.delete(k);
    }
    const msgId = m?.id || m?.key?.id;
    if (msgId) soundStickerCache.set(`id:${msgId}`, { audioInfo, ts: now });

    if (webpBytes?.length) {
        const sha = createHash('sha256').update(webpBytes).digest('base64');
        soundStickerCache.set(`sha:${sha}`, { audioInfo, ts: now });
    }
    const stickerSha = normalizeShaBase64(stickerObj?.fileSha256);
    if (stickerSha) {
        soundStickerCache.set(`sha:${stickerSha}`, { audioInfo, ts: now });
    }
}

function getSoundFromCache(q, m, webpBytes, stickerObj) {
    const ids = [
        q?.id,
        q?.key?.id,
        m?.quoted?.id,
        m?.quoted?.key?.id,
        m?.msg?.contextInfo?.stanzaId
    ].filter(Boolean);

    for (const id of ids) {
        const hit = soundStickerCache.get(`id:${id}`);
        if (hit?.audioInfo) return hit.audioInfo;
    }

    const stickerSha = normalizeShaBase64(stickerObj?.fileSha256);
    if (stickerSha) {
        const hit = soundStickerCache.get(`sha:${stickerSha}`);
        if (hit?.audioInfo) return hit.audioInfo;
    }

    if (webpBytes?.length) {
        const sha = createHash('sha256').update(webpBytes).digest('base64');
        const hit = soundStickerCache.get(`sha:${sha}`);
        if (hit?.audioInfo) return hit.audioInfo;
    }

    return null;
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
                return ArrayBuffer.isView(rawData)
                    ? new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength)
                    : Uint8Array.from(rawData);
            }
        }

        if (ArrayBuffer.isView(entry) || Array.isArray(entry)) {
            const bytes = ArrayBuffer.isView(entry)
                ? new Uint8Array(entry.buffer, entry.byteOffset, entry.byteLength)
                : Uint8Array.from(entry);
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
    for (let i = 0; i < 6 && cur && typeof cur === 'object'; i++) {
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
            cur.viewOnceMessageV2?.message ||
            cur.viewOnceMessage?.message ||
            cur.documentWithCaptionMessage?.message ||
            cur.editedMessage?.message;
        if (!next) break;
        cur = next;
    }
    return cur || {};
}

function getStickerObj(q) {
    const candidates = [
        q?.message,
        q?.fakeObj?.message,
        q?.msg && typeof q.msg === 'object' ? { stickerMessage: q.msg } : null
    ].filter(Boolean);

    for (const cand of candidates) {
        const raw = unwrapContainer(cand);
        if (raw.stickerMessage) return raw.stickerMessage;
    }
    return null;
}

function extractEmbeddedAudio(node) {
    const stickerObj = getStickerObj(node);
    if (!stickerObj || typeof stickerObj !== 'object') return null;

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

    return null;
}

async function resolveAudioBuffer(conn, audioInfo) {
    if (!audioInfo) return null;
    if (audioInfo.opusBytes?.length) return Buffer.from(audioInfo.opusBytes);

    const bridge = conn?._client;
    if (audioInfo.decoded && typeof bridge?.message?.downloadBytes === 'function') {
        try {
            const d = audioInfo.decoded;
            const bytes = await bridge.message.downloadBytes({
                audioMessage: {
                    url: d.url,
                    directPath: d.directPath,
                    mediaKey: d.mediaKey,
                    fileSha256: d.fileSha256,
                    fileEncSha256: d.fileEncSha256,
                    fileLength: d.fileLength,
                    mediaKeyTimestamp: d.mediaKeyTimestamp,
                    mimetype: d.mimetype || 'audio/ogg; codecs=opus',
                    ptt: true
                }
            });
            if (bytes?.length) return Buffer.from(bytes);
        } catch (err) {
            console.warn('tomp4: gagal mengunduh audio stiker:', err?.message || err);
        }
    }

    return null;
}

function probeMedia(buffer, formatHint = null) {
    const fmt = formatHint || detectMediaFormat(buffer);
    if (fmt === 'png' || fmt === 'jpeg') {
        return Promise.resolve({
            format: fmt,
            hasVideo: true,
            codec: fmt,
            pixFmt: null,
            width: 0,
            height: 0,
            frames: 1,
            duration: 0
        });
    }

    const ext = EXT_BY_FORMAT[fmt] || 'bin';
    const filePath = path.join(os.tmpdir(), `tomp4_probe_${randomUUID()}.${ext}`);
    try {
        fs.writeFileSync(filePath, buffer);
    } catch {
        return Promise.resolve(null);
    }

    return new Promise((resolve) => {
        const args = [
            '-v', 'error',
            '-select_streams', 'v:0',
            ...(fmt === 'gif' ? ['-count_frames'] : []),
            '-show_entries', 'stream=codec_name,pix_fmt,width,height,nb_frames,nb_read_frames,duration',
            '-of', 'json',
            filePath
        ];

        const worker = spawn(FFPROBE, args);
        let stdout = '';
        let settled = false;

        const finish = (val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanupFiles([filePath]);
            resolve(val);
        };

        const timer = setTimeout(() => {
            try { worker.kill('SIGKILL'); } catch {}
            finish(null);
        }, 10000);

        worker.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
        worker.once('error', () => finish(null));
        worker.once('close', (code) => {
            if (code !== 0) return finish(null);
            try {
                const parsed = JSON.parse(stdout);
                const s = parsed?.streams?.[0];
                if (!s) {
                    return finish({
                        format: fmt, hasVideo: false, codec: null, pixFmt: null,
                        width: 0, height: 0, frames: 0, duration: 0
                    });
                }
                const rawFrames = s.nb_read_frames ?? s.nb_frames;
                const parsedFrames = /^\d+$/.test(String(rawFrames)) ? Number(rawFrames) : null;
                const parsedDuration = Number.isFinite(Number(s.duration)) ? Number(s.duration) : 0;

                finish({
                    format: fmt,
                    hasVideo: true,
                    codec: s.codec_name || null,
                    pixFmt: s.pix_fmt || null,
                    width: Number(s.width) || 0,
                    height: Number(s.height) || 0,
                    frames: parsedFrames,
                    duration: parsedDuration
                });
            } catch {
                finish(null);
            }
        });
    });
}

function isAnimatedOutput(buffer, fmt, probe) {
    if (fmt === 'png' || fmt === 'jpeg') return false;
    if (probe) {
        if (!probe.hasVideo) return false;
        if (probe.frames !== null) return probe.frames > 1;
        if (probe.duration > 0.25) return true;
    }
    if (fmt === 'gif') return countGifFrames(buffer) > 1;
    if (fmt === 'webp') return isAnimatedWebp(buffer);
    return fmt === 'mp4' || fmt === 'webm' || fmt === 'mov';
}

function needsWhatsappMp4Transcode(fmt, probe, fromExternalApi = false) {
    if (fmt !== 'mp4') return true;
    if (!probe) return fromExternalApi;
    if (!probe.hasVideo) return true;
    if (probe.codec !== 'h264') return true;
    if (probe.pixFmt !== 'yuv420p') return true;
    if (probe.width % 2 !== 0 || probe.height % 2 !== 0) return true;
    return false;
}

function runFfmpeg(args, outPath, tempFiles = [], timeout = 45000) {
    return new Promise((resolve, reject) => {
        const worker = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args]);
        let log = '';
        let settled = false;
        let timedOut = false;

        const finish = (err, out) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanupFiles(tempFiles);
            if (err) reject(err);
            else resolve(out);
        };

        const timer = setTimeout(() => {
            timedOut = true;
            try { worker.kill('SIGKILL'); } catch {}
        }, timeout);

        worker.stderr?.on('data', (chunk) => { log += chunk.toString(); });
        worker.once('error', (err) => finish(err));
        worker.once('close', (code) => {
            if (timedOut) {
                return finish(new Error(`ffmpeg timeout setelah ${timeout}ms`));
            }
            if (code !== 0) {
                return finish(new Error(`ffmpeg exit ${code}: ${log.trim().slice(-200)}`));
            }
            try {
                if (!fs.existsSync(outPath)) return finish(new Error('ffmpeg tidak menghasilkan output'));
                const out = fs.readFileSync(outPath);
                if (!out.length) return finish(new Error('output ffmpeg kosong'));
                finish(null, out);
            } catch (err) {
                finish(err);
            }
        });
    });
}

async function convertToWhatsappMp4(videoOrImgBuffer, options = {}) {
    const {
        audioBuffer = null,
        sourceFormat = detectMediaFormat(videoOrImgBuffer),
        isStatic = false
    } = options;

    const hasAudio = Boolean(audioBuffer && audioBuffer.length > 0);
    const tag = randomUUID();
    const dir = os.tmpdir();
    const ext = EXT_BY_FORMAT[sourceFormat] || (isStatic ? 'png' : 'mp4');
    const vidPath = path.join(dir, `tomp4_v_${tag}.${ext}`);
    const audPath = hasAudio ? path.join(dir, `tomp4_a_${tag}.ogg`) : null;
    const outPath = path.join(dir, `tomp4_o_${tag}.mp4`);
    const tempFiles = [vidPath, outPath];
    if (audPath) tempFiles.push(audPath);

    try {
        fs.writeFileSync(vidPath, videoOrImgBuffer);
        if (hasAudio && audPath) fs.writeFileSync(audPath, audioBuffer);
    } catch (err) {
        cleanupFiles(tempFiles);
        throw err;
    }

    let inputArgs;
    if (isStatic || sourceFormat === 'png' || sourceFormat === 'jpeg') {
        inputArgs = ['-loop', '1', '-framerate', '15', '-i', vidPath];
    } else if (sourceFormat === 'gif') {
        inputArgs = hasAudio
            ? ['-f', 'gif', '-ignore_loop', '0', '-i', vidPath]
            : ['-f', 'gif', '-i', vidPath];
    } else if (sourceFormat === 'webp') {
        inputArgs = hasAudio ? ['-stream_loop', '-1', '-i', vidPath] : ['-i', vidPath];
    } else {
        inputArgs = hasAudio
            ? ['-stream_loop', '-1', '-fflags', '+genpts', '-i', vidPath]
            : ['-fflags', '+genpts', '-i', vidPath];
    }

    if (hasAudio && audPath) {
        inputArgs.push('-i', audPath);
    }

    const args = [
        ...inputArgs,
        '-map', '0:v:0',
        ...(hasAudio ? ['-map', '1:a:0'] : ['-an']),
        '-c:v', 'libx264',
        '-preset', 'veryfast',
        '-crf', '23',
        '-pix_fmt', 'yuv420p',
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1,format=yuv420p',
        ...(hasAudio ? ['-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2', '-shortest'] : []),
        '-movflags', '+faststart',
        outPath
    ];

    return await runFfmpeg(args, outPath, tempFiles);
}

async function convertLocalToMp4Source(buffer, { isLottie, inputAnimated }) {
    const errors = [];

    // 1. Coba stickerToMp4 terlebih dulu untuk non-Lottie
    if (!isLottie) {
        try {
            const mp4Buf = await stickerToMp4(buffer);
            if (mp4Buf?.length) {
                const fmt = detectMediaFormat(mp4Buf);
                const probe = await probeMedia(mp4Buf, fmt);
                if (!inputAnimated || isAnimatedOutput(mp4Buf, fmt, probe)) {
                    return { buffer: mp4Buf, format: fmt, probe, isStatic: false };
                }
                errors.push(`stickerToMp4 hanya menghasilkan 1 frame (fmt=${fmt})`);
            }
        } catch (err) {
            errors.push(`stickerToMp4: ${err?.message || err}`);
        }
    }

    // 2. Fallback animasi via stickerToGif (utama untuk Lottie & cadangan WebP animasi)
    try {
        const gifBuf = await stickerToGif(buffer);
        if (gifBuf?.length) {
            const fmt = detectMediaFormat(gifBuf);
            const probe = await probeMedia(gifBuf, fmt);
            if (!inputAnimated || isAnimatedOutput(gifBuf, fmt, probe)) {
                return { buffer: gifBuf, format: fmt, probe, isStatic: false };
            }
            errors.push(`stickerToGif hanya menghasilkan 1 frame (fmt=${fmt})`);
        }
    } catch (err) {
        errors.push(`stickerToGif: ${err?.message || err}`);
    }

    // 3. Cadangan WebP animasi langsung lewat sharp (tanpa langsung turun ke PNG statis)
    if (!isLottie && isAnimatedWebp(buffer)) {
        try {
            const sharpGif = await sharp(buffer, { animated: true }).gif().toBuffer();
            if (sharpGif?.length) {
                const fmt = detectMediaFormat(sharpGif);
                const probe = await probeMedia(sharpGif, fmt);
                if (isAnimatedOutput(sharpGif, fmt, probe)) {
                    return { buffer: sharpGif, format: fmt, probe, isStatic: false };
                }
                errors.push('sharp animated gif hanya menghasilkan 1 frame');
            }
        } catch (err) {
            errors.push(`sharp animated: ${err?.message || err}`);
        }
    }

    if (errors.length) {
        console.warn('tomp4: konversi animasi lokal gagal:', errors.join(' | '));
    }
    return null;
}

let handler = async (m, { conn, usedPrefix, command }) => {
    const q = m.quoted ? m.quoted : m;
    const stickerObj = getStickerObj(q);
    const mime = (q.msg || q).mimetype || q.mediaType || (stickerObj ? 'image/webp' : '');
    const isSticker = Boolean(stickerObj) || /sticker/i.test(q.mtype || '') || /webp|was/i.test(mime) || Boolean(q.isLottie);
    const cmd = command.toLowerCase();

    if (!isSticker) {
        await m.reply(`Reply sticker with command ${usedPrefix + command}`);
        return;
    }

    await m.reply(typeof wait !== 'undefined' ? wait : 'Tunggu sebentar...');
    let buffer;

    try {
        buffer = await q.download?.().catch(() => null);
        if ((!buffer || !buffer.length) && stickerObj && conn._client?.message?.downloadBytes) {
            const bytes = await conn._client.message.downloadBytes({ stickerMessage: stickerObj }).catch(() => null);
            if (bytes?.length) buffer = Buffer.from(bytes);
        }
        if (!buffer || !buffer.length) {
            await m.reply('Gagal mengunduh sticker.');
            return;
        }

        const isLottie = safeDetectKind(buffer) === STICKER_KIND.LOTTIE;
        const inputAnimated =
            isLottie ||
            Boolean(stickerObj?.isAnimated) ||
            Boolean(q?.isAnimated) ||
            detectMediaFormat(buffer) === 'gif' ||
            isAnimatedWebp(buffer);

        let audioBuffer = null;
        if (cmd === 'tomp4') {
            const embeddedAudio = extractEmbeddedAudio(q) || getSoundFromCache(q, m, buffer, stickerObj);
            if (embeddedAudio) {
                audioBuffer = await resolveAudioBuffer(conn, embeddedAudio);
            }
        }

        let success = false;
        let fromExternalApi = false;
        let finalBuffer = null;
        let finalFormat = 'unknown';
        let finalProbe = null;
        let isStaticSource = false;
        let filename = cmd === 'toimg' ? 'image.png' : cmd === 'tomp4' ? 'video.mp4' : 'animation.gif';
        let caption = '*DONE*';

        // Lewati API eksternal Betabotz untuk Lottie (.was)
        if (!isLottie) {
            try {
                const mediaUrl = await uploader(buffer);
                if (mediaUrl) {
                    const apikey = global.lann || '';
                    const endpoint = (cmd === 'togif' || cmd === 'tomp4') ? 'webp2mp4' : 'webp2png';
                    const apiUrl = `https://api.betabotz.eu.org/api/tools/${endpoint}?url=${encodeURIComponent(mediaUrl)}&apikey=${encodeURIComponent(apikey)}`;
                    const res = await fetchWithTimeout(apiUrl);
                    const json = res.ok ? await res.json().catch(() => null) : null;

                    if (json && json.status && json.result) {
                        const downloadRes = await fetchWithTimeout(json.result);
                        if (downloadRes.ok) {
                            const downloaded = await downloadRes.buffer();
                            const fmt = detectMediaFormat(downloaded);

                            if (cmd === 'tomp4') {
                                const probe = await probeMedia(downloaded, fmt);
                                const isValidContainer = ['mp4', 'gif', 'webm', 'mov'].includes(fmt);
                                const animatedOk = !inputAnimated || isAnimatedOutput(downloaded, fmt, probe);

                                if (isValidContainer && animatedOk) {
                                    finalBuffer = downloaded;
                                    finalFormat = fmt;
                                    finalProbe = probe;
                                    fromExternalApi = true;
                                    success = true;
                                } else {
                                    console.warn(`tomp4: hasil API Betabotz diabaikan (fmt=${fmt}, frames=${probe?.frames}, inputAnimated=${inputAnimated})`);
                                }
                            } else {
                                finalBuffer = downloaded;
                                finalFormat = fmt;
                                fromExternalApi = true;
                                success = true;
                            }
                        }
                    }
                }
            } catch (e) {
                console.warn('sticker: API Betabotz gagal/timeout, beralih ke konversi lokal...', e?.message || e);
            }
        }

        // Konversi lokal
        if (!success || !finalBuffer) {
            if (cmd === 'toimg') {
                if (isLottie) {
                    finalBuffer = await stickerToGif(buffer);
                    filename = 'animation.gif';
                } else {
                    finalBuffer = await stickerToImage(buffer);
                    filename = 'image.png';
                }
            } else if (cmd === 'togif') {
                finalBuffer = await stickerToGif(buffer);
                filename = 'animation.gif';
            } else {
                const localAnim = await convertLocalToMp4Source(buffer, { isLottie, inputAnimated });
                if (localAnim) {
                    finalBuffer = localAnim.buffer;
                    finalFormat = localAnim.format;
                    finalProbe = localAnim.probe;
                    isStaticSource = false;
                    filename = 'video.mp4';
                } else if (audioBuffer) {
                    // Fallback terakhir ke PNG statis hanya jika semua decoder animasi gagal atau stiker memang statis
                    const pngBuf = await stickerToImage(buffer).catch(() => sharp(buffer).png().toBuffer());
                    finalBuffer = pngBuf;
                    finalFormat = detectMediaFormat(pngBuf);
                    isStaticSource = true;
                    filename = 'video.mp4';
                    if (inputAnimated) {
                        caption = '*DONE*\n_(Catatan: animasi gagal di-decode, dikirim sebagai gambar statis + audio)_';
                    }
                } else {
                    throw new Error('Gagal mengonversi stiker menjadi MP4/GIF bergerak secara lokal.');
                }
            }
        }

        // Pastikan output .tomp4 selalu MP4 H.264 yuv420p + faststart yang asli (bukan GIF berlabel .mp4)
        if (cmd === 'tomp4' && finalBuffer?.length) {
            filename = 'video.mp4';
            if (finalFormat === 'unknown') {
                finalFormat = detectMediaFormat(finalBuffer);
            }

            if (audioBuffer?.length) {
                try {
                    finalBuffer = await convertToWhatsappMp4(finalBuffer, {
                        audioBuffer,
                        sourceFormat: finalFormat,
                        isStatic: isStaticSource
                    });
                } catch (muxErr) {
                    console.warn('tomp4: gagal mux audio, mencoba tanpa audio:', muxErr?.message || muxErr);
                    if (isStaticSource) throw muxErr;
                    finalBuffer = await convertToWhatsappMp4(finalBuffer, {
                        audioBuffer: null,
                        sourceFormat: finalFormat,
                        isStatic: false
                    });
                    caption = '*DONE*\n_(Catatan: audio stiker gagal digabung)_';
                }
            } else if (needsWhatsappMp4Transcode(finalFormat, finalProbe, fromExternalApi)) {
                finalBuffer = await convertToWhatsappMp4(finalBuffer, {
                    audioBuffer: null,
                    sourceFormat: finalFormat,
                    isStatic: isStaticSource
                });
            }
        }

        if (finalBuffer && finalBuffer.length) {
            await conn.sendFile(m.chat, finalBuffer, filename, caption, m);
        } else {
            await m.reply('❌ Error: Gagal mengonversi file, baik via server API maupun lokal.');
        }

    } catch (err) {
        console.error('sticker convert error:', err);
        let dbg = 'no-buffer';
        if (buffer && buffer.length) {
            try { fs.writeFileSync(path.join(os.tmpdir(), 'lottie-debug.bin'), buffer); } catch {}
            dbg = `kind=${safeDetectKind(buffer)} len=${buffer.length}`;
        }
        await m.reply(`An error occurred while processing your request.\n⚠️ ${String(err?.message || err).slice(0, 200)}\n${dbg}`);
    }
};

handler.before = async function (m) {
    if (!m) return;
    const audioInfo = extractEmbeddedAudio(m);
    if (audioInfo) {
        const stickerObj = getStickerObj(m);
        saveSoundCache(m, null, stickerObj, audioInfo);
    }
};

handler.help = ['toimg', 'togif', 'tomp4'];
handler.tags = ['tools'];
handler.command = /^(toimg|togif|tomp4)$/i;
handler.limit = true;

export default handler;