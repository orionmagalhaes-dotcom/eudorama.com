import os from 'os';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';

export type GeminiFeatureKey = 'grupo' | 'privado_tv' | 'privado_credenciais' | 'privado_pix';

type DailyStats = {
  date: string;
  requests: number;
  promptTokens: number;
  candidatesTokens: number;
  errors429: number;
  byFeature: Record<GeminiFeatureKey, number>;
};

type PersistedUsage = {
  today: DailyStats;
  totalRequests: number;
  totalTokens: number;
  lastCallAt: string | null;
  searchDisabledUntilMs: number;
};

const USAGE_FILE = path.resolve(process.cwd(), 'artifacts/ai-usage-stats.json');

function getBrasiliaDateKey(): string {
  return new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function emptyToday(date: string): DailyStats {
  return {
    date,
    requests: 0,
    promptTokens: 0,
    candidatesTokens: 0,
    errors429: 0,
    byFeature: {
      grupo: 0,
      privado_tv: 0,
      privado_credenciais: 0,
      privado_pix: 0
    }
  };
}

let usageState: PersistedUsage | null = null;

function loadUsage(): PersistedUsage {
  const todayKey = getBrasiliaDateKey();
  if (!usageState) {
    try {
      if (fs.existsSync(USAGE_FILE)) {
        const raw = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf-8'));
        if (raw && typeof raw === 'object') {
          usageState = {
            today: raw.today?.date === todayKey ? raw.today : emptyToday(todayKey),
            totalRequests: Number(raw.totalRequests || 0),
            totalTokens: Number(raw.totalTokens || 0),
            lastCallAt: raw.lastCallAt || null,
            searchDisabledUntilMs: Number(raw.searchDisabledUntilMs || 0)
          };
        }
      }
    } catch {}
  }

  if (!usageState) {
    usageState = {
      today: emptyToday(todayKey),
      totalRequests: 0,
      totalTokens: 0,
      lastCallAt: null,
      searchDisabledUntilMs: 0
    };
  } else if (usageState.today.date !== todayKey) {
    usageState.today = emptyToday(todayKey);
  }

  return usageState;
}

function saveUsage() {
  if (!usageState) return;
  try {
    const dir = path.dirname(USAGE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${USAGE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(usageState, null, 2), 'utf-8');
    fs.renameSync(tmp, USAGE_FILE);
  } catch {}
}

export function recordGeminiUsage(params: {
  feature: GeminiFeatureKey;
  promptTokens?: number;
  candidatesTokens?: number;
  is429?: boolean;
  searchDisabledUntilMs?: number;
}) {
  const state = loadUsage();
  const pTok = Number(params.promptTokens || 0);
  const cTok = Number(params.candidatesTokens || 0);

  state.today.requests += 1;
  state.today.promptTokens += pTok;
  state.today.candidatesTokens += cTok;
  if (params.is429) state.today.errors429 += 1;
  state.today.byFeature[params.feature] = (state.today.byFeature[params.feature] || 0) + 1;

  state.totalRequests += 1;
  state.totalTokens += pTok + cTok;
  state.lastCallAt = new Date().toISOString();
  if (params.searchDisabledUntilMs) {
    state.searchDisabledUntilMs = params.searchDisabledUntilMs;
  }
  saveUsage();
}

let cachedDiskStats: {
  fetchedAt: number;
  diskTotalGb: number;
  diskUsedGb: number;
  diskUsedPct: number;
  profilesMb: number;
  swapTotalMb: number;
  swapUsedMb: number;
} | null = null;

function readSystemDiskAndSwapCached() {
  if (cachedDiskStats && Date.now() - cachedDiskStats.fetchedAt < 60 * 1000) {
    return cachedDiskStats;
  }

  let diskTotalGb = 0;
  let diskUsedGb = 0;
  let diskUsedPct = 0;
  let profilesMb = 0;
  let swapTotalMb = 0;
  let swapUsedMb = 0;

  try {
    if (process.platform !== 'win32') {
      const dfOut = execSync('df -k / | tail -n 1', { timeout: 2000 }).toString().trim();
      const parts = dfOut.split(/\s+/);
      if (parts.length >= 5) {
        diskTotalGb = Number((Number(parts[1]) / (1024 * 1024)).toFixed(2));
        diskUsedGb = Number((Number(parts[2]) / (1024 * 1024)).toFixed(2));
        diskUsedPct = parseInt(parts[4].replace('%', ''), 10) || 0;
      }

      const freeOut = execSync('free -m | grep -i swap', { timeout: 2000 }).toString().trim();
      const sParts = freeOut.split(/\s+/);
      if (sParts.length >= 3) {
        swapTotalMb = Number(sParts[1]) || 0;
        swapUsedMb = Number(sParts[2]) || 0;
      }

      const profilesDir = path.resolve(process.cwd(), 'artifacts/viki-profiles');
      if (fs.existsSync(profilesDir)) {
        const duOut = execSync(`du -sm "${profilesDir}"`, { timeout: 3000 }).toString().trim();
        profilesMb = Number(duOut.split(/\s+/)[0]) || 0;
      }
    }
  } catch {}

  cachedDiskStats = {
    fetchedAt: Date.now(),
    diskTotalGb,
    diskUsedGb,
    diskUsedPct,
    profilesMb,
    swapTotalMb,
    swapUsedMb
  };
  return cachedDiskStats;
}

export function getSystemAndAiUsageSnapshot() {
  const gemini = loadUsage();
  const disk = readSystemDiskAndSwapCached();
  const totalRamMb = Math.round(os.totalmem() / 1024 / 1024);
  const freeRamMb = Math.round(os.freemem() / 1024 / 1024);
  const usedRamMb = Math.max(0, totalRamMb - freeRamMb);
  const memUsage = process.memoryUsage();
  const loadAvg = os.loadavg();

  const now = new Date();
  const daysInMonth = new Date(now.getUTCFullYear(), now.getUTCMonth() + 1, 0).getUTCDate();
  const hoursElapsedMonth = Math.round(
    (now.getUTCDate() - 1) * 24 + now.getUTCHours() + now.getUTCMinutes() / 60
  );
  const maxFreeHoursMonth = 750;
  const maxFreeDiskGb = 30;
  const maxFreeRpd = 1000;

  // Referência de custo caso estivesse fora do Free Tier (apenas informativo; no Free Tier = US$ 0,00)
  const promptTokensToday = gemini.today.promptTokens || 0;
  const outputTokensToday = gemini.today.candidatesTokens || 0;
  const geminiRefUsdToday = Number(
    ((promptTokensToday / 1_000_000) * 0.1 + (outputTokensToday / 1_000_000) * 0.4).toFixed(5)
  );
  const awsRefUsdMonth = Number(
    (hoursElapsedMonth * 0.0104 + Math.max(disk.diskTotalGb, 19) * 0.08 * (hoursElapsedMonth / (daysInMonth * 24))).toFixed(2)
  );

  return {
    collectedAt: new Date().toISOString(),
    aws: {
      platform: process.platform,
      uptimeSeconds: Math.round(os.uptime()),
      processUptimeSeconds: Math.round(process.uptime()),
      processRssMb: Math.round(memUsage.rss / 1024 / 1024),
      ramTotalMb: totalRamMb,
      ramUsedMb: usedRamMb,
      ramUsedPct: totalRamMb > 0 ? Math.round((usedRamMb / totalRamMb) * 100) : 0,
      swapTotalMb: disk.swapTotalMb,
      swapUsedMb: disk.swapUsedMb,
      diskTotalGb: disk.diskTotalGb,
      diskUsedGb: disk.diskUsedGb,
      diskUsedPct: disk.diskUsedPct,
      profilesMb: disk.profilesMb,
      cpuLoad1m: Number((loadAvg[0] || 0).toFixed(2)),
      hoursElapsedMonth,
      maxFreeHoursMonth,
      maxFreeDiskGb,
      freeTierCostUsd: 0,
      referencePaidUsdMonth: awsRefUsdMonth
    },
    gemini: {
      model: 'gemini-3.5-flash-lite',
      today: gemini.today,
      totalRequests: gemini.totalRequests,
      totalTokens: gemini.totalTokens,
      lastCallAt: gemini.lastCallAt,
      searchActive: Date.now() >= gemini.searchDisabledUntilMs,
      maxFreeRpd,
      maxFreeRpm: 15,
      freeTierCostUsd: 0,
      referencePaidUsdToday: geminiRefUsdToday
    }
  };
}
