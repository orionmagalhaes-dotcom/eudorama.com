import { AppCredential, User, ClientDBRow } from '../types';
import { notifyCredentialChangedClientsRequest, supabase } from './clientService';
import { getAccountCycleDays } from './financeConfig';
import {
    CREDENTIAL_EXIT_HISTORY_KEY,
    type CredentialExitRecord,
    type CredentialOccupancyStats,
    type DistributionClientRow,
    type RebalanceCredentialResult,
    safeDateMs,
    getCredentialVersionKey,
    fetchCredentialExitHistoryWithClient,
    saveCredentialExitHistoryWithClient,
    normalizeSubscriptions,
    getCanonicalServiceKey,
    matchesServiceName,
    getAssignedCredentialId,
    normalizePhoneKey,
    getToleranceEndDate,
    isToleranceActive,
    calculateExpiry,
    getDaysRemaining,
    isSubscriptionActiveNow,
    getServiceCredentials,
    getClientServiceExpiryMs,
    buildServiceCredentialOccupancy,
    pickLeastActiveCredential,
    rebalanceOverloadedCredentialsWithClient
} from './credentialRebalance';

export {
    CREDENTIAL_EXIT_HISTORY_KEY,
    type CredentialExitRecord,
    type CredentialOccupancyStats,
    type DistributionClientRow,
    type RebalanceCredentialResult,
    safeDateMs,
    getCredentialVersionKey,
    normalizeSubscriptions,
    getCanonicalServiceKey,
    matchesServiceName,
    getAssignedCredentialId,
    normalizePhoneKey,
    getToleranceEndDate,
    isToleranceActive,
    calculateExpiry,
    getDaysRemaining,
    isSubscriptionActiveNow,
    getServiceCredentials,
    buildServiceCredentialOccupancy
};

// Credential cache
let credentialsCache: { data: AppCredential[]; timestamp: number } | null = null;
const CREDENTIALS_CACHE_TTL = 2 * 60 * 1000; // 2 minutes

// Distribution clients cache (minimal columns only)
let distributionClientsCache: { data: DistributionClientRow[]; timestamp: number } | null = null;
const DISTRIBUTION_CLIENTS_CACHE_TTL = 30 * 1000; // 30 seconds
let lastCredentialRebalanceResult: RebalanceCredentialResult | null = null;

export const getLastCredentialRebalanceResult = (): RebalanceCredentialResult | null => lastCredentialRebalanceResult;

export const fetchCredentialExitHistory = async (): Promise<Record<string, CredentialExitRecord[]>> => {
    return fetchCredentialExitHistoryWithClient(supabase);
};

export const saveCredentialExitHistory = async (history: Record<string, CredentialExitRecord[]>): Promise<void> => {
    return saveCredentialExitHistoryWithClient(supabase, history);
};

/**
 * Automatically assigns the least-active credential for any active subscription in `subscriptions`
 * that does not yet have a valid credential in `manualCredentials`.
 */
export const autoAssignClientCredentials = async (
    subscriptions: string[],
    manualCredentials: Record<string, string> | null | undefined,
    clientsList?: DistributionClientRow[]
): Promise<Record<string, string>> => {
    const nextManual: Record<string, string> = { ...(manualCredentials || {}) };
    if (!subscriptions || subscriptions.length === 0) return nextManual;

    const allCreds = await fetchCredentials();
    const clients = clientsList || (await fetchDistributionClients());
    const exitHistory = await fetchCredentialExitHistory();

    for (const sub of subscriptions) {
        const parts = sub.split('|');
        const rawService = (parts[0] || '').trim();
        if (!rawService) continue;

        const cleanServiceName = rawService.toLowerCase();
        const canonicalKey = getCanonicalServiceKey(cleanServiceName);
        const startDate = parts[1] || '1970-01-01T00:00:00.000Z';
        const duration = parseInt(parts[3] || '1');
        const toleranceUntil = parts[4] || '';
        if (!isSubscriptionActiveNow(startDate, duration, toleranceUntil)) continue;

        const serviceCreds = getServiceCredentials(allCreds, cleanServiceName);
        if (serviceCreds.length === 0) continue;

        const existingCredId = getAssignedCredentialId(nextManual, cleanServiceName);
        if (existingCredId && serviceCreds.some(c => c.id === existingCredId)) continue;

        const statsMap = buildServiceCredentialOccupancy(serviceCreds, clients, cleanServiceName, exitHistory);
        const chosen = pickLeastActiveCredential(serviceCreds, statsMap);
        nextManual[canonicalKey] = chosen.id;
        nextManual[rawService] = chosen.id;
        nextManual[cleanServiceName] = chosen.id;
    }

    return nextManual;
};

