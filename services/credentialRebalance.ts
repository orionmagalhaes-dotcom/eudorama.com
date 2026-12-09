import { AppCredential, ClientDBRow } from '../types';
import { getCapacityLimit } from './financeConfig';

export type DistributionClientRow = Pick<
  ClientDBRow,
  'id' | 'phone_number' | 'subscriptions' | 'duration_months' | 'deleted' | 'manual_credentials'
> & {
  client_name?: string;
};

export const CREDENTIAL_EXIT_HISTORY_KEY = 'credential_exit_history_v2';

export interface CredentialExitRecord {
  eventKey: string;
  clientId: string;
  name: string;
  phoneNumber: string;
  serviceLower: string;
  serviceName: string;
  reason: string;
  leftAt: string;
  expiredAt?: string;
}

export interface CredentialOccupancyStats {
  activeCount: number;
  formerCount: number;
}

export interface RebalanceCredentialResult {
  service: string;
  totalCredentials: number;
  totalActiveClients: number;
  averageTarget: number;
  movedCount: number;
  assignedUnassignedCount: number;
  errors: number;
}

export const safeDateMs = (dateStr?: string | null): number => {
  const ms = new Date(dateStr || '').getTime();
  return Number.isNaN(ms) ? 0 : ms;
};

export const getCredentialVersionKey = (credential: Pick<AppCredential, 'id' | 'publishedAt'>): string => {
  return `${credential.id}::${safeDateMs(credential.publishedAt)}`;
};

