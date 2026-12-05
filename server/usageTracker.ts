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
  dailyHistory: Array<{
    date: string;
    requests: number;
    tokens: number;
    errors429: number;
  }>;
  totalRequests: number;
  totalTokens: number;
  totalPromptTokens: number;
  totalCandidatesTokens: number;
  lastCallAt: string | null;
  searchDisabledUntilMs: number;
};

const USAGE_FILE = path.resolve(process.cwd(), 'artifacts/ai-usage-stats.json');
const recentMinuteCalls: Array<{ ts: number; tokens: number }> = [];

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

function archiveDayToHistory(state: PersistedUsage, day: DailyStats) {
  if (!day || !day.date) return;
  const tokens = (day.promptTokens || 0) + (day.candidatesTokens || 0);
  const existing = state.dailyHistory.find((d) => d.date === day.date);
  if (existing) {
    existing.requests = day.requests;
    existing.tokens = tokens;
    existing.errors429 = day.errors429;
  } else {
    state.dailyHistory.push({
      date: day.date,
      requests: day.requests,
      tokens,
      errors429: day.errors429
    });
  }
  state.dailyHistory = state.dailyHistory
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-14);
}

function loadUsage(): PersistedUsage {
  const todayKey = getBrasiliaDateKey();
  if (!usageState) {
    try {
      if (fs.existsSync(USAGE_FILE)) {
        const raw = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf-8'));
        if (raw && typeof raw === 'object') {
          const hist = Array.isArray(raw.dailyHistory) ? raw.dailyHistory : [];
          const loadedToday = raw.today?.date === todayKey ? raw.today : emptyToday(todayKey);
          usageState = {
            today: loadedToday,
            dailyHistory: hist,
            totalRequests: Number(raw.totalRequests || 0),
            totalTokens: Number(raw.totalTokens || 0),
            totalPromptTokens: Number(raw.totalPromptTokens || raw.today?.promptTokens || 0),
            totalCandidatesTokens: Number(raw.totalCandidatesTokens || raw.today?.candidatesTokens || 0),
            lastCallAt: raw.lastCallAt || null,
            searchDisabledUntilMs: Number(raw.searchDisabledUntilMs || 0)
          };
          if (raw.today?.date && raw.today.date !== todayKey) {
            archiveDayToHistory(usageState, raw.today);
          }
        }
      }
    } catch {}
  }

  if (!usageState) {
    usageState = {
      today: emptyToday(todayKey),
      dailyHistory: [],
      totalRequests: 0,
      totalTokens: 0,
      totalPromptTokens: 0,
      totalCandidatesTokens: 0,
      lastCallAt: null,
      searchDisabledUntilMs: 0
    };
  } else if (usageState.today.date !== todayKey) {
    archiveDayToHistory(usageState, usageState.today);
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
  state.totalPromptTokens += pTok;
  state.totalCandidatesTokens += cTok;
  state.totalTokens += pTok + cTok;
  state.lastCallAt = new Date().toISOString();
  if (params.searchDisabledUntilMs) {
    state.searchDisabledUntilMs = params.searchDisabledUntilMs;
  }

  const nowMs = Date.now();
  recentMinuteCalls.push({ ts: nowMs, tokens: pTok + cTok });
  while (recentMinuteCalls.length > 0 && nowMs - recentMinuteCalls[0].ts > 60_000) {
    recentMinuteCalls.shift();
  }

  archiveDayToHistory(state, state.today);
  saveUsage();
}

let cachedDiskStats: {
  fetchedAt: number;
  diskTotalGb: number;
  diskProvisionedGb: number;
  diskUsedGb: number;
  diskUsedPct: number;
  profilesMb: number;
  swapTotalMb: number;
  swapUsedMb: number;
  netInGb: number;
  netOutGb: number;
} | null = null;

function readSystemDiskAndSwapCached() {
  if (cachedDiskStats && Date.now() - cachedDiskStats.fetchedAt < 60 * 1000) {
    return cachedDiskStats;
  }

  let diskTotalGb = 0;
  let diskProvisionedGb = 0;
  let diskUsedGb = 0;
  let diskUsedPct = 0;
  let profilesMb = 0;
  let swapTotalMb = 0;
  let swapUsedMb = 0;
  let netInGb = 0;
  let netOutGb = 0;

  try {
    if (process.platform !== 'win32') {
      const dfOut = execSync('df -k / | tail -n 1', { timeout: 2000 }).toString().trim();
      const parts = dfOut.split(/\s+/);
      if (parts.length >= 5) {
        diskTotalGb = Number((Number(parts[1]) / (1024 * 1024)).toFixed(2));
        diskUsedGb = Number((Number(parts[2]) / (1024 * 1024)).toFixed(2));
        diskUsedPct = parseInt(parts[4].replace('%', ''), 10) || 0;
      }

      try {
        const lsblkOut = execSync("lsblk -b -dn -o SIZE,TYPE | awk '$2==\"disk\"{sum+=$1} END{print sum}'", { timeout: 2000 }).toString().trim();
        const bytes = Number(lsblkOut);
        if (bytes > 0) {
          diskProvisionedGb = Number((bytes / (1024 * 1024 * 1024)).toFixed(1));
        }
      } catch {}
      if (!diskProvisionedGb) diskProvisionedGb = Math.ceil(diskTotalGb);

      try {
        const netRaw = fs.readFileSync('/proc/net/dev', 'utf-8');
        for (const line of netRaw.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('Inter-') || trimmed.startsWith('face') || trimmed.startsWith('lo:')) continue;
          const colonIdx = trimmed.indexOf(':');
          if (colonIdx === -1) continue;
          const nums = trimmed.slice(colonIdx + 1).trim().split(/\s+/).map(Number);
          if (nums.length >= 9) {
            netInGb += (nums[0] || 0) / (1024 * 1024 * 1024);
            netOutGb += (nums[8] || 0) / (1024 * 1024 * 1024);
          }
        }
        netInGb = Number(netInGb.toFixed(2));
        netOutGb = Number(netOutGb.toFixed(2));
      } catch {}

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
    diskProvisionedGb,
    diskUsedGb,
    diskUsedPct,
    profilesMb,
    swapTotalMb,
    swapUsedMb,
    netInGb,
    netOutGb
  };
  return cachedDiskStats;
}

function readLinuxMemAvailableMb(totalRamMb: number): number | null {
  try {
    if (process.platform !== 'linux') return null;
    const raw = fs.readFileSync('/proc/meminfo', 'utf-8');
    const match = raw.match(/^MemAvailable:\s+(\d+)\s+kB/m);
    if (match) {
      return Math.min(totalRamMb, Math.round(Number(match[1]) / 1024));
    }
  } catch {}
  return null;
}

export function getSystemAndAiUsageSnapshot() {
  const gemini = loadUsage();
  const disk = readSystemDiskAndSwapCached();
  const totalRamMb = Math.round(os.totalmem() / 1024 / 1024);
  const availRamMb = readLinuxMemAvailableMb(totalRamMb);
  const freeRamMb = availRamMb !== null ? availRamMb : Math.round(os.freemem() / 1024 / 1024);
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
  const maxFreeNetOutGb = 100;
  const maxFreeRpd = 500;
  const maxFreeRpm = 15;
  const maxFreeTpm = 250000;

  const nowMs = Date.now();
  while (recentMinuteCalls.length > 0 && nowMs - recentMinuteCalls[0].ts > 60_000) {
    recentMinuteCalls.shift();
  }
  const currentRpm = recentMinuteCalls.length;
  const currentTpm = recentMinuteCalls.reduce((sum, item) => sum + item.tokens, 0);

  const ramUsedPct = totalRamMb > 0 ? Math.min(100, Math.round((usedRamMb / totalRamMb) * 100)) : 0;
  const hoursUsedPct = Math.min(100, Math.round((hoursElapsedMonth / maxFreeHoursMonth) * 100));
  const netOutUsedPct = Math.min(100, Math.round((disk.netOutGb / maxFreeNetOutGb) * 100));
  const diskProvisionedPct = Math.min(
    100,
    Math.round(((disk.diskProvisionedGb || disk.diskTotalGb || 0) / maxFreeDiskGb) * 100)
  );
  // 100% = limite crítico onde a EC2 começa a cobrar (tráfego/horas/EBS) ou trava (disco/RAM cheios)
  const ec2OverallPct = Math.min(100, Math.max(hoursUsedPct, netOutUsedPct, disk.diskUsedPct, ramUsedPct));

  const rpdUsedPct = Math.min(100, Number(((gemini.today.requests / maxFreeRpd) * 100).toFixed(1)));
  const rpmUsedPct = Math.min(100, Math.round((currentRpm / maxFreeRpm) * 100));
  const tpmUsedPct = Math.min(100, Number(((currentTpm / maxFreeTpm) * 100).toFixed(1)));
  const brNow = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const dayProgress = Math.max(0.08, (brNow.getUTCHours() + brNow.getUTCMinutes() / 60) / 24);
  const projectedDailyRequests = Math.round(gemini.today.requests / dayProgress);
  const projectedRpdPct = Math.min(100, Math.round((projectedDailyRequests / maxFreeRpd) * 100));
  const geminiOverallPct =
    (gemini.today.errors429 || 0) > 0 && rpdUsedPct >= 90
      ? 100
      : Math.min(100, Number(Math.max(rpdUsedPct, rpmUsedPct, tpmUsedPct).toFixed(1)));

  // Referência de custo caso estivesse fora do Free Tier (apenas informativo; no Free Tier = US$ 0,00)
  const promptTokensToday = gemini.today.promptTokens || 0;
  const outputTokensToday = gemini.today.candidatesTokens || 0;
  const geminiRefUsdToday = Number(
    ((promptTokensToday / 1_000_000) * 0.1 + (outputTokensToday / 1_000_000) * 0.4).toFixed(5)
  );
  const geminiRefUsdTotal = Number(
    (((gemini.totalPromptTokens || 0) / 1_000_000) * 0.1 + ((gemini.totalCandidatesTokens || 0) / 1_000_000) * 0.4).toFixed(5)
  );
  const awsRefUsdMonth = Number(
    (hoursElapsedMonth * 0.0104 + Math.max(disk.diskProvisionedGb || disk.diskTotalGb, 20) * 0.08 * (hoursElapsedMonth / (daysInMonth * 24))).toFixed(2)
  );

  // Monta os últimos 7 dias para o gráfico de barras
  const last7Days: Array<{ date: string; label: string; requests: number; tokens: number; errors429: number }> = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - 3 * 60 * 60 * 1000 - i * 86400_000);
    const key = d.toISOString().slice(0, 10);
    const label = `${key.slice(8, 10)}/${key.slice(5, 7)}`;
    if (key === gemini.today.date) {
      last7Days.push({
        date: key,
        label,
        requests: gemini.today.requests,
        tokens: (gemini.today.promptTokens || 0) + (gemini.today.candidatesTokens || 0),
        errors429: gemini.today.errors429 || 0
      });
    } else {
      const found = (gemini.dailyHistory || []).find((h) => h.date === key);
      last7Days.push({
        date: key,
        label,
        requests: found?.requests || 0,
        tokens: found?.tokens || 0,
        errors429: found?.errors429 || 0
      });
    }
  }

  return {
    collectedAt: new Date().toISOString(),
    aws: {
      platform: process.platform,
      uptimeSeconds: Math.round(os.uptime()),
      processUptimeSeconds: Math.round(process.uptime()),
      processRssMb: Math.round(memUsage.rss / 1024 / 1024),
      ramTotalMb: totalRamMb,
      ramUsedMb: usedRamMb,
      ramUsedPct,
      hoursUsedPct,
      netOutUsedPct,
      diskProvisionedPct,
      ec2OverallPct,
      swapTotalMb: disk.swapTotalMb,
      swapUsedMb: disk.swapUsedMb,
      diskTotalGb: disk.diskTotalGb,
      diskProvisionedGb: disk.diskProvisionedGb,
      diskUsedGb: disk.diskUsedGb,
      diskUsedPct: disk.diskUsedPct,
      netInGb: disk.netInGb,
      netOutGb: disk.netOutGb,
      profilesMb: disk.profilesMb,
      cpuLoad1m: Number((loadAvg[0] || 0).toFixed(2)),
      hoursElapsedMonth,
      maxFreeHoursMonth,
      maxFreeDiskGb,
      maxFreeNetOutGb,
      freeTierCostUsd: 0,
      referencePaidUsdMonth: awsRefUsdMonth
    },
    gemini: {
      model: 'gemini-3.5-flash-lite',
      today: gemini.today,
      last7Days,
      totalRequests: gemini.totalRequests,
      totalTokens: gemini.totalTokens,
      totalPromptTokens: gemini.totalPromptTokens,
      totalCandidatesTokens: gemini.totalCandidatesTokens,
      currentRpm,
      currentTpm,
      rpdUsedPct,
      rpmUsedPct,
      tpmUsedPct,
      projectedDailyRequests,
      projectedRpdPct,
      geminiOverallPct,
      lastCallAt: gemini.lastCallAt,
      searchActive: Date.now() >= gemini.searchDisabledUntilMs,
      maxFreeRpd,
      maxFreeRpm,
      maxFreeTpm,
      freeTierCostUsd: 0,
      referencePaidUsdToday: geminiRefUsdToday,
      referencePaidUsdTotal: geminiRefUsdTotal
    }
  };
}
