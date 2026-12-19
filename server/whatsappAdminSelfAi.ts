import fs from 'fs';
import path from 'path';
import { getServerSupabase } from './supabaseServer.ts';
import {
  applyChatLabelByName,
  getAllActiveLabelsWithContacts,
  getAllStoredChatSummaries,
  getChatLabelsForContact,
  getChatTranscript,
  getPhoneDigitsVariants,
  getWhatsAppStatus,
  hasChatOrMessageLabel,
  registerIncomingMessageHandler,
  removeChatLabelByName,
  replyToGroupMessage,
  requestOnDemandChatHistory,
  sendWhatsAppTextMessage,
  sendWhatsAppVoiceMessage,
  syncChatHistoryFromSupabase,
  type IncomingWhatsAppMessageEvent
} from './whatsappService.ts';
import { shouldReplyWithAudio, synthesizePortugueseVoiceOgg } from './geminiTts.ts';
import { getServicePrice } from '../services/pricingConfig.ts';
import {
  getAccountDaysRemaining,
  getAccountExpiryDate,
  getAccountMonthlyCost,
  getCapacityLimit,
  getCostSplit,
  getRevenueSplit,
  computeRealAccountExpensesForPeriod,
  computeEstimatedFinanceMetrics,
  computeNonMonthlyFinanceStats
} from '../services/financeConfig.ts';
import { rebalanceOverloadedCredentialsWithClient } from '../services/credentialRebalance.ts';
import { notifyClientsOfCredentialChange } from './whatsappCredentialNotify.ts';
import { runVikiTvAutomationJob, type VikiTvModel } from './vikiTvAutomationWorker.ts';
import { runIqiyiTvAutomationJob } from './iqiyiTvAutomationWorker.ts';
import {
  callGeminiWithFallback,
  callGeminiWithTools,
  type GeminiContentMessage,
  type GeminiFunctionDeclaration
} from './geminiClient.ts';
import {
  getAdminSpeakerName,
  isAuthorizedAdminPhone,
  ORION_NOTIFY_PHONE
} from './adminAccess.ts';
import {
  getPendingPromoApprovals,
  resolvePendingPromoApproval,
  type PendingPromoApproval
} from './whatsappPaymentAi.ts';
import { EUDORAMA_SYSTEM_KNOWLEDGE } from './eudoramaSystemKnowledge.ts';
import {
  PERSONAL_FINANCE_SETTING_KEY,
  addPersonalCategory,
  addPersonalFinanceEntry,
  addPersonalLearnedRule,
  computePersonalFinanceSummary,
  createEmptyPersonalFinanceStore,
  deletePersonalFinanceEntry,
  getCurrentBrasiliaMonthKey,
  normalizePersonalFinanceStore,
  parseFlexiblePersonalDate,
  removePersonalCategory,
  removePersonalLearnedRule,
  setPersonalFinanceEntryMonthStatus,
  setPresumedExpense,
  syncSystemExpensesIntoPersonalStore,
  updatePersonalFinanceEntry,
  type PersonalFinanceStoreV1
} from '../services/personalFinanceConfig.ts';
import { getSystemAndAiUsageSnapshot } from './usageTracker.ts';
import {
  getSchedulerLogs,
  getSchedulerState,
  updateSchedulerConfig,
  type SchedulerConfigPatch
} from './whatsappChargeScheduler.ts';
import { getLeadsNotPurchasedList } from './whatsappLeadManager.ts';
import {
  executeAcompanharSend,
  getLatestAcompanharPlan,
  reviewAcompanharContacts
} from './whatsappAcompanharAi.ts';

const supabase = getServerSupabase();
const LEARNINGS_FILE = path.resolve(process.cwd(), 'artifacts/admin-ai-learnings.json');
const UNDO_STACK_FILE = path.resolve(process.cwd(), 'artifacts/admin-ai-undo.json');
const CRED_ALERTS_FILE = path.resolve(process.cwd(), 'artifacts/credential-expiry-alerts.json');
const SUPABASE_LEARNINGS_KEY = 'admin_ai_learnings_v1';
const SUPABASE_CRED_ALERTS_KEY = 'credential_expiry_alerts_v1';
const PERSONAL_FINANCE_FILE = path.resolve(process.cwd(), 'artifacts/personal-finance.json');
let learningsSupabaseSynced = false;
let credAlertsSupabaseSynced = false;
let credAlertLoopStarted = false;
let credAlertRunning = false;

type ClientUndoSnapshot = {
  id: string;
  createdAt: string;
  actionLabel: string;
  clientId: string;
  clientName: string;
  phoneNumber: string;
  previousRow: {
    client_name: string | null;
    phone_number: string | null;
    subscriptions: any;
    duration_months: number | null;
    deleted: boolean;
    manual_credentials: any;
    game_progress: any;
  };
};

