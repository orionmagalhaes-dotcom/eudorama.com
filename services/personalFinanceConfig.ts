/**
 * Motor puro de Finança Pessoal (gastos pessoais, receitas externas fora do sistema,
 * itens fixos/não fixos, catálogo de categorias, datas de vencimento/recebimento
 * e regras aprendidas pela IA).
 *
 * Livre de APIs de navegador ou Node (fs / import.meta.env) para uso idêntico
 * no painel admin React e no servidor WhatsApp/IA.
 */

import { DAYS_IN_MONTH, getAccountCost, getAccountExpiryDate } from './financeConfig.ts';

export const PERSONAL_FINANCE_SETTING_KEY = 'personal_finance_v1';

export const DEFAULT_PERSONAL_CATEGORIES: string[] = [
  'Contas EuDorama (Credenciais)',
  'Anúncios & Marketing',
  'Moradia',
  'Alimentação',
  'Transporte',
  'Contas & Internet',
  'Cartão de Crédito',
  'Saúde',
  'Lazer',
  'Compras',
  'Impostos & Taxas',
  'Educação',
  'Freelance',
  'Serviços Extras',
  'Investimentos',
  'Outros',
];

export const DEFAULT_PRESUMED_EXPENSES: Record<string, number> = {
  'Alimentação': 750,
  'Lazer': 350,
};

export type PersonalEntryType = 'expense' | 'income';
export type PersonalEntryStatus = 'pending' | 'paid';
export type PersonalAutoSource = 'credential' | 'ads';

export interface PersonalFinanceEntry {
  id: string;
  type: PersonalEntryType;
  title: string;
  category: string;
  amount: number;
  isFixed: boolean;
  dueDate: string; // YYYY-MM-DD
  dueDay: number; // 1..31
  status: PersonalEntryStatus;
  paidMonths: string[]; // ['YYYY-MM'] para lançamentos fixos
  notes: string;
  autoSource?: PersonalAutoSource;
  autoSourceRef?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PersonalFinanceStoreV1 {
  version: 1;
  categories: string[];
  learnedRules: string[];
  presumedExpenses: Record<string, number>;
  entries: PersonalFinanceEntry[];
  updatedAt: string;
}

export interface AddPersonalEntryInput {
  type: PersonalEntryType;
  title: string;
  category?: string;
  amount: number;
  isFixed?: boolean;
  dueDate?: string;
  dueDay?: number;
  status?: PersonalEntryStatus;
  notes?: string;
}

export interface UpdatePersonalEntryPatch {
  type?: PersonalEntryType;
  title?: string;
  category?: string;
  amount?: number;
  isFixed?: boolean;
  dueDate?: string;
  dueDay?: number;
  status?: PersonalEntryStatus;
  notes?: string;
}

export interface ResolvedPersonalEntry {
  id: string;
  type: PersonalEntryType;
  title: string;
  category: string;
  amount: number;
  isFixed: boolean;
  dueDate: string;
  dueDay: number;
  effectiveDueDate: string;
  effectiveStatus: PersonalEntryStatus;
  daysUntilDue: number;
  isOverdue: boolean;
  isDueToday: boolean;
  isUpcoming7d: boolean;
  notes: string;
  paidMonths: string[];
  autoSource?: PersonalAutoSource;
}

export interface CategoryBreakdownItem {
  category: string;
  total: number;
  count: number;
  percentage: number;
}

export interface PresumedExpenseItem {
  category: string;
  presumedAmount: number;
  actualSpent: number;
  remainingPresumed: number;
  overBudget: number;
  percentUsed: number;
}

export interface PersonalFinanceSummary {
  monthKey: string;
  todayIso: string;
  items: ResolvedPersonalEntry[];
  expenses: {
    total: number;
    fixedTotal: number;
    variableTotal: number;
    paidTotal: number;
    pendingTotal: number;
    overdueTotal: number;
    overdueCount: number;
    upcoming7dTotal: number;
    upcoming7dCount: number;
    count: number;
  };
  incomes: {
    total: number;
    fixedTotal: number;
    variableTotal: number;
    receivedTotal: number;
    pendingTotal: number;
    upcoming7dTotal: number;
    count: number;
  };
  expenseCategories: CategoryBreakdownItem[];
  incomeCategories: CategoryBreakdownItem[];
  presumedExpenses: {
    items: PresumedExpenseItem[];
    totalPresumed: number;
    totalRemainingPresumed: number;
    totalWithPresumed: number;
  };
  personalNetBalance: number;
  personalNetWithPresumed: number;
  eudoramaMonthlyNet: number;
  autoSystemExpensesTotal: number;
  consolidatedNetBalance: number;
  consolidatedNetWithPresumed: number;
}

const getBrasiliaNow = (nowRef?: Date): Date => {
  const base = nowRef ? nowRef.getTime() : Date.now();
  return new Date(base - 3 * 60 * 60 * 1000);
};

export const getCurrentBrasiliaDateIso = (nowRef?: Date): string => {
  return getBrasiliaNow(nowRef).toISOString().slice(0, 10);
};

export const getCurrentBrasiliaMonthKey = (nowRef?: Date): string => {
  return getCurrentBrasiliaDateIso(nowRef).slice(0, 7);
};

const pad2 = (n: number): string => String(n).padStart(2, '0');

const clampDay = (day: number): number => {
  if (!Number.isFinite(day)) return 1;
  return Math.max(1, Math.min(31, Math.trunc(day)));
};

const getDaysInMonth = (year: number, month1Based: number): number => {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
};

export const buildEffectiveDateForMonth = (monthKey: string, dueDay: number): string => {
  const match = /^(\d{4})-(\d{2})$/.exec(String(monthKey || '').trim());
  const nowIso = getCurrentBrasiliaDateIso();
  const year = match ? parseInt(match[1], 10) : parseInt(nowIso.slice(0, 4), 10);
  const month = match ? parseInt(match[2], 10) : parseInt(nowIso.slice(5, 7), 10);
  const maxDay = getDaysInMonth(year, month);
  const clamped = Math.max(1, Math.min(maxDay, clampDay(dueDay)));
  return `${year}-${pad2(month)}-${pad2(clamped)}`;
};

const shiftIsoDays = (baseIso: string, deltaDays: number): string => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(baseIso);
  if (!match) return getCurrentBrasiliaDateIso();
  const ms = Date.UTC(parseInt(match[1], 10), parseInt(match[2], 10) - 1, parseInt(match[3], 10));
  return new Date(ms + deltaDays * 86400_000).toISOString().slice(0, 10);
};

