import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const CROP_DETECT_FRAMES = 24

export function detectVideoCrop(source, { ffmpeg, scratchDir }) {
  fs.mkdirSync(scratchDir, { recursive: true })
  const inFile = path.join(scratchDir, `${randomUUID()}.crop.src`)
  fs.writeFileSync(inFile, source, { mode: 0o600 })

  return new Promise((resolve, reject) => {
    const worker = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'info', '-nostdin',
      '-threads', '2',
      '-i', inFile,
      '-map', '0:v:0',
      '-vf', 'cropdetect=limit=0.1:round=2:skip=2',
      '-frames:v', String(CROP_DETECT_FRAMES),
      '-an', '-f', 'null', '-'
    ])

    let log = ''
    let settled = false

    const settle = (error, crop) => {
      if (settled) return
      settled = true
      clearTimeout(guard)
      try {
        fs.unlinkSync(inFile)
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') {
          error = error
            ? new AggregateError([error, cleanupError], 'Gagal membersihkan berkas deteksi crop')
            : cleanupError
        }
      }
      if (error) reject(error)
      else resolve(crop)
    }

    const guard = setTimeout(() => worker.kill('SIGKILL'), 15_000)
    worker.stderr?.on('data', (chunk) => { log += chunk.toString() })
    worker.once('error', (error) => settle(error))
    worker.once('close', (code) => {
      if (code !== 0) {
        const tail = log.trim().slice(-180)
        return settle(new Error(`ffmpeg cropdetect exit ${code}${tail ? ': ' + tail : ''}`))
      }

      const candidates = [...log.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)]
        .map((match) => ({
          width: Number(match[1]),
          height: Number(match[2]),
          x: Number(match[3]),
          y: Number(match[4])
        }))
      if (!candidates.length) return settle(null, null)

      const counts = new Map()
      for (const crop of candidates) {
        const key = `${crop.width}:${crop.height}:${crop.x}:${crop.y}`
        const entry = counts.get(key) || { crop, count: 0 }
        entry.count++
        counts.set(key, entry)
      }

      const crop = [...counts.values()].sort((a, b) =>
        b.count - a.count ||
        (b.crop.width * b.crop.height) - (a.crop.width * a.crop.height)
      )[0].crop
      settle(null, crop)
    })
  })
}
