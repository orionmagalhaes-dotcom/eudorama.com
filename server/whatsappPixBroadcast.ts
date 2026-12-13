import fs from 'fs';
import path from 'path';
import { getServerSupabase } from './supabaseServer.ts';
import {
  deleteWhatsAppChat,
  getAllStoredChatSummaries,
  getChatLabelsForContact,
  getPhoneDigitsVariants,
  getWhatsAppStatus,
  sendWhatsAppTextMessage,
} from './whatsappService.ts';
import { isAuthorizedAdminPhone, isBlockedAiPhone, ORION_NOTIFY_PHONE } from './adminAccess.ts';
import { isSubscriptionActiveNow, normalizeSubscriptions } from '../services/credentialRebalance.ts';

const CAMPAIGN_ID = 'pix_cpf_broadcast_2026_12_11';
const STATE_FILE = path.resolve(path.join('artifacts', `${CAMPAIGN_ID}.json`));

// Janela solicitada: amanhã (2026-12-11) das 08:00 às 11:00 horário de Brasília (-03:00)
const WINDOW_START_MS = Date.parse('2026-12-11T08:00:00-03:00');
const WINDOW_END_MS = Date.parse('2026-12-11T11:00:00-03:00');
const TEN_MINUTES_MS = 10 * 60 * 1000;

interface PendingDeleteItem {
  phone: string;
  jidUsed: string;
  messageId?: string;
  messageTimestamp?: number;
  sentAtMs: number;
  deleteAtMs: number;
  done?: boolean;
}

interface BroadcastState {
  campaignId: string;
  windowStartIso: string;
  windowEndIso: string;
  sentPhones: string[];
  failedPhones: Array<{ phone: string; error: string }>;
  pendingDeletes: PendingDeleteItem[];
  deletedChatsCount: number;
  skippedLabeledCount: number;
  finishedSendingAtMs?: number;
  fullSweepDone?: boolean;
  completed?: boolean;
  lastRunError?: string;
}

let stateCache: BroadcastState | null = null;
let schedulerStarted = false;
let sendLoopRunning = false;
let deleteCheckRunning = false;

function defaultState(): BroadcastState {
  return {
    campaignId: CAMPAIGN_ID,
    windowStartIso: new Date(WINDOW_START_MS).toISOString(),
    windowEndIso: new Date(WINDOW_END_MS).toISOString(),
    sentPhones: [],
    failedPhones: [],
    pendingDeletes: [],
    deletedChatsCount: 0,
    skippedLabeledCount: 0,
  };
}

function loadState(): BroadcastState {
  if (stateCache) return stateCache;
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        stateCache = { ...defaultState(), ...parsed };
        return stateCache!;
      }
    }
  } catch {}
  stateCache = defaultState();
  return stateCache;
}

async function saveState(st: BroadcastState): Promise<void> {
  stateCache = st;
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(st, null, 2));
  } catch {}
  try {
    const supabase = getServerSupabase();
    await supabase
      .from('history_settings')
      .upsert({ key: CAMPAIGN_ID, value: JSON.stringify(st) }, { onConflict: 'key' });
  } catch {}
}

async function hydrateStateFromSupabaseIfEmpty(): Promise<void> {
  const local = loadState();
  if (local.sentPhones.length > 0 || local.completed) return;
  try {
    const supabase = getServerSupabase();
    const { data } = await supabase
      .from('history_settings')
      .select('value')
      .eq('key', CAMPAIGN_ID)
      .maybeSingle();
    if (data?.value) {
      const parsed = JSON.parse(data.value);
      if (parsed && typeof parsed === 'object') {
        stateCache = { ...defaultState(), ...parsed };
      }
    }
  } catch {}
}

function buildPixCpfMessage(clientName?: string | null): string {
  const raw = String(clientName || '').trim();
  const cleanName =
    raw && raw.toLowerCase() !== 'null' && raw.toLowerCase() !== 'sem nome'
      ? raw.split(/\s+/)[0]
      : 'Dorameira';

  return (
    `Olá, ${cleanName}! Tudo bem? Aqui é o *Orion*, da *EuDorama* 💜\n\n` +
    `Peço perdão pelo horário e pelo incômodo, mas estou passando rapidinho apenas para deixar um aviso importante: agora a nossa chave Pix padrão para pagamentos é o meu CPF: 02446198325.\n\n` +
    `É só para facilitar os seus próximos pagamentos e evitar qualquer dúvida, tá bom? Muito obrigado pela confiança de sempre e ótimos doramas! 🌸🍿`
  );
}

