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
  startIqiyiSignupBatch,
  getIqiyiSignupBatchStatus,
  fetchIqiyiSignupHistory,
  openAssistedIqiyiVipCheckoutRequest,
  closeAssistedIqiyiVipCheckoutRequest,
  verifyIqiyiAccountVipRequest,
  type IqiyiSignupBatchJob,
  type IqiyiSignupHistoryRecord,
  type IqiyiSignupAccountResult,
  type IqiyiVipCheckoutResponse,
} from '../services/clientService';
import { saveCredential } from '../services/credentialService';

interface IqiyiSignupAutomationCardProps {
  onCredentialsChanged?: () => Promise<void> | void;
}

const getStatusBadge = (status: 'queued' | 'running' | 'success' | 'failed' | 'pending' | 'skipped' | 'completed' | 'partial') => {
  switch (status) {
    case 'success':
    case 'completed':
      return { label: 'Concluído', className: 'bg-emerald-100 text-emerald-700' };
    case 'running':
      return { label: 'Executando', className: 'bg-teal-100 text-teal-700 animate-pulse' };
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

export const IqiyiSignupAutomationCard: React.FC<IqiyiSignupAutomationCardProps> = ({
  onCredentialsChanged,
}) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const [password, setPassword] = useState('Eudorama@2026');
  const [quantity, setQuantity] = useState<number>(1);
  const [saveToCredentials, setSaveToCredentials] = useState(false);
  const [isRunning, setIsRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [job, setJob] = useState<IqiyiSignupBatchJob | null>(null);
  const [history, setHistory] = useState<IqiyiSignupHistoryRecord[]>([]);
  const [showHistory, setShowHistory] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [savingIndex, setSavingIndex] = useState<number | null>(null);
  const [vipEmail, setVipEmail] = useState<string | null>(null);
  const [vipPassword, setVipPassword] = useState<string>('');
  const [vipSession, setVipSession] = useState<IqiyiVipCheckoutResponse | null>(null);
  const [vipLoading, setVipLoading] = useState(false);
  const [checkingVipEmail, setCheckingVipEmail] = useState<string | null>(null);
  const [vipStatusByEmail, setVipStatusByEmail] = useState<
    Record<string, { activated: boolean; vipText: string; message: string }>
  >({});

  const loadHistory = async () => {
    const list = await fetchIqiyiSignupHistory();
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
      const res = await getIqiyiSignupBatchStatus(job.jobId);
      if (cancelled) return;
      if (res.success && res.job) {
        setJob(res.job);
        const terminal = res.job.status === 'completed' || res.job.status === 'partial' || res.job.status === 'failed';
        if (terminal) {
          setIsRunning(false);
          clearInterval(timer);
          await loadHistory();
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
    if (cleanPass.length < 8 || cleanPass.length > 20) {
      setError('A senha do iQIYI deve ter entre 8 e 20 caracteres (letras + números ou pontuação).');
      return;
    }

    const qty = Math.max(1, Math.min(20, Math.floor(Number(quantity) || 1)));
    setError(null);
    setIsRunning(true);

    try {
      const res = await startIqiyiSignupBatch({
        password: cleanPass,
        quantity: qty,
        saveToCredentials,
      });

      if (!res.success || !res.job) {
        setError(res.message || 'Falha ao iniciar criação de contas iQIYI.');
        setIsRunning(false);
        return;
      }

      setJob(res.job);
    } catch (err: any) {
      setError(err?.message || 'Erro de comunicação com o motor local.');
      setIsRunning(false);
    }
  };

  const handleSaveSingleToCredentials = async (acc: IqiyiSignupAccountResult) => {
    if (!acc.email || acc.savedToCredentials) return;
    setSavingIndex(acc.index);
    try {
      const id = await saveCredential({
        id: '',
        service: 'IQIYI',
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

  const handleOpenVipCheckout = async (email: string, accountPassword: string) => {
    setError(null);
    setVipLoading(true);
    setVipEmail(email);
    setVipPassword(accountPassword);
    try {
      const res = await openAssistedIqiyiVipCheckoutRequest({ email, password: accountPassword });
      setVipSession(res);
      if (!res.success) {
        setError(res.message || 'Falha ao abrir página VIP do iQIYI.');
      }
    } finally {
      setVipLoading(false);
    }
  };

  const handleCloseVipCheckout = async () => {
    if (vipSession?.sessionId) {
      await closeAssistedIqiyiVipCheckoutRequest(vipSession.sessionId);
    }
    setVipSession(null);
    setVipEmail(null);
  };

  const handleVerifyVipStatus = async (email: string, accountPassword: string) => {
    setCheckingVipEmail(email);
    try {
      const res = await verifyIqiyiAccountVipRequest({ email, password: accountPassword });
      setVipStatusByEmail((prev) => ({
        ...prev,
        [email]: {
          activated: res.activated,
          vipText: res.vipText,
          message: res.message,
        },
      }));
    } finally {
      setCheckingVipEmail(null);
    }
  };

  return (
    <div className="bg-white dark:bg-slate-900 p-6 rounded-3xl shadow-sm border border-emerald-100 dark:border-slate-800 space-y-4">
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <div
          onClick={() => setIsExpanded((v) => !v)}
          className="cursor-pointer select-none"
        >
          <h4 className="font-black text-gray-900 dark:text-white text-lg flex items-center gap-2">
            <Sparkles size={18} className="text-emerald-600" />
            Criador de Contas iQIYI (TempMail)
          </h4>
          <p className="text-[11px] font-bold text-emerald-600 uppercase tracking-wide">
            Registo por E-mail via brLogin • Nascimento: 14/02/1996 • E-mail TempMail automático
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start md:self-auto">
          {isRunning && !isExpanded && (
            <span className="px-2.5 py-1 rounded-xl text-[10px] font-black uppercase bg-emerald-100 text-emerald-700 animate-pulse">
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
            className="px-3 py-2 rounded-xl text-[10px] font-black uppercase bg-emerald-50 text-emerald-700 border border-emerald-100 flex items-center gap-1.5"
          >
            <History size={14} />
            Histórico ({history.length})
            {showHistory ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
          <button
            type="button"
            onClick={() => setIsExpanded((v) => !v)}
            className="px-3 py-2 rounded-xl text-[10px] font-black uppercase bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 flex items-center gap-1 transition-all"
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
            Senha das novas contas (8-20 chars, letras + números/símbolos)
          </label>
          <div className="relative">
            <KeyRound size={15} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-emerald-500" />
            <input
              type="text"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (error) setError(null);
              }}
              placeholder="Ex.: Eudorama@2026"
              disabled={isRunning}
              className="w-full bg-emerald-50/60 dark:bg-slate-800 border border-emerald-100 dark:border-slate-700 rounded-xl pl-10 pr-4 py-3 text-sm font-bold outline-none focus:border-emerald-400"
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
            className="w-full bg-emerald-50/60 dark:bg-slate-800 border border-emerald-100 dark:border-slate-700 rounded-xl px-4 py-3 text-sm font-bold outline-none focus:border-emerald-400"
          />
        </div>

        <div className="flex items-end">
          <button
            type="button"
            onClick={handleStart}
            disabled={isRunning || password.trim().length < 8}
            className={`w-full py-3 rounded-xl text-white font-black text-xs uppercase tracking-wide transition-all flex items-center justify-center gap-2 shadow-lg ${
              isRunning ? 'bg-emerald-300' : 'bg-emerald-600 hover:bg-emerald-700'
            } disabled:opacity-60 disabled:cursor-not-allowed`}
          >
            {isRunning ? <Loader2 size={16} className="animate-spin" /> : <PlusCircle size={16} />}
            {isRunning ? 'Criando...' : 'Criar contas iQIYI'}
          </button>
        </div>
      </div>

      <label className="inline-flex items-center gap-2.5 cursor-pointer select-none">
        <input
          type="checkbox"
          checked={saveToCredentials}
          onChange={(e) => setSaveToCredentials(e.target.checked)}
          disabled={isRunning}
          className="w-4 h-4 accent-emerald-600 rounded"
        />
        <span className="text-xs font-bold text-gray-700 dark:text-gray-300">
          Salvar automaticamente em Credenciais do Painel (IQIYI)
        </span>
      </label>

      {error && (
        <div className="flex items-center gap-2 text-xs font-bold text-red-700 bg-red-50 border border-red-100 rounded-xl p-3">
          <AlertCircle size={16} className="shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {job && (
        <div className="space-y-3 pt-2">
          <div className="flex flex-wrap items-center justify-between gap-2 bg-emerald-50/70 dark:bg-slate-800/60 border border-emerald-100 dark:border-slate-700 rounded-2xl px-4 py-3">
            <div>
              <p className="text-xs font-black text-gray-900 dark:text-white">{job.message}</p>
              <p className="text-[10px] font-bold text-emerald-600 uppercase">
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
                  className="rounded-2xl border border-emerald-100 dark:border-slate-700 bg-emerald-50/30 dark:bg-slate-800/40 p-4 space-y-2.5"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-black text-gray-900 dark:text-white flex items-center gap-2 break-all">
                        <Mail size={15} className="text-emerald-600 shrink-0" />
                        {acc.email || `Conta #${acc.index} (gerando e-mail...)`}
                      </p>
                      <p className="text-[11px] font-bold text-gray-500 mt-0.5">
                        Senha: <span className="font-mono text-emerald-700 dark:text-emerald-300">{acc.password}</span>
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
                        onClick={() => handleCopy(acc.email, `iq-email-${acc.index}`)}
                        className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-[10px] font-black uppercase text-gray-700 dark:text-gray-200 flex items-center gap-1"
                      >
                        {copiedKey === `iq-email-${acc.index}` ? <Check size={12} className="text-emerald-600" /> : <Copy size={12} />}
                        Copiar E-mail
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCopy(`${acc.email}:${acc.password}`, `iq-both-${acc.index}`)}
                        className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 text-[10px] font-black uppercase text-gray-700 dark:text-gray-200 flex items-center gap-1"
                      >
                        {copiedKey === `iq-both-${acc.index}` ? <Check size={12} className="text-emerald-600" /> : <Copy size={12} />}
                        Copiar E-mail + Senha
                      </button>
                      {acc.status === 'success' && !acc.savedToCredentials && (
                        <button
                          type="button"
                          onClick={() => handleSaveSingleToCredentials(acc)}
                          disabled={savingIndex === acc.index}
                          className="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white text-[10px] font-black uppercase flex items-center gap-1 disabled:opacity-60"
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
                            onClick={() => handleOpenVipCheckout(acc.email, acc.password)}
                            disabled={vipLoading}
                            className="px-2.5 py-1.5 rounded-lg bg-indigo-600 text-white text-[10px] font-black uppercase flex items-center gap-1 disabled:opacity-60"
                          >
                            <CreditCard size={12} />
                            Abrir Checkout (PC)
                          </button>
                          <a
                            href="https://www.iq.com/brLogin#"
                            target="_blank"
                            rel="noreferrer"
                            className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-800 border border-emerald-200 dark:border-slate-700 text-[10px] font-black uppercase text-emerald-700 dark:text-emerald-300 flex items-center gap-1"
                          >
                            <ExternalLink size={12} />
                            Abrir iQIYI (Celular)
                          </a>
                          <button
                            type="button"
                            onClick={() => handleVerifyVipStatus(acc.email, acc.password)}
                            disabled={checkingVipEmail === acc.email}
                            className="px-2.5 py-1.5 rounded-lg bg-indigo-600 text-white text-[10px] font-black uppercase flex items-center gap-1 disabled:opacity-60"
                          >
                            {checkingVipEmail === acc.email ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={12} />}
                            Verificar VIP Ativo
                          </button>
                        </>
                      )}
                    </div>
                  )}

                  {acc.email && vipStatusByEmail[acc.email] && (
                    <div
                      className={`text-xs font-bold rounded-xl px-3 py-2 border ${
                        vipStatusByEmail[acc.email].activated
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                          : 'bg-amber-50 border-amber-200 text-amber-800'
                      }`}
                    >
                      <p>{vipStatusByEmail[acc.email].message}</p>
                      {vipStatusByEmail[acc.email].vipText && (
                        <p className="text-[11px] font-semibold whitespace-pre-line mt-1">
                          {vipStatusByEmail[acc.email].vipText}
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
                          : 'bg-teal-50 border-teal-100 text-teal-700'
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

      {vipSession && (
        <div className="rounded-2xl border-2 border-teal-200 dark:border-teal-800 bg-teal-50/60 dark:bg-slate-800/70 p-4 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-black uppercase text-teal-700 dark:text-teal-300 flex items-center gap-1.5">
                <CreditCard size={15} />
                Checkout VIP Assistido — {vipEmail}
              </p>
              <p className="text-xs font-bold text-gray-700 dark:text-gray-200 mt-0.5">
                {vipSession.message}
              </p>
              {vipSession.url && (
                <p className="text-[10px] font-semibold text-teal-700 dark:text-teal-300 mt-0.5 break-all">
                  URL aberta: {vipSession.url}
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={handleCloseVipCheckout}
              className="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-[10px] font-black uppercase text-gray-600 dark:text-gray-300 flex items-center gap-1"
            >
              <XCircle size={12} />
              Fechar navegador
            </button>
          </div>
          {vipEmail && (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => handleVerifyVipStatus(vipEmail, vipPassword || password)}
                disabled={checkingVipEmail === vipEmail}
                className="px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-black uppercase flex items-center gap-1.5 disabled:opacity-60"
              >
                {checkingVipEmail === vipEmail ? <Loader2 size={14} className="animate-spin" /> : <ShieldCheck size={14} />}
                Já concluí o pagamento — Verificar VIP Ativo
              </button>
            </div>
          )}
        </div>
      )}

      {showHistory && (
        <div className="pt-2 border-t border-emerald-100 dark:border-slate-800 space-y-2">
          <p className="text-[10px] font-black uppercase tracking-widest text-emerald-600">
            Últimas contas iQIYI criadas
          </p>
          {history.length === 0 ? (
            <p className="text-xs font-bold text-gray-400">Nenhuma conta iQIYI criada ainda pelo gerador.</p>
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
                        Senha: <span className="font-mono text-emerald-600">{item.password}</span> •{' '}
                        {new Date(item.createdAt).toLocaleString()}
                      </p>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleCopy(`${item.email}\n${item.password}`, `iq-hist-${item.id}`)}
                        className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 text-[10px] font-black uppercase text-gray-700 dark:text-gray-200 flex items-center gap-1"
                      >
                        {copiedKey === `iq-hist-${item.id}` ? <Check size={12} className="text-emerald-600" /> : <Copy size={12} />}
                        Copiar
                      </button>
                      <button
                        type="button"
                        onClick={() => handleOpenVipCheckout(item.email, item.password)}
                        disabled={vipLoading}
                        className="px-2.5 py-1 rounded-lg bg-indigo-600 text-white text-[10px] font-black uppercase flex items-center gap-1 disabled:opacity-60"
                      >
                        <CreditCard size={12} />
                        Abrir Checkout (PC)
                      </button>
                      <a
                        href="https://www.iq.com/brLogin#"
                        target="_blank"
                        rel="noreferrer"
                        className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-emerald-200 dark:border-slate-700 text-[10px] font-black uppercase text-emerald-700 dark:text-emerald-300 flex items-center gap-1"
                      >
                        <ExternalLink size={12} />
                        Celular
                      </a>
                      <button
                        type="button"
                        onClick={() => handleVerifyVipStatus(item.email, item.password)}
                        disabled={checkingVipEmail === item.email}
                        className="px-2.5 py-1 rounded-lg bg-indigo-600 text-white text-[10px] font-black uppercase flex items-center gap-1 disabled:opacity-60"
                      >
                        {checkingVipEmail === item.email ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={12} />}
                        Verificar VIP
                      </button>
                    </div>
                  </div>
                  {vipStatusByEmail[item.email] && (
                    <div
                      className={`text-[11px] font-bold rounded-lg px-2.5 py-1.5 border ${
                        vipStatusByEmail[item.email].activated
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                          : 'bg-amber-50 border-amber-200 text-amber-800'
                      }`}
                    >
                      <p>{vipStatusByEmail[item.email].message}</p>
                      {vipStatusByEmail[item.email].vipText && (
                        <p className="text-[10px] font-semibold whitespace-pre-line mt-0.5">
                          {vipStatusByEmail[item.email].vipText}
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