function loadUndoSnapshots(): ClientUndoSnapshot[] {
  try {
    if (!fs.existsSync(UNDO_STACK_FILE)) return [];
    const raw = JSON.parse(fs.readFileSync(UNDO_STACK_FILE, 'utf-8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function recordClientUndoSnapshot(client: any, actionLabel: string) {
  if (!client?.id) return;
  try {
    const dir = path.dirname(UNDO_STACK_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const stack = loadUndoSnapshots();
    stack.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      createdAt: new Date().toISOString(),
      actionLabel,
      clientId: String(client.id),
      clientName: String(client.client_name || 'Sem nome'),
      phoneNumber: String(client.phone_number || ''),
      previousRow: {
        client_name: client.client_name ?? null,
        phone_number: client.phone_number ?? null,
        subscriptions: Array.isArray(client.subscriptions) ? [...client.subscriptions] : client.subscriptions,
        duration_months: client.duration_months ?? 1,
        deleted: Boolean(client.deleted),
        manual_credentials: client.manual_credentials ? JSON.parse(JSON.stringify(client.manual_credentials)) : {},
        game_progress: client.game_progress ? JSON.parse(JSON.stringify(client.game_progress)) : {}
      }
    });
    const trimmed = stack.slice(-25);
    fs.writeFileSync(UNDO_STACK_FILE, JSON.stringify(trimmed, null, 2), 'utf-8');
  } catch (err) {
    console.warn('[Admin Self IA] Falha ao salvar snapshot de undo:', err);
  }
}

type AdminLearningEntry = {
  id: string;
  text: string;
  createdAt: string;
};

function loadAdminLearnings(): AdminLearningEntry[] {
  try {
    if (!fs.existsSync(LEARNINGS_FILE)) return [];
    const raw = JSON.parse(fs.readFileSync(LEARNINGS_FILE, 'utf-8'));
    return Array.isArray(raw) ? raw.filter((x) => x && typeof x.text === 'string') : [];
  } catch {
    return [];
  }
}

function saveAdminLearnings(entries: AdminLearningEntry[]) {
  const trimmed = entries.slice(-150);
  try {
    const dir = path.dirname(LEARNINGS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const serialized = JSON.stringify(trimmed, null, 2);
    const tmp = `${LEARNINGS_FILE}.tmp`;
    fs.writeFileSync(tmp, serialized, 'utf-8');
    fs.renameSync(tmp, LEARNINGS_FILE);
    void supabase
      .from('history_settings')
      .upsert({ key: SUPABASE_LEARNINGS_KEY, value: serialized }, { onConflict: 'key' })
      .then(() => { });
  } catch { }
}

async function syncAdminLearningsFromSupabase(): Promise<void> {
  if (learningsSupabaseSynced) return;
  learningsSupabaseSynced = true;
  try {
    const { data, error } = await supabase
      .from('history_settings')
      .select('value')
      .eq('key', SUPABASE_LEARNINGS_KEY)
      .maybeSingle();
    const local = loadAdminLearnings();
    if (error || !data?.value) {
      if (local.length > 0) saveAdminLearnings(local);
      return;
    }
    const remote = JSON.parse(String(data.value));
    if (!Array.isArray(remote)) return;
    const byText = new Map<string, AdminLearningEntry>();
    for (const item of [...remote, ...local]) {
      if (item && typeof item.text === 'string' && item.text.trim()) {
        byText.set(item.text.trim().toLowerCase(), item);
      }
    }
    const merged = Array.from(byText.values()).sort(
      (a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime()
    );
    if (merged.length !== local.length) saveAdminLearnings(merged);
  } catch { }
}

function formatLearningsBlock(): string {
  const items = loadAdminLearnings();
  if (items.length === 0) return 'Nenhum ensinamento extra salvo ainda.';
  return items.map((item, i) => `${i + 1}. ${item.text}`).join('\n');
}

const CANONICAL_TO_NAME: Record<string, string> = {
  viki: 'Viki Pass',
  iqiyi: 'IQIYI',
  wetv: 'WeTV',
  kocowa: 'Kocowa+',
  dramabox: 'DramaBox',
  youku: 'Youku'
};

const TV_URL_BY_MODEL: Record<VikiTvModel, string> = {
  samsung: 'https://www.viki.com/samsungtv',
  lg: 'https://www.viki.com/lgtv',
  android: 'https://www.viki.com/androidtv'
};

type SelfChatTurn = {
  role: 'admin' | 'assistant';
  text: string;
  ts: number;
};

const ADMIN_HISTORY_FILE = path.resolve(process.cwd(), 'artifacts/admin-ai-history.json');
const SUPABASE_ADMIN_HISTORY_KEY = 'admin_ai_history_v1';
const selfChatHistoryBySender = new Map<string, SelfChatTurn[]>();
let adminHistoryLoaded = false;
let adminHistorySupabaseSynced = false;
const sentAiMsgIds = new Set<string>();
const recentSentAiTexts = new Map<string, number>();
const processedIncomingIds = new Set<string>();

function loadAdminHistoryFromFile() {
  if (adminHistoryLoaded) return;
  adminHistoryLoaded = true;
  try {
    if (!fs.existsSync(ADMIN_HISTORY_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(ADMIN_HISTORY_FILE, 'utf-8'));
    if (raw && typeof raw === 'object') {
      for (const [k, list] of Object.entries(raw)) {
        if (Array.isArray(list)) selfChatHistoryBySender.set(k, list as SelfChatTurn[]);
      }
    }
  } catch { }
}

function saveAdminHistory() {
  try {
    const dir = path.dirname(ADMIN_HISTORY_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const obj: Record<string, SelfChatTurn[]> = {};
    for (const [k, list] of selfChatHistoryBySender.entries()) {
      obj[k] = list.slice(-24);
    }
    const serialized = JSON.stringify(obj);
    const tmp = `${ADMIN_HISTORY_FILE}.tmp`;
    fs.writeFileSync(tmp, serialized, 'utf-8');
    fs.renameSync(tmp, ADMIN_HISTORY_FILE);
    void supabase
      .from('history_settings')
      .upsert({ key: SUPABASE_ADMIN_HISTORY_KEY, value: serialized }, { onConflict: 'key' })
      .then(() => { });
  } catch { }
}

async function syncAdminHistoryFromSupabase(): Promise<void> {
  loadAdminHistoryFromFile();
  if (adminHistorySupabaseSynced) return;
  adminHistorySupabaseSynced = true;
  try {
    const { data, error } = await supabase
      .from('history_settings')
      .select('value')
      .eq('key', SUPABASE_ADMIN_HISTORY_KEY)
      .maybeSingle();
    if (error || !data?.value) return;
    const parsed = JSON.parse(String(data.value));
    if (!parsed || typeof parsed !== 'object') return;
    for (const [k, list] of Object.entries(parsed)) {
      if (!Array.isArray(list)) continue;
      const local = selfChatHistoryBySender.get(k) || [];
      if (list.length > local.length) {
        selfChatHistoryBySender.set(k, (list as SelfChatTurn[]).slice(-24));
      }
    }
  } catch { }
}

function getHistoryKeyForEvent(event: IncomingWhatsAppMessageEvent): string {
  const speaker = getAdminSpeakerName(event.phoneDigits, event.fromMe);
  if (speaker === 'Orion' || event.fromMe) return 'orion';
  return String(event.phoneDigits || event.jid || 'orion');
}

function getSenderHistory(event: IncomingWhatsAppMessageEvent): SelfChatTurn[] {
  loadAdminHistoryFromFile();
  const key = getHistoryKeyForEvent(event);
  let list = selfChatHistoryBySender.get(key);
  if (!list) {
    list = [];
    selfChatHistoryBySender.set(key, list);
  }
  return list;
}

function getGeminiApiKey(): string {
  return String(process.env.API_GEMINI || process.env.GEMINI_API_KEY || '').trim();
}

function getCanonicalServiceKey(service: string): string {
  const clean = String(service || '').split('|')[0].trim().toLowerCase();
  if (clean.includes('viki')) return 'viki';
  if (clean.includes('kocowa')) return 'kocowa';
  if (clean.includes('iqiyi') || clean.includes('iqyi')) return 'iqiyi';
  if (clean.includes('wetv')) return 'wetv';
  if (clean.includes('dramabox')) return 'dramabox';
  if (clean.includes('youku')) return 'youku';
  return clean;
}

function normalizeSubscriptions(subs: any, defaultDuration = 1): string[] {
  let list: any[] = [];
  if (Array.isArray(subs)) list = subs;
  else if (typeof subs === 'string') {
    const cleaned = String(subs).replace(/^\{|\}$/g, '');
    if (!cleaned) list = [];
    else if (cleaned.includes(';')) list = cleaned.split(';');
    else if (cleaned.includes(',')) list = cleaned.split(',');
    else if (cleaned.includes('+')) list = cleaned.split('+');
    else list = [cleaned];
  }
  return list
    .map((s) => {
      const str = String(s || '').trim().replace(/^"|"$/g, '');
      if (!str) return '';
      const parts = str.split('|');
      return `${parts[0] || 'Desconhecido'}|${parts[1] || '1970-01-01T00:00:00.000Z'}|${parts[2] || '0'}|${(parts[3] && parts[3].trim()) || String(defaultDuration || 1)}|${parts[4] || ''}|${parts[5] || parts[1] || ''}`;
    })
    .filter((s) => s.length > 0 && s.toLowerCase() !== 'null' && !s.startsWith('|'));
}

function calculateExpiry(dateStr: string, months: number): Date {
  const date = new Date(dateStr);
  if (Number.isNaN(date.getTime())) return new Date();
  date.setDate(date.getDate() + (months || 1) * 30);
  return date;
}

function getDaysRemaining(expiryDate: Date): number {
  const now = new Date();
  const exp = new Date(expiryDate);
  exp.setHours(0, 0, 0, 0);
  now.setHours(0, 0, 0, 0);
  return Math.ceil((exp.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
}

function isSubscriptionActiveNow(startDate: string, duration: number, toleranceRaw?: string): boolean {
  const expiry = calculateExpiry(startDate, duration);
  if (getDaysRemaining(expiry) >= 0) return true;
  if (toleranceRaw) {
    const tol = new Date(toleranceRaw);
    if (!Number.isNaN(tol.getTime())) {
      tol.setHours(23, 59, 59, 999);
      return tol.getTime() >= Date.now();
    }
  }
  return false;
}

function getAssignedCredId(manualCreds: Record<string, string> | null | undefined, serviceName: string): string | null {
  if (!manualCreds || typeof manualCreds !== 'object' || !serviceName) return null;
  const clean = serviceName.split('|')[0].trim();
  const canonical = getCanonicalServiceKey(clean);
  if (manualCreds[clean]) return manualCreds[clean];
  if (manualCreds[canonical]) return manualCreds[canonical];
  for (const [key, credId] of Object.entries(manualCreds)) {
    if (!credId) continue;
    if (key.toLowerCase() === clean.toLowerCase() || getCanonicalServiceKey(key) === canonical) return credId;
  }
  return null;
}

function fmtBrl(val: number): string {
  return `R$ ${(Number(val) || 0).toFixed(2).replace('.', ',')}`;
}

function getBrasiliaDateKey(date: Date = new Date()): string {
  return new Date(date.getTime() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function isSelfChatEvent(event: IncomingWhatsAppMessageEvent): boolean {
  if (!event.jid || event.jid.endsWith('@g.us') || !event.phoneDigits) return false;
  if (!event.fromMe) {
    return isAuthorizedAdminPhone(event.phoneDigits);
  }
  if (isAuthorizedAdminPhone(event.phoneDigits)) {
    return true;
  }
  const myPhone = String(getWhatsAppStatus().userPhone || '').replace(/\D/g, '');
  if (!myPhone) return false;
  const myVariants = new Set(getPhoneDigitsVariants(myPhone));
  return getPhoneDigitsVariants(event.phoneDigits).some((v) => myVariants.has(v));
}

function loadLocalPersonalFinanceFallback(): PersonalFinanceStoreV1 {
  try {
    if (!fs.existsSync(PERSONAL_FINANCE_FILE)) return createEmptyPersonalFinanceStore();
    const raw = fs.readFileSync(PERSONAL_FINANCE_FILE, 'utf-8');
    return normalizePersonalFinanceStore(raw);
  } catch {
    return createEmptyPersonalFinanceStore();
  }
}

async function loadServerPersonalFinance(): Promise<PersonalFinanceStoreV1> {
  let baseStore = loadLocalPersonalFinanceFallback();
  try {
    const [{ data, error }, { data: credsData }] = await Promise.all([
      supabase
        .from('history_settings')
        .select('value')
        .eq('key', PERSONAL_FINANCE_SETTING_KEY)
        .maybeSingle(),
      supabase
        .from('credentials')
        .select('id,service,email,published_at,is_visible')
    ]);

    if (!error && data?.value) {
      baseStore = normalizePersonalFinanceStore(data.value);
    }

    if (Array.isArray(credsData)) {
      const synced = syncSystemExpensesIntoPersonalStore(baseStore, {
        credentials: credsData
      });
      if (synced.changed) {
        baseStore = synced.store;
        await saveServerPersonalFinance(baseStore);
      } else {
        try {
          const dir = path.dirname(PERSONAL_FINANCE_FILE);
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(PERSONAL_FINANCE_FILE, JSON.stringify(baseStore, null, 2), 'utf-8');
        } catch { }
      }
      return baseStore;
    }
  } catch { }
  return baseStore;
}

async function saveServerPersonalFinance(store: PersonalFinanceStoreV1): Promise<boolean> {
  const serialized = JSON.stringify(store);
  try {
    const dir = path.dirname(PERSONAL_FINANCE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${PERSONAL_FINANCE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf-8');
    fs.renameSync(tmp, PERSONAL_FINANCE_FILE);
  } catch { }
  try {
    const { error } = await supabase
      .from('history_settings')
      .upsert({ key: PERSONAL_FINANCE_SETTING_KEY, value: serialized }, { onConflict: 'key' });
    return !error;
  } catch {
    return false;
  }
}

function formatPersonalFinanceContextBlock(store: PersonalFinanceStoreV1): string {
  const summary = computePersonalFinanceSummary(store);
  const rulesText =
    store.learnedRules.length > 0
      ? store.learnedRules.map((r, i) => `${i + 1}. ${r}`).join('\n')
      : 'Nenhuma regra pessoal extra salva ainda.';
  const presumedList = summary.presumedExpenses.items
    .map((p) => `${p.category}: R$ ${p.presumedAmount.toFixed(2)} (restante R$ ${p.remainingPresumed.toFixed(2)})`)
    .join(' | ');
  return [
    `=== FINANÇA PESSOAL DO ORION (${summary.monthKey}) ===`,
    `Categorias disponíveis: ${store.categories.join(', ')}`,
    `Gastos presumidos mensais: ${presumedList || 'Nenhum'} (Total presumido: R$ ${summary.presumedExpenses.totalPresumed.toFixed(2)})`,
    `Resumo atual do mês (sem EuDorama): Gastos lançados R$ ${summary.expenses.total.toFixed(2)} (c/ presumido R$ ${summary.presumedExpenses.totalWithPresumed.toFixed(2)}) · Receitas externas R$ ${summary.incomes.total.toFixed(2)} · Balanço Pessoal R$ ${summary.personalNetBalance.toFixed(2)} (c/ presumido R$ ${summary.personalNetWithPresumed.toFixed(2)})`,
    `Regras e hábitos pessoais aprendidos:\n${rulesText}`
  ].join('\n');
}

function registerSentSelfText(clean: string, messageId?: string) {
  recentSentAiTexts.set(clean, Date.now());
  for (const [k, ts] of recentSentAiTexts.entries()) {
    if (Date.now() - ts > 60_000) recentSentAiTexts.delete(k);
  }
  if (messageId) {
    sentAiMsgIds.add(messageId);
    if (sentAiMsgIds.size > 300) {
      const first = sentAiMsgIds.values().next().value;
      if (first) sentAiMsgIds.delete(first);
    }
  }
}

async function replySelf(event: IncomingWhatsAppMessageEvent, text: string) {
  const clean = text.trim();
  registerSentSelfText(clean);

  const history = getSenderHistory(event);
  history.push({ role: 'assistant', text: clean, ts: Date.now() });
  while (history.length > 24) history.shift();
  saveAdminHistory();

  const res = await replyToGroupMessage(event.jid, clean);
  if (res.messageId) {
    registerSentSelfText(clean, res.messageId);
    console.log(`[Admin Self IA] 📤 Resposta enviada via JID ${event.jid} (msgId=${res.messageId})`);
    return;
  }
  if (!res.success) {
    console.warn(`[Admin Self IA] ⚠️ Falha ao responder via JID ${event.jid}: ${res.error || 'sem detalhes'}. Tentando fallback por telefone ${event.phoneDigits}...`);
  }
  if (!res.success && event.phoneDigits) {
    const fallback = await sendWhatsAppTextMessage(event.phoneDigits, clean);
    if (fallback.messageId) {
      registerSentSelfText(clean, fallback.messageId);
      console.log(`[Admin Self IA] 📤 Resposta enviada via fallback ${event.phoneDigits} (msgId=${fallback.messageId})`);
    } else if (!fallback.success) {
      console.error(`[Admin Self IA] ❌ Fallback também falhou para ${event.phoneDigits}: ${fallback.error || 'erro desconhecido'}`);
    }
  }
}

/**
 * Envia notificação automática para o próprio número do admin sempre que um pagamento for confirmado.
 */
export async function notifyAdminPaymentSplit(params: {
  clientName: string;
  phoneNumber: string;
  amount: number;
  isNewClient: boolean;
  isPromotional: boolean;
  recipientName?: string | null;
  durationMonths?: number;
  items: Array<{ serviceName: string; canonicalKey: string; expectedPrice: number }>;
}) {
  try {
    const status = getWhatsAppStatus();
    const myPhone = String(status.userPhone || '').replace(/\D/g, '');
    if (status.state !== 'connected' || !myPhone) return;

    const { clientName, phoneNumber, amount, isNewClient, isPromotional, recipientName, items } = params;
    const recipientLabel = recipientName
      ? /orion/i.test(recipientName)
        ? 'Orion Saimon'
        : recipientName
      : 'Não identificado no comprovante';
    const appNames = items.map((item) => `• *${item.serviceName}*`);

    const msg = [
      `💰 *Pagamento Confirmado!* (${isNewClient ? 'Cliente Novo' : 'Renovação'})`,
      `👤 *Cliente:* ${clientName || 'Sem nome'} (${phoneNumber})`,
      `💵 *Valor pago:* *${fmtBrl(amount)}* (100% Orion)`,
      `🏦 *Recebido por:* *${recipientLabel}*`,
      ...(isPromotional ? [`🏷️ *Tipo:* Promocional`] : []),
      ``,
      ...appNames
    ].join('\n');

    registerSentSelfText(msg);
    const sendRes = await sendWhatsAppTextMessage(myPhone, msg);
    if (sendRes.messageId) {
      registerSentSelfText(msg, sendRes.messageId);
    }
  } catch (err: any) {
    console.warn('[Admin Self IA] Falha ao notificar pagamento:', err?.message || err);
  }
}

/**
 * Envia notificação automática para Orion sempre que uma cliente etiquetada como "promoção"
 * ou "promoção cliente" enviar um comprovante de pagamento, aguardando definição dos apps.
 */
export async function notifyAdminPromoPaymentPending(approval: PendingPromoApproval) {
  try {
    const status = getWhatsAppStatus();
    const myPhone = String(status.userPhone || '').replace(/\D/g, '');
    if (status.state !== 'connected' || !myPhone) return;

    const appsBlock =
      approval.existingSubs.length > 0
        ? approval.existingSubs
            .map((s) => {
              const st =
                s.daysRemaining < 0
                  ? `vencido há ${Math.abs(s.daysRemaining)} dia(s)`
                  : s.daysRemaining === 0
                    ? 'vence hoje'
                    : `vence em ${s.expiryBr}`;
              return `• *${s.serviceName}* (${st})`;
            })
            .join('\n')
        : '• Nenhum app cadastrado ainda (conta nova)';

    const labelStr = approval.promoLabels.length > 0 ? approval.promoLabels.join(', ') : 'Promoção (histórico/bloqueio)';
    const recipientInfo = approval.recipientName
      ? /orion/i.test(approval.recipientName) && !/iohanna/i.test(approval.recipientName)
        ? 'Orion Saimon'
        : `${approval.recipientName}${approval.paidToWrongRecipient ? ' ⚠️ (outro recebedor)' : ''}`
      : 'Não identificado no comprovante';

    const msg = [
      `🏷️ *Pagamento de Cliente em Promoção — Aguardando sua definição* (#${approval.id})`,
      ``,
      `👤 *Cliente:* ${approval.clientName} (${approval.formattedPhone})`,
      `🏷️ *Etiqueta:* ${labelStr}`,
      `💵 *Valor pago:* *${fmtBrl(approval.amount)}*`,
      `🏦 *Recebido por:* ${recipientInfo}`,
      ``,
      `📱 *Apps atuais na conta:*`,
      appsBlock,
      ``,
      `👉 *Responda aqui* informando qual(is) app(s) devo *renovar ou acrescentar* na conta dela (ex.: "renova Viki e acrescenta WeTV" ou "renovar Viki por 3 meses"). Após sua resposta, eu atualizo a conta e envio uma única mensagem para a cliente com os apps, credenciais e agradecimento.`
    ].join('\n');

    registerSentSelfText(msg);
    const bizRes = await sendWhatsAppTextMessage(myPhone, msg);
    if (bizRes.messageId) registerSentSelfText(msg, bizRes.messageId);

    const isSamePhone = getPhoneDigitsVariants(myPhone).some((v) =>
      getPhoneDigitsVariants(ORION_NOTIFY_PHONE).includes(v)
    );
    if (!isSamePhone) {
      const orionRes = await sendWhatsAppTextMessage(ORION_NOTIFY_PHONE, msg);
      if (orionRes.messageId) registerSentSelfText(msg, orionRes.messageId);
    }
  } catch (err: any) {
    console.warn('[Admin Self IA] Falha ao notificar pagamento promocional:', err?.message || err);
  }
}

function loadSentCredAlerts(): Record<string, string> {
  try {
    if (!fs.existsSync(CRED_ALERTS_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(CRED_ALERTS_FILE, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveSentCredAlerts(map: Record<string, string>) {
  try {
    const dir = path.dirname(CRED_ALERTS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // Mantém apenas registros dos últimos 30 dias
    const cutoffMs = Date.now() - 30 * 86400_000;
    const pruned: Record<string, string> = {};
    for (const [k, iso] of Object.entries(map)) {
      const ts = new Date(iso).getTime();
      if (!Number.isNaN(ts) && ts >= cutoffMs) pruned[k] = iso;
    }
    const serialized = JSON.stringify(pruned);
    fs.writeFileSync(CRED_ALERTS_FILE, serialized, 'utf-8');
    void supabase
      .from('history_settings')
      .upsert({ key: SUPABASE_CRED_ALERTS_KEY, value: serialized }, { onConflict: 'key' })
      .then(() => { });
  } catch { }
}

async function syncSentCredAlertsFromSupabase(): Promise<Record<string, string>> {
  const local = loadSentCredAlerts();
  if (credAlertsSupabaseSynced) return local;
  credAlertsSupabaseSynced = true;
  try {
    const { data, error } = await supabase
      .from('history_settings')
      .select('value')
      .eq('key', SUPABASE_CRED_ALERTS_KEY)
      .maybeSingle();
    if (!error && data?.value) {
      const remote = JSON.parse(String(data.value));
      if (remote && typeof remote === 'object') {
        const merged = { ...remote, ...local };
        saveSentCredAlerts(merged);
        return merged;
      }
    }
  } catch { }
  return local;
}

/**
 * Verifica diariamente credenciais visíveis a <= 3 dias do vencimento (ou já vencidas)
 * e envia alerta no WhatsApp para o Orion e para o próprio Business.
 */
export async function runCredentialExpiryAlertCheck(force = false): Promise<number> {
  if (credAlertRunning) return 0;
  const status = getWhatsAppStatus();
  const myPhone = String(status.userPhone || '').replace(/\D/g, '');
  if (status.state !== 'connected' || !myPhone) return 0;

  const brasilia = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const brasiliaDay = brasilia.getUTCDay(); // 0 = Domingo
  const brasiliaHour = brasilia.getUTCHours();
  if (!force && (brasiliaDay === 0 || brasiliaHour < 15 || brasiliaHour >= 20)) return 0;

  credAlertRunning = true;
  try {
    const sentMap = await syncSentCredAlertsFromSupabase();
    const todayKey = getBrasiliaDateKey();

    const [{ data: credsData, error: credErr }, { data: clientsData }] = await Promise.all([
      supabase
        .from('credentials')
        .select('id,service,email,published_at,is_visible')
        .eq('is_visible', true),
      supabase
        .from('clients')
        .select('id,manual_credentials')
        .eq('deleted', false)
    ]);

    if (credErr || !Array.isArray(credsData)) return 0;
    const activeClients = Array.isArray(clientsData) ? clientsData : [];

    const expiringList: Array<{
      id: string;
      service: string;
      email: string;
      daysLeft: number;
      expiryBr: string;
      usedCount: number;
      alertKey: string;
    }> = [];

    for (const cred of credsData) {
      const email = String(cred.email || '').trim();
      if (!email || email.toLowerCase().includes('demo') || !cred.published_at) continue;

      const daysLeft = getAccountDaysRemaining(cred.published_at, cred.service);
      if (daysLeft > 3) continue;

      const alertKey = `${cred.id}::${todayKey}`;
      if (!force && sentMap[alertKey]) continue;

      const serviceName = CANONICAL_TO_NAME[getCanonicalServiceKey(cred.service)] || cred.service;
      let usedCount = 0;
      for (const cRow of activeClients) {
        if (getAssignedCredId(cRow.manual_credentials, serviceName) === cred.id) usedCount++;
      }

      const expDate = getAccountExpiryDate(cred.published_at, cred.service);
      expiringList.push({
        id: String(cred.id),
        service: serviceName,
        email,
        daysLeft,
        expiryBr: expDate.toLocaleDateString('pt-BR'),
        usedCount,
        alertKey
      });
    }

    if (expiringList.length === 0) return 0;

    expiringList.sort((a, b) => a.daysLeft - b.daysLeft);

    const lines = expiringList.map((item) => {
      const badge =
        item.daysLeft < 0
          ? `🔴 *VENCIDA há ${Math.abs(item.daysLeft)} dia(s)*`
          : item.daysLeft === 0
            ? `🟠 *Vence HOJE*`
            : `🟡 *Falta(m) ${item.daysLeft} dia(s)*`;
      return `• *${item.service}* — \`${item.email}\`\n   ${badge} (${item.expiryBr}) | ${item.usedCount} cliente(s) conectado(s)`;
    });

    const msg = [
      `⚠️ *Alerta de Vencimento de Credenciais* (${todayKey.split('-').reverse().join('/')})`,
      ``,
      `As seguintes contas estão a *3 dias ou menos* de vencer (ou já vencidas):`,
      ``,
      ...lines,
      ``,
      `_Se já renovou alguma delas, pode me responder aqui mesmo: "renove o ciclo de <email>"._`
    ].join('\n');

    // 1) Envia para o próprio Business
    registerSentSelfText(msg);
    const bizRes = await sendWhatsAppTextMessage(myPhone, msg);
    if (bizRes.messageId) registerSentSelfText(msg, bizRes.messageId);

    // 2) Envia para o WhatsApp pessoal do Orion (se diferente do Business)
    const isSamePhone = getPhoneDigitsVariants(myPhone).some((v) =>
      getPhoneDigitsVariants(ORION_NOTIFY_PHONE).includes(v)
    );
    if (!isSamePhone) {
      const orionRes = await sendWhatsAppTextMessage(ORION_NOTIFY_PHONE, msg);
      if (orionRes.messageId) registerSentSelfText(msg, orionRes.messageId);
      if (!orionRes.success) {
        console.warn(`[Admin Self IA] ⚠️ Falha ao enviar alerta de credencial para Orion (${ORION_NOTIFY_PHONE}): ${orionRes.error || 'erro'}`);
      }
    }

    const nowIso = new Date().toISOString();
    for (const item of expiringList) {
      sentMap[item.alertKey] = nowIso;
    }
    saveSentCredAlerts(sentMap);
    console.log(`[Admin Self IA] ⚠️ Alerta de vencimento enviado para Orion e Business (${expiringList.length} credencial/is).`);
    return expiringList.length;
  } catch (err: any) {
    console.warn('[Admin Self IA] Erro ao verificar vencimento de credenciais:', err?.message || err);
    return 0;
  } finally {
    credAlertRunning = false;
  }
}

async function replySelfChunked(event: IncomingWhatsAppMessageEvent, fullText: string) {
  const MAX_LEN = 3800;
  const clean = fullText.trim();
  if (clean.length <= MAX_LEN) {
    await replySelf(event, clean);
    return;
  }
  const blocks = clean.split('\n\n');
  let buffer = '';
  for (const b of blocks) {
    if (!buffer) {
      buffer = b;
    } else if (buffer.length + 2 + b.length <= MAX_LEN) {
      buffer += '\n\n' + b;
    } else {
      await replySelf(event, buffer);
      buffer = b;
    }
  }
  if (buffer) await replySelf(event, buffer);
}

function filterMonthlySubs(subs: string[], defaultDuration: number): string[] {
  return subs.filter((s) => (parseInt(s.split('|')[3] || String(defaultDuration || 1)) || 1) === 1);
}

function parseAdminTargetDate(rawDate: string | null | undefined, rawText: string): Date | null {
  const candidates = [String(rawDate || '').trim(), String(rawText || '').trim()].filter(Boolean);
  for (const src of candidates) {
    const isoMatch = src.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/);
    if (isoMatch) {
      const d = new Date(`${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}T12:00:00-03:00`);
      if (!Number.isNaN(d.getTime())) return d;
    }
    const slashMatch = src.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(20\d{2}|\d{2}))?\b/);
    if (slashMatch) {
      const day = parseInt(slashMatch[1], 10);
      const month = parseInt(slashMatch[2], 10);
      let year = new Date().getFullYear();
      if (slashMatch[3]) {
        year = slashMatch[3].length === 2 ? 2000 + parseInt(slashMatch[3], 10) : parseInt(slashMatch[3], 10);
      }
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        const d = new Date(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T12:00:00-03:00`);
        if (!Number.isNaN(d.getTime())) return d;
      }
    }
    const dashWithYear = src.match(/\b(\d{1,2})-(\d{1,2})-(20\d{2})\b/);
    if (dashWithYear) {
      const day = parseInt(dashWithYear[1], 10);
      const month = parseInt(dashWithYear[2], 10);
      const year = parseInt(dashWithYear[3], 10);
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        const d = new Date(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T12:00:00-03:00`);
        if (!Number.isNaN(d.getTime())) return d;
      }
    }
    const dayOnlyMatch = src.match(/\b(?:pro|para\s+o|no)\s+dia\s+(\d{1,2})\b(?!\s*[\/\-]\s*\d)/i);
    if (dayOnlyMatch) {
      const day = parseInt(dayOnlyMatch[1], 10);
      const nowSp = new Date(Date.now() - 3 * 3600_000);
      const year = nowSp.getUTCFullYear();
      const month = nowSp.getUTCMonth() + 1;
      if (day >= 1 && day <= 31) {
        const d = new Date(`${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}T12:00:00-03:00`);
        if (!Number.isNaN(d.getTime())) return d;
      }
    }
  }
  return null;
}

function parseDaysDeltaFromText(explicitDelta: number | null | undefined, rawText: string): number | null {
  if (typeof explicitDelta === 'number' && !Number.isNaN(explicitDelta) && explicitDelta !== 0) {
    return Math.trunc(explicitDelta);
  }
  const m = String(rawText || '').match(/([+-]?\d{1,4})\s*dias?\b/i);
  if (!m) return null;
  let val = parseInt(m[1], 10);
  if (!val || Number.isNaN(val)) return null;
  if (val > 0 && /\b(remov|tir|subtra|diminu|reduz|menos|descont)\w*/i.test(rawText) && !rawText.includes('+')) {
    val = -val;
  }
  return val;
}

async function cleanupChargeLabelsIfUpToDate(phoneNumber: string | null | undefined, subs: string[], defaultDuration: number) {
  if (!phoneNumber) return;
  const hasUnpaidDueOrSoon = subs.some((s) => {
    const p = s.split('|');
    const dur = parseInt(p[3] || String(defaultDuration || 1)) || 1;
    const tol = p[4] || '';
    if (tol) {
      const tolDate = new Date(tol);
      if (!Number.isNaN(tolDate.getTime())) {
        tolDate.setHours(23, 59, 59, 999);
        if (tolDate.getTime() >= Date.now()) return false;
      }
    }
    return getDaysRemaining(calculateExpiry(p[1] || '', dur)) <= 5;
  });

  if (!hasUnpaidDueOrSoon) {
    if (hasChatOrMessageLabel(phoneNumber, 'Cobrança')) {
      await removeChatLabelByName(phoneNumber, 'Cobrança');
    }
    if (hasChatOrMessageLabel(phoneNumber, 'Cobranças')) {
      await removeChatLabelByName(phoneNumber, 'Cobranças');
    }
  }
}

async function searchClients(params: { clientName?: string | null; phoneSuffix?: string | null }): Promise<any[]> {
  const suffixDigits = String(params.phoneSuffix || '').replace(/\D/g, '');
  const nameQuery = String(params.clientName || '').trim().toLowerCase();
  if (!suffixDigits && !nameQuery) return [];

  const { data, error } = await supabase
    .from('clients')
    .select('id,client_name,phone_number,subscriptions,duration_months,deleted,manual_credentials,game_progress,created_at,purchase_date')
    .order('deleted', { ascending: true });
  if (error || !Array.isArray(data)) return [];

  const matches = data.filter((row: any) => {
    const rowDigits = String(row.phone_number || '').replace(/\D/g, '');
    const rowName = String(row.client_name || '').trim().toLowerCase();

    if (suffixDigits && rowDigits.endsWith(suffixDigits)) {
      if (!nameQuery || rowName.includes(nameQuery)) return true;
      return !nameQuery;
    }
    if (nameQuery && rowName.includes(nameQuery)) {
      if (!suffixDigits) return true;
      return rowDigits.endsWith(suffixDigits);
    }
    return false;
  });

  const activeMatches = matches.filter((m) => !m.deleted);
  if (activeMatches.length >= 1) return activeMatches;
  return matches;
}

function formatBrazilianPhone(phoneDigits: string): string {
  const digits = String(phoneDigits || '').replace(/\D/g, '');
  const with55 = digits.startsWith('55')
    ? digits
    : digits.length === 10 || digits.length === 11
      ? `55${digits}`
      : digits;
  if (with55.startsWith('55') && with55.length === 12) {
    return `+55 ${with55.slice(2, 4)} ${with55.slice(4, 8)}-${with55.slice(8)}`;
  }
  if (with55.startsWith('55') && with55.length === 13) {
    return `+55 ${with55.slice(2, 4)} ${with55.slice(4, 9)}-${with55.slice(9)}`;
  }
  return with55 ? `+${with55}` : phoneDigits;
}

function formatClientDisplayName(rawName: string): string {
  const clean = String(rawName || '').replace(/\s+/g, ' ').trim();
  if (!clean || /^\+?\d[\d\s()-]+$/.test(clean)) return 'Cliente WhatsApp';
  return clean
    .split(' ')
    .slice(0, 4)
    .map((w) => (w.length > 2 ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase()))
    .join(' ');
}

async function findClientByExactPhoneDigits(phoneDigits: string): Promise<any | null> {
  const variants = new Set(getPhoneDigitsVariants(phoneDigits));
  if (variants.size === 0) return null;
  const { data, error } = await supabase
    .from('clients')
    .select('id,client_name,phone_number,subscriptions,duration_months,deleted,manual_credentials,game_progress,created_at,purchase_date')
    .order('deleted', { ascending: true });
  if (error || !Array.isArray(data)) return null;
  return (
    data.find((row: any) => {
      const rowDigits = String(row.phone_number || '').replace(/\D/g, '');
      return getPhoneDigitsVariants(rowDigits).some((v) => variants.has(v));
    }) || null
  );
}

type VerifiedSaleItem = {
  clientId: string;
  clientName: string;
  phoneNumber: string;
  canonicalApp: string;
  serviceName: string;
  duration: number;
  isNewClient: boolean;
  gross: number;
  orionGross: number;
  iohannaGross: number;
  dateKey: string;
};

function computeVerifiedSalesForRange(params: {
  startDateKey: string;
  endDateKey: string;
  allClients: any[];
  allCreds: any[];
  logs: any[];
  totalAccountCosts: number;
  orionMonthlyCosts: number;
  iohannaMonthlyCosts: number;
  onlyMonthly: boolean;
}) {
  const { startDateKey, endDateKey, allClients, allCreds, logs, onlyMonthly } = params;
  const todayKey = getBrasiliaDateKey();
  const isEndingToday = endDateKey >= todayKey;

  const activeClients = allClients.filter((c: any) => !c.deleted);
  const itemsByKey = new Map<string, VerifiedSaleItem>();

  const isClientCreatedInRange = (c: any): boolean => {
    const raw = c.created_at || c.purchase_date;
    if (!raw || Number.isNaN(new Date(raw).getTime())) return false;
    const k = getBrasiliaDateKey(new Date(raw));
    return k >= startDateKey && k <= endDateKey;
  };

  // 1) Assinaturas ativas em clients (startDate ou paidAt dentro do intervalo)
  for (const c of activeClients) {
    const rawSubs = normalizeSubscriptions(c.subscriptions || [], c.duration_months || 1);
    const subs = onlyMonthly ? filterMonthlySubs(rawSubs, c.duration_months || 1) : rawSubs;
    if (onlyMonthly && rawSubs.length > 0 && subs.length === 0) continue;

    for (const s of subs) {
      const p = s.split('|');
      const canonical = getCanonicalServiceKey(p[0]);
      const sName = CANONICAL_TO_NAME[canonical] || p[0];
      const dur = Math.max(1, parseInt(p[3] || String(c.duration_months || 1)) || 1);
      if (dur !== 1) continue; // Vendas/renovações mensais recorrentes (consistente entre Orion, Iohanna e Painel)

      const startKey = p[1] && !Number.isNaN(new Date(p[1]).getTime()) ? getBrasiliaDateKey(new Date(p[1])) : '';
      const paidKey = p[5] && !Number.isNaN(new Date(p[5]).getTime()) ? getBrasiliaDateKey(new Date(p[5])) : '';
      const inRangeStart = Boolean(startKey && startKey >= startDateKey && startKey <= endDateKey);
      const inRangePaid = Boolean(paidKey && paidKey >= startDateKey && paidKey <= endDateKey);
      if (!inRangeStart && !inRangePaid) continue;

      const exp = calculateExpiry(p[1], dur);
      const daysLeft = getDaysRemaining(exp);
      // Ignora edições manuais retroativas (ex: vencimento ajustado para daqui a 2 dias)
      if (isEndingToday && daysLeft < 15 && startKey !== endDateKey) continue;

      const price = getServicePrice(sName, 1);
      const promo3m = false;
      const split = getRevenueSplit(sName);
      void promo3m;
      const oGross = Number((price * split.orion).toFixed(2));
      const iGross = Number((price - oGross).toFixed(2));

      itemsByKey.set(`${c.id}::${canonical}`, {
        clientId: String(c.id),
        clientName: c.client_name || 'Sem nome',
        phoneNumber: c.phone_number || '',
        canonicalApp: canonical,
        serviceName: sName,
        duration: 1,
        isNewClient: isClientCreatedInRange(c),
        gross: price,
        orionGross: oGross,
        iohannaGross: iGross,
        dateKey: inRangePaid ? paidKey : startKey
      });
    }
  }

  // 2) Complementa com renovações antecipadas do history_logs (onde startDate ficou na data futura do ciclo),
  // validando contra o cadastro ativo para eliminar duplicatas e cancelamentos do mesmo dia!
  const findActiveClientFromLog = (det: string): any | null => {
    const phoneMatch = det.match(/\(([^)]*\d{4}[^)]*)\)/);
    if (phoneMatch) {
      const digits = phoneMatch[1].replace(/\D/g, '').slice(-8);
      if (digits.length >= 8) {
        const byPhone = activeClients.find((c: any) => String(c.phone_number || '').replace(/\D/g, '').endsWith(digits));
        if (byPhone) return byPhone;
      }
    }
    const nameMatch = det.match(/^Cliente\s+(.+?)\s+(?:renovou|adquiriu|cancelou)/i) || det.match(/^([^(]+?)\s*\(/);
    if (nameMatch) {
      const nm = nameMatch[1].trim().toLowerCase();
      const same = activeClients.filter((c: any) => String(c.client_name || '').trim().toLowerCase() === nm);
      if (same.length === 1) return same[0];
    }
    return null;
  };

  for (const log of logs) {
    if (!log?.created_at) continue;
    const logKey = getBrasiliaDateKey(new Date(log.created_at));
    if (logKey < startDateKey || logKey > endDateKey) continue;
    const act = String(log.action || '');
    if (!/Assinatura (Adicionada|Renovada)/i.test(act)) continue;
    const det = String(log.details || '');
    const c = findActiveClientFromLog(det);
    if (!c) continue;

    const rawSubs = normalizeSubscriptions(c.subscriptions || [], c.duration_months || 1);
    const subs = onlyMonthly ? filterMonthlySubs(rawSubs, c.duration_months || 1) : rawSubs;
    const appsInLog = ['viki', 'iqiyi', 'kocowa', 'wetv', 'dramabox', 'youku'].filter((a) => det.toLowerCase().includes(a));

    for (const canonical of appsInLog) {
      const activeSub = subs.find((s) => getCanonicalServiceKey(s.split('|')[0]) === canonical);
      if (!activeSub) continue; // Foi removido/cancelado logo depois
      const p = activeSub.split('|');
      const dur = Math.max(1, parseInt(p[3] || '1') || 1);
      if (dur !== 1) continue;
      const exp = calculateExpiry(p[1], dur);
      const daysLeft = getDaysRemaining(exp);
      if (isEndingToday && daysLeft < 15) continue; // Foi apenas ajuste retroativo de data, não renovação real

      const mapKey = `${c.id}::${canonical}`;
      if (itemsByKey.has(mapKey)) continue;

      const sName = CANONICAL_TO_NAME[canonical] || canonical;
      const price = getServicePrice(sName, 1);
      const promo3m = false;
      const split = getRevenueSplit(sName);
      void promo3m;
      const oGross = Number((price * split.orion).toFixed(2));
      const iGross = Number((price - oGross).toFixed(2));

      itemsByKey.set(mapKey, {
        clientId: String(c.id),
        clientName: c.client_name || 'Sem nome',
        phoneNumber: c.phone_number || '',
        canonicalApp: canonical,
        serviceName: sName,
        duration: 1,
        isNewClient: isClientCreatedInRange(c) || /Adicionada/i.test(act),
        gross: price,
        orionGross: oGross,
        iohannaGross: iGross,
        dateKey: logKey
      });
    }
  }

  const items = Array.from(itemsByKey.values());
  const uniqueClientIds = new Set(items.map((i) => i.clientId));
  const startMs = new Date(`${startDateKey}T00:00:00-03:00`).getTime();
  const endMs = new Date(`${endDateKey}T00:00:00-03:00`).getTime();
  const numDays = Math.max(1, Math.round((endMs - startMs) / 86400_000) + 1);

  const totalGross = Number(items.reduce((acc, i) => acc + i.gross, 0).toFixed(2));
  const orionGross = Number(items.reduce((acc, i) => acc + i.orionGross, 0).toFixed(2));
  const iohannaGross = Number(items.reduce((acc, i) => acc + i.iohannaGross, 0).toFixed(2));

  // Custo real: contabiliza somente as contas que realmente necessitaram de atualização no período
  const rangeStartDate = new Date(`${startDateKey}T12:00:00-03:00`);
  const rangeEndDate = new Date(`${endDateKey}T12:00:00-03:00`);
  const realExpenses = computeRealAccountExpensesForPeriod(allCreds, rangeStartDate, rangeEndDate);
  const periodCost = realExpenses.totalCost;
  const orionCost = realExpenses.orionCost;
  const iohannaCost = 0;

  const totalNet = Number((totalGross - periodCost).toFixed(2));
  const orionNet = Number((orionGross - orionCost).toFixed(2));
  const iohannaNet = Number((iohannaGross - iohannaCost).toFixed(2));

  const appCounts: Record<string, number> = {};
  for (const it of items) {
    appCounts[it.serviceName] = (appCounts[it.serviceName] || 0) + 1;
  }

  // Novos clientes cadastrados no período
  const newClientsInRange = activeClients.filter((c: any) => {
    if (onlyMonthly) {
      const raw = normalizeSubscriptions(c.subscriptions || [], c.duration_months || 1);
      if (raw.length > 0 && filterMonthlySubs(raw, c.duration_months || 1).length === 0) return false;
    }
    return isClientCreatedInRange(c);
  });

  return {
    numDays,
    salesCount: items.length,
    uniqueClientsCount: uniqueClientIds.size,
    newClientsCount: newClientsInRange.length,
    newClientsList: newClientsInRange,
    appCounts,
    items,
    totalGross,
    orionGross,
    iohannaGross,
    periodCost,
    orionCost,
    iohannaCost,
    renewedAccountsCount: realExpenses.occurrences.length,
    renewedAccounts: realExpenses.occurrences.map((o) => ({
      service: o.service,
      email: o.email,
      dueBr: o.expiryDate.toLocaleDateString('pt-BR'),
      cost: o.cost
    })),
    totalNet,
    orionNet,
    iohannaNet
  };
}

async function buildLiveFinanceSnapshot(onlyMonthly = false) {
  const [{ data: clientsData }, { data: credsData }, { data: historyData }] = await Promise.all([
    supabase
      .from('clients')
      .select('id,client_name,phone_number,subscriptions,duration_months,deleted,purchase_date,created_at,manual_credentials,game_progress'),
    supabase
      .from('credentials')
      .select('id,service,email,password,published_at,is_visible'),
    supabase
      .from('history_logs')
      .select('action,details,created_at')
      .gte('created_at', new Date(Date.now() - 60 * 86400_000).toISOString())
      .order('created_at', { ascending: false })
      .limit(200)
  ]);

  const allClients = Array.isArray(clientsData) ? clientsData : [];
  const allCreds = (Array.isArray(credsData) ? credsData : []).filter(
    (c: any) => c.is_visible && !String(c.email || '').toLowerCase().includes('demo')
  );
  const logs = Array.isArray(historyData) ? historyData : [];

  const todayKey = getBrasiliaDateKey();
  const sevenDaysAgoMs = Date.now() - 7 * 86400_000;
  const thirtyDaysAgoMs = Date.now() - 30 * 86400_000;

  let grossRevenue = 0;
  let pendingRevenue = 0;
  let orionRevenue = 0;
  let iohannaRevenue = 0;
  let activeSubCount = 0;
  const byApp: Record<string, { count: number; revenue: number }> = {};

  let soldTodayCount = 0;
  let soldTodayGross = 0;
  let soldTodayOrion = 0;
  let soldTodayIohanna = 0;
  let newClientsToday = 0;
  const newClientsTodayNames: string[] = [];
  let newClients7d = 0;
  let newClients30d = 0;

  const autoTrashedToday: string[] = [];
  const autoTrashed7d: string[] = [];
  let autoTrashed30dCount = 0;

  type ReceivableItem = {
    daysLeft: number;
    expiryStr: string;
    clientName: string;
    phoneNumber: string;
    serviceName: string;
    gross: number;
    orion: number;
    iohanna: number;
  };
  const upcomingItems: ReceivableItem[] = [];

  const isPromo3mSub = (progress: any, serviceName: string, duration: number, expiry: Date): boolean => {
    const promoRaw = progress?._promo_3m_plan;
    if (!promoRaw || duration !== 1) return false;
    const s = serviceName.toLowerCase();
    if (!s.includes('viki') && !s.includes('kocowa') && !s.includes('wetv')) return false;
    const startedAt = new Date(promoRaw.startedAt || promoRaw.started_at || 0);
    if (Number.isNaN(startedAt.getTime())) return false;
    const diffDays = Math.round((expiry.getTime() - startedAt.getTime()) / 86400_000);
    return diffDays >= 0 && diffDays <= 75;
  };

  for (const client of allClients) {
    const rawSubs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
    const subs = onlyMonthly ? filterMonthlySubs(rawSubs, client.duration_months || 1) : rawSubs;
    if (onlyMonthly && rawSubs.length > 0 && subs.length === 0) {
      continue; // Oculta clientes exclusivamente não mensais para a Iohanna
    }

    if (client.deleted) {
      const progress = client.game_progress || {};
      const deletedAtStr = progress._deleted_at;
      if (deletedAtStr && !progress._manual_deleted) {
        const delDate = new Date(deletedAtStr);
        if (!Number.isNaN(delDate.getTime())) {
          const delKey = getBrasiliaDateKey(delDate);
          if (delKey === todayKey) autoTrashedToday.push(`${client.client_name || 'Sem nome'} (${client.phone_number})`);
          if (delDate.getTime() >= sevenDaysAgoMs) autoTrashed7d.push(`${client.client_name || 'Sem nome'} (${client.phone_number})`);
          if (delDate.getTime() >= thirtyDaysAgoMs) autoTrashed30dCount++;
        }
      }
      continue;
    }

    let earliestStartMs = Infinity;
    for (const s of subs) {
      const p = s.split('|');
      const sName = CANONICAL_TO_NAME[getCanonicalServiceKey(p[0])] || p[0];
      const startDate = p[1] || client.purchase_date || client.created_at;
      const duration = Math.max(1, parseInt(p[3] || String(client.duration_months || 1)) || 1);

      const startMs = new Date(startDate).getTime();
      const price = getServicePrice(sName, 1);
      const expiry = calculateExpiry(startDate, duration);
      const daysLeft = getDaysRemaining(expiry);
      const split = getRevenueSplit(sName);

      if (!Number.isNaN(startMs) && startMs < earliestStartMs) {
        earliestStartMs = startMs;
      }

      // Faturamento Mensal Recorrente 100% igual ao Painel Admin (apenas assinaturas mensais duration === 1)
      if (duration === 1) {
        if (!byApp[sName]) byApp[sName] = { count: 0, revenue: 0 };
        if (daysLeft >= 0) {
          grossRevenue += price;
          activeSubCount++;
          byApp[sName].count++;
          byApp[sName].revenue += price;
          orionRevenue += price * split.orion;
          iohannaRevenue += price * split.iohanna;
        } else {
          pendingRevenue += price;
        }

        if (daysLeft >= -5 && daysLeft <= 30) {
          const oVal = Number((price * split.orion).toFixed(2));
          const iVal = Number((price - oVal).toFixed(2));
          upcomingItems.push({
            daysLeft,
            expiryStr: expiry.toLocaleDateString('pt-BR'),
            clientName: client.client_name || 'Sem nome',
            phoneNumber: client.phone_number || '',
            serviceName: sName,
            gross: price,
            orion: oVal,
            iohanna: iVal
          });
        }
      }
    }

    const createdMs = client.created_at ? new Date(client.created_at).getTime() : NaN;
    const purchaseMs = client.purchase_date ? new Date(client.purchase_date).getTime() : NaN;
    const clientOriginMs = !Number.isNaN(createdMs)
      ? createdMs
      : !Number.isNaN(purchaseMs)
        ? purchaseMs
        : earliestStartMs;

    if (Number.isFinite(clientOriginMs) && clientOriginMs < Infinity) {
      if (getBrasiliaDateKey(new Date(clientOriginMs)) === todayKey) {
        newClientsToday++;
        if (newClientsTodayNames.length < 10) {
          newClientsTodayNames.push(`${client.client_name || 'Sem nome'} (${client.phone_number})`);
        }
      }
      if (clientOriginMs >= sevenDaysAgoMs) newClients7d++;
      if (clientOriginMs >= thirtyDaysAgoMs) newClients30d++;
    }
  }

  upcomingItems.sort((a, b) => a.daysLeft - b.daysLeft);

  const sumWindow = (minDay: number, maxDay: number) => {
    const filtered = upcomingItems.filter((i) => i.daysLeft >= minDay && i.daysLeft <= maxDay);
    return {
      count: filtered.length,
      gross: Number(filtered.reduce((acc, i) => acc + i.gross, 0).toFixed(2)),
      orion: Number(filtered.reduce((acc, i) => acc + i.orion, 0).toFixed(2)),
      iohanna: Number(filtered.reduce((acc, i) => acc + i.iohanna, 0).toFixed(2)),
      items: filtered
    };
  };

  let totalAccountCosts = 0;
  let orionCosts = 0;
  let iohannaCosts = 0;
  for (const cred of allCreds) {
    const mCost = getAccountMonthlyCost(cred.service);
    if (mCost > 0) {
      totalAccountCosts += mCost;
      const split = getCostSplit(cred.service);
      orionCosts += mCost * split.orion;
      iohannaCosts += mCost * split.iohanna;
    }
  }

  const todaySales = computeVerifiedSalesForRange({
    startDateKey: todayKey,
    endDateKey: todayKey,
    allClients,
    allCreds,
    logs,
    totalAccountCosts,
    orionMonthlyCosts: orionCosts,
    iohannaMonthlyCosts: iohannaCosts,
    onlyMonthly
  });

  soldTodayCount = todaySales.salesCount;
  soldTodayGross = todaySales.totalGross;
  soldTodayOrion = todaySales.orionGross;
  soldTodayIohanna = todaySales.iohannaGross;

  const netProfitNoAds = Number((grossRevenue - totalAccountCosts).toFixed(2));
  const orionProfitNoAds = Number((orionRevenue - orionCosts).toFixed(2));
  const iohannaProfitNoAds = Number((iohannaRevenue - iohannaCosts).toFixed(2));
  const avgTicket = activeSubCount > 0 ? grossRevenue / activeSubCount : 19.9;
  const netGrowth30d = newClients30d - autoTrashed30dCount;
  const monthlyGrowthRevenue = netGrowth30d * avgTicket;

  return {
    activeClientsCount: allClients.filter((c) => !c.deleted).length,
    trashedClientsCount: allClients.filter((c) => c.deleted).length,
    activeSubCount,
    grossRevenue: Number(grossRevenue.toFixed(2)),
    pendingRevenue: Number(pendingRevenue.toFixed(2)),
    totalAccountCosts: Number(totalAccountCosts.toFixed(2)),
    netProfitNoAds,
    orionRevenue: Number(orionRevenue.toFixed(2)),
    orionCosts: Number(orionCosts.toFixed(2)),
    orionProfitNoAds,
    iohannaRevenue: Number(iohannaRevenue.toFixed(2)),
    iohannaCosts: Number(iohannaCosts.toFixed(2)),
    iohannaProfitNoAds,
    byApp,
    todaySales,
    soldTodayCount,
    soldTodayGross,
    soldTodayOrion,
    soldTodayIohanna,
    newClientsToday,
    newClientsTodayNames,
    newClients7d,
    newClients30d,
    autoTrashedToday,
    autoTrashed7d,
    autoTrashed30dCount,
    avgTicket,
    netGrowth30d,
    proj1Month: netProfitNoAds + monthlyGrowthRevenue,
    proj3Months: netProfitNoAds + monthlyGrowthRevenue * 3,
    proj6Months: netProfitNoAds + monthlyGrowthRevenue * 6,
    recToday: sumWindow(0, 0),
    rec7d: sumWindow(0, 7),
    rec15d: sumWindow(0, 15),
    rec30d: sumWindow(0, 30),
    recOverdue: sumWindow(-5, -1),
    sumWindow,
    allClients,
    allCreds,
    logs
  };
}

function parseRequestedDateKey(question: string): { dateKey: string; label: string } | null {
  const q = question.toLowerCase();
  const todaySp = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const currentYear = todaySp.getUTCFullYear();

  const fullMatch = q.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/);
  if (fullMatch) {
    const dd = fullMatch[1].padStart(2, '0');
    const mm = fullMatch[2].padStart(2, '0');
    const yyyy = fullMatch[3].length === 2 ? `20${fullMatch[3]}` : fullMatch[3];
    return { dateKey: `${yyyy}-${mm}-${dd}`, label: `${dd}/${mm}/${yyyy}` };
  }

  const shortMatch = q.match(/\b(\d{1,2})\/(\d{1,2})\b/);
  if (shortMatch) {
    const dd = shortMatch[1].padStart(2, '0');
    const mm = shortMatch[2].padStart(2, '0');
    return { dateKey: `${currentYear}-${mm}-${dd}`, label: `${dd}/${mm}/${currentYear}` };
  }

  if (/\banteontem\b/.test(q)) {
    const d = new Date(Date.now() - 2 * 86400_000);
    const key = getBrasiliaDateKey(d);
    return { dateKey: key, label: `${key.slice(8, 10)}/${key.slice(5, 7)}/${key.slice(0, 4)} (anteontem)` };
  }
  if (/\bontem\b/.test(q)) {
    const d = new Date(Date.now() - 86400_000);
    const key = getBrasiliaDateKey(d);
    return { dateKey: key, label: `${key.slice(8, 10)}/${key.slice(5, 7)}/${key.slice(0, 4)} (ontem)` };
  }
  if (/\bhoje\b/.test(q)) {
    const key = getBrasiliaDateKey();
    return { dateKey: key, label: `${key.slice(8, 10)}/${key.slice(5, 7)}/${key.slice(0, 4)} (hoje)` };
  }

  return null;
}

async function getPaymentsSummaryForDate(targetDateKey: string, allClients: any[], recentLogs: any[], onlyMonthly: boolean = false) {
  let logsToUse = recentLogs;
  const targetMs = new Date(`${targetDateKey}T12:00:00-03:00`).getTime();
  if (!Number.isNaN(targetMs) && Date.now() - targetMs > 58 * 86400_000) {
    const startUtc = new Date(`${targetDateKey}T00:00:00-03:00`).toISOString();
    const endUtc = new Date(`${targetDateKey}T23:59:59-03:00`).toISOString();
    const { data } = await supabase
      .from('history_logs')
      .select('action,details,created_at')
      .gte('created_at', startUtc)
      .lte('created_at', endUtc);
    if (Array.isArray(data)) logsToUse = data;
  }

  const payersByClient = new Map<string, { name: string; phone: string; apps: Set<string>; estGross: number; estOrion: number }>();
  const appCounts: Record<string, number> = {};

  for (const client of allClients) {
    const rawSubs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
    const subs = onlyMonthly ? filterMonthlySubs(rawSubs, client.duration_months || 1) : rawSubs;
    if (onlyMonthly && rawSubs.length > 0 && subs.length === 0) {
      continue; // Oculta clientes exclusivamente não mensais para a Iohanna
    }
    for (const s of subs) {
      const p = s.split('|');
      const sName = CANONICAL_TO_NAME[getCanonicalServiceKey(p[0])] || p[0];
      const startDate = p[1] || '';
      const paidAt = p[5] || '';

      const startMatch = startDate && !Number.isNaN(new Date(startDate).getTime()) && getBrasiliaDateKey(new Date(startDate)) === targetDateKey;
      const paidAtMatch = paidAt && !Number.isNaN(new Date(paidAt).getTime()) && getBrasiliaDateKey(new Date(paidAt)) === targetDateKey;

      if (startMatch || paidAtMatch) {
        const key = String(client.id || client.phone_number);
        const existing = payersByClient.get(key) || {
          name: client.client_name || 'Sem nome',
          phone: client.phone_number || '',
          apps: new Set<string>(),
          estGross: 0,
          estOrion: 0
        };
        if (!existing.apps.has(sName)) {
          existing.apps.add(sName);
          const price = getServicePrice(sName, 1);
          const split = getRevenueSplit(sName);
          existing.estGross += price;
          existing.estOrion += Number((price * split.orion).toFixed(2));
          appCounts[sName] = (appCounts[sName] || 0) + 1;
        }
        payersByClient.set(key, existing);
      }
    }
  }

  const matchingLogs: string[] = [];
  for (const log of logsToUse) {
    if (!log?.created_at) continue;
    if (getBrasiliaDateKey(new Date(log.created_at)) !== targetDateKey) continue;
    const act = String(log.action || '');
    if (/assinatura|renov|pagamento|adicionad/i.test(act)) {
      matchingLogs.push(`[${act}] ${String(log.details || '').slice(0, 140)}`);
    }
  }

  const payersList = Array.from(payersByClient.values());
  const totalGross = Number(payersList.reduce((acc, p) => acc + p.estGross, 0).toFixed(2));
  const totalOrion = Number(payersList.reduce((acc, p) => acc + p.estOrion, 0).toFixed(2));

  return {
    uniquePayersCount: payersList.length,
    totalAppsCount: Object.values(appCounts).reduce((a, b) => a + b, 0),
    appCounts,
    totalGross,
    totalOrion,
    payersPreview: payersList.slice(0, 25).map((p) => `${p.name} (${p.phone}): ${Array.from(p.apps).join(', ')}`),
    matchingLogs: matchingLogs.slice(0, 20)
  };
}

function parseRequestedDateRange(question: string): { startDateKey: string; endDateKey: string; label: string } | null {
  const q = question.toLowerCase();
  const todayKey = getBrasiliaDateKey();
  const todaySp = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const currentYear = todaySp.getUTCFullYear();
  const currentMonth = String(todaySp.getUTCMonth() + 1).padStart(2, '0');

  // "do dia 3 pra cá", "desde o dia 03", "a partir do dia 5"
  const sinceDayMatch = q.match(/\b(?:do\s+dia|desde\s+(?:o\s+)?dia|a\s+partir\s+do\s+dia)\s+(\d{1,2})(?:\/(\d{1,2})(?:\/(\d{2,4}))?)?/i);
  if (sinceDayMatch) {
    const dd = sinceDayMatch[1].padStart(2, '0');
    const mm = sinceDayMatch[2] ? sinceDayMatch[2].padStart(2, '0') : currentMonth;
    const yyyy = sinceDayMatch[3] ? (sinceDayMatch[3].length === 2 ? `20${sinceDayMatch[3]}` : sinceDayMatch[3]) : String(currentYear);
    const startKey = `${yyyy}-${mm}-${dd}`;
    return {
      startDateKey: startKey,
      endDateKey: todayKey,
      label: `${dd}/${mm}/${yyyy} até hoje (${todayKey.slice(8, 10)}/${todayKey.slice(5, 7)})`
    };
  }

  // "últimos X dias"
  const lastDaysMatch = q.match(/\b[uú]ltimos?\s+(\d{1,2})\s*dias?\b/i);
  if (lastDaysMatch) {
    const days = Math.min(60, Math.max(1, parseInt(lastDaysMatch[1], 10)));
    const startD = new Date(Date.now() - (days - 1) * 86400_000);
    const startKey = getBrasiliaDateKey(startD);
    return {
      startDateKey: startKey,
      endDateKey: todayKey,
      label: `Últimos ${days} dias (${startKey.slice(8, 10)}/${startKey.slice(5, 7)} a ${todayKey.slice(8, 10)}/${todayKey.slice(5, 7)})`
    };
  }

  const single = parseRequestedDateKey(question);
  if (single) {
    return { startDateKey: single.dateKey, endDateKey: single.dateKey, label: single.label };
  }
  return null;
}

type AdminToolCtx = {
  event: IncomingWhatsAppMessageEvent;
  speakerName: 'Orion';
  onlyMonthly: boolean;
};

function serializeClientSummary(client: any, credsById: Map<string, any>, onlyMonthly: boolean) {
  const rawSubs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  const subs = onlyMonthly ? filterMonthlySubs(rawSubs, client.duration_months || 1) : rawSubs;
  const gp = (client.game_progress || {}) as Record<string, any>;
  const manual = (client.manual_credentials || {}) as Record<string, string>;

  const parsedSubs = subs.map((raw) => {
    const p = raw.split('|');
    const canonical = getCanonicalServiceKey(p[0]);
    const serviceName = CANONICAL_TO_NAME[canonical] || p[0];
    const startIso = p[1] || '';
    const dur = Math.max(1, parseInt(p[3] || String(client.duration_months || 1)) || 1);
    const exp = calculateExpiry(startIso, dur);
    const daysLeft = getDaysRemaining(exp);
    const tol = p[4] || '';
    const paidAt = p[5] || '';
    const assignedCredId = getAssignedCredId(manual, serviceName);
    const cred = assignedCredId ? credsById.get(assignedCredId) : null;
    return {
      appKey: canonical,
      serviceName,
      durationMonths: dur,
      startDateBr: !Number.isNaN(new Date(startIso).getTime()) ? new Date(startIso).toLocaleDateString('pt-BR') : null,
      expiryDateBr: exp.toLocaleDateString('pt-BR'),
      expiryIso: getBrasiliaDateKey(exp),
      daysRemaining: daysLeft,
      status: daysLeft > 0 ? `faltam ${daysLeft}d` : daysLeft === 0 ? 'vence HOJE' : `vencida há ${Math.abs(daysLeft)}d`,
      toleranceBr: tol && !Number.isNaN(new Date(tol).getTime()) ? new Date(tol).toLocaleDateString('pt-BR') : null,
      paidAtBr: paidAt && !Number.isNaN(new Date(paidAt).getTime()) ? new Date(paidAt).toLocaleDateString('pt-BR') : null,
      credentialEmail: cred?.email || null,
      credentialPassword: cred?.password || null
    };
  });

  return {
    id: client.id,
    name: client.client_name || 'Sem nome',
    phone: client.phone_number || '',
    deleted: Boolean(client.deleted),
    observation: gp._observation ? String(gp._observation) : null,
    deletedAtBr:
      client.deleted && gp._deleted_at && !Number.isNaN(new Date(gp._deleted_at).getTime())
        ? new Date(gp._deleted_at).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
        : null,
    deleteMode: client.deleted ? (gp._manual_deleted ? 'manual' : 'automatico') : null,
    expiredAtBr:
      gp._expired_at && !Number.isNaN(new Date(gp._expired_at).getTime())
        ? new Date(gp._expired_at).toLocaleDateString('pt-BR')
        : null,
    labels: client.phone_number ? getChatLabelsForContact(client.phone_number) : [],
    subscriptions: parsedSubs
  };
}

async function resolveClientForTool(params: {
  clientId?: string | null;
  clientName?: string | null;
  phoneNumber?: string | null;
  phoneSuffix?: string | null;
  onlyMonthly: boolean;
}): Promise<{ ok: true; client: any } | { ok: false; error: string; message: string; choices?: any[] }> {
  let client: any = null;

  if (params.clientId && String(params.clientId).trim()) {
    const { data } = await supabase
      .from('clients')
      .select('id,client_name,phone_number,subscriptions,duration_months,deleted,manual_credentials,game_progress,created_at,purchase_date')
      .eq('id', String(params.clientId).trim())
      .maybeSingle();
    if (data) client = data;
  }

  const fullDigits = String(params.phoneNumber || '').replace(/\D/g, '');
  if (!client && fullDigits.length >= 8) {
    client = await findClientByExactPhoneDigits(fullDigits);
  }

  if (!client) {
    const effectiveSuffix = params.phoneSuffix || (fullDigits.length >= 4 ? fullDigits.slice(-4) : null);
    if (!params.clientName && !effectiveSuffix) {
      return {
        ok: false,
        error: 'MISSING_IDENTIFIER',
        message: 'Falta informar o clientId, nome, telefone ou últimos 4 dígitos da cliente.'
      };
    }
    const matches = await searchClients({ clientName: params.clientName, phoneSuffix: effectiveSuffix });
    if (matches.length === 0) {
      return {
        ok: false,
        error: 'CLIENT_NOT_FOUND',
        message: `Nenhuma cliente encontrada para "${params.clientName || effectiveSuffix}".`
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        error: 'MULTIPLE_CLIENTS',
        message: `Encontrei ${matches.length} clientes parecidas. Peça para o admin escolher uma da lista.`,
        choices: matches.slice(0, 8).map((c, idx) => ({
          index: idx + 1,
          id: c.id,
          name: c.client_name || 'Sem nome',
          phone: c.phone_number,
          deleted: Boolean(c.deleted)
        }))
      };
    }
    client = matches[0];
  }

  if (params.onlyMonthly) {
    const rawSubs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
    if (rawSubs.length > 0 && filterMonthlySubs(rawSubs, client.duration_months || 1).length === 0) {
      return {
        ok: false,
        error: 'FORBIDDEN_NON_MONTHLY',
        message: 'Iohanna não tem permissão para consultar ou alterar contas não mensais/anuais.'
      };
    }
  }

  return { ok: true, client };
}

function buildAdminToolDeclarations(speakerName: 'Orion'): GeminiFunctionDeclaration[] {
  const appsEnum = ['viki', 'iqiyi', 'wetv', 'kocowa', 'dramabox', 'youku'];
  const baseTools: GeminiFunctionDeclaration[] = [
    {
      name: 'search_clients',
      description: 'Busca clientes ativos ou na lixeira por nome, telefone, final de número ou filtro de vencimento/novos cadastros.',
      parameters: {
        type: 'OBJECT',
        properties: {
          clientName: { type: 'STRING', description: 'Nome ou parte do nome da cliente.' },
          phoneNumber: { type: 'STRING', description: 'Telefone completo ou parcial.' },
          phoneSuffix: { type: 'STRING', description: 'Últimos 4 dígitos do WhatsApp.' },
          filter: {
            type: 'STRING',
            enum: ['all_active', 'trash', 'expiring_today', 'expiring_soon_7d', 'expired_recently', 'new_today'],
            description: 'Filtro opcional de listagem quando não buscar um nome específico.'
          },
          limit: { type: 'INTEGER', description: 'Máximo de resultados (padrão 25).' }
        }
      }
    },
    {
      name: 'get_client_details',
      description: 'Obtém ficha completa de UMA cliente (apps, vencimentos, lixeira, histórico history_logs, etiquetas e credenciais e-mail/senha).',
      parameters: {
        type: 'OBJECT',
        properties: {
          clientId: { type: 'STRING' },
          clientName: { type: 'STRING' },
          phoneNumber: { type: 'STRING' },
          phoneSuffix: { type: 'STRING' }
        }
      }
    },
    {
      name: 'create_client',
      description: 'Cria uma nova cliente no Supabase (com ou sem aplicativos ativados juntos).',
      parameters: {
        type: 'OBJECT',
        properties: {
          clientName: { type: 'STRING' },
          phoneNumber: { type: 'STRING', description: 'Número com DDD (obrigatório para cadastro novo).' },
          apps: { type: 'ARRAY', items: { type: 'STRING', enum: appsEnum } },
          durationMonths: { type: 'INTEGER', description: 'Duração em meses (padrão 1).' }
        },
        required: ['phoneNumber']
      }
    },
    {
      name: 'update_subscription_date',
      description: 'Define EXATAMENTE a data de vencimento OU a data de compra/início de um app (ou de todos os apps da cliente com apps=[]). NUNCA use add_or_renew_apps quando o admin especificar uma data!',
      parameters: {
        type: 'OBJECT',
        properties: {
          clientId: { type: 'STRING' },
          clientName: { type: 'STRING' },
          phoneNumber: { type: 'STRING' },
          phoneSuffix: { type: 'STRING' },
          apps: {
            type: 'ARRAY',
            items: { type: 'STRING', enum: appsEnum },
            description: 'Lista de apps a alterar. Deixe vazio [] para alterar todos os apps que a cliente já possui.'
          },
          dateType: { type: 'STRING', enum: ['expiry', 'purchase'], description: 'Se a data informada é de vencimento ("expiry") ou de compra ("purchase").' },
          targetDate: { type: 'STRING', description: 'Data desejada em DD/MM/AAAA ou AAAA-MM-DD.' }
        },
        required: ['dateType', 'targetDate']
      }
    },
    {
      name: 'adjust_subscription_days',
      description: 'Adiciona (+N) ou remove (-N) dias específicos do vencimento de um ou mais apps (ou de todos os apps com apps=[]).',
      parameters: {
        type: 'OBJECT',
        properties: {
          clientId: { type: 'STRING' },
          clientName: { type: 'STRING' },
          phoneNumber: { type: 'STRING' },
          phoneSuffix: { type: 'STRING' },
          apps: {
            type: 'ARRAY',
            items: { type: 'STRING', enum: appsEnum },
            description: 'Deixe vazio [] para ajustar todos os apps da cliente.'
          },
          daysDelta: { type: 'INTEGER', description: 'Número inteiro de dias a somar (positivo) ou remover (negativo).' }
        },
        required: ['daysDelta']
      }
    },
    {
      name: 'add_or_renew_apps',
      description: 'Adiciona novos apps ou renova (+30*meses dias) apps existentes de uma cliente. NÃO use quando for data específica ou ajuste de dias.',
      parameters: {
        type: 'OBJECT',
        properties: {
          clientId: { type: 'STRING' },
          clientName: { type: 'STRING' },
          phoneNumber: { type: 'STRING' },
          phoneSuffix: { type: 'STRING' },
          apps: { type: 'ARRAY', items: { type: 'STRING', enum: appsEnum } },
          mode: { type: 'STRING', enum: ['add', 'renew'] },
          durationMonths: { type: 'INTEGER' }
        },
        required: ['apps', 'mode']
      }
    },
    {
      name: 'remove_apps',
      description: 'Remove aplicativo(s) específico(s) da assinatura de uma cliente.',
      parameters: {
        type: 'OBJECT',
        properties: {
          clientId: { type: 'STRING' },
          clientName: { type: 'STRING' },
          phoneNumber: { type: 'STRING' },
          phoneSuffix: { type: 'STRING' },
          apps: { type: 'ARRAY', items: { type: 'STRING', enum: appsEnum } }
        },
        required: ['apps']
      }
    },
    {
      name: 'update_client_profile',
      description: 'Edita dados do perfil da cliente: renomear, mudar telefone, definir/remover data de tolerância, mudar duração em meses, editar/limpar observação, restaurar da lixeira ou trocar/vincular credencial.',
      parameters: {
        type: 'OBJECT',
        properties: {
          clientId: { type: 'STRING' },
          clientName: { type: 'STRING' },
          phoneNumber: { type: 'STRING' },
          phoneSuffix: { type: 'STRING' },
          apps: { type: 'ARRAY', items: { type: 'STRING', enum: appsEnum } },
          newClientName: { type: 'STRING' },
          newPhoneNumber: { type: 'STRING' },
          toleranceDate: { type: 'STRING', description: 'Data de tolerância DD/MM/AAAA ou AAAA-MM-DD.' },
          clearTolerance: { type: 'BOOLEAN' },
          newDurationMonths: { type: 'INTEGER' },
          observationText: { type: 'STRING' },
          clearObservation: { type: 'BOOLEAN' },
          restoreFromTrash: { type: 'BOOLEAN' },
          swapCredential: { type: 'BOOLEAN', description: 'Se true, troca para outra credencial visível com menos clientes.' },
          targetCredentialEmail: { type: 'STRING', description: 'E-mail específico de credencial para vincular à cliente.' }
        }
      }
    },
    {
      name: 'move_to_trash',
      description: 'Move uma cliente manualmente para a lixeira no Supabase.',
      parameters: {
        type: 'OBJECT',
        properties: {
          clientId: { type: 'STRING' },
          clientName: { type: 'STRING' },
          phoneNumber: { type: 'STRING' },
          phoneSuffix: { type: 'STRING' }
        }
      }
    },
    {
      name: 'undo_last_change',
      description: 'Reverte/desfaz no banco Supabase a última alteração feita em cliente (usando snapshot salvo em disco).',
      parameters: {
        type: 'OBJECT',
        properties: {
          clientName: { type: 'STRING' },
          phoneNumber: { type: 'STRING' },
          phoneSuffix: { type: 'STRING' }
        }
      }
    },
    {
      name: 'get_app_credential',
      description: 'Busca uma credencial disponível do pool do sistema para um app específico (aleatória, com menos clientes conectados ou lista completa).',
      parameters: {
        type: 'OBJECT',
        properties: {
          app: { type: 'STRING', enum: appsEnum },
          selectionMode: { type: 'STRING', enum: ['least_used', 'random', 'list_all'] }
        },
        required: ['app']
      }
    },
    {
      name: 'send_to_client',
      description: 'Envia credenciais (em mensagens separadas fáceis de copiar e colar, lendo o contexto da conversa para não repetir saudações) OU uma mensagem personalizada diretamente no WhatsApp de uma cliente/número. Se for mandar custom_message, chame read_whatsapp_chat antes para adaptar o tom ao contexto da conversa.',
      parameters: {
        type: 'OBJECT',
        properties: {
          clientId: { type: 'STRING' },
          clientName: { type: 'STRING' },
          phoneNumber: { type: 'STRING' },
          phoneSuffix: { type: 'STRING' },
          apps: { type: 'ARRAY', items: { type: 'STRING', enum: appsEnum } },
          sendMode: { type: 'STRING', enum: ['credentials', 'custom_message'] },
          customMessage: { type: 'STRING' },
          targetCredentialEmail: { type: 'STRING' }
        },
        required: ['sendMode']
      }
    },
    {
      name: 'connect_tv',
      description: 'Inicia a conexão automática da TV (Viki ou iQIYI) de uma cliente com código de TV.',
      parameters: {
        type: 'OBJECT',
        properties: {
          clientId: { type: 'STRING' },
          clientName: { type: 'STRING' },
          phoneNumber: { type: 'STRING' },
          phoneSuffix: { type: 'STRING' },
          app: { type: 'STRING', enum: ['viki', 'iqiyi'] },
          tvCode: { type: 'STRING' },
          tvModel: { type: 'STRING', enum: ['samsung', 'lg', 'android'] }
        },
        required: ['app', 'tvCode']
      }
    },
    {
      name: 'get_finance_report',
      description: 'Calcula e retorna dados financeiros oficiais e exatos: faturamento mensal atual, vendas/renovações de hoje/ontem/data ou período, e valores a receber nos próximos X dias (100% Orion).',
      parameters: {
        type: 'OBJECT',
        properties: {
          mode: { type: 'STRING', enum: ['monthly', 'date_or_range', 'receivables', 'commission'] },
          dateOrRange: { type: 'STRING', description: 'Ex: "hoje", "ontem", "05/12", "do dia 3 pra cá", "últimos 7 dias".' },
          receivablesDays: { type: 'INTEGER', description: 'Dias à frente para a receber (0 a 30).' },
          includeClientList: { type: 'BOOLEAN', description: 'Se true, retorna a lista de clientes/apps que compõem o cálculo.' },
          apps: { type: 'ARRAY', items: { type: 'STRING', enum: appsEnum } },
          isPromotional: { type: 'BOOLEAN' },
          splitPrimary: { type: 'NUMBER' },
          splitSecondary: { type: 'NUMBER' }
        },
        required: ['mode']
      }
    },
    {
      name: 'read_whatsapp_chat',
      description: 'Lê o histórico de conversa do WhatsApp Business de um contato/cliente (incluindo áudios transcritos e imagens), etiquetas e status no banco.',
      parameters: {
        type: 'OBJECT',
        properties: {
          clientName: { type: 'STRING' },
          phoneNumber: { type: 'STRING' },
          phoneSuffix: { type: 'STRING' }
        }
      }
    },
    {
      name: 'manage_chat_label',
      description: 'Aplica ou remove uma etiqueta do WhatsApp Business (ACOMPANHAR, Cobrança, Atenção, Promoção, etc.) em uma cliente ou número.',
      parameters: {
        type: 'OBJECT',
        properties: {
          clientId: { type: 'STRING' },
          clientName: { type: 'STRING' },
          phoneNumber: { type: 'STRING' },
          phoneSuffix: { type: 'STRING' },
          labelName: { type: 'STRING' },
          labelAction: { type: 'STRING', enum: ['add', 'remove'] }
        },
        required: ['labelName', 'labelAction']
      }
    },
    {
      name: 'acompanhar_review',
      description: 'Analisa contatos com determinada etiqueta (padrão ACOMPANHAR) ou conversas sem resposta, gerando relatório contextual e rascunhos para aprovação.',
      parameters: {
        type: 'OBJECT',
        properties: {
          labelName: { type: 'STRING' },
          onlyUnanswered: { type: 'BOOLEAN' },
          customInstruction: { type: 'STRING' }
        }
      }
    },
    {
      name: 'acompanhar_send',
      description: 'Dispara as mensagens aprovadas do plano pendente de ACOMPANHAR gerado por acompanhar_review.',
      parameters: {
        type: 'OBJECT',
        properties: {
          includeIndices: { type: 'ARRAY', items: { type: 'INTEGER' } },
          excludeIndices: { type: 'ARRAY', items: { type: 'INTEGER' } }
        }
      }
    },
    {
      name: 'resolve_promo_payment_approval',
      description: 'Conclui um pagamento pendente de cliente etiquetada como "promoção" ou "promoção cliente" após Orion definir qual(is) app(s) renovar ou acrescentar, atualizando no sistema e enviando UMA única mensagem à cliente com os apps, credenciais e agradecimento.',
      parameters: {
        type: 'OBJECT',
        properties: {
          approvalId: { type: 'INTEGER' },
          clientName: { type: 'STRING' },
          phoneNumber: { type: 'STRING' },
          phoneSuffix: { type: 'STRING' },
          apps: { type: 'ARRAY', items: { type: 'STRING', enum: appsEnum } },
          durationMonths: { type: 'INTEGER' }
        },
        required: ['apps']
      }
    },
    {
      name: 'get_system_status',
      description: 'Consulta status ao vivo do WhatsApp, agendador automático, logs de cobrança, leads pendentes, consumo EC2/Gemini e credenciais vencendo em <= 5 dias.',
      parameters: {
        type: 'OBJECT',
        properties: {
          includeExpiringCreds: { type: 'BOOLEAN' },
          includeLeadsPreview: { type: 'BOOLEAN' },
          includeRecentChats: { type: 'BOOLEAN' }
        }
      }
    }
  ];

  if (speakerName === 'Orion') {
    baseTools.push(
      {
        name: 'manage_system_credential',
        description: 'Gerencia contas/credenciais globais do sistema (criar, alterar senha, ocultar/exibir, renovar ciclo de validade em published_at ou excluir). Exclusivo Orion.',
        parameters: {
          type: 'OBJECT',
          properties: {
            credentialMode: { type: 'STRING', enum: ['update_password', 'create', 'toggle_visibility', 'renew_cycle', 'delete'] },
            app: { type: 'STRING', enum: appsEnum },
            credentialEmail: { type: 'STRING' },
            newPassword: { type: 'STRING' },
            isVisible: { type: 'BOOLEAN' },
            targetDate: { type: 'STRING' }
          },
          required: ['credentialMode', 'credentialEmail']
        }
      },
      {
        name: 'update_scheduler_config',
        description: 'Altera configurações do agendador automático (pausar/ativar cobranças, reativação, promoção cliente, limites diários e preços). Exclusivo Orion.',
        parameters: {
          type: 'OBJECT',
          properties: {
            enabled: { type: 'BOOLEAN' },
            enableReminder: { type: 'BOOLEAN' },
            enableDue: { type: 'BOOLEAN' },
            enableFollowup: { type: 'BOOLEAN' },
            enableReactivation: { type: 'BOOLEAN' },
            reactivationDailyLimit: { type: 'INTEGER' },
            reactivationStep2Price: { type: 'NUMBER' },
            reactivationStep3Price: { type: 'NUMBER' },
            enableClientPromo: { type: 'BOOLEAN' },
            clientPromoDailyLimit: { type: 'INTEGER' },
            clientPromoDiscountPercent: { type: 'NUMBER' }
          }
        }
      },
      {
        name: 'manage_admin_learnings',
        description: 'Adiciona, lista ou remove regras e aprendizados permanentes ensinados pelo Orion.',
        parameters: {
          type: 'OBJECT',
          properties: {
            mode: { type: 'STRING', enum: ['add', 'list', 'remove'] },
            text: { type: 'STRING', description: 'Regra curta e clara para salvar ou termo/índice para remover.' }
          },
          required: ['mode']
        }
      },
      {
        name: 'get_personal_finance',
        description: 'Consulta a Finança Pessoal do Orion (gastos catalogados por categoria, receitas de fora do sistema como freelances, fixos e não fixos, datas de pagamento/recebimento, pendentes/atrasados e saldo consolidado com a EuDorama).',
        parameters: {
          type: 'OBJECT',
          properties: {
            month: { type: 'STRING', description: 'Mês no formato YYYY-MM (opcional; padrão mês atual).' },
            filter: {
              type: 'STRING',
              enum: ['all', 'expenses', 'incomes', 'pending', 'paid', 'fixed', 'variable', 'overdue', 'upcoming_7d']
            },
            category: { type: 'STRING', description: 'Filtrar por categoria específica (ex: Moradia, Freelance).' },
            search: { type: 'STRING', description: 'Buscar por palavra na descrição ou observação.' }
          }
        }
      },
      {
        name: 'manage_personal_finance',
        description: 'Adiciona, edita, marca como pago/recebido ou pendente, exclui lançamentos da Finança Pessoal (gastos pessoais fixos/não fixos e receitas externas como freelances), gerencia categorias e salva aprendizados/regras pessoais.',
        parameters: {
          type: 'OBJECT',
          properties: {
            action: {
              type: 'STRING',
              enum: ['add', 'update', 'mark_paid', 'mark_pending', 'delete', 'add_category', 'remove_category', 'set_presumed_expense', 'learn_rule', 'remove_rule']
            },
            entryId: { type: 'STRING', description: 'ID exato do lançamento (opcional se informar searchTitle).' },
            searchTitle: { type: 'STRING', description: 'Nome/título do gasto ou receita para localizar ao editar, excluir ou marcar pagamento.' },
            entryType: { type: 'STRING', enum: ['expense', 'income'], description: 'expense = gasto pessoal; income = receita externa (freelance, extra).' },
            title: { type: 'STRING', description: 'Descrição do gasto ou receita.' },
            amount: { type: 'NUMBER', description: 'Valor em reais (ex: 150.00).' },
            category: { type: 'STRING', description: 'Categoria do catálogo (se não existir, será criada automaticamente).' },
            isFixed: { type: 'BOOLEAN', description: 'true para gasto/receita fixa todo mês; false para avulso/variável.' },
            dueDate: { type: 'STRING', description: 'Data para pagar ou receber: YYYY-MM-DD, DD/MM, DD/MM/YYYY, "dia 10", "hoje" ou "amanhã".' },
            status: { type: 'STRING', enum: ['pending', 'paid'], description: 'pending = a pagar/receber; paid = pago/recebido.' },
            month: { type: 'STRING', description: 'Mês YYYY-MM para marcar item fixo como pago/pendente (padrão mês atual).' },
            notes: { type: 'STRING', description: 'Observação adicional opcional.' },
            ruleText: { type: 'STRING', description: 'Regra ou hábito pessoal para aprender (learn_rule) ou termo/número para remover (remove_rule).' }
          },
          required: ['action']
        }
      }
    );
  }

  return baseTools;
}

async function executeAdminToolCall(
  toolName: string,
  rawArgs: Record<string, any>,
  ctx: AdminToolCtx
): Promise<Record<string, any>> {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const { event, speakerName, onlyMonthly } = ctx;

  if (onlyMonthly && Number(args.durationMonths || args.newDurationMonths || 1) > 1) {
    return {
      ok: false,
      error: 'FORBIDDEN_NON_MONTHLY',
      message: 'Iohanna não tem permissão para criar ou gerenciar contas não mensais/anuais.'
    };
  }

  switch (toolName) {
    case 'search_clients': {
      const [{ data: clientsData }, { data: credsData }] = await Promise.all([
        supabase
          .from('clients')
          .select('id,client_name,phone_number,subscriptions,duration_months,deleted,manual_credentials,game_progress,created_at,purchase_date')
          .order('deleted', { ascending: true }),
        supabase.from('credentials').select('id,service,email,password,is_visible')
      ]);
      const allClients = Array.isArray(clientsData) ? clientsData : [];
      const credsById = new Map<string, any>();
      for (const c of Array.isArray(credsData) ? credsData : []) credsById.set(String(c.id), c);

      let matched = allClients;
      if (onlyMonthly) {
        matched = matched.filter((c: any) => {
          const raw = normalizeSubscriptions(c.subscriptions || [], c.duration_months || 1);
          return raw.length === 0 || filterMonthlySubs(raw, c.duration_months || 1).length > 0;
        });
      }

      const nameQ = String(args.clientName || '').trim().toLowerCase();
      const fullPhone = String(args.phoneNumber || '').replace(/\D/g, '');
      const sfx = String(args.phoneSuffix || '').replace(/\D/g, '');
      const filter = String(args.filter || '').trim();
      const todayKey = getBrasiliaDateKey();

      if (fullPhone.length >= 8) {
        const variants = new Set(getPhoneDigitsVariants(fullPhone));
        matched = matched.filter((c: any) =>
          getPhoneDigitsVariants(String(c.phone_number || '').replace(/\D/g, '')).some((v) => variants.has(v))
        );
      } else if (nameQ || sfx) {
        matched = matched.filter((c: any) => {
          const d = String(c.phone_number || '').replace(/\D/g, '');
          const n = String(c.client_name || '').trim().toLowerCase();
          if (sfx && !d.endsWith(sfx)) return false;
          if (nameQ && !n.includes(nameQ)) return false;
          return true;
        });
      } else if (filter === 'trash') {
        matched = matched.filter((c: any) => c.deleted);
      } else if (filter === 'all_active') {
        matched = matched.filter((c: any) => !c.deleted);
      } else if (filter === 'new_today') {
        matched = matched.filter(
          (c: any) => !c.deleted && c.created_at && getBrasiliaDateKey(new Date(c.created_at)) === todayKey
        );
      } else if (filter === 'expiring_today' || filter === 'expiring_soon_7d' || filter === 'expired_recently') {
        matched = matched.filter((c: any) => {
          if (c.deleted) return false;
          const raw = normalizeSubscriptions(c.subscriptions || [], c.duration_months || 1);
          const subs = onlyMonthly ? filterMonthlySubs(raw, c.duration_months || 1) : raw;
          return subs.some((s) => {
            const p = s.split('|');
            const dur = Math.max(1, parseInt(p[3] || String(c.duration_months || 1)) || 1);
            const dLeft = getDaysRemaining(calculateExpiry(p[1], dur));
            if (filter === 'expiring_today') return dLeft === 0;
            if (filter === 'expiring_soon_7d') return dLeft >= 0 && dLeft <= 7;
            return dLeft < 0 && dLeft >= -7;
          });
        });
      }

      const limit = Math.min(50, Math.max(1, Number(args.limit || 25)));
      return {
        ok: true,
        totalMatched: matched.length,
        clients: matched.slice(0, limit).map((c) => serializeClientSummary(c, credsById, onlyMonthly))
      };
    }

    case 'get_client_details': {
      const resolved = await resolveClientForTool({
        clientId: args.clientId,
        clientName: args.clientName,
        phoneNumber: args.phoneNumber,
        phoneSuffix: args.phoneSuffix,
        onlyMonthly
      });
      if (!resolved.ok) return resolved;

      const [{ data: credsData }, { data: logsData }] = await Promise.all([
        supabase.from('credentials').select('id,service,email,password,is_visible'),
        supabase.from('history_logs').select('action,details,created_at').order('created_at', { ascending: false }).limit(120)
      ]);
      const credsById = new Map<string, any>();
      for (const c of Array.isArray(credsData) ? credsData : []) credsById.set(String(c.id), c);

      const summary = serializeClientSummary(resolved.client, credsById, onlyMonthly);
      const clientNameLow = summary.name.toLowerCase();
      const phoneLast4 = summary.phone.replace(/\D/g, '').slice(-4);
      const recentLogs = (Array.isArray(logsData) ? logsData : [])
        .filter((l: any) => {
          const det = String(l.details || '').toLowerCase();
          return (clientNameLow.length >= 3 && det.includes(clientNameLow)) || (phoneLast4.length === 4 && det.includes(phoneLast4));
        })
        .slice(0, 6)
        .map((l: any) => `${new Date(l.created_at).toLocaleDateString('pt-BR')} [${l.action}]: ${String(l.details || '').slice(0, 120)}`);

      return { ok: true, client: summary, recentLogs };
    }

    case 'create_client': {
      const rawPhone = String(args.phoneNumber || '').replace(/\D/g, '');
      if (rawPhone.length < 8) {
        return { ok: false, error: 'INVALID_PHONE', message: 'Informe um número de WhatsApp válido com DDD.' };
      }
      const existing = await findClientByExactPhoneDigits(rawPhone);
      if (existing) {
        return {
          ok: false,
          error: 'ALREADY_EXISTS',
          message: `Já existe cadastro com este número: ${existing.client_name || 'Sem nome'} (${existing.phone_number}). Use add_or_renew_apps com o id="${existing.id}" se quiser ativar apps nele.`
        };
      }
      const formattedPhone = formatBrazilianPhone(rawPhone);
      const displayName = formatClientDisplayName(String(args.clientName || ''));
      const months = Math.max(1, Number(args.durationMonths || 1));

      const { data: created, error } = await supabase
        .from('clients')
        .insert({
          client_name: displayName,
          phone_number: formattedPhone,
          subscriptions: [],
          duration_months: months,
          deleted: false,
          manual_credentials: {},
          game_progress: {}
        })
        .select('id,client_name,phone_number,subscriptions,duration_months,deleted,manual_credentials,game_progress')
        .single();

      if (error || !created) {
        return { ok: false, error: 'DB_ERROR', message: error?.message || 'Erro ao criar perfil' };
      }

      const apps: string[] = Array.isArray(args.apps) ? args.apps : [];
      if (apps.length > 0) {
        const addRes = await executeAdminToolCall(
          'add_or_renew_apps',
          { clientId: created.id, apps, mode: 'add', durationMonths: months },
          ctx
        );
        return { ok: true, createdNewProfile: true, clientId: created.id, phone: created.phone_number, appsResult: addRes };
      }

      return { ok: true, createdNewProfile: true, clientId: created.id, name: created.client_name, phone: created.phone_number };
    }

    case 'update_subscription_date': {
      const resolved = await resolveClientForTool({
        clientId: args.clientId,
        clientName: args.clientName,
        phoneNumber: args.phoneNumber,
        phoneSuffix: args.phoneSuffix,
        onlyMonthly
      });
      if (!resolved.ok) return resolved;

      const client = resolved.client;
      const targetDate = parseAdminTargetDate(args.targetDate, String(args.targetDate || ''));
      if (!targetDate) {
        return { ok: false, error: 'INVALID_DATE', message: 'Data inválida. Informe DD/MM/AAAA.' };
      }

      const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
      if (subs.length === 0) {
        return { ok: false, error: 'NO_SUBSCRIPTIONS', message: `${client.client_name || client.phone_number} não possui assinaturas.` };
      }

      const appsArr: string[] = Array.isArray(args.apps) ? args.apps : [];
      const filterKeys = appsArr.length > 0 ? new Set(appsArr.map((a) => getCanonicalServiceKey(a))) : null;
      const dateType = args.dateType === 'purchase' ? 'purchase' : 'expiry';
      const updatedApps: any[] = [];

      for (let i = 0; i < subs.length; i++) {
        const parts = subs[i].split('|');
        const canonical = getCanonicalServiceKey(parts[0]);
        if (filterKeys && !filterKeys.has(canonical)) continue;
        const duration = Math.max(1, parseInt(parts[3] || String(client.duration_months || 1)) || 1);
        if (onlyMonthly && duration > 1) continue;

        const newStart = new Date(targetDate);
        if (dateType === 'expiry') {
          newStart.setDate(newStart.getDate() - duration * 30);
        }
        const newStartIso = newStart.toISOString();
        const resultingExpiry = calculateExpiry(newStartIso, duration);
        subs[i] = `${parts[0]}|${newStartIso}|${parts[2] || '0'}|${duration}|${parts[4] || ''}|${newStartIso}`;
        updatedApps.push({
          service: CANONICAL_TO_NAME[canonical] || parts[0],
          durationMonths: duration,
          newStartDateBr: newStart.toLocaleDateString('pt-BR'),
          newExpiryDateBr: resultingExpiry.toLocaleDateString('pt-BR'),
          daysRemaining: getDaysRemaining(resultingExpiry)
        });
      }

      if (updatedApps.length === 0) {
        return {
          ok: false,
          error: 'APP_NOT_FOUND',
          message: `App não encontrado na conta de ${client.client_name || client.phone_number}. Apps atuais: ${subs.map((s) => s.split('|')[0]).join(', ')}`
        };
      }

      recordClientUndoSnapshot(client, `Alteração de data (${targetDate.toLocaleDateString('pt-BR')})`);
      const progress = { ...(client.game_progress || {}) };
      const hasAnyActive = subs.some((s) => {
        const p = s.split('|');
        return isSubscriptionActiveNow(p[1], parseInt(p[3] || String(client.duration_months || 1)) || 1, p[4]);
      });
      if (hasAnyActive) {
        delete progress._manual_deleted;
        delete progress._deleted_at;
      }

      const { error } = await supabase
        .from('clients')
        .update({
          subscriptions: subs,
          deleted: hasAnyActive ? false : client.deleted,
          game_progress: progress
        })
        .eq('id', client.id);

      if (error) return { ok: false, error: 'DB_ERROR', message: error.message };
      await cleanupChargeLabelsIfUpToDate(client.phone_number, subs, client.duration_months || 1);
      return { ok: true, clientName: client.client_name, phone: client.phone_number, updatedApps };
    }

    case 'adjust_subscription_days': {
      const resolved = await resolveClientForTool({
        clientId: args.clientId,
        clientName: args.clientName,
        phoneNumber: args.phoneNumber,
        phoneSuffix: args.phoneSuffix,
        onlyMonthly
      });
      if (!resolved.ok) return resolved;

      const client = resolved.client;
      const delta = parseDaysDeltaFromText(typeof args.daysDelta === 'number' ? args.daysDelta : null, '');
      if (!delta) {
        return { ok: false, error: 'INVALID_DAYS', message: 'daysDelta deve ser inteiro diferente de zero.' };
      }

      const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
      if (subs.length === 0) {
        return { ok: false, error: 'NO_SUBSCRIPTIONS', message: `${client.client_name || client.phone_number} não possui assinaturas.` };
      }

      const appsArr: string[] = Array.isArray(args.apps) ? args.apps : [];
      const filterKeys = appsArr.length > 0 ? new Set(appsArr.map((a) => getCanonicalServiceKey(a))) : null;
      const updatedApps: any[] = [];

      for (let i = 0; i < subs.length; i++) {
        const parts = subs[i].split('|');
        const canonical = getCanonicalServiceKey(parts[0]);
        if (filterKeys && !filterKeys.has(canonical)) continue;
        const duration = Math.max(1, parseInt(parts[3] || String(client.duration_months || 1)) || 1);
        if (onlyMonthly && duration > 1) continue;

        const baseStart = Number.isNaN(new Date(parts[1]).getTime()) ? new Date() : new Date(parts[1]);
        const oldExpiry = calculateExpiry(baseStart.toISOString(), duration);
        const newStart = new Date(baseStart);
        newStart.setDate(newStart.getDate() + delta);
        const newStartIso = newStart.toISOString();
        const newExpiry = calculateExpiry(newStartIso, duration);

        subs[i] = `${parts[0]}|${newStartIso}|${parts[2] || '0'}|${duration}|${parts[4] || ''}|${parts[5] || newStartIso}`;
        updatedApps.push({
          service: CANONICAL_TO_NAME[canonical] || parts[0],
          daysDelta: delta,
          oldExpiryDateBr: oldExpiry.toLocaleDateString('pt-BR'),
          newExpiryDateBr: newExpiry.toLocaleDateString('pt-BR'),
          daysRemaining: getDaysRemaining(newExpiry)
        });
      }

      if (updatedApps.length === 0) {
        return {
          ok: false,
          error: 'APP_NOT_FOUND',
          message: `App não encontrado. Apps atuais: ${subs.map((s) => s.split('|')[0]).join(', ')}`
        };
      }

      recordClientUndoSnapshot(client, `Ajuste de ${delta > 0 ? `+${delta}` : delta} dia(s)`);
      const progress = { ...(client.game_progress || {}) };
      const hasAnyActive = subs.some((s) => {
        const p = s.split('|');
        return isSubscriptionActiveNow(p[1], parseInt(p[3] || String(client.duration_months || 1)) || 1, p[4]);
      });
      if (hasAnyActive) {
        delete progress._manual_deleted;
        delete progress._deleted_at;
      }

      const { error } = await supabase
        .from('clients')
        .update({
          subscriptions: subs,
          deleted: hasAnyActive ? false : client.deleted,
          game_progress: progress
        })
        .eq('id', client.id);

      if (error) return { ok: false, error: 'DB_ERROR', message: error.message };
      await cleanupChargeLabelsIfUpToDate(client.phone_number, subs, client.duration_months || 1);
      return { ok: true, clientName: client.client_name, phone: client.phone_number, updatedApps };
    }

    case 'add_or_renew_apps': {
      const resolved = await resolveClientForTool({
        clientId: args.clientId,
        clientName: args.clientName,
        phoneNumber: args.phoneNumber,
        phoneSuffix: args.phoneSuffix,
        onlyMonthly
      });
      if (!resolved.ok) return resolved;

      const client = resolved.client;
      const apps: string[] = Array.isArray(args.apps) ? args.apps : [];
      if (apps.length === 0) {
        return { ok: false, error: 'MISSING_APPS', message: 'Informe ao menos um aplicativo.' };
      }
      const mode: 'add' | 'renew' = args.mode === 'renew' ? 'renew' : 'add';
      const months = Math.max(1, Number(args.durationMonths || 1));

      const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
      const nextManual: Record<string, string> = { ...(client.manual_credentials || {}) };
      const progress = { ...(client.game_progress || {}) };
      delete progress._manual_deleted;
      delete progress._deleted_at;

      const [{ data: credsData }, { data: allClientsData }] = await Promise.all([
        supabase.from('credentials').select('id,service,email,password,published_at,is_visible').eq('is_visible', true),
        supabase.from('clients').select('id,deleted,manual_credentials').eq('deleted', false)
      ]);
      const allCreds = (credsData || []).filter((c: any) => !String(c.email || '').toLowerCase().includes('demo'));
      const activeClients = Array.isArray(allClientsData) ? allClientsData : [];

      const now = new Date();
      const nowIso = now.toISOString();
      const results: any[] = [];

      for (const appKey of apps) {
        const canonical = getCanonicalServiceKey(appKey);
        const serviceName = CANONICAL_TO_NAME[canonical] || appKey;
        const existingIdx = subs.findIndex((s) => getCanonicalServiceKey(s.split('|')[0]) === canonical);
        let newExpiry: Date;
        let actionVerb = 'Adicionado';

        if (existingIdx >= 0 && mode === 'renew') {
          const parts = subs[existingIdx].split('|');
          const curExpiry = calculateExpiry(parts[1], parseInt(parts[3] || '1') || 1);
          const daysSince = -getDaysRemaining(curExpiry);
          const nextStart = daysSince > 15 ? now : curExpiry;
          const nextIso = nextStart.toISOString();
          subs[existingIdx] = `${parts[0]}|${nextIso}|0|${months}||${nowIso}`;
          newExpiry = calculateExpiry(nextIso, months);
          actionVerb = 'Renovado';
        } else if (existingIdx >= 0 && mode === 'add') {
          const parts = subs[existingIdx].split('|');
          const curExpiry = calculateExpiry(parts[1], parseInt(parts[3] || '1') || 1);
          if (getDaysRemaining(curExpiry) >= 0) {
            newExpiry = curExpiry;
            actionVerb = 'Já estava ativo';
          } else {
            subs[existingIdx] = `${parts[0]}|${nowIso}|0|${months}||${nowIso}`;
            newExpiry = calculateExpiry(nowIso, months);
            actionVerb = 'Reativado';
          }
        } else {
          subs.push(`${serviceName}|${nowIso}|0|${months}||${nowIso}`);
          newExpiry = calculateExpiry(nowIso, months);
        }

        const serviceCreds = allCreds.filter((c: any) => getCanonicalServiceKey(c.service) === canonical);
        const existingCredId = getAssignedCredId(nextManual, serviceName);
        let chosenCred = existingCredId ? serviceCreds.find((c: any) => c.id === existingCredId) : null;

        if (!chosenCred && serviceCreds.length > 0) {
          const counts = new Map<string, number>();
          serviceCreds.forEach((c: any) => counts.set(c.id, 0));
          for (const cRow of activeClients) {
            const cid = getAssignedCredId(cRow.manual_credentials, serviceName);
            if (cid && counts.has(cid)) counts.set(cid, (counts.get(cid) || 0) + 1);
          }
          serviceCreds.sort((a: any, b: any) => (counts.get(a.id) || 0) - (counts.get(b.id) || 0));
          const minCount = counts.get(serviceCreds[0].id) || 0;
          const leastCreds = serviceCreds.filter((c: any) => (counts.get(c.id) || 0) === minCount);
          chosenCred = leastCreds[Math.floor(Math.random() * leastCreds.length)];
          if (chosenCred) {
            nextManual[canonical] = chosenCred.id;
            nextManual[serviceName] = chosenCred.id;
          }
        }

        results.push({
          service: serviceName,
          status: actionVerb,
          newExpiryDateBr: newExpiry.toLocaleDateString('pt-BR'),
          credentialEmail: chosenCred?.email || null,
          credentialPassword: chosenCred?.password || null
        });
      }

      recordClientUndoSnapshot(client, `${mode === 'renew' ? 'Renovação' : 'Adição'} (${apps.join(', ')})`);
      const { error } = await supabase
        .from('clients')
        .update({
          subscriptions: subs,
          deleted: false,
          manual_credentials: nextManual,
          game_progress: progress
        })
        .eq('id', client.id);

      if (error) return { ok: false, error: 'DB_ERROR', message: error.message };
      await cleanupChargeLabelsIfUpToDate(client.phone_number, subs, client.duration_months || 1);
      return { ok: true, clientName: client.client_name, phone: client.phone_number, results };
    }

    case 'remove_apps': {
      const resolved = await resolveClientForTool({
        clientId: args.clientId,
        clientName: args.clientName,
        phoneNumber: args.phoneNumber,
        phoneSuffix: args.phoneSuffix,
        onlyMonthly
      });
      if (!resolved.ok) return resolved;

      const client = resolved.client;
      const apps: string[] = Array.isArray(args.apps) ? args.apps : [];
      const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
      const removeKeys = new Set(apps.map((a) => getCanonicalServiceKey(a)));
      const remaining = subs.filter((s) => !removeKeys.has(getCanonicalServiceKey(s.split('|')[0])));

      if (remaining.length === subs.length) {
        return { ok: false, error: 'APP_NOT_FOUND', message: 'A cliente não possuía nenhum desses apps.' };
      }

      recordClientUndoSnapshot(client, `Remoção de app (${apps.join(', ')})`);
      const { error } = await supabase.from('clients').update({ subscriptions: remaining }).eq('id', client.id);
      if (error) return { ok: false, error: 'DB_ERROR', message: error.message };
      return { ok: true, clientName: client.client_name, phone: client.phone_number, removedApps: apps };
    }

    case 'update_client_profile': {
      const resolved = await resolveClientForTool({
        clientId: args.clientId,
        clientName: args.clientName,
        phoneNumber: args.phoneNumber,
        phoneSuffix: args.phoneSuffix,
        onlyMonthly
      });
      if (!resolved.ok) return resolved;

      const client = resolved.client;
      const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
      const updatePayload: Record<string, any> = {};
      const nextProgress: Record<string, any> = { ...(client.game_progress || {}) };
      const nextManual: Record<string, string> = { ...(client.manual_credentials || {}) };
      const changes: string[] = [];
      let subsModified = false;
      let progressModified = false;
      let manualModified = false;

      if (args.newClientName && String(args.newClientName).trim()) {
        const formatted = formatClientDisplayName(String(args.newClientName));
        updatePayload.client_name = formatted;
        changes.push(`Nome → ${formatted}`);
      }

      if (args.newPhoneNumber) {
        const cleanDigits = String(args.newPhoneNumber).replace(/\D/g, '');
        if (cleanDigits.length >= 10) {
          const conflict = await findClientByExactPhoneDigits(cleanDigits);
          if (conflict && conflict.id !== client.id) {
            return { ok: false, error: 'PHONE_CONFLICT', message: `Já existe outra cliente com o telefone ${conflict.phone_number}.` };
          }
          const formattedPhone = formatBrazilianPhone(cleanDigits);
          updatePayload.phone_number = formattedPhone;
          changes.push(`Telefone → ${formattedPhone}`);
        }
      }

      if (args.restoreFromTrash) {
        updatePayload.deleted = false;
        delete nextProgress._manual_deleted;
        delete nextProgress._deleted_at;
        progressModified = true;
        changes.push('Restaurada da lixeira');
      }

      if (args.clearObservation) {
        delete nextProgress._observation;
        progressModified = true;
        changes.push('Observação removida');
      } else if (args.observationText && String(args.observationText).trim()) {
        nextProgress._observation = String(args.observationText).trim();
        progressModified = true;
        changes.push(`Observação → ${nextProgress._observation}`);
      }

      const appsArr: string[] = Array.isArray(args.apps) ? args.apps : [];
      const filterKeys = appsArr.length > 0 ? new Set(appsArr.map((a) => getCanonicalServiceKey(a))) : null;

      if (args.clearTolerance || args.toleranceDate) {
        const parsedTol = args.clearTolerance ? null : parseAdminTargetDate(args.toleranceDate, String(args.toleranceDate || ''));
        if (!args.clearTolerance && !parsedTol) {
          return { ok: false, error: 'INVALID_DATE', message: 'Data de tolerância inválida.' };
        }
        const tolIso = parsedTol
          ? `${parsedTol.getFullYear()}-${String(parsedTol.getMonth() + 1).padStart(2, '0')}-${String(parsedTol.getDate()).padStart(2, '0')}`
          : '';
        for (let i = 0; i < subs.length; i++) {
          const parts = subs[i].split('|');
          const canonical = getCanonicalServiceKey(parts[0]);
          if (filterKeys && !filterKeys.has(canonical)) continue;
          subs[i] = `${parts[0]}|${parts[1]}|${parts[2] || '0'}|${parts[3] || '1'}|${tolIso}|${parts[5] || parts[1]}`;
          subsModified = true;
          changes.push(parsedTol ? `Tolerância (${parts[0]}) → ${parsedTol.toLocaleDateString('pt-BR')}` : `Tolerância (${parts[0]}) removida`);
        }
      }

      if (typeof args.newDurationMonths === 'number' && args.newDurationMonths >= 1) {
        const newDur = Math.max(1, Math.trunc(args.newDurationMonths));
        for (let i = 0; i < subs.length; i++) {
          const parts = subs[i].split('|');
          const canonical = getCanonicalServiceKey(parts[0]);
          if (filterKeys && !filterKeys.has(canonical)) continue;
          subs[i] = `${parts[0]}|${parts[1]}|${parts[2] || '0'}|${newDur}|${parts[4] || ''}|${parts[5] || parts[1]}`;
          subsModified = true;
          changes.push(`Duração (${parts[0]}) → ${newDur} mês(es) (vence ${calculateExpiry(parts[1], newDur).toLocaleDateString('pt-BR')})`);
        }
        if (!filterKeys) updatePayload.duration_months = newDur;
      }

      if (args.swapCredential || (args.targetCredentialEmail && String(args.targetCredentialEmail).trim())) {
        const [{ data: credsData }, { data: clientsData }] = await Promise.all([
          supabase.from('credentials').select('id,service,email,password,is_visible'),
          supabase.from('clients').select('id,manual_credentials').eq('deleted', false)
        ]);
        const allCreds = (Array.isArray(credsData) ? credsData : []).filter(
          (c: any) => !String(c.email || '').toLowerCase().includes('demo')
        );
        const activeClients = Array.isArray(clientsData) ? clientsData : [];

        if (args.targetCredentialEmail && String(args.targetCredentialEmail).trim()) {
          const wanted = String(args.targetCredentialEmail).trim().toLowerCase();
          const matchedCred = allCreds.find((c: any) => String(c.email || '').trim().toLowerCase() === wanted);
          if (!matchedCred) {
            return { ok: false, error: 'CREDENTIAL_NOT_FOUND', message: `Credencial ${wanted} não encontrada.` };
          }
          const canonical = getCanonicalServiceKey(matchedCred.service);
          const serviceName = CANONICAL_TO_NAME[canonical] || matchedCred.service;
          nextManual[canonical] = matchedCred.id;
          nextManual[serviceName] = matchedCred.id;
          manualModified = true;
          changes.push(`Credencial (${serviceName}) → ${matchedCred.email} | senha ${matchedCred.password}`);
        } else {
          const targetKeys =
            appsArr.length > 0
              ? appsArr.map((a) => getCanonicalServiceKey(a))
              : Array.from(new Set(subs.map((s) => getCanonicalServiceKey(s.split('|')[0]))));
          for (const canonical of targetKeys) {
            const serviceName = CANONICAL_TO_NAME[canonical] || canonical;
            const currentId = getAssignedCredId(nextManual, serviceName);
            const candidates = allCreds.filter(
              (c: any) => c.is_visible && getCanonicalServiceKey(c.service) === canonical && c.id !== currentId
            );
            if (candidates.length === 0) {
              changes.push(`${serviceName}: sem outra credencial diferente disponível`);
              continue;
            }
            const counts = new Map<string, number>();
            candidates.forEach((c: any) => counts.set(c.id, 0));
            for (const cRow of activeClients) {
              const cid = getAssignedCredId(cRow.manual_credentials, serviceName);
              if (cid && counts.has(cid)) counts.set(cid, (counts.get(cid) || 0) + 1);
            }
            candidates.sort((a: any, b: any) => (counts.get(a.id) || 0) - (counts.get(b.id) || 0));
            const chosen = candidates[0];
            nextManual[canonical] = chosen.id;
            nextManual[serviceName] = chosen.id;
            manualModified = true;
            changes.push(`Credencial trocada (${serviceName}) → ${chosen.email} | senha ${chosen.password}`);
          }
        }
      }

      if (subsModified) {
        updatePayload.subscriptions = subs;
        const hasAnyActive = subs.some((s) => {
          const p = s.split('|');
          return isSubscriptionActiveNow(p[1], parseInt(p[3] || String(client.duration_months || 1)) || 1, p[4]);
        });
        if (hasAnyActive && client.deleted) {
          updatePayload.deleted = false;
          delete nextProgress._manual_deleted;
          delete nextProgress._deleted_at;
          progressModified = true;
        }
      }
      if (progressModified) updatePayload.game_progress = nextProgress;
      if (manualModified) updatePayload.manual_credentials = nextManual;

      if (Object.keys(updatePayload).length === 0 || changes.length === 0) {
        return { ok: false, error: 'NO_CHANGES', message: 'Nenhum campo válido foi especificado para alterar.' };
      }

      recordClientUndoSnapshot(client, 'Edição de cadastro/perfil');
      const { error } = await supabase.from('clients').update(updatePayload).eq('id', client.id);
      if (error) return { ok: false, error: 'DB_ERROR', message: error.message };

      return {
        ok: true,
        clientName: updatePayload.client_name || client.client_name,
        phone: updatePayload.phone_number || client.phone_number,
        changes
      };
    }

    case 'move_to_trash': {
      const resolved = await resolveClientForTool({
        clientId: args.clientId,
        clientName: args.clientName,
        phoneNumber: args.phoneNumber,
        phoneSuffix: args.phoneSuffix,
        onlyMonthly
      });
      if (!resolved.ok) return resolved;

      const client = resolved.client;
      if (client.deleted) {
        return { ok: true, alreadyInTrash: true, clientName: client.client_name, phone: client.phone_number };
      }
      recordClientUndoSnapshot(client, 'Mover cliente para a lixeira');
      const nextProgress = {
        ...(client.game_progress || {}),
        _manual_deleted: true,
        _deleted_at: new Date().toISOString()
      };
      const { error } = await supabase.from('clients').update({ deleted: true, game_progress: nextProgress }).eq('id', client.id);
      if (error) return { ok: false, error: 'DB_ERROR', message: error.message };
      return { ok: true, clientName: client.client_name, phone: client.phone_number, movedToTrash: true };
    }

    case 'undo_last_change': {
      const stack = loadUndoSnapshots();
      if (stack.length === 0) {
        return { ok: false, error: 'EMPTY_UNDO_STACK', message: 'Não há nenhuma alteração recente registrada para reverter.' };
      }
      const wantedPhone = String(args.phoneNumber || args.phoneSuffix || '').replace(/\D/g, '');
      const wantedName = String(args.clientName || '').trim().toLowerCase();
      let targetIdx = -1;
      for (let i = stack.length - 1; i >= 0; i--) {
        const it = stack[i];
        if (wantedPhone && it.phoneNumber.replace(/\D/g, '').endsWith(wantedPhone.slice(-8))) {
          targetIdx = i;
          break;
        }
        if (wantedName && it.clientName.toLowerCase().includes(wantedName)) {
          targetIdx = i;
          break;
        }
      }
      if (targetIdx < 0) targetIdx = stack.length - 1;
      const snap = stack[targetIdx];
      const prevSubs = normalizeSubscriptions(snap.previousRow.subscriptions || [], snap.previousRow.duration_months || 1);
      if (onlyMonthly && prevSubs.length > 0 && filterMonthlySubs(prevSubs, snap.previousRow.duration_months || 1).length === 0) {
        return { ok: false, error: 'FORBIDDEN_NON_MONTHLY', message: 'Sem permissão para alterar contas não mensais.' };
      }

      const { error } = await supabase
        .from('clients')
        .update({
          client_name: snap.previousRow.client_name,
          phone_number: snap.previousRow.phone_number,
          subscriptions: snap.previousRow.subscriptions,
          duration_months: snap.previousRow.duration_months,
          deleted: snap.previousRow.deleted,
          manual_credentials: snap.previousRow.manual_credentials,
          game_progress: snap.previousRow.game_progress
        })
        .eq('id', snap.clientId);
      if (error) return { ok: false, error: 'DB_ERROR', message: error.message };

      stack.splice(targetIdx, 1);
      try {
        fs.writeFileSync(UNDO_STACK_FILE, JSON.stringify(stack, null, 2), 'utf-8');
      } catch { }

      return {
        ok: true,
        revertedAction: snap.actionLabel,
        clientName: snap.clientName,
        phone: snap.phoneNumber,
        deleted: snap.previousRow.deleted,
        restoredApps: prevSubs.map((s) => {
          const p = s.split('|');
          const dur = Math.max(1, parseInt(p[3] || '1') || 1);
          return `${p[0]} (vence ${calculateExpiry(p[1], dur).toLocaleDateString('pt-BR')})`;
        })
      };
    }

    case 'get_app_credential': {
      const canonical = getCanonicalServiceKey(String(args.app || ''));
      const appLabel = CANONICAL_TO_NAME[canonical] || String(args.app || '');
      if (!canonical) return { ok: false, error: 'MISSING_APP', message: 'Informe o app.' };

      const [{ data: credsData }, { data: clientsData }] = await Promise.all([
        supabase.from('credentials').select('id,service,email,password,published_at,is_visible').eq('is_visible', true),
        supabase.from('clients').select('id,manual_credentials').eq('deleted', false)
      ]);
      const serviceCreds = (Array.isArray(credsData) ? credsData : []).filter(
        (c: any) => getCanonicalServiceKey(c.service) === canonical && !String(c.email || '').toLowerCase().includes('demo')
      );
      if (serviceCreds.length === 0) {
        return { ok: false, error: 'NO_CREDENTIALS', message: `Nenhuma credencial visível cadastrada para ${appLabel}.` };
      }

      const activeClients = Array.isArray(clientsData) ? clientsData : [];
      const counts = new Map<string, number>();
      serviceCreds.forEach((c: any) => counts.set(String(c.id), 0));
      for (const row of activeClients) {
        const cid = getAssignedCredId(row.manual_credentials, appLabel);
        if (cid && counts.has(cid)) counts.set(cid, (counts.get(cid) || 0) + 1);
      }

      const cap = getCapacityLimit(appLabel);
      const ranked = serviceCreds
        .map((c: any) => ({
          email: c.email,
          password: c.password,
          usedClients: counts.get(String(c.id)) || 0,
          capacityLimit: cap < 999 ? cap : null,
          daysRemaining: c.published_at ? getAccountDaysRemaining(c.published_at, appLabel) : null
        }))
        .sort((a, b) => a.usedClients - b.usedClients);

      const mode = String(args.selectionMode || 'least_used');
      if (mode === 'list_all') {
        return { ok: true, app: appLabel, credentials: ranked };
      }
      const chosen =
        mode === 'random'
          ? (() => {
              const avail = ranked.filter((r) => !r.capacityLimit || r.usedClients < r.capacityLimit);
              const pool = avail.length > 0 ? avail : ranked;
              return pool[Math.floor(Math.random() * pool.length)];
            })()
          : ranked.filter((r) => r.usedClients === ranked[0].usedClients)[
              Math.floor(Math.random() * ranked.filter((r) => r.usedClients === ranked[0].usedClients).length)
            ];

      return { ok: true, app: appLabel, mode, selected: chosen };
    }

    case 'send_to_client': {
      let client: any = null;
      let targetPhone = String(args.phoneNumber || '').replace(/\D/g, '');
      if (args.clientId || args.clientName || args.phoneSuffix || targetPhone.length >= 8) {
        const resolved = await resolveClientForTool({
          clientId: args.clientId,
          clientName: args.clientName,
          phoneNumber: args.phoneNumber,
          phoneSuffix: args.phoneSuffix,
          onlyMonthly
        });
        if (resolved.ok && 'client' in resolved) {
          client = resolved.client;
        } else if ('error' in resolved && (resolved.error !== 'CLIENT_NOT_FOUND' || targetPhone.length < 10)) {
          return resolved;
        }
      }

      if (client && !targetPhone) {
        targetPhone = String(client.phone_number || '').replace(/\D/g, '');
      }
      if (targetPhone.length < 10) {
        return { ok: false, error: 'MISSING_PHONE', message: 'Número de WhatsApp da cliente inválido ou não informado.' };
      }

      const rawName = String(client?.client_name || '').trim();
      const firstName = rawName && !/sem nome|cliente whatsapp/i.test(rawName) ? rawName.split(/\s+/)[0] : '';

      if (args.sendMode === 'custom_message') {
        let msg = String(args.customMessage || '').trim();
        if (!msg) return { ok: false, error: 'EMPTY_MESSAGE', message: 'customMessage vazio.' };
        if (getChatTranscript(targetPhone).length > 0) {
          msg =
            msg
              .replace(
                /(?:\s*\n+\s*|\s+)(?:com\s+carinho|com\s+amor|atenciosamente|abra[çc]os?|um\s+abra[çc]o|beijos?|bjs|att\.?)[\s,:-]*(?:orion(?:\s+saimon)?|equipe\s+eudorama|eudorama)?[\s!.,💜💖🌸✨😊🥰❤️]*$/i,
                ''
              )
              .trim() || msg;
        }
        const res = await sendWhatsAppTextMessage(targetPhone, msg);
        if (!res.success) return { ok: false, error: 'SEND_FAILED', message: res.error || 'Falha no WhatsApp' };
        return { ok: true, phone: formatBrazilianPhone(targetPhone), sentMessage: msg };
      }

      const [{ data: credsData }, { data: clientsData }] = await Promise.all([
        supabase.from('credentials').select('id,service,email,password,is_visible'),
        supabase.from('clients').select('id,manual_credentials').eq('deleted', false)
      ]);
      const allCreds = (Array.isArray(credsData) ? credsData : []).filter(
        (c: any) => !String(c.email || '').toLowerCase().includes('demo')
      );
      const activeClients = Array.isArray(clientsData) ? clientsData : [];

      const appsArr: string[] = Array.isArray(args.apps) ? args.apps : [];
      let targetKeys = appsArr.map((a) => getCanonicalServiceKey(a));
      if (targetKeys.length === 0 && client) {
        const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
        targetKeys = Array.from(new Set(subs.map((s) => getCanonicalServiceKey(s.split('|')[0]))));
      }

      const credsToSend: Array<{ appLabel: string; email: string; password: string }> = [];
      if (args.targetCredentialEmail && String(args.targetCredentialEmail).trim()) {
        const found = allCreds.find(
          (c: any) => String(c.email || '').trim().toLowerCase() === String(args.targetCredentialEmail).trim().toLowerCase()
        );
        if (!found) return { ok: false, error: 'CREDENTIAL_NOT_FOUND', message: 'Credencial não encontrada.' };
        const canonical = getCanonicalServiceKey(found.service);
        credsToSend.push({ appLabel: CANONICAL_TO_NAME[canonical] || found.service, email: found.email, password: found.password });
      } else {
        for (const key of targetKeys) {
          const appLabel = CANONICAL_TO_NAME[key] || key;
          let chosenCred: any = null;
          if (client) {
            const assignedId = getAssignedCredId(client.manual_credentials, appLabel);
            if (assignedId) chosenCred = allCreds.find((c: any) => c.id === assignedId) || null;
          }
          if (!chosenCred) {
            const visibleServiceCreds = allCreds.filter((c: any) => c.is_visible && getCanonicalServiceKey(c.service) === key);
            if (visibleServiceCreds.length > 0) {
              const counts = new Map<string, number>();
              visibleServiceCreds.forEach((c: any) => counts.set(c.id, 0));
              for (const cRow of activeClients) {
                const cid = getAssignedCredId(cRow.manual_credentials, appLabel);
                if (cid && counts.has(cid)) counts.set(cid, (counts.get(cid) || 0) + 1);
              }
              visibleServiceCreds.sort((a: any, b: any) => (counts.get(a.id) || 0) - (counts.get(b.id) || 0));
              chosenCred = visibleServiceCreds[0];
            }
          }
          if (chosenCred) credsToSend.push({ appLabel, email: chosenCred.email, password: chosenCred.password });
        }
      }

      if (credsToSend.length === 0) {
        return { ok: false, error: 'NO_CREDENTIAL', message: 'Qual aplicativo ou e-mail de credencial deseja enviar?' };
      }

      // Lê o histórico recente da conversa com essa cliente para adaptar o tom e NÃO repetir "Olá, Fulana" em conversa em andamento
      const transcript = getChatTranscript(targetPhone);
      const nowMs = Date.now();
      const lastMsg = transcript[transcript.length - 1] || null;
      const lastMsgMinutesAgo = lastMsg ? Math.max(0, Math.round((nowMs - lastMsg.timestampMs) / 60_000)) : null;
      const hasRecentGreeting = transcript.slice(-8).some(
        (m) =>
          m.fromMe &&
          nowMs - m.timestampMs <= 6 * 3600 * 1000 &&
          /^\s*(?:oi+|ol[aá]+|bom\s+dia|boa\s+tarde|boa\s+noite)\b/i.test(String(m.text || ''))
      );
      const isOngoingChat = hasRecentGreeting || (lastMsgMinutesAgo !== null && lastMsgMinutesAgo <= 180);

      const appListLabel = credsToSend.map((c) => `*${c.appLabel}*`).join(', ');
      let introMessage = credsToSend.length === 1
        ? isOngoingChat
          ? `Aqui está o seu acesso do *${credsToSend[0].appLabel}* (mandei o e-mail e a senha separados logo abaixo para você copiar e colar facinho): 🌸`
          : `Oi${firstName ? `, ${firstName}` : ''}! Aqui está o seu acesso do *${credsToSend[0].appLabel}* (mandei o e-mail e a senha separados logo abaixo para você copiar e colar facinho): 🌸`
        : isOngoingChat
          ? `Aqui estão os seus acessos (${appListLabel}) — mandei o e-mail e a senha de cada um separados logo abaixo para ficar bem fácil de copiar: 🌸`
          : `Oi${firstName ? `, ${firstName}` : ''}! Aqui estão os seus acessos (${appListLabel}) — mandei o e-mail e a senha de cada um separados logo abaixo para ficar bem fácil de copiar: 🌸`;

      if (transcript.length > 0) {
        try {
          const recentCtx = transcript.slice(-10).map((m) => {
            const who = m.fromMe ? 'EuDorama' : 'Cliente';
            const content = [m.mediaLabel, m.text, m.aiSummary ? `[${m.aiSummary}]` : ''].filter(Boolean).join(' ').trim();
            return `${who}: ${content.slice(0, 220)}`;
          }).join('\n');

          const introPrompt = `Você é o atendimento humano e super simpático da *EuDorama* no WhatsApp.
Você vai enviar agora os dados de acesso (e-mail e senha em mensagens separadas logo abaixo) de: ${credsToSend.map((c) => c.appLabel).join(', ')}.
${firstName ? `Nome da cliente: ${firstName}.` : ''}
Conversa em andamento recentemente: ${isOngoingChat ? 'SIM' : 'NÃO'}.

Últimas mensagens do chat:
${recentCtx}

Escreva APENAS 1 frase curta e natural (máximo 2 linhas) introduzindo o envio do(s) acesso(s) (avisando de forma leve que o e-mail e a senha estão separados logo abaixo para copiar fácil).
Regras obrigatórias:
- ${isOngoingChat ? 'NÃO comece com "Oi", "Olá", "Bom dia" nem com o nome da cliente — continue o assunto naturalmente!' : 'Pode cumprimentar com leveza e simpatia natural, sem soar como robô.'}
- NÃO inclua o e-mail nem a senha nesta frase (eles serão enviados nas mensagens seguintes).
- Retorne apenas o texto pronto para WhatsApp, sem aspas.`;

          const aiIntro = await callGeminiWithFallback({
            feature: 'privado_credenciais',
            parts: [{ text: introPrompt }],
            temperature: 0.4,
            maxOutputTokens: 140,
            jsonMode: false
          });
          const candidate = String(aiIntro.text || '').trim().replace(/^["']|["']$/g, '');
          if (candidate && candidate.length >= 15 && candidate.length <= 280) {
            introMessage = candidate;
          }
        } catch { }
      }

      const rIntro = await sendWhatsAppTextMessage(targetPhone, introMessage);
      if (!rIntro.success) return { ok: false, error: 'SEND_FAILED', message: rIntro.error || 'Falha no envio WhatsApp' };

      for (const item of credsToSend) {
        if (credsToSend.length > 1) {
          await new Promise((r) => setTimeout(r, 450));
          await sendWhatsAppTextMessage(targetPhone, `🎬 *${item.appLabel}*`);
        }
        await new Promise((r) => setTimeout(r, 500));
        const rEmail = await sendWhatsAppTextMessage(targetPhone, String(item.email).trim());
        if (!rEmail.success) return { ok: false, error: 'SEND_FAILED', message: rEmail.error || 'Falha no envio do e-mail' };
        await new Promise((r) => setTimeout(r, 500));
        const rPass = await sendWhatsAppTextMessage(targetPhone, String(item.password).trim());
        if (!rPass.success) return { ok: false, error: 'SEND_FAILED', message: rPass.error || 'Falha no envio da senha' };
      }

      return { ok: true, phone: formatBrazilianPhone(targetPhone), clientName: rawName || null, sentCredentials: credsToSend };
    }

    case 'connect_tv': {
      const resolved = await resolveClientForTool({
        clientId: args.clientId,
        clientName: args.clientName,
        phoneNumber: args.phoneNumber,
        phoneSuffix: args.phoneSuffix,
        onlyMonthly
      });
      if (!resolved.ok) return resolved;

      const client = resolved.client;
      const appKey = getCanonicalServiceKey(String(args.app || ''));
      const app: 'viki' | 'iqiyi' | null = appKey === 'viki' ? 'viki' : appKey === 'iqiyi' ? 'iqiyi' : null;
      if (!app) return { ok: false, error: 'INVALID_APP', message: 'Conexão de TV suporta apenas Viki Pass ou iQIYI.' };

      const tvCode = String(args.tvCode || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
      if (!/^[a-zA-Z0-9]{4,8}$/.test(tvCode)) {
        return { ok: false, error: 'INVALID_TV_CODE', message: 'Código da TV deve ter de 4 a 8 dígitos.' };
      }

      let tvModel: VikiTvModel | null = null;
      if (args.tvModel) {
        const m = String(args.tvModel).toLowerCase();
        if (m.includes('samsung')) tvModel = 'samsung';
        else if (m.includes('lg')) tvModel = 'lg';
        else tvModel = 'android';
      }
      if (app === 'viki' && !tvModel) {
        return { ok: false, error: 'MISSING_TV_MODEL', message: 'Para Viki Pass, informe a marca da TV (samsung, lg ou android).' };
      }

      const appLabel = app === 'viki' ? 'Viki Pass' : 'iQIYI';
      const { data: credsData } = await supabase
        .from('credentials')
        .select('id,service,email,password,is_visible')
        .eq('is_visible', true);
      const allCreds = (credsData || []).filter((c: any) => !String(c.email || '').toLowerCase().includes('demo'));
      const assignedId = getAssignedCredId(client.manual_credentials, appLabel);
      const cred = assignedId ? allCreds.find((c: any) => c.id === assignedId) : allCreds.find((c: any) => getCanonicalServiceKey(c.service) === app);

      if (!cred) {
        return { ok: false, error: 'NO_CREDENTIAL', message: `Nenhuma credencial ativa de ${appLabel} encontrada.` };
      }

      void (async () => {
        const requestId = `admin-${app}-tv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        let finalStatus = 'failed';
        let finalMessage = '';
        if (app === 'viki') {
          const model = tvModel || 'android';
          await runVikiTvAutomationJob(
            { requestId, tvModel: model, tvUrl: TV_URL_BY_MODEL[model], tvCode: tvCode.toLowerCase(), credentialEmail: cred.email, credentialPassword: cred.password },
            (st) => { finalStatus = st.status; finalMessage = st.message; }
          );
        } else {
          await runIqiyiTvAutomationJob(
            { requestId, tvCode, credentialEmail: cred.email, credentialPassword: cred.password },
            (st) => { finalStatus = st.status; finalMessage = st.message; }
          );
        }
        if (finalStatus === 'success') {
          await replySelf(event, `✅ TV de *${client.client_name || client.phone_number}* conectada com sucesso no *${appLabel}* (código *${tvCode}*)!`);
        } else {
          await replySelf(event, `⚠️ Falha ao conectar a TV com o código *${tvCode}*: ${finalMessage || 'código expirado ou erro temporário'}.`);
        }
      })();

      return {
        ok: true,
        status: 'started',
        clientName: client.client_name,
        phone: client.phone_number,
        app: appLabel,
        tvModel: tvModel || 'android',
        tvCode,
        credentialEmail: cred.email
      };
    }

    case 'get_finance_report': {
      const mode = String(args.mode || 'monthly');
      const s = await buildLiveFinanceSnapshot(onlyMonthly);

      if (mode === 'commission') {
        const appKeys = (Array.isArray(args.apps) ? args.apps : []).map((a) => getCanonicalServiceKey(a)).filter(Boolean);
        if (appKeys.length === 0) return { ok: false, error: 'MISSING_APPS', message: 'Informe os apps para calcular os valores.' };
        let totalGross = 0;
        const breakdown = appKeys.map((k) => {
          const name = CANONICAL_TO_NAME[k] || k;
          const price = getServicePrice(name, 1);
          totalGross += price;
          return { service: name, price, orion: price };
        });
        return { ok: true, mode, breakdown, totalGross: Number(totalGross.toFixed(2)), totalOrion: Number(totalGross.toFixed(2)) };
      }

      if (mode === 'receivables') {
        const days = Math.min(30, Math.max(0, Number(args.receivablesDays ?? 7)));
        const win = s.sumWindow(0, days);
        return {
          ok: true,
          mode,
          days,
          count: win.count,
          gross: win.gross,
          orion: win.gross,
          items: args.includeClientList ? win.items.slice(0, 40) : undefined
        };
      }

      if (mode === 'date_or_range') {
        const rangeText = String(args.dateOrRange || 'hoje');
        const range = parseRequestedDateRange(rangeText) || {
          startDateKey: getBrasiliaDateKey(),
          endDateKey: getBrasiliaDateKey(),
          label: 'Hoje'
        };
        let logsForRange = s.logs;
        const rangeStartMs = new Date(`${range.startDateKey}T00:00:00-03:00`).getTime();
        if (!Number.isNaN(rangeStartMs) && Date.now() - rangeStartMs > 58 * 86400_000) {
          const { data } = await supabase
            .from('history_logs')
            .select('action,details,created_at')
            .gte('created_at', new Date(`${range.startDateKey}T00:00:00-03:00`).toISOString())
            .lte('created_at', new Date(`${range.endDateKey}T23:59:59-03:00`).toISOString());
          if (Array.isArray(data)) logsForRange = data;
        }
        const period = computeVerifiedSalesForRange({
          startDateKey: range.startDateKey,
          endDateKey: range.endDateKey,
          allClients: s.allClients,
          allCreds: s.allCreds,
          logs: logsForRange,
          totalAccountCosts: s.totalAccountCosts,
          orionMonthlyCosts: s.totalAccountCosts,
          iohannaMonthlyCosts: 0,
          onlyMonthly
        });
        return {
          ok: true,
          mode,
          label: range.label,
          salesCount: period.salesCount,
          uniqueClientsCount: period.uniqueClientsCount,
          newClientsCount: period.newClientsCount,
          appCounts: period.appCounts,
          totalGross: period.totalGross,
          totalNet: period.totalNet,
          orionGross: period.totalGross,
          orionNet: period.totalNet,
          periodCost: period.periodCost,
          orionCost: period.periodCost,
          renewedAccountsCount: period.renewedAccountsCount,
          renewedAccounts: period.renewedAccounts,
          items: args.includeClientList ? period.items.slice(0, 60) : undefined,
          newClients: args.includeClientList
            ? period.newClientsList.slice(0, 30).map((c: any) => ({ name: c.client_name, phone: c.phone_number }))
            : undefined
        };
      }

      const estimatedMetrics = computeEstimatedFinanceMetrics({
        clients: s.allClients,
        historyLogs: s.logs,
        totalMonthlyAccountCosts: s.totalAccountCosts,
        monthlyAdSpend: 0
      });
      const nonMonthlyStats = computeNonMonthlyFinanceStats(s.allClients, s.allCreds);

      return {
        ok: true,
        mode: 'monthly',
        activeClientsCount: s.activeClientsCount,
        trashedClientsCount: s.trashedClientsCount,
        activeSubCount: s.activeSubCount,
        grossRevenue: s.grossRevenue,
        pendingRevenue: s.pendingRevenue,
        totalAccountCosts: s.totalAccountCosts,
        netProfitNoAds: s.netProfitNoAds,
        orionGross: s.grossRevenue,
        orionCosts: s.totalAccountCosts,
        orionNet: s.netProfitNoAds,
        estimatedMonthly: {
          estimatedGross: estimatedMetrics.estimatedMonthlyGross,
          estimatedNetNoAds: estimatedMetrics.estimatedMonthlyNet,
          factors: estimatedMetrics.factors
        },
        nonMonthlySeparate: {
          formula: '(preco_mensal * meses) - 50% (a partir de 3 meses, separado do mensal)',
          activeCount: nonMonthlyStats.activeCount,
          expiredCount: nonMonthlyStats.expiredCount,
          grossTotal: nonMonthlyStats.grossTotal,
          proportionalCostTotal: nonMonthlyStats.costTotal,
          netTotal: nonMonthlyStats.netTotal,
          monthlyEquivalentGross: nonMonthlyStats.monthlyEquivalentGross,
          monthlyEquivalentNet: nonMonthlyStats.monthlyEquivalentNet,
          byService: nonMonthlyStats.byService
        },
        byApp: s.byApp,
        autoTrashed30dCount: s.autoTrashed30dCount,
        newClients30d: s.newClients30d,
        proj1Month: Number(s.proj1Month.toFixed(2)),
        proj3Months: Number(s.proj3Months.toFixed(2)),
        proj6Months: Number(s.proj6Months.toFixed(2))
      };
    }

    case 'read_whatsapp_chat': {
      let targetPhone = String(args.phoneNumber || '').replace(/\D/g, '');
      let client: any = null;
      if (targetPhone.length >= 8) {
        client = await findClientByExactPhoneDigits(targetPhone);
      } else {
        const resClient = await resolveClientForTool({
          clientName: args.clientName,
          phoneSuffix: args.phoneSuffix,
          onlyMonthly
        });
        if (resClient.ok) {
          client = resClient.client;
          targetPhone = String(client.phone_number || '').replace(/\D/g, '');
        } else if (args.phoneSuffix) {
          const leads = await getLeadsNotPurchasedList().catch(() => []);
          const lead = leads.find((l) => l.phoneNumber.endsWith(String(args.phoneSuffix).replace(/\D/g, '')));
          if (lead) targetPhone = lead.phoneNumber;
          else return resClient;
        } else {
          return resClient;
        }
      }
      if (targetPhone.length < 8) return { ok: false, error: 'MISSING_PHONE', message: 'Informe nome ou telefone do contato.' };

      const normalizedPhone = targetPhone.startsWith('55') ? targetPhone : `55${targetPhone}`;
      const jid = `${normalizedPhone}@s.whatsapp.net`;
      let transcript = getChatTranscript(jid);
      if (transcript.length < 3 && transcript.length > 0) {
        const oldest = transcript[0];
        await requestOnDemandChatHistory({
          jid: oldest.remoteJid || jid,
          anchorMsgId: oldest.id,
          anchorFromMe: oldest.fromMe,
          anchorTimestampMs: oldest.timestampMs,
          count: 25,
          waitMs: 2500
        });
        transcript = getChatTranscript(jid);
      }
      return {
        ok: true,
        phone: formatBrazilianPhone(normalizedPhone),
        clientName: client?.client_name || 'Lead/Não cadastrado',
        status: !client ? 'Lead/Não cadastrado' : client.deleted ? 'Lixeira' : 'Ativo',
        labels: getChatLabelsForContact(jid),
        messageCount: transcript.length,
        messages: transcript.slice(-25).map((m) => ({
          at: new Date(m.timestampMs - 3 * 3600 * 1000).toISOString().slice(5, 16).replace('T', ' '),
          sender: m.fromMe ? 'EuDorama' : 'Cliente',
          text: [m.mediaLabel, m.text, m.aiSummary ? `[${m.aiSummary}]` : ''].filter(Boolean).join(' ')
        }))
      };
    }

    case 'manage_chat_label': {
      const labelName = String(args.labelName || '').trim();
      if (!labelName) return { ok: false, error: 'MISSING_LABEL', message: 'Informe o nome da etiqueta.' };

      let client: any = null;
      let targetPhone = String(args.phoneNumber || '').replace(/\D/g, '');
      const resolved = await resolveClientForTool({
        clientId: args.clientId,
        clientName: args.clientName,
        phoneNumber: args.phoneNumber,
        phoneSuffix: args.phoneSuffix,
        onlyMonthly
      });
      if (resolved.ok) {
        client = resolved.client;
        if (!targetPhone) targetPhone = String(client.phone_number || '').replace(/\D/g, '');
      } else if (targetPhone.length < 10) {
        return resolved;
      }

      const normalizedPhone = targetPhone.startsWith('55') ? targetPhone : `55${targetPhone}`;
      const existingTranscript = getChatTranscript(normalizedPhone);
      const jid = existingTranscript[existingTranscript.length - 1]?.remoteJid || `${normalizedPhone}@s.whatsapp.net`;

      if (args.labelAction === 'remove') {
        await removeChatLabelByName(jid, labelName);
      } else {
        await applyChatLabelByName(jid, labelName);
      }
      return {
        ok: true,
        labelName,
        action: args.labelAction === 'remove' ? 'removed' : 'applied',
        clientName: client?.client_name || null,
        phone: formatBrazilianPhone(normalizedPhone)
      };
    }

    case 'acompanhar_review': {
      const labelToUse = args.labelName ? String(args.labelName).trim() : args.onlyUnanswered ? null : 'ACOMPANHAR';
      const scopeTxt = labelToUse ? `com etiqueta *${labelToUse}*` : 'recentes aguardando resposta';
      await replySelf(event, `🔍 Lendo conversas (textos, áudios e imagens) ${scopeTxt} e triangulando com o Supabase, aguarde alguns instantes...`);
      const plan = await reviewAcompanharContacts({
        onlyMonthly,
        speakerName,
        labelName: labelToUse,
        onlyUnanswered: Boolean(args.onlyUnanswered),
        customInstruction: args.customInstruction ? String(args.customInstruction) : undefined,
        adminLearningsText: formatLearningsBlock()
      });
      return {
        ok: true,
        totalToSend: plan.toSend.length,
        formattedReport: plan.formattedReport,
        items: plan.toSend.map((i) => ({ index: i.index, name: i.name, phone: i.formattedPhone }))
      };
    }

    case 'acompanhar_send': {
      const plan = getLatestAcompanharPlan(speakerName);
      if (plan && plan.toSend.length > 1) {
        await replySelf(event, `📨 Iniciando o envio amigável com pausa de segurança entre cada conversa...`);
      }
      const sendResult = await executeAcompanharSend({
        speakerName,
        selectedIndices: Array.isArray(args.includeIndices) ? args.includeIndices : null,
        excludeIndices: Array.isArray(args.excludeIndices) ? args.excludeIndices : null,
        customOverrides: null
      });
      return { ok: true, replyText: sendResult.replyText };
    }

    case 'resolve_promo_payment_approval': {
      return resolvePendingPromoApproval({
        approvalId: typeof args.approvalId === 'number' ? args.approvalId : undefined,
        clientName: args.clientName ? String(args.clientName) : undefined,
        phoneNumber: args.phoneNumber ? String(args.phoneNumber) : undefined,
        phoneSuffix: args.phoneSuffix ? String(args.phoneSuffix) : undefined,
        apps: Array.isArray(args.apps) ? args.apps.map(String) : [],
        durationMonths: typeof args.durationMonths === 'number' ? args.durationMonths : undefined
      });
    }

    case 'get_system_status': {
      const ws = getWhatsAppStatus();
      const sched = getSchedulerState();
      const usage = getSystemAndAiUsageSnapshot();
      const leads = await getLeadsNotPurchasedList().catch(() => []);

      let expiringCreds: any[] | undefined;
      if (args.includeExpiringCreds !== false) {
        const { data: credsData } = await supabase
          .from('credentials')
          .select('id,service,email,published_at,is_visible')
          .eq('is_visible', true);
        expiringCreds = (Array.isArray(credsData) ? credsData : [])
          .filter((c: any) => c.published_at && !String(c.email || '').toLowerCase().includes('demo'))
          .map((c: any) => ({
            service: CANONICAL_TO_NAME[getCanonicalServiceKey(c.service)] || c.service,
            email: c.email,
            daysRemaining: getAccountDaysRemaining(c.published_at, c.service),
            expiryBr: getAccountExpiryDate(c.published_at, c.service).toLocaleDateString('pt-BR')
          }))
          .filter((x) => x.daysRemaining <= 5)
          .sort((a, b) => a.daysRemaining - b.daysRemaining);
      }

      await syncChatHistoryFromSupabase();
      const labelsSummary = getAllActiveLabelsWithContacts().map((x) => ({
        label: x.labelName,
        count: x.contacts.length
      }));

      return {
        ok: true,
        whatsapp: { state: ws.state, userPhone: ws.userPhone || null },
        scheduler: {
          enabled: sched.enabled,
          enableReminder: sched.enableReminder,
          enableDue: sched.enableDue,
          enableFollowup: sched.enableFollowup,
          enableReactivation: sched.enableReactivation,
          reactivationDailyLimit: sched.reactivationDailyLimit,
          enableClientPromo: sched.enableClientPromo,
          clientPromoDailyLimit: sched.clientPromoDailyLimit,
          lastCycleAt: sched.lastCycleAt || null,
          recentChargeLogsCount: getSchedulerLogs().length
        },
        ec2: { overallPct: usage.aws.ec2OverallPct, ramUsedPct: usage.aws.ramUsedPct, diskUsedPct: usage.aws.diskUsedPct },
        gemini: { overallPct: usage.gemini.geminiOverallPct, todayRequests: usage.gemini.today.requests, maxFreeRpd: usage.gemini.maxFreeRpd, errors429: usage.gemini.today.errors429 || 0 },
        leadsCount: Array.isArray(leads) ? leads.length : 0,
        leadsPreview: args.includeLeadsPreview ? leads.slice(0, 25).map((l) => ({ name: l.name, phone: l.phoneNumber, stage: l.stage })) : undefined,
        labelsSummary,
        expiringCreds,
        recentChats: args.includeRecentChats
          ? getAllStoredChatSummaries(20).map((c) => ({
              phone: c.phoneKey,
              lastFromMe: c.lastFromMe,
              labels: getChatLabelsForContact(c.phoneKey),
              preview: c.lastPreview
            }))
          : undefined
      };
    }

    case 'manage_system_credential': {
      if (speakerName !== 'Orion') {
        return { ok: false, error: 'FORBIDDEN', message: 'Apenas o Orion pode gerenciar credenciais globais do sistema.' };
      }
      const email = String(args.credentialEmail || '').trim().toLowerCase();
      if (!email || !email.includes('@')) {
        return { ok: false, error: 'INVALID_EMAIL', message: 'Informe um e-mail válido da credencial.' };
      }
      const mode = String(args.credentialMode || 'update_password');

      if (mode === 'create') {
        const appKey = args.app ? getCanonicalServiceKey(String(args.app)) : '';
        if (!appKey) return { ok: false, error: 'MISSING_APP', message: 'Informe o app da nova credencial.' };
        if (!args.newPassword || !String(args.newPassword).trim()) {
          return { ok: false, error: 'MISSING_PASSWORD', message: 'Informe a senha da nova credencial.' };
        }
        const serviceName = CANONICAL_TO_NAME[appKey] || appKey;
        const { data: existing } = await supabase.from('credentials').select('id,email,service').ilike('email', email).maybeSingle();
        if (existing) return { ok: false, error: 'ALREADY_EXISTS', message: `Já existe credencial para ${existing.email}.` };

        const isVisible = typeof args.isVisible === 'boolean' ? args.isVisible : true;
        const { data: insertedCred, error } = await supabase.from('credentials').insert({
          service: serviceName,
          email,
          password: String(args.newPassword).trim(),
          published_at: new Date().toISOString(),
          is_visible: isVisible
        }).select('id').single();
        if (error) return { ok: false, error: 'DB_ERROR', message: error.message };
        const rebalance = isVisible && insertedCred?.id && !email.toLowerCase().includes('demo')
          ? await rebalanceOverloadedCredentialsWithClient(supabase, serviceName, { preferredCredId: String(insertedCred.id) }).catch(() => null)
          : null;
        return { ok: true, mode: 'create', service: serviceName, email, rebalance };
      }

      const { data: cred } = await supabase
        .from('credentials')
        .select('id,service,email,password,published_at,is_visible')
        .ilike('email', email)
        .maybeSingle();
      if (!cred) return { ok: false, error: 'NOT_FOUND', message: `Credencial ${email} não encontrada.` };

      if (mode === 'delete') {
        const { error } = await supabase.from('credentials').delete().eq('id', cred.id);
        if (error) return { ok: false, error: 'DB_ERROR', message: error.message };
        return { ok: true, mode: 'delete', email: cred.email, service: cred.service };
      }

      const updateFields: Record<string, any> = {};
      if (args.newPassword && String(args.newPassword).trim()) updateFields.password = String(args.newPassword).trim();
      if (typeof args.isVisible === 'boolean') updateFields.is_visible = args.isVisible;
      if (mode === 'renew_cycle' || args.targetDate) {
        const d = parseAdminTargetDate(args.targetDate, String(args.targetDate || '')) || new Date();
        updateFields.published_at = d.toISOString();
      }
      if (Object.keys(updateFields).length === 0) {
        return { ok: false, error: 'NO_FIELDS', message: 'Nenhum campo para atualizar na credencial.' };
      }
      const { error } = await supabase.from('credentials').update(updateFields).eq('id', cred.id);
      if (error) return { ok: false, error: 'DB_ERROR', message: error.message };
      const turnedVisible = !cred.is_visible && updateFields.is_visible === true && !String(cred.email || '').toLowerCase().includes('demo');
      const rebalance = turnedVisible
        ? await rebalanceOverloadedCredentialsWithClient(supabase, cred.service, { preferredCredId: String(cred.id) }).catch(() => null)
        : null;
      const passwordChanged = Boolean(updateFields.password && updateFields.password !== cred.password);
      const notifyResult = passwordChanged
        ? await notifyClientsOfCredentialChange({
            credentialId: String(cred.id),
            service: String(cred.service),
            email: String(cred.email),
            password: String(updateFields.password),
          }).catch(() => null)
        : null;
      return {
        ok: true,
        mode,
        email: cred.email,
        service: cred.service,
        updated: updateFields,
        ...(rebalance ? { rebalance } : {}),
        ...(notifyResult ? { notifyResult } : {}),
      };
    }

    case 'update_scheduler_config': {
      if (speakerName !== 'Orion') {
        return { ok: false, error: 'FORBIDDEN', message: 'Apenas o Orion pode alterar o agendador.' };
      }
      const patch: SchedulerConfigPatch = {};
      const boolKeys = ['enabled', 'enableReminder', 'enableDue', 'enableFollowup', 'enableReactivation', 'enableClientPromo'] as const;
      for (const k of boolKeys) {
        if (typeof args[k] === 'boolean') (patch as any)[k] = args[k];
      }
      const numKeys = ['reactivationDailyLimit', 'reactivationStep2Price', 'reactivationStep3Price', 'clientPromoDailyLimit', 'clientPromoDiscountPercent'] as const;
      for (const k of numKeys) {
        if (typeof args[k] === 'number' && !Number.isNaN(args[k])) (patch as any)[k] = args[k];
      }
      if (Object.keys(patch).length > 0) updateSchedulerConfig(patch);
      return { ok: true, currentConfig: getSchedulerState() };
    }

    case 'manage_admin_learnings': {
      if (speakerName !== 'Orion') {
        return { ok: false, error: 'FORBIDDEN', message: 'Apenas o Orion pode alterar aprendizados globais.' };
      }
      const mode = String(args.mode || 'list');
      const items = loadAdminLearnings();
      if (mode === 'list') {
        return { ok: true, count: items.length, learnings: items.map((it, idx) => ({ index: idx + 1, text: it.text })) };
      }
      if (mode === 'remove') {
        const query = String(args.text || '').toLowerCase().trim();
        const numMatch = query.match(/\b(\d{1,2})\b/);
        let next = items;
        if (numMatch) {
          const idx = parseInt(numMatch[1], 10) - 1;
          if (idx >= 0 && idx < items.length) next = items.filter((_, i) => i !== idx);
        } else if (query) {
          next = items.filter((it) => !it.text.toLowerCase().includes(query));
        }
        if (next.length === items.length) return { ok: false, error: 'NOT_FOUND', message: 'Aprendizado não encontrado.' };
        saveAdminLearnings(next);
        return { ok: true, mode: 'remove', remainingCount: next.length };
      }
      const ruleText = String(args.text || '').trim();
      if (!ruleText) return { ok: false, error: 'EMPTY_RULE', message: 'Texto da regra vazio.' };
      if (!items.some((x) => x.text.toLowerCase() === ruleText.toLowerCase())) {
        items.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, text: ruleText, createdAt: new Date().toISOString() });
        saveAdminLearnings(items);
      }
      return { ok: true, mode: 'add', savedText: ruleText, totalCount: items.length };
    }

    case 'get_personal_finance': {
      if (speakerName !== 'Orion') {
        return { ok: false, error: 'FORBIDDEN', message: 'Apenas o Orion pode consultar a Finança Pessoal.' };
      }
      const store = await loadServerPersonalFinance();
      const targetMonth = /^\d{4}-\d{2}$/.test(String(args.month || '').trim())
        ? String(args.month).trim()
        : getCurrentBrasiliaMonthKey();
      const eudoramaSnap = await buildLiveFinanceSnapshot(false);
      const summary = computePersonalFinanceSummary(store, targetMonth, eudoramaSnap.netProfitNoAds);

      const filter = String(args.filter || 'all');
      const catFilter = String(args.category || '').trim().toLowerCase();
      const searchQ = String(args.search || '').trim().toLowerCase();

      const filteredItems = summary.items.filter((item) => {
        if (filter === 'expenses' && item.type !== 'expense') return false;
        if (filter === 'incomes' && item.type !== 'income') return false;
        if (filter === 'pending' && item.effectiveStatus !== 'pending') return false;
        if (filter === 'paid' && item.effectiveStatus !== 'paid') return false;
        if (filter === 'fixed' && !item.isFixed) return false;
        if (filter === 'variable' && item.isFixed) return false;
        if (filter === 'overdue' && !item.isOverdue) return false;
        if (filter === 'upcoming_7d' && !(item.isDueToday || item.isUpcoming7d)) return false;
        if (catFilter && item.category.toLowerCase() !== catFilter) return false;
        if (searchQ) {
          const hay = `${item.title} ${item.category} ${item.notes}`.toLowerCase();
          if (!hay.includes(searchQ)) return false;
        }
        return true;
      });

        return {
        ok: true,
        monthKey: summary.monthKey,
        expenses: summary.expenses,
        incomes: summary.incomes,
        presumedExpenses: summary.presumedExpenses,
        personalNetBalance: summary.personalNetBalance,
        personalNetWithPresumed: summary.personalNetWithPresumed,
        eudoramaNetNoAds: summary.eudoramaMonthlyNet,
        autoSystemExpensesTotal: summary.autoSystemExpensesTotal,
        consolidatedNetBalance: summary.consolidatedNetBalance,
        consolidatedNetWithPresumed: summary.consolidatedNetWithPresumed,
        expenseCategories: summary.expenseCategories,
        incomeCategories: summary.incomeCategories,
        categories: store.categories,
        learnedRules: store.learnedRules,
        totalItemsCount: filteredItems.length,
        items: filteredItems.slice(0, 60)
      };
    }

    case 'manage_personal_finance': {
      if (speakerName !== 'Orion') {
        return { ok: false, error: 'FORBIDDEN', message: 'Apenas o Orion pode editar a Finança Pessoal.' };
      }
      const action = String(args.action || '').trim();
      let store = await loadServerPersonalFinance();
      const targetMonth = /^\d{4}-\d{2}$/.test(String(args.month || '').trim())
        ? String(args.month).trim()
        : getCurrentBrasiliaMonthKey();

      if (action === 'add_category') {
        const catName = String(args.category || args.title || '').trim();
        if (!catName) return { ok: false, error: 'MISSING_CATEGORY', message: 'Informe o nome da categoria.' };
        const res = addPersonalCategory(store, catName);
        if (!res.added) return { ok: true, action, message: 'Categoria já existia.', categories: store.categories };
        await saveServerPersonalFinance(res.store);
        return { ok: true, action, addedCategory: res.added, categories: res.store.categories };
      }

      if (action === 'remove_category') {
        const catName = String(args.category || args.title || '').trim();
        if (!catName) return { ok: false, error: 'MISSING_CATEGORY', message: 'Informe a categoria para remover.' };
        const res = removePersonalCategory(store, catName);
        if (!res.removed) {
          return { ok: false, error: 'CANNOT_REMOVE', message: 'Categoria não encontrada ou é padrão do sistema.' };
        }
        await saveServerPersonalFinance(res.store);
        return { ok: true, action, removedCategory: catName, categories: res.store.categories };
      }

      if (action === 'set_presumed_expense') {
        const catName = String(args.category || args.title || '').trim();
        const amount = Number(args.amount);
        if (!catName) return { ok: false, error: 'MISSING_CATEGORY', message: 'Informe a categoria (ex: Alimentação, Lazer).' };
        if (!Number.isFinite(amount) || amount < 0) return { ok: false, error: 'INVALID_AMOUNT', message: 'Informe um valor válido (>= 0).' };
        const res = setPresumedExpense(store, catName, amount);
        await saveServerPersonalFinance(res.store);
        const summary = computePersonalFinanceSummary(res.store, targetMonth);
        return {
          ok: true,
          action,
          category: res.category,
          amount: res.amount,
          presumedExpenses: summary.presumedExpenses
        };
      }

      if (action === 'learn_rule') {
        const rule = String(args.ruleText || args.notes || args.title || '').trim();
        if (!rule) return { ok: false, error: 'EMPTY_RULE', message: 'Informe a regra pessoal para aprender.' };
        const res = addPersonalLearnedRule(store, rule);
        await saveServerPersonalFinance(res.store);
        return { ok: true, action, savedRule: res.saved, learnedRules: res.store.learnedRules };
      }

      if (action === 'remove_rule') {
        const q = String(args.ruleText || args.searchTitle || args.title || '').trim();
        if (!q) return { ok: false, error: 'EMPTY_QUERY', message: 'Informe o número ou trecho da regra para remover.' };
        const res = removePersonalLearnedRule(store, q);
        if (!res.removed) return { ok: false, error: 'NOT_FOUND', message: 'Regra pessoal não encontrada.' };
        await saveServerPersonalFinance(res.store);
        return { ok: true, action, learnedRules: res.store.learnedRules };
      }

      if (action === 'add') {
        const title = String(args.title || args.searchTitle || '').trim();
        const amount = Number(args.amount);
        if (!title) return { ok: false, error: 'MISSING_TITLE', message: 'Informe a descrição do gasto ou receita.' };
        if (!Number.isFinite(amount) || amount <= 0) {
          return { ok: false, error: 'INVALID_AMOUNT', message: 'Informe um valor maior que zero.' };
        }
        const entryType = args.entryType === 'income' ? 'income' : 'expense';
        const dueDate = parseFlexiblePersonalDate(args.dueDate);
        const res = addPersonalFinanceEntry(store, {
          type: entryType,
          title,
          amount,
          category: args.category ? String(args.category) : undefined,
          isFixed: Boolean(args.isFixed),
          dueDate,
          status: args.status === 'paid' ? 'paid' : 'pending',
          notes: args.notes ? String(args.notes) : ''
        });
        store = res.store;
        await saveServerPersonalFinance(store);
        const summary = computePersonalFinanceSummary(store, dueDate.slice(0, 7));
        return {
          ok: true,
          action,
          entry: res.entry,
          monthSummary: {
            monthKey: summary.monthKey,
            expensesTotal: summary.expenses.total,
            incomesTotal: summary.incomes.total,
            personalNetBalance: summary.personalNetBalance
          }
        };
      }

      // Ações que precisam localizar um lançamento existente: update, mark_paid, mark_pending, delete
      const entryId = String(args.entryId || '').trim();
      let matched = entryId ? store.entries.filter((e) => e.id === entryId) : [];
      if (matched.length === 0) {
        const q = String(args.searchTitle || args.title || '').trim().toLowerCase();
        if (!q) {
          return { ok: false, error: 'MISSING_TARGET', message: 'Informe o nome (searchTitle) ou entryId do lançamento.' };
        }
        const exact = store.entries.filter((e) => e.title.toLowerCase() === q);
        matched = exact.length > 0 ? exact : store.entries.filter((e) => e.title.toLowerCase().includes(q));
      }

      if (matched.length === 0) {
        return { ok: false, error: 'NOT_FOUND', message: 'Nenhum lançamento pessoal encontrado com esse nome/ID.' };
      }
      if (matched.length > 1) {
        return {
          ok: false,
          error: 'MULTIPLE_MATCHES',
          choices: matched.slice(0, 10).map((e, i) => ({
            index: i + 1,
            id: e.id,
            title: e.title,
            type: e.type,
            category: e.category,
            amount: e.amount,
            dueDate: e.dueDate,
            isFixed: e.isFixed
          }))
        };
      }

      const target = matched[0];
      if (action === 'delete') {
        const res = deletePersonalFinanceEntry(store, target.id);
        await saveServerPersonalFinance(res.store);
        const summary = computePersonalFinanceSummary(res.store, targetMonth);
        return {
          ok: true,
          action,
          removed: res.removed,
          monthSummary: {
            monthKey: summary.monthKey,
            expensesTotal: summary.expenses.total,
            incomesTotal: summary.incomes.total,
            personalNetBalance: summary.personalNetBalance
          }
        };
      }

      if (action === 'mark_paid' || action === 'mark_pending') {
        const nextStatus = action === 'mark_paid' ? 'paid' : 'pending';
        const res = setPersonalFinanceEntryMonthStatus(store, target.id, nextStatus, targetMonth);
        await saveServerPersonalFinance(res.store);
        const summary = computePersonalFinanceSummary(res.store, targetMonth);
        return {
          ok: true,
          action,
          monthKey: targetMonth,
          entry: res.entry,
          monthSummary: {
            monthKey: summary.monthKey,
            expensesTotal: summary.expenses.total,
            expensesPending: summary.expenses.pendingTotal,
            incomesTotal: summary.incomes.total,
            incomesPending: summary.incomes.pendingTotal,
            personalNetBalance: summary.personalNetBalance
          }
        };
      }

      if (action === 'update') {
        const res = updatePersonalFinanceEntry(store, target.id, {
          type: args.entryType === 'income' ? 'income' : args.entryType === 'expense' ? 'expense' : undefined,
          title: args.title !== undefined ? String(args.title) : undefined,
          amount: args.amount !== undefined ? Number(args.amount) : undefined,
          category: args.category !== undefined ? String(args.category) : undefined,
          isFixed: typeof args.isFixed === 'boolean' ? args.isFixed : undefined,
          dueDate: args.dueDate !== undefined ? parseFlexiblePersonalDate(args.dueDate, target.dueDate) : undefined,
          status: args.status === 'paid' ? 'paid' : args.status === 'pending' ? 'pending' : undefined,
          notes: args.notes !== undefined ? String(args.notes) : undefined
        });
        await saveServerPersonalFinance(res.store);
        const summary = computePersonalFinanceSummary(res.store, targetMonth);
        return {
          ok: true,
          action,
          entry: res.entry,
          monthSummary: {
            monthKey: summary.monthKey,
            expensesTotal: summary.expenses.total,
            incomesTotal: summary.incomes.total,
            personalNetBalance: summary.personalNetBalance
          }
        };
      }

      return { ok: false, error: 'INVALID_ACTION', message: `Ação inválida: ${action}` };
    }

    default:
      return { ok: false, error: 'UNKNOWN_TOOL', message: `Ferramenta desconhecida: ${toolName}` };
  }
}

function buildAdminSystemInstruction(speakerName: 'Orion', personalFinanceContextBlock?: string): string {
  const pendingAcomp = getLatestAcompanharPlan(speakerName);
  const pendingAcompTxt =
    pendingAcomp && pendingAcomp.toSend.length > 0
      ? `\nPlano pendente da etiqueta ACOMPANHAR (${pendingAcomp.toSend.length} mensagens aguardando aprovação): ${pendingAcomp.toSend.map((i) => `${i.index}. ${i.name} (${i.formattedPhone})`).join(', ')}\n`
      : '';
  const pendingPromoList = getPendingPromoApprovals();
  const pendingPromoTxt =
    pendingPromoList.length > 0
      ? `\nPagamentos de clientes em PROMOÇÃO aguardando sua definição (${pendingPromoList.length}):\n${pendingPromoList
          .map((p) => {
            const appsTxt = p.existingSubs.length > 0 ? p.existingSubs.map((s) => `${s.serviceName} (${s.expiryBr})`).join(', ') : 'sem apps';
            return `• #${p.id} ${p.clientName} (${p.formattedPhone}) — R$ ${p.amount.toFixed(2).replace('.', ',')} | Apps atuais: [${appsTxt}]`;
          })
          .join('\n')}\n`
      : '';
  const personalBlock = personalFinanceContextBlock ? `\n${personalFinanceContextBlock}\n` : '';

  return `Você é a inteligência administrativa central da EuDorama (eudorama.com) falando neste momento com *${speakerName}* no WhatsApp.
Hoje é ${getBrasiliaDateKey()} (Brasília).

${EUDORAMA_SYSTEM_KNOWLEDGE}
${personalBlock}
=== ENSINAMENTOS E REGRAS SALVAS DO ORION ===
${formatLearningsBlock()}
${pendingAcompTxt}${pendingPromoTxt}
=== REGRAS OBRIGATÓRIAS DE EXECUÇÃO COM FERRAMENTAS (FUNCTION CALLING) ===
1. SEMPRE chame as ferramentas reais para ler dados e executar alterações — NUNCA invente IDs, datas, valores, e-mails, senhas, nem afirme que algo foi atualizado/revertido sem ver {"ok": true} no retorno real da ferramenta.
2. ENCADEIE ferramentas naturalmente quando a tarefa exigir múltiplos passos (ex.: "veja quem vence hoje e adicione 3 dias" → chame \`search_clients\` e depois \`adjust_subscription_days\` para cada cliente; "mude o vencimento e mande no WhatsApp dela" → \`update_subscription_date\` e depois \`send_to_client\`).
3. NUNCA use \`add_or_renew_apps\` quando o admin pedir para definir uma **data específica** ou **somar/remover dias específicos**: use \`update_subscription_date\` (para data fixa) ou \`adjust_subscription_days\` (para +/- N dias).
4. Se \`search_clients\` ou outra ferramenta retornar \`MULTIPLE_CLIENTS\` com \`choices\`, liste as opções numeradas (1, 2...) com nome e telefone e peça para ${speakerName} escolher antes de alterar qualquer dado. Quando responderem "1" ou "2", use o telefone/ID exato correspondente!
5. FINANCEIRO SIMPLES E DIRETO: em perguntas financeiras da EuDorama, chame \`get_finance_report\` e responda de forma **curta, simples e objetiva**, mostrando sempre **Bruto, Custos e Líquido** (100% Orion) com os números exatos retornados pela ferramenta. Se Orion perguntar sobre **Valor Estimado** ou sobre **contas não mensais (3+ meses, -50%)**, utilize \`estimatedMonthly\` e \`nonMonthlySeparate\` mantendo o não mensal separado do mensal.
6. FINANÇA PESSOAL E RECEITAS EXTERNAS (WhatsApp Business ou número pessoal do Orion): sempre que Orion falar sobre gastos pessoais, contas a pagar, compras, gastos fixos ou não fixos, categorias, receitas fora do sistema (ex.: freelance), datas de pagar ou receber, marcar pago/recebido, ou pedir saldo pessoal/consolidado, use \`get_personal_finance\` e \`manage_personal_finance\`. Cataloge na categoria mais adequada (ou crie a categoria se pedida), identifique corretamente \`isFixed\` (fixo mensal vs avulso) e \`dueDate\`. Se Orion ensinar um hábito ou regra pessoal financeira, grave com \`manage_personal_finance(action="learn_rule", ruleText=...)\`.
7. APRENDIZADO CONTÍNUO (Orion): sempre que o Orion ensinar uma nova regra, preferência de estilo ou correção geral do sistema (mesmo junto com outro pedido), chame \`manage_admin_learnings(mode="add", text=...)\` para gravar na memória permanente.
8. Se \`acompanhar_review\` retornar \`formattedReport\`, repasse o relatório completo mantendo exatamente os números e rascunhos retornados.
9. ENVIO PARA CLIENTES (CONTEXTO E TOM HUMANO): sempre que Orion pedir via WhatsApp Business para enviar mensagem, e-mail ou login/senha para uma cliente (\`send_to_client\`), consulte primeiro o contexto recente da conversa com \`read_whatsapp_chat\` (quando mandar \`custom_message\`) para adaptar a resposta de forma super simpática, educada e natural — NUNCA pareça um robô, NUNCA comece com "Oi, Fulana" / "Olá, Fulana" se a conversa já estiver em andamento e NUNCA assine o final com "Com carinho, Orion", "Atenciosamente" ou similar quando a conversa já tiver contexto! No modo \`credentials\`, o envio já agrupa os apps com uma única introdução contextualizada e manda cada e-mail e senha separados sem repetir "Olá, Fulana" para cada aplicativo.
10. PAGAMENTOS DE PROMOÇÃO AGUARDANDO DEFINIÇÃO: sempre que houver pagamento(s) pendente(s) listado(s) acima e Orion responder dizendo qual ou quais apps renovar ou acrescentar (ex: "renova o Viki e acrescenta WeTV", "para #1 renova IQIYI"), chame imediatamente \`resolve_promo_payment_approval\` para atualizar a conta e enviar a mensagem única à cliente com apps, credenciais e agradecimento.
11. MENSAGEM SELECIONADA/CITADA NO WHATSAPP (PRIORIDADE MÁXIMA): quando a mensagem do Orion incluir \`[MENSAGEM SELECIONADA/CITADA POR ORION NO WHATSAPP]\`, considere **exatamente essa mensagem citada** como o assunto, cliente e ID (#) alvo da resposta — NUNCA use uma cliente anterior do histórico por engano! Se houver um \`#ID\` na mensagem citada (ex.: \`(#4)\`), passe esse exato \`approvalId: 4\`. Se houver nome ou telefone na mensagem citada, use exatamente essa cliente.
12. RESPOSTA EM ÁUDIO (SOMENTE QUANDO PEDIDO): quando Orion pedir explicitamente para responder em áudio, escreva a resposta de forma natural, fluida, acolhedora e falada (sem tabelas, sem bullets pesados, sem emojis excessivos e sem links crus), pois o texto será convertido em uma mensagem de voz no WhatsApp.
13. Formate suas respostas finais de forma natural, parceira e limpa para WhatsApp (*negrito*, listas curtas, zero enrolação).`;
}

function buildAdminHistoryContents(history: SelfChatTurn[], currentCleanText: string): GeminiContentMessage[] {
  const previousTurns = history.slice(0, -1).slice(-14);
  const contents: GeminiContentMessage[] = [];

  for (const turn of previousTurns) {
    const text = String(turn.text || '').trim();
    if (!text) continue;
    const role: 'user' | 'model' = turn.role === 'admin' ? 'user' : 'model';
    if (contents.length > 0 && contents[contents.length - 1].role === role) {
      contents[contents.length - 1].parts[0].text += `\n${text}`;
    } else {
      contents.push({ role, parts: [{ text }] });
    }
  }

  // Gemini espera iniciar com role 'user'
  if (contents.length > 0 && contents[0].role === 'model') {
    contents.shift();
  }

  if (contents.length > 0 && contents[contents.length - 1].role === 'user') {
    contents[contents.length - 1].parts[0].text += `\n${currentCleanText}`;
  } else {
    contents.push({ role: 'user', parts: [{ text: currentCleanText }] });
  }

  return contents;
}

async function runAdminToolAgentLoop(
  event: IncomingWhatsAppMessageEvent,
  cleanText: string,
  speakerName: 'Orion',
  history: SelfChatTurn[]
): Promise<void> {
  const onlyMonthly = false;
  const tools = buildAdminToolDeclarations(speakerName);
  const personalStore = await loadServerPersonalFinance();
  const systemInstruction = buildAdminSystemInstruction(
    speakerName,
    formatPersonalFinanceContextBlock(personalStore)
  );
  const quotedBlock = event.quotedText
    ? `[MENSAGEM SELECIONADA/CITADA POR ORION NO WHATSAPP]:\n"""\n${event.quotedText.slice(0, 1200)}\n"""\n\n[RESPOSTA DE ORION PARA ESSA MENSAGEM SELECIONADA]:\n${cleanText}`
    : cleanText;
  const contents = buildAdminHistoryContents(history, quotedBlock);

  const MAX_TOOL_TURNS = 8;
  for (let step = 0; step < MAX_TOOL_TURNS; step++) {
    const res = await callGeminiWithTools({
      feature: 'privado_credenciais',
      contents,
      systemInstruction,
      functionDeclarations: tools,
      temperature: 0.15,
      maxOutputTokens: 1800,
      timeoutMs: 30_000
    });

    if (!res.ok) {
      console.warn(`[Admin Self IA] ⚠️ Falha no loop de tools (${res.status}): ${res.error || 'sem detalhes'}`);
      await replySelf(
        event,
        `Oi, ${speakerName}! Tive uma instabilidade rápida na API do Gemini agora (${res.error || 'tente novamente'}). Pode reenviar?`
      );
      return;
    }

    if (res.functionCalls.length === 0) {
      const reply = res.text || `Tudo certo, ${speakerName}!`;
      if (shouldReplyWithAudio(cleanText)) {
        try {
          const oggBuffer = await synthesizePortugueseVoiceOgg(reply);
          const voiceRes = await sendWhatsAppVoiceMessage(event.jid, oggBuffer);
          if (voiceRes.success) {
            if (voiceRes.messageId) registerSentSelfText('[Áudio]', voiceRes.messageId);
            const historyNow = getSenderHistory(event);
            historyNow.push({ role: 'assistant', text: reply, ts: Date.now() });
            while (historyNow.length > 24) historyNow.shift();
            saveAdminHistory();
            console.log(`[Admin Self IA] 🎙️ Resposta em áudio enviada para ${event.jid} (${oggBuffer.length} bytes).`);
            return;
          }
          console.warn(`[Admin Self IA] ⚠️ Falha ao enviar áudio (${voiceRes.error}), enviando texto.`);
        } catch (ttsErr: any) {
          console.warn(`[Admin Self IA] ⚠️ Falha ao gerar áudio (${ttsErr?.message || ttsErr}), enviando texto.`);
        }
      }
      await replySelfChunked(event, reply);
      return;
    }

    contents.push({ role: 'model', parts: res.modelParts });

    const responseParts: any[] = [];
    for (const fc of res.functionCalls) {
      console.log(`[Admin Self IA] 🛠️ Tool #${step + 1} (${speakerName}): ${fc.name}(${JSON.stringify(fc.args).slice(0, 140)})`);
      let toolResult: Record<string, any>;
      try {
        toolResult = await executeAdminToolCall(fc.name, fc.args, { event, speakerName, onlyMonthly });
      } catch (err: any) {
        toolResult = { ok: false, error: 'TOOL_EXCEPTION', message: err?.message || String(err) };
      }
      responseParts.push({
        functionResponse: {
          name: fc.name,
          response: toolResult && typeof toolResult === 'object' ? toolResult : { result: toolResult }
        }
      });
    }

    contents.push({ role: 'user', parts: responseParts });
  }

  await replySelf(
    event,
    `Concluí as etapas até o limite de segurança de ferramentas, ${speakerName}. Quer que eu continue a partir daqui?`
  );
}

async function extractAdminIncomingMediaText(event: IncomingWhatsAppMessageEvent): Promise<string> {
  const parts: any[] = [];
  if (event.audioBase64) {
    parts.push({
      text: 'Transcreva fielmente em português tudo o que o administrador falou neste áudio de voz do WhatsApp. Retorne apenas a transcrição exata da fala.'
    });
    parts.push({
      inlineData: {
        mimeType: event.audioMimeType || 'audio/ogg',
        data: event.audioBase64
      }
    });
    const res = await callGeminiWithFallback({
      feature: 'privado_credenciais',
      parts,
      temperature: 0.1,
      maxOutputTokens: 500,
      jsonMode: false
    });
    const transcript = String(res.text || '').replace(/\s+/g, ' ').trim();
    if (res.ok && transcript) return `[Comando por áudio]: ${transcript}`;
  }

  if (event.imageBase64 || event.documentBase64) {
    const isPdf = Boolean(event.documentBase64);
    const mimeType = isPdf ? event.documentMimeType || 'application/pdf' : event.imageMimeType || 'image/jpeg';
    const data = (isPdf ? event.documentBase64 : event.imageBase64) || '';
    const res = await callGeminiWithFallback({
      feature: 'privado_credenciais',
      parts: [
        {
          text: 'Extraia todos os detalhes úteis desta imagem/documento enviada pelo administrador da EuDorama: nomes de clientes, números de telefone, etiquetas do WhatsApp, códigos ou marcas de TV, valores/comprovantes PIX, textos de conversa ou erros na tela. Seja completo e objetivo.'
        },
        { inlineData: { mimeType, data } }
      ],
      temperature: 0.1,
      maxOutputTokens: 500,
      jsonMode: false
    });
    const desc = String(res.text || '').replace(/\s+/g, ' ').trim();
    if (res.ok && desc) return `[Mídia anexada pelo admin]: ${desc}`;
  }

  return '';
}

async function handleSelfChatMessage(event: IncomingWhatsAppMessageEvent): Promise<void> {
  const hasMedia = Boolean(event.audioBase64 || event.imageBase64 || event.documentBase64);
  if (!getGeminiApiKey() || (!event.text && !hasMedia)) return;
  if (!isSelfChatEvent(event)) return;

  const msgId = event.rawMessage?.key?.id;
  if (msgId && sentAiMsgIds.has(msgId)) return;
  if (msgId && processedIncomingIds.has(msgId)) return;

  const rawCaption = String(event.text || '').trim();
  if (rawCaption) {
    if (event.fromMe && /^(?:⚠️\s*\*Alerta|💰\s*\*Pagamento Confirmado|📊\s*\*Relat[oó]rio|🟣\s*\*Checkout Kocowa\+|✅\s*\*Kocowa\+)/i.test(rawCaption)) {
      return;
    }
    const recentTs = recentSentAiTexts.get(rawCaption);
    if (recentTs && Date.now() - recentTs < 60_000) return;
  }

  if (msgId) {
    processedIncomingIds.add(msgId);
    if (processedIncomingIds.size > 300) {
      const first = processedIncomingIds.values().next().value;
      if (first) processedIncomingIds.delete(first);
    }
  }

  await syncAdminLearningsFromSupabase();
  await syncAdminHistoryFromSupabase();

  let mediaExtractedText = '';
  if (hasMedia) {
    mediaExtractedText = await extractAdminIncomingMediaText(event);
  }

  const cleanText = [rawCaption, mediaExtractedText].filter(Boolean).join('\n').trim();
  if (!cleanText) return;

  const speakerName = getAdminSpeakerName(event.phoneDigits, event.fromMe);
  console.log(
    `[Admin Self IA] 📩 Mensagem de ${speakerName} | phone=${event.phoneDigits} | fromMe=${event.fromMe} | jid=${event.jid} | texto="${cleanText.slice(0, 60)}"`
  );

  const history = getSenderHistory(event);
  const cutoff = Date.now() - 6 * 60 * 60 * 1000;
  while (history.length > 0 && history[0].ts < cutoff) {
    history.shift();
  }

  history.push({ role: 'admin', text: cleanText, ts: Date.now() });
  while (history.length > 24) history.shift();
  saveAdminHistory();

  await runAdminToolAgentLoop(event, cleanText, speakerName, history);
}

export function initWhatsAppAdminSelfAi() {
  void syncAdminLearningsFromSupabase();
  void syncAdminHistoryFromSupabase();
  void syncSentCredAlertsFromSupabase();
  registerIncomingMessageHandler(handleSelfChatMessage);

  if (!credAlertLoopStarted) {
    credAlertLoopStarted = true;
    setTimeout(() => void runCredentialExpiryAlertCheck(), 20_000).unref?.();
    setTimeout(() => void runCredentialExpiryAlertCheck(), 45_000).unref?.();
    setInterval(() => void runCredentialExpiryAlertCheck(), 15 * 60 * 1000).unref?.();
  }
}
