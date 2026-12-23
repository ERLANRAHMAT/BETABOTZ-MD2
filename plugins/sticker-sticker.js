import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { addExif } from '../lib/sticker.js'
import { detectVideoCrop } from '../lib/video-crop.js'

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'
const MAX_SECONDS = 20
const WEBP_LIMIT = 980 * 1024
const STATIC_WEBP_LIMIT = 100 * 1024 
const IMAGE_INNER = 496              
const PROXY_MAX = 640                
const ALPHA_THRESHOLD = 32          
const SCRATCH_DIR = path.join(process.cwd(), 'tmp', 'sticker')

const STATIC_QUALITIES = [88, 78, 66, 52, 40]
const WEBP_PROFILES = [
  { fps: 12, quality: 45, comp: 1 }, // 1-6 detik
  { fps: 10, quality: 22, comp: 1 }, // 7-12 detik (sweet spot 1x render dari tes 12312.mp4)
  { fps: 8,  quality: 16, comp: 1 }, // 13-20 detik
  { fps: 6,  quality: 10, comp: 1 }  // Fallback video sangat ramai
]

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
    ])

    const chunks = []
    let totalLen = 0
    let settled = false
    const maxBytes = 4 * 1024 * 1024

    const done = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    const timer = setTimeout(() => {
      try { worker.kill('SIGKILL') } catch {}
      done(null)
    }, 15000)

    worker.stdout.on('data', (chunk) => {
      totalLen += chunk.length
      if (totalLen > maxBytes) {
        try { worker.kill('SIGKILL') } catch {}
        return done(null)
      }
      chunks.push(chunk)
    })

    worker.once('error', () => done(null))
    worker.once('close', (code) => {
      if (code !== 0 || !chunks.length) return done(null)

      try {
        const buf = Buffer.concat(chunks)
        const marker = Buffer.from('ENDHDR\n')
        const headerEnd = buf.subarray(0, 256).indexOf(marker)
        if (headerEnd === -1) return done(null)

        const header = buf.subarray(0, headerEnd).toString('ascii')
        const width = Number(header.match(/^WIDTH\s+(\d+)/m)?.[1] || 0)
        const height = Number(header.match(/^HEIGHT\s+(\d+)/m)?.[1] || 0)
        const depth = Number(header.match(/^DEPTH\s+(\d+)/m)?.[1] || 0)
        if (!width || !height || width < 16 || height < 16 || depth !== 4) return done(null)

        const pixels = buf.subarray(headerEnd + marker.length)
        const total = width * height
        if (pixels.length < total * 4) return done(null)

        // Tandai piksel solid (alpha > ALPHA_THRESHOLD)
        const mask = new Uint8Array(total)
        let opaqueCount = 0
        for (let i = 0; i < total; i++) {
          if (pixels[i * 4 + 3] > ALPHA_THRESHOLD) {
            mask[i] = 1
            opaqueCount++
          }
        }

        // Jika gambar penuh tanpa latar transparan (mis. foto JPG biasa), jangan di-crop
        if (opaqueCount === 0 || opaqueCount > total * 0.99) return done(null)

        // Buang titik nyasar kecil terisolasi dengan BFS 8-arah
        const visited = new Uint8Array(total)
        const queue = new Int32Array(total)
        const minComponentPixels = Math.max(16, Math.round(total * 0.00005)) // ~20 px di proxy 640x640

        let minX = width
        let minY = height
        let maxX = -1
        let maxY = -1
        let keptPixels = 0

        for (let i = 0; i < total; i++) {
          if (!mask[i] || visited[i]) continue

          let head = 0
          let tail = 0
          queue[tail++] = i
          visited[i] = 1

          let cMinX = width
          let cMinY = height
          let cMaxX = -1
          let cMaxY = -1

          while (head < tail) {
            const idx = queue[head++]
            const x = idx % width
            const y = (idx - x) / width

            if (x < cMinX) cMinX = x
            if (x > cMaxX) cMaxX = x
            if (y < cMinY) cMinY = y
            if (y > cMaxY) cMaxY = y

            for (let dy = -1; dy <= 1; dy++) {
              const ny = y + dy
              if (ny < 0 || ny >= height) continue
              const rowOffset = ny * width
              for (let dx = -1; dx <= 1; dx++) {
                if (dx === 0 && dy === 0) continue
                const nx = x + dx
                if (nx < 0 || nx >= width) continue
                const nIdx = rowOffset + nx
                if (mask[nIdx] && !visited[nIdx]) {
                  visited[nIdx] = 1
                  queue[tail++] = nIdx
                }
              }
            }
          }

          if (tail >= minComponentPixels) {
            keptPixels += tail
            if (cMinX < minX) minX = cMinX
            if (cMaxX > maxX) maxX = cMaxX
            if (cMinY < minY) minY = cMinY
            if (cMaxY > maxY) maxY = cMaxY
          }
        }

        if (!keptPixels || maxX < minX || maxY < minY) return done(null)

        // Sisakan margin pengaman 2 px di proxy agar anti-aliasing tepi tidak ikut terpotong
        const pad = 2
        const sx = Math.max(0, minX - pad)
        const sy = Math.max(0, minY - pad)
        const ex = Math.min(width - 1, maxX + pad)
        const ey = Math.min(height - 1, maxY + pad)

        // Kalau gambar memang sudah rapat di tepi, lewati proses crop
        if (sx <= 2 && sy <= 2 && ex >= width - 3 && ey >= height - 3) return done(null)

        // Konversi ke rasio [0..1] dan floor agar trunc(iw*rx)+trunc(iw*rw) tidak pernah melebihi iw
        const rx = Math.floor((sx / width) * 1e6) / 1e6
        const ry = Math.floor((sy / height) * 1e6) / 1e6
        const rw = Math.min(
          Math.floor((1 - rx) * 1e6) / 1e6,
          Math.floor(((ex - sx + 1) / width) * 1e6) / 1e6
        )
        const rh = Math.min(
          Math.floor((1 - ry) * 1e6) / 1e6,
          Math.floor(((ey - sy + 1) / height) * 1e6) / 1e6
        )

        if (rw * width < 4 || rh * height < 4) return done(null)
        done({ rx, ry, rw, rh })
      } catch {
        done(null)
      }
    })
  })
}

