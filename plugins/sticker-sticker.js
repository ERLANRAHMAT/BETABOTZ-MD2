import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { proto } from '../lib/simple.js'
import { addExif } from '../lib/sticker.js'

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'
const MAX_SECONDS = 20
const WEBP_LIMIT = 980 * 1024 
const SCRATCH_DIR = path.join(process.cwd(), 'tmp', 'stca')
const OPUS_MIME = 'audio/ogg; codecs=opus'
const WEBP_MIME = 'image/webp'

const OPUS_ARGS = [
  '-vn',
  '-map_metadata', '-1',
  '-af', 'aresample=async=1:first_pts=0',
  '-c:a', 'libopus',
  '-b:a', '48k',
  '-vbr', 'on',
  '-ar', '48000',
  '-ac', '1',
  '-f', 'ogg'
]

const WEBP_PROFILES = [
  { size: 512, fps: 10, quality: 48 },
  { size: 384, fps: 9, quality: 38 },
  { size: 320, fps: 8, quality: 30 },
  { size: 256, fps: 7, quality: 25 }
]

function varint(value) {
  const bytes = []
  let rest = value
  do {
    const chunk = rest & 0x7f
    rest = Math.floor(rest / 128)
    bytes.push(rest ? chunk | 0x80 : chunk)
  } while (rest)
  return bytes
}

function lengthDelimited(id, payload) {
  return Uint8Array.from([...varint((id << 3) | 2), ...varint(payload.length), ...payload])
}

function transcode(source, recipe, extension, timeout = 60000) {
  fs.mkdirSync(SCRATCH_DIR, { recursive: true })
  const tag = randomUUID()
  const inFile = path.join(SCRATCH_DIR, `${tag}.src`)
  const outFile = path.join(SCRATCH_DIR, `${tag}.${extension}`)
  fs.writeFileSync(inFile, source)

  return new Promise((resolve, reject) => {
    const worker = spawn(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-threads', '1',
      '-i', inFile,
      ...recipe,
      outFile
    ])

    let log = ''
    let settled = false

    const settle = (error, output) => {
      if (settled) return
      settled = true
      clearTimeout(guard)
      for (const file of [inFile, outFile]) {
        try { fs.unlinkSync(file) } catch {}
      }
      if (error) reject(error)
      else resolve(output)
    }

    const guard = setTimeout(() => {
      try { worker.kill('SIGKILL') } catch {}
    }, timeout)

    worker.stderr?.on('data', (chunk) => { log += chunk.toString() })
    worker.once('error', (error) => settle(error))
    worker.once('close', (code) => {
      if (code !== 0) {
        const tail = log.trim().slice(-180)
        return settle(new Error(`ffmpeg exit ${code}${tail ? ': ' + tail : ''}`))
      }
      try {
        if (!fs.existsSync(outFile)) return settle(new Error('ffmpeg tidak menghasilkan berkas'))
        settle(null, fs.readFileSync(outFile))
      } catch (error) {
        settle(error)
      }
    })
  })
}

function motionRecipe({ size, fps, quality }) {
  const padFilter = `scale=${size}:${size}:force_original_aspect_ratio=decrease,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`
  return [
    '-t', String(MAX_SECONDS),
    '-an',
    '-vf', `fps=${fps},${padFilter},format=yuva420p`,
    '-c:v', 'libwebp',
    '-lossless', '0',
    '-q:v', String(quality),
    '-loop', '0',
    '-f', 'webp'
  ]
}

const toMotion = (source, profile) => transcode(source, motionRecipe(profile), 'webp', 60000)

async function siftAudio(source) {
  try {
    const output = await transcode(source, ['-t', String(MAX_SECONDS), ...OPUS_ARGS], 'ogg', 45000)
    return output?.length ? output : null
  } catch {
    return null
  }
}

function looksWebp(buffer) {
  return Buffer.isBuffer(buffer) &&
    buffer.length > 29 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP'
}

function inspectWebp(buffer) {
  if (!looksWebp(buffer)) throw new Error('Hasil konversi bukan WebP yang sah')
  switch (buffer.toString('latin1', 12, 16)) {
    case 'VP8 ':
      return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff, animated: false }
    case 'VP8L':
      return {
        width: 1 + (buffer[21] | ((buffer[22] & 0x3f) << 8)),
        height: 1 + ((buffer[22] >> 6) | (buffer[23] << 2) | ((buffer[24] & 0x0f) << 10)),
        animated: false
      }
    case 'VP8X':
      return {
        width: 1 + buffer.readUIntLE(24, 3),
        height: 1 + buffer.readUIntLE(27, 3),
        animated: (buffer[20] & 2) !== 0
      }
    default:
      throw new Error('Chunk WebP tidak dikenali')
  }
}