const diffIsoDays = (targetIso: string, baseIso: string): number => {
  const m1 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(targetIso);
  const m2 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(baseIso);
  if (!m1 || !m2) return 0;
  const t1 = Date.UTC(parseInt(m1[1], 10), parseInt(m1[2], 10) - 1, parseInt(m1[3], 10));
  const t2 = Date.UTC(parseInt(m2[1], 10), parseInt(m2[2], 10) - 1, parseInt(m2[3], 10));
  return Math.round((t1 - t2) / 86400_000);
};

export const parseFlexiblePersonalDate = (input?: string | null, referenceDateIso?: string): string => {
  const refIso = /^\d{4}-\d{2}-\d{2}$/.test(String(referenceDateIso || ''))
    ? String(referenceDateIso)
    : getCurrentBrasiliaDateIso();
  const raw = String(input || '').trim().toLowerCase();
  if (!raw) return refIso;

  if (raw === 'hoje') return refIso;
  if (raw === 'amanha' || raw === 'amanhã') return shiftIsoDays(refIso, 1);
  if (raw === 'ontem') return shiftIsoDays(refIso, -1);

  const isoMatch = raw.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/);
  if (isoMatch) {
    const y = parseInt(isoMatch[1], 10);
    const m = Math.max(1, Math.min(12, parseInt(isoMatch[2], 10)));
    const d = Math.max(1, Math.min(getDaysInMonth(y, m), parseInt(isoMatch[3], 10)));
    return `${y}-${pad2(m)}-${pad2(d)}`;
  }

  const dmyMatch = raw.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(20\d{2}|\d{2}))?\b/);
  if (dmyMatch) {
    const refYear = parseInt(refIso.slice(0, 4), 10);
    const y = dmyMatch[3]
      ? dmyMatch[3].length === 2
        ? 2000 + parseInt(dmyMatch[3], 10)
        : parseInt(dmyMatch[3], 10)
      : refYear;
    const m = Math.max(1, Math.min(12, parseInt(dmyMatch[2], 10)));
    const d = Math.max(1, Math.min(getDaysInMonth(y, m), parseInt(dmyMatch[1], 10)));
    return `${y}-${pad2(m)}-${pad2(d)}`;
  }

  const dayOnlyMatch = raw.match(/^(?:dia\s*)?(\d{1,2})$/);
  if (dayOnlyMatch) {
    const y = parseInt(refIso.slice(0, 4), 10);
    const m = parseInt(refIso.slice(5, 7), 10);
    const d = Math.max(1, Math.min(getDaysInMonth(y, m), parseInt(dayOnlyMatch[1], 10)));
    return `${y}-${pad2(m)}-${pad2(d)}`;
  }

  return refIso;
};

const mergeCategoryList = (customList: unknown): string[] => {
  const seen = new Set<string>();
  const result: string[] = [];

  const pushUnique = (val: unknown) => {
    const clean = String(val || '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(clean);
  };

  for (const cat of DEFAULT_PERSONAL_CATEGORIES) pushUnique(cat);
  if (Array.isArray(customList)) {
    for (const cat of customList) pushUnique(cat);
  }
  return result;
};

const findOrCreateCategoryLabel = (categories: string[], rawCategory?: string | null, fallbackType: PersonalEntryType = 'expense'): { category: string; categories: string[] } => {
  const defaultFallback = fallbackType === 'income' ? 'Freelance' : 'Outros';
  const clean = String(rawCategory || '').replace(/\s+/g, ' ').trim();
  if (!clean) {
    return { category: defaultFallback, categories };
  }
  const existing = categories.find((c) => c.toLowerCase() === clean.toLowerCase());
  if (existing) {
    return { category: existing, categories };
  }
  return { category: clean, categories: [...categories, clean] };
};

const mergePresumedExpenses = (raw: unknown): Record<string, number> => {
  const result: Record<string, number> = { ...DEFAULT_PRESUMED_EXPENSES };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const cat = String(k || '').replace(/\s+/g, ' ').trim();
      const num = Number(v);
      if (!cat || !Number.isFinite(num) || num < 0) continue;
      if (num === 0) {
        delete result[cat];
      } else {
        result[cat] = Number(num.toFixed(2));
      }
    }
  }
  return result;
};

export const createEmptyPersonalFinanceStore = (): PersonalFinanceStoreV1 => ({
  version: 1,
  categories: [...DEFAULT_PERSONAL_CATEGORIES],
  learnedRules: [],
  presumedExpenses: { ...DEFAULT_PRESUMED_EXPENSES },
  entries: [],
  updatedAt: new Date().toISOString(),
});

export const normalizePersonalFinanceStore = (raw: unknown): PersonalFinanceStoreV1 => {
  let obj: any = raw;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch {
      obj = null;
    }
  }
  if (!obj || typeof obj !== 'object') {
    return createEmptyPersonalFinanceStore();
  }

  let categories = mergeCategoryList(obj.categories);
  const learnedRules = Array.isArray(obj.learnedRules)
    ? Array.from(
        new Set<string>(
          obj.learnedRules
            .map((r: unknown) => String(r || '').trim())
            .filter(Boolean)
        )
      ).slice(-100)
    : [];

  const entries: PersonalFinanceEntry[] = [];
  if (Array.isArray(obj.entries)) {
    for (const item of obj.entries) {
      if (!item || typeof item !== 'object') continue;
      const type: PersonalEntryType = item.type === 'income' ? 'income' : 'expense';
      const title = String(item.title || '').trim();
      const amount = Number(item.amount);
      if (!title || !Number.isFinite(amount) || amount < 0) continue;

      const resolvedCat = findOrCreateCategoryLabel(categories, item.category, type);
      categories = resolvedCat.categories;

      const dueDate = parseFlexiblePersonalDate(item.dueDate);
      const parsedDay = parseInt(String(dueDate.slice(8, 10)), 10);
      const dueDay = clampDay(Number.isFinite(Number(item.dueDay)) ? Number(item.dueDay) : parsedDay);
      const isFixed = Boolean(item.isFixed);
      const status: PersonalEntryStatus = item.status === 'paid' ? 'paid' : 'pending';
      const paidMonths = Array.isArray(item.paidMonths)
        ? Array.from(
            new Set<string>(
              item.paidMonths
                .map((m: unknown) => String(m || '').trim())
                .filter((m: string) => /^\d{4}-\d{2}$/.test(m))
            )
          ).sort()
        : [];

      entries.push({
        id: String(item.id || `pf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`),
        type,
        title,
        category: resolvedCat.category,
        amount: Number(amount.toFixed(2)),
        isFixed,
        dueDate,
        dueDay,
        status,
        paidMonths,
        notes: String(item.notes || '').trim(),
        ...(item.autoSource === 'credential' || item.autoSource === 'ads'
          ? { autoSource: item.autoSource as PersonalAutoSource }
          : {}),
        ...(item.autoSourceRef ? { autoSourceRef: String(item.autoSourceRef) } : {}),
        createdAt: String(item.createdAt || new Date().toISOString()),
        updatedAt: String(item.updatedAt || new Date().toISOString()),
      });
    }
  }

  return {
    version: 1,
    categories,
    learnedRules,
    presumedExpenses: mergePresumedExpenses(obj.presumedExpenses),
    entries,
    updatedAt: String(obj.updatedAt || new Date().toISOString()),
  };
};

export const addPersonalFinanceEntry = (
  store: PersonalFinanceStoreV1,
  input: AddPersonalEntryInput
): { store: PersonalFinanceStoreV1; entry: PersonalFinanceEntry } => {
  const nowIso = new Date().toISOString();
  const type: PersonalEntryType = input.type === 'income' ? 'income' : 'expense';
  const title = String(input.title || '').trim() || (type === 'income' ? 'Receita externa' : 'Gasto pessoal');
  const amount = Number(Math.max(0, Number(input.amount) || 0).toFixed(2));
  const isFixed = Boolean(input.isFixed);
  const dueDate = parseFlexiblePersonalDate(input.dueDate);
  const parsedDay = parseInt(dueDate.slice(8, 10), 10);
  const dueDay = clampDay(Number.isFinite(Number(input.dueDay)) ? Number(input.dueDay) : parsedDay);
  const status: PersonalEntryStatus = input.status === 'paid' ? 'paid' : 'pending';

  const { category, categories } = findOrCreateCategoryLabel(store.categories, input.category, type);
  const paidMonths = isFixed && status === 'paid' ? [dueDate.slice(0, 7)] : [];

  const entry: PersonalFinanceEntry = {
    id: `pf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type,
    title,
    category,
    amount,
    isFixed,
    dueDate,
    dueDay,
    status: isFixed ? 'pending' : status,
    paidMonths,
    notes: String(input.notes || '').trim(),
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  return {
    store: {
      ...store,
      categories,
      entries: [entry, ...store.entries],
      updatedAt: nowIso,
    },
    entry,
  };
};

export const updatePersonalFinanceEntry = (
  store: PersonalFinanceStoreV1,
  entryId: string,
  patch: UpdatePersonalEntryPatch
): { store: PersonalFinanceStoreV1; entry: PersonalFinanceEntry | null } => {
  const idx = store.entries.findIndex((e) => e.id === entryId);
  if (idx < 0) return { store, entry: null };

  const prev = store.entries[idx];
  const nextType: PersonalEntryType = patch.type ?? prev.type;
  const nextTitle = patch.title !== undefined ? String(patch.title).trim() || prev.title : prev.title;
  const nextAmount = patch.amount !== undefined
    ? Number(Math.max(0, Number(patch.amount) || 0).toFixed(2))
    : prev.amount;
  const nextIsFixed = patch.isFixed !== undefined ? Boolean(patch.isFixed) : prev.isFixed;
  const nextDueDate = patch.dueDate !== undefined ? parseFlexiblePersonalDate(patch.dueDate, prev.dueDate) : prev.dueDate;
  const parsedDay = parseInt(nextDueDate.slice(8, 10), 10);
  const nextDueDay = patch.dueDay !== undefined
    ? clampDay(patch.dueDay)
    : patch.dueDate !== undefined
      ? clampDay(parsedDay)
      : prev.dueDay;

  let categories = store.categories;
  let nextCategory = prev.category;
  if (patch.category !== undefined) {
    const resolved = findOrCreateCategoryLabel(categories, patch.category, nextType);
    categories = resolved.categories;
    nextCategory = resolved.category;
  }

  let nextStatus = patch.status !== undefined ? patch.status : prev.status;
  let nextPaidMonths = [...prev.paidMonths];
  const monthFromDue = nextDueDate.slice(0, 7);

  if (nextIsFixed && patch.status !== undefined) {
    if (patch.status === 'paid' && !nextPaidMonths.includes(monthFromDue)) {
      nextPaidMonths = [...nextPaidMonths, monthFromDue].sort();
    } else if (patch.status === 'pending') {
      nextPaidMonths = nextPaidMonths.filter((m) => m !== monthFromDue);
    }
    nextStatus = 'pending';
  }

  const nowIso = new Date().toISOString();
  const updatedEntry: PersonalFinanceEntry = {
    ...prev,
    type: nextType,
    title: nextTitle,
    category: nextCategory,
    amount: nextAmount,
    isFixed: nextIsFixed,
    dueDate: nextDueDate,
    dueDay: nextDueDay,
    status: nextStatus,
    paidMonths: nextPaidMonths,
    notes: patch.notes !== undefined ? String(patch.notes).trim() : prev.notes,
    updatedAt: nowIso,
  };

  const nextEntries = [...store.entries];
  nextEntries[idx] = updatedEntry;

  return {
    store: {
      ...store,
      categories,
      entries: nextEntries,
      updatedAt: nowIso,
    },
    entry: updatedEntry,
  };
};

export const setPersonalFinanceEntryMonthStatus = (
  store: PersonalFinanceStoreV1,
  entryId: string,
  status: PersonalEntryStatus,
  monthKey?: string
): { store: PersonalFinanceStoreV1; entry: PersonalFinanceEntry | null } => {
  const idx = store.entries.findIndex((e) => e.id === entryId);
  if (idx < 0) return { store, entry: null };

  const prev = store.entries[idx];
  const targetMonth = /^\d{4}-\d{2}$/.test(String(monthKey || ''))
    ? String(monthKey)
    : prev.dueDate.slice(0, 7);
  const nowIso = new Date().toISOString();

  let nextEntry: PersonalFinanceEntry;
  if (prev.isFixed) {
    const nextPaidMonths =
      status === 'paid'
        ? Array.from(new Set([...prev.paidMonths, targetMonth])).sort()
        : prev.paidMonths.filter((m) => m !== targetMonth);
    nextEntry = {
      ...prev,
      paidMonths: nextPaidMonths,
      updatedAt: nowIso,
    };
  } else {
    nextEntry = {
      ...prev,
      status,
      updatedAt: nowIso,
    };
  }

  const nextEntries = [...store.entries];
  nextEntries[idx] = nextEntry;

  return {
    store: {
      ...store,
      entries: nextEntries,
      updatedAt: nowIso,
    },
    entry: nextEntry,
  };
};

export const deletePersonalFinanceEntry = (
  store: PersonalFinanceStoreV1,
  entryId: string
): { store: PersonalFinanceStoreV1; removed: PersonalFinanceEntry | null } => {
  const target = store.entries.find((e) => e.id === entryId) || null;
  if (!target) return { store, removed: null };
  return {
    store: {
      ...store,
      entries: store.entries.filter((e) => e.id !== entryId),
      updatedAt: new Date().toISOString(),
    },
    removed: target,
  };
};

export const addPersonalCategory = (
  store: PersonalFinanceStoreV1,
  categoryName: string
): { store: PersonalFinanceStoreV1; added: string | null } => {
  const clean = String(categoryName || '').replace(/\s+/g, ' ').trim();
  if (!clean) return { store, added: null };
  const exists = store.categories.some((c) => c.toLowerCase() === clean.toLowerCase());
  if (exists) return { store, added: null };
  return {
    store: {
      ...store,
      categories: [...store.categories, clean],
      updatedAt: new Date().toISOString(),
    },
    added: clean,
  };
};

export const removePersonalCategory = (
  store: PersonalFinanceStoreV1,
  categoryName: string
): { store: PersonalFinanceStoreV1; removed: boolean } => {
  const clean = String(categoryName || '').trim().toLowerCase();
  if (!clean) return { store, removed: false };
  const isDefault = DEFAULT_PERSONAL_CATEGORIES.some((d) => d.toLowerCase() === clean);
  if (isDefault) return { store, removed: false };
  const nextCats = store.categories.filter((c) => c.toLowerCase() !== clean);
  if (nextCats.length === store.categories.length) return { store, removed: false };
  return {
    store: {
      ...store,
      categories: nextCats,
      updatedAt: new Date().toISOString(),
    },
    removed: true,
  };
};

export const addPersonalLearnedRule = (
  store: PersonalFinanceStoreV1,
  ruleText: string
): { store: PersonalFinanceStoreV1; saved: string | null } => {
  const clean = String(ruleText || '').replace(/\s+/g, ' ').trim();
  if (!clean) return { store, saved: null };
  if (store.learnedRules.some((r) => r.toLowerCase() === clean.toLowerCase())) {
    return { store, saved: clean };
  }
  return {
    store: {
      ...store,
      learnedRules: [...store.learnedRules, clean].slice(-100),
      updatedAt: new Date().toISOString(),
    },
    saved: clean,
  };
};

export const removePersonalLearnedRule = (
  store: PersonalFinanceStoreV1,
  queryOrIndex: string
): { store: PersonalFinanceStoreV1; removed: boolean } => {
  const raw = String(queryOrIndex || '').trim();
  if (!raw) return { store, removed: false };

  let next = store.learnedRules;
  if (/^\d{1,3}$/.test(raw)) {
    const idx = parseInt(raw, 10) - 1;
    if (idx >= 0 && idx < store.learnedRules.length) {
      next = store.learnedRules.filter((_, i) => i !== idx);
    }
  } else {
    const lower = raw.toLowerCase();
    next = store.learnedRules.filter((r) => !r.toLowerCase().includes(lower));
  }

  if (next.length === store.learnedRules.length) {
    return { store, removed: false };
  }
  return {
    store: {
      ...store,
      learnedRules: next,
      updatedAt: new Date().toISOString(),
    },
    removed: true,
  };
};

export const setPresumedExpense = (
  store: PersonalFinanceStoreV1,
  categoryName: string,
  amount: number
): { store: PersonalFinanceStoreV1; category: string; amount: number } => {
  const { category, categories } = findOrCreateCategoryLabel(store.categories, categoryName, 'expense');
  const val = Number(Math.max(0, Number(amount) || 0).toFixed(2));
  const nextPresumed = { ...(store.presumedExpenses || { ...DEFAULT_PRESUMED_EXPENSES }) };
  if (val <= 0) {
    delete nextPresumed[category];
  } else {
    nextPresumed[category] = val;
  }
  return {
    store: {
      ...store,
      categories,
      presumedExpenses: nextPresumed,
      updatedAt: new Date().toISOString(),
    },
    category,
    amount: val,
  };
};

export const computePersonalFinanceSummary = (
  store: PersonalFinanceStoreV1,
  monthKeyInput?: string,
  eudoramaMonthlyNet: number = 0,
  todayIsoInput?: string
): PersonalFinanceSummary => {
  const todayIso = /^\d{4}-\d{2}-\d{2}$/.test(String(todayIsoInput || ''))
    ? String(todayIsoInput)
    : getCurrentBrasiliaDateIso();
  const monthKey = /^\d{4}-\d{2}$/.test(String(monthKeyInput || ''))
    ? String(monthKeyInput)
    : todayIso.slice(0, 7);

  const items: ResolvedPersonalEntry[] = [];

  for (const entry of store.entries) {
    const startMonth = entry.dueDate.slice(0, 7);
    if (entry.isFixed) {
      if (monthKey < startMonth) continue;
    } else {
      if (startMonth !== monthKey) continue;
    }

    const effectiveDueDate = entry.isFixed
      ? buildEffectiveDateForMonth(monthKey, entry.dueDay)
      : entry.dueDate;
    const effectiveStatus: PersonalEntryStatus = entry.isFixed
      ? entry.paidMonths.includes(monthKey)
        ? 'paid'
        : 'pending'
      : entry.status;
    const daysUntilDue = diffIsoDays(effectiveDueDate, todayIso);
    const isPending = effectiveStatus === 'pending';

    items.push({
      id: entry.id,
      type: entry.type,
      title: entry.title,
      category: entry.category,
      amount: entry.amount,
      isFixed: entry.isFixed,
      dueDate: entry.dueDate,
      dueDay: entry.dueDay,
      effectiveDueDate,
      effectiveStatus,
      daysUntilDue,
      isOverdue: isPending && daysUntilDue < 0,
      isDueToday: isPending && daysUntilDue === 0,
      isUpcoming7d: isPending && daysUntilDue >= 0 && daysUntilDue <= 7,
      notes: entry.notes,
      paidMonths: entry.paidMonths,
      ...(entry.autoSource ? { autoSource: entry.autoSource } : {}),
    });
  }

  items.sort((a, b) => a.effectiveDueDate.localeCompare(b.effectiveDueDate) || a.title.localeCompare(b.title));

  let expTotal = 0;
  let expFixed = 0;
  let expVariable = 0;
  let expPaid = 0;
  let expPending = 0;
  let expOverdue = 0;
  let expOverdueCount = 0;
  let expUp7 = 0;
  let expUp7Count = 0;
  let expCount = 0;
  let autoSystemExpensesTotal = 0;

  let incTotal = 0;
  let incFixed = 0;
  let incVariable = 0;
  let incReceived = 0;
  let incPending = 0;
  let incUp7 = 0;
  let incCount = 0;

  const expCatMap = new Map<string, { total: number; count: number }>();
  const incCatMap = new Map<string, { total: number; count: number }>();

  for (const item of items) {
    if (item.type === 'expense') {
      expCount++;
      expTotal += item.amount;
      if (item.autoSource === 'credential' || item.autoSource === 'ads') {
        autoSystemExpensesTotal += item.amount;
      }
      if (item.isFixed) expFixed += item.amount;
      else expVariable += item.amount;

      if (item.effectiveStatus === 'paid') {
        expPaid += item.amount;
      } else {
        expPending += item.amount;
        if (item.isOverdue) {
          expOverdue += item.amount;
          expOverdueCount++;
        } else if (item.isUpcoming7d) {
          expUp7 += item.amount;
          expUp7Count++;
        }
      }

      const cur = expCatMap.get(item.category) || { total: 0, count: 0 };
      cur.total += item.amount;
      cur.count += 1;
      expCatMap.set(item.category, cur);
    } else {
      incCount++;
      incTotal += item.amount;
      if (item.isFixed) incFixed += item.amount;
      else incVariable += item.amount;

      if (item.effectiveStatus === 'paid') {
        incReceived += item.amount;
      } else {
        incPending += item.amount;
        if (item.daysUntilDue >= 0 && item.daysUntilDue <= 7) {
          incUp7 += item.amount;
        }
      }

      const cur = incCatMap.get(item.category) || { total: 0, count: 0 };
      cur.total += item.amount;
      cur.count += 1;
      incCatMap.set(item.category, cur);
    }
  }

  const toCatBreakdown = (map: Map<string, { total: number; count: number }>, grandTotal: number): CategoryBreakdownItem[] =>
    Array.from(map.entries())
      .map(([category, info]) => ({
        category,
        total: Number(info.total.toFixed(2)),
        count: info.count,
        percentage: grandTotal > 0 ? Number(((info.total / grandTotal) * 100).toFixed(1)) : 0,
      }))
      .sort((a, b) => b.total - a.total);

  const roundedExpTotal = Number(expTotal.toFixed(2));
  const roundedIncTotal = Number(incTotal.toFixed(2));
  const roundedAutoSys = Number(autoSystemExpensesTotal.toFixed(2));
  const roundedEudoramaNet = Number((Number(eudoramaMonthlyNet) || 0).toFixed(2));
  const personalNetBalance = Number((roundedIncTotal - roundedExpTotal).toFixed(2));
  // Evita abater duas vezes credenciais e anúncios que já foram descontados de eudoramaMonthlyNet
  const consolidatedNetBalance = Number((roundedEudoramaNet + roundedAutoSys + roundedIncTotal - roundedExpTotal).toFixed(2));

  // Gastos presumidos mensais (Alimentação R$ 750,00, Lazer R$ 350,00, etc.)
  const presumedMap = store.presumedExpenses || DEFAULT_PRESUMED_EXPENSES;
  const presumedItems: PresumedExpenseItem[] = [];
  let totalPresumed = 0;
  let totalRemainingPresumed = 0;

  for (const [cat, presumedValRaw] of Object.entries(presumedMap)) {
    const presumedAmount = Number(Math.max(0, Number(presumedValRaw) || 0).toFixed(2));
    if (presumedAmount <= 0) continue;
    const matchedCatEntry = Array.from(expCatMap.entries()).find(
      ([k]) => k.toLowerCase() === cat.toLowerCase()
    );
    const actualSpent = Number((matchedCatEntry ? matchedCatEntry[1].total : 0).toFixed(2));
    const remainingPresumed = Number(Math.max(0, presumedAmount - actualSpent).toFixed(2));
    const overBudget = Number(Math.max(0, actualSpent - presumedAmount).toFixed(2));
    const percentUsed = presumedAmount > 0 ? Number(((actualSpent / presumedAmount) * 100).toFixed(1)) : 0;

    totalPresumed += presumedAmount;
    totalRemainingPresumed += remainingPresumed;
    presumedItems.push({
      category: cat,
      presumedAmount,
      actualSpent,
      remainingPresumed,
      overBudget,
      percentUsed,
    });
  }

  const roundedPresumed = Number(totalPresumed.toFixed(2));
  const roundedRemainingPresumed = Number(totalRemainingPresumed.toFixed(2));
  const totalWithPresumed = Number((roundedExpTotal + roundedRemainingPresumed).toFixed(2));
  const personalNetWithPresumed = Number((roundedIncTotal - totalWithPresumed).toFixed(2));
  const consolidatedNetWithPresumed = Number((consolidatedNetBalance - roundedRemainingPresumed).toFixed(2));

  return {
    monthKey,
    todayIso,
    items,
    expenses: {
      total: roundedExpTotal,
      fixedTotal: Number(expFixed.toFixed(2)),
      variableTotal: Number(expVariable.toFixed(2)),
      paidTotal: Number(expPaid.toFixed(2)),
      pendingTotal: Number(expPending.toFixed(2)),
      overdueTotal: Number(expOverdue.toFixed(2)),
      overdueCount: expOverdueCount,
      upcoming7dTotal: Number(expUp7.toFixed(2)),
      upcoming7dCount: expUp7Count,
      count: expCount,
    },
    incomes: {
      total: roundedIncTotal,
      fixedTotal: Number(incFixed.toFixed(2)),
      variableTotal: Number(incVariable.toFixed(2)),
      receivedTotal: Number(incReceived.toFixed(2)),
      pendingTotal: Number(incPending.toFixed(2)),
      upcoming7dTotal: Number(incUp7.toFixed(2)),
      count: incCount,
    },
    expenseCategories: toCatBreakdown(expCatMap, roundedExpTotal),
    incomeCategories: toCatBreakdown(incCatMap, roundedIncTotal),
    presumedExpenses: {
      items: presumedItems,
      totalPresumed: roundedPresumed,
      totalRemainingPresumed: roundedRemainingPresumed,
      totalWithPresumed,
    },
    personalNetBalance,
    personalNetWithPresumed,
    eudoramaMonthlyNet: roundedEudoramaNet,
    autoSystemExpensesTotal: roundedAutoSys,
    consolidatedNetBalance,
    consolidatedNetWithPresumed,
  };
};

export interface SystemCredentialExpenseInput {
  id: string;
  service: string;
  email?: string;
  publishedAt?: string;
  published_at?: string;
  isVisible?: boolean;
  is_visible?: boolean;
}

export interface SyncSystemExpensesParams {
  credentials: SystemCredentialExpenseInput[];
  adSpend?: {
    enabled: boolean;
    perDay: number;
  };
}

/**
 * Sincroniza automaticamente os gastos com credenciais (contas dos apps) e anúncios
 * dentro da Finança Pessoal, adicionando novos, atualizando datas/valores quando mudam
 * e removendo os que foram ocultados/excluídos/desativados.
 */
export const syncSystemExpensesIntoPersonalStore = (
  store: PersonalFinanceStoreV1,
  params: SyncSystemExpensesParams
): { store: PersonalFinanceStoreV1; changed: boolean } => {
  const nowIso = new Date().toISOString();
  const existingById = new Map<string, PersonalFinanceEntry>();
  for (const e of store.entries) {
    existingById.set(e.id, e);
  }

  let nextCategories = [...store.categories];
  const ensureCat = (label: string) => {
    if (!nextCategories.some((c) => c.toLowerCase() === label.toLowerCase())) {
      nextCategories.push(label);
    }
  };

  // Mantém todos os lançamentos manuais intactos
  const manualEntries = store.entries.filter(
    (e) => e.autoSource !== 'credential' && e.autoSource !== 'ads' && !e.id.startsWith('auto_cred_') && e.id !== 'auto_ads_monthly'
  );

  const nextAutoCredEntries: PersonalFinanceEntry[] = [];
  for (const cred of params.credentials || []) {
    const visible = cred.isVisible !== undefined ? cred.isVisible : cred.is_visible;
    if (!visible) continue;
    const email = String(cred.email || '').trim();
    if (!email || email.toLowerCase().includes('demo')) continue;
    const cost = getAccountCost(cred.service);
    if (cost <= 0) continue;

    const pubRaw = cred.publishedAt || cred.published_at || '';
    const expiry = getAccountExpiryDate(pubRaw, cred.service);
    const dueDateIso = Number.isNaN(expiry.getTime())
      ? getCurrentBrasiliaDateIso()
      : `${expiry.getFullYear()}-${pad2(expiry.getMonth() + 1)}-${pad2(expiry.getDate())}`;
    const dueDay = clampDay(parseInt(dueDateIso.slice(8, 10), 10));

    const entryId = `auto_cred_${cred.id}`;
    const prev = existingById.get(entryId);
    const sameDueDate = prev && prev.dueDate === dueDateIso;

    ensureCat('Contas EuDorama (Credenciais)');
    nextAutoCredEntries.push({
      id: entryId,
      type: 'expense',
      title: `Conta ${cred.service} (${email})`,
      category: 'Contas EuDorama (Credenciais)',
      amount: Number(cost.toFixed(2)),
      isFixed: false,
      dueDate: dueDateIso,
      dueDay,
      status: sameDueDate ? prev.status : 'pending',
      paidMonths: [],
      notes: 'Sincronizado automaticamente do sistema',
      autoSource: 'credential',
      autoSourceRef: String(cred.id),
      createdAt: prev?.createdAt || nowIso,
      updatedAt: prev && prev.title === `Conta ${cred.service} (${email})` && prev.amount === Number(cost.toFixed(2)) && sameDueDate
        ? prev.updatedAt
        : nowIso,
    });
  }

  let nextAutoAdsEntry: PersonalFinanceEntry | null = null;
  const prevAds = existingById.get('auto_ads_monthly') || null;
  if (params.adSpend !== undefined) {
    if (params.adSpend.enabled && Number(params.adSpend.perDay) > 0) {
      const perDay = Number(params.adSpend.perDay);
      const monthlyAmount = Number((perDay * DAYS_IN_MONTH).toFixed(2));
      const dueDate = prevAds?.dueDate || `${getCurrentBrasiliaMonthKey()}-01`;
      const dueDay = prevAds?.dueDay || 1;
      const notes = `R$ ${perDay.toFixed(2).replace('.', ',')}/dia × ${DAYS_IN_MONTH} dias (automático)`;

      ensureCat('Anúncios & Marketing');
      nextAutoAdsEntry = {
        id: 'auto_ads_monthly',
        type: 'expense',
        title: 'Anúncios EuDorama (Tráfego Pago)',
        category: 'Anúncios & Marketing',
        amount: monthlyAmount,
        isFixed: true,
        dueDate,
        dueDay,
        status: 'pending',
        paidMonths: prevAds?.paidMonths || [],
        notes,
        autoSource: 'ads',
        autoSourceRef: 'admin_ad_spend',
        createdAt: prevAds?.createdAt || nowIso,
        updatedAt: prevAds && prevAds.amount === monthlyAmount && prevAds.notes === notes ? prevAds.updatedAt : nowIso,
      };
    }
  } else if (prevAds) {
    nextAutoAdsEntry = prevAds;
  }

  const nextEntries = [
    ...manualEntries,
    ...nextAutoCredEntries,
    ...(nextAutoAdsEntry ? [nextAutoAdsEntry] : []),
  ];

  // Detecta mudança real comparando campos relevantes
  const sig = (list: PersonalFinanceEntry[]) =>
    list
      .map((e) => `${e.id}|${e.title}|${e.category}|${e.amount}|${e.isFixed}|${e.dueDate}|${e.status}|${e.paidMonths.join(',')}|${e.notes}|${e.autoSource || ''}`)
      .sort()
      .join(';;');

  const changed =
    sig(store.entries) !== sig(nextEntries) ||
    nextCategories.length !== store.categories.length;

  if (!changed) {
    return { store, changed: false };
  }

  return {
    store: {
      ...store,
      categories: nextCategories,
      entries: nextEntries,
      updatedAt: nowIso,
    },
    changed: true,
  };
};
