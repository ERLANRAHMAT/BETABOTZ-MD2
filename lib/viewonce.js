import { proto } from "zapo-js"

const STORE_LIMIT = 3000
const RECENT_LIMIT = 400

const VIEW_ONCE_KEYS = new Set([
    "viewOnceMessage",
    "viewOnceMessageV2",
    "viewOnceMessageV2Extension"
])

const CONTAINER_KEYS = new Set([
    "ephemeralMessage",
    "documentWithCaptionMessage",
    "deviceSentMessage",
    "editedMessage",
    "associatedChildMessage",
    "groupStatusMessage",
    "groupStatusMessageV2",
    "botForwardedMessage",
    "lottieStickerMessage",
    "audioStickerMessage"
])

export const MEDIA_TYPES = new Set([
    "imageMessage",
    "videoMessage",
    "ptvMessage",
    "audioMessage",
    "stickerMessage",
    "documentMessage"
])

const state = globalThis.__zapoViewOnce ??= {
    byId: new Map(),
    byHash: new Map(),
    byThumb: new Map(),
    recent: [],
    sockets: new WeakSet()
}

const { byId, byHash, byThumb, recent, sockets } = state

function toBytes(value) {
    if (!value) return undefined
    if (value instanceof Uint8Array) return value
    if (typeof value === "string") {
        try {
            return Buffer.from(value, "base64")
        } catch {
            return undefined
        }
    }
    if (Array.isArray(value)) return Buffer.from(value)
    if (value.type === "Buffer" && Array.isArray(value.data)) return Buffer.from(value.data)
    if (typeof value === "object") {
        const keys = Object.keys(value)
        if (keys.length && keys.every(key => /^\d+$/.test(key))) {
            return Buffer.from(keys.sort((a, b) => Number(a) - Number(b)).map(key => value[key]))
        }
    }
    return undefined
}

function bytesToHex(value) {
    const bytes = toBytes(value)
    if (!bytes?.length) return ""
    return Buffer.from(bytes).toString("hex")
}

function thumbHex(value) {
    const bytes = toBytes(value)
    if (!bytes?.length) return ""
    return Buffer.from(bytes).toString("hex")
}

function findContentType(content) {
    if (!content || typeof content !== "object") return null
    return (
        Object.keys(content).find(
            key =>
                content[key] !== null &&
                content[key] !== undefined &&
                (key === "conversation" || key.includes("Message")) &&
                key !== "senderKeyDistributionMessage"
        ) ?? null
    )
}

/**
 * Buka semua lapisan envelope (view-once / ephemeral / deviceSent / edited)
 * lalu kembalikan tipe konten aslinya.
 */
export function parseViewOnce(message) {
    let current = message
    let isViewOnce = false
    const wrappers = []

    for (let depth = 0; current && typeof current === "object" && depth < 12; depth++) {
        const viewOnceKey = Object.keys(current).find(
            key => VIEW_ONCE_KEYS.has(key) && current[key]?.message
        )
        if (viewOnceKey) {
            isViewOnce = true
            wrappers.push(viewOnceKey)
            current = current[viewOnceKey].message
            continue
        }

        const containerKey = Object.keys(current).find(
            key => CONTAINER_KEYS.has(key) && current[key]?.message
        )
        if (containerKey) {
            current = current[containerKey].message
            continue
        }

        break
    }

    if (!current || typeof current !== "object") {
        return { content: null, type: null, body: null, isViewOnce, wrappers, hasKeys: false }
    }

    if (typeof current.conversation === "string") {
        return {
            content: current,
            type: "conversation",
            body: current.conversation,
            isViewOnce,
            wrappers,
            hasKeys: false
        }
    }

    const type = findContentType(current)
    const body = type ? current[type] : null
    if (body?.viewOnce === true || body?.viewOnce === 1) isViewOnce = true

    const hasKeys = Boolean(
        body &&
        typeof body === "object" &&
        body.mediaKey &&
        (body.directPath || body.url)
    )

    return {
        content: current,
        type,
        body,
        isViewOnce,
        wrappers,
        hasKeys
    }
}

function remember(record) {
    if (record.id) {
        byId.set(record.id, record)
        if (byId.size > STORE_LIMIT) byId.delete(byId.keys().next().value)
    }

    const hash = bytesToHex(record.parsed.body?.fileSha256)
    if (hash) {
        byHash.set(hash, record)
        if (byHash.size > STORE_LIMIT) byHash.delete(byHash.keys().next().value)
    }

    const thumb = thumbHex(record.parsed.body?.jpegThumbnail)
    if (thumb) {
        byThumb.set(thumb, record)
        if (byThumb.size > STORE_LIMIT) byThumb.delete(byThumb.keys().next().value)
    }

    recent.push(record)
    if (recent.length > RECENT_LIMIT) recent.shift()
}