async function stampExif(buffer) {
  try {
    if (!looksWebp(buffer)) return buffer
    const stamped = await addExif(buffer, global.packname, global.author)
    return looksWebp(stamped) ? stamped : buffer
  } catch {
    return buffer
  }
}

async function buildMotionSticker(source) {
  const raw = Buffer.from(source)
  let bestBytes = null

  for (const profile of WEBP_PROFILES) {
    const encoded = await toMotion(raw, profile)
    const stamped = await stampExif(encoded)
    bestBytes = stamped.length <= WEBP_LIMIT ? stamped : encoded
    if (bestBytes.length <= WEBP_LIMIT) break
  }

  return { bytes: bestBytes, meta: inspectWebp(bestBytes) }
}

async function deliverStickerAudio(conn, chat, origin, sticker) {
  if (!sticker.track?.length) {
    await conn.sendMessage(chat, { sticker: sticker.bytes, mimetype: WEBP_MIME }, { quoted: origin })
    return
  }

  const bridge = conn._client
  const [sound, visual] = await Promise.all([
    bridge.message.upload(sticker.track, { type: 'audio' }),
    bridge.message.upload(sticker.bytes, { type: 'image' })
  ])

  const durationSec = Math.min(MAX_SECONDS, Math.ceil(Number(sticker.seconds || 0))) || undefined
  const soundMessage = proto.Message.AudioMessage.encode({
    ...sound,
    mimetype: OPUS_MIME,
    ...(durationSec ? { seconds: durationSec } : {}),
    ptt: true
  }).finish()

  await conn.sendMessage(chat, {
    stickerMessage: {
      ...visual,
      mimetype: WEBP_MIME,
      width: sticker.meta.width,
      height: sticker.meta.height,
      isAnimated: sticker.meta.animated,
      $unknowns: [lengthDelimited(26, soundMessage)]
    }
  }, { quoted: origin })
}

let handler = async (m, { conn, command, usedPrefix }) => {
  const q = m.quoted ? m.quoted : m
  const payload = q.msg || q
  const mime = payload.mimetype || ''
  const mtype = q.mtype || ''
  const isSoundCmd = /^(sa|saudio|stcaudio|stikeraudio)$/i.test(command)

  const isVideo = mime.startsWith('video/') || mtype === 'videoMessage'
  const isImage = (mime.startsWith('image/') && !mime.includes('webp')) || mtype === 'imageMessage'

  if (isSoundCmd && isVideo) {
    const seconds = Number(payload.seconds || 0)
    if (seconds > MAX_SECONDS) {
      return m.reply(`Maksimal durasi video untuk stiker audio adalah ${MAX_SECONDS} detik!`)
    }

    const raw = await q.download()
    if (!raw?.length) throw new Error('Video gagal diunduh.')

    if (global.stiker_wait) m.reply(global.stiker_wait)

    const [sticker, track] = await Promise.all([
      buildMotionSticker(raw),
      siftAudio(raw)
    ])

    await deliverStickerAudio(conn, m.chat, m, {
      bytes: sticker.bytes,
      meta: sticker.meta,
      track,
      seconds
    })

    if (!track) {
      await m.reply('Video ini tanpa suara, jadi dikirim sebagai stiker biasa.')
    }
    return
  }

  if (isImage) {
    const media = await q.download()
    if (global.stiker_wait) m.reply(global.stiker_wait)
    const encmedia = await conn.sendImageAsSticker(m.chat, media, m, {
      packname: global.packname,
      author: global.author
    })
    if (typeof encmedia === 'string' && fs.existsSync(encmedia)) fs.unlinkSync(encmedia)
    return
  }

  if (isVideo) {
    if (Number(payload.seconds || 0) > 7) return m.reply('maksimal 6 detik!')
    const media = await q.download()
    if (global.stiker_wait) m.reply(global.stiker_wait)
    const encmedia = await conn.sendVideoAsSticker(m.chat, media, m, {
      packname: global.packname,
      author: global.author
    })
    if (typeof encmedia === 'string' && fs.existsSync(encmedia)) fs.unlinkSync(encmedia)
    return
  }

  if (isSoundCmd) {
    throw `Kirim/Balas Video Bersuara Dengan Caption ${usedPrefix + command}\nDurasi Video Maksimal ${MAX_SECONDS} Detik`
  }

  throw `Kirim Gambar/Video Dengan Caption ${usedPrefix + command}\nDurasi Video 1-6 Detik`
}

handler.help = ['sticker', 'sa']
handler.tags = ['sticker']
handler.command = /^(stiker|s|sticker|sa|saudio|stcaudio|stikeraudio)$/i
handler.limit = true

export default handler