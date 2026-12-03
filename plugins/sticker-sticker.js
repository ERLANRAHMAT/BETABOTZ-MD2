import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { addExif } from '../lib/sticker.js'
import { detectVideoCrop } from '../lib/video-crop.js'

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'
const MAX_SECONDS = 20
const WEBP_LIMIT = 980 * 1024
const SCRATCH_DIR = path.join(process.cwd(), 'tmp', 'sticker')
const WEBP_PROFILES = [
  { inner: 512, fps: 15, quality: 62 },
  { inner: 480, fps: 12, quality: 52 },
  { inner: 420, fps: 12, quality: 44 },
  { inner: 360, fps: 10, quality: 38 },
  { inner: 320, fps: 10, quality: 32 }
]

function transcode(source, profile, crop) {
  fs.mkdirSync(SCRATCH_DIR, { recursive: true })
  const tag = randomUUID()
  const inFile = path.join(SCRATCH_DIR, `${tag}.src`)
  const outFile = path.join(SCRATCH_DIR, `${tag}.webp`)
  fs.writeFileSync(inFile, source)

  const filter = [
    ...(crop ? [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`] : []),
    `fps=${profile.fps}`,
    `scale=${profile.inner}:${profile.inner}:force_original_aspect_ratio=decrease:flags=lanczos`,
    'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
    'format=yuva420p'
  ].join(',')

  return new Promise((resolve, reject) => {
    const worker = spawn(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-threads', '2',
      '-i', inFile,
      '-t', String(MAX_SECONDS),
      '-an',
      '-vf', filter,
      '-c:v', 'libwebp',
      '-lossless', '0',
      '-compression_level', '4',
      '-q:v', String(profile.quality),
      '-loop', '0',
      '-f', 'webp',
      outFile
    ])

    let log = ''
    let settled = false
    const timer = setTimeout(() => {
      try { worker.kill('SIGKILL') } catch {}
    }, 60000)

    const finish = (error, output) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const file of [inFile, outFile]) {
        try { fs.unlinkSync(file) } catch {}
      }
      if (error) reject(error)
      else resolve(output)
    }

    worker.stderr?.on('data', chunk => { log += chunk.toString() })
    worker.once('error', error => finish(error))
    worker.once('close', code => {
      if (code !== 0) {
        const tail = log.trim().slice(-180)
        return finish(new Error(`ffmpeg exit ${code}${tail ? ': ' + tail : ''}`))
      }
      try {
        if (!fs.existsSync(outFile)) return finish(new Error('ffmpeg tidak menghasilkan berkas'))
        finish(null, fs.readFileSync(outFile))
      } catch (error) {
        finish(error)
      }
    })
  })
}

async function stampExif(buffer) {
  try {
    const stamped = await addExif(buffer, global.packname, global.author)
    return Buffer.isBuffer(stamped) ? stamped : buffer
  } catch {
    return buffer
  }
}

async function makeVideoSticker(source) {
  const crop = await detectVideoCrop(source, { ffmpeg: FFMPEG, scratchDir: SCRATCH_DIR })
  let bestBytes
  for (const profile of WEBP_PROFILES) {
    const encoded = await transcode(source, profile, crop)
    const stamped = await stampExif(encoded)
    bestBytes = stamped.length <= WEBP_LIMIT ? stamped : encoded
    if (bestBytes.length <= WEBP_LIMIT) break
  }
  return bestBytes
}

let handler = async (m, { conn, usedPrefix, command }) => {
  const q = m.quoted || m
  const payload = q.msg || q
  const mime = payload.mimetype || ''
  const mtype = q.mtype || ''
  const isGif = mime === 'image/gif'
  const isVideo = mime.startsWith('video/') || mtype === 'videoMessage' || isGif
  const isImage = !isGif && (
    (mime.startsWith('image/') && !mime.includes('webp')) ||
    mtype === 'imageMessage'
  )

  if (isImage) {
    const media = await q.download()
    if (!media?.length) throw new Error('Gambar gagal diunduh.')
    if (global.stiker_wait) await m.reply(global.stiker_wait)
    const encmedia = await conn.sendImageAsSticker(m.chat, media, m, {
      packname: global.packname,
      author: global.author
    })
    if (typeof encmedia === 'string' && fs.existsSync(encmedia)) fs.unlinkSync(encmedia)
    return
  }

  if (isVideo) {
    if (Number(payload.seconds || 0) > MAX_SECONDS) {
      return m.reply(`Maksimal durasi video/GIF untuk stiker adalah ${MAX_SECONDS} detik!`)
    }
    const media = await q.download()
    if (!media?.length) throw new Error('Video/GIF gagal diunduh.')
    if (global.stiker_wait) await m.reply(global.stiker_wait)
    const sticker = await makeVideoSticker(media)
    await conn.sendMessage(m.chat, { sticker }, { quoted: m })
    return
  }

  throw `Kirim atau balas gambar/video/GIF dengan caption ${usedPrefix + command}\nDurasi video maksimal ${MAX_SECONDS} detik`
}

handler.help = ['sticker']
handler.tags = ['sticker']
handler.command = /^(stiker|s|sticker)$/i
handler.limit = true

export default handler
