import { getServicePrice, getNonMonthlyServicePrice } from './pricingConfig.ts';

/**
 * Configuração financeira centralizada para custos e divisão de receitas.
 */

// --- CUSTOS DAS CONTAS (por ciclo de cobrança, por conta) ---
export const ACCOUNT_COSTS: Record<string, number> = {
    'Viki Pass': 38.99,
    'IQIYI': 9.99,
    'WeTV': 16.90,
    'Kocowa+': 0,
    'DramaBox': 0,
    'Youku': 19.90,
};

export const DAYS_IN_MONTH = 30;

export const ACCOUNT_CYCLE_DAYS: Record<string, number> = {
    'Viki Pass': 37, // Último pagamento + 37 dias (atualização devida no 38º dia)
    'IQIYI': 30,
    'Kocowa+': 15,
    'WeTV': 30,
    'DramaBox': 30,
    'Youku': 30,
};

// --- DIVISÃO DE CUSTOS (100% Orion) ---
export const getCostSplit = (_serviceName: string) => {
    return { orion: 1.0, iohanna: 0.0 };
};

// --- DIVISÃO DE RECEITAS (100% Orion) ---
export const getRevenueSplit = (_serviceName: string) => {
    return { orion: 1.0, iohanna: 0.0 };
};

// --- GASTOS COM ANÚNCIOS ---
export const DEFAULT_AD_SPEND_PER_DAY = 10.00;

// --- HELPERS ---
const findAccountKey = (serviceName: string): string | undefined => {
    return Object.keys(ACCOUNT_COSTS).find(k =>
        serviceName.toLowerCase().includes(k.toLowerCase()) || k.toLowerCase().includes(serviceName.toLowerCase())
    );
};

export const getAccountCost = (serviceName: string): number => {
    const key = findAccountKey(serviceName);
    return key ? ACCOUNT_COSTS[key] : 0;
};

export const getAccountCycleDays = (serviceName: string): number => {
    const key = Object.keys(ACCOUNT_CYCLE_DAYS).find(k =>
        serviceName.toLowerCase().includes(k.toLowerCase()) || k.toLowerCase().includes(serviceName.toLowerCase())
    );
    return key ? ACCOUNT_CYCLE_DAYS[key] : DAYS_IN_MONTH;
};

export const getAccountMonthlyCost = (serviceName: string): number => {
    const cycleCost = getAccountCost(serviceName);
    const cycleDays = getAccountCycleDays(serviceName);
    if (!cycleCost || !cycleDays) return 0;
    return cycleCost * (DAYS_IN_MONTH / cycleDays);
};

export const formatCurrency = (value: number): string => {
    return (Number(value) || 0).toFixed(2).replace('.', ',');
};

// --- CÁLCULO DE VENCIMENTO DE CONTAS DE APPS ---
export const getAccountExpiryDate = (publishedAt: string, serviceName: string): Date => {
    const pubDate = new Date(publishedAt);
    if (Number.isNaN(pubDate.getTime())) return new Date();
    const cycleDays = getAccountCycleDays(serviceName);
    const expiry = new Date(pubDate);
    expiry.setDate(expiry.getDate() + cycleDays);
    return expiry;
};