/**
 * Simpan snapshot pesan yang masuk. Hanya disimpan kalau memang view-once,
 * supaya tidak menahan semua media di memori.
 */
export function saveViewOnceMessage(key, message, timestampSeconds) {
    if (!message || typeof message !== "object") return null

    const parsed = parseViewOnce(message)
    if (!parsed.isViewOnce || !parsed.type) return null

    const id = key?.id ?? null
    const existing = id ? byId.get(id) : null
    if (existing) {
        const existingParsed = parseViewOnce(existing.message)
        if (existingParsed.hasKeys && !parsed.hasKeys) return existing
    }

    const record = {
        id,
        key: key ?? null,
        chat: key?.remoteJid ?? null,
        message,
        parsed,
        parsedType: parsed.type,
        hasKeys: parsed.hasKeys,
        timestamp: Number(timestampSeconds ?? Math.floor(Date.now() / 1000))
    }

    remember(record)
    return record
}

/**
 * Pasang listener ke client zapo. Dipanggil dari index.js sebelum connect
 * supaya pesan view-once langsung terekam saat masuk.
 */
export function installViewOnce(client) {
    if (!client || typeof client.on !== "function") return
    if (sockets.has(client)) return
    sockets.add(client)

    client.on("message", event => {
        try {
            if (event?.message) {
                saveViewOnceMessage(event.key, event.message, event.timestampSeconds)
            }
        } catch {
            // jangan sampai hook snapshot mengganggu alur pesan utama
        }
    })
}

/**
 * Kumpulkan semua sumber yang mungkin berisi payload view-once untuk satu
 * pesan yang di-quote: store berdasar stanza id, isi quote, index hash,
 * index thumbnail, lalu buffer terbaru dengan tipe yang sama.
 */
export function collectViewOnceCandidates({ id, quotedMessage, chat }) {
    const results = []
    const seen = new Set()

    const push = (label, message, key = null) => {
        if (!message || typeof message !== "object" || seen.has(message)) return
        seen.add(message)
        const parsed = parseViewOnce(message)
        if (!parsed.content) return
        results.push({ label, message, key, parsed })
    }

    if (id) {
        const stored = byId.get(id)
        if (stored) push("store", stored.message, stored.key)
    }

    if (quotedMessage) push("quote", quotedMessage)

    const probe = quotedMessage ? parseViewOnce(quotedMessage) : null
    if (probe?.body && typeof probe.body === "object") {
        const hash = bytesToHex(probe.body.fileSha256)
        if (hash) {
            const stored = byHash.get(hash)
            if (stored) push("hash", stored.message, stored.key)
        }

        const thumb = thumbHex(probe.body.jpegThumbnail)
        if (thumb) {
            const stored = byThumb.get(thumb)
            if (stored) push("thumb", stored.message, stored.key)
        }
    }

    const type = results.find(item => item.parsed.type)?.parsed.type
    if (type) {
        for (let index = recent.length - 1; index >= 0; index--) {
            const stored = recent[index]
            if (stored.parsedType !== type || !stored.hasKeys) continue
            if (stored.chat && chat && stored.chat !== chat) continue
            push("recent", stored.message, stored.key)
            break
        }
    }

    return results
}

export function normalizeMediaBody(body) {
    const clean = { ...body }
    for (const field of ["mediaKey", "fileSha256", "fileEncSha256", "jpegThumbnail"]) {
        const bytes = toBytes(clean[field])
        if (bytes) clean[field] = bytes
    }
    return clean
}

/**
 * Spoof platform Android di ClientPayload. Ini trik yang sama dengan versi
 * Baileys: server mengirim payload view-once lengkap (bukan placeholder
 * "view_once") kalau client terlihat sebagai Android.
 */
function patchClientPayload() {
    try {
        const ClientPayload = proto?.ClientPayload
        if (!ClientPayload || ClientPayload.__zapoViewOncePatched) return
        if (typeof ClientPayload.encode !== "function") return

        const originalEncode = ClientPayload.encode
        ClientPayload.encode = function encode(message, writer) {
            try {
                if (message && !message.devicePairingData) {
                    if (message.userAgent) {
                        message.userAgent.platform = proto.ClientPayload.UserAgent.Platform.ANDROID
                        message.userAgent.osVersion = message.userAgent.osVersion || "13"
                    }
                    if ("webInfo" in message) delete message.webInfo
                }
            } catch {
                // biarkan payload asli kalau bentuknya tidak seperti yang diperkirakan
            }
            return originalEncode.call(this, message, writer)
        }

        ClientPayload.__zapoViewOncePatched = true
    } catch {
        // proto tidak tersedia: plugin tetap bisa jalan tanpa spoof
    }
}

patchClientPayload()