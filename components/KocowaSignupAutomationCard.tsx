import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  Check,
  History,
  KeyRound,
  Loader2,
  Mail,
  PlusCircle,
  Save,
  Sparkles,
  AlertCircle,
  ChevronDown,
  ChevronUp,
  CreditCard,
  ExternalLink,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import {
  startKocowaSignupBatch,
  getKocowaSignupBatchStatus,
  fetchKocowaSignupHistory,
  openAssistedKocowaCheckoutRequest,
  inspectAssistedKocowaCheckoutRequest,
  confirmAssistedKocowaCheckoutRequest,
  closeAssistedKocowaCheckoutRequest,
  verifyKocowaAccountPlanRequest,
  type KocowaSignupBatchJob,
  type KocowaSignupHistoryRecord,
  type KocowaSignupAccountResult,
  type KocowaAssistedCheckoutResponse,
  type KocowaAssistedBillingProfile,
} from '../services/clientService';
import { saveCredential } from '../services/credentialService';

const DEFAULT_BILLING_PROFILE: KocowaAssistedBillingProfile = {
  firstName: 'ORION SAIMON',
  lastName: 'MAGALHÃES COSTA',
  address1: 'Rua Antunino Cunha',
  city: 'Alcântaras',
  state: 'Ceará',
  cep: '62120-000',
};

const BILLING_PROFILE_STORAGE_KEY = 'eudorama_kocowa_nonfinancial_billing';

interface KocowaSignupAutomationCardProps {
  onCredentialsChanged?: () => Promise<void> | void;
}

const getStatusBadge = (status: 'queued' | 'running' | 'success' | 'failed' | 'pending' | 'skipped' | 'completed' | 'partial') => {
  switch (status) {
    case 'success':
    case 'completed':
      return { label: 'Concluído', className: 'bg-emerald-100 text-emerald-700' };
    case 'running':
      return { label: 'Executando', className: 'bg-purple-100 text-purple-700 animate-pulse' };
    case 'partial':
      return { label: 'Parcial', className: 'bg-amber-100 text-amber-700' };
    case 'failed':
      return { label: 'Falhou', className: 'bg-red-100 text-red-700' };
    case 'skipped':
      return { label: 'Pulado', className: 'bg-gray-100 text-gray-500' };
    default:
      return { label: 'Aguardando', className: 'bg-gray-100 text-gray-600' };
  }
};

