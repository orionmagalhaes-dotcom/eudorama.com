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
