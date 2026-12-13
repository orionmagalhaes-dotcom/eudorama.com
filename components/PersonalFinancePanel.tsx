import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownCircle,
  ArrowUpCircle,
  Calendar,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Edit2,
  FolderPlus,
  Loader2,
  Plus,
  RefreshCw,
  Repeat,
  Search,
  Sparkles,
  Tag,
  Trash2,
  Wallet,
  X,
} from 'lucide-react';
import { formatCurrency } from '../services/financeConfig';
import { loadPersonalFinanceStore, savePersonalFinanceStore } from '../services/clientService';
import type { AppCredential } from '../types';
import {
  DEFAULT_PERSONAL_CATEGORIES,
  addPersonalCategory,
  addPersonalFinanceEntry,
  addPersonalLearnedRule,
  computePersonalFinanceSummary,
  createEmptyPersonalFinanceStore,
  deletePersonalFinanceEntry,
  getCurrentBrasiliaDateIso,
  getCurrentBrasiliaMonthKey,
  removePersonalCategory,
  removePersonalLearnedRule,
  setPersonalFinanceEntryMonthStatus,
  setPresumedExpense,
  syncSystemExpensesIntoPersonalStore,
  updatePersonalFinanceEntry,
  type PersonalEntryStatus,
  type PersonalEntryType,
  type PersonalFinanceStoreV1,
  type ResolvedPersonalEntry,
} from '../services/personalFinanceConfig';

interface PersonalFinancePanelProps {
  eudoramaMonthlyNet: number;
  eudoramaEstimatedNet: number;
  credentials: AppCredential[];
  adSpendEnabled: boolean;
  adSpendPerDay: number;
}

type EntryFilterMode = 'all' | 'expense' | 'income' | 'fixed' | 'variable' | 'pending' | 'paid';

const shiftMonthKey = (monthKey: string, deltaMonths: number): string => {
  const m = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!m) return getCurrentBrasiliaMonthKey();
  const dt = new Date(Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1 + deltaMonths, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
};

const formatDateBr = (isoDate: string): string => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return isoDate;
  return `${m[3]}/${m[2]}/${m[1]}`;
};

const formatMonthLabelBr = (monthKey: string): string => {
  const m = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!m) return monthKey;
  const names = [
    'Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho',
    'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'
  ];
  const idx = Math.max(0, Math.min(11, parseInt(m[2], 10) - 1));
  return `${names[idx]} de ${m[1]}`;
};