export const getAccountDaysRemaining = (publishedAt: string, serviceName: string): number => {
    const expiry = getAccountExpiryDate(publishedAt, serviceName);
    const now = new Date();
    expiry.setHours(0, 0, 0, 0);
    now.setHours(0, 0, 0, 0);
    return Math.ceil((expiry.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
};

export const getAccountStatus = (publishedAt: string, serviceName: string) => {
    const daysRemaining = getAccountDaysRemaining(publishedAt, serviceName);
    const expiryDate = getAccountExpiryDate(publishedAt, serviceName);
    
    if (daysRemaining < 0) {
        return {
            status: 'expired',
            label: 'Vencida',
            badgeClass: 'text-red-600 bg-red-50 border-red-200 dark:bg-red-900/30 dark:text-red-300 dark:border-red-800',
            daysRemaining,
            expiryDate,
            text: `Vencida há ${Math.abs(daysRemaining)} dias (${expiryDate.toLocaleDateString()})`
        };
    }
    if (daysRemaining <= 5) {
        return {
            status: 'expiring',
            label: daysRemaining === 0 ? 'Vence Hoje' : `Vence em ${daysRemaining}d`,
            badgeClass: 'text-amber-700 bg-amber-50 border-amber-200 dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-800',
            daysRemaining,
            expiryDate,
            text: daysRemaining === 0 ? `Vence hoje (${expiryDate.toLocaleDateString()})` : `Vence em ${daysRemaining} dias (${expiryDate.toLocaleDateString()})`
        };
    }
    return {
        status: 'healthy',
        label: 'Em Dia',
        badgeClass: 'text-emerald-700 bg-emerald-50 border-emerald-200 dark:bg-emerald-900/30 dark:text-emerald-300 dark:border-emerald-800',
        daysRemaining,
        expiryDate,
        text: `Vence em ${daysRemaining} dias (${expiryDate.toLocaleDateString()})`
    };
};

// --- LIMITES DE CAPACIDADE POR CONTA ---
export const CAPACITY_LIMITS: Record<string, number> = {
    'viki': 8,
    'viki pass': 8,
    'kocowa': 7,
    'kocowa+': 7,
    'iqiyi': 15,
    'wetv': 9999,
    'dramabox': 9999,
    'youku': 9999,
};

export const getCapacityLimit = (serviceName: string): number => {
    const s = serviceName.toLowerCase();
    const key = Object.keys(CAPACITY_LIMITS).find(k => s.includes(k) || k.includes(s));
    return key ? CAPACITY_LIMITS[key] : 10; // Default 10
};

export interface RealAccountExpenseOccurrence {
    id: string;
    service: string;
    email: string;
    expiryDate: Date;
    daysRemaining: number;
    cost: number;
    orionCost: number;
}

/**
 * Contabiliza exatamente quais credenciais realmente precisaram (ou precisam) de atualização/pagamento
 * dentro do período [periodStart, periodEnd], considerando cada ciclo de renovação (publishedAt + k * cycleDays).
 */
export const computeRealAccountExpensesForPeriod = (
    credentialsList: Array<{
        id: string;
        service: string;
        email: string;
        publishedAt?: string;
        published_at?: string;
        isVisible?: boolean;
        is_visible?: boolean;
    }>,
    periodStart: Date,
    periodEnd: Date
): {
    totalCost: number;
    orionCost: number;
    occurrences: RealAccountExpenseOccurrence[];
} => {
    const startNoon = new Date(periodStart.getFullYear(), periodStart.getMonth(), periodStart.getDate(), 12, 0, 0, 0);
    const endNoon = new Date(periodEnd.getFullYear(), periodEnd.getMonth(), periodEnd.getDate(), 12, 0, 0, 0);
    const occurrences: RealAccountExpenseOccurrence[] = [];
    let totalCost = 0;
    let orionCost = 0;

    for (const cred of credentialsList || []) {
        const visible = cred.isVisible !== undefined ? cred.isVisible : cred.is_visible;
        if (!visible) continue;
        const email = String(cred.email || '').trim();
        if (!email || email.toLowerCase().includes('demo')) continue;

        const pubRaw = cred.publishedAt || cred.published_at || '';
        const pubDate = new Date(pubRaw);
        if (Number.isNaN(pubDate.getTime())) continue;

        const cost = getAccountCost(cred.service);
        if (cost <= 0) continue;

        const cycleDays = Math.max(1, getAccountCycleDays(cred.service));
        const split = getCostSplit(cred.service);
        const orionShare = Number((cost * split.orion).toFixed(2));

        for (let k = 1; k <= 24; k++) {
            const cycleExpiry = new Date(pubDate);
            cycleExpiry.setDate(cycleExpiry.getDate() + k * cycleDays);
            const expNoon = new Date(cycleExpiry.getFullYear(), cycleExpiry.getMonth(), cycleExpiry.getDate(), 12, 0, 0, 0);
            if (expNoon > endNoon) break;
            if (expNoon >= startNoon) {
                occurrences.push({
                    id: `${cred.id}::cycle-${k}`,
                    service: cred.service,
                    email,
                    expiryDate: cycleExpiry,
                    daysRemaining: getAccountDaysRemaining(pubRaw, cred.service),
                    cost,
                    orionCost: orionShare
                });
                totalCost += cost;
                orionCost += orionShare;
            }
        }
    }

    occurrences.sort((a, b) => a.expiryDate.getTime() - b.expiryDate.getTime());
    return {
        totalCost: Number(totalCost.toFixed(2)),
        orionCost: Number(orionCost.toFixed(2)),
        occurrences
    };
};

// --- HELPERS COMPORTAMENTAIS E NÃO MENSAIS ---

const MIN_VALID_FINANCE_DATE_MS = new Date('2005-01-01T00:00:00.000Z').getTime();
const DEFAULT_FINANCE_SERVICES = ['Viki Pass', 'Kocowa+', 'IQIYI', 'WeTV', 'DramaBox', 'Youku'];

const parseValidFinanceDateMs = (raw?: string | null): number => {
    if (!raw) return 0;
    const ms = new Date(raw).getTime();
    if (Number.isNaN(ms) || ms < MIN_VALID_FINANCE_DATE_MS) return 0;
    return ms;
};

const parseFinanceSubscriptions = (subs: unknown, defaultDuration: number = 1): string[] => {
    let list: unknown[] = [];
    if (Array.isArray(subs)) {
        list = subs;
    } else if (typeof subs === 'string') {
        const cleaned = subs.replace(/^\{|\}$/g, '');
        if (!cleaned) list = [];
        else if (cleaned.includes(';')) list = cleaned.split(';');
        else if (cleaned.includes(',')) list = cleaned.split(',');
        else if (cleaned.includes('+')) list = cleaned.split('+');
        else list = [cleaned];
    }

    return (list || [])
        .map((s: unknown): string => {
            const str = String(s).trim().replace(/^"|"$/g, '');
            if (!str) return '';
            const parts = str.split('|');
            const name = parts[0] || 'Desconhecido';
            const date = parts[1] || '1970-01-01T00:00:00.000Z';
            const status = parts[2] || '0';
            const duration = (parts[3] && parts[3].trim() !== '') ? parts[3] : String(defaultDuration || 1);
            const tolerance = parts[4] || '';
            const originalPaymentDate = parts[5] || date;
            return `${name}|${date}|${status}|${duration}|${tolerance}|${originalPaymentDate}`;
        })
        .filter((s: string): boolean => s.length > 0 && s.toLowerCase() !== 'null' && s !== '""' && !s.startsWith('|'));
};

const calcSubExpiryDate = (dateStr: string, months: number): Date => {
    const d = new Date(dateStr);
    if (Number.isNaN(d.getTime())) return new Date();
    const daysToAdd = (months || 1) * 30;
    d.setDate(d.getDate() + daysToAdd);
    return d;
};

const calcSubDaysRemaining = (expiryDate: Date, nowRef?: Date): number => {
    const exp = new Date(expiryDate);
    const now = nowRef ? new Date(nowRef) : new Date();
    exp.setHours(0, 0, 0, 0);
    now.setHours(0, 0, 0, 0);
    return Math.ceil((exp.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
};

const isSubToleranceActive = (raw?: string | null, nowRef?: Date): boolean => {
    if (!raw) return false;
    const tol = new Date(raw);
    if (Number.isNaN(tol.getTime())) return false;
    tol.setHours(23, 59, 59, 999);
    const now = nowRef ? new Date(nowRef) : new Date();
    return tol.getTime() >= now.getTime();
};

const resolveCanonicalFinanceService = (rawName: string): string => {
    const s = String(rawName || '').toLowerCase().trim();
    if (s.includes('viki')) return 'Viki Pass';
    if (s.includes('kocowa')) return 'Kocowa+';
    if (s.includes('iqiyi') || s.includes('iqyi')) return 'IQIYI';
    if (s.includes('wetv')) return 'WeTV';
    if (s.includes('dramabox')) return 'DramaBox';
    if (s.includes('youku')) return 'Youku';
    return String(rawName || '').trim() || 'Outros';
};

export interface EstimatedFactorsSummary {
    totalMonthlySubs: number;
    renewedSubsCount: number;
    avgRenewals: number;
    earlyPayersCount: number;
    avgEarlyDays: number;
    latePayersCount: number;
    avgLateDays: number;
    recoverableOverdueCount: number;
}

export interface EstimatedFinanceResult {
    estimatedMonthlyGross: number;
    estimatedMonthlyNet: number;
    estimatedPeriodGross: number;
    estimatedPeriodNet: number;
    estimatedPeriodCount: number;
    factors: EstimatedFactorsSummary;
}

export interface FinanceClientInput {
    id?: string;
    client_name?: string;
    phone_number?: string;
    subscriptions?: unknown;
    duration_months?: number;
    deleted?: boolean;
    purchase_date?: string | null;
    created_at?: string | null;
}

export interface FinanceHistoryLogInput {
    action?: string;
    details?: string;
    created_at?: string;
}

export interface ComputeEstimatedFinanceParams {
    clients: FinanceClientInput[];
    historyLogs?: FinanceHistoryLogInput[];
    totalMonthlyAccountCosts: number;
    monthlyAdSpend: number;
    periodStart?: Date;
    periodEnd?: Date;
    periodAccountCosts?: number;
    periodAdSpend?: number;
}

/**
 * Calcula o "Valor Estimado" (Bruto e Líquido) levando em conta:
 * 1 - Quantidade de renovações já feitas por cada cliente
 * 2 - Quanto cada cliente costuma demorar para renovar após o vencimento
 * 3 - Quanto cada cliente tende a pagar adiantado
 */
export const computeEstimatedFinanceMetrics = (
    params: ComputeEstimatedFinanceParams
): EstimatedFinanceResult => {
    const {
        clients,
        historyLogs = [],
        totalMonthlyAccountCosts,
        monthlyAdSpend,
        periodStart,
        periodEnd,
        periodAccountCosts = 0,
        periodAdSpend = 0
    } = params;

    const now = new Date();
    const todayNoon = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12, 0, 0, 0);
    const startNoon = periodStart
        ? new Date(periodStart.getFullYear(), periodStart.getMonth(), periodStart.getDate(), 12, 0, 0, 0)
        : null;
    const endNoon = periodEnd
        ? new Date(periodEnd.getFullYear(), periodEnd.getMonth(), periodEnd.getDate(), 12, 0, 0, 0)
        : null;

    // Pré-indexa renovações explícitas nos logs para complementar histórico por cliente
    const logRenewalsByPhone8 = new Map<string, number>();
    const logRenewalsByName = new Map<string, number>();

    for (const log of historyLogs) {
        if (log?.action !== 'Assinatura Renovada') continue;
        const details = String(log.details || '');
        const digitMatches = details.match(/\d{8,13}/g) || [];
        const seenPhone8 = new Set<string>();
        for (const digits of digitMatches) {
            const p8 = digits.slice(-8);
            if (!seenPhone8.has(p8)) {
                seenPhone8.add(p8);
                logRenewalsByPhone8.set(p8, (logRenewalsByPhone8.get(p8) || 0) + 1);
            }
        }
        const colonIdx = details.indexOf(':');
        if (colonIdx >= 0) {
            const namePart = details.slice(colonIdx + 1).split('(')[0].trim().toLowerCase();
            if (namePart && namePart.length >= 3) {
                logRenewalsByName.set(namePart, (logRenewalsByName.get(namePart) || 0) + 1);
            }
        }
    }

    let estimatedMonthlyGross = 0;
    let estimatedPeriodGross = 0;
    let estimatedPeriodCount = 0;

    let totalMonthlySubs = 0;
    let totalRenewalsSum = 0;
    let renewedSubsCount = 0;
    let earlyPayersCount = 0;
    let earlyDaysSum = 0;
    let latePayersCount = 0;
    let lateDaysSum = 0;
    let recoverableOverdueCount = 0;

    for (const client of clients || []) {
        if (client?.deleted) continue;

        const phoneDigits = String(client.phone_number || '').replace(/\D/g, '');
        const phone8 = phoneDigits.length >= 8 ? phoneDigits.slice(-8) : '';
        const nameKey = String(client.client_name || '').trim().toLowerCase();
        const logRenewals = Math.max(
            phone8 ? (logRenewalsByPhone8.get(phone8) || 0) : 0,
            nameKey ? (logRenewalsByName.get(nameKey) || 0) : 0
        );

        const purchaseMs = parseValidFinanceDateMs(client.purchase_date);
        const createdMs = parseValidFinanceDateMs(client.created_at);

        const subs = parseFinanceSubscriptions(client.subscriptions, client.duration_months || 1);
        for (const sub of subs) {
            const parts = sub.split('|');
            const duration = parseInt(parts[3] || '1', 10) || 1;
            if (duration !== 1) continue; // Apenas contas mensais entram no Valor Estimado mensal/período

            const serviceName = parts[0];
            const startDateStr = parts[1];
            const toleranceStr = parts[4];
            const paidAtStr = parts[5];

            const price = getServicePrice(serviceName, 1);
            if (price <= 0) continue;

            totalMonthlySubs++;

            const startMs = parseValidFinanceDateMs(startDateStr);
            const paidAtMs = parseValidFinanceDateMs(paidAtStr);
            const expiry = calcSubExpiryDate(startDateStr, duration);
            const expiryMs = expiry.getTime();
            const daysRemaining = calcSubDaysRemaining(expiry, now);
            const toleranceActive = isSubToleranceActive(toleranceStr, now);

            // 1. Fator 1: Quantas renovações já fez
            const validOriginCandidates = [purchaseMs, createdMs, startMs].filter(ms => ms > 0);
            const originMs = validOriginCandidates.length > 0 ? Math.min(...validOriginCandidates) : 0;
            const cyclesFromOrigin =
                originMs > 0 && expiryMs > originMs
                    ? Math.max(0, Math.round((expiryMs - originMs) / (30 * 86400_000)) - 1)
                    : 0;
            const renewalsCount = Math.max(cyclesFromOrigin, logRenewals);

            totalRenewalsSum += renewalsCount;
            if (renewalsCount > 0) renewedSubsCount++;

            let baseProb = 0.62;
            if (renewalsCount === 1) baseProb = 0.80;
            else if (renewalsCount === 2) baseProb = 0.90;
            else if (renewalsCount >= 3) baseProb = 0.96;

            // 2 & 3. Fatores 2 e 3: Deslocamento pago vs vencimento de referência (paidAt - startDate)
            let rawOffsetDays = 0;
            if (paidAtMs > 0 && startMs > 0) {
                const diffHours = Math.abs(paidAtMs - startMs) / 3600_000;
                if (renewalsCount >= 1 || diffHours >= 12) {
                    rawOffsetDays = (paidAtMs - startMs) / 86400_000;
                }
            }
            const offsetDays = Math.max(-15, Math.min(25, rawOffsetDays));
            const earlyDays = offsetDays < -0.5 ? Math.round(Math.abs(offsetDays)) : 0;
            const lateDays = offsetDays > 0.5 ? Math.round(offsetDays) : 0;

            if (earlyDays > 0) {
                earlyPayersCount++;
                earlyDaysSum += earlyDays;
            } else if (lateDays > 0) {
                latePayersCount++;
                lateDaysSum += lateDays;
            }

            // Peso comportamental combinado
            let weight = 0;
            if (daysRemaining >= 0 || toleranceActive) {
                weight = baseProb;
                if (earlyDays >= 1) {
                    weight += Math.min(0.08, 0.03 + earlyDays * 0.012);
                }
                if (lateDays >= 3) {
                    weight -= Math.min(0.10, lateDays * 0.015);
                }
                weight = Math.max(0.25, Math.min(0.99, weight));
            } else {
                const overdueDays = Math.abs(daysRemaining);
                const personalDelayWindow = Math.max(3, lateDays + 2);
                if (overdueDays <= personalDelayWindow) {
                    weight = Math.min(0.95, baseProb * 0.82 + (renewalsCount >= 2 ? 0.05 : 0));
                    recoverableOverdueCount++;
                } else if (overdueDays <= 30) {
                    weight = baseProb * 0.78 * Math.exp(-0.22 * (overdueDays - personalDelayWindow));
                    if (weight >= 0.15) recoverableOverdueCount++;
                } else {
                    weight = 0;
                }
            }

            // Velocidade de caixa mensal (adiantado gira mais rápido, atraso prolongado gira mais devagar)
            const velocityFactor = 1 + Math.max(-0.04, Math.min(0.04, -offsetDays * 0.003));
            estimatedMonthlyGross += price * weight * velocityFactor;

            // Estimativa para o período consultado
            if (startNoon && endNoon && weight > 0) {
                const expectedPay = new Date(expiry);
                expectedPay.setDate(expectedPay.getDate() + Math.round(offsetDays));
                let effectivePayNoon = new Date(
                    expectedPay.getFullYear(),
                    expectedPay.getMonth(),
                    expectedPay.getDate(),
                    12,
                    0,
                    0,
                    0
                );
                if (daysRemaining < 0 && !toleranceActive && effectivePayNoon < todayNoon) {
                    effectivePayNoon = todayNoon;
                }
                if (effectivePayNoon >= startNoon && effectivePayNoon <= endNoon) {
                    estimatedPeriodGross += price * weight;
                    estimatedPeriodCount++;
                }
            }
        }
    }

    const roundedMonthlyGross = Number(estimatedMonthlyGross.toFixed(2));
    const roundedMonthlyNet = Number((roundedMonthlyGross - totalMonthlyAccountCosts - monthlyAdSpend).toFixed(2));
    const roundedPeriodGross = Number(estimatedPeriodGross.toFixed(2));
    const roundedPeriodNet = Number((roundedPeriodGross - periodAccountCosts - periodAdSpend).toFixed(2));

    return {
        estimatedMonthlyGross: roundedMonthlyGross,
        estimatedMonthlyNet: roundedMonthlyNet,
        estimatedPeriodGross: roundedPeriodGross,
        estimatedPeriodNet: roundedPeriodNet,
        estimatedPeriodCount,
        factors: {
            totalMonthlySubs,
            renewedSubsCount,
            avgRenewals: totalMonthlySubs > 0 ? Number((totalRenewalsSum / totalMonthlySubs).toFixed(2)) : 0,
            earlyPayersCount,
            avgEarlyDays: earlyPayersCount > 0 ? Number((earlyDaysSum / earlyPayersCount).toFixed(1)) : 0,
            latePayersCount,
            avgLateDays: latePayersCount > 0 ? Number((lateDaysSum / latePayersCount).toFixed(1)) : 0,
            recoverableOverdueCount
        }
    };
};

export interface NonMonthlyAppBreakdown {
    service: string;
    monthlyUnitPrice: number;
    unit3m: number;
    unit6m: number;
    unit12m: number;
    activeCount: number;
    tier3Count: number;
    tier6Count: number;
    tier12PlusCount: number;
    grossTotal: number;
    costTotal: number;
    netTotal: number;
    monthlyEquivalentGross: number;
    monthlyEquivalentNet: number;
    expiredCount: number;
}

export interface NonMonthlyFinanceStats {
    activeCount: number;
    expiredCount: number;
    grossTotal: number;
    costTotal: number;
    netTotal: number;
    monthlyEquivalentGross: number;
    monthlyEquivalentCost: number;
    monthlyEquivalentNet: number;
    byService: NonMonthlyAppBreakdown[];
}

export interface FinanceCredentialInput {
    id?: string;
    service: string;
    email?: string;
    isVisible?: boolean;
    is_visible?: boolean;
}

/**
 * Calcula Lucro Bruto e Lucro Líquido exclusivamente para contas NÃO MENSAIS (a partir de 3 meses).
 * Regra de valor: (preço_mensal * meses) - 50%, separado dos cálculos das contas mensais.
 */
export const computeNonMonthlyFinanceStats = (
    clients: FinanceClientInput[],
    credentialsList: FinanceCredentialInput[],
    servicesList: string[] = DEFAULT_FINANCE_SERVICES
): NonMonthlyFinanceStats => {
    const serviceNames = Array.from(new Set(servicesList.map(resolveCanonicalFinanceService)));
    const activeSeatCounts: Record<string, number> = {};
    const visibleMonthlyCostByService: Record<string, number> = {};

    for (const s of serviceNames) {
        activeSeatCounts[s] = 0;
        visibleMonthlyCostByService[s] = 0;
    }

    // Custo mensal visível das credenciais por serviço
    for (const cred of credentialsList || []) {
        const visible = cred.isVisible !== undefined ? cred.isVisible : cred.is_visible;
        if (!visible) continue;
        const email = String(cred.email || '').trim().toLowerCase();
        if (email.includes('demo')) continue;
        const canonical = resolveCanonicalFinanceService(cred.service);
        const mCost = getAccountMonthlyCost(cred.service);
        visibleMonthlyCostByService[canonical] = (visibleMonthlyCostByService[canonical] || 0) + mCost;
    }

    const activeClients = (clients || []).filter(c => !c?.deleted);

    // 1ª passada: total de vagas ativas por serviço (mensais + não mensais) para rateio proporcional justo do custo
    for (const client of activeClients) {
        const subs = parseFinanceSubscriptions(client.subscriptions, client.duration_months || 1);
        for (const sub of subs) {
            const parts = sub.split('|');
            const canonical = resolveCanonicalFinanceService(parts[0]);
            const duration = parseInt(parts[3] || '1', 10) || 1;
            const expiry = calcSubExpiryDate(parts[1], duration);
            const daysLeft = calcSubDaysRemaining(expiry);
            if (daysLeft >= 0 || isSubToleranceActive(parts[4])) {
                activeSeatCounts[canonical] = (activeSeatCounts[canonical] || 0) + 1;
            }
        }
    }

    const seatMonthlyCostByService: Record<string, number> = {};
    for (const s of Object.keys(visibleMonthlyCostByService)) {
        const totalCost = visibleMonthlyCostByService[s] || 0;
        if (totalCost <= 0) {
            seatMonthlyCostByService[s] = 0;
            continue;
        }
        const totalSeats = activeSeatCounts[s] || 0;
        if (totalSeats > 0) {
            seatMonthlyCostByService[s] = totalCost / totalSeats;
        } else {
            const cap = getCapacityLimit(s);
            const divisor = cap > 0 && cap < 9000 ? cap : 5;
            seatMonthlyCostByService[s] = getAccountMonthlyCost(s) / divisor;
        }
    }

    const appMap: Record<string, NonMonthlyAppBreakdown> = {};
    for (const s of serviceNames) {
        const unitMonthly = getServicePrice(s, 1);
        appMap[s] = {
            service: s,
            monthlyUnitPrice: unitMonthly,
            unit3m: getNonMonthlyServicePrice(s, 3),
            unit6m: getNonMonthlyServicePrice(s, 6),
            unit12m: getNonMonthlyServicePrice(s, 12),
            activeCount: 0,
            tier3Count: 0,
            tier6Count: 0,
            tier12PlusCount: 0,
            grossTotal: 0,
            costTotal: 0,
            netTotal: 0,
            monthlyEquivalentGross: 0,
            monthlyEquivalentNet: 0,
            expiredCount: 0
        };
    }

    let activeCount = 0;
    let expiredCount = 0;
    let grossTotal = 0;
    let costTotal = 0;
    let monthlyEquivalentGross = 0;
    let monthlyEquivalentCost = 0;

    // 2ª passada: contabiliza exclusivamente assinaturas NÃO MENSAIS com duração >= 3 meses
    for (const client of activeClients) {
        const subs = parseFinanceSubscriptions(client.subscriptions, client.duration_months || 1);
        for (const sub of subs) {
            const parts = sub.split('|');
            const duration = parseInt(parts[3] || '1', 10) || 1;
            if (duration < 3) continue; // Mantém contas mensais (e <3m) 100% fora

            const canonical = resolveCanonicalFinanceService(parts[0]);
            if (!appMap[canonical]) {
                const unitMonthly = getServicePrice(canonical, 1);
                appMap[canonical] = {
                    service: canonical,
                    monthlyUnitPrice: unitMonthly,
                    unit3m: getNonMonthlyServicePrice(canonical, 3),
                    unit6m: getNonMonthlyServicePrice(canonical, 6),
                    unit12m: getNonMonthlyServicePrice(canonical, 12),
                    activeCount: 0,
                    tier3Count: 0,
                    tier6Count: 0,
                    tier12PlusCount: 0,
                    grossTotal: 0,
                    costTotal: 0,
                    netTotal: 0,
                    monthlyEquivalentGross: 0,
                    monthlyEquivalentNet: 0,
                    expiredCount: 0
                };
            }

            const expiry = calcSubExpiryDate(parts[1], duration);
            const daysLeft = calcSubDaysRemaining(expiry);
            const isActive = daysLeft >= 0 || isSubToleranceActive(parts[4]);

            if (!isActive) {
                expiredCount++;
                appMap[canonical].expiredCount++;
                continue;
            }

            const grossValue = getNonMonthlyServicePrice(canonical, duration);
            const monthlySeatCost = seatMonthlyCostByService[canonical] || 0;
            const proportionalCost = monthlySeatCost * duration;
            const netValue = grossValue - proportionalCost;

            activeCount++;
            grossTotal += grossValue;
            costTotal += proportionalCost;
            monthlyEquivalentGross += grossValue / duration;
            monthlyEquivalentCost += monthlySeatCost;

            const bucket = appMap[canonical];
            bucket.activeCount++;
            if (duration < 6) bucket.tier3Count++;
            else if (duration < 12) bucket.tier6Count++;
            else bucket.tier12PlusCount++;

            bucket.grossTotal += grossValue;
            bucket.costTotal += proportionalCost;
            bucket.netTotal += netValue;
            bucket.monthlyEquivalentGross += grossValue / duration;
            bucket.monthlyEquivalentNet += (grossValue / duration) - monthlySeatCost;
        }
    }

    const byService = Object.values(appMap).map(item => ({
        ...item,
        grossTotal: Number(item.grossTotal.toFixed(2)),
        costTotal: Number(item.costTotal.toFixed(2)),
        netTotal: Number(item.netTotal.toFixed(2)),
        monthlyEquivalentGross: Number(item.monthlyEquivalentGross.toFixed(2)),
        monthlyEquivalentNet: Number(item.monthlyEquivalentNet.toFixed(2))
    }));

    const roundedGross = Number(grossTotal.toFixed(2));
    const roundedCost = Number(costTotal.toFixed(2));
    const roundedNet = Number((roundedGross - roundedCost).toFixed(2));
    const roundedEqGross = Number(monthlyEquivalentGross.toFixed(2));
    const roundedEqCost = Number(monthlyEquivalentCost.toFixed(2));
    const roundedEqNet = Number((roundedEqGross - roundedEqCost).toFixed(2));

    return {
        activeCount,
        expiredCount,
        grossTotal: roundedGross,
        costTotal: roundedCost,
        netTotal: roundedNet,
        monthlyEquivalentGross: roundedEqGross,
        monthlyEquivalentCost: roundedEqCost,
        monthlyEquivalentNet: roundedEqNet,
        byService
    };
};
