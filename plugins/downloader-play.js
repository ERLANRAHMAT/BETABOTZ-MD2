import axios from 'axios';

function parseDurationToSeconds(duration) {
    if (!duration || typeof duration !== 'string') return 0;
    const parts = duration.trim().split(':').map(Number);
    if (parts.some((n) => Number.isNaN(n))) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return parts[0] || 0;
}

function extractVideoId(input) {
    const match = String(input || '').match(
        /(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/
    );
    return match ? match[1] : null;
}

let handler = async (m, { conn, text }) => {
    if (!text) throw 'Enter Title / Link From YouTube!';
    try {
        const look = await searchYoutube(text);
        if (!Array.isArray(look) || look.length === 0) {
            throw new Error('Video/Audio Tidak Ditemukan');
        }

        const inputId = extractVideoId(text);
        const convert = (inputId && look.find((v) => v.videoId === inputId)) || look[0];
        if (!convert) throw new Error('Video/Audio Tidak Ditemukan');

        const durationSec = parseDurationToSeconds(convert.duration);
        if (convert.isLive || durationSec >= 3600) {
            return conn.reply(m.chat, 'Video is longer than 1 hour or is a live stream!', m);
        }

        const cleanUrl = convert.videoId
            ? `https://www.youtube.com/watch?v=${convert.videoId}`
            : convert.url;

        let audioData;
        try {
            audioData = await youtube(cleanUrl);
        } catch (e) {
            await conn.reply(m.chat, 'Please wait...', m);
            audioData = await youtube(cleanUrl);
        }

        const mp3Url = audioData?.result?.mp3;
        if (!mp3Url) {
            throw new Error(audioData?.message || 'Gagal mendapatkan link audio MP3');
        }

        let caption = '';
        caption += `∘ Title : ${convert.title || '-'}\n`;
        caption += `∘ Ext : Search\n`;
        caption += `∘ ID : ${convert.videoId || '-'}\n`;
        caption += `∘ Duration : ${convert.duration || 'Unknown'}\n`;
        caption += `∘ Viewers : ${convert.views ?? '-'}\n`;
        caption += `∘ Upload At : ${convert.published_at || '-'}\n`;
        caption += `∘ Author : ${convert.author?.name || '-'}\n`;
        caption += `∘ Channel : ${convert.author?.url || '-'}\n`;
        caption += `∘ Url : ${cleanUrl}\n`;
        caption += `∘ Description : ${convert.description || '-'}\n`;
        caption += `∘ Thumbnail : ${convert.thumbnail || '-'}`;

        await m.reply(caption);
        await conn.sendMessage(m.chat, {
            audio: {
                url: mp3Url
            },
            mimetype: 'audio/mpeg',
        }, {
            quoted: m
        });
    } catch (e) {
        conn.reply(m.chat, `*Error:* ` + (e?.message || e), m);
    }
};

handler.help = handler.command = ['play'];
handler.tags = ['internet', 'downloader'];
handler.limit = true;
export default handler;

async function searchYoutube(query) {
    const apiKey = typeof lann !== 'undefined' ? lann : (global.lann || '');
    const { data } = await axios.get('https://api.betabotz.eu.org/api/search/yts', {
        params: {
            apikey: apiKey,
            query
        },
        timeout: 15000
    });
    if (!data?.status || !Array.isArray(data?.result)) {
        throw new Error(data?.message || 'Gagal mencari video di YouTube');
    }
    return data.result;
}

async function youtube(url) {
    const apiKey = typeof lann !== 'undefined' ? lann : (global.lann || '');
    const { data } = await axios.get('https://api.betabotz.eu.org/api/download/yt', {
        params: {
            url,
            apikey: apiKey
        },
        timeout: 30000
    });
    return data;
}