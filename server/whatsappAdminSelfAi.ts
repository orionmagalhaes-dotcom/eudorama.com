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
  syncChatHistoryFromSupabase,
  type IncomingWhatsAppMessageEvent
} from './whatsappService.ts';
import { getServicePrice } from '../services/pricingConfig.ts';
import {
  getAccountDaysRemaining,
  getAccountExpiryDate,
  getAccountMonthlyCost,
  getCapacityLimit,
  getCostSplit,
  getRevenueSplit
} from '../services/financeConfig.ts';
import { runVikiTvAutomationJob, type VikiTvModel } from './vikiTvAutomationWorker.ts';
import { runIqiyiTvAutomationJob } from './iqiyiTvAutomationWorker.ts';
import { callGeminiWithFallback } from './geminiClient.ts';
import {
  getAdminSpeakerName,
  IOHANNA_NOTIFY_PHONE,
  isAuthorizedAdminPhone,
  mentionsNonMonthlyPlan,
  ORION_NOTIFY_PHONE
} from './adminAccess.ts';
import { EUDORAMA_SYSTEM_KNOWLEDGE } from './eudoramaSystemKnowledge.ts';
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

async function executeLearnNote(
  event: IncomingWhatsAppMessageEvent,
  mode: 'add' | 'list' | 'remove',
  text: string | null,
  rawUserText: string
) {
  const items = loadAdminLearnings();

  if (mode === 'list') {
    if (items.length === 0) {
      await replySelf(event, 'Ainda não há regras extras salvas por você aqui. Pode me ensinar qualquer regra dizendo, por exemplo: _"aprenda que..."_ ou _"lembre que..."_!');
      return;
    }
    const list = items.map((it, idx) => `*${idx + 1}.* ${it.text}`).join('\n');
    await replySelf(event, `🧠 *O que você já me ensinou (${items.length}):*\n\n${list}`);
    return;
  }

  if (mode === 'remove') {
    const query = String(text || rawUserText).toLowerCase().trim();
    const numMatch = query.match(/\b(\d{1,2})\b/);
    let next = items;
    if (numMatch) {
      const idx = parseInt(numMatch[1], 10) - 1;
      if (idx >= 0 && idx < items.length) {
        next = items.filter((_, i) => i !== idx);
      }
    } else {
      next = items.filter((it) => !it.text.toLowerCase().includes(query));
    }
    if (next.length === items.length) {
      await replySelf(event, 'Não encontrei qual ensinamento apagar. Diga *"liste o que você aprendeu"* para ver os números.');
      return;
    }
    saveAdminLearnings(next);
    await replySelf(event, `🗑️ Pronto! Removi da minha memória. Agora tenho *${next.length}* ensinamento(s) salvo(s).`);
    return;
  }

  const ruleText = String(text || rawUserText).trim();
  if (!ruleText) {
    await replySelf(event, 'O que você quer que eu aprenda? Pode me dizer a regra completa.');
    return;
  }

  items.push({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    text: ruleText,
    createdAt: new Date().toISOString()
  });
  saveAdminLearnings(items);
  await replySelf(
    event,
    `🧠 *Aprendido e salvo permanentemente!*\n\n_"${ruleText}"_\n\nVou considerar essa informação em todas as próximas conversas e análises.`
  );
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
  return String(event.phoneDigits || event.jid || 'iohanna');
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
  const myPhone = String(getWhatsAppStatus().userPhone || '').replace(/\D/g, '');
  if (!myPhone) return false;
  const myVariants = new Set(getPhoneDigitsVariants(myPhone));
  return getPhoneDigitsVariants(event.phoneDigits).some((v) => myVariants.has(v));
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

    const { clientName, phoneNumber, amount, isNewClient, isPromotional, recipientName, durationMonths = 1, items } = params;
    const recipientLabel = recipientName
      ? /iohanna/i.test(recipientName)
        ? 'Iohanna Brena'
        : /orion/i.test(recipientName)
          ? 'Orion Saimon'
          : recipientName
      : 'Não identificado no comprovante';
    const totalExpected = items.reduce((acc, i) => acc + (i.expectedPrice || getServicePrice(i.serviceName, 1)), 0);

    let orionTotal = 0;
    let iohannaTotal = 0;
    const itemLines: string[] = [];

    for (const item of items) {
      const basePrice = item.expectedPrice || getServicePrice(item.serviceName, 1);
      const itemAmount = totalExpected > 0 ? Number(((basePrice / totalExpected) * amount).toFixed(2)) : Number((amount / Math.max(1, items.length)).toFixed(2));
      const split = isPromotional ? { orion: 0.7, iohanna: 0.3 } : getRevenueSplit(item.serviceName);
      const oVal = Number((itemAmount * split.orion).toFixed(2));
      const iVal = Number((itemAmount - oVal).toFixed(2));
      orionTotal += oVal;
      iohannaTotal += iVal;
      const pctLabel = `${Math.round(split.orion * 100)}%/${Math.round(split.iohanna * 100)}%`;
      itemLines.push(`• *${item.serviceName}* (${pctLabel}): Orion ${fmtBrl(oVal)} | Iohanna ${fmtBrl(iVal)}`);
    }

    const repasseLine = /iohanna/i.test(recipientName || '')
      ? `💸 *Repasse:* Iohanna deve enviar *${fmtBrl(orionTotal)}* para Orion.`
      : /orion/i.test(recipientName || '')
        ? `💸 *Repasse:* Orion deve enviar *${fmtBrl(iohannaTotal)}* para Iohanna.`
        : '';

    const msg = [
      `💰 *Pagamento Confirmado!* (${isNewClient ? 'Cliente Novo' : 'Renovação'})`,
      `👤 *Cliente:* ${clientName || 'Sem nome'} (${phoneNumber})`,
      `💵 *Valor pago:* *${fmtBrl(amount)}*`,
      `🏦 *Recebido por:* *${recipientLabel}*`,
      `🏷️ *Regra:* ${isPromotional ? 'Promocional (70% Orion / 30% Iohanna)' : 'Padrão por app'}`,
      ``,
      ...itemLines,
      ``,
      `📊 *Resumo da Divisão:*`,
      `• *Orion:* *${fmtBrl(orionTotal)}*`,
      `• *Iohanna:* *${fmtBrl(iohannaTotal)}*`,
      ...(repasseLine ? [repasseLine] : [])
    ].join('\n');

    registerSentSelfText(msg);
    const sendRes = await sendWhatsAppTextMessage(myPhone, msg);
    if (sendRes.messageId) {
      registerSentSelfText(msg, sendRes.messageId);
    }

    // Envia também para a Iohanna (respeitando a restrição de contas apenas mensais)
    const isSameAsMyPhone = getPhoneDigitsVariants(myPhone).some((v) =>
      getPhoneDigitsVariants(IOHANNA_NOTIFY_PHONE).includes(v)
    );
    if (durationMonths <= 1 && !isSameAsMyPhone) {
      const iohannaRes = await sendWhatsAppTextMessage(IOHANNA_NOTIFY_PHONE, msg);
      if (iohannaRes.messageId) {
        registerSentSelfText(msg, iohannaRes.messageId);
      }
      if (!iohannaRes.success) {
        console.warn(`[Admin Self IA] ⚠️ Falha ao notificar Iohanna (${IOHANNA_NOTIFY_PHONE}): ${iohannaRes.error || 'erro'}`);
      }
    }
  } catch (err: any) {
    console.warn('[Admin Self IA] Falha ao notificar divisão de pagamento:', err?.message || err);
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

  const brasiliaHour = new Date(Date.now() - 3 * 60 * 60 * 1000).getUTCHours();
  if (!force && (brasiliaHour < 8 || brasiliaHour >= 22)) return 0;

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

async function callGeminiAdminJson(prompt: string, maxOutputTokens = 700): Promise<any | null> {
  const res = await callGeminiWithFallback({
    feature: 'privado_credenciais',
    parts: [{ text: prompt }],
    temperature: 0.15,
    maxOutputTokens,
    jsonMode: true
  });
  return res.ok ? res.json ?? null : null;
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

async function executeCreateClient(
  event: IncomingWhatsAppMessageEvent,
  params: {
    clientName: string | null;
    phoneNumber: string | null;
    phoneSuffix: string | null;
    apps: string[];
    durationMonths: number;
  }
) {
  const rawPhone = String(params.phoneNumber || params.phoneSuffix || '').replace(/\D/g, '');
  if (rawPhone.length < 8) {
    const label = params.clientName ? ` de *${params.clientName}*` : '';
    await replySelf(
      event,
      `Para criar o perfil${label}, me informe o *número de WhatsApp* com DDD (ex: 88999998888).`
    );
    return;
  }

  const existing = await findClientByExactPhoneDigits(rawPhone);
  if (existing) {
    if (params.apps.length > 0) {
      await executeAddOrRenewApps(event, existing, params.apps, params.durationMonths, 'add');
      return;
    }
    await replySelf(
      event,
      `Já existe um perfil cadastrado com esse número:\n• *${existing.client_name || 'Sem nome'}* (${existing.phone_number})${existing.deleted ? ' [Lixeira]' : ''}\n\nSe quiser adicionar ou renovar algum aplicativo, é só me dizer qual.`
    );
    return;
  }

  const formattedPhone = formatBrazilianPhone(rawPhone);
  const displayName = formatClientDisplayName(params.clientName || '');
  const months = Math.max(1, Number(params.durationMonths || 1));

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
    await replySelf(event, `❌ Erro ao criar perfil no Supabase: ${error?.message || 'falha desconhecida'}`);
    return;
  }

  console.log(`[Admin Self IA] 🆕 Novo perfil criado: ${created.client_name} (${created.phone_number})`);

  if (params.apps.length > 0) {
    await executeAddOrRenewApps(event, created, params.apps, months, 'add');
    return;
  }

  await replySelf(
    event,
    `🆕 *Perfil criado com sucesso!*\n\n• Nome: *${created.client_name}*\n• WhatsApp: *${created.phone_number}*\n\nSe quiser adicionar algum aplicativo, é só pedir.`
  );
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

async function executeReadSingleChatContext(
  event: IncomingWhatsAppMessageEvent,
  params: { clientName: string | null; phoneNumber: string | null; phoneSuffix: string | null; userQuestion: string; speakerName: string; onlyMonthly: boolean }
) {
  let targetPhone = String(params.phoneNumber || '').replace(/\D/g, '');
  let client: any = null;

  if (targetPhone.length >= 8) {
    client = await findClientByExactPhoneDigits(targetPhone);
  } else if (params.clientName || params.phoneSuffix) {
    const matches = await searchClients({ clientName: params.clientName, phoneSuffix: params.phoneSuffix });
    if (matches.length === 1) {
      client = matches[0];
      targetPhone = String(client.phone_number || '').replace(/\D/g, '');
    } else if (matches.length > 1) {
      client = await resolveSingleClientOrAsk(event, params.clientName, params.phoneSuffix);
      if (!client) return;
      targetPhone = String(client.phone_number || '').replace(/\D/g, '');
    } else if (params.phoneSuffix) {
      const leads = await getLeadsNotPurchasedList().catch(() => []);
      const sfx = String(params.phoneSuffix).replace(/\D/g, '');
      const leadMatch = leads.find((l) => l.phoneNumber.endsWith(sfx));
      if (leadMatch) targetPhone = leadMatch.phoneNumber;
    }
  }

  if (targetPhone.length < 8) {
    await replySelf(event, 'De qual contato você quer que eu leia a conversa? Me informe o *nome*, o *número completo* ou os *últimos 4 dígitos*.');
    return;
  }

  if (params.onlyMonthly && client) {
    const rawSubs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
    const monthlySubs = filterMonthlySubs(rawSubs, client.duration_months || 1);
    if (rawSubs.length > 0 && monthlySubs.length === 0) {
      await replySelf(event, 'Oi, Iohanna! 😊 Eu não tenho permissão para compartilhar informações sobre contas não mensais/anuais.');
      return;
    }
  }

  const normalizedPhone = targetPhone.startsWith('55') ? targetPhone : `55${targetPhone}`;
  const jid = `${normalizedPhone}@s.whatsapp.net`;
  let transcript = getChatTranscript(jid);
  const gp = (client?.game_progress || {}) as Record<string, any>;
  if (transcript.length < 3) {
    if (transcript.length > 0) {
      const oldest = transcript[0];
      await requestOnDemandChatHistory({
        jid: oldest.remoteJid || jid,
        anchorMsgId: oldest.id,
        anchorFromMe: oldest.fromMe,
        anchorTimestampMs: oldest.timestampMs,
        count: 25,
        waitMs: 2500
      });
    } else if (gp._client_promo_last_msg_id && gp._client_promo_last_msg_ts) {
      await requestOnDemandChatHistory({
        jid: gp._client_promo_last_jid || jid,
        anchorMsgId: String(gp._client_promo_last_msg_id),
        anchorFromMe: true,
        anchorTimestampMs: Number(gp._client_promo_last_msg_ts) * 1000,
        count: 25,
        waitMs: 2500
      });
    } else if (gp._reactivation_last_msg_id && gp._reactivation_last_msg_ts) {
      await requestOnDemandChatHistory({
        jid: gp._reactivation_last_jid || jid,
        anchorMsgId: String(gp._reactivation_last_msg_id),
        anchorFromMe: true,
        anchorTimestampMs: Number(gp._reactivation_last_msg_ts) * 1000,
        count: 25,
        waitMs: 2500
      });
    }
    transcript = getChatTranscript(jid);
  }

  const labels = getChatLabelsForContact(jid);
  const transcriptLines = transcript.length
    ? transcript
        .slice(-25)
        .map((m) => `[${new Date(m.timestampMs - 3 * 3600 * 1000).toISOString().slice(5, 16).replace('T', ' ')}] ${m.fromMe ? 'EuDorama' : 'Cliente'}: ${[m.mediaLabel, m.text, m.aiSummary ? `[${m.aiSummary}]` : ''].filter(Boolean).join(' ')}`)
        .join('\n')
    : '(Nenhuma mensagem sincronizada do aparelho para este chat até o momento)';

  const prompt = `Você é o assistente administrativo da EuDorama falando com *${params.speakerName}*.
Pedido do admin: "${params.userQuestion}"

Dados do contato:
- Nome: ${client?.client_name || 'Não cadastrado em clients'}
- Telefone: ${formatBrazilianPhone(normalizedPhone)}
- Etiquetas no WhatsApp: ${labels.join(', ') || 'nenhuma'}
- Status no banco: ${!client ? 'Lead/Não cadastrado' : client.deleted ? 'Ex-cliente na lixeira' : `Ativo (${(client.subscriptions || []).length} assinatura(s))`}
- Conversa no WhatsApp (${transcript.length} mensagens carregadas):
${transcriptLines}

Faça um resumo claro do que você entendeu dessa conversa e, se fizer sentido, sugira uma mensagem amigável que o admin pode enviar. Responda APENAS JSON válido: {"replyText": "string"}`;

  const res = await callGeminiAdminJson(prompt, 1200);
  await replySelf(event, res?.replyText || `Encontrei ${transcript.length} mensagem(ns) salvas para ${formatBrazilianPhone(normalizedPhone)} (etiquetas: ${labels.join(', ') || 'nenhuma'}).`);
}

const pendingClientChoicesBySender = new Map<
  string,
  { choices: any[]; expiresAt: number; savedParsed?: any; savedRawText?: string }
>();

async function resolveSingleClientOrAsk(
  event: IncomingWhatsAppMessageEvent,
  clientName?: string | null,
  phoneSuffix?: string | null,
  phoneNumber?: string | null
): Promise<any | null> {
  const historyKey = getHistoryKeyForEvent(event);
  const fullDigits = String(phoneNumber || '').replace(/\D/g, '');
  if (fullDigits.length >= 8) {
    const exact = await findClientByExactPhoneDigits(fullDigits);
    if (exact) {
      pendingClientChoicesBySender.delete(historyKey);
      return exact;
    }
  }

  const effectiveSuffix = phoneSuffix || (fullDigits.length >= 4 ? fullDigits.slice(-4) : null);
  if (!clientName && !effectiveSuffix) {
    await replySelf(event, 'Qual é a cliente? Me informe o *nome* ou os *últimos 4 dígitos do WhatsApp* dela.');
    return null;
  }

  const matches = await searchClients({ clientName, phoneSuffix: effectiveSuffix });
  if (matches.length === 0) {
    const ref = [clientName, effectiveSuffix ? `final ${effectiveSuffix}` : ''].filter(Boolean).join(' / ');
    await replySelf(event, `Não encontrei nenhuma cliente no banco de dados para *${ref}*. Pode conferir o nome ou o final do número?`);
    return null;
  }

  if (matches.length > 1) {
    pendingClientChoicesBySender.set(historyKey, {
      choices: matches.slice(0, 6),
      expiresAt: Date.now() + 10 * 60 * 1000
    });
    const listText = matches
      .slice(0, 6)
      .map((c, idx) => `*${idx + 1}* - ${c.client_name || 'Sem nome'} (${c.phone_number})${c.deleted ? ' [Lixeira]' : ''}`)
      .join('\n');
    await replySelf(
      event,
      `Encontrei *${matches.length}* clientes parecidas:\n\n${listText}\n\nQual delas você quer? Pode me responder com o número (1, 2...) ou o telefone completo.`
    );
    return null;
  }

  pendingClientChoicesBySender.delete(historyKey);
  return matches[0];
}

function parseAdminTargetDate(rawDate: string | null | undefined, rawText: string): Date | null {
  const candidates = [String(rawDate || '').trim(), String(rawText || '').trim()].filter(Boolean);
  for (const src of candidates) {
    const isoMatch = src.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/);
    if (isoMatch) {
      const d = new Date(`${isoMatch[1]}-${isoMatch[2].padStart(2, '0')}-${isoMatch[3].padStart(2, '0')}T12:00:00-03:00`);
      if (!Number.isNaN(d.getTime())) return d;
    }
    // Prioriza barra DD/MM(/YYYY) para nunca confundir com hífen de telefone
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
    // Aceita hífen DD-MM-YYYY apenas quando houver ano explícito de 4 dígitos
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
    // Suporta "pro dia 20" / "para o dia 15" (usa o mês atual de Brasília)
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

async function executeUndoLastMutation(
  event: IncomingWhatsAppMessageEvent,
  params: {
    clientName: string | null;
    phoneNumber: string | null;
    phoneSuffix: string | null;
    onlyMonthly: boolean;
  }
) {
  const stack = loadUndoSnapshots();
  if (stack.length === 0) {
    await replySelf(event, '⚠️ Não encontrei nenhuma alteração recente feita por mim para reverter.');
    return;
  }

  const wantedPhone = String(params.phoneNumber || params.phoneSuffix || '').replace(/\D/g, '');
  const wantedName = String(params.clientName || '').trim().toLowerCase();

  let targetIdx = -1;
  for (let i = stack.length - 1; i >= 0; i--) {
    const item = stack[i];
    const itemDigits = item.phoneNumber.replace(/\D/g, '');
    if (wantedPhone && itemDigits.endsWith(wantedPhone.slice(-8))) {
      targetIdx = i;
      break;
    }
    if (wantedName && item.clientName.toLowerCase().includes(wantedName)) {
      targetIdx = i;
      break;
    }
  }
  if (targetIdx < 0) targetIdx = stack.length - 1;

  const snap = stack[targetIdx];
  const prevSubs = normalizeSubscriptions(snap.previousRow.subscriptions || [], snap.previousRow.duration_months || 1);
  if (params.onlyMonthly && prevSubs.length > 0 && filterMonthlySubs(prevSubs, snap.previousRow.duration_months || 1).length === 0) {
    await replySelf(event, 'Oi, Iohanna! 😊 Eu não tenho permissão para alterar contas não mensais/anuais.');
    return;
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

  if (error) {
    await replySelf(event, `❌ Erro ao reverter no Supabase: ${error.message}`);
    return;
  }

  stack.splice(targetIdx, 1);
  try {
    fs.writeFileSync(UNDO_STACK_FILE, JSON.stringify(stack, null, 2), 'utf-8');
  } catch { }

  const restoredLines = prevSubs.map((s) => {
    const p = s.split('|');
    const dur = Math.max(1, parseInt(p[3] || '1') || 1);
    const exp = calculateExpiry(p[1], dur);
    return `• *${p[0]}*: vence em *${exp.toLocaleDateString('pt-BR')}*`;
  });

  await replySelf(
    event,
    `↩️ *Alteração revertida no banco de dados!*\nCliente: *${snap.clientName}* (${snap.phoneNumber})\nAção desfeita: _${snap.actionLabel}_\n\nEstado restaurado (${snap.previousRow.deleted ? 'Lixeira' : 'Ativa'}):\n${restoredLines.join('\n') || '• Sem assinaturas ativas'}`
  );
}

async function executeUpdateSubscriptionDate(
  event: IncomingWhatsAppMessageEvent,
  client: any,
  params: {
    apps: string[];
    dateType: 'expiry' | 'purchase';
    targetDateStr: string | null;
    rawText: string;
  }
) {
  const targetDate = parseAdminTargetDate(params.targetDateStr, params.rawText);
  if (!targetDate) {
    await replySelf(event, 'Qual é a data desejada? Me informe no formato dia/mês (ex: *20/12* ou *20/12/2026*).');
    return;
  }

  const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  if (subs.length === 0) {
    await replySelf(
      event,
      `A cliente *${client.client_name || client.phone_number}* não possui nenhuma assinatura ativa no momento para alterar a data.`
    );
    return;
  }

  const filterKeys = params.apps.length > 0 ? new Set(params.apps.map((a) => getCanonicalServiceKey(a))) : null;
  const updatedLines: string[] = [];
  let changed = false;

  for (let i = 0; i < subs.length; i++) {
    const parts = subs[i].split('|');
    const canonical = getCanonicalServiceKey(parts[0]);
    if (filterKeys && !filterKeys.has(canonical)) continue;

    const serviceName = CANONICAL_TO_NAME[canonical] || parts[0];
    const duration = Math.max(1, parseInt(parts[3] || String(client.duration_months || 1)) || 1);

    const newStart = new Date(targetDate);
    if (params.dateType === 'expiry') {
      // Vencimento = startDate + (duration * 30 dias) => startDate = targetExpiry - (duration * 30 dias)
      newStart.setDate(newStart.getDate() - duration * 30);
    }

    const newStartIso = newStart.toISOString();
    const resultingExpiry = calculateExpiry(newStartIso, duration);
    const days = getDaysRemaining(resultingExpiry);

    // Atualiza parts[5] (paidAt) junto com newStartIso para que ajustes retroativos de data não contem como venda nova hoje
    subs[i] = `${parts[0]}|${newStartIso}|${parts[2] || '0'}|${duration}|${parts[4] || ''}|${newStartIso}`;
    changed = true;

    updatedLines.push(
      `✅ *${serviceName}* (${duration} mês/es):\n   • Nova data de compra/início: *${newStart.toLocaleDateString('pt-BR')}*\n   • Novo vencimento: *${resultingExpiry.toLocaleDateString('pt-BR')}* (${days >= 0 ? `faltam ${days} dia(s)` : `vencido há ${Math.abs(days)} dia(s)`})`
    );
  }

  if (!changed) {
    await replySelf(
      event,
      `Não encontrei o aplicativo informado na conta de *${client.client_name || client.phone_number}*. Apps atuais: ${subs.map((s) => s.split('|')[0]).join(', ')}.`
    );
    return;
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

  if (error) {
    await replySelf(event, `❌ Erro ao atualizar data no Supabase: ${error.message}`);
    return;
  }

  await replySelf(
    event,
    `📅 *Data atualizada para ${client.client_name || 'Sem nome'}* (${client.phone_number}):\n\n${updatedLines.join('\n\n')}`
  );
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

async function executeAdjustSubscriptionDays(
  event: IncomingWhatsAppMessageEvent,
  client: any,
  params: {
    apps: string[];
    daysDelta: number | null;
    rawText: string;
    onlyMonthly: boolean;
  }
) {
  const delta = parseDaysDeltaFromText(params.daysDelta, params.rawText);
  if (!delta) {
    await replySelf(
      event,
      'Quantos dias você quer adicionar ou remover? (ex: *"adicione 5 dias no Viki"* ou *"remova 3 dias do IQIYI"*)'
    );
    return;
  }

  const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  if (subs.length === 0) {
    await replySelf(
      event,
      `A cliente *${client.client_name || client.phone_number}* não possui assinaturas cadastradas para ajustar dias.`
    );
    return;
  }

  if (params.onlyMonthly) {
    const monthlySubs = filterMonthlySubs(subs, client.duration_months || 1);
    if (monthlySubs.length === 0) {
      await replySelf(
        event,
        'Oi, Iohanna! 😊 Eu não tenho permissão para alterar contas não mensais/anuais.'
      );
      return;
    }
  }

  const filterKeys = params.apps.length > 0 ? new Set(params.apps.map((a) => getCanonicalServiceKey(a))) : null;
  const updatedLines: string[] = [];
  let changed = false;

  for (let i = 0; i < subs.length; i++) {
    const parts = subs[i].split('|');
    const canonical = getCanonicalServiceKey(parts[0]);
    if (filterKeys && !filterKeys.has(canonical)) continue;
    const duration = Math.max(1, parseInt(parts[3] || String(client.duration_months || 1)) || 1);
    if (params.onlyMonthly && duration > 1) continue;

    const serviceName = CANONICAL_TO_NAME[canonical] || parts[0];
    const oldStart = new Date(parts[1]);
    const baseStart = Number.isNaN(oldStart.getTime()) ? new Date() : oldStart;
    const oldExpiry = calculateExpiry(baseStart.toISOString(), duration);

    const newStart = new Date(baseStart);
    newStart.setDate(newStart.getDate() + delta);
    const newStartIso = newStart.toISOString();
    const newExpiry = calculateExpiry(newStartIso, duration);
    const daysLeft = getDaysRemaining(newExpiry);

    subs[i] = `${parts[0]}|${newStartIso}|${parts[2] || '0'}|${duration}|${parts[4] || ''}|${parts[5] || newStartIso}`;
    changed = true;

    const signStr = delta > 0 ? `+${delta}` : `${delta}`;
    updatedLines.push(
      `✅ *${serviceName}* (${signStr} dia(s)):\n   • Vencimento anterior: *${oldExpiry.toLocaleDateString('pt-BR')}*\n   • Novo vencimento: *${newExpiry.toLocaleDateString('pt-BR')}* (${daysLeft >= 0 ? `faltam ${daysLeft} dia(s)` : `vencido há ${Math.abs(daysLeft)} dia(s)`})`
    );
  }

  if (!changed) {
    await replySelf(
      event,
      `Não encontrei o aplicativo solicitado na conta de *${client.client_name || client.phone_number}*. Apps atuais: ${subs.map((s) => s.split('|')[0]).join(', ')}.`
    );
    return;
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

  if (error) {
    await replySelf(event, `❌ Erro ao salvar ajuste de dias no Supabase: ${error.message}`);
    return;
  }

  const hasUnpaidDueOrSoon = subs.some((s) => {
    const p = s.split('|');
    const dur = parseInt(p[3] || String(client.duration_months || 1)) || 1;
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

  if (!hasUnpaidDueOrSoon && client.phone_number) {
    if (hasChatOrMessageLabel(client.phone_number, 'Cobrança')) {
      await removeChatLabelByName(client.phone_number, 'Cobrança');
    }
    if (hasChatOrMessageLabel(client.phone_number, 'Cobranças')) {
      await removeChatLabelByName(client.phone_number, 'Cobranças');
    }
  }

  await replySelf(
    event,
    `⏱️ *Dias ajustados para ${client.client_name || 'Sem nome'}* (${client.phone_number}):\n\n${updatedLines.join('\n\n')}`
  );
}

async function executeUpdateClientProfile(
  event: IncomingWhatsAppMessageEvent,
  client: any,
  params: {
    apps: string[];
    newClientName: string | null;
    newPhoneNumber: string | null;
    toleranceDateStr: string | null;
    clearTolerance: boolean;
    newDurationMonths: number | null;
    observationText: string | null;
    clearObservation: boolean;
    restoreFromTrash: boolean;
    swapCredential: boolean;
    targetCredentialEmail: string | null;
    rawText: string;
    onlyMonthly: boolean;
  }
) {
  const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  if (params.onlyMonthly) {
    const monthlySubs = filterMonthlySubs(subs, client.duration_months || 1);
    if ((subs.length > 0 && monthlySubs.length === 0) || (params.newDurationMonths && params.newDurationMonths > 1)) {
      await replySelf(
        event,
        'Oi, Iohanna! 😊 Eu não tenho permissão para alterar contas não mensais/anuais.'
      );
      return;
    }
  }

  const updatePayload: Record<string, any> = {};
  const nextProgress: Record<string, any> = { ...(client.game_progress || {}) };
  const nextManual: Record<string, string> = { ...(client.manual_credentials || {}) };
  const changes: string[] = [];
  let subsModified = false;
  let progressModified = false;
  let manualModified = false;

  if (params.newClientName && params.newClientName.trim()) {
    const formattedName = formatClientDisplayName(params.newClientName);
    updatePayload.client_name = formattedName;
    changes.push(`👤 *Nome:* ${client.client_name || 'Sem nome'} → *${formattedName}*`);
  }

  if (params.newPhoneNumber) {
    const cleanDigits = String(params.newPhoneNumber).replace(/\D/g, '');
    if (cleanDigits.length >= 10) {
      const conflict = await findClientByExactPhoneDigits(cleanDigits);
      if (conflict && conflict.id !== client.id) {
        await replySelf(
          event,
          `⚠️ Já existe outro cadastro usando o número *${conflict.phone_number}* (*${conflict.client_name || 'Sem nome'}*).`
        );
        return;
      }
      const formattedPhone = formatBrazilianPhone(cleanDigits);
      updatePayload.phone_number = formattedPhone;
      changes.push(`📱 *Telefone:* ${client.phone_number} → *${formattedPhone}*`);
    }
  }

  if (params.restoreFromTrash) {
    updatePayload.deleted = false;
    delete nextProgress._manual_deleted;
    delete nextProgress._deleted_at;
    progressModified = true;
    changes.push(`♻️ *Restaurada da lixeira* para clientes ativas`);
  }

  if (params.clearObservation) {
    delete nextProgress._observation;
    progressModified = true;
    changes.push(`📝 *Observação removida*`);
  } else if (params.observationText && params.observationText.trim()) {
    nextProgress._observation = params.observationText.trim();
    progressModified = true;
    changes.push(`📝 *Observação salva:* "${params.observationText.trim()}"`);
  }

  const filterKeys = params.apps.length > 0 ? new Set(params.apps.map((a) => getCanonicalServiceKey(a))) : null;

  if (params.clearTolerance || params.toleranceDateStr) {
    const parsedTol = params.clearTolerance ? null : parseAdminTargetDate(params.toleranceDateStr, params.rawText);
    if (!params.clearTolerance && !parsedTol) {
      await replySelf(event, 'Qual é a data de tolerância desejada? Informe no formato dia/mês (ex: *15/12*).');
      return;
    }
    const tolIsoDate = parsedTol
      ? `${parsedTol.getFullYear()}-${String(parsedTol.getMonth() + 1).padStart(2, '0')}-${String(parsedTol.getDate()).padStart(2, '0')}`
      : '';
    for (let i = 0; i < subs.length; i++) {
      const parts = subs[i].split('|');
      const canonical = getCanonicalServiceKey(parts[0]);
      if (filterKeys && !filterKeys.has(canonical)) continue;
      subs[i] = `${parts[0]}|${parts[1]}|${parts[2] || '0'}|${parts[3] || '1'}|${tolIsoDate}|${parts[5] || parts[1]}`;
      subsModified = true;
      const appLabel = CANONICAL_TO_NAME[canonical] || parts[0];
      changes.push(
        parsedTol
          ? `⏳ *Tolerância (${appLabel}):* até *${parsedTol.toLocaleDateString('pt-BR')}*`
          : `⏳ *Tolerância (${appLabel}):* removida`
      );
    }
  }

  if (params.newDurationMonths && params.newDurationMonths >= 1) {
    const newDur = Math.max(1, Math.trunc(params.newDurationMonths));
    for (let i = 0; i < subs.length; i++) {
      const parts = subs[i].split('|');
      const canonical = getCanonicalServiceKey(parts[0]);
      if (filterKeys && !filterKeys.has(canonical)) continue;
      subs[i] = `${parts[0]}|${parts[1]}|${parts[2] || '0'}|${newDur}|${parts[4] || ''}|${parts[5] || parts[1]}`;
      subsModified = true;
      const appLabel = CANONICAL_TO_NAME[canonical] || parts[0];
      const newExp = calculateExpiry(parts[1], newDur);
      changes.push(
        `📆 *Duração (${appLabel}):* alterada para *${newDur} mês(es)* (vence em *${newExp.toLocaleDateString('pt-BR')}*)`
      );
    }
    if (!filterKeys) {
      updatePayload.duration_months = newDur;
    }
  }

  if (params.swapCredential || (params.targetCredentialEmail && params.targetCredentialEmail.trim())) {
    const [{ data: credsData }, { data: clientsData }] = await Promise.all([
      supabase.from('credentials').select('id,service,email,password,is_visible'),
      supabase.from('clients').select('id,manual_credentials').eq('deleted', false)
    ]);
    const allCreds = (Array.isArray(credsData) ? credsData : []).filter(
      (c: any) => !String(c.email || '').toLowerCase().includes('demo')
    );
    const activeClients = Array.isArray(clientsData) ? clientsData : [];

    if (params.targetCredentialEmail && params.targetCredentialEmail.trim()) {
      const wantedEmail = params.targetCredentialEmail.trim().toLowerCase();
      const matchedCred = allCreds.find((c: any) => String(c.email || '').trim().toLowerCase() === wantedEmail);
      if (!matchedCred) {
        await replySelf(event, `❌ Não encontrei nenhuma credencial cadastrada com o e-mail *${params.targetCredentialEmail}*.`);
        return;
      }
      const canonical = getCanonicalServiceKey(matchedCred.service);
      const serviceName = CANONICAL_TO_NAME[canonical] || matchedCred.service;
      nextManual[canonical] = matchedCred.id;
      nextManual[serviceName] = matchedCred.id;
      manualModified = true;
      changes.push(`🔑 *Credencial (${serviceName}):* vinculada para \`${matchedCred.email}\` | senha \`${matchedCred.password}\``);
    } else {
      const targetAppKeys =
        params.apps.length > 0
          ? params.apps.map((a) => getCanonicalServiceKey(a))
          : Array.from(new Set(subs.map((s) => getCanonicalServiceKey(s.split('|')[0]))));
      for (const canonical of targetAppKeys) {
        const serviceName = CANONICAL_TO_NAME[canonical] || canonical;
        const currentCredId = getAssignedCredId(nextManual, serviceName);
        const candidates = allCreds.filter(
          (c: any) => c.is_visible && getCanonicalServiceKey(c.service) === canonical && c.id !== currentCredId
        );
        if (candidates.length === 0) {
          changes.push(`⚠️ *${serviceName}:* não há outra credencial visível diferente da atual para trocar.`);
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
        changes.push(`🔄 *Credencial trocada (${serviceName}):* \`${chosen.email}\` | senha \`${chosen.password}\``);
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
    await replySelf(
      event,
      `O que você gostaria de alterar no cadastro de *${client.client_name || client.phone_number}*? Posso mudar nome, telefone, dias, datas, tolerância, duração, observação, credencial ou restaurar da lixeira.`
    );
    return;
  }

  recordClientUndoSnapshot(client, 'Edição de cadastro/perfil');
  const { error } = await supabase.from('clients').update(updatePayload).eq('id', client.id);
  if (error) {
    await replySelf(event, `❌ Erro ao atualizar cadastro no Supabase: ${error.message}`);
    return;
  }

  await replySelf(
    event,
    `✅ *Cadastro de ${updatePayload.client_name || client.client_name || 'Sem nome'} (${updatePayload.phone_number || client.phone_number}) atualizado:*\n\n${changes.join('\n')}`
  );
}

async function executeSendToClient(
  event: IncomingWhatsAppMessageEvent,
  params: {
    chosenClient: any | null;
    clientName: string | null;
    phoneNumber: string | null;
    phoneSuffix: string | null;
    apps: string[];
    sendMode: 'credentials' | 'custom_message';
    easyCopy: boolean;
    customClientMessage: string | null;
    targetCredentialEmail: string | null;
    onlyMonthly: boolean;
  }
) {
  let client = params.chosenClient;
  let targetPhone = String(params.phoneNumber || '').replace(/\D/g, '');

  if (!client) {
    if (targetPhone.length >= 10) {
      client = await findClientByExactPhoneDigits(targetPhone);
    } else if (params.clientName || params.phoneSuffix) {
      client = await resolveSingleClientOrAsk(event, params.clientName, params.phoneSuffix, params.phoneNumber);
      if (!client) return;
    }
  }

  if (client && !targetPhone) {
    targetPhone = String(client.phone_number || '').replace(/\D/g, '');
  }

  if (targetPhone.length < 10) {
    await replySelf(
      event,
      'Para qual cliente ou número de WhatsApp devo enviar? Informe o *nome*, o *número com DDD* ou os *últimos 4 dígitos*.'
    );
    return;
  }

  if (params.onlyMonthly && client) {
    const rawSubs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
    const monthlySubs = filterMonthlySubs(rawSubs, client.duration_months || 1);
    if (rawSubs.length > 0 && monthlySubs.length === 0) {
      await replySelf(event, 'Oi, Iohanna! 😊 Eu não tenho permissão para gerenciar contas não mensais/anuais.');
      return;
    }
  }

  const displayPhone = client?.phone_number || formatBrazilianPhone(targetPhone);
  const rawName = String(client?.client_name || '').trim();
  const firstName = rawName && !/sem nome|cliente whatsapp/i.test(rawName) ? rawName.split(/\s+/)[0] : '';

  if (params.sendMode === 'custom_message' && params.customClientMessage && params.customClientMessage.trim()) {
    const msg = params.customClientMessage.trim();
    const sent = await sendWhatsAppTextMessage(targetPhone, msg);
    if (!sent.success) {
      await replySelf(event, `❌ Falha ao enviar mensagem para *${displayPhone}*: ${sent.error || 'erro desconhecido'}`);
      return;
    }
    await replySelf(
      event,
      `📨 *Mensagem enviada para ${rawName || displayPhone}* (${displayPhone}):\n\n"${msg}"`
    );
    return;
  }

  // Envio de credenciais (fácil de copiar e colar: e-mail e senha em mensagens limpas separadas!)
  const [{ data: credsData }, { data: clientsData }] = await Promise.all([
    supabase.from('credentials').select('id,service,email,password,is_visible'),
    supabase.from('clients').select('id,manual_credentials').eq('deleted', false)
  ]);
  const allCreds = (Array.isArray(credsData) ? credsData : []).filter(
    (c: any) => !String(c.email || '').toLowerCase().includes('demo')
  );
  const activeClients = Array.isArray(clientsData) ? clientsData : [];

  let targetKeys: string[] = params.apps.map((a) => getCanonicalServiceKey(a));
  if (targetKeys.length === 0 && client) {
    const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
    targetKeys = Array.from(new Set(subs.map((s) => getCanonicalServiceKey(s.split('|')[0]))));
  }

  if (targetKeys.length === 0 && !params.targetCredentialEmail) {
    await replySelf(
      event,
      `Qual aplicativo devo enviar para *${rawName || displayPhone}*? (*Viki Pass*, *IQIYI*, *WeTV*, *Kocowa+*, *DramaBox* ou *Youku*)`
    );
    return;
  }

  const credsToSend: Array<{ appLabel: string; email: string; password: string }> = [];

  if (params.targetCredentialEmail && params.targetCredentialEmail.trim()) {
    const found = allCreds.find(
      (c: any) => String(c.email || '').trim().toLowerCase() === params.targetCredentialEmail!.trim().toLowerCase()
    );
    if (!found) {
      await replySelf(event, `❌ Credencial *${params.targetCredentialEmail}* não encontrada no sistema.`);
      return;
    }
    const canonical = getCanonicalServiceKey(found.service);
    credsToSend.push({
      appLabel: CANONICAL_TO_NAME[canonical] || found.service,
      email: found.email,
      password: found.password
    });
  } else {
    for (const key of targetKeys) {
      const appLabel = CANONICAL_TO_NAME[key] || key;
      let chosenCred: any = null;
      if (client) {
        const assignedId = getAssignedCredId(client.manual_credentials, appLabel);
        if (assignedId) chosenCred = allCreds.find((c: any) => c.id === assignedId) || null;
      }
      if (!chosenCred) {
        const visibleServiceCreds = allCreds.filter(
          (c: any) => c.is_visible && getCanonicalServiceKey(c.service) === key
        );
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
      if (chosenCred) {
        credsToSend.push({ appLabel, email: chosenCred.email, password: chosenCred.password });
      }
    }
  }

  if (credsToSend.length === 0) {
    await replySelf(event, `❌ Nenhuma credencial encontrada para enviar a *${rawName || displayPhone}*.`);
    return;
  }

  const sentSummary: string[] = [];
  for (const item of credsToSend) {
    const intro = `Olá${firstName ? `, ${firstName}` : ''}! 🌸 Seguem os seus dados de acesso do *${item.appLabel}* (enviei o e-mail e a senha separados abaixo para você só tocar, copiar e colar facilmente):`;
    const r1 = await sendWhatsAppTextMessage(targetPhone, intro);
    if (!r1.success) {
      await replySelf(event, `❌ Falha ao enviar acesso para *${displayPhone}*: ${r1.error || 'erro desconhecido'}`);
      return;
    }
    await new Promise((r) => setTimeout(r, 550));
    await sendWhatsAppTextMessage(targetPhone, String(item.email).trim());
    await new Promise((r) => setTimeout(r, 550));
    await sendWhatsAppTextMessage(targetPhone, String(item.password).trim());
    await new Promise((r) => setTimeout(r, 400));
    sentSummary.push(`• *${item.appLabel}*: \`${item.email}\` | \`${item.password}\``);
  }

  await replySelf(
    event,
    `✅ *Acessos enviados (prontos para copiar e colar) para ${rawName || displayPhone}* (${displayPhone}):\n\n${sentSummary.join('\n')}`
  );
}

async function executeManageSystemCredential(
  event: IncomingWhatsAppMessageEvent,
  params: {
    speakerName: string;
    credentialMode: 'update_password' | 'create' | 'toggle_visibility' | 'renew_cycle' | 'delete';
    apps: string[];
    credentialEmail: string | null;
    newPassword: string | null;
    isVisible: boolean | null;
    targetDateStr: string | null;
    rawText: string;
  }
) {
  if (params.speakerName !== 'Orion') {
    await replySelf(event, 'Oi, Iohanna! 😊 Alterações globais nas contas/credenciais do sistema são restritas ao Orion.');
    return;
  }

  const email = String(params.credentialEmail || '').trim().toLowerCase();
  if (!email || !email.includes('@')) {
    await replySelf(event, 'Qual é o *e-mail* da credencial do sistema que você quer gerenciar?');
    return;
  }

  if (params.credentialMode === 'create') {
    const appKey = params.apps[0] ? getCanonicalServiceKey(params.apps[0]) : null;
    if (!appKey) {
      await replySelf(event, `De qual aplicativo é a nova credencial *${email}*? (Viki Pass, IQIYI, WeTV, Kocowa+, DramaBox ou Youku)`);
      return;
    }
    if (!params.newPassword || !params.newPassword.trim()) {
      await replySelf(event, `Qual é a *senha* da nova credencial *${email}*?`);
      return;
    }
    const serviceName = CANONICAL_TO_NAME[appKey] || appKey;
    const { data: existing } = await supabase.from('credentials').select('id,email,service').ilike('email', email).maybeSingle();
    if (existing) {
      await replySelf(event, `⚠️ Já existe uma credencial com o e-mail *${existing.email}* (*${existing.service}*). Se quiser alterar a senha, é só pedir!`);
      return;
    }
    const nowIso = new Date().toISOString();
    const { error } = await supabase.from('credentials').insert({
      service: serviceName,
      email,
      password: params.newPassword.trim(),
      published_at: nowIso,
      is_visible: params.isVisible ?? true
    });
    if (error) {
      await replySelf(event, `❌ Erro ao criar credencial no Supabase: ${error.message}`);
      return;
    }
    await replySelf(
      event,
      `🆕 *Nova credencial cadastrada no sistema!*\n\n• App: *${serviceName}*\n• E-mail: \`${email}\`\n• Senha: \`${params.newPassword.trim()}\`\n• Visível: *${(params.isVisible ?? true) ? 'Sim' : 'Não'}*`
    );
    return;
  }

  const { data: cred, error: fetchErr } = await supabase
    .from('credentials')
    .select('id,service,email,password,published_at,is_visible')
    .ilike('email', email)
    .maybeSingle();

  if (fetchErr || !cred) {
    await replySelf(event, `❌ Não encontrei nenhuma credencial no banco com o e-mail *${email}*.`);
    return;
  }

  if (params.credentialMode === 'delete') {
    const { error } = await supabase.from('credentials').delete().eq('id', cred.id);
    if (error) {
      await replySelf(event, `❌ Erro ao excluir credencial: ${error.message}`);
      return;
    }
    await replySelf(event, `🗑️ Credencial \`${cred.email}\` (*${cred.service}*) excluída do sistema.`);
    return;
  }

  const updateFields: Record<string, any> = {};
  const summary: string[] = [];

  if (params.newPassword && params.newPassword.trim()) {
    updateFields.password = params.newPassword.trim();
    summary.push(`🔑 *Nova senha:* \`${params.newPassword.trim()}\` (anterior: \`${cred.password}\`)`);
  }
  if (typeof params.isVisible === 'boolean') {
    updateFields.is_visible = params.isVisible;
    summary.push(`👁️ *Visibilidade:* *${params.isVisible ? 'Visível (ativa para distribuição)' : 'Oculta'}*`);
  }
  if (params.credentialMode === 'renew_cycle' || params.targetDateStr) {
    const cycleDate = parseAdminTargetDate(params.targetDateStr, params.rawText) || new Date();
    updateFields.published_at = cycleDate.toISOString();
    summary.push(`🔄 *Ciclo da conta renovado em:* *${cycleDate.toLocaleDateString('pt-BR')}*`);
  }

  if (Object.keys(updateFields).length === 0) {
    await replySelf(
      event,
      `O que você deseja alterar na credencial \`${cred.email}\` (*${cred.service}*)? Posso mudar a senha, renovar o ciclo de validade, ocultar/exibir ou excluir.`
    );
    return;
  }

  const { error } = await supabase.from('credentials').update(updateFields).eq('id', cred.id);
  if (error) {
    await replySelf(event, `❌ Erro ao atualizar credencial no Supabase: ${error.message}`);
    return;
  }

  await replySelf(
    event,
    `✅ *Credencial ${cred.service} atualizada* (\`${cred.email}\`):\n\n${summary.join('\n')}`
  );
}

async function executeManageChatLabel(
  event: IncomingWhatsAppMessageEvent,
  params: {
    chosenClient: any | null;
    clientName: string | null;
    phoneNumber: string | null;
    phoneSuffix: string | null;
    targetLabel: string | null;
    labelAction: 'add' | 'remove';
    onlyMonthly: boolean;
  }
) {
  const labelName = String(params.targetLabel || '').trim();
  if (!labelName) {
    await replySelf(event, 'Qual é o nome da *etiqueta* que você quer aplicar ou remover? (ex: *ACOMPANHAR*, *Cobrança*, *Atenção*)');
    return;
  }

  let client = params.chosenClient;
  let targetPhone = String(params.phoneNumber || '').replace(/\D/g, '');

  if (!client) {
    if (targetPhone.length >= 10) {
      client = await findClientByExactPhoneDigits(targetPhone);
    } else {
      client = await resolveSingleClientOrAsk(event, params.clientName, params.phoneSuffix, params.phoneNumber);
      if (!client) return;
    }
  }
  if (client && !targetPhone) {
    targetPhone = String(client.phone_number || '').replace(/\D/g, '');
  }
  if (targetPhone.length < 10) {
    await replySelf(event, 'Em qual cliente ou número devo mexer na etiqueta? Informe o *nome* ou o *WhatsApp*.');
    return;
  }

  if (params.onlyMonthly && client) {
    const rawSubs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
    const monthlySubs = filterMonthlySubs(rawSubs, client.duration_months || 1);
    if (rawSubs.length > 0 && monthlySubs.length === 0) {
      await replySelf(event, 'Oi, Iohanna! 😊 Eu não tenho permissão para gerenciar contas não mensais/anuais.');
      return;
    }
  }

  const normalizedPhone = targetPhone.startsWith('55') ? targetPhone : `55${targetPhone}`;
  const existingTranscript = getChatTranscript(normalizedPhone);
  const jid = existingTranscript[existingTranscript.length - 1]?.remoteJid || `${normalizedPhone}@s.whatsapp.net`;

  if (params.labelAction === 'remove') {
    await removeChatLabelByName(jid, labelName);
    await replySelf(
      event,
      `🏷️ Etiqueta *${labelName}* removida de *${client?.client_name || formatBrazilianPhone(normalizedPhone)}* (${formatBrazilianPhone(normalizedPhone)}).`
    );
  } else {
    await applyChatLabelByName(jid, labelName);
    await replySelf(
      event,
      `🏷️ Etiqueta *${labelName}* aplicada em *${client?.client_name || formatBrazilianPhone(normalizedPhone)}* (${formatBrazilianPhone(normalizedPhone)}).`
    );
  }
}

async function executeUpdateSchedulerConfig(
  event: IncomingWhatsAppMessageEvent,
  params: {
    speakerName: string;
    schedulerPatch: SchedulerConfigPatch | null;
  }
) {
  if (params.speakerName !== 'Orion') {
    await replySelf(event, 'Oi, Iohanna! 😊 As configurações globais do agendador automático são restritas ao Orion.');
    return;
  }
  const patch = params.schedulerPatch || {};
  const keys = Object.keys(patch).filter((k) => (patch as any)[k] !== null && (patch as any)[k] !== undefined);
  if (keys.length === 0) {
    const st = getSchedulerState();
    await replySelf(
      event,
      `⚙️ *Configuração atual do Agendador:*\n• Cobranças ativas: *${st.enabled ? 'Sim' : 'Pausadas'}* (Lembrete: ${st.enableReminder ? 'ON' : 'OFF'} | Vence Hoje: ${st.enableDue ? 'ON' : 'OFF'} | Vencido: ${st.enableFollowup ? 'ON' : 'OFF'})\n• Reativação Lixeira: *${st.enableReactivation ? 'ON' : 'OFF'}* (limite: *${st.reactivationDailyLimit}/dia* | Etapa 2: ${fmtBrl(st.reactivationStep2Price)} | Etapa 3: ${fmtBrl(st.reactivationStep3Price)})\n• Promoção Cliente: *${st.enableClientPromo ? 'ON' : 'OFF'}* (limite: *${st.clientPromoDailyLimit}/dia* | Desconto combo: *${st.clientPromoDiscountPercent}%*)`
    );
    return;
  }

  const cleanPatch: SchedulerConfigPatch = {};
  for (const k of keys) {
    (cleanPatch as any)[k] = (patch as any)[k];
  }
  updateSchedulerConfig(cleanPatch);
  const st = getSchedulerState();

  await replySelf(
    event,
    `⚙️ *Agendador atualizado com sucesso!*\n\n• Cobranças automáticas: *${st.enabled ? 'ATIVAS' : 'PAUSADAS'}* (Lembrete: ${st.enableReminder ? 'ON' : 'OFF'} | Vence Hoje: ${st.enableDue ? 'ON' : 'OFF'} | Vencido: ${st.enableFollowup ? 'ON' : 'OFF'})\n• Reativação (Lixeira): *${st.enableReactivation ? 'ON' : 'OFF'}* — limite *${st.reactivationDailyLimit}/dia* (${fmtBrl(st.reactivationStep2Price)} / ${fmtBrl(st.reactivationStep3Price)})\n• Promoção Cliente: *${st.enableClientPromo ? 'ON' : 'OFF'}* — limite *${st.clientPromoDailyLimit}/dia* (combo *${st.clientPromoDiscountPercent}% OFF*)`
  );
}

async function executeAddOrRenewApps(
  event: IncomingWhatsAppMessageEvent,
  client: any,
  apps: string[],
  durationMonths: number,
  mode: 'add' | 'renew'
) {
  const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  const nextManual: Record<string, string> = { ...(client.manual_credentials || {}) };
  const progress = { ...(client.game_progress || {}) };
  delete progress._manual_deleted;
  delete progress._deleted_at;

  const { data: credsData } = await supabase
    .from('credentials')
    .select('id,service,email,password,published_at,is_visible')
    .eq('is_visible', true);
  const allCreds = (credsData || []).filter((c: any) => !String(c.email || '').toLowerCase().includes('demo'));

  const { data: allClientsData } = await supabase
    .from('clients')
    .select('id,deleted,manual_credentials')
    .eq('deleted', false);
  const activeClients = Array.isArray(allClientsData) ? allClientsData : [];

  const now = new Date();
  const months = Math.max(1, Number(durationMonths || 1));
  const summaryLines: string[] = [];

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
      const paidNowIso = now.toISOString();
      subs[existingIdx] = `${parts[0]}|${nextIso}|0|${months}||${paidNowIso}`;
      newExpiry = calculateExpiry(nextIso, months);
      actionVerb = 'Renovado';
    } else if (existingIdx >= 0 && mode === 'add') {
      const parts = subs[existingIdx].split('|');
      const curExpiry = calculateExpiry(parts[1], parseInt(parts[3] || '1') || 1);
      const daysLeft = getDaysRemaining(curExpiry);
      if (daysLeft >= 0) {
        newExpiry = curExpiry;
        actionVerb = 'Já estava ativo';
      } else {
        const nowIso = now.toISOString();
        subs[existingIdx] = `${parts[0]}|${nowIso}|0|${months}||${nowIso}`;
        newExpiry = calculateExpiry(nowIso, months);
        actionVerb = 'Reativado';
      }
    } else {
      const nowIso = now.toISOString();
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
      let minCount = Infinity;
      serviceCreds.forEach((c: any) => {
        const cnt = counts.get(c.id) || 0;
        if (cnt < minCount) minCount = cnt;
      });
      const leastCreds = serviceCreds.filter((c: any) => (counts.get(c.id) || 0) === minCount);
      chosenCred = leastCreds[Math.floor(Math.random() * leastCreds.length)];
      if (chosenCred) {
        nextManual[canonical] = chosenCred.id;
        nextManual[serviceName] = chosenCred.id;
      }
    }

    const credTxt = chosenCred
      ? `\n   📧 ${chosenCred.email} | 🔑 ${chosenCred.password}`
      : '\n   ⚠️ Nenhuma credencial visível cadastrada para este app.';
    summaryLines.push(`✅ *${serviceName}* (${actionVerb}) — vence em *${newExpiry.toLocaleDateString('pt-BR')}*${credTxt}`);
  }

  recordClientUndoSnapshot(client, `${mode === 'renew' ? 'Renovação' : 'Adição'} de app (${apps.join(', ')})`);

  const { error } = await supabase
    .from('clients')
    .update({
      subscriptions: subs,
      deleted: false,
      manual_credentials: nextManual,
      game_progress: progress
    })
    .eq('id', client.id);

  if (error) {
    await replySelf(event, `❌ Erro ao salvar no Supabase: ${error.message}`);
    return;
  }

  const hasUnpaidDueOrSoon = subs.some((s) => {
    const p = s.split('|');
    const start = p[1] || '';
    const dur = parseInt(p[3] || String(client.duration_months || 1)) || 1;
    const tol = p[4] || '';
    if (tol) {
      const tolDate = new Date(tol);
      if (!Number.isNaN(tolDate.getTime())) {
        tolDate.setHours(23, 59, 59, 999);
        if (tolDate.getTime() >= Date.now()) return false;
      }
    }
    const exp = calculateExpiry(start, dur);
    return getDaysRemaining(exp) <= 5;
  });

  if (!hasUnpaidDueOrSoon && client.phone_number) {
    if (hasChatOrMessageLabel(client.phone_number, 'Cobrança')) {
      await removeChatLabelByName(client.phone_number, 'Cobrança');
    }
    if (hasChatOrMessageLabel(client.phone_number, 'Cobranças')) {
      await removeChatLabelByName(client.phone_number, 'Cobranças');
    }
  }

  await replySelf(
    event,
    `Feito! Cadastro de *${client.client_name || 'Sem nome'}* (${client.phone_number}) atualizado:\n\n${summaryLines.join('\n\n')}`
  );
}

async function executeMoveToTrash(event: IncomingWhatsAppMessageEvent, client: any) {
  if (client.deleted) {
    await replySelf(event, `A cliente *${client.client_name || 'Sem nome'}* (${client.phone_number}) já está na *Lixeira*.`);
    return;
  }

  const nextProgress = {
    ...(client.game_progress || {}),
    _manual_deleted: true,
    _deleted_at: new Date().toISOString()
  };

  recordClientUndoSnapshot(client, 'Mover cliente para a lixeira');

  const { error } = await supabase
    .from('clients')
    .update({
      deleted: true,
      game_progress: nextProgress
    })
    .eq('id', client.id);

  if (error) {
    await replySelf(event, `❌ Erro ao mover para a lixeira: ${error.message}`);
    return;
  }

  await replySelf(
    event,
    `🗑️ Cliente *${client.client_name || 'Sem nome'}* (${client.phone_number}) movida para a *Lixeira* com sucesso!`
  );
}

async function executeRemoveApps(event: IncomingWhatsAppMessageEvent, client: any, apps: string[]) {
  const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  const removeKeys = new Set(apps.map((a) => getCanonicalServiceKey(a)));
  const remaining = subs.filter((s) => !removeKeys.has(getCanonicalServiceKey(s.split('|')[0])));

  if (remaining.length === subs.length) {
    await replySelf(event, `A cliente *${client.client_name || client.phone_number}* não tinha nenhum desses apps cadastrados.`);
    return;
  }

  recordClientUndoSnapshot(client, `Remoção de app (${apps.join(', ')})`);

  const { error } = await supabase
    .from('clients')
    .update({ subscriptions: remaining })
    .eq('id', client.id);

  if (error) {
    await replySelf(event, `❌ Erro ao remover app no Supabase: ${error.message}`);
    return;
  }

  await replySelf(
    event,
    `✅ Removido(s) de *${client.client_name || client.phone_number}*: ${apps.map((a) => CANONICAL_TO_NAME[getCanonicalServiceKey(a)] || a).join(', ')}.`
  );
}

function filterMonthlySubs(subs: string[], defaultDuration: number): string[] {
  return subs.filter((s) => (parseInt(s.split('|')[3] || String(defaultDuration || 1)) || 1) === 1);
}

async function executeGetCredentials(
  event: IncomingWhatsAppMessageEvent,
  client: any,
  apps: string[],
  onlyMonthly = false
) {
  const allSubs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  const subs = onlyMonthly ? filterMonthlySubs(allSubs, client.duration_months || 1) : allSubs;
  const { data: credsData } = await supabase
    .from('credentials')
    .select('id,service,email,password,is_visible');
  const allCreds = credsData || [];

  const targetKeys =
    apps.length > 0
      ? apps.map((a) => getCanonicalServiceKey(a))
      : Array.from(new Set(subs.map((s) => getCanonicalServiceKey(s.split('|')[0]))));

  if (targetKeys.length === 0) {
    await replySelf(event, `A cliente *${client.client_name || client.phone_number}* não possui assinaturas/credenciais vinculadas.`);
    return;
  }

  const lines: string[] = [];
  for (const key of targetKeys) {
    const label = CANONICAL_TO_NAME[key] || key;
    const credId = getAssignedCredId(client.manual_credentials, label);
    const found = credId ? allCreds.find((c: any) => c.id === credId) : null;
    if (found) {
      lines.push(`🎬 *${label}*\n   📧 E-mail: \`${found.email}\`\n   🔑 Senha: \`${found.password}\``);
    } else {
      lines.push(`🎬 *${label}*: sem credencial vinculada no cadastro dela.`);
    }
  }

  await replySelf(
    event,
    `Credenciais de *${client.client_name || 'Sem nome'}* (${client.phone_number}):\n\n${lines.join('\n\n')}`
  );
}

async function executeGetAppCredential(
  event: IncomingWhatsAppMessageEvent,
  params: {
    apps: string[];
    selectionMode: 'least_used' | 'random';
  }
) {
  const targetAppRaw = params.apps[0];
  if (!targetAppRaw) {
    await replySelf(
      event,
      'De qual aplicativo você quer uma credencial disponível? (*Viki Pass*, *IQIYI*, *WeTV*, *Kocowa+*, *DramaBox* ou *Youku*)'
    );
    return;
  }

  const canonical = getCanonicalServiceKey(targetAppRaw);
  const appLabel = CANONICAL_TO_NAME[canonical] || targetAppRaw;

  const [{ data: credsData }, { data: clientsData }] = await Promise.all([
    supabase
      .from('credentials')
      .select('id,service,email,password,published_at,is_visible')
      .eq('is_visible', true),
    supabase
      .from('clients')
      .select('id,manual_credentials')
      .eq('deleted', false)
  ]);

  const serviceCreds = (Array.isArray(credsData) ? credsData : []).filter(
    (c: any) =>
      getCanonicalServiceKey(c.service) === canonical &&
      !String(c.email || '').toLowerCase().includes('demo')
  );

  if (serviceCreds.length === 0) {
    await replySelf(event, `Nenhuma credencial visível cadastrada para *${appLabel}* no momento.`);
    return;
  }

  const activeClients = Array.isArray(clientsData) ? clientsData : [];
  const counts = new Map<string, number>();
  for (const cred of serviceCreds) counts.set(String(cred.id), 0);

  for (const row of activeClients) {
    const cid = getAssignedCredId(row.manual_credentials, appLabel);
    if (cid && counts.has(cid)) {
      counts.set(cid, (counts.get(cid) || 0) + 1);
    }
  }

  const cap = getCapacityLimit(appLabel);
  const ranked = serviceCreds
    .map((cred: any) => ({
      cred,
      used: counts.get(String(cred.id)) || 0,
      daysLeft: cred.published_at ? getAccountDaysRemaining(cred.published_at, appLabel) : null
    }))
    .sort((a, b) => a.used - b.used);

  let chosen: (typeof ranked)[number];
  if (params.selectionMode === 'random') {
    const available = ranked.filter((r) => cap >= 999 || r.used < cap);
    const pool = available.length > 0 ? available : ranked.filter((r) => r.used === ranked[0].used);
    chosen = pool[Math.floor(Math.random() * pool.length)];
  } else {
    const minUsed = ranked[0].used;
    const leastPool = ranked.filter((r) => r.used === minUsed);
    chosen = leastPool[Math.floor(Math.random() * leastPool.length)];
  }

  const capStr = cap < 999 ? `${chosen.used}/${cap}` : `${chosen.used}`;
  const daysStr = chosen.daysLeft !== null ? ` | Validade: *${chosen.daysLeft}d*` : '';
  const modeLabel = params.selectionMode === 'least_used' ? 'com menos clientes conectados' : 'disponível selecionada';

  await replySelf(
    event,
    `🔑 *Credencial ${appLabel}* (${modeLabel}):\n\n📧 E-mail: \`${chosen.cred.email}\`\n🔑 Senha: \`${chosen.cred.password}\`\n👥 Uso atual: *${capStr} cliente(s)*${daysStr}`
  );
}

async function executeGetExpiry(
  event: IncomingWhatsAppMessageEvent,
  client: any,
  apps: string[],
  onlyMonthly = false
) {
  const allSubs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  const subs = onlyMonthly ? filterMonthlySubs(allSubs, client.duration_months || 1) : allSubs;
  const gp = (client.game_progress || {}) as Record<string, any>;

  const filterKeys = apps.length > 0 ? new Set(apps.map((a) => getCanonicalServiceKey(a))) : null;
  const filtered = filterKeys ? subs.filter((s) => filterKeys.has(getCanonicalServiceKey(s.split('|')[0]))) : subs;

  const lines: string[] = [];

  for (const s of filtered) {
    const parts = s.split('|');
    const name = parts[0];
    const duration = parseInt(parts[3] || String(client.duration_months || 1)) || 1;
    const expiry = calculateExpiry(parts[1], duration);
    const days = getDaysRemaining(expiry);
    const paidAt = parts[5] && !Number.isNaN(new Date(parts[5]).getTime())
      ? new Date(parts[5]).toLocaleDateString('pt-BR')
      : null;
    const tol = parts[4] && !Number.isNaN(new Date(parts[4]).getTime())
      ? new Date(parts[4]).toLocaleDateString('pt-BR')
      : null;
    const status =
      days > 0
        ? `faltam ${days} dia(s)`
        : days === 0
          ? 'vence HOJE'
          : `vencida há ${Math.abs(days)} dia(s)`;
    lines.push(
      `• *${name}* (${duration} mês/es): vence em *${expiry.toLocaleDateString('pt-BR')}* (${status})${paidAt ? ` | pago em ${paidAt}` : ''}${tol ? ` | tolerância até ${tol}` : ''}`
    );
  }

  // Se estiver na lixeira ou sem assinaturas ativas, mostra histórico de vencimento e envio para lixeira
  const extraLines: string[] = [];
  if (client.deleted) {
    const trashMode = gp._manual_deleted ? 'Manual' : 'Automática';
    const deletedAtBr =
      gp._deleted_at && !Number.isNaN(new Date(gp._deleted_at).getTime())
        ? new Date(gp._deleted_at).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })
        : 'data exata não registrada no histórico';
    extraLines.push(`🗑️ *Enviada para a lixeira:* ${deletedAtBr} (${trashMode})`);
  }
  if (gp._expired_at && !Number.isNaN(new Date(gp._expired_at).getTime())) {
    extraLines.push(`⏳ *Venceu em:* ${new Date(gp._expired_at).toLocaleDateString('pt-BR')}`);
  }
  if (Array.isArray(gp._last_services) && gp._last_services.length > 0) {
    const lastServicesClean = gp._last_services.map((item: any) => String(item).split('|')[0]).filter(Boolean);
    if (lastServicesClean.length > 0) {
      extraLines.push(`📦 *Últimos apps registrados:* ${lastServicesClean.join(', ')}`);
    }
  }
  if (gp._observation) {
    extraLines.push(`📝 *Observação:* ${String(gp._observation).slice(0, 180)}`);
  }

  // Consulta history_logs para complementar datas de lixeira/vencimento/renovação
  const clientNameLow = String(client.client_name || '').trim().toLowerCase();
  const phoneLast4 = String(client.phone_number || '').replace(/\D/g, '').slice(-4);
  const { data: logsData } = await supabase
    .from('history_logs')
    .select('action,details,created_at')
    .order('created_at', { ascending: false })
    .limit(120);
  const matchedLogs = (Array.isArray(logsData) ? logsData : [])
    .filter((l: any) => {
      const det = String(l.details || '').toLowerCase();
      return (clientNameLow.length >= 3 && det.includes(clientNameLow)) || (phoneLast4.length === 4 && det.includes(phoneLast4));
    })
    .slice(0, 4)
    .map(
      (l: any) =>
        `  - ${new Date(l.created_at).toLocaleDateString('pt-BR')}: [${l.action}] ${String(l.details || '').slice(0, 110)}`
    );

  if (lines.length === 0 && extraLines.length === 0 && matchedLogs.length === 0) {
    await replySelf(
      event,
      `*${client.client_name || 'Sem nome'}* (${client.phone_number})${client.deleted ? ' [Lixeira]' : ''} não tem nenhuma assinatura ou histórico de vencimento registrado no momento.`
    );
    return;
  }

  const sections: string[] = [
    `📅 *Situação e Vencimentos de ${client.client_name || 'Sem nome'}* (${client.phone_number})${client.deleted ? ' [Lixeira]' : ''}:`
  ];
  if (lines.length > 0) sections.push(lines.join('\n'));
  if (extraLines.length > 0) sections.push(extraLines.join('\n'));
  if (matchedLogs.length > 0) sections.push(`📜 *Histórico recente no sistema:*\n${matchedLogs.join('\n')}`);

  await replySelf(event, sections.join('\n\n'));
}

async function executeConnectTv(
  event: IncomingWhatsAppMessageEvent,
  client: any,
  appRaw: string | null,
  tvModelRaw: string | null,
  tvCodeRaw: string | null
) {
  const appKey = appRaw ? getCanonicalServiceKey(appRaw) : '';
  const app: 'viki' | 'iqiyi' | null = appKey === 'viki' ? 'viki' : appKey === 'iqiyi' ? 'iqiyi' : null;
  if (!app) {
    await replySelf(event, `Para qual aplicativo você quer conectar a TV de *${client.client_name || client.phone_number}*: *Viki Pass* ou *iQIYI*?`);
    return;
  }

  const tvCode = String(tvCodeRaw || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
  if (!/^[a-zA-Z0-9]{4,8}$/.test(tvCode)) {
    await replySelf(event, `Qual é o código de 4 a 8 dígitos exibido na TV de *${client.client_name || client.phone_number}*?`);
    return;
  }

  let tvModel: VikiTvModel | null = null;
  if (tvModelRaw) {
    const m = tvModelRaw.toLowerCase();
    if (m.includes('samsung')) tvModel = 'samsung';
    else if (m.includes('lg')) tvModel = 'lg';
    else if (m.includes('android') || m.includes('tcl') || m.includes('philips') || m.includes('sony') || m.includes('google')) tvModel = 'android';
  }
  if (app === 'viki' && !tvModel) {
    await replySelf(event, `Qual é a marca da TV para o Viki Pass de *${client.client_name || client.phone_number}*? (Samsung, LG ou Android TV)`);
    return;
  }

  const appLabel = app === 'viki' ? 'Viki Pass' : 'iQIYI';
  const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  const hasSub = subs.some((s) => {
    const p = s.split('|');
    return getCanonicalServiceKey(p[0]) === app && isSubscriptionActiveNow(p[1], parseInt(p[3] || '1') || 1, p[4]);
  });

  const { data: credsData } = await supabase
    .from('credentials')
    .select('id,service,email,password,is_visible')
    .eq('is_visible', true);
  const allCreds = (credsData || []).filter((c: any) => !String(c.email || '').toLowerCase().includes('demo'));
  const assignedId = getAssignedCredId(client.manual_credentials, appLabel);
  const cred = assignedId ? allCreds.find((c: any) => c.id === assignedId) : allCreds.find((c: any) => getCanonicalServiceKey(c.service) === app);

  if (!cred) {
    await replySelf(event, `❌ Não encontrei nenhuma credencial ativa de *${appLabel}* para conectar a TV de *${client.client_name || client.phone_number}*.`);
    return;
  }

  await replySelf(
    event,
    `Conectando a TV de *${client.client_name || client.phone_number}* no *${appLabel}*${app === 'viki' ? ` (${tvModel!.toUpperCase()})` : ''} com o código *${tvCode}*${!hasSub ? ' ⚠️ (assinatura vencida/ausente no cadastro, usando conta vinculada)' : ''}... ⏳`
  );

  void (async () => {
    const requestId = `admin-${app}-tv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    let finalStatus = 'failed';
    let finalMessage = '';

    if (app === 'viki') {
      const model = tvModel || 'android';
      await runVikiTvAutomationJob(
        {
          requestId,
          tvModel: model,
          tvUrl: TV_URL_BY_MODEL[model],
          tvCode: tvCode.toLowerCase(),
          credentialEmail: cred.email,
          credentialPassword: cred.password
        },
        (st) => {
          finalStatus = st.status;
          finalMessage = st.message;
        }
      );
    } else {
      await runIqiyiTvAutomationJob(
        {
          requestId,
          tvCode,
          credentialEmail: cred.email,
          credentialPassword: cred.password
        },
        (st) => {
          finalStatus = st.status;
          finalMessage = st.message;
        }
      );
    }

    if (finalStatus === 'success') {
      await replySelf(event, `✅ TV de *${client.client_name || client.phone_number}* conectada com sucesso no *${appLabel}* (código *${tvCode}*)!`);
    } else {
      await replySelf(event, `⚠️ Não foi possível conectar a TV com o código *${tvCode}*: ${finalMessage || 'código expirado ou erro temporário'}.`);
    }
  })();
}

async function executeCalculateCommission(
  event: IncomingWhatsAppMessageEvent,
  params: {
    clientName?: string | null;
    phoneSuffix?: string | null;
    apps: string[];
    isPromotional?: boolean;
    splitPrimary?: number | null;
    splitSecondary?: number | null;
  }
) {
  let appKeys = params.apps.map((a) => getCanonicalServiceKey(a)).filter(Boolean);
  let clientLabel = [params.clientName, params.phoneSuffix ? `final ${params.phoneSuffix}` : ''].filter(Boolean).join(' ');

  if (appKeys.length === 0 && (params.clientName || params.phoneSuffix)) {
    const matches = await searchClients({ clientName: params.clientName, phoneSuffix: params.phoneSuffix });
    if (matches.length === 1) {
      const c = matches[0];
      clientLabel = `${c.client_name || 'Cliente'} (${c.phone_number})`;
      const subs = normalizeSubscriptions(c.subscriptions || [], c.duration_months || 1);
      appKeys = subs.map((s) => getCanonicalServiceKey(s.split('|')[0]));
    }
  }

  if (appKeys.length === 0) {
    if (!params.clientName && !params.phoneSuffix) {
      return false;
    }
    await replySelf(event, 'Quais aplicativos ela renovou para eu calcular a divisão de ganhos?');
    return true;
  }

  let totalGross = 0;
  let totalOrion = 0;
  let totalIohanna = 0;

  const lines = appKeys.map((k) => {
    const name = CANONICAL_TO_NAME[k] || k;
    const price = getServicePrice(name, 1);
    const split = params.splitPrimary
      ? { orion: Number(params.splitPrimary) / 100, iohanna: Number(params.splitSecondary || (100 - Number(params.splitPrimary))) / 100 }
      : params.isPromotional
        ? { orion: 0.7, iohanna: 0.3 }
        : getRevenueSplit(name);

    const oVal = Number((price * split.orion).toFixed(2));
    const iVal = Number((price - oVal).toFixed(2));
    totalGross += price;
    totalOrion += oVal;
    totalIohanna += iVal;
    return `• *${name}* (${fmtBrl(price)} | ${Math.round(split.orion * 100)}%/${Math.round(split.iohanna * 100)}%) → Orion: ${fmtBrl(oVal)} | Iohanna: ${fmtBrl(iVal)}`;
  });

  const header = clientLabel ? `Divisão para *${clientLabel}*:` : 'Cálculo da divisão de ganhos:';
  await replySelf(
    event,
    `${header}\n\n${lines.join('\n')}\n\n💰 *Bruto Total:* ${fmtBrl(totalGross)}\n• *Orion:* *${fmtBrl(totalOrion)}*\n• *Iohanna:* *${fmtBrl(totalIohanna)}*`
  );
  return true;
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
  logs: any[];
  totalAccountCosts: number;
  orionMonthlyCosts: number;
  iohannaMonthlyCosts: number;
  onlyMonthly: boolean;
}) {
  const { startDateKey, endDateKey, allClients, logs, totalAccountCosts, orionMonthlyCosts, iohannaMonthlyCosts, onlyMonthly } = params;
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
      const promo3m = Boolean(c.game_progress?._promo_3m_plan);
      const split = promo3m ? { orion: 0.7, iohanna: 0.3 } : getRevenueSplit(sName);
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
      const promo3m = Boolean(c.game_progress?._promo_3m_plan);
      const split = promo3m ? { orion: 0.7, iohanna: 0.3 } : getRevenueSplit(sName);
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

  // Custo proporcional fixo das contas ativas no período (custo_mensal / 30 * numDays)
  const periodCost = Number(((totalAccountCosts / 30) * numDays).toFixed(2));
  const orionCost = Number(((orionMonthlyCosts / 30) * numDays).toFixed(2));
  const iohannaCost = Number(((iohannaMonthlyCosts / 30) * numDays).toFixed(2));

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
      const promoActive = isPromo3mSub(client.game_progress, sName, duration, expiry);
      const split = promoActive ? { orion: 0.7, iohanna: 0.3 } : getRevenueSplit(sName);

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

async function tryDirectSimpleFinanceReply(
  event: IncomingWhatsAppMessageEvent,
  userQuestion: string,
  historyText: string,
  speakerName: 'Orion' | 'Iohanna'
): Promise<boolean> {
  const q = userQuestion.trim().toLowerCase();
  const onlyMonthly = speakerName === 'Iohanna';

  // Perguntas complexas/abertas (ex: "explique por que", "projeção", "lixeira", "credenciais", "comparar") vão para a análise completa
  if (/\b(explique|por\s*qu[eê]|pq\b|lixeira|proje[cç][aã]o|credencia|capacidade|etiqueta|lead|ec2|gemini)\b/i.test(q)) {
    return false;
  }

  const s = await buildLiveFinanceSnapshot(onlyMonthly);
  const lastTurns = historyText.split('\n').slice(-4).join('\n').toLowerCase();

  // 1) A RECEBER nos próximos X dias
  const recMatch = q.match(/\b(?:a\s+receber|vencendo|vai\s+entrar|entradas?)\b.*?(?:pr[oó]ximos?\s+(\d{1,2})\s*dias?|\b(hoje)\b)/i);
  if (recMatch) {
    const days = recMatch[2] ? 0 : Math.min(30, Math.max(1, parseInt(recMatch[1] || '7', 10)));
    const win = s.sumWindow(0, days);
    const title = days === 0 ? 'A Receber Hoje' : `A Receber nos Próximos ${days} Dias`;
    await replySelf(
      event,
      `📅 *${title}* (${win.count} assinatura(s) vencendo)\n\n• *Bruto Total:* *${fmtBrl(win.gross)}*\n• *Orion:* *${fmtBrl(win.orion)}*\n• *Iohanna:* *${fmtBrl(win.iohanna)}*`
    );
    return true;
  }

  // 2) VENDAS / RENOVAÇÕES / LUCRO DE UMA DATA OU PERÍODO ("hoje", "ontem", "dia 05/12", "do dia 3 pra cá", ou follow-up curto "os de hoje" / "e o bruto?" / "me dê o resultado")
  let range = parseRequestedDateRange(userQuestion);
  if (!range && q.length <= 45 && /\b(hoje|ontem|resultado|e\s+o\s+bruto|e\s+o\s+l[ií]quido|quais\s+contas|quem\s+pagou|quem\s+renovou)\b/i.test(q)) {
    range = parseRequestedDateRange(lastTurns);
  }

  if (range) {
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
      logs: logsForRange,
      totalAccountCosts: s.totalAccountCosts,
      orionMonthlyCosts: s.orionCosts,
      iohannaMonthlyCosts: s.iohannaCosts,
      onlyMonthly
    });

    const wantsClientList = /\b(quais|todas\s+as\s+contas|quem\s+(?:pagou|renovou|comprou)|lista|nomes|detalh)\b/i.test(q);
    const wantsNewClients = /\b(clientes?\s+nov[oa]s?|nov[oa]s?\s+clientes?|entraram)\b/i.test(q);

    const header = `📊 *Financeiro — ${range.label}*\n• Vendas/Renovações: *${period.salesCount}* (${period.uniqueClientsCount} cliente(s))${wantsNewClients || period.newClientsCount > 0 ? ` | Novos cadastros: *${period.newClientsCount}*` : ''}`;

    const summaryBlock = [
      `💰 *Total Geral:* Bruto *${fmtBrl(period.totalGross)}* | Líquido *${fmtBrl(period.totalNet)}*`,
      `• *Orion:* Bruto *${fmtBrl(period.orionGross)}* | Líquido *${fmtBrl(period.orionNet)}*`,
      `• *Iohanna:* Bruto *${fmtBrl(period.iohannaGross)}* | Líquido *${fmtBrl(period.iohannaNet)}*`,
      `_(Custo das contas no período: ${fmtBrl(period.periodCost)} — Orion ${fmtBrl(period.orionCost)} / Iohanna ${fmtBrl(period.iohannaCost)})_`
    ].join('\n');

    if (wantsClientList && period.items.length > 0) {
      const listLines = period.items.map(
        (it, idx) => `${idx + 1}. *${it.clientName}* (${it.phoneNumber}) — ${it.serviceName} (${fmtBrl(it.gross)})`
      );
      await replySelfChunked(event, `${header}\n\n${summaryBlock}\n\n📋 *Contas vendidas/renovadas:*\n${listLines.join('\n')}`);
      return true;
    }

    await replySelf(event, `${header}\n\n${summaryBlock}`);
    return true;
  }

  // 3) RESUMO MENSAL ATUAL (renda mensal, lucro líquido mensal, bruto/líquido meu e da Iohanna)
  if (/\b(renda|lucro|faturamento|receita|financeiro|valores?\s+l[ií]quidos?|bruto|resumo|mensal|resultado)\b/i.test(q)) {
    const msg = [
      `📊 *Financeiro Mensal Atual* (${s.activeSubCount} assinaturas mensais ativas)`,
      ``,
      `💰 *Total Geral:* Bruto *${fmtBrl(s.grossRevenue)}* | Custos *${fmtBrl(s.totalAccountCosts)}* | Líquido *${fmtBrl(s.netProfitNoAds)}*`,
      ``,
      `• *Orion:* Bruto *${fmtBrl(s.orionRevenue)}* | Custos *${fmtBrl(s.orionCosts)}* | Líquido *${fmtBrl(s.orionProfitNoAds)}*`,
      `• *Iohanna:* Bruto *${fmtBrl(s.iohannaRevenue)}* | Custos *${fmtBrl(s.iohannaCosts)}* | Líquido *${fmtBrl(s.iohannaProfitNoAds)}*`
    ].join('\n');
    await replySelf(event, msg);
    return true;
  }

  return false;
}

async function executeDeepTriangulatedQuery(
  event: IncomingWhatsAppMessageEvent,
  userQuestion: string,
  historyText: string,
  speakerName: 'Orion' | 'Iohanna',
  conversational = false
) {
  const onlyMonthly = speakerName === 'Iohanna';
  const s = await buildLiveFinanceSnapshot(onlyMonthly);
  const appBreakdownText = Object.entries(s.byApp)
    .map(([app, info]) => `- ${app}: ${info.count} assinaturas (${fmtBrl(info.revenue)})`)
    .join('\n');

  const customDaysMatch = userQuestion.match(/(?:pr[oó]ximos?|nos?\s+pr[oó]ximos?|em)\s+(\d{1,2})\s*dias?/i);
  const customDays = customDaysMatch ? Math.min(30, Math.max(1, parseInt(customDaysMatch[1], 10))) : null;
  const customWin = customDays ? s.sumWindow(0, customDays) : null;

  const requestedDate = parseRequestedDateKey(userQuestion);
  const datePaymentSummary = requestedDate
    ? await getPaymentsSummaryForDate(requestedDate.dateKey, s.allClients, s.logs, onlyMonthly)
    : null;

  const datePaymentBlock =
    requestedDate && datePaymentSummary
      ? `\n- REGISTRO PRÉ-CONSOLIDADO DO DIA ${requestedDate.label}:
  * Pessoas únicas que pagaram/renovaram: ${datePaymentSummary.uniquePayersCount} | Total de apps: ${datePaymentSummary.totalAppsCount}
  * Apps pagos nessa data: ${Object.entries(datePaymentSummary.appCounts).map(([a, c]) => `${a}: ${c}`).join(', ') || 'nenhum'}
  * Valor estimado (tabela): Bruto ${fmtBrl(datePaymentSummary.totalGross)} | Orion ${fmtBrl(datePaymentSummary.totalOrion)}
  * Lista de pagantes/apps:\n${datePaymentSummary.payersPreview.length ? datePaymentSummary.payersPreview.map((x) => `    - ${x}`).join('\n') : '    - nenhum'}
  * Logs nessa data (${datePaymentSummary.matchingLogs.length}):\n${datePaymentSummary.matchingLogs.length ? datePaymentSummary.matchingLogs.map((x) => `    - ${x}`).join('\n') : '    - nenhum'}`
      : '';

  const credById = new Map<string, any>();
  const credOccupancy = new Map<string, number>();
  for (const cred of s.allCreds) {
    credById.set(String(cred.id), cred);
    credOccupancy.set(String(cred.id), 0);
  }

  const visibleAllClients = onlyMonthly
    ? s.allClients.filter((c: any) => {
        const raw = normalizeSubscriptions(c.subscriptions || [], c.duration_months || 1);
        return raw.length === 0 || filterMonthlySubs(raw, c.duration_months || 1).length > 0;
      })
    : s.allClients;

  const activeClients = visibleAllClients.filter((c: any) => !c.deleted);
  const trashedClients = visibleAllClients
    .filter((c: any) => c.deleted)
    .sort((a: any, b: any) => {
      const ta = new Date(a.game_progress?._deleted_at || a.created_at || 0).getTime();
      const tb = new Date(b.game_progress?._deleted_at || b.created_at || 0).getTime();
      return tb - ta;
    })
    .slice(0, 120);

  for (const c of activeClients) {
    const manual = (c as any).manual_credentials || {};
    const uniqueIds = new Set<string>(Object.values(manual).map(String).filter(Boolean));
    for (const cid of uniqueIds) {
      if (credOccupancy.has(cid)) credOccupancy.set(cid, (credOccupancy.get(cid) || 0) + 1);
    }
  }

  const formatClientLine = (c: any): string => {
    const rawSubs = normalizeSubscriptions(c.subscriptions || [], c.duration_months || 1);
    const subs = onlyMonthly ? filterMonthlySubs(rawSubs, c.duration_months || 1) : rawSubs;
    const subParts = subs.map((raw) => {
      const p = raw.split('|');
      const app = CANONICAL_TO_NAME[getCanonicalServiceKey(p[0])] || p[0];
      const start = p[1] ? getBrasiliaDateKey(new Date(p[1])) : '?';
      const dur = Math.max(1, parseInt(p[3] || String(c.duration_months || 1)) || 1);
      const exp = p[1] ? calculateExpiry(p[1], dur) : null;
      const expKey = exp ? getBrasiliaDateKey(exp) : '?';
      const dLeft = exp ? getDaysRemaining(exp) : 0;
      const paidAt = p[5] && !Number.isNaN(new Date(p[5]).getTime()) ? `,pago=${getBrasiliaDateKey(new Date(p[5]))}` : '';
      return `${app}(ini=${start},vence=${expKey}[${dLeft}d]${dur > 1 ? `,${dur}m` : ''}${paidAt})`;
    });

    const manual = c.manual_credentials || {};
    const credPairs: string[] = [];
    const seenCred = new Set<string>();
    for (const [k, cid] of Object.entries(manual)) {
      const cred = credById.get(String(cid));
      if (cred && !seenCred.has(cred.email)) {
        seenCred.add(cred.email);
        credPairs.push(`${k}=${cred.email}`);
      }
    }

    const labels: string[] = [];
    if (c.phone_number) {
      for (const lbl of ['Cobrança', 'Promoção', 'promo cliente', 'Atenção', 'ACOMPANHAR']) {
        if (hasChatOrMessageLabel(c.phone_number, lbl)) labels.push(lbl);
      }
    }

    const gp = c.game_progress || {};
    const statusStr = c.deleted
      ? `Lixeira(${gp._manual_deleted ? 'Manual' : 'Auto'}${gp._deleted_at ? ` ${getBrasiliaDateKey(new Date(gp._deleted_at))}` : ''}${gp._expired_at ? `,expirou=${getBrasiliaDateKey(new Date(gp._expired_at))}` : ''})`
      : 'Ativo';
    const lastAppsStr =
      c.deleted && Array.isArray(gp._last_services) && gp._last_services.length > 0
        ? ` | exApps=${gp._last_services.map((x: any) => String(x).split('|')[0]).filter(Boolean).join(',')}`
        : '';
    const orig = c.created_at
      ? getBrasiliaDateKey(new Date(c.created_at))
      : c.purchase_date
        ? getBrasiliaDateKey(new Date(c.purchase_date))
        : '?';
    const promoTag = gp._promo_3m_plan ? ' [Promo3M]' : '';

    return `${c.client_name || 'Sem nome'} | ${c.phone_number || ''} | ${statusStr}${promoTag} | orig=${orig}${labels.length ? ` | etq=${labels.join(',')}` : ''} | apps=${subParts.join('; ') || 'nenhum'}${lastAppsStr}${credPairs.length ? ` | creds=${credPairs.join(',')}` : ''}`;
  };

  const credentialsTable = s.allCreds
    .map((cred: any) => {
      const appName = CANONICAL_TO_NAME[getCanonicalServiceKey(cred.service)] || cred.service;
      const used = credOccupancy.get(String(cred.id)) || 0;
      const cap = getCapacityLimit(appName);
      const daysLeft = cred.published_at ? getAccountDaysRemaining(cred.published_at, appName) : null;
      const pubKey = cred.published_at ? getBrasiliaDateKey(new Date(cred.published_at)) : '?';
      return `${appName} | ${cred.email} | senha=${cred.password || '?'} | pub=${pubKey} | venceEm=${daysLeft !== null ? `${daysLeft}d` : '?'} | uso=${used}/${cap < 999 ? cap : '∞'}`;
    })
    .join('\n');

  const historyLines = s.logs
    .slice(0, 100)
    .map((l: any) => `${getBrasiliaDateKey(new Date(l.created_at))} | ${l.action} | ${String(l.details || '').slice(0, 120)}`)
    .join('\n');

  const chargeLogsLines = getSchedulerLogs()
    .slice(0, 35)
    .map((l) => `${getBrasiliaDateKey(new Date(l.timestamp))} | ${l.status} | ${l.clientName} (${l.phoneNumber}) | ${l.service} | ${l.stage}`)
    .join('\n');

  const leadsRaw = await getLeadsNotPurchasedList().catch(() => []);
  const leads = Array.isArray(leadsRaw) ? leadsRaw : [];
  const leadsLines = leads
    .slice(0, 80)
    .map((l) => `${l.name} | ${l.phoneNumber} | ${l.stage} | entrada=${getBrasiliaDateKey(new Date(l.firstMessageAt))}${l.isProtectedAcompanhar ? ' [ACOMPANHAR]' : ''}`)
    .join('\n');

  await syncChatHistoryFromSupabase();
  const clientByVariant = new Map<string, any>();
  for (const c of visibleAllClients) {
    for (const v of getPhoneDigitsVariants(String(c.phone_number || ''))) {
      if (!clientByVariant.has(v)) clientByVariant.set(v, c);
    }
  }

  const allLabelsMap = getAllActiveLabelsWithContacts()
    .map(({ labelName, contacts }) => {
      const items = contacts
        .map((ct) => {
          const foundClient = getPhoneDigitsVariants(ct.phoneDigits)
            .map((v) => clientByVariant.get(v))
            .find(Boolean);
          if (onlyMonthly && foundClient === undefined && s.allClients.some((rawC: any) => getPhoneDigitsVariants(String(rawC.phone_number || '')).some((v) => getPhoneDigitsVariants(ct.phoneDigits).includes(v)))) {
            return null;
          }
          const cStatus = !foundClient ? 'Lead/NãoCad' : foundClient.deleted ? 'Lixeira' : 'Ativo';
          const cName = foundClient?.client_name || 'Sem nome';
          return `${cName}(${ct.phoneDigits},${cStatus})`;
        })
        .filter(Boolean);
      return `• ${labelName} (${items.length}): ${items.slice(0, 35).join('; ') || 'nenhum'}`;
    })
    .join('\n');

  const recentChatsLines = getAllStoredChatSummaries(35)
    .map((chat) => {
      const foundClient = getPhoneDigitsVariants(chat.phoneKey)
        .map((v) => clientByVariant.get(v))
        .find(Boolean);
      const labels = getChatLabelsForContact(chat.phoneKey);
      const dt = new Date(chat.lastMessageAt - 3 * 3600 * 1000).toISOString().slice(5, 16).replace('T', ' ');
      const stateTag = chat.lastFromMe ? 'Respondido' : 'AGUARDANDO_RESPOSTA';
      const cTag = !foundClient ? 'Lead/NãoCad' : foundClient.deleted ? 'Lixeira' : 'Ativo';
      return `${foundClient?.client_name || chat.phoneKey} | ${chat.phoneKey} | ${cTag} | etq=[${labels.join(',')}] | ${dt} [${stateTag}] (${chat.messageCount} msgs) -> ${chat.lastPreview}`;
    })
    .join('\n');

  const sched = getSchedulerState();
  const ws = getWhatsAppStatus();
  const usage = getSystemAndAiUsageSnapshot();

  const prompt = `Você é a inteligência central privada do sistema EuDorama (eudorama.com), falando neste momento com *${speakerName}* (um dos administradores autorizados) no WhatsApp.
Trate a pessoa sempre pelo nome *${speakerName}* de forma natural.${onlyMonthly ? '\nRESTRIÇÃO OBRIGATÓRIA PARA IOHANNA: Iohanna NÃO tem acesso a informações de contas anuais, semestrais ou quaisquer contas não mensais. Nunca mencione ou responda dados sobre contas não mensais.' : ''}
Você tem acesso COMPLETO aos dados reais e ao manual de regras do sistema abaixo.

INSTRUÇÕES DE TRIANGULAÇÃO PROFUNDA:
1. Entenda exatamente a intenção da pergunta de ${speakerName} (mesmo informal) e cruze TODAS as fontes abaixo: Clientes Ativos, Lixeira, Assinaturas (ini, vence, pago), Credenciais, Etiquetas do WhatsApp, history_logs, Logs de Cobrança, Leads, Infraestrutura e Regras Financeiras.
2. Nunca invente nomes, datas, valores ou contagens. Ao contar "quantas pessoas", deduplice por cliente; ao contar "quantos apps", conte cada assinatura.
3. Para valores/divisões, aplique as regras exatas (Viki/Kocowa/IQIYI/DramaBox = 70% Orion / 30% Iohanna; WeTV/Youku = 30% Orion / 70% Iohanna; Promoções = sempre 70% Orion / 30% Iohanna).
4. Se alguma informação estiver parcial ou ambígua na base (ex.: pagamento antigo sem log no history_logs), seja 100% transparente explicando o que foi cruzado.
5. Responda em português do Brasil, de forma clara, objetiva e bem formatada para WhatsApp (*negrito*, listas curtas).

${EUDORAMA_SYSTEM_KNOWLEDGE}

=== 1. RESUMO FINANCEIRO & RECEBIMENTOS (hoje = ${getBrasiliaDateKey()}) ===
- Clientes ativos: ${s.activeClientsCount} | Lixeira: ${s.trashedClientsCount}
- Assinaturas ativas (em dia): ${s.activeSubCount} | Ticket médio: ${fmtBrl(s.avgTicket)}
- Receita Mensal Bruta Ativa: ${fmtBrl(s.grossRevenue)} (Pendente/carência: ${fmtBrl(s.pendingRevenue)})
- Custo mensal das contas: ${fmtBrl(s.totalAccountCosts)}
- Lucro Líquido Mensal Atual (sem anúncios): ${fmtBrl(s.netProfitNoAds)} | Orion: ${fmtBrl(s.orionProfitNoAds)} (rec ${fmtBrl(s.orionRevenue)} - custo ${fmtBrl(s.orionCosts)}) | Iohanna: ${fmtBrl(s.iohannaProfitNoAds)} (rec ${fmtBrl(s.iohannaRevenue)} - custo ${fmtBrl(s.iohannaCosts)})
- Por app:\n${appBreakdownText}
- Vendas/Renovações VERIFICADAS hoje (deduplicadas): ${s.todaySales.salesCount} (${s.todaySales.uniqueClientsCount} clientes) | Bruto Geral: ${fmtBrl(s.todaySales.totalGross)} (Orion Bruto: ${fmtBrl(s.todaySales.orionGross)} | Iohanna Bruto: ${fmtBrl(s.todaySales.iohannaGross)}) | Custo diário contas: ${fmtBrl(s.todaySales.periodCost)} (Orion ${fmtBrl(s.todaySales.orionCost)} | Iohanna ${fmtBrl(s.todaySales.iohannaCost)}) | Líquido Hoje: ${fmtBrl(s.todaySales.totalNet)} (Orion Líquido: ${fmtBrl(s.todaySales.orionNet)} | Iohanna Líquido: ${fmtBrl(s.todaySales.iohannaNet)})
- Novos clientes: Hoje=${s.newClientsToday} | 7d=${s.newClients7d} | 30d=${s.newClients30d}
- A RECEBER: Hoje=${s.recToday.count} (Bruto ${fmtBrl(s.recToday.gross)} | Orion ${fmtBrl(s.recToday.orion)}) | 7d=${s.rec7d.count} (Bruto ${fmtBrl(s.rec7d.gross)} | Orion ${fmtBrl(s.rec7d.orion)} | Iohanna ${fmtBrl(s.rec7d.iohanna)}) | 15d=${s.rec15d.count} (Bruto ${fmtBrl(s.rec15d.gross)} | Orion ${fmtBrl(s.rec15d.orion)}) | 30d=${s.rec30d.count} (Bruto ${fmtBrl(s.rec30d.gross)} | Orion ${fmtBrl(s.rec30d.orion)}) | Vencidos -5d..-1d=${s.recOverdue.count} (Bruto ${fmtBrl(s.recOverdue.gross)} | Orion ${fmtBrl(s.recOverdue.orion)})${customWin ? ` | Janela ${customDays}d=${customWin.count} (Bruto ${fmtBrl(customWin.gross)} | Orion ${fmtBrl(customWin.orion)})` : ''}
- Lixeira automática: Hoje=${s.autoTrashedToday.length} | 7d=${s.autoTrashed7d.length} | 30d=${s.autoTrashed30dCount}
- Projeção futuro (saldo 30d=${s.netGrowth30d >= 0 ? '+' : ''}${s.netGrowth30d}): 1m=${fmtBrl(s.proj1Month)} | 3m=${fmtBrl(s.proj3Months)} | 6m=${fmtBrl(s.proj6Months)}${datePaymentBlock}

=== 2. INFRAESTRUTURA & OPERAÇÃO AO VIVO ===
- WhatsApp: ${ws.state} (${ws.userPhone || 'N/A'}) | Agendador: ${sched.enabled ? 'Ativo' : 'Pausado'} | Reativação: ${sched.enableReactivation ? 'Ativa' : 'Pausada'} | PromoCliente: ${sched.enableClientPromo ? 'Ativa' : 'Pausada'} | Último ciclo: ${sched.lastCycleAt || 'N/A'}
- AWS EC2: Limite crítico ${usage.aws.ec2OverallPct}% | RAM ${usage.aws.ramUsedMb}/${usage.aws.ramTotalMb}MB (${usage.aws.ramUsedPct}%) | Disco ${usage.aws.diskUsedGb}/${usage.aws.diskTotalGb}GB (${usage.aws.diskUsedPct}%) | Saída ${usage.aws.netOutGb}/${usage.aws.maxFreeNetOutGb}GB (${usage.aws.netOutUsedPct}%) | Horas ${usage.aws.hoursElapsedMonth}/${usage.aws.maxFreeHoursMonth}h | Ref. mês ~US$ ${usage.aws.referencePaidUsdMonth.toFixed(2)}
- Gemini API: Cota gratuita ${usage.gemini.geminiOverallPct}% | Hoje ${usage.gemini.today.requests}/${usage.gemini.maxFreeRpd} (${usage.gemini.rpdUsedPct}%) | Projeção dia ${usage.gemini.projectedRpdPct}% | 429s: ${usage.gemini.today.errors429 || 0}

=== 3. CREDENCIAIS ATIVAS (${s.allCreds.length}) ===
${credentialsTable || 'nenhuma'}

=== 4. CLIENTES ATIVOS (${activeClients.length}) ===
${activeClients.map(formatClientLine).join('\n') || 'nenhum'}

=== 5. LIXEIRA RECENTE (${trashedClients.length} de ${s.trashedClientsCount}) ===
${trashedClients.map(formatClientLine).join('\n') || 'nenhum'}

=== 6. HISTORY_LOGS RECENTES (${Math.min(100, s.logs.length)}) ===
${historyLines || 'nenhum'}

=== 7. LOGS DE COBRANÇA WHATSAPP (últimos 35) ===
${chargeLogsLines || 'nenhum'}

=== 8. LEADS (${leads.length}) ===
${leadsLines || 'nenhum'}

=== 9. MAPA COMPLETO DE ETIQUETAS DO WHATSAPP E CONTATOS ===
${allLabelsMap || 'nenhuma etiqueta sincronizada'}

=== 10. CONVERSAS RECENTES DO WHATSAPP BUSINESS (COM ÁUDIOS E IMAGENS TRANSCRITOS) ===
${recentChatsLines || 'nenhuma conversa sincronizada ainda'}

=== 11. ENSINAMENTOS E REGRAS QUE O ADMIN ME ENSINOU PELO WHATSAPP ===
${formatLearningsBlock()}

Histórico recente da conversa:
${historyText}

Pergunta atual de ${speakerName}:
"${userQuestion}"
${conversational ? '\nMODO CONVERSA LIVRE (SOMENTE LEITURA): responda como uma parceira de confiança — natural, inteligente, proativa e objetiva. PROIBIDO dizer que você alterou, atualizou ou reverteu qualquer dado no Supabase neste modo (este modo não grava no banco!).\n' : '\nREGRA DE SIMPLICIDADE FINANCEIRA: em perguntas financeiras, seja DIRETA, CURTA e SIMPLES (sem textos longos ou confusos). Mostre sempre Bruto e Líquido (Geral, Orion e Iohanna) usando EXATAMENTE os números oficiais pré-calculados acima, sem inventar fórmulas alternativas.\n'}
Responda APENAS JSON válido: {"replyText": string}`;

  const res = await callGeminiWithFallback({
    feature: 'privado_credenciais',
    parts: [{ text: prompt }],
    temperature: 0.15,
    maxOutputTokens: 1600,
    jsonMode: true,
    timeoutMs: 30_000,
    models: ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']
  });

  if (res.ok && res.json?.replyText) {
    await replySelf(event, String(res.json.replyText));
    return;
  }

  await replySelf(
    event,
    `📊 *Resumo Atual*\n\n• Clientes ativos: *${s.activeClientsCount}* | Receita Bruta: *${fmtBrl(s.grossRevenue)}*\n• Lucro Líquido (sem anúncios): *${fmtBrl(s.netProfitNoAds)}*\n• A receber nos próximos 7 dias: Bruto *${fmtBrl(s.rec7d.gross)}* | *Orion: ${fmtBrl(s.rec7d.orion)}* (${s.rec7d.count} contas)\n\n_(Houve uma instabilidade temporária na IA ao detalhar; tente perguntar novamente.)_`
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
  const onlyMonthly = speakerName === 'Iohanna';
  console.log(
    `[Admin Self IA] 📩 Mensagem de ${speakerName} | phone=${event.phoneDigits} | fromMe=${event.fromMe} | jid=${event.jid} | texto="${cleanText.slice(0, 60)}"`
  );

  if (onlyMonthly && mentionsNonMonthlyPlan(cleanText)) {
    await replySelf(
      event,
      `Oi, Iohanna! 😊 Eu não tenho permissão para compartilhar informações sobre contas anuais/não mensais — posso te ajudar apenas com as contas mensais!`
    );
    return;
  }

  // Se o admin respondeu apenas com o número da lista de desambiguação ("1", "2"...)
  const historyKey = getHistoryKeyForEvent(event);
  const pendingChoice = pendingClientChoicesBySender.get(historyKey);
  let chosenFromDisambiguation: any = null;
  let savedDisambiguationParsed: any = null;
  let savedDisambiguationRawText: string | null = null;
  if (pendingChoice && Date.now() <= pendingChoice.expiresAt && /^\s*\d{1,2}\s*$/.test(cleanText)) {
    const idx = parseInt(cleanText.trim(), 10) - 1;
    if (idx >= 0 && idx < pendingChoice.choices.length) {
      chosenFromDisambiguation = pendingChoice.choices[idx];
      savedDisambiguationParsed = pendingChoice.savedParsed || null;
      savedDisambiguationRawText = pendingChoice.savedRawText || null;
      pendingClientChoicesBySender.delete(historyKey);
    }
  }

  const history = getSenderHistory(event);
  const cutoff = Date.now() - 6 * 60 * 60 * 1000;
  while (history.length > 0 && history[0].ts < cutoff) {
    history.shift();
  }

  history.push({ role: 'admin', text: cleanText, ts: Date.now() });
  while (history.length > 24) history.shift();
  saveAdminHistory();

  const historyText = history
    .slice(-14)
    .map((t) => `${t.role === 'admin' ? speakerName : 'Assistente'}: ${t.text}`)
    .join('\n');

  const pendingAcomp = getLatestAcompanharPlan(speakerName);
  const pendingAcompContext =
    pendingAcomp && pendingAcomp.toSend.length > 0
      ? `\nPlano pendente da etiqueta ACOMPANHAR (${pendingAcomp.toSend.length} mensagens aguardando aprovação):\n` +
        pendingAcomp.toSend.map((i) => `  ${i.index}. ${i.name} (${i.formattedPhone})`).join('\n') +
        '\n'
      : '';

  const prompt = `Você é o assistente administrativo privado da EuDorama falando com *${speakerName}* (administrador autorizado) no WhatsApp.
Quando responder diretamente (clarify/general_reply), trate a pessoa pelo nome *${speakerName}*.
Analise a conversa recente e a última mensagem de ${speakerName} para identificar o comando ou dúvida.

Apps oficiais do sistema (chaves válidas):
- "viki" (Viki Pass - R$ 24,90)
- "iqiyi" (IQIYI - R$ 19,90)
- "wetv" (WeTV - R$ 16,90)
- "kocowa" (Kocowa+ - R$ 16,90)
- "dramabox" (DramaBox - R$ 16,90)
- "youku" (Youku - R$ 16,90)

Histórico recente:
${historyText}
${pendingAcompContext}
Regras e aprendizados salvos do Orion:
${formatLearningsBlock()}

Conhecimento essencial do sistema sobre assinaturas e alterações:
- Cada assinatura tem formato "App|startDate|...|duration|tolerance|paidAt" e vence em startDate + (duration * 30 dias).
- Quando o admin pedir para ADICIONAR OU REMOVER/TIRAR DIAS de aplicativos específicos (ou de todos os apps) de uma cliente (ex: "adicione 5 dias no Viki da Maria", "tire 3 dias do IQIYI da Ana", "acrescente +10 dias para a cliente 1234"), use "adjust_subscription_days" com daysDelta positivo (+5) ou negativo (-3)!
- Quando o admin pedir para MUDAR/ALTERAR a data de vencimento ou data de compra para um dia específico (ex: "mude o vencimento do Viki para 20/12", "não, quero 20/12/2026"), use "update_subscription_date" (NUNCA use "renew_app", porque "renew_app" sempre soma +30 dias!).
- Quando o admin pedir para alterar qualquer dado cadastral da cliente (mudar nome, mudar telefone, dar/remover tolerância até data X, mudar duração em meses do plano, adicionar/limpar observação, restaurar da lixeira, ou trocar/vincular uma credencial específica na cliente), use "update_client_profile".
- Quando o admin pedir para ENVIAR acesso/e-mail/senha ou uma mensagem diretamente para o WhatsApp de uma cliente/número (ex: "mande o email e a senha do IQIYI pra +55 81 9473-7189 de forma fácil de copiar e colar", "envie os acessos do Viki para a Maria"), use "send_to_client".
- Quando o admin pedir para alterar/criar/ocultar/excluir/renovar ciclo de uma CONTA DE CREDENCIAL DO SISTEMA (ex: "mude a senha de clientesviki13@gmail.com para X", "crie a credencial clientesviki15@gmail.com"), use "manage_system_credential".
- Quando o admin pedir para colocar ou tirar uma ETIQUETA do WhatsApp em um contato/cliente, use "manage_chat_label".
- Quando o admin pedir para pausar/ativar cobranças, reativação ou promoção cliente, ou mudar limites diários/preços do agendador automático, use "update_scheduler_config".
- Se o admin respondeu "1", "2" ou corrigiu uma data/detalhe logo após uma ação anterior, mantenha o contexto (ação, cliente, app) do histórico recente!

Última mensagem do Admin:
"${cleanText}"
${chosenFromDisambiguation ? `\nOBS: O admin selecionou da lista anterior a cliente: ${chosenFromDisambiguation.client_name || 'Sem nome'} (${chosenFromDisambiguation.phone_number}).\n` : ''}
Escolha EXATAMENTE uma action:
- "acompanhar_review": ler e analisar o contexto das conversas do WhatsApp Business (incluindo áudios transcritos e imagens), cruzando números, etiquetas e banco Supabase, resumir o que entendeu e mostrar quais mensagens amigáveis pretende enviar. Use tanto para a etiqueta "ACOMPANHAR" quanto para QUALQUER outra etiqueta (ex: "Novo pedido", "Atenção", "Cobrança", "Promoção", "lead-1") ou para conversas recentes sem resposta quando o admin pedir para analisar e preparar mensagens.
- "acompanhar_send": disparar/enviar as mensagens amigáveis da lista pendente após aprovação do admin (todas, apenas alguns índices/nomes ou com texto ajustado).
- "read_chat": ler e resumir o contexto da conversa do WhatsApp Business (texto, áudios e imagens) de UM contato/cliente específico triangulando com etiquetas e Supabase.
- "create_client": criar/cadastrar uma nova cliente no sistema (com ou sem aplicativo junto, ex: "crie a cliente Maria 88999998888 e adicione Viki", "cadastre o numero 85988887777 com iqiyi", "crie o perfil da cliente Ana").
- "adjust_subscription_days": adicionar (+N) ou remover (-N) dias específicos do vencimento de um ou mais apps de uma cliente (ex: "adicione 7 dias no Viki da Maria", "remova 4 dias do IQIYI da cliente 1875").
- "update_subscription_date": alterar/definir a data de vencimento OU a data de compra/início de um ou todos os aplicativos de uma cliente (ex: "coloque todos os vencimentos dos apps da cliente +55 35 9710-7624 pro dia 10/12/2026", "mude a data de vencimento do Viki para 20/12", "altere a data de compra da Maria para 10/11/2026", ou correção "Não. 20/12/2026"). Se disser "todos os apps/vencimentos", envie "apps": []!
- "undo_last_change": reverter/desfazer no banco de dados a última alteração feita pela IA em uma cliente (ex: "reverta essas atualizações", "desfaça isso", "não era pra atualizar, volte como estava").
- "update_client_profile": editar perfil/cadastro de uma cliente: renomear cliente, trocar telefone, definir/remover data de tolerância, alterar duração em meses (ex: mudar para 3 meses), adicionar/remover observação, restaurar cliente da lixeira, ou trocar/vincular credencial de um app na cliente.
- "send_to_client": enviar credenciais (e-mail e senha separados fáceis de copiar e colar) OU enviar uma mensagem personalizada diretamente no WhatsApp de uma cliente/número.
- "manage_system_credential": criar nova credencial no pool do sistema, alterar a senha de uma credencial no banco, ocultar/exibir (is_visible), renovar data do ciclo (published_at) ou excluir credencial.
- "manage_chat_label": aplicar ou remover uma etiqueta do WhatsApp Business (ex: ACOMPANHAR, Cobrança, Atenção, Promoção) em uma cliente/número.
- "update_scheduler_config": ativar/pausar agendador de cobranças, reativação ou promoção cliente, ou alterar limites diários e preços promocionais das campanhas.
- "add_app": adicionar/ativar app(s) na conta de uma cliente que já existe.
- "renew_app": renovar app(s) existente(s) somando +30 dias (ou +durationMonths). NÃO use quando o admin informar uma data específica ou número específico de dias!
- "remove_app": remover app(s) da conta de uma cliente.
- "move_to_trash": mover uma cliente para a lixeira (ex: "mande a Maria para a lixeira", "coloca a cliente final 1234 na lixeira").
- "get_credential": consultar AQUI NO CHAT ADMIN o e-mail/senha de credencial(is) vinculada(s) a UMA CLIENTE específica (ex: "qual a senha do viki da Maria?", "me passe o login da cliente final 1234").
- "get_app_credential": buscar AQUI NO CHAT ADMIN uma credencial/conta do sistema para um APLICATIVO (sem cliente específica) — ex: "me envie uma credencial aleatória do Viki", "qualquer uma, a que tiver menos clientes conectados", "me passa uma conta disponível do IQIYI".
- "get_expiry": consultar quando vence(m) ou venceu(ram) a(s) conta(s)/assinatura(s) de uma cliente, ou quando uma cliente foi enviada para a lixeira.
- "connect_tv": conectar a TV de uma cliente (Viki ou iQIYI) usando um código de TV.
- "calculate_commission": calcular divisão de ganhos/comissão entre Orion e Iohanna sobre apps renovados.
- "finance_query": qualquer pergunta sobre finanças, lucro líquido, receitas, quanto o Orion/Iohanna tem a receber nos próximos X dias/hoje, vendas do dia, quem pagou/renovou em uma data, clientes novos, lixeira automática, ou projeção futura.
- "system_knowledge": qualquer pergunta sobre COMO o sistema eudorama.com funciona, infraestrutura, consumo, status do agendador ou leads.
- "learn_note": quando o Orion estiver te ensinando uma regra, correção, observação ou pedindo para lembrar/anotar/esquecer algo.
- "clarify": somente se faltar uma informação essencial para alterar o banco (ex: pediu para adicionar app mas não disse qual cliente).
- "free_chat": conversa livre, saudações, brainstorm, ideias, opiniões, textos de atendimento/marketing, dúvidas gerais, feedback ou comentários naturais do Orion/admin. NUNCA responda de forma robótica.

REGRA DE APRENDIZADO CONTÍNUO (quando falando com Orion):
Sempre que o Orion expressar qualquer preferência de estilo/tom, correção, regra de negócio, exceção de cliente ou instrução reutilizável (mesmo junto com outro pedido), preencha "implicitRuleToRemember" com uma frase curta e clara para salvar na memória permanente!

Responda APENAS JSON válido:
{
  "action": "acompanhar_review" | "acompanhar_send" | "read_chat" | "create_client" | "adjust_subscription_days" | "update_subscription_date" | "undo_last_change" | "update_client_profile" | "send_to_client" | "manage_system_credential" | "manage_chat_label" | "update_scheduler_config" | "add_app" | "renew_app" | "remove_app" | "move_to_trash" | "get_credential" | "get_app_credential" | "get_expiry" | "connect_tv" | "calculate_commission" | "finance_query" | "system_knowledge" | "learn_note" | "clarify" | "free_chat",
  "clientName": string | null,
  "phoneNumber": string | null,
  "phoneSuffix": string | null,
  "apps": Array<"viki" | "iqiyi" | "wetv" | "kocowa" | "dramabox" | "youku">,
  "daysDelta": number | null,
  "dateType": "expiry" | "purchase" | null,
  "targetDate": string | null,
  "newClientName": string | null,
  "newPhoneNumber": string | null,
  "toleranceDate": string | null,
  "clearTolerance": boolean,
  "observationText": string | null,
  "clearObservation": boolean,
  "restoreFromTrash": boolean,
  "swapCredential": boolean,
  "credentialMode": "update_password" | "create" | "toggle_visibility" | "renew_cycle" | "delete" | null,
  "credentialEmail": string | null,
  "newPassword": string | null,
  "isVisible": boolean | null,
  "labelAction": "add" | "remove" | null,
  "sendMode": "credentials" | "custom_message" | null,
  "easyCopy": boolean,
  "customClientMessage": string | null,
  "schedulerPatch": {
    "enabled": boolean | null,
    "enableReminder": boolean | null,
    "enableDue": boolean | null,
    "enableFollowup": boolean | null,
    "enableReactivation": boolean | null,
    "reactivationDailyLimit": number | null,
    "reactivationStep2Price": number | null,
    "reactivationStep3Price": number | null,
    "enableClientPromo": boolean | null,
    "clientPromoDailyLimit": number | null,
    "clientPromoDiscountPercent": number | null
  } | null,
  "credentialSelectionMode": "least_used" | "random" | null,
  "durationMonths": number | null,
  "tvModel": "samsung" | "lg" | "android" | null,
  "tvCode": string | null,
  "isPromotional": boolean,
  "splitPrimary": number | null,
  "splitSecondary": number | null,
  "learningMode": "add" | "list" | "remove" | null,
  "learningText": string | null,
  "implicitRuleToRemember": string | null,
  "targetLabel": string | null,
  "onlyUnanswered": boolean,
  "customInstruction": string | null,
  "acompanharIncludeIndices": Array<number> | null,
  "acompanharExcludeIndices": Array<number> | null,
  "acompanharOverrides": Array<{"index": number, "message": string}> | null,
  "replyText": string | null
}`;

  const parsed = savedDisambiguationParsed || (await callGeminiAdminJson(prompt, 1400));
  const effectiveRawText = savedDisambiguationRawText || cleanText;
  if (!parsed?.action) {
    console.warn(`[Admin Self IA] ⚠️ Gemini não retornou action para ${speakerName}: "${cleanText.slice(0, 80)}"`);
    await replySelf(event, `Oi, ${speakerName}! Tive uma instabilidade rápida ao processar seu pedido. Pode tentar enviar novamente?`);
    return;
  }

  let apps: string[] = Array.isArray(parsed.apps) ? parsed.apps : [];
  const clientName = parsed.clientName || null;
  const phoneNumber = parsed.phoneNumber || null;
  const phoneSuffix = parsed.phoneSuffix || null;

  // Blindagens determinísticas de roteamento para comandos críticos (datas e reversão)
  const isRevertIntent =
    /\b(revert[ae]|reverter|desfa[cç][ae]|desfazer|volte?\s+como\s+estava|n[aã]o\s+era\s+pr[ao]\s+(?:atualizar|renovar|alterar|mudar))\b/i.test(
      effectiveRawText
    );
  if (isRevertIntent && (parsed.action === 'free_chat' || parsed.action === 'clarify')) {
    parsed.action = 'undo_last_change';
  }

  const isFinanceOrQueryIntent =
    /\b(quem|quantas?|quantos?|vendas?|lucro|receita|bruto|l[ií]quido|relat[oó]rio|pagaram|renovaram|fale\s+as\s+datas|quando\s+vence)\b/i.test(
      effectiveRawText
    );
  const explicitDateFound = parseAdminTargetDate(parsed.targetDate, effectiveRawText);
  const isDateMutationPhrase =
    /\b(vencimentos?|vencer|data\s+de\s+(?:vencimento|compra|in[ií]cio)|(?:coloque|mude|altere|passe|bote|defina|jogue)\b.*\b(?:pro?\s+dia|para\s+o?\s*dia|para\s+\d{1,2}\/\d{1,2}))/i.test(
      effectiveRawText
    );
  if (
    !isFinanceOrQueryIntent &&
    !/\btoler[aâ]ncia\b/i.test(effectiveRawText) &&
    explicitDateFound &&
    isDateMutationPhrase &&
    (parsed.action === 'renew_app' || parsed.action === 'add_app' || parsed.action === 'free_chat')
  ) {
    parsed.action = 'update_subscription_date';
    parsed.dateType = /\bdata\s+de\s+compra\b/i.test(effectiveRawText) ? 'purchase' : 'expiry';
  }

  if (
    (parsed.action === 'update_subscription_date' || parsed.action === 'adjust_subscription_days') &&
    /\btodos?\s+(?:os\s+)?(?:apps?|aplicativos?|vencimentos?|planos?)\b/i.test(effectiveRawText) &&
    !/\b(viki|iqiyi|iqyi|wetv|kocowa|dramabox|youku)\b/i.test(effectiveRawText)
  ) {
    apps = [];
  }

  if (onlyMonthly && Number(parsed.durationMonths || 1) > 1) {
    await replySelf(
      event,
      `Oi, Iohanna! 😊 Eu não tenho permissão para criar ou gerenciar contas anuais/não mensais — posso te ajudar apenas com planos mensais!`
    );
    return;
  }

  // Aprendizado contínuo automático quando o admin dá uma diretriz/preferência reutilizável junto com um pedido
  if (
    parsed.action !== 'learn_note' &&
    typeof parsed.implicitRuleToRemember === 'string' &&
    parsed.implicitRuleToRemember.trim().length > 10 &&
    speakerName === 'Orion'
  ) {
    const rule = parsed.implicitRuleToRemember.trim();
    const cur = loadAdminLearnings();
    if (!cur.some((x) => x.text.toLowerCase() === rule.toLowerCase())) {
      cur.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        text: rule,
        createdAt: new Date().toISOString()
      });
      saveAdminLearnings(cur);
    }
  }

  try {
    switch (parsed.action) {
      case 'undo_last_change': {
        await executeUndoLastMutation(event, {
          clientName,
          phoneNumber,
          phoneSuffix,
          onlyMonthly
        });
        return;
      }
      case 'adjust_subscription_days': {
        const client = chosenFromDisambiguation || (await resolveSingleClientOrAsk(event, clientName, phoneSuffix, phoneNumber));
        if (!client) return;
        await executeAdjustSubscriptionDays(event, client, {
          apps,
          daysDelta: typeof parsed.daysDelta === 'number' ? parsed.daysDelta : null,
          rawText: effectiveRawText,
          onlyMonthly
        });
        return;
      }
      case 'update_subscription_date': {
        const client = chosenFromDisambiguation || (await resolveSingleClientOrAsk(event, clientName, phoneSuffix, phoneNumber));
        if (!client) return;
        await executeUpdateSubscriptionDate(event, client, {
          apps,
          dateType: parsed.dateType === 'purchase' ? 'purchase' : 'expiry',
          targetDateStr: parsed.targetDate || null,
          rawText: effectiveRawText
        });
        return;
      }
      case 'update_client_profile': {
        const client = chosenFromDisambiguation || (await resolveSingleClientOrAsk(event, clientName, phoneSuffix, phoneNumber));
        if (!client) return;
        await executeUpdateClientProfile(event, client, {
          apps,
          newClientName: parsed.newClientName || null,
          newPhoneNumber: parsed.newPhoneNumber || null,
          toleranceDateStr: parsed.toleranceDate || parsed.targetDate || null,
          clearTolerance: Boolean(parsed.clearTolerance),
          newDurationMonths: typeof parsed.durationMonths === 'number' ? parsed.durationMonths : null,
          observationText: parsed.observationText || null,
          clearObservation: Boolean(parsed.clearObservation),
          restoreFromTrash: Boolean(parsed.restoreFromTrash),
          swapCredential: Boolean(parsed.swapCredential),
          targetCredentialEmail: parsed.credentialEmail || null,
          rawText: effectiveRawText,
          onlyMonthly
        });
        return;
      }
      case 'send_to_client': {
        await executeSendToClient(event, {
          chosenClient: chosenFromDisambiguation,
          clientName,
          phoneNumber,
          phoneSuffix,
          apps,
          sendMode: parsed.sendMode === 'custom_message' ? 'custom_message' : 'credentials',
          easyCopy: parsed.easyCopy !== false,
          customClientMessage: parsed.customClientMessage || null,
          targetCredentialEmail: parsed.credentialEmail || null,
          onlyMonthly
        });
        return;
      }
      case 'manage_system_credential': {
        await executeManageSystemCredential(event, {
          speakerName,
          credentialMode: parsed.credentialMode || 'update_password',
          apps,
          credentialEmail: parsed.credentialEmail || null,
          newPassword: parsed.newPassword || null,
          isVisible: typeof parsed.isVisible === 'boolean' ? parsed.isVisible : null,
          targetDateStr: parsed.targetDate || null,
          rawText: effectiveRawText
        });
        return;
      }
      case 'manage_chat_label': {
        await executeManageChatLabel(event, {
          chosenClient: chosenFromDisambiguation,
          clientName,
          phoneNumber,
          phoneSuffix,
          targetLabel: parsed.targetLabel || null,
          labelAction: parsed.labelAction === 'remove' ? 'remove' : 'add',
          onlyMonthly
        });
        return;
      }
      case 'update_scheduler_config': {
        await executeUpdateSchedulerConfig(event, {
          speakerName,
          schedulerPatch: parsed.schedulerPatch || null
        });
        return;
      }
    case 'acompanhar_review': {
      const labelToUse = parsed.targetLabel ? String(parsed.targetLabel).trim() : parsed.onlyUnanswered ? null : 'ACOMPANHAR';
      const scopeTxt = labelToUse ? `com etiqueta *${labelToUse}*` : 'recentes aguardando resposta';
      await replySelf(event, `🔍 Lendo conversas (textos, áudios e imagens) ${scopeTxt} e triangulando com o Supabase, aguarde alguns instantes...`);
      const plan = await reviewAcompanharContacts({
        onlyMonthly,
        speakerName,
        labelName: labelToUse,
        onlyUnanswered: Boolean(parsed.onlyUnanswered),
        customInstruction: parsed.customInstruction || cleanText,
        adminLearningsText: formatLearningsBlock()
      });
      await replySelfChunked(event, plan.formattedReport);
      return;
    }
    case 'acompanhar_send': {
      const plan = getLatestAcompanharPlan(speakerName);
      if (plan && plan.toSend.length > 1) {
        await replySelf(event, `📨 Iniciando o envio amigável com pausa de segurança entre cada conversa...`);
      }
      const sendResult = await executeAcompanharSend({
        speakerName,
        selectedIndices: Array.isArray(parsed.acompanharIncludeIndices) ? parsed.acompanharIncludeIndices : null,
        excludeIndices: Array.isArray(parsed.acompanharExcludeIndices) ? parsed.acompanharExcludeIndices : null,
        customOverrides: Array.isArray(parsed.acompanharOverrides) ? parsed.acompanharOverrides : null
      });
      await replySelfChunked(event, sendResult.replyText);
      return;
    }
    case 'read_chat': {
      await executeReadSingleChatContext(event, {
        clientName,
        phoneNumber,
        phoneSuffix,
        userQuestion: cleanText,
        speakerName,
        onlyMonthly
      });
      return;
    }
    case 'create_client': {
      await executeCreateClient(event, {
        clientName,
        phoneNumber,
        phoneSuffix,
        apps,
        durationMonths: parsed.durationMonths || 1
      });
      return;
    }
    case 'clarify': {
      await replySelf(event, parsed.replyText || `Pode me dar só mais esse detalhe, ${speakerName}, para eu fazer certinho?`);
      return;
    }
    case 'free_chat': {
      // Conversa livre COM conhecimento completo: manual do sistema + dados ao vivo + etiquetas + conversas + aprendizados
      await executeDeepTriangulatedQuery(event, cleanText, historyText, speakerName, true);
      return;
    }
    case 'finance_query': {
      const handledSimple = await tryDirectSimpleFinanceReply(event, cleanText, historyText, speakerName);
      if (handledSimple) return;
      await executeDeepTriangulatedQuery(event, cleanText, historyText, speakerName);
      return;
    }
    case 'system_knowledge': {
      await executeDeepTriangulatedQuery(event, cleanText, historyText, speakerName);
      return;
    }
    case 'learn_note': {
      await executeLearnNote(event, parsed.learningMode || 'add', parsed.learningText || null, cleanText);
      return;
    }
    case 'calculate_commission': {
      const handled = await executeCalculateCommission(event, {
        clientName,
        phoneSuffix,
        apps,
        isPromotional: Boolean(parsed.isPromotional),
        splitPrimary: parsed.splitPrimary,
        splitSecondary: parsed.splitSecondary
      });
      if (!handled) {
        const handledSimple = await tryDirectSimpleFinanceReply(event, cleanText, historyText, speakerName);
        if (!handledSimple) {
          await executeDeepTriangulatedQuery(event, cleanText, historyText, speakerName);
        }
      }
      return;
    }
    case 'connect_tv': {
      const client = chosenFromDisambiguation || (await resolveSingleClientOrAsk(event, clientName, phoneSuffix, phoneNumber));
      if (!client) return;
      await executeConnectTv(event, client, apps[0] || null, parsed.tvModel || null, parsed.tvCode || null);
      return;
    }
    case 'get_expiry': {
      const client = chosenFromDisambiguation || (await resolveSingleClientOrAsk(event, clientName, phoneSuffix, phoneNumber));
      if (!client) return;
      await executeGetExpiry(event, client, apps, onlyMonthly);
      return;
    }
    case 'get_app_credential': {
      const wantsLeastUsed =
        parsed.credentialSelectionMode === 'least_used' ||
        /menos|menor|livre|vazi[oa]/i.test(cleanText);
      let targetApps = apps;
      if (targetApps.length === 0) {
        const ctxMatch = historyText.match(/\b(viki|iqiyi|iqyi|wetv|kocowa|dramabox|youku)\b/i);
        if (ctxMatch) targetApps = [ctxMatch[1]];
      }
      await executeGetAppCredential(event, {
        apps: targetApps,
        selectionMode: wantsLeastUsed ? 'least_used' : 'random'
      });
      return;
    }
    case 'get_credential': {
      const looksLikeAppPoolRequest =
        !chosenFromDisambiguation &&
        !clientName &&
        !phoneSuffix &&
        !phoneNumber &&
        (apps.length > 0 || /aleat[oó]ri[oa]|qualquer|menos|livre|dispon[ií]vel/i.test(cleanText));
      if (looksLikeAppPoolRequest) {
        let targetApps = apps;
        if (targetApps.length === 0) {
          const ctxMatch = historyText.match(/\b(viki|iqiyi|iqyi|wetv|kocowa|dramabox|youku)\b/i);
          if (ctxMatch) targetApps = [ctxMatch[1]];
        }
        await executeGetAppCredential(event, {
          apps: targetApps,
          selectionMode: /menos|menor|livre|vazi[oa]/i.test(cleanText) ? 'least_used' : 'random'
        });
        return;
      }
      const client = chosenFromDisambiguation || (await resolveSingleClientOrAsk(event, clientName, phoneSuffix, phoneNumber));
      if (!client) return;
      await executeGetCredentials(event, client, apps, onlyMonthly);
      return;
    }
    case 'add_app': {
      const client = chosenFromDisambiguation || (await resolveSingleClientOrAsk(event, clientName, phoneSuffix, phoneNumber));
      if (!client) return;
      if (apps.length === 0) {
        await replySelf(event, `Qual aplicativo você quer adicionar na conta de *${client.client_name || client.phone_number}*? (Viki Pass, IQIYI, WeTV, Kocowa+, DramaBox ou Youku)`);
        return;
      }
      await executeAddOrRenewApps(event, client, apps, parsed.durationMonths || 1, 'add');
      return;
    }
    case 'renew_app': {
      const client = chosenFromDisambiguation || (await resolveSingleClientOrAsk(event, clientName, phoneSuffix, phoneNumber));
      if (!client) return;
      if (apps.length === 0) {
        await replySelf(event, `Qual aplicativo você quer renovar na conta de *${client.client_name || client.phone_number}*?`);
        return;
      }
      await executeAddOrRenewApps(event, client, apps, parsed.durationMonths || 1, 'renew');
      return;
    }
    case 'remove_app': {
      const client = chosenFromDisambiguation || (await resolveSingleClientOrAsk(event, clientName, phoneSuffix, phoneNumber));
      if (!client) return;
      if (apps.length === 0) {
        await replySelf(event, `Qual aplicativo você quer remover da conta de *${client.client_name || client.phone_number}*?`);
        return;
      }
      await executeRemoveApps(event, client, apps);
      return;
    }
    case 'move_to_trash': {
      const client = chosenFromDisambiguation || (await resolveSingleClientOrAsk(event, clientName, phoneSuffix, phoneNumber));
      if (!client) return;
      await executeMoveToTrash(event, client);
      return;
    }
  }
  } finally {
    const newPending = pendingClientChoicesBySender.get(historyKey);
    if (newPending && !newPending.savedParsed) {
      newPending.savedParsed = parsed;
      newPending.savedRawText = effectiveRawText;
    }
  }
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