function transcodeImage(inFile, quality, crop) {
  const outFile = path.join(SCRATCH_DIR, `${randomUUID()}.webp`)
  const inner = crop ? IMAGE_INNER : 512

  const filter = [
    ...(crop ? [`crop=trunc(iw*${crop.rw}):trunc(ih*${crop.rh}):trunc(iw*${crop.rx}):trunc(ih*${crop.ry})`] : []),
    `scale=${inner}:${inner}:force_original_aspect_ratio=decrease:flags=lanczos`,
    'pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000',
    'format=rgba'
  ].join(',')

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
    ])

    let log = ''
    let settled = false
    const timer = setTimeout(() => {
      try { worker.kill('SIGKILL') } catch {}
    }, 30000)

    const finish = (error, output) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { fs.unlinkSync(outFile) } catch {}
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

async function makeImageSticker(source) {
  fs.mkdirSync(SCRATCH_DIR, { recursive: true })
  const inFile = path.join(SCRATCH_DIR, `${randomUUID()}.src`)
  fs.writeFileSync(inFile, source)

  try {
    const crop = await detectImageCrop(inFile)
    let bestBytes = null

    for (const quality of STATIC_QUALITIES) {
      const encoded = await transcodeImage(inFile, quality, crop)
      const stamped = await stampExif(encoded)
      bestBytes = stamped.length <= STATIC_WEBP_LIMIT ? stamped : encoded
      if (bestBytes.length <= STATIC_WEBP_LIMIT) break
    }

    return bestBytes
  } finally {
    try { fs.unlinkSync(inFile) } catch {}
  }
}

function transcode(source, profile, crop) {
  fs.mkdirSync(SCRATCH_DIR, { recursive: true })
  const tag = randomUUID()
  const inFile = path.join(SCRATCH_DIR, `${tag}.src`)
  const outFile = path.join(SCRATCH_DIR, `${tag}.webp`)
  fs.writeFileSync(inFile, source)

  const filter = [
    ...(crop ? [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`] : []),
    `fps=${profile.fps}`,
    'scale=512:512:force_original_aspect_ratio=decrease:flags=bilinear',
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
      '-compression_level', '1',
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
    const sticker = await makeImageSticker(media)
    await conn.sendMessage(m.chat, { sticker, mimetype: 'image/webp' }, { quoted: m })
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
    await conn.sendMessage(m.chat, { sticker, mimetype: 'image/webp' }, { quoted: m })
    return
  }

  throw `Kirim atau balas gambar/video/GIF dengan caption ${usedPrefix + command}\nDurasi video maksimal ${MAX_SECONDS} detik`
}

handler.help = ['sticker']
handler.tags = ['sticker']
handler.command = /^(stiker|s|sticker)$/i
handler.limit = true

export default handler