function isProtectedNumber(phoneDigits: string): boolean {
  const digits = String(phoneDigits || '').replace(/\D/g, '');
  if (!digits || digits.length < 10) return true;
  if (isAuthorizedAdminPhone(digits) || isBlockedAiPhone(digits)) return true;

  const status = getWhatsAppStatus();
  const myPhone = String(status.userPhone || '').replace(/\D/g, '');
  if (myPhone) {
    const myVars = new Set(getPhoneDigitsVariants(myPhone));
    if (getPhoneDigitsVariants(digits).some((v) => myVars.has(v))) return true;
  }
  const orionVars = new Set(getPhoneDigitsVariants(ORION_NOTIFY_PHONE));
  if (getPhoneDigitsVariants(digits).some((v) => orionVars.has(v))) return true;
  return false;
}

async function fetchActiveClientTargets(): Promise<Array<{ phone: string; name: string }>> {
  const supabase = getServerSupabase();
  const { data: clients, error } = await supabase
    .from('clients')
    .select('id, client_name, phone_number, subscriptions, duration_months, deleted')
    .eq('deleted', false);
  if (error || !Array.isArray(clients)) return [];

  const targets: Array<{ phone: string; name: string }> = [];
  const seenDigits = new Set<string>();

  for (const c of clients) {
    const subs = normalizeSubscriptions(c.subscriptions || [], c.duration_months || 1);
    const hasActive = subs.some((s) => {
      const p = s.split('|');
      return isSubscriptionActiveNow(
        p[1] || '',
        parseInt(p[3] || String(c.duration_months || 1), 10) || 1,
        p[4] || ''
      );
    });
    if (!hasActive) continue;

    const digits = String(c.phone_number || '').replace(/\D/g, '');
    if (isProtectedNumber(digits)) continue;

    const variants = getPhoneDigitsVariants(digits);
    if (variants.some((v) => seenDigits.has(v))) continue;
    variants.forEach((v) => seenDigits.add(v));

    targets.push({
      phone: digits,
      name: String(c.client_name || '').trim(),
    });
  }

  return targets;
}

function isChatUnlabeled(jidOrPhone: string, phoneFallback?: string): boolean {
  const l1 = getChatLabelsForContact(jidOrPhone);
  if (l1.length > 0) return false;
  if (phoneFallback) {
    const l2 = getChatLabelsForContact(phoneFallback);
    if (l2.length > 0) return false;
  }
  return true;
}

async function processPendingAndFinalDeletions(): Promise<void> {
  if (deleteCheckRunning) return;
  deleteCheckRunning = true;
  try {
    const st = loadState();
    if (st.completed) return;
    const status = getWhatsAppStatus();
    if (status.state !== 'connected') return;

    const now = Date.now();
    let changed = false;

    for (const item of st.pendingDeletes) {
      if (item.done || now < item.deleteAtMs) continue;
      item.done = true;
      changed = true;

      if (!isChatUnlabeled(item.jidUsed, item.phone)) {
        st.skippedLabeledCount++;
        continue;
      }

      const delRes = await deleteWhatsAppChat(item.phone, {
        jid: item.jidUsed,
        lastMessageId: item.messageId,
        lastMessageTimestamp: item.messageTimestamp,
      });
      if (delRes.success) {
        st.deletedChatsCount++;
      }
      await new Promise((r) => setTimeout(r, 450));
    }

    // Varredura geral 10 minutos após o término dos envios para apagar TODAS as conversas sem etiqueta
    if (
      st.finishedSendingAtMs &&
      !st.fullSweepDone &&
      now >= st.finishedSendingAtMs + TEN_MINUTES_MS
    ) {
      const summaries = getAllStoredChatSummaries(5000);
      for (const chat of summaries) {
        const lastMsg = chat.messages[chat.messages.length - 1];
        const jid = lastMsg?.remoteJid || '';
        if (!jid || jid.includes('@g.us') || jid.includes('broadcast')) continue;
        if (isProtectedNumber(chat.phoneKey)) continue;
        if (!isChatUnlabeled(jid, chat.phoneKey)) continue;

        const delRes = await deleteWhatsAppChat(chat.phoneKey, {
          jid,
          lastMessageId: lastMsg?.id,
          lastMessageTimestamp: lastMsg?.timestampMs ? Math.floor(lastMsg.timestampMs / 1000) : undefined,
        });
        if (delRes.success) {
          st.deletedChatsCount++;
        }
        await new Promise((r) => setTimeout(r, 450));
      }

      st.fullSweepDone = true;
      st.completed = true;
      changed = true;

      const summaryMsg =
        `✅ *Aviso da nova chave Pix (CPF 02446198325) concluído!*\n\n` +
        `• Mensagens enviadas: *${st.sentPhones.length}*\n` +
        `• Falhas: *${st.failedPhones.length}*\n` +
        `• Conversas sem etiqueta apagadas após 10 min: *${st.deletedChatsCount}*\n` +
        `• Conversas com etiqueta mantidas: *${st.skippedLabeledCount}*`;
      await sendWhatsAppTextMessage(ORION_NOTIFY_PHONE, summaryMsg).catch(() => {});
    }

    if (changed) {
      await saveState(st);
    }
  } finally {
    deleteCheckRunning = false;
  }
}

async function runBroadcastSendLoop(): Promise<void> {
  if (sendLoopRunning) return;
  sendLoopRunning = true;
  try {
    const st = loadState();
    if (st.finishedSendingAtMs || st.completed) return;

    const status = getWhatsAppStatus();
    if (status.state !== 'connected') return;

    const allTargets = await fetchActiveClientTargets();
    const sentSet = new Set<string>();
    for (const p of st.sentPhones) {
      getPhoneDigitsVariants(p).forEach((v) => sentSet.add(v));
    }

    const remaining = allTargets.filter(
      (t) => !getPhoneDigitsVariants(t.phone).some((v) => sentSet.has(v))
    );

    if (remaining.length === 0) {
      st.finishedSendingAtMs = Date.now();
      await saveState(st);
      return;
    }

    console.log(
      `[PixBroadcast] 🚀 Iniciando envio anti-ban para ${remaining.length} cliente(s) ativo(s) (janela 08:00-11:00 BRT)...`
    );

    for (let i = 0; i < remaining.length; i++) {
      const target = remaining[i];
      const curStatus = getWhatsAppStatus();
      if (curStatus.state !== 'connected') {
        console.warn('[PixBroadcast] ⏸️ WhatsApp desconectou; retomará automaticamente ao reconectar.');
        return;
      }

      const msg = buildPixCpfMessage(target.name);
      const sendRes = await sendWhatsAppTextMessage(target.phone, msg);
      const nowMs = Date.now();

      if (sendRes.success) {
        st.sentPhones.push(target.phone);
        st.pendingDeletes.push({
          phone: target.phone,
          jidUsed: sendRes.jidUsed || `${target.phone}@s.whatsapp.net`,
          messageId: sendRes.messageId,
          messageTimestamp: sendRes.messageTimestamp,
          sentAtMs: nowMs,
          deleteAtMs: nowMs + TEN_MINUTES_MS,
        });
      } else {
        st.failedPhones.push({
          phone: target.phone,
          error: sendRes.error || 'Erro desconhecido',
        });
      }
      await saveState(st);

      // Pacing anti-ban: distribui uniformemente dentro de 08:00–11:00 (entre 45s e 90s + jitter)
      if (i < remaining.length - 1) {
        const leftCount = remaining.length - 1 - i;
        const msLeftInWindow = Math.max(0, WINDOW_END_MS - Date.now());
        const idealMs = leftCount > 0 ? Math.floor(msLeftInWindow / leftCount) : 60_000;
        const clampedMs = Math.min(90_000, Math.max(45_000, idealMs));
        const jitterFactor = 0.88 + Math.random() * 0.24; // ±12%
        const delayMs = Math.max(40_000, Math.round(clampedMs * jitterFactor));
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }

    st.finishedSendingAtMs = Date.now();
    await saveState(st);
    console.log(
      `[PixBroadcast] ✅ Envios concluídos (${st.sentPhones.length} enviado(s)). Exclusão das conversas sem etiqueta após 10 minutos.`
    );
  } catch (err: any) {
    const st = loadState();
    st.lastRunError = err?.message || String(err);
    await saveState(st);
  } finally {
    sendLoopRunning = false;
  }
}

export function getPixBroadcastStatus() {
  const st = loadState();
  return {
    campaignId: st.campaignId,
    windowStartIso: st.windowStartIso,
    windowEndIso: st.windowEndIso,
    sentCount: st.sentPhones.length,
    failedCount: st.failedPhones.length,
    pendingDeletesCount: st.pendingDeletes.filter((d) => !d.done).length,
    deletedChatsCount: st.deletedChatsCount,
    skippedLabeledCount: st.skippedLabeledCount,
    finishedSendingAt: st.finishedSendingAtMs ? new Date(st.finishedSendingAtMs).toISOString() : null,
    fullSweepDone: Boolean(st.fullSweepDone),
    completed: Boolean(st.completed),
    sendingNow: sendLoopRunning,
    lastRunError: st.lastRunError || null,
  };
}

export function startPixBroadcastScheduler() {
  if (schedulerStarted) return;
  schedulerStarted = true;
  void hydrateStateFromSupabaseIfEmpty();

  const tick = () => {
    const st = loadState();
    if (st.completed) return;

    const now = Date.now();
    // Inicia envio automaticamente a partir das 08:00 de 2026-12-11 (e retoma se houver pendentes)
    if (now >= WINDOW_START_MS && !st.finishedSendingAtMs && !sendLoopRunning) {
      void runBroadcastSendLoop();
    }
    if (st.pendingDeletes.some((d) => !d.done) || (st.finishedSendingAtMs && !st.fullSweepDone)) {
      void processPendingAndFinalDeletions();
    }
  };

  setInterval(tick, 15_000).unref?.();
  setTimeout(tick, 3_000).unref?.();
}