export const PersonalFinancePanel: React.FC<PersonalFinancePanelProps> = ({
  eudoramaMonthlyNet,
  eudoramaEstimatedNet,
  credentials,
  adSpendEnabled,
  adSpendPerDay,
}) => {
  const [store, setStore] = useState<PersonalFinanceStoreV1>(() => createEmptyPersonalFinanceStore());
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const lastSyncRef = useRef<number>(0);

  const [selectedMonth, setSelectedMonth] = useState<string>(() => getCurrentBrasiliaMonthKey());
  const [filterMode, setFilterMode] = useState<EntryFilterMode>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');
  const [searchTerm, setSearchTerm] = useState('');

  // Form state
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [formType, setFormType] = useState<PersonalEntryType>('expense');
  const [formTitle, setFormTitle] = useState('');
  const [formAmount, setFormAmount] = useState('');
  const [formCategory, setFormCategory] = useState('Contas & Internet');
  const [formIsFixed, setFormIsFixed] = useState(false);
  const [formDueDate, setFormDueDate] = useState<string>(() => getCurrentBrasiliaDateIso());
  const [formStatus, setFormStatus] = useState<PersonalEntryStatus>('pending');
  const [formNotes, setFormNotes] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  // Category & Rule inline state
  const [showCategoryManager, setShowCategoryManager] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState('');
  const [newRuleText, setNewRuleText] = useState('');
  const [editingPresumedCat, setEditingPresumedCat] = useState<string | null>(null);
  const [editingPresumedAmount, setEditingPresumedAmount] = useState<string>('');

  const refreshStore = async (silent = false) => {
    const now = Date.now();
    if (silent && now - lastSyncRef.current < 15_000) return;
    lastSyncRef.current = now;
    if (!silent) setLoading(true);
    try {
      const loaded = await loadPersonalFinanceStore();
      const synced = syncSystemExpensesIntoPersonalStore(loaded, {
        credentials,
        adSpend: { enabled: adSpendEnabled, perDay: adSpendPerDay },
      });
      setStore(synced.store);
      if (synced.changed) {
        await savePersonalFinanceStore(synced.store);
      }
      if (!silent) {
        setSyncMessage('Sincronizado com o Supabase e WhatsApp');
        setTimeout(() => setSyncMessage(null), 2500);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setStore((prev) => {
      const synced = syncSystemExpensesIntoPersonalStore(prev, {
        credentials,
        adSpend: { enabled: adSpendEnabled, perDay: adSpendPerDay },
      });
      return synced.changed ? synced.store : prev;
    });
  }, [credentials, adSpendEnabled, adSpendPerDay]);

  useEffect(() => {
    void refreshStore(false);
    const onFocus = () => {
      if (document.visibilityState === 'visible') {
        void refreshStore(true);
      }
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, []);

  const persistNextStore = async (nextStore: PersonalFinanceStoreV1, feedback?: string) => {
    setStore(nextStore);
    setSaving(true);
    const ok = await savePersonalFinanceStore(nextStore);
    setSaving(false);
    if (feedback) {
      setSyncMessage(ok ? feedback : 'Salvo localmente (tentando Supabase)');
      setTimeout(() => setSyncMessage(null), 2800);
    }
  };

  const summary = useMemo(
    () => computePersonalFinanceSummary(store, selectedMonth, eudoramaMonthlyNet),
    [store, selectedMonth, eudoramaMonthlyNet]
  );

  const urgentItems = useMemo(
    () => summary.items.filter((i) => i.isOverdue || i.isDueToday || i.isUpcoming7d),
    [summary.items]
  );

  const filteredItems = useMemo(() => {
    return summary.items.filter((item) => {
      if (filterMode === 'expense' && item.type !== 'expense') return false;
      if (filterMode === 'income' && item.type !== 'income') return false;
      if (filterMode === 'fixed' && !item.isFixed) return false;
      if (filterMode === 'variable' && item.isFixed) return false;
      if (filterMode === 'pending' && item.effectiveStatus !== 'pending') return false;
      if (filterMode === 'paid' && item.effectiveStatus !== 'paid') return false;

      if (categoryFilter !== 'ALL' && item.category.toLowerCase() !== categoryFilter.toLowerCase()) {
        return false;
      }

      if (searchTerm.trim()) {
        const q = searchTerm.toLowerCase().trim();
        const matchTitle = item.title.toLowerCase().includes(q);
        const matchCat = item.category.toLowerCase().includes(q);
        const matchNotes = item.notes.toLowerCase().includes(q);
        if (!matchTitle && !matchCat && !matchNotes) return false;
      }
      return true;
    });
  }, [summary.items, filterMode, categoryFilter, searchTerm]);

  const resetForm = () => {
    setEditingEntryId(null);
    setFormTitle('');
    setFormAmount('');
    setFormNotes('');
    setFormStatus('pending');
    setFormError(null);
  };

  const handleSelectType = (nextType: PersonalEntryType) => {
    setFormType(nextType);
    if (!editingEntryId) {
      if (nextType === 'income' && formCategory === 'Contas & Internet') {
        setFormCategory('Freelance');
      } else if (nextType === 'expense' && formCategory === 'Freelance') {
        setFormCategory('Contas & Internet');
      }
    }
  };

  const handleSubmitEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const titleClean = formTitle.trim();
    const numericAmount = parseFloat(formAmount.replace(',', '.'));
    if (!titleClean) {
      setFormError('Informe a descrição do gasto ou receita.');
      return;
    }
    if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
      setFormError('Informe um valor válido maior que zero.');
      return;
    }
    if (!formDueDate) {
      setFormError('Selecione a data para pagar ou receber.');
      return;
    }

    if (editingEntryId) {
      const { store: nextStore } = updatePersonalFinanceEntry(store, editingEntryId, {
        type: formType,
        title: titleClean,
        amount: numericAmount,
        category: formCategory,
        isFixed: formIsFixed,
        dueDate: formDueDate,
        status: formStatus,
        notes: formNotes,
      });
      resetForm();
      await persistNextStore(nextStore, 'Lançamento atualizado!');
    } else {
      const { store: nextStore } = addPersonalFinanceEntry(store, {
        type: formType,
        title: titleClean,
        amount: numericAmount,
        category: formCategory,
        isFixed: formIsFixed,
        dueDate: formDueDate,
        status: formStatus,
        notes: formNotes,
      });
      resetForm();
      await persistNextStore(
        nextStore,
        formType === 'income' ? 'Receita externa registrada!' : 'Gasto pessoal registrado!'
      );
    }
  };

  const handleEditEntry = (item: ResolvedPersonalEntry) => {
    setEditingEntryId(item.id);
    setFormType(item.type);
    setFormTitle(item.title);
    setFormAmount(String(item.amount));
    setFormCategory(item.category);
    setFormIsFixed(item.isFixed);
    setFormDueDate(item.isFixed ? item.effectiveDueDate : item.dueDate);
    setFormStatus(item.effectiveStatus);
    setFormNotes(item.notes || '');
    setFormError(null);
  };

  const handleTogglePaid = async (item: ResolvedPersonalEntry) => {
    const nextStatus: PersonalEntryStatus = item.effectiveStatus === 'paid' ? 'pending' : 'paid';
    const { store: nextStore } = setPersonalFinanceEntryMonthStatus(
      store,
      item.id,
      nextStatus,
      selectedMonth
    );
    await persistNextStore(
      nextStore,
      nextStatus === 'paid'
        ? item.type === 'income'
          ? 'Recebimento confirmado!'
          : 'Pagamento confirmado!'
        : 'Marcado como pendente'
    );
  };

  const handleDeleteEntry = async (item: ResolvedPersonalEntry) => {
    if (!window.confirm(`Excluir "${item.title}" (R$ ${formatCurrency(item.amount)})?`)) return;
    const { store: nextStore } = deletePersonalFinanceEntry(store, item.id);
    if (editingEntryId === item.id) resetForm();
    await persistNextStore(nextStore, 'Lançamento removido!');
  };

  const handleAddCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newCategoryName.trim();
    if (!clean) return;
    const { store: nextStore, added } = addPersonalCategory(store, clean);
    setNewCategoryName('');
    if (added) {
      setFormCategory(added);
      await persistNextStore(nextStore, `Categoria "${added}" criada!`);
    }
  };

  const handleDeleteCustomCategory = async (cat: string) => {
    const { store: nextStore, removed } = removePersonalCategory(store, cat);
    if (removed) {
      if (formCategory.toLowerCase() === cat.toLowerCase()) {
        setFormCategory('Outros');
      }
      await persistNextStore(nextStore, `Categoria "${cat}" removida.`);
    }
  };

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = newRuleText.trim();
    if (!clean) return;
    const { store: nextStore } = addPersonalLearnedRule(store, clean);
    setNewRuleText('');
    await persistNextStore(nextStore, 'Regra salva para a IA!');
  };

  const handleRemoveRule = async (idx: number) => {
    const { store: nextStore } = removePersonalLearnedRule(store, String(idx + 1));
    await persistNextStore(nextStore, 'Regra removida.');
  };

  const handleSavePresumedExpense = async (category: string) => {
    const num = parseFloat(editingPresumedAmount.replace(',', '.'));
    if (!Number.isFinite(num) || num < 0) return;
    const { store: nextStore } = setPresumedExpense(store, category, num);
    setEditingPresumedCat(null);
    setEditingPresumedAmount('');
    await persistNextStore(nextStore, `Gasto presumido de ${category} atualizado!`);
  };

  const customCategories = store.categories.filter(
    (c) => !DEFAULT_PERSONAL_CATEGORIES.some((d) => d.toLowerCase() === c.toLowerCase())
  );

  return (
    <div className="space-y-8 animate-fade-in">
      {/* HEADER + SELETOR DE MÊS */}
      <div className="bg-white dark:bg-slate-900 p-6 sm:p-8 rounded-[2.5rem] border-2 border-teal-500/20 shadow-sm space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="p-3 bg-gradient-to-br from-teal-500 to-emerald-600 text-white rounded-2xl shadow-lg">
              <Wallet size={24} />
            </div>
            <div>
              <h3 className="text-xl font-black text-gray-900 dark:text-white">Finança Pessoal do Orion</h3>
              <p className="text-xs font-bold text-teal-600 dark:text-teal-400 uppercase tracking-widest">
                Gastos catalogados, fixos/não fixos, receitas de fora (freelance) e datas — integrado à IA do WhatsApp
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center bg-gray-100 dark:bg-slate-800 rounded-2xl p-1 gap-1">
              <button
                type="button"
                onClick={() => setSelectedMonth((m) => shiftMonthKey(m, -1))}
                className="p-2 rounded-xl hover:bg-white dark:hover:bg-slate-700 text-gray-600 dark:text-gray-300 transition-all"
                title="Mês anterior"
              >
                <ChevronLeft size={16} />
              </button>
              <input
                type="month"
                value={selectedMonth}
                onChange={(e) => e.target.value && setSelectedMonth(e.target.value)}
                className="bg-transparent px-2 py-1 text-xs font-black text-gray-800 dark:text-white outline-none"
              />
              <button
                type="button"
                onClick={() => setSelectedMonth((m) => shiftMonthKey(m, 1))}
                className="p-2 rounded-xl hover:bg-white dark:hover:bg-slate-700 text-gray-600 dark:text-gray-300 transition-all"
                title="Próximo mês"
              >
                <ChevronRight size={16} />
              </button>
            </div>

            <button
              type="button"
              onClick={() => setSelectedMonth(getCurrentBrasiliaMonthKey())}
              className="px-3 py-2 rounded-xl bg-teal-50 dark:bg-teal-900/30 text-teal-700 dark:text-teal-300 text-xs font-black uppercase hover:bg-teal-100 transition-all"
            >
              Mês Atual
            </button>

            <button
              type="button"
              onClick={() => void refreshStore(false)}
              disabled={loading || saving}
              className="px-3.5 py-2 rounded-xl bg-gray-100 dark:bg-slate-800 hover:bg-gray-200 dark:hover:bg-slate-700 text-gray-700 dark:text-gray-200 text-xs font-black uppercase flex items-center gap-1.5 transition-all"
            >
              {loading || saving ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
              Sincronizar
            </button>
          </div>
        </div>

        {syncMessage && (
          <div className="px-4 py-2 rounded-2xl bg-emerald-50 dark:bg-emerald-900/20 border border-emerald-200 dark:border-emerald-800 text-xs font-bold text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
            <CheckCircle2 size={15} />
            <span>{syncMessage}</span>
          </div>
        )}

        {/* 4 CARDS PRINCIPAIS */}
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
          <div className="bg-gradient-to-br from-rose-600 to-red-700 p-6 rounded-3xl text-white shadow-lg">
            <div className="flex items-center justify-between">
              <p className="text-[10px] font-black uppercase text-rose-100 tracking-widest">
                Gastos Pessoais ({formatMonthLabelBr(selectedMonth)})
              </p>
              <ArrowDownCircle size={20} className="text-rose-200" />
            </div>
            <h4 className="text-3xl font-black mt-1">R$ {formatCurrency(summary.expenses.total)}</h4>
            <div className="mt-3 pt-3 border-t border-white/15 text-[11px] font-bold text-rose-100 space-y-0.5">
              <p>c/ Presumido: R$ {formatCurrency(summary.presumedExpenses.totalWithPresumed)} (+R$ {formatCurrency(summary.presumedExpenses.totalRemainingPresumed)})</p>
              <p>Fixos: R$ {formatCurrency(summary.expenses.fixedTotal)} · Não fixos: R$ {formatCurrency(summary.expenses.variableTotal)}</p>
              <p>Pagos: R$ {formatCurrency(summary.expenses.paidTotal)} · A pagar: R$ {formatCurrency(summary.expenses.pendingTotal)}</p>
            </div>
          </div>

          <div className="bg-gradient-to-br from-emerald-600 to-teal-700 p-6 rounded-3xl text-white shadow-lg">
            <div className="flex items-center justify-between">
              <p className="text-[10px] font-black uppercase text-emerald-100 tracking-widest">
                Receitas Externas (Fora do Sistema)
              </p>
              <ArrowUpCircle size={20} className="text-emerald-200" />
            </div>
            <h4 className="text-3xl font-black mt-1">R$ {formatCurrency(summary.incomes.total)}</h4>
            <div className="mt-3 pt-3 border-t border-white/15 text-[11px] font-bold text-emerald-100 space-y-0.5">
              <p>Fixas: R$ {formatCurrency(summary.incomes.fixedTotal)} · Freelance/Extras: R$ {formatCurrency(summary.incomes.variableTotal)}</p>
              <p>Recebido: R$ {formatCurrency(summary.incomes.receivedTotal)} · A receber: R$ {formatCurrency(summary.incomes.pendingTotal)}</p>
            </div>
          </div>

          <div className={`p-6 rounded-3xl border shadow-sm ${
            summary.personalNetBalance >= 0
              ? 'bg-teal-50 dark:bg-teal-900/20 border-teal-200 dark:border-teal-800'
              : 'bg-orange-50 dark:bg-orange-900/20 border-orange-200 dark:border-orange-800'
          }`}>
            <p className="text-[10px] font-black uppercase text-gray-500 dark:text-gray-400 tracking-widest">
              Balanço Pessoal (Externas − Gastos)
            </p>
            <h4 className={`text-3xl font-black mt-1 ${
              summary.personalNetBalance >= 0 ? 'text-teal-700 dark:text-teal-300' : 'text-orange-700 dark:text-orange-300'
            }`}>
              R$ {formatCurrency(summary.personalNetBalance)}
            </h4>
            <div className="mt-3 text-[11px] font-bold text-gray-500 dark:text-gray-400 space-y-0.5">
              <p className={summary.personalNetWithPresumed >= 0 ? 'text-teal-600 dark:text-teal-300' : 'text-orange-600 dark:text-orange-300'}>
                c/ Presumido: R$ {formatCurrency(summary.personalNetWithPresumed)}
              </p>
              <p>{summary.expenses.count} gasto(s) · {summary.incomes.count} receita(s) externa(s)</p>
            </div>
          </div>

          <div className="bg-gradient-to-br from-slate-800 to-indigo-950 p-6 rounded-3xl text-white shadow-lg">
            <p className="text-[10px] font-black uppercase text-indigo-200 tracking-widest">
              Sobra Consolidada (EuDorama + Pessoal)
            </p>
            <h4 className={`text-3xl font-black mt-1 ${
              summary.consolidatedNetBalance >= 0 ? 'text-emerald-300' : 'text-rose-300'
            }`}>
              R$ {formatCurrency(summary.consolidatedNetBalance)}
            </h4>
            <div className="mt-3 pt-3 border-t border-white/15 text-[11px] font-bold text-indigo-100 space-y-0.5">
              <p className="text-cyan-200">c/ Gasto Presumido: R$ {formatCurrency(summary.consolidatedNetWithPresumed)}</p>
              <p>Líquido EuDorama: R$ {formatCurrency(eudoramaMonthlyNet)}</p>
              <p>Com Líq. Estimado: R$ {formatCurrency(eudoramaEstimatedNet + summary.autoSystemExpensesTotal + summary.personalNetWithPresumed)}</p>
              {summary.autoSystemExpensesTotal > 0 && (
                <p className="text-[10px] text-cyan-200">
                  * Sem abater em dobro R$ {formatCurrency(summary.autoSystemExpensesTotal)} de credenciais/anúncios
                </p>
              )}
            </div>
          </div>
        </div>

        {/* GASTO PRESUMIDO MENSAL (ALIMENTAÇÃO & LAZER) */}
        {summary.presumedExpenses.items.length > 0 && (
          <div className="bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 rounded-3xl p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="font-black text-sm text-gray-900 dark:text-white flex items-center gap-2">
                  <Sparkles size={16} className="text-indigo-500" />
                  Gasto Presumido Mensal (Alimentação & Lazer)
                </h4>
                <p className="text-[11px] font-medium text-gray-500 dark:text-gray-400">
                  Orçamento mensal estimado para categorias variáveis — ao lançar gastos reais na categoria, o restante presumido é abatido automaticamente sem duplicar
                </p>
              </div>
              <span className="px-3 py-1.5 rounded-xl bg-indigo-100 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-200 text-xs font-black">
                Total Presumido: R$ {formatCurrency(summary.presumedExpenses.totalPresumed)} · Restante: R$ {formatCurrency(summary.presumedExpenses.totalRemainingPresumed)}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {summary.presumedExpenses.items.map((pItem) => {
                const isEditing = editingPresumedCat === pItem.category;
                return (
                  <div
                    key={pItem.category}
                    className="bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200 dark:border-slate-700 space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <span className="font-black text-sm text-gray-900 dark:text-white">{pItem.category}</span>
                        <p className="text-[11px] font-bold text-gray-500 dark:text-gray-400">
                          Gasto real no mês: <span className="text-rose-600">R$ {formatCurrency(pItem.actualSpent)}</span> ·{' '}
                          {pItem.overBudget > 0 ? (
                            <span className="text-red-600">Excedeu R$ {formatCurrency(pItem.overBudget)}</span>
                          ) : (
                            <span className="text-teal-600">Presumido restante: R$ {formatCurrency(pItem.remainingPresumed)}</span>
                          )}
                        </p>
                      </div>

                      {isEditing ? (
                        <div className="flex items-center gap-1.5">
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            value={editingPresumedAmount}
                            onChange={(e) => setEditingPresumedAmount(e.target.value)}
                            className="w-24 bg-gray-50 dark:bg-slate-800 px-2.5 py-1.5 rounded-xl border border-indigo-400 text-xs font-black outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => void handleSavePresumedExpense(pItem.category)}
                            className="p-1.5 rounded-lg bg-emerald-600 text-white hover:bg-emerald-700"
                            title="Salvar"
                          >
                            <Check size={14} />
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingPresumedCat(null)}
                            className="p-1.5 rounded-lg bg-gray-200 dark:bg-slate-700 text-gray-600 dark:text-gray-200"
                            title="Cancelar"
                          >
                            <X size={14} />
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <span className="font-black text-base text-indigo-600 dark:text-indigo-400">
                            R$ {formatCurrency(pItem.presumedAmount)}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingPresumedCat(pItem.category);
                              setEditingPresumedAmount(String(pItem.presumedAmount));
                            }}
                            className="p-1.5 rounded-lg bg-gray-100 dark:bg-slate-800 hover:bg-indigo-50 text-indigo-600"
                            title="Editar valor presumido"
                          >
                            <Edit2 size={13} />
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="w-full h-2 bg-gray-100 dark:bg-slate-800 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all ${
                          pItem.overBudget > 0 ? 'bg-red-500' : 'bg-indigo-500'
                        }`}
                        style={{ width: `${Math.min(100, pItem.percentUsed)}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* ALERTAS DE DATAS (ATRASADOS / HOJE / PRÓXIMOS 7 DIAS) */}
        {urgentItems.length > 0 && (
          <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-3xl p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="font-black text-sm text-amber-900 dark:text-amber-200 flex items-center gap-2">
                <Clock size={18} className="text-amber-600" />
                Agenda de Pagamentos e Recebimentos (Atrasados / Hoje / Próximos 7 dias)
              </h4>
              <span className="text-[11px] font-black text-amber-700 dark:text-amber-300">
                A pagar (7d/atraso): R$ {formatCurrency(summary.expenses.overdueTotal + summary.expenses.upcoming7dTotal)} · A receber (7d): R$ {formatCurrency(summary.incomes.upcoming7dTotal)}
              </span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
              {urgentItems.map((item) => (
                <div
                  key={`urgent-${item.id}`}
                  className="bg-white dark:bg-slate-900 p-3.5 rounded-2xl border border-amber-100 dark:border-slate-800 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className={`px-2 py-0.5 rounded-md text-[9px] font-black uppercase ${
                        item.isOverdue
                          ? 'bg-red-100 text-red-700'
                          : item.isDueToday
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-blue-100 text-blue-700'
                      }`}>
                        {item.isOverdue
                          ? `Atrasado ${Math.abs(item.daysUntilDue)}d`
                          : item.isDueToday
                            ? 'Hoje'
                            : `Em ${item.daysUntilDue}d`}
                      </span>
                      <span className="text-[10px] font-bold text-gray-400">{formatDateBr(item.effectiveDueDate)}</span>
                    </div>
                    <p className="font-black text-xs text-gray-900 dark:text-white truncate mt-1">{item.title}</p>
                    <p className={`text-xs font-black ${item.type === 'income' ? 'text-emerald-600' : 'text-rose-600'}`}>
                      {item.type === 'income' ? '+ ' : '- '}R$ {formatCurrency(item.amount)} · {item.category}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleTogglePaid(item)}
                    className="shrink-0 px-2.5 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-600 text-emerald-700 hover:text-white text-[10px] font-black uppercase transition-all"
                    title={item.type === 'income' ? 'Marcar como recebido' : 'Marcar como pago'}
                  >
                    <Check size={14} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* FORMULÁRIO DE NOVO / EDITAR LANÇAMENTO + GERENCIADOR DE CATEGORIAS */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <form
          onSubmit={handleSubmitEntry}
          className="lg:col-span-2 bg-white dark:bg-slate-900 p-6 sm:p-8 rounded-[2.5rem] border border-gray-100 dark:border-slate-800 shadow-sm space-y-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-lg font-black text-gray-900 dark:text-white flex items-center gap-2">
              {editingEntryId ? <Edit2 size={18} className="text-indigo-600" /> : <Plus size={18} className="text-teal-600" />}
              {editingEntryId ? 'Editar Lançamento Pessoal' : 'Adicionar Gasto ou Receita Externa'}
            </h4>
            {editingEntryId && (
              <button
                type="button"
                onClick={resetForm}
                className="text-xs font-black text-gray-500 hover:text-red-500 flex items-center gap-1"
              >
                <X size={14} /> Cancelar edição
              </button>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => handleSelectType('expense')}
              className={`py-3 px-4 rounded-2xl text-xs font-black uppercase flex items-center justify-center gap-2 border-2 transition-all ${
                formType === 'expense'
                  ? 'bg-rose-600 text-white border-rose-600 shadow-md'
                  : 'bg-gray-50 dark:bg-slate-800 text-gray-600 dark:text-gray-300 border-transparent'
              }`}
            >
              <ArrowDownCircle size={16} /> Gasto Pessoal
            </button>
            <button
              type="button"
              onClick={() => handleSelectType('income')}
              className={`py-3 px-4 rounded-2xl text-xs font-black uppercase flex items-center justify-center gap-2 border-2 transition-all ${
                formType === 'income'
                  ? 'bg-emerald-600 text-white border-emerald-600 shadow-md'
                  : 'bg-gray-50 dark:bg-slate-800 text-gray-600 dark:text-gray-300 border-transparent'
              }`}
            >
              <ArrowUpCircle size={16} /> Receita de Fora (Freelance)
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-[10px] font-black uppercase text-gray-400 ml-1">Descrição</label>
              <input
                type="text"
                placeholder={formType === 'income' ? 'Ex: Freelance site, Consultoria...' : 'Ex: Aluguel, Mercado, Internet...'}
                value={formTitle}
                onChange={(e) => setFormTitle(e.target.value)}
                className="w-full bg-gray-50 dark:bg-slate-800 p-3.5 rounded-2xl border border-gray-200 dark:border-slate-700 text-sm font-bold text-gray-900 dark:text-white outline-none focus:border-teal-500"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[10px] font-black uppercase text-gray-400 ml-1">Valor (R$)</label>
              <input
                type="number"
                step="0.01"
                min="0"
                placeholder="0,00"
                value={formAmount}
                onChange={(e) => setFormAmount(e.target.value)}
                className="w-full bg-gray-50 dark:bg-slate-800 p-3.5 rounded-2xl border border-gray-200 dark:border-slate-700 text-sm font-bold text-gray-900 dark:text-white outline-none focus:border-teal-500"
              />
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <label className="text-[10px] font-black uppercase text-gray-400 ml-1">Categoria</label>
                <button
                  type="button"
                  onClick={() => setShowCategoryManager((v) => !v)}
                  className="text-[10px] font-black text-teal-600 hover:underline flex items-center gap-1"
                >
                  <FolderPlus size={12} /> {showCategoryManager ? 'Fechar' : 'Nova Categoria'}
                </button>
              </div>
              <select
                value={formCategory}
                onChange={(e) => setFormCategory(e.target.value)}
                className="w-full bg-gray-50 dark:bg-slate-800 p-3.5 rounded-2xl border border-gray-200 dark:border-slate-700 text-sm font-bold text-gray-900 dark:text-white outline-none focus:border-teal-500"
              >
                {store.categories.map((cat) => (
                  <option key={cat} value={cat}>{cat}</option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[10px] font-black uppercase text-gray-400 ml-1">
                {formType === 'income' ? 'Data para Receber' : 'Data para Pagar / Vencimento'}
              </label>
              <input
                type="date"
                value={formDueDate}
                onChange={(e) => setFormDueDate(e.target.value)}
                className="w-full bg-gray-50 dark:bg-slate-800 p-3.5 rounded-2xl border border-gray-200 dark:border-slate-700 text-sm font-bold text-gray-900 dark:text-white outline-none focus:border-teal-500"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="text-[10px] font-black uppercase text-gray-400 ml-1">Recorrência</label>
              <div className="flex bg-gray-100 dark:bg-slate-800 p-1 rounded-2xl gap-1">
                <button
                  type="button"
                  onClick={() => setFormIsFixed(false)}
                  className={`flex-1 py-2.5 rounded-xl text-xs font-black uppercase transition-all ${
                    !formIsFixed
                      ? 'bg-white dark:bg-slate-700 text-gray-900 dark:text-white shadow-sm'
                      : 'text-gray-500'
                  }`}
                >
                  Não Fixo (Avulso)
                </button>
                <button
                  type="button"
                  onClick={() => setFormIsFixed(true)}
                  className={`flex-1 py-2.5 rounded-xl text-xs font-black uppercase flex items-center justify-center gap-1 transition-all ${
                    formIsFixed
                      ? 'bg-indigo-600 text-white shadow-sm'
                      : 'text-gray-500'
                  }`}
                >
                  <Repeat size={13} /> Fixo (Todo Mês)
                </button>
              </div>
            </div>

            <div className="space-y-1">
              <label className="text-[10px] font-black uppercase text-gray-400 ml-1">Status</label>
              <div className="flex bg-gray-100 dark:bg-slate-800 p-1 rounded-2xl gap-1">
                <button
                  type="button"
                  onClick={() => setFormStatus('pending')}
                  className={`flex-1 py-2.5 rounded-xl text-xs font-black uppercase transition-all ${
                    formStatus === 'pending'
                      ? 'bg-amber-500 text-white shadow-sm'
                      : 'text-gray-500'
                  }`}
                >
                  {formType === 'income' ? 'A Receber' : 'A Pagar'}
                </button>
                <button
                  type="button"
                  onClick={() => setFormStatus('paid')}
                  className={`flex-1 py-2.5 rounded-xl text-xs font-black uppercase transition-all ${
                    formStatus === 'paid'
                      ? 'bg-emerald-600 text-white shadow-sm'
                      : 'text-gray-500'
                  }`}
                >
                  {formType === 'income' ? 'Já Recebido' : 'Já Pago'}
                </button>
              </div>
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-[10px] font-black uppercase text-gray-400 ml-1">Observação (Opcional)</label>
            <input
              type="text"
              placeholder="Ex: Parcela 2/6, PIX cliente João, vence todo dia 10..."
              value={formNotes}
              onChange={(e) => setFormNotes(e.target.value)}
              className="w-full bg-gray-50 dark:bg-slate-800 p-3.5 rounded-2xl border border-gray-200 dark:border-slate-700 text-sm font-medium text-gray-900 dark:text-white outline-none focus:border-teal-500"
            />
          </div>

          {formError && (
            <div className="p-3 rounded-2xl bg-red-50 text-red-600 text-xs font-bold flex items-center gap-2">
              <AlertTriangle size={14} /> {formError}
            </div>
          )}

          <button
            type="submit"
            disabled={saving}
            className="w-full py-4 rounded-2xl bg-gradient-to-r from-teal-600 to-emerald-600 hover:from-teal-700 hover:to-emerald-700 text-white font-black uppercase text-xs tracking-wider shadow-lg flex items-center justify-center gap-2 transition-all active:scale-95"
          >
            {saving ? <Loader2 size={16} className="animate-spin" /> : editingEntryId ? <Check size={16} /> : <Plus size={16} />}
            {editingEntryId ? 'Salvar Alterações' : formType === 'income' ? 'Cadastrar Receita Externa' : 'Cadastrar Gasto Pessoal'}
          </button>

          {showCategoryManager && (
            <div className="p-4 rounded-2xl bg-gray-50 dark:bg-slate-800/70 border border-gray-200 dark:border-slate-700 space-y-3">
              <p className="text-xs font-black uppercase text-gray-700 dark:text-gray-200 flex items-center gap-1.5">
                <Tag size={14} className="text-teal-600" /> Gerenciar Categorias Personalizadas
              </p>
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="Nome da nova categoria..."
                  value={newCategoryName}
                  onChange={(e) => setNewCategoryName(e.target.value)}
                  className="flex-1 bg-white dark:bg-slate-900 px-3 py-2 rounded-xl border border-gray-200 dark:border-slate-700 text-xs font-bold outline-none"
                />
                <button
                  type="button"
                  onClick={(e) => void handleAddCategory(e)}
                  className="px-4 py-2 rounded-xl bg-teal-600 text-white text-xs font-black uppercase hover:bg-teal-700"
                >
                  Criar
                </button>
              </div>
              {customCategories.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {customCategories.map((cat) => (
                    <span
                      key={cat}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-teal-100 dark:bg-teal-900/40 text-teal-800 dark:text-teal-200 text-[11px] font-bold"
                    >
                      {cat}
                      <button
                        type="button"
                        onClick={() => void handleDeleteCustomCategory(cat)}
                        className="hover:text-red-600"
                        title="Remover categoria personalizada"
                      >
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </form>

        {/* CATÁLOGO POR CATEGORIA + APRENDIZADO DA IA */}
        <div className="space-y-6">
          <div className="bg-white dark:bg-slate-900 p-6 rounded-[2.5rem] border border-gray-100 dark:border-slate-800 shadow-sm space-y-4">
            <h4 className="font-black text-base text-gray-900 dark:text-white flex items-center gap-2">
              <Tag size={18} className="text-rose-500" /> Gastos por Categoria
            </h4>
            {summary.expenseCategories.length === 0 ? (
              <p className="text-xs font-bold text-gray-400">Nenhum gasto catalogado neste mês.</p>
            ) : (
              <div className="space-y-2.5">
                {summary.expenseCategories.map((cat) => (
                  <button
                    key={cat.category}
                    type="button"
                    onClick={() =>
                      setCategoryFilter((cur) => (cur === cat.category ? 'ALL' : cat.category))
                    }
                    className={`w-full text-left p-3 rounded-2xl border transition-all ${
                      categoryFilter === cat.category
                        ? 'border-teal-500 bg-teal-50/70 dark:bg-teal-900/20'
                        : 'border-gray-100 dark:border-slate-800 bg-gray-50 dark:bg-slate-800/40 hover:bg-gray-100'
                    }`}
                  >
                    <div className="flex justify-between items-center text-xs font-black text-gray-800 dark:text-gray-200">
                      <span>{cat.category} ({cat.count})</span>
                      <span className="text-rose-600">R$ {formatCurrency(cat.total)}</span>
                    </div>
                    <div className="w-full h-1.5 bg-gray-200 dark:bg-slate-700 rounded-full mt-2 overflow-hidden">
                      <div
                        className="h-full bg-rose-500 rounded-full"
                        style={{ width: `${Math.min(100, cat.percentage)}%` }}
                      />
                    </div>
                  </button>
                ))}
              </div>
            )}

            {summary.incomeCategories.length > 0 && (
              <div className="pt-3 border-t border-gray-100 dark:border-slate-800 space-y-2">
                <h5 className="font-black text-xs uppercase text-emerald-600">Receitas Externas por Categoria</h5>
                {summary.incomeCategories.map((cat) => (
                  <div
                    key={`inc-${cat.category}`}
                    className="flex justify-between items-center text-xs font-bold bg-emerald-50/60 dark:bg-emerald-900/20 px-3 py-2 rounded-xl"
                  >
                    <span className="text-gray-700 dark:text-gray-200">{cat.category} ({cat.count})</span>
                    <span className="font-black text-emerald-600">R$ {formatCurrency(cat.total)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* MEMÓRIA / APRENDIZADO DA IA NO WHATSAPP */}
          <div className="bg-white dark:bg-slate-900 p-6 rounded-[2.5rem] border border-indigo-100 dark:border-slate-800 shadow-sm space-y-3">
            <h4 className="font-black text-base text-gray-900 dark:text-white flex items-center gap-2">
              <Sparkles size={18} className="text-indigo-500" /> Aprendizado da IA (WhatsApp)
            </h4>
            <p className="text-[11px] font-medium text-gray-500 dark:text-gray-400">
              Você pode cadastrar, editar ou marcar pagamentos falando naturalmente com a IA pelo WhatsApp Business ou pelo seu número pessoal. Regras aprendidas:
            </p>
            <form onSubmit={(e) => void handleAddRule(e)} className="flex gap-2">
              <input
                type="text"
                placeholder="Ex: Todo freelance vai para reserva..."
                value={newRuleText}
                onChange={(e) => setNewRuleText(e.target.value)}
                className="flex-1 bg-gray-50 dark:bg-slate-800 px-3 py-2 rounded-xl border border-gray-200 dark:border-slate-700 text-xs font-bold outline-none"
              />
              <button
                type="submit"
                className="px-3 py-2 rounded-xl bg-indigo-600 text-white text-xs font-black uppercase hover:bg-indigo-700"
              >
                Salvar
              </button>
            </form>
            {store.learnedRules.length === 0 ? (
              <p className="text-[11px] italic text-gray-400">Nenhuma regra pessoal extra cadastrada ainda.</p>
            ) : (
              <ul className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
                {store.learnedRules.map((rule, idx) => (
                  <li
                    key={`${idx}-${rule}`}
                    className="flex items-start justify-between gap-2 text-xs bg-indigo-50/70 dark:bg-indigo-900/20 px-3 py-2 rounded-xl text-indigo-900 dark:text-indigo-200"
                  >
                    <span className="font-medium">{idx + 1}. {rule}</span>
                    <button
                      type="button"
                      onClick={() => void handleRemoveRule(idx)}
                      className="text-gray-400 hover:text-red-500 shrink-0"
                      title="Remover regra"
                    >
                      <X size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      {/* LISTA DE LANÇAMENTOS DO MÊS */}
      <div className="bg-white dark:bg-slate-900 p-6 sm:p-8 rounded-[2.5rem] border border-gray-100 dark:border-slate-800 shadow-sm space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div>
            <h4 className="text-lg font-black text-gray-900 dark:text-white flex items-center gap-2">
              <Calendar size={20} className="text-teal-600" />
              Lançamentos de {formatMonthLabelBr(selectedMonth)} ({filteredItems.length})
            </h4>
            <p className="text-xs font-bold text-gray-400 uppercase tracking-widest">
              Contas fixas repetem automaticamente todo mês com controle independente de pago/recebido
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                placeholder="Buscar gasto, freelance..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="bg-gray-50 dark:bg-slate-800 pl-9 pr-3 py-2 rounded-xl border border-gray-200 dark:border-slate-700 text-xs font-bold outline-none"
              />
            </div>

            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="bg-gray-50 dark:bg-slate-800 px-3 py-2 rounded-xl border border-gray-200 dark:border-slate-700 text-xs font-bold outline-none"
            >
              <option value="ALL">Todas Categorias</option>
              {store.categories.map((cat) => (
                <option key={cat} value={cat}>{cat}</option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {(
            [
              { id: 'all', label: 'Todos' },
              { id: 'expense', label: 'Gastos' },
              { id: 'income', label: 'Receitas Externas' },
              { id: 'fixed', label: 'Fixos' },
              { id: 'variable', label: 'Não Fixos' },
              { id: 'pending', label: 'Pendentes' },
              { id: 'paid', label: 'Pagos / Recebidos' },
            ] as Array<{ id: EntryFilterMode; label: string }>
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilterMode(tab.id)}
              className={`px-3 py-1.5 rounded-xl text-[11px] font-black uppercase transition-all ${
                filterMode === tab.id
                  ? 'bg-teal-600 text-white shadow-sm'
                  : 'bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-gray-300 hover:bg-gray-200'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {filteredItems.length === 0 ? (
          <div className="py-12 text-center bg-gray-50 dark:bg-slate-800/40 rounded-3xl border border-dashed border-gray-200 dark:border-slate-700">
            <p className="text-xs font-bold text-gray-400 uppercase tracking-widest">
              Nenhum lançamento encontrado para este filtro em {formatMonthLabelBr(selectedMonth)}.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-separate border-spacing-y-2">
              <thead>
                <tr className="text-[10px] font-black uppercase text-gray-400 tracking-widest">
                  <th className="px-3 py-2">Data</th>
                  <th className="px-3 py-2">Descrição</th>
                  <th className="px-3 py-2">Categoria</th>
                  <th className="px-3 py-2">Tipo</th>
                  <th className="px-3 py-2 text-right">Valor</th>
                  <th className="px-3 py-2 text-right">Ações</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map((item) => {
                  const isPaid = item.effectiveStatus === 'paid';
                  return (
                    <tr
                      key={item.id}
                      className={`transition-colors ${
                        isPaid
                          ? 'bg-emerald-50/40 dark:bg-emerald-900/10'
                          : 'bg-gray-50 dark:bg-slate-800/50 hover:bg-gray-100/70'
                      }`}
                    >
                      <td className="px-3 py-3.5 rounded-l-2xl whitespace-nowrap">
                        <div className="font-black text-xs text-gray-900 dark:text-white">
                          {formatDateBr(item.effectiveDueDate)}
                        </div>
                        <span
                          className={`inline-block mt-0.5 px-2 py-0.5 rounded-md text-[9px] font-black uppercase ${
                            isPaid
                              ? 'bg-emerald-100 text-emerald-700'
                              : item.isOverdue
                                ? 'bg-red-100 text-red-700'
                                : item.isDueToday
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-gray-200 dark:bg-slate-700 text-gray-700 dark:text-gray-200'
                          }`}
                        >
                          {isPaid
                            ? item.type === 'income'
                              ? 'Recebido'
                              : 'Pago'
                            : item.isOverdue
                              ? `Atrasado ${Math.abs(item.daysUntilDue)}d`
                              : item.isDueToday
                                ? 'Vence Hoje'
                                : `Em ${item.daysUntilDue}d`}
                        </span>
                      </td>

                      <td className="px-3 py-3.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-black text-sm text-gray-900 dark:text-white">{item.title}</span>
                          {item.autoSource && (
                            <span className="px-2 py-0.5 rounded-md bg-cyan-100 dark:bg-cyan-900/40 text-cyan-800 dark:text-cyan-200 text-[9px] font-black uppercase">
                              Automático
                            </span>
                          )}
                        </div>
                        {item.notes && (
                          <div className="text-[11px] text-gray-500 dark:text-gray-400">{item.notes}</div>
                        )}
                      </td>

                      <td className="px-3 py-3.5 whitespace-nowrap">
                        <span className="px-2.5 py-1 rounded-xl bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-[11px] font-bold text-gray-700 dark:text-gray-200">
                          {item.category}
                        </span>
                      </td>

                      <td className="px-3 py-3.5 whitespace-nowrap">
                        <div className="flex flex-col gap-1">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-black uppercase w-fit ${
                              item.type === 'income'
                                ? 'bg-emerald-100 text-emerald-700'
                                : 'bg-rose-100 text-rose-700'
                            }`}
                          >
                            {item.type === 'income' ? 'Receita Externa' : 'Gasto Pessoal'}
                          </span>
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[9px] font-black uppercase w-fit ${
                              item.isFixed
                                ? 'bg-indigo-100 text-indigo-700'
                                : 'bg-gray-200 dark:bg-slate-700 text-gray-600 dark:text-gray-300'
                            }`}
                          >
                            {item.isFixed ? 'Fixo Mensal' : 'Não Fixo'}
                          </span>
                        </div>
                      </td>

                      <td className="px-3 py-3.5 text-right whitespace-nowrap">
                        <span
                          className={`font-black text-sm ${
                            item.type === 'income' ? 'text-emerald-600' : 'text-rose-600'
                          }`}
                        >
                          {item.type === 'income' ? '+ ' : '- '}R$ {formatCurrency(item.amount)}
                        </span>
                      </td>

                      <td className="px-3 py-3.5 rounded-r-2xl text-right whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleTogglePaid(item)}
                            className={`px-2.5 py-1.5 rounded-xl text-[10px] font-black uppercase transition-all ${
                              isPaid
                                ? 'bg-amber-50 text-amber-700 hover:bg-amber-100'
                                : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-600 hover:text-white'
                            }`}
                            title={isPaid ? 'Voltar para pendente' : item.type === 'income' ? 'Confirmar recebido' : 'Confirmar pago'}
                          >
                            {isPaid ? 'Reabrir' : item.type === 'income' ? 'Recebi' : 'Paguei'}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleEditEntry(item)}
                            className="p-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-indigo-50 text-indigo-600 border border-gray-200 dark:border-slate-700 transition-all"
                            title="Editar"
                          >
                            <Edit2 size={13} />
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteEntry(item)}
                            className="p-2 rounded-xl bg-white dark:bg-slate-900 hover:bg-red-50 text-red-500 border border-gray-200 dark:border-slate-700 transition-all"
                            title="Excluir"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
