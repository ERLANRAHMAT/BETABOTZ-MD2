let handler = m => m

const stickerTypes = ['stickerMessage', 'lottieStickerMessage', 'audioStickerMessage']

const wrapperKeys = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'deviceSentMessage',
  'associatedChildMessage',
  'editedMessage',
  'groupStatusMessage',
  'groupStatusMessageV2',
]

const hasStickerContent = (msg, depth = 0) => {
  if (!msg || typeof msg !== 'object' || depth > 5) return false
  if (stickerTypes.some(type => Boolean(msg[type]))) return true

  for (const wrapper of wrapperKeys) {
    const inner = msg[wrapper]?.message
    if (inner && hasStickerContent(inner, depth + 1)) return true
  }

  const edited = msg.protocolMessage?.editedMessage
  if (edited && hasStickerContent(edited, depth + 1)) return true

  return false
}

const isStickerMessage = (m) => {
  if (stickerTypes.includes(m.mtype)) return true
  if (hasStickerContent(m.message)) return true
  if (m.msg?.message && hasStickerContent(m.msg.message)) return true
  return false
}

handler.before = function (m, { isAdmin, isBotAdmin }) {
  let chat = global.db.data.chats[m.chat]
  const detected = isStickerMessage(m)

  // === LOG SEMENTARA ===
  if (detected || m.mtype === 'messageContextInfo') {
    console.log('[antisticker:dbg]', {
      id: m.id,
      mtype: m.mtype,
      msgKeys: Object.keys(m.message || {}),
      antiSticker: chat?.antiSticker,
      detected,
      isAdmin,
      isBotAdmin,
      isZapo: m.isZapo,
      fromMe: m.fromMe,
      sender: m.sender,
      participant: m.key?.participant,
    })
    if (!detected) {
      console.dir(m.message, { depth: 6 })
    }
  }
  // ========================================================

  if (m.isZapo && m.fromMe) return true
  if (!chat?.antiSticker) return true
  if (!detected) return true

  if (isAdmin || !isBotAdmin) {
    console.log(`[antisticker] skip ${m.id} mtype=${m.mtype} isAdmin=${isAdmin} isBotAdmin=${isBotAdmin}`)
    return true
  }

  const deleteKey = {
    remoteJid: m.key?.remoteJid || m.chat,
    fromMe: Boolean(m.key?.fromMe),
    id: m.key?.id || m.id,
  }
  if (!deleteKey.fromMe && (m.key?.participant || m.sender)) {
    deleteKey.participant = m.key?.participant || m.sender
  }

  this.sendMessage(m.chat, { delete: deleteKey })
    .catch(e => console.error(`[antisticker] gagal hapus ${m.id}:`, e?.message || e))

  return true
}

handler.group = true
export default handler