import os from "node:os";

const REPORT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20 * 1000;
const DEFAULT_CMS_URL = "https://bot.aniqu.biz.id";

let connection;
let observedConnection;
let isConnected = false;
let interval;
let requestInFlight = false;
let configurationWarningShown = false;

function reportConfigurationError(message) {
  if (configurationWarningShown) return;
  console.error(`[ANIQU STATUS] ${message}`);
  configurationWarningShown = true;
}

function getConfiguration() {
  const apiKey = process.env.ANIQU_BOT_API_KEY?.trim();
  const ownerBotNumber = process.env.ANIQU_OWNERBOT_NUMBER?.trim();
  const botNumber = process.env.ANIQU_BOT_NUMBER?.trim();
  const cmsUrl = process.env.ANIQU_BOT_CMS_URL?.trim() || DEFAULT_CMS_URL;

  if (!apiKey || !ownerBotNumber || !botNumber) {
    reportConfigurationError(
      "Laporan status tidak aktif. Atur ANIQU_BOT_API_KEY, ANIQU_OWNERBOT_NUMBER, dan ANIQU_BOT_NUMBER di .env.",
    );
    return null;
  }
  if (apiKey.length > 256 || !/^[+0-9][0-9\s().-]{7,31}$/.test(ownerBotNumber) ||
      !/^[+0-9][0-9\s().-]{7,31}$/.test(botNumber)) {
    reportConfigurationError("Konfigurasi API key atau nomor bot tidak valid.");
    return null;
  }

  let baseUrl;
  try {
    baseUrl = new URL(cmsUrl);
  } catch {
    reportConfigurationError("ANIQU_BOT_CMS_URL bukan URL yang valid.");
    return null;
  }
  if (baseUrl.protocol !== "https:" || baseUrl.username || baseUrl.password) {
    reportConfigurationError("ANIQU_BOT_CMS_URL harus menggunakan HTTPS.");
    return null;
  }
  baseUrl.pathname = `${baseUrl.pathname.replace(/\/+$/, "")}/api/uploadDataBot`;
  baseUrl.search = "";
  baseUrl.hash = "";

  return { apiKey, ownerBotNumber, botNumber, endpoint: baseUrl };
}

function countEntries(value) {
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === "object") return Object.keys(value).length;
  return 0;
}

function summarizeDatabase(database) {
  if (!database || typeof database !== "object" || Array.isArray(database)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(database).map(([name, collection]) => [
      name,
      { count: countEntries(collection) },
    ]),
  );
}

function getBotNumberFromConnection(conn) {
  const jid = conn?.user?.jid || conn?.user?.id;
  if (typeof jid !== "string") return "";
  return jid.replace(/:\d+@/, "@").split("@", 1)[0].replace(/\D/g, "");
}

function normalizePhoneNumber(value) {
  const digits = value.replace(/\D/g, "");
  return digits.startsWith("0") ? `62${digits.slice(1)}` : digits;
}

async function reportStatus() {
  if (requestInFlight) return { success: false, reason: "busy" };
  const config = getConfiguration();
  if (!config) return { success: false, reason: "configuration" };

  const connectedBotNumber = getBotNumberFromConnection(connection);
  if (!connectedBotNumber) return { success: false, reason: "not-connected" };
  if (normalizePhoneNumber(connectedBotNumber) !== normalizePhoneNumber(config.botNumber)) {
    console.error(
      "[ANIQU STATUS] Nomor ANIQU_BOT_NUMBER tidak cocok dengan nomor sesi WhatsApp. Laporan dilewati.",
    );
    return { success: false, reason: "bot-number-mismatch" };
  }

  const totalMemory = os.totalmem();
  const freeMemory = os.freemem();
  const body = {
    bot_number: config.botNumber,
    owner_number: config.ownerBotNumber,
    timestamp: Date.now(),
    bot_status: {
      online: isConnected,
      uptime_seconds: Math.floor(process.uptime()),
      platform: os.platform(),
      architecture: os.arch(),
      memory: {
        total_mb: Math.round(totalMemory / 1048576),
        used_mb: Math.round((totalMemory - freeMemory) / 1048576),
        free_mb: Math.round(freeMemory / 1048576),
      },
      limit_system_active: typeof global.limitUsed === "boolean"
        ? global.limitUsed
        : true,
    },
    full_database: summarizeDatabase(global.db?.data),
  };

  const endpoint = new URL(config.endpoint);
  endpoint.searchParams.set("nomorowner", config.ownerBotNumber);

  requestInFlight = true;
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": config.apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.success !== true) {
      throw new Error(
        typeof result?.message === "string"
          ? result.message
          : `Server menolak laporan (HTTP ${response.status}).`,
      );
    }
    console.info("[ANIQU STATUS] Statistik bot berhasil dikirim.");
    return { success: true };
  } catch (error) {
    console.error(
      "[ANIQU STATUS] Gagal mengirim statistik bot:",
      error instanceof Error ? error.message : error,
    );
    return { success: false, reason: "request-failed" };
  } finally {
    requestInFlight = false;
  }
}

export function uploadBotStatusNow() {
  return reportStatus();
}

export function startBotStatusReporter(conn) {
  connection = conn;
  if (observedConnection !== conn) {
    observedConnection = conn;
    isConnected = Boolean(getBotNumberFromConnection(conn));
    conn?.ev?.on?.("connection.update", (update) => {
      if (connection !== conn) return;
      if (update?.connection === "open") isConnected = true;
      if (update?.connection === "close") isConnected = false;
    });
  }
  if (interval) return;

  const config = getConfiguration();
  if (!config) return;

  void reportStatus();
  interval = setInterval(() => {
    void reportStatus();
  }, REPORT_INTERVAL_MS);
  interval.unref?.();
}