export const fetchCredentialExitHistoryWithClient = async (
  supabaseClient: any
): Promise<Record<string, CredentialExitRecord[]>> => {
  try {
    const { data } = await supabaseClient
      .from('history_settings')
      .select('value')
      .eq('key', CREDENTIAL_EXIT_HISTORY_KEY)
      .maybeSingle();
    if (!data?.value) return {};
    const parsed = JSON.parse(data.value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
};

export const saveCredentialExitHistoryWithClient = async (
  supabaseClient: any,
  history: Record<string, CredentialExitRecord[]>
): Promise<void> => {
  try {
    await supabaseClient
      .from('history_settings')
      .upsert({ key: CREDENTIAL_EXIT_HISTORY_KEY, value: JSON.stringify(history) }, { onConflict: 'key' });
  } catch (err) {
    console.error('Erro ao salvar historico de saidas de credenciais:', err);
  }
};

export const normalizeSubscriptions = (subs: any, defaultDuration: number = 1): string[] => {
  let list: any[] = [];

  if (Array.isArray(subs)) {
    list = subs;
  } else if (typeof subs === 'string') {
    const cleaned = String(subs).replace(/^\{|\}$/g, '');
    if (!cleaned) list = [];
    else if (cleaned.includes(';')) list = cleaned.split(';');
    else if (cleaned.includes(',')) list = cleaned.split(',');
    else if (cleaned.includes('+')) list = cleaned.split('+');
    else list = [cleaned];
  }

  const result = (list || []).map((s: any) => {
    const str = String(s || '').trim().replace(/^"|"$/g, '');
    if (!str) return '';
    const parts = str.split('|');
    const name = parts[0] || 'Desconhecido';
    const date = parts[1] || '1970-01-01T00:00:00.000Z';
    const status = parts[2] || '0';
    const duration = parts[3] && parts[3].trim() !== '' ? parts[3] : String(defaultDuration || 1);
    const tolerance = parts[4] || '';
    const originalPaymentDate = parts[5] || date;
    return `${name}|${date}|${status}|${duration}|${tolerance}|${originalPaymentDate}`;
  });

  return result.filter((s: string) => s.length > 0 && s.toLowerCase() !== 'null' && s !== '""' && !s.startsWith('|'));
};

export const getCanonicalServiceKey = (service: string): string => {
  const clean = String(service || '').split('|')[0].trim().toLowerCase();
  if (clean.includes('viki')) return 'viki';
  if (clean.includes('kocowa')) return 'kocowa';
  if (clean.includes('iqiyi') || clean.includes('iqyi')) return 'iqiyi';
  if (clean.includes('wetv')) return 'wetv';
  if (clean.includes('dramabox')) return 'dramabox';
  if (clean.includes('youku')) return 'youku';
  return clean;
};

export const matchesServiceName = (credentialService: string, serviceLower: string) => {
  const dbService = String(credentialService || '').toLowerCase().trim();
  const subService = String(serviceLower || '').toLowerCase().trim();
  if (!dbService || !subService) return false;
  return (
    dbService.includes(subService) ||
    subService.includes(dbService) ||
    getCanonicalServiceKey(dbService) === getCanonicalServiceKey(subService)
  );
};

export const getAssignedCredentialId = (
  manualCreds?: Record<string, string> | null,
  serviceName?: string
): string | null => {
  if (!manualCreds || typeof manualCreds !== 'object' || !serviceName) return null;
  const clean = serviceName.split('|')[0].trim();
  const canonical = getCanonicalServiceKey(clean);

  if (manualCreds[clean]) return manualCreds[clean];
  if (manualCreds[canonical]) return manualCreds[canonical];

  for (const [key, credId] of Object.entries(manualCreds)) {
    if (!credId) continue;
    if (key.toLowerCase() === clean.toLowerCase() || getCanonicalServiceKey(key) === canonical) {
      return credId;
    }
  }
  return null;
};

export const normalizePhoneKey = (value: string | undefined | null) => {
  const raw = String(value || '').trim();
  const digits = raw.replace(/\D/g, '');
  return digits || raw;
};

export const getToleranceEndDate = (raw?: string | null) => {
  if (!raw) return null;
  const toleranceDate = new Date(raw);
  if (Number.isNaN(toleranceDate.getTime())) return null;
  toleranceDate.setHours(23, 59, 59, 999);
  return toleranceDate;
};

export const isToleranceActive = (raw?: string | null, nowRef?: Date) => {
  const toleranceDate = getToleranceEndDate(raw);
  if (!toleranceDate) return false;
  const now = nowRef ? new Date(nowRef) : new Date();
  return toleranceDate.getTime() >= now.getTime();
};

export const calculateExpiry = (dateStr: string, months: number) => {
  const date = new Date(dateStr);
  if (Number.isNaN(date.getTime())) return new Date();
  date.setDate(date.getDate() + (months || 1) * 30);
  return date;
};

export const getDaysRemaining = (expiryDate: Date) => {
  const now = new Date();
  const expiry = new Date(expiryDate);
  expiry.setHours(0, 0, 0, 0);
  now.setHours(0, 0, 0, 0);
  return Math.ceil((expiry.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
};

export const isSubscriptionActiveNow = (
  startDate: string,
  duration: number,
  toleranceRaw?: string | null,
  nowRef?: Date
) => {
  const expiryDate = calculateExpiry(startDate, duration);
  const daysLeft = getDaysRemaining(expiryDate);
  if (daysLeft >= 0) return true;
  return isToleranceActive(toleranceRaw, nowRef);
};

export const getServiceCredentials = (credentialsList: AppCredential[], serviceLower: string) => {
  return credentialsList
    .filter((c) => {
      if (!c.isVisible) return false;
      if ((c.email || '').toLowerCase().includes('demo')) return false;
      return matchesServiceName(c.service, serviceLower);
    })
    .sort((a, b) => new Date(a.publishedAt).getTime() - new Date(b.publishedAt).getTime());
};

export const getClientServiceExpiryMs = (
  client: Pick<DistributionClientRow, 'subscriptions' | 'duration_months'>,
  serviceLower: string
): { hasService: boolean; isActive: boolean; expiryMs: number } => {
  const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  let fallback: { hasService: boolean; isActive: boolean; expiryMs: number } = {
    hasService: false,
    isActive: false,
    expiryMs: 0,
  };

  for (const sub of subs) {
    const parts = sub.split('|');
    const subService = (parts[0] || '').trim().toLowerCase();
    if (!subService || !matchesServiceName(subService, serviceLower)) continue;
    const startDate = parts[1] || '1970-01-01T00:00:00.000Z';
    const duration = parseInt(parts[3] || String(client.duration_months || 1));
    const toleranceUntil = parts[4] || '';
    const expiryMs = calculateExpiry(startDate, duration).getTime();
    const isActive = isSubscriptionActiveNow(startDate, duration, toleranceUntil);
    if (isActive) {
      return { hasService: true, isActive: true, expiryMs };
    }
    if (!fallback.hasService || expiryMs > fallback.expiryMs) {
      fallback = { hasService: true, isActive: false, expiryMs };
    }
  }

  return fallback;
};

export const buildServiceCredentialOccupancy = (
  serviceCreds: AppCredential[],
  clients: DistributionClientRow[],
  cleanServiceName: string,
  exitHistory: Record<string, CredentialExitRecord[]>
): Map<string, CredentialOccupancyStats> => {
  const activeByCred = new Map<string, Set<string>>();
  const formerByCred = new Map<string, Set<string>>();
  const credById = new Map<string, AppCredential>();

  serviceCreds.forEach((c) => {
    activeByCred.set(c.id, new Set<string>());
    formerByCred.set(c.id, new Set<string>());
    credById.set(c.id, c);

    const versionKey = getCredentialVersionKey(c);
    const exits = Array.isArray(exitHistory[versionKey]) ? exitHistory[versionKey] : [];
    exits.forEach((ex) => {
      const occupantKey = ex.clientId || normalizePhoneKey(ex.phoneNumber) || ex.eventKey;
      if (occupantKey) formerByCred.get(c.id)?.add(occupantKey);
    });
  });

  clients.forEach((client) => {
    if (client.deleted) return;
    const credId = getAssignedCredentialId(client.manual_credentials, cleanServiceName);
    if (!credId) return;
    const cred = credById.get(credId);
    if (!cred) return;

    const subInfo = getClientServiceExpiryMs(client, cleanServiceName);
    if (!subInfo.hasService) return;

    const clientKey = client.id || normalizePhoneKey(client.phone_number);
    if (subInfo.isActive) {
      activeByCred.get(cred.id)?.add(clientKey);
      formerByCred.get(cred.id)?.delete(clientKey);
      return;
    }

    const credPublishedMs = safeDateMs(cred.publishedAt);
    if (subInfo.expiryMs >= credPublishedMs) {
      formerByCred.get(cred.id)?.add(clientKey);
    }
  });

  const statsMap = new Map<string, CredentialOccupancyStats>();
  serviceCreds.forEach((c) => {
    statsMap.set(c.id, {
      activeCount: activeByCred.get(c.id)?.size || 0,
      formerCount: formerByCred.get(c.id)?.size || 0,
    });
  });
  return statsMap;
};

export const pickLeastActiveCredential = (
  serviceCreds: AppCredential[],
  statsMap: Map<string, CredentialOccupancyStats>
): AppCredential => {
  let minActive = Infinity;
  let minFormer = Infinity;

  serviceCreds.forEach((c) => {
    const stats = statsMap.get(c.id) || { activeCount: 0, formerCount: 0 };
    if (stats.activeCount < minActive) {
      minActive = stats.activeCount;
      minFormer = stats.formerCount;
    } else if (stats.activeCount === minActive && stats.formerCount < minFormer) {
      minFormer = stats.formerCount;
    }
  });

  const candidates = serviceCreds.filter((c) => {
    const stats = statsMap.get(c.id) || { activeCount: 0, formerCount: 0 };
    return stats.activeCount === minActive && stats.formerCount === minFormer;
  });
  return candidates[Math.floor(Math.random() * candidates.length)];
};

const getOverloadTier = (
  stats: CredentialOccupancyStats,
  limit: number,
  fullThreshold: number
): number => {
  const total = stats.activeCount + stats.formerCount;
  if (limit < 9000 && (stats.activeCount >= limit || total >= limit)) return 2; // Superlotada
  if (fullThreshold < Infinity && (stats.activeCount >= fullThreshold || total >= fullThreshold)) return 1; // Cheia/Lotada
  return 0;
};

/**
 * Rebalances active clients when a new account is added to `credentials` (or manually triggered):
 * 1) Assigns any unassigned active clients to the least occupied credential.
 * 2) Moves active clients out of overloaded/full accounts first, and out of above-average accounts,
 *    into below-average accounts until active client counts sit cleanly at the average
 *    (between Math.floor(N/K) and Math.ceil(N/K)), avoiding unnecessary churn on already balanced accounts.
 */
export const rebalanceOverloadedCredentialsWithClient = async (
  supabaseClient: any,
  serviceName: string,
  options?: {
    preferredCredId?: string;
    clientsList?: DistributionClientRow[];
  }
): Promise<RebalanceCredentialResult> => {
  const cleanServiceName = serviceName.split('|')[0].trim().toLowerCase();
  const canonicalKey = getCanonicalServiceKey(cleanServiceName);

  const emptyResult = (totalCredentials = 0, totalActiveClients = 0): RebalanceCredentialResult => ({
    service: serviceName,
    totalCredentials,
    totalActiveClients,
    averageTarget: totalCredentials > 0 ? Number((totalActiveClients / totalCredentials).toFixed(2)) : 0,
    movedCount: 0,
    assignedUnassignedCount: 0,
    errors: 0,
  });

  const { data: credRows, error: credErr } = await supabaseClient
    .from('credentials')
    .select('id,service,email,password,published_at,is_visible');

  if (credErr || !Array.isArray(credRows)) {
    return emptyResult();
  }

  const allCreds: AppCredential[] = credRows.map((row: any) => ({
    id: String(row.id),
    service: String(row.service || ''),
    email: String(row.email || ''),
    password: String(row.password || ''),
    publishedAt: String(row.published_at || ''),
    isVisible: Boolean(row.is_visible),
  }));

  const serviceCreds = getServiceCredentials(allCreds, cleanServiceName);
  if (serviceCreds.length === 0) return emptyResult();

  let clients: DistributionClientRow[];
  if (Array.isArray(options?.clientsList)) {
    clients = options.clientsList;
  } else {
    const { data: cliRows, error: cliErr } = await supabaseClient
      .from('clients')
      .select('id,client_name,phone_number,subscriptions,duration_months,deleted,manual_credentials')
      .eq('deleted', false);
    if (cliErr || !Array.isArray(cliRows)) return emptyResult(serviceCreds.length, 0);
    clients = cliRows as DistributionClientRow[];
  }

  const activeClients = clients.filter((c) => {
    if (c.deleted) return false;
    return getClientServiceExpiryMs(c, cleanServiceName).isActive;
  });

  if (activeClients.length === 0) {
    return emptyResult(serviceCreds.length, 0);
  }

  const exitHistory = await fetchCredentialExitHistoryWithClient(supabaseClient);
  const statsMap = buildServiceCredentialOccupancy(serviceCreds, clients, cleanServiceName, exitHistory);
  const credById = new Map<string, AppCredential>();
  serviceCreds.forEach((c) => credById.set(c.id, c));

  const activeClientsByCred = new Map<string, DistributionClientRow[]>();
  serviceCreds.forEach((c) => activeClientsByCred.set(c.id, []));

  const unassignedActive: DistributionClientRow[] = [];
  for (const client of activeClients) {
    const existingCredId = getAssignedCredentialId(client.manual_credentials, cleanServiceName);
    if (existingCredId && credById.has(existingCredId)) {
      activeClientsByCred.get(existingCredId)!.push(client);
    } else {
      unassignedActive.push(client);
    }
  }

  const preferredCredId = options?.preferredCredId;
  const limit = getCapacityLimit(cleanServiceName);
  const isViki = canonicalKey === 'viki';
  const fullThreshold = isViki ? 7 : limit < 9000 ? limit : Infinity;

  let assignedUnassignedCount = 0;
  let movedCount = 0;
  let errors = 0;
  let exitHistoryChanged = false;
  const nowIso = new Date().toISOString();
  const movedClientIds = new Set<string>();

  const persistClientCred = async (client: DistributionClientRow, targetCredId: string): Promise<boolean> => {
    const currentManual = client.manual_credentials || {};
    const nextManual = {
      ...currentManual,
      [canonicalKey]: targetCredId,
      [cleanServiceName]: targetCredId,
    };
    const { error } = await supabaseClient
      .from('clients')
      .update({ manual_credentials: nextManual })
      .eq('id', client.id);
    if (error) {
      errors++;
      return false;
    }
    client.manual_credentials = nextManual;
    return true;
  };

  // Pass 1: assign any active clients without a valid linked credential
  for (const client of unassignedActive) {
    const sortedRecipients = [...serviceCreds].sort((a, b) => {
      const sa = statsMap.get(a.id) || { activeCount: 0, formerCount: 0 };
      const sb = statsMap.get(b.id) || { activeCount: 0, formerCount: 0 };
      if (sa.activeCount !== sb.activeCount) return sa.activeCount - sb.activeCount;
      const prefA = a.id === preferredCredId ? 0 : 1;
      const prefB = b.id === preferredCredId ? 0 : 1;
      if (prefA !== prefB) return prefA - prefB;
      return sa.formerCount - sb.formerCount;
    });
    const chosen = sortedRecipients[0];
    if (await persistClientCred(client, chosen.id)) {
      const s = statsMap.get(chosen.id) || { activeCount: 0, formerCount: 0 };
      statsMap.set(chosen.id, { ...s, activeCount: s.activeCount + 1 });
      activeClientsByCred.get(chosen.id)!.push(client);
      assignedUnassignedCount++;
    }
  }

  // Pass 2: relieve overloaded/full/above-average credentials toward under-average credentials
  if (serviceCreds.length > 1) {
    const K = serviceCreds.length;
    const totalActive = activeClients.length;
    const baseTarget = Math.floor(totalActive / K);
    const maxTarget = Math.ceil(totalActive / K);
    const maxIterations = totalActive + K + 5;

    for (let iter = 0; iter < maxIterations; iter++) {
      const rankedRecipients = [...serviceCreds]
        .filter((c) => {
          const s = statsMap.get(c.id) || { activeCount: 0, formerCount: 0 };
          return s.activeCount < maxTarget;
        })
        .sort((a, b) => {
          const sa = statsMap.get(a.id) || { activeCount: 0, formerCount: 0 };
          const sb = statsMap.get(b.id) || { activeCount: 0, formerCount: 0 };
          if (sa.activeCount !== sb.activeCount) return sa.activeCount - sb.activeCount;
          const tierA = getOverloadTier(sa, limit, fullThreshold);
          const tierB = getOverloadTier(sb, limit, fullThreshold);
          if (tierA !== tierB) return tierA - tierB;
          const prefA = a.id === preferredCredId ? 0 : 1;
          const prefB = b.id === preferredCredId ? 0 : 1;
          if (prefA !== prefB) return prefA - prefB;
          return sa.formerCount - sb.formerCount;
        });

      const recipient = rankedRecipients[0];
      if (!recipient) break;
      const recStats = statsMap.get(recipient.id) || { activeCount: 0, formerCount: 0 };
      const recTier = getOverloadTier(recStats, limit, fullThreshold);
      const recTierAfterAdd = getOverloadTier(
        { activeCount: recStats.activeCount + 1, formerCount: recStats.formerCount },
        limit,
        fullThreshold
      );

      const eligibleDonors = serviceCreds
        .filter((d) => {
          if (d.id === recipient.id) return false;
          const list = activeClientsByCred.get(d.id) || [];
          const hasMovable = list.some((cl) => !movedClientIds.has(cl.id));
          if (!hasMovable) return false;

          const ds = statsMap.get(d.id) || { activeCount: 0, formerCount: 0 };
          const donorTier = getOverloadTier(ds, limit, fullThreshold);

          // 1) Donor strictly above ceiling of active average
          if (ds.activeCount > maxTarget && ds.activeCount > recStats.activeCount) return true;
          // 2) Recipient below floor of average and donor sits at/above ceiling (gap >= 2 ensures no swap)
          if (recStats.activeCount < baseTarget && ds.activeCount >= maxTarget && ds.activeCount - recStats.activeCount >= 2) {
            return true;
          }
          // 3) Relieve an overloaded/full donor when recipient is healthier and won't become equally overloaded
          if (donorTier > recTier && donorTier > recTierAfterAdd && ds.activeCount > recStats.activeCount) {
            return true;
          }
          return false;
        })
        .sort((a, b) => {
          const sa = statsMap.get(a.id) || { activeCount: 0, formerCount: 0 };
          const sb = statsMap.get(b.id) || { activeCount: 0, formerCount: 0 };
          const tierA = getOverloadTier(sa, limit, fullThreshold);
          const tierB = getOverloadTier(sb, limit, fullThreshold);
          if (tierA !== tierB) return tierB - tierA; // Superlotada -> Lotada -> Normal
          if (sa.activeCount !== sb.activeCount) return sb.activeCount - sa.activeCount;
          return sa.activeCount + sa.formerCount > sb.activeCount + sb.formerCount ? -1 : 1;
        });

      const donor = eligibleDonors[0];
      if (!donor) break;

      const donorClients = activeClientsByCred.get(donor.id) || [];
      const candidateClients = donorClients
        .filter((cl) => !movedClientIds.has(cl.id))
        .sort(
          (a, b) =>
            getClientServiceExpiryMs(b, cleanServiceName).expiryMs -
            getClientServiceExpiryMs(a, cleanServiceName).expiryMs
        );
      const clientToMove = candidateClients[0];
      if (!clientToMove) break;

      if (!(await persistClientCred(clientToMove, recipient.id))) {
        movedClientIds.add(clientToMove.id); // evita loop se falhar update de 1 cliente
        continue;
      }

      movedClientIds.add(clientToMove.id);
      movedCount++;

      // Atualiza listas em memória
      activeClientsByCred.set(
        donor.id,
        donorClients.filter((cl) => cl.id !== clientToMove.id)
      );
      activeClientsByCred.get(recipient.id)!.push(clientToMove);

      // Registra saída no histórico da credencial anterior
      const donorVersionKey = getCredentialVersionKey(donor);
      const existingExits = Array.isArray(exitHistory[donorVersionKey]) ? exitHistory[donorVersionKey] : [];
      const alreadyRecorded = existingExits.some(
        (ex) => ex.clientId === clientToMove.id && ex.serviceLower === cleanServiceName
      );
      let formerIncrement = 0;
      if (!alreadyRecorded) {
        const expiryMs = getClientServiceExpiryMs(clientToMove, cleanServiceName).expiryMs;
        exitHistory[donorVersionKey] = [
          {
            eventKey: `${clientToMove.id}::${cleanServiceName}::${donorVersionKey}::auto-rebalance-${Date.now()}`,
            clientId: clientToMove.id,
            name: (clientToMove as any).client_name || 'Sem Nome',
            phoneNumber: clientToMove.phone_number,
            serviceLower: cleanServiceName,
            serviceName,
            reason: 'Remanejado automaticamente ao incluir nova conta',
            leftAt: nowIso,
            expiredAt: expiryMs ? new Date(expiryMs).toISOString() : undefined,
          },
          ...existingExits,
        ];
        exitHistoryChanged = true;
        formerIncrement = 1;
      }

      const dStats = statsMap.get(donor.id) || { activeCount: 0, formerCount: 0 };
      statsMap.set(donor.id, {
        activeCount: Math.max(0, dStats.activeCount - 1),
        formerCount: dStats.formerCount + formerIncrement,
      });

      const rStats = statsMap.get(recipient.id) || { activeCount: 0, formerCount: 0 };
      statsMap.set(recipient.id, {
        ...rStats,
        activeCount: rStats.activeCount + 1,
      });
    }
  }

  if (exitHistoryChanged) {
    await saveCredentialExitHistoryWithClient(supabaseClient, exitHistory);
  }

  return {
    service: serviceName,
    totalCredentials: serviceCreds.length,
    totalActiveClients: activeClients.length,
    averageTarget: Number((activeClients.length / serviceCreds.length).toFixed(2)),
    movedCount,
    assignedUnassignedCount,
    errors,
  };
};