export const fetchDistributionClients = async (retries = 2): Promise<DistributionClientRow[]> => {
    if (distributionClientsCache && Date.now() - distributionClientsCache.timestamp < DISTRIBUTION_CLIENTS_CACHE_TTL) {
        return distributionClientsCache.data;
    }

    try {
        const { data, error } = await supabase
            .from('clients')
            .select('id,phone_number,subscriptions,duration_months,deleted,manual_credentials');

        if (error) {
            if (retries > 0) {
                await new Promise(r => setTimeout(r, 800));
                return fetchDistributionClients(retries - 1);
            }
            return [];
        }

        const result = (data || []) as DistributionClientRow[];
        distributionClientsCache = { data: result, timestamp: Date.now() };
        return result;
    } catch (e: any) {
        if (retries > 0 && String(e?.message || '').includes('fetch')) {
            await new Promise(r => setTimeout(r, 800));
            return fetchDistributionClients(retries - 1);
        }
        return [];
    }
};

export const fetchCredentials = async (retries = 3, forceRefresh = false): Promise<AppCredential[]> => {
    if (!forceRefresh && credentialsCache && Date.now() - credentialsCache.timestamp < CREDENTIALS_CACHE_TTL) {
        return credentialsCache.data;
    }

    try {
        const { data, error } = await supabase
            .from('credentials')
            .select('id,service,email,password,published_at,is_visible');

        if (error) {
            console.error('Erro ao buscar credenciais do Supabase:', error.message || error);
            if (retries > 0) {
                await new Promise(r => setTimeout(r, 1000));
                return fetchCredentials(retries - 1);
            }
            return [];
        }
        if (!data) return [];

        const result = data.map((row: any) => ({
            id: row.id,
            service: row.service,
            email: row.email,
            password: row.password,
            publishedAt: row.published_at,
            isVisible: row.is_visible
        }));

        credentialsCache = { data: result, timestamp: Date.now() };
        return result;
    } catch (e: any) {
        console.error('Excecao ao buscar credenciais:', e.message || e);
        if (retries > 0 && String(e?.message || '').includes('fetch')) {
            await new Promise(r => setTimeout(r, 1000));
            return fetchCredentials(retries - 1);
        }
        return [];
    }
};

export const saveCredential = async (cred: AppCredential): Promise<string | null> => {
    lastCredentialRebalanceResult = null;
    try {
        const isExistingId = Boolean(cred.id && cred.id.trim() !== '');
        let wasVisibleBefore = false;
        let existedBefore = isExistingId;
        let previousEmail = '';
        let previousPassword = '';

        if (isExistingId) {
            const { data: prevById } = await supabase
                .from('credentials')
                .select('email,password,is_visible')
                .eq('id', cred.id.trim())
                .maybeSingle();
            if (prevById) {
                wasVisibleBefore = Boolean(prevById.is_visible);
                previousEmail = String(prevById.email || '').trim();
                previousPassword = String(prevById.password || '').trim();
            }
        } else if (cred.email) {
            const { data: prevByEmail } = await supabase
                .from('credentials')
                .select('id,email,password,is_visible')
                .ilike('email', cred.email.trim())
                .maybeSingle();
            if (prevByEmail?.id) {
                existedBefore = true;
                wasVisibleBefore = Boolean(prevByEmail.is_visible);
                previousEmail = String(prevByEmail.email || '').trim();
                previousPassword = String(prevByEmail.password || '').trim();
            }
        }

        const payload: any = {
            service: cred.service,
            email: cred.email,
            password: cred.password,
            published_at: cred.publishedAt,
            is_visible: cred.isVisible
        };

        if (isExistingId) payload.id = cred.id;

        const { data, error } = await supabase
            .from('credentials')
            .upsert(payload)
            .select()
            .single();

        if (error) {
            console.error('Erro ao salvar credencial:', error.message);
            return null;
        }

        credentialsCache = null;

        const isNewOrNewlyVisible = (!existedBefore || !wasVisibleBefore) && Boolean(cred.isVisible);
        const isNonDemo = !String(cred.email || '').toLowerCase().includes('demo');
        if (isNewOrNewlyVisible && isNonDemo && data?.id) {
            try {
                lastCredentialRebalanceResult = await rebalanceOverloadedCredentialsWithClient(supabase, cred.service, {
                    preferredCredId: String(data.id)
                });
                distributionClientsCache = null;
            } catch (rebalanceErr: any) {
                console.warn('Falha ao remanejar clientes automaticamente apos nova conta:', rebalanceErr?.message || rebalanceErr);
            }
        }

        const emailChanged = existedBefore && previousEmail.toLowerCase() !== String(cred.email || '').trim().toLowerCase();
        const passwordChanged = existedBefore && previousPassword !== String(cred.password || '').trim();
        if ((emailChanged || passwordChanged) && Boolean(cred.isVisible) && isNonDemo && data?.id) {
            void notifyCredentialChangedClientsRequest({
                credentialId: String(data.id),
                service: cred.service,
                email: String(cred.email || '').trim(),
                password: String(cred.password || '').trim(),
            });
        }

        return data.id;
    } catch (e: any) {
        console.error('Excecao ao salvar credencial:', e.message);
        return null;
    }
};

export const deleteCredential = async (id: string): Promise<boolean> => {
    const { error } = await supabase.from('credentials').delete().eq('id', id);
    if (!error) credentialsCache = null;
    return !error;
};

export const getAssignedCredential = async (user: User, serviceName: string, forceRefresh = false): Promise<{ credential: AppCredential | null; alert: string | null; daysActive: number }> => {
    const credentialsList = await fetchCredentials(3, forceRefresh);
    const cleanServiceName = serviceName.split('|')[0].trim().toLowerCase();

    // Demo override
    if (user.phoneNumber === '6789' || user.name === 'Demo') {
        let storedMap: Record<string, { email: string; password: string; publishedAt?: string }> = {};
        try {
            const { data } = await supabase.from('history_settings').select('value').eq('key', 'demo_credentials_map').single();
            if (data?.value) storedMap = JSON.parse(data.value);
        } catch {
            // keep empty map
        }

        const serviceKey = cleanServiceName.replace(/[^a-z]/g, '');
        const credentialData = storedMap[cleanServiceName] || storedMap[serviceKey];

        let demoEmail: string;
        let demoPassword: string;
        let publishedAt: string;
        let isCustom = false;

        if (credentialData) {
            demoEmail = credentialData.email;
            demoPassword = credentialData.password;
            publishedAt = credentialData.publishedAt || new Date().toISOString();
            isCustom = !demoEmail.includes('@eudorama.com') || !demoPassword.includes('DEMO');
        } else {
            const dateSuffix = Date.now().toString(36).slice(-4).toUpperCase();
            demoEmail = `demo.${serviceKey}${dateSuffix}@eudorama.com`;
            demoPassword = `PASS-${serviceKey.toUpperCase().slice(0, 4)}${dateSuffix}-DEMO`;
            publishedAt = '2020-01-01T00:00:00.000Z';
        }

        return {
            credential: {
                id: 'demo-id',
                service: serviceName,
                email: demoEmail,
                password: demoPassword,
                publishedAt,
                isVisible: true
            },
            alert: isCustom ? 'Demo (Credencial Real)' : 'Demo (Ficticio)',
            daysActive: 0
        };
    }

    const serviceCreds = getServiceCredentials(credentialsList, cleanServiceName);
    if (serviceCreds.length === 0) return { credential: null, alert: 'Nenhuma conta disponivel.', daysActive: 0 };

    // 1. Check if user already has an assigned credential in memory
    const existingCredId = getAssignedCredentialId(user.manualCredentials, serviceName);
    if (existingCredId) {
        const found = serviceCreds.find(c => c.id === existingCredId);
        if (found) {
            const health = calculateHealth(found, serviceName);
            return { credential: found, alert: health.alert, daysActive: health.daysActive };
        }
    }

    // 2. Check DB records (in case memory does not have manualCredentials yet)
    const distributionClients = await fetchDistributionClients();
    const userPhoneKey = normalizePhoneKey(user.phoneNumber);
    const dbClient = distributionClients.find(c => normalizePhoneKey(c.phone_number) === userPhoneKey || (user.id && c.id === user.id));
    if (dbClient?.manual_credentials) {
        const dbCredId = getAssignedCredentialId(dbClient.manual_credentials, serviceName);
        if (dbCredId) {
            const found = serviceCreds.find(c => c.id === dbCredId);
            if (found) {
                if (user.manualCredentials) {
                    user.manualCredentials[getCanonicalServiceKey(serviceName)] = found.id;
                    user.manualCredentials[serviceName] = found.id;
                }
                const health = calculateHealth(found, serviceName);
                return { credential: found, alert: health.alert, daysActive: health.daysActive };
            }
        }
    }

    // 3. Not assigned yet! Always pick the credential with fewest active clients (tie-break by fewest former clients):
    const exitHistory = await fetchCredentialExitHistory();
    const statsMap = buildServiceCredentialOccupancy(serviceCreds, distributionClients, cleanServiceName, exitHistory);
    const chosenCred = pickLeastActiveCredential(serviceCreds, statsMap);

    // Persist assignment to DB and user object immediately!
    const targetClientId = user.id || dbClient?.id;
    const targetPhone = user.phoneNumber || dbClient?.phone_number;
    const canonicalKey = getCanonicalServiceKey(cleanServiceName);

    if (targetClientId || targetPhone) {
        const currentManual = dbClient?.manual_credentials || user.manualCredentials || {};
        const nextManual = {
            ...currentManual,
            [canonicalKey]: chosenCred.id,
            [serviceName]: chosenCred.id
        };
        void (async () => {
            try {
                if (targetClientId) {
                    await supabase.from('clients').update({ manual_credentials: nextManual }).eq('id', targetClientId);
                } else if (targetPhone) {
                    await supabase.from('clients').update({ manual_credentials: nextManual }).eq('phone_number', targetPhone);
                }
                distributionClientsCache = null;
            } catch (err) {
                console.error('Erro ao persistir vínculo de credencial:', err);
            }
        })();
    }

    if (user.manualCredentials) {
        user.manualCredentials[canonicalKey] = chosenCred.id;
        user.manualCredentials[serviceName] = chosenCred.id;
    }

    const health = calculateHealth(chosenCred, serviceName);
    return {
        credential: chosenCred,
        alert: health.alert,
        daysActive: health.daysActive
    };
};

const calculateHealth = (cred: AppCredential, serviceName: string) => {
    const dateCreated = new Date(cred.publishedAt);
    const today = new Date();
    dateCreated.setHours(0, 0, 0, 0);
    today.setHours(0, 0, 0, 0);

    const diffTime = today.getTime() - dateCreated.getTime();
    const daysPassed = Math.floor(diffTime / (1000 * 60 * 60 * 24));
    const cycleDays = getAccountCycleDays(serviceName);
    const daysRemaining = cycleDays - daysPassed;

    let alertMsg: string | null = null;
    if (daysRemaining < 0) {
        alertMsg = `Conta expirada (${cycleDays} dias).`;
    } else if (daysRemaining <= 5) {
        alertMsg = daysRemaining === 0 ? 'Conta vence hoje.' : `Próximo do vencimento (${daysRemaining} dias restantes).`;
    }

    return { alert: alertMsg, daysActive: daysPassed, daysRemaining, cycleDays };
};

export const getClientsUsingCredential = async (credential: AppCredential, clients: ClientDBRow[]): Promise<ClientDBRow[]> => {
    const credServiceLower = credential.service.toLowerCase().split('|')[0].trim();
    return clients.filter(c => {
        if (c.deleted) return false;
        const linkedCredId = getAssignedCredentialId(c.manual_credentials, credServiceLower);
        return linkedCredId === credential.id;
    });
};

/**
 * Distribute unassigned active clients to the credentials with fewest total people
 * (counting active clients + recent expired + exited clients since last password change).
 * When forceRebalance is true, rebalances all active clients evenly while recording exits on old credentials.
 */
export const distributeUnassignedClients = async (
    serviceName: string,
    clientsList?: ClientDBRow[],
    forceRebalance = false
): Promise<{ assignedCount: number; errors: number }> => {
    const cleanServiceName = serviceName.split('|')[0].trim().toLowerCase();
    const canonicalKey = getCanonicalServiceKey(cleanServiceName);
    const allCreds = await fetchCredentials();
    const serviceCreds = getServiceCredentials(allCreds, cleanServiceName);
    if (serviceCreds.length === 0) return { assignedCount: 0, errors: 0 };

    let clients = clientsList;
    if (!clients) {
        const { data } = await supabase.from('clients').select('id,client_name,phone_number,subscriptions,duration_months,deleted,manual_credentials');
        clients = (data || []) as ClientDBRow[];
    }

    const exitHistory = await fetchCredentialExitHistory();
    const activeClients = clients.filter(c => {
        if (c.deleted) return false;
        return getClientServiceExpiryMs(c, cleanServiceName).isActive;
    });

    // Build occupancy stats (activeCount + formerCount per credential)
    const statsMap = buildServiceCredentialOccupancy(serviceCreds, clients, cleanServiceName, exitHistory);
    const credById = new Map<string, AppCredential>();
    serviceCreds.forEach(c => credById.set(c.id, c));

    const toAssign: ClientDBRow[] = [];

    activeClients.forEach(c => {
        const existingCredId = getAssignedCredentialId(c.manual_credentials, cleanServiceName);
        const validCred = existingCredId ? credById.get(existingCredId) : null;
        if (!validCred || forceRebalance) {
            if (forceRebalance && validCred) {
                const cur = statsMap.get(validCred.id) || { activeCount: 0, formerCount: 0 };
                statsMap.set(validCred.id, { ...cur, activeCount: Math.max(0, cur.activeCount - 1) });
            }
            toAssign.push(c);
        }
    });

    if (toAssign.length === 0) return { assignedCount: 0, errors: 0 };

    const shuffled = [...toAssign].sort(() => Math.random() - 0.5);
    const nowIso = new Date().toISOString();
    let exitHistoryChanged = false;
    let assignedCount = 0;
    let errors = 0;

    for (const client of shuffled) {
        const previousCredId = getAssignedCredentialId(client.manual_credentials, cleanServiceName);
        const chosen = pickLeastActiveCredential(serviceCreds, statsMap);
        const chosenStats = statsMap.get(chosen.id) || { activeCount: 0, formerCount: 0 };
        statsMap.set(chosen.id, { ...chosenStats, activeCount: chosenStats.activeCount + 1 });

        // If forceRebalance moved an active client off another valid credential, record the exit on the old credential
        if (previousCredId && previousCredId !== chosen.id) {
            const prevCred = credById.get(previousCredId);
            if (prevCred) {
                const prevVersionKey = getCredentialVersionKey(prevCred);
                const existingExits = Array.isArray(exitHistory[prevVersionKey]) ? exitHistory[prevVersionKey] : [];
                const alreadyRecorded = existingExits.some(ex => ex.clientId === client.id && ex.serviceLower === cleanServiceName);
                if (!alreadyRecorded) {
                    const expiryMs = getClientServiceExpiryMs(client, cleanServiceName).expiryMs;
                    exitHistory[prevVersionKey] = [
                        {
                            eventKey: `${client.id}::${cleanServiceName}::${prevVersionKey}::rebalance-${Date.now()}`,
                            clientId: client.id,
                            name: (client as any).client_name || 'Sem Nome',
                            phoneNumber: client.phone_number,
                            serviceLower: cleanServiceName,
                            serviceName: serviceName,
                            reason: 'Redistribuido para outra credencial',
                            leftAt: nowIso,
                            expiredAt: expiryMs ? new Date(expiryMs).toISOString() : undefined
                        },
                        ...existingExits
                    ];
                    exitHistoryChanged = true;
                    const prevStats = statsMap.get(prevCred.id) || { activeCount: 0, formerCount: 0 };
                    statsMap.set(prevCred.id, { ...prevStats, formerCount: prevStats.formerCount + 1 });
                }
            }
        }

        if (previousCredId === chosen.id) continue;

        const currentManual = client.manual_credentials || {};
        const nextManual = {
            ...currentManual,
            [canonicalKey]: chosen.id,
            [cleanServiceName]: chosen.id
        };
        client.manual_credentials = nextManual;

        try {
            const { error } = await supabase.from('clients').update({ manual_credentials: nextManual }).eq('id', client.id);
            if (error) errors++;
            else assignedCount++;
        } catch {
            errors++;
        }
    }

    if (exitHistoryChanged) {
        await saveCredentialExitHistory(exitHistory);
    }

    distributionClientsCache = null;
    return { assignedCount, errors };
};