export const KocowaSignupAutomationCard: React.FC<KocowaSignupAutomationCardProps> = ({
  onCredentialsChanged,
}) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const [password, setPassword] = useState('Eudorama2026@');
  const [quantity, setQuantity] = useState<number>(1);
  const [saveToCredentials, setSaveToCredentials] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<KocowaSignupBatchJob | null>(null);
  const [history, setHistory] = useState<KocowaSignupHistoryRecord[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [savingIndex, setSavingIndex] = useState<number | null>(null);
  const [assistedEmail, setAssistedEmail] = useState<string | null>(null);
  const [assistedSession, setAssistedSession] = useState<KocowaAssistedCheckoutResponse | null>(null);
  const [assistedLoading, setAssistedLoading] = useState(false);
  const [checkingPlanEmail, setCheckingPlanEmail] = useState<string | null>(null);
  const [planStatusByEmail, setPlanStatusByEmail] = useState<
    Record<string, { activated: boolean; planText: string; message: string }>
  >({});
  const [showBillingSettings, setShowBillingSettings] = useState(false);
  const [billingProfile, setBillingProfile] = useState<KocowaAssistedBillingProfile>(() => {
    try {
      const raw = localStorage.getItem(BILLING_PROFILE_STORAGE_KEY);
      if (raw) {
        return { ...DEFAULT_BILLING_PROFILE, ...JSON.parse(raw) };
      }
    } catch {}
    return DEFAULT_BILLING_PROFILE;
  });

  useEffect(() => {
    try {
      localStorage.setItem(BILLING_PROFILE_STORAGE_KEY, JSON.stringify(billingProfile));
    } catch {}
  }, [billingProfile]);

  const loadHistory = async () => {
    const list = await fetchKocowaSignupHistory();
    setHistory(list);
  };

  useEffect(() => {
    loadHistory();
  }, []);

  useEffect(() => {
    if (!job?.jobId || !isRunning) return;
    let cancelled = false;

    const timer = setInterval(async () => {
      if (cancelled) return;
      const res = await getKocowaSignupBatchStatus(job.jobId);
      if (cancelled) return;
      if (res.success && res.job) {
        setJob(res.job);
        const terminal = res.job.status === 'completed' || res.job.status === 'partial' || res.job.status === 'failed';
        if (terminal) {
          setIsRunning(false);
          clearInterval(timer);
          await loadHistory();
          if (res.job.autoCheckoutSession?.sessionId) {
            const successAcc = [...res.job.accounts].reverse().find((a) => a.status === 'success' && a.email);
            if (successAcc) setAssistedEmail(successAcc.email);
            setAssistedSession(res.job.autoCheckoutSession);
          }
          if (res.job.saveToCredentials && res.job.successCount > 0) {
            await onCredentialsChanged?.();
          }
        }
      }
    }, 2000);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [job?.jobId, isRunning]);

  // Monitoramento em tempo real da ativacao do checkout assistido (PC ou celular)
  useEffect(() => {
    const sid = assistedSession?.sessionId;
    const isActiveStage =
      assistedSession?.stage === 'awaiting_user_card' ||
      assistedSession?.stage === 'awaiting_pay_authorization';
    if (!sid || !isActiveStage) return;

    let cancelled = false;
    const pollTimer = setInterval(async () => {
      if (cancelled) return;
      try {
        const res = await inspectAssistedKocowaCheckoutRequest(sid);
        if (cancelled) return;
        if (res.stage === 'completed' && res.activated) {
          setAssistedSession(res);
          const targetEmail = assistedEmail;
          if (targetEmail) {
            setPlanStatusByEmail((prev) => ({
              ...prev,
              [targetEmail]: {
                activated: true,
                planText: res.planText || '',
                message: res.message,
              },
            }));
            if (res.savedToCredentials) {
              setJob((prev) =>
                prev
                  ? {
                      ...prev,
                      accounts: prev.accounts.map((item) =>
                        item.email === targetEmail
                          ? { ...item, savedToCredentials: true, credentialId: res.credentialId || item.credentialId }
                          : item
                      ),
                    }
                  : prev
              );
            }
          }
          await loadHistory();
          if (res.savedToCredentials) {
            await onCredentialsChanged?.();
          }
          clearInterval(pollTimer);
        } else if (res.stage === 'closed' || res.stage === 'blocked') {
          setAssistedSession(res);
          clearInterval(pollTimer);
        }
      } catch {
        // ignore transient polling error
      }
    }, 4000);

    return () => {
      cancelled = true;
      clearInterval(pollTimer);
    };
  }, [assistedSession?.sessionId, assistedSession?.stage, assistedEmail]);

  const handleCopy = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // ignore
    }
  };

  const handleStart = async () => {
    const cleanPass = password.trim();
    if (cleanPass.length < 6) {
      setError('A senha precisa ter pelo menos 6 caracteres.');
      return;
    }

    const qty = Math.max(1, Math.min(20, Math.floor(Number(quantity) || 1)));
    setError(null);
    setIsRunning(true);

    try {
      const res = await startKocowaSignupBatch({
        password: cleanPass,
        quantity: qty,
        saveToCredentials,
        name: 'eudorama',
      });

      if (!res.success || !res.job) {
        setError(res.message || 'Falha ao iniciar criação de contas Kocowa+.');
        setIsRunning(false);
        return;
      }

      setJob(res.job);
    } catch (err: any) {
      setError(err?.message || 'Erro de comunicação com o motor local.');
      setIsRunning(false);
    }
  };

  const handleSaveSingleToCredentials = async (acc: KocowaSignupAccountResult) => {
    if (!acc.email || acc.savedToCredentials) return;
    setSavingIndex(acc.index);
    try {
      const id = await saveCredential({
        id: '',
        service: 'Kocowa+',
        email: acc.email,
        password: acc.password,
        publishedAt: new Date().toISOString(),
        isVisible: true,
      });
      if (id) {
        setJob((prev) =>
          prev
            ? {
                ...prev,
                accounts: prev.accounts.map((item) =>
                  item.index === acc.index ? { ...item, savedToCredentials: true, credentialId: id } : item
                ),
              }
            : prev
        );
        await onCredentialsChanged?.();
      }
    } finally {
      setSavingIndex(null);
    }
  };

  const handleOpenAssistedCheckout = async (email: string, accountPassword: string) => {
    setError(null);
    setAssistedLoading(true);
    setAssistedEmail(email);
    try {
      const res = await openAssistedKocowaCheckoutRequest({
        email,
        password: accountPassword,
        billingProfile,
      });
      setAssistedSession(res);
      if (!res.success) {
        setError(res.message || 'Falha ao abrir checkout assistido.');
      }
    } finally {
      setAssistedLoading(false);
    }
  };

  const handleInspectCheckout = async () => {
    if (!assistedSession?.sessionId) return;
    setAssistedLoading(true);
    try {
      const res = await inspectAssistedKocowaCheckoutRequest(assistedSession.sessionId);
      setAssistedSession(res);
    } finally {
      setAssistedLoading(false);
    }
  };

  const handleConfirmCheckoutOnce = async () => {
    if (!assistedSession?.sessionId) return;
    setAssistedLoading(true);
    try {
      const res = await confirmAssistedKocowaCheckoutRequest(assistedSession.sessionId, true);
      setAssistedSession(res);
      if (assistedEmail && res.planText) {
        setPlanStatusByEmail((prev) => ({
          ...prev,
          [assistedEmail]: {
            activated: Boolean(res.activated),
            planText: res.planText || '',
            message: res.message,
          },
        }));
      }
    } finally {
      setAssistedLoading(false);
    }
  };

  const handleCloseAssistedCheckout = async () => {
    if (assistedSession?.sessionId) {
      await closeAssistedKocowaCheckoutRequest(assistedSession.sessionId);
    }
    setAssistedSession(null);
    setAssistedEmail(null);
  };

  const handleVerifyAccountPlan = async (email: string, accountPassword: string) => {
    setCheckingPlanEmail(email);
    try {
      const res = await verifyKocowaAccountPlanRequest({ email, password: accountPassword });
      setPlanStatusByEmail((prev) => ({
        ...prev,
        [email]: {
          activated: res.activated,
          planText: res.planText,
          message: res.message,
        },
      }));
    } finally {
      setCheckingPlanEmail(null);
    }
  };

  return (
    <div className="bg-white dark:bg-slate-900 p-6 rounded-3xl shadow-sm border border-purple-100 dark:border-slate-800 space-y-4">
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <div
          onClick={() => setIsExpanded((v) => !v)}
          className="cursor-pointer select-none"
        >
          <h4 className="font-black text-gray-900 dark:text-white text-lg flex items-center gap-2">
            <Sparkles size={18} className="text-purple-600" />
            Criador de Contas Kocowa+ (TempMail)
          </h4>
          <p className="text-[11px] font-bold text-purple-500 uppercase tracking-wide">
            Nome fixo: &quot;eudorama&quot; • Nascimento: 14/02/1996 • Gênero: Masculino • E-mail TempMail automático
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start md:self-auto">
          {isRunning && !isExpanded && (
            <span className="px-2.5 py-1 rounded-xl text-[10px] font-black uppercase bg-purple-100 text-purple-700 animate-pulse">
              Executando
            </span>
          )}
          <button
            type="button"
            onClick={() => {
              const next = !showHistory;
              setShowHistory(next);
              if (next) {
                setIsExpanded(true);
                loadHistory();
              }
            }}
            className="px-3 py-2 rounded-xl text-[10px] font-black uppercase bg-purple-50 text-purple-700 border border-purple-100 flex items-center gap-1.5"
          >
            <History size={14} />
            Histórico ({history.length})
            {showHistory ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
          <button
            type="button"
            onClick={() => setIsExpanded((v) => !v)}
            className="px-3 py-2 rounded-xl text-[10px] font-black uppercase bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 flex items-center gap-1 transition-all"
          >
            {isExpanded ? 'Minimizar' : 'Expandir'}
            {isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
        </div>
      </div>

      {isExpanded && (
      <>
      <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
        <div className="md:col-span-2">
          <label className="block text-[10px] font-black uppercase text-gray-500 mb-1">
            Senha das novas contas
          </label>
          <div className="relative">
            <KeyRound size={15} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-purple-400" />
            <input
              type="text"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (error) setError(null);
              }}
              placeholder="Ex.: Eudorama2026@"
              disabled={isRunning}
              className="w-full bg-purple-50/70 dark:bg-slate-800 border border-purple-100 dark:border-slate-700 rounded-xl pl-10 pr-4 py-3 text-sm font-bold outline-none focus:border-purple-400"
            />
          </div>
        </div>

        <div>
          <label className="block text-[10px] font-black uppercase text-gray-500 mb-1">
            Quantidade (1 a 20)
          </label>
          <input
            type="number"
            min={1}
            max={20}
            value={quantity}
            onChange={(e) => setQuantity(Math.max(1, Math.min(20, Number(e.target.value) || 1)))}
            disabled={isRunning}
            className="w-full bg-purple-50/70 dark:bg-slate-800 border border-purple-100 dark:border-slate-700 rounded-xl px-4 py-3 text-sm font-bold outline-none focus:border-purple-400"
          />
        </div>

        <div className="flex items-end">
          <button
            type="button"
            onClick={handleStart}
            disabled={isRunning || password.trim().length < 6}
            className={`w-full py-3 rounded-xl text-white font-black text-xs uppercase tracking-wide transition-all flex items-center justify-center gap-2 shadow-lg ${
              isRunning ? 'bg-purple-300' : 'bg-purple-600 hover:bg-purple-700'
            } disabled:opacity-60 disabled:cursor-not-allowed`}
          >
            {isRunning ? <Loader2 size={16} className="animate-spin" /> : <PlusCircle size={16} />}
            {isRunning ? 'Criando...' : 'Criar contas Kocowa+'}
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="inline-flex items-center gap-2.5 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={saveToCredentials}
            onChange={(e) => setSaveToCredentials(e.target.checked)}
            disabled={isRunning}
            className="w-4 h-4 accent-purple-600 rounded"
          />
          <span className="text-xs font-bold text-gray-700 dark:text-gray-300">
            Salvar automaticamente em Credenciais do Painel (Kocowa+)
          </span>
        </label>

        <button
          type="button"
          onClick={() => setShowBillingSettings((v) => !v)}
          className="px-3 py-1.5 rounded-xl text-[10px] font-black uppercase bg-indigo-50 text-indigo-700 border border-indigo-100 flex items-center gap-1"
        >
          Dados cadastrais (Nome/Endereço)
          {showBillingSettings ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
        </button>
      </div>

      {showBillingSettings && (
        <div className="rounded-2xl border border-indigo-100 dark:border-slate-700 bg-indigo-50/40 dark:bg-slate-800/40 p-4 space-y-2">
          <p className="text-[10px] font-black uppercase text-indigo-600">
            Preenchimento automático ao abrir checkout (cartão e CPF ficam exclusivos para você digitar no navegador)
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <input
              type="text"
              value={billingProfile.firstName}
              onChange={(e) => setBillingProfile((p) => ({ ...p, firstName: e.target.value }))}
              placeholder="Primeiro nome"
              className="bg-white dark:bg-slate-900 border border-indigo-100 dark:border-slate-700 rounded-xl px-3 py-2 text-xs font-bold"
            />
            <input
              type="text"
              value={billingProfile.lastName}
              onChange={(e) => setBillingProfile((p) => ({ ...p, lastName: e.target.value }))}
              placeholder="Sobrenome"
              className="bg-white dark:bg-slate-900 border border-indigo-100 dark:border-slate-700 rounded-xl px-3 py-2 text-xs font-bold"
            />
            <input
              type="text"
              value={billingProfile.address1}
              onChange={(e) => setBillingProfile((p) => ({ ...p, address1: e.target.value }))}
              placeholder="Endereço"
              className="bg-white dark:bg-slate-900 border border-indigo-100 dark:border-slate-700 rounded-xl px-3 py-2 text-xs font-bold"
            />
            <input
              type="text"
              value={billingProfile.city}
              onChange={(e) => setBillingProfile((p) => ({ ...p, city: e.target.value }))}
              placeholder="Cidade"
              className="bg-white dark:bg-slate-900 border border-indigo-100 dark:border-slate-700 rounded-xl px-3 py-2 text-xs font-bold"
            />
            <input
              type="text"
              value={billingProfile.state}
              onChange={(e) => setBillingProfile((p) => ({ ...p, state: e.target.value }))}
              placeholder="Estado"
              className="bg-white dark:bg-slate-900 border border-indigo-100 dark:border-slate-700 rounded-xl px-3 py-2 text-xs font-bold"
            />
            <input
              type="text"
              value={billingProfile.cep}
              onChange={(e) => setBillingProfile((p) => ({ ...p, cep: e.target.value }))}
              placeholder="CEP"
              className="bg-white dark:bg-slate-900 border border-indigo-100 dark:border-slate-700 rounded-xl px-3 py-2 text-xs font-bold"
            />
          </div>
        </div>
      )}

      {error && (
        <div className="flex items-center gap-2 text-xs font-bold text-red-700 bg-red-50 border border-red-100 rounded-xl p-3">
          <AlertCircle size={16} className="shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {job && (
        <div className="space-y-3 pt-2">
          <div className="flex flex-wrap items-center justify-between gap-2 bg-purple-50/70 dark:bg-slate-800/60 border border-purple-100 dark:border-slate-700 rounded-2xl px-4 py-3">
            <div>
              <p className="text-xs font-black text-gray-900 dark:text-white">{job.message}</p>
              <p className="text-[10px] font-bold text-purple-500 uppercase">
                Lote: {job.jobId} • {job.successCount}/{job.quantity} concluídas
              </p>
            </div>
            <span className={`px-2.5 py-1 rounded-lg text-[10px] font-black uppercase ${getStatusBadge(job.status).className}`}>
              {getStatusBadge(job.status).label}
            </span>
          </div>

          <div className="space-y-2.5">
            {job.accounts.map((acc) => {
              const badge = getStatusBadge(acc.status);
              return (
                <div
                  key={`${job.jobId}-${acc.index}`}
                  className="rounded-2xl border border-purple-100 dark:border-slate-700 bg-purple-50/30 dark:bg-slate-800/40 p-4 space-y-2.5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-black text-gray-900 dark:text-white flex items-center gap-2 break-all">
                        <Mail size={15} className="text-purple-600 shrink-0" />
                        {acc.email || `Conta #${acc.index} (gerando e-mail...)`}
                      </p>
                      <p className="text-[11px] font-bold text-gray-500 mt-0.5">
                        Senha: <span className="font-mono text-purple-700 dark:text-purple-300">{acc.password}</span>
                        {acc.provider ? ` • TempMail: ${acc.provider}` : ''}
                      </p>
                    </div>
                    <span className={`px-2.5 py-1 rounded-lg text-[10px] font-black uppercase ${badge.className}`}>
                      {badge.label}
                    </span>
                  </div>

                  {acc.email && (
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => handleCopy(acc.email, `email-${acc.index}`)}
                        className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-[10px] font-black uppercase text-gray-700 dark:text-gray-200 flex items-center gap-1"
                      >
                        {copiedKey === `email-${acc.index}` ? <Check size={12} className="text-emerald-600" /> : <Copy size={12} />}
                        Copiar E-mail
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCopy(`${acc.email}:${acc.password}`, `both-${acc.index}`)}
                        className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-[10px] font-black uppercase text-gray-700 dark:text-gray-200 flex items-center gap-1"
                      >
                        {copiedKey === `both-${acc.index}` ? <Check size={12} className="text-emerald-600" /> : <Copy size={12} />}
                        Copiar E-mail + Senha
                      </button>
                      {acc.status === 'success' && !acc.savedToCredentials && (
                        <button
                          type="button"
                          onClick={() => handleSaveSingleToCredentials(acc)}
                          disabled={savingIndex === acc.index}
                          className="px-2.5 py-1.5 rounded-lg bg-purple-600 text-white text-[10px] font-black uppercase flex items-center gap-1 disabled:opacity-60"
                        >
                          {savingIndex === acc.index ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
                          Salvar em Credenciais
                        </button>
                      )}
                      {acc.savedToCredentials && (
                        <span className="px-2.5 py-1.5 rounded-lg bg-emerald-100 text-emerald-700 text-[10px] font-black uppercase flex items-center gap-1">
                          <CheckCircle2 size={12} /> Salva em Credenciais
                        </span>
                      )}
                      {acc.status === 'success' && (
                        <>
                          <button
                            type="button"
                            onClick={() => handleOpenAssistedCheckout(acc.email, acc.password)}
                            disabled={assistedLoading}
                            className="px-2.5 py-1.5 rounded-lg bg-indigo-600 text-white text-[10px] font-black uppercase flex items-center gap-1 disabled:opacity-60"
                          >
                            <CreditCard size={12} />
                            Abrir Checkout (PC)
                          </button>
                          <a
                            href="https://www.kocowa.com/pt_br/signin"
                            target="_blank"
                            rel="noreferrer"
                            className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-800 border border-purple-200 dark:border-slate-700 text-[10px] font-black uppercase text-purple-700 dark:text-purple-300 flex items-center gap-1"
                          >
                            <ExternalLink size={12} />
                            Abrir Kocowa (Celular)
                          </a>
                          <button
                            type="button"
                            onClick={() => handleVerifyAccountPlan(acc.email, acc.password)}
                            disabled={checkingPlanEmail === acc.email}
                            className="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white text-[10px] font-black uppercase flex items-center gap-1 disabled:opacity-60"
                          >
                            {checkingPlanEmail === acc.email ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={12} />}
                            Verificar Plano Ativo
                          </button>
                        </>
                      )}
                    </div>
                  )}

                  {acc.email && planStatusByEmail[acc.email] && (
                    <div
                      className={`text-xs font-bold rounded-xl px-3 py-2 border ${
                        planStatusByEmail[acc.email].activated
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                          : 'bg-amber-50 border-amber-200 text-amber-800'
                      }`}
                    >
                      <p>{planStatusByEmail[acc.email].message}</p>
                      {planStatusByEmail[acc.email].planText && (
                        <p className="text-[11px] font-semibold whitespace-pre-line mt-1">
                          {planStatusByEmail[acc.email].planText}
                        </p>
                      )}
                    </div>
                  )}

                  {acc.message && (
                    <p
                      className={`text-xs font-bold rounded-lg px-3 py-2 border ${
                        acc.status === 'failed'
                          ? 'bg-red-50 border-red-100 text-red-700'
                          : acc.status === 'success'
                          ? 'bg-emerald-50 border-emerald-100 text-emerald-700'
                          : 'bg-purple-50 border-purple-100 text-purple-700'
                      }`}
                    >
                      {acc.message}
                    </p>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                    {acc.steps.map((step) => {
                      const sb = getStatusBadge(step.status);
                      return (
                        <div
                          key={`${acc.index}-${step.key}`}
                          className="bg-white dark:bg-slate-900 rounded-xl border border-gray-100 dark:border-slate-800 px-3 py-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[10px] font-bold text-gray-700 dark:text-gray-200">{step.label}</span>
                            <span className={`px-2 py-0.5 rounded text-[9px] font-black uppercase ${sb.className}`}>
                              {sb.label}
                            </span>
                          </div>
                          {step.details && (
                            <p className="text-[10px] font-semibold text-gray-500 mt-0.5 break-all">{step.details}</p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {assistedSession && (
        <div className="rounded-2xl border-2 border-indigo-200 dark:border-indigo-800 bg-indigo-50/60 dark:bg-slate-800/70 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-black uppercase text-indigo-700 dark:text-indigo-300 flex items-center gap-1.5">
                <CreditCard size={15} />
                Checkout Assistido — {assistedEmail}
              </p>
              <p className="text-xs font-bold text-gray-700 dark:text-gray-200 mt-0.5">
                {assistedSession.message}
              </p>
              {(assistedSession.stage === 'awaiting_user_card' || assistedSession.stage === 'awaiting_pay_authorization') && (
                <p className="text-[11px] font-bold text-emerald-700 dark:text-emerald-400 mt-1 flex items-center gap-1">
                  <Loader2 size={12} className="animate-spin" />
                  Monitorando ativação em tempo real (PC ou Celular) — ao concluir, salva automaticamente nas credenciais.
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={handleCloseAssistedCheckout}
              className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-[10px] font-black uppercase text-gray-600 dark:text-gray-300 flex items-center gap-1"
            >
              <XCircle size={12} />
              Fechar navegador
            </button>
          </div>

          {assistedSession.summary && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 bg-white dark:bg-slate-900 rounded-xl p-3 border border-indigo-100 dark:border-slate-700 text-[11px]">
              <div>
                <span className="font-black uppercase text-gray-400 block text-[9px]">Plano</span>
                <span className="font-bold text-gray-800 dark:text-gray-100">{assistedSession.summary.planName || '—'}</span>
              </div>
              <div>
                <span className="font-black uppercase text-gray-400 block text-[9px]">Cobrança imediata</span>
                <span className="font-bold text-emerald-700 dark:text-emerald-400">{assistedSession.summary.immediateCharge || '—'}</span>
              </div>
              <div>
                <span className="font-black uppercase text-gray-400 block text-[9px]">Renovação</span>
                <span className="font-bold text-gray-800 dark:text-gray-100">
                  {assistedSession.summary.renewalPrice || '—'} ({assistedSession.summary.billingFrequency || 'Mensal'})
                </span>
              </div>
              <div>
                <span className="font-black uppercase text-gray-400 block text-[9px]">Próxima cobrança</span>
                <span className="font-bold text-gray-800 dark:text-gray-100">{assistedSession.summary.nextBillingDate || '—'}</span>
              </div>
            </div>
          )}

          {assistedSession.stage !== 'completed' && assistedSession.sessionId && (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={handleInspectCheckout}
                disabled={assistedLoading}
                className="px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-indigo-200 dark:border-slate-700 text-[11px] font-black uppercase text-indigo-700 dark:text-indigo-300 flex items-center gap-1.5 disabled:opacity-60"
              >
                {assistedLoading ? <Loader2 size={14} className="animate-spin" /> : <ShieldCheck size={14} />}
                Já preenchi o cartão — Verificar resumo
              </button>
              <button
                type="button"
                onClick={handleConfirmCheckoutOnce}
                disabled={assistedLoading}
                className="px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-black uppercase flex items-center gap-1.5 shadow disabled:opacity-60"
              >
                {assistedLoading ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
                Autorizar e Concluir Pagamento (1x)
              </button>
            </div>
          )}

          {assistedSession.planText && (
            <div className="bg-white dark:bg-slate-900 rounded-xl p-3 border border-emerald-200 dark:border-emerald-800 text-xs font-bold text-gray-800 dark:text-gray-100 whitespace-pre-line">
              {assistedSession.planText}
            </div>
          )}
        </div>
      )}

      {showHistory && (
        <div className="pt-2 border-t border-purple-100 dark:border-slate-800 space-y-2">
          <p className="text-[10px] font-black uppercase tracking-widest text-purple-500">
            Últimas contas Kocowa+ criadas
          </p>
          {history.length === 0 ? (
            <p className="text-xs font-bold text-gray-400">Nenhuma conta criada ainda pelo gerador.</p>
          ) : (
            <div className="max-h-64 overflow-y-auto space-y-1.5 pr-1">
              {history.slice(0, 20).map((item) => (
                <div
                  key={item.id}
                  className="rounded-xl border border-gray-100 dark:border-slate-800 bg-gray-50/70 dark:bg-slate-800/40 px-3 py-2 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-xs font-black text-gray-800 dark:text-gray-100 break-all">{item.email}</p>
                      <p className="text-[10px] font-bold text-gray-500">
                        Senha: <span className="font-mono text-purple-600">{item.password}</span> •{' '}
                        {new Date(item.createdAt).toLocaleString()}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleCopy(`${item.email}\n${item.password}`, `hist-${item.id}`)}
                        className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-[10px] font-black uppercase text-gray-700 dark:text-gray-200 flex items-center gap-1"
                      >
                        {copiedKey === `hist-${item.id}` ? <Check size={12} className="text-emerald-600" /> : <Copy size={12} />}
                        Copiar
                      </button>
                      <button
                        type="button"
                        onClick={() => handleOpenAssistedCheckout(item.email, item.password)}
                        disabled={assistedLoading}
                        className="px-2.5 py-1 rounded-lg bg-indigo-600 text-white text-[10px] font-black uppercase flex items-center gap-1 disabled:opacity-60"
                      >
                        <CreditCard size={12} />
                        Checkout (PC)
                      </button>
                      <a
                        href="https://www.kocowa.com/pt_br/signin"
                        target="_blank"
                        rel="noreferrer"
                        className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-purple-200 dark:border-slate-700 text-[10px] font-black uppercase text-purple-700 dark:text-purple-300 flex items-center gap-1"
                      >
                        <ExternalLink size={12} />
                        Celular
                      </a>
                      <button
                        type="button"
                        onClick={() => handleVerifyAccountPlan(item.email, item.password)}
                        disabled={checkingPlanEmail === item.email}
                        className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white text-[10px] font-black uppercase flex items-center gap-1 disabled:opacity-60"
                      >
                        {checkingPlanEmail === item.email ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={12} />}
                        Verificar Plano
                      </button>
                    </div>
                  </div>
                  {planStatusByEmail[item.email] && (
                    <div
                      className={`text-[11px] font-bold rounded-lg px-2.5 py-1.5 border ${
                        planStatusByEmail[item.email].activated
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                          : 'bg-amber-50 border-amber-200 text-amber-800'
                      }`}
                    >
                      <p>{planStatusByEmail[item.email].message}</p>
                      {planStatusByEmail[item.email].planText && (
                        <p className="text-[10px] font-semibold whitespace-pre-line mt-0.5">
                          {planStatusByEmail[item.email].planText}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      </>
      )}
    </div>
  );
};
