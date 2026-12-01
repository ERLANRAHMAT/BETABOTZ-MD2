const CHECK_COOLDOWN_MS = 10_000; // Cegah spam query saat grup ramai (10 detik)
const APPROVE_DELAY_MS = 2_500;  // Jeda aman antar-ACC jika request lebih dari 1

const autoAccState = globalThis.__zapoAutoAcc ??= {
    inProgress: new Set(),
    lastChecked: new Map(),
    hookedClients: new WeakSet()
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function processAutoAcc(conn, chatId, { bypassCooldown = false } = {}) {
    if (!conn || !chatId || !chatId.endsWith('@g.us')) return;

    const chat = global.db?.data?.chats?.[chatId];
    if (!chat?.autoacc) return;

    // Hindari eksekusi ganda secara bersamaan di grup yang sama
    if (autoAccState.inProgress.has(chatId)) return;

    const now = Date.now();
    const last = autoAccState.lastChecked.get(chatId) || 0;
    if (!bypassCooldown && now - last < CHECK_COOLDOWN_MS) return;

    autoAccState.inProgress.add(chatId);
    autoAccState.lastChecked.set(chatId, now);

    try {
        // Langsung ambil daftar pending request (tanpa cek joinApprovalMode)
        const pendingList = await conn.groupRequestParticipantsList(chatId).catch(() => []);
        if (!Array.isArray(pendingList) || pendingList.length === 0) return;

        for (let idx = 0; idx < pendingList.length; idx++) {
            const req = pendingList[idx];
            const targetJid = req?.jid || req?.requestor_pn || req?.requestor;
            if (!targetJid) continue;

            try {
                await conn.groupRequestParticipantsUpdate(chatId, [targetJid], 'approve');
            } catch (err) {
                console.warn(`[AUTOACC] Gagal ACC ${targetJid} di ${chatId}:`, err?.message || err);
            }

            // Request pertama langsung di-ACC tanpa jeda; jeda hanya jika ada antrean berikutnya
            if (idx < pendingList.length - 1) {
                await wait(APPROVE_DELAY_MS);
            }
        }
    } catch (e) {
        console.error('[AUTOACC ERROR]', e);
    } finally {
        autoAccState.inProgress.delete(chatId);
    }
}

function attachRealtimeListener(conn) {
    if (!conn?.ev || autoAccState.hookedClients.has(conn)) return;
    autoAccState.hookedClients.add(conn);

    // Tangkap event partisipan/request grup secara real-time tanpa menunggu pesan chat
    conn.ev.on('group-participants.update', async (ev) => {
        const groupId = ev?.id || ev?.jid;
        if (!groupId) return;
        await processAutoAcc(conn, groupId, { bypassCooldown: true });
    });

    conn.ev.on('group.join-request', async (ev) => {
        const groupId = ev?.id || ev?.jid || ev?.chat;
        if (!groupId) return;
        await processAutoAcc(conn, groupId, { bypassCooldown: true });
    });
}

if (global.conn) {
    attachRealtimeListener(global.conn);
}

export const before = async function (m, { conn, isBotAdmin }) {
    const sock = conn || global.conn;
    if (sock) attachRealtimeListener(sock);

    if (!m?.isGroup || !isBotAdmin) return;

    const chat = global.db?.data?.chats?.[m.chat];
    if (!chat?.autoacc) return;

    // Jika pesan merupakan notifikasi/stub grup, lewati cooldown agar langsung dicek
    const isSystemStub = Boolean(m.messageStubType);
    await processAutoAcc(sock, m.chat, { bypassCooldown: isSystemStub });
};