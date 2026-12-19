import fs from 'fs';
import path from 'path';
import { callGeminiWithFallback } from './geminiClient.ts';
import { getServerSupabase } from './supabaseServer.ts';
import {
  deleteWhatsAppChat,
  getAllActiveLabelsWithContacts,
  getChatLabelsForContact,
  getChatTranscript,
  getKnownWhatsAppContactName,
  getPhoneDigitsVariants,
  getWhatsAppStatus,
  hasChatOrMessageLabel,
  isAutomationPausedForContact,
  registerIncomingMessageHandler,
  registerLabelAssociationHandler,
  requestOnDemandChatHistory,
  sendWhatsAppTextMessage,
  type LabelAssociationEvent,
  type StoredChatMessage
} from './whatsappService.ts';

const ARTIFACTS_DIR = path.resolve(process.cwd(), 'artifacts');
const STATE_FILE = path.join(ARTIFACTS_DIR, 'whatsapp-label-automations.json');
const SUPABASE_STATE_KEY = 'whatsapp_label_automations_v1';

export const ONE_DAY_MS = 24 * 60 * 60 * 1000;
export const TWO_DAYS_MS = 48 * 60 * 60 * 1000;
const CYCLE_INTERVAL_MS = 5 * 60 * 1000;

export type LabelAutomationEntry = {
  key: string;
  jid: string;
  phoneDigits: string;
  apagarFirstSeenAt: string | null;
  apagarDeletedAt: string | null;
  acompanharFirstSeenAt: string | null;
  acompanharFollowUpSentAt: string | null;
  acompanharDeletedAt: string | null;
  updatedAt: string;
};

type PersistedState = {
  version: number;
  entries: Record<string, LabelAutomationEntry>;
};

const entriesMap = new Map<string, LabelAutomationEntry>();
let stateLoaded = false;
let initialized = false;
let cycleRunning = false;
let supabaseSaveTimer: NodeJS.Timeout | null = null;

export function normalizeLabelToken(label: string): string {
  return String(label || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function normalizePhoneKey(phoneOrDigits: string): string {
  const digits = String(phoneOrDigits || '').replace(/\D/g, '');
  if (digits.length >= 10) {
    return digits.startsWith('55') ? digits : `55${digits}`;
  }
  return '';
}

function resolveCanonicalKey(phoneDigits: string, jid: string): string {
  const phoneKey = normalizePhoneKey(phoneDigits);
  if (phoneKey) return phoneKey;
  return String(jid || '').trim();
}

function ensureLoaded() {
  if (stateLoaded) return;
  stateLoaded = true;
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const raw = fs.readFileSync(STATE_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as PersistedState;
    if (parsed?.entries && typeof parsed.entries === 'object') {
      for (const [k, item] of Object.entries(parsed.entries)) {
        if (!item || typeof item !== 'object') continue;
        entriesMap.set(k, {
          key: String(item.key || k),
          jid: String(item.jid || ''),
          phoneDigits: String(item.phoneDigits || ''),
          apagarFirstSeenAt: item.apagarFirstSeenAt || null,
          apagarDeletedAt: item.apagarDeletedAt || null,
          acompanharFirstSeenAt: item.acompanharFirstSeenAt || null,
          acompanharFollowUpSentAt: item.acompanharFollowUpSentAt || null,
          acompanharDeletedAt: item.acompanharDeletedAt || null,
          updatedAt: String(item.updatedAt || new Date().toISOString())
        });
      }
    }
  } catch (err: any) {
    console.warn('[LabelAuto] Erro ao ler estado local:', err?.message || err);
  }
}

function writeFileOnly() {
  try {
    if (!fs.existsSync(ARTIFACTS_DIR)) fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
    const payload: PersistedState = {
      version: 1,
      entries: Object.fromEntries(entriesMap.entries())
    };
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
    fs.renameSync(tmp, STATE_FILE);
  } catch (err: any) {
    console.warn('[LabelAuto] Erro ao salvar estado local:', err?.message || err);
  }
}

async function saveStateToSupabase(): Promise<void> {
  try {
    const supabase = getServerSupabase();
    const payload: PersistedState = {
      version: 1,
      entries: Object.fromEntries(entriesMap.entries())
    };
    await supabase
      .from('history_settings')
      .upsert({ key: SUPABASE_STATE_KEY, value: JSON.stringify(payload) }, { onConflict: 'key' });
  } catch (err: any) {
    console.warn('[LabelAuto] Falha ao salvar estado no Supabase:', err?.message || err);
  }
}

function schedulePersistState() {
  writeFileOnly();
  if (supabaseSaveTimer) return;
  supabaseSaveTimer = setTimeout(() => {
    supabaseSaveTimer = null;
    void saveStateToSupabase();
  }, 4000);
  supabaseSaveTimer.unref?.();
}

async function syncStateFromSupabase(): Promise<void> {
  ensureLoaded();
  try {
    const supabase = getServerSupabase();
    const { data, error } = await supabase
      .from('history_settings')
      .select('value')
      .eq('key', SUPABASE_STATE_KEY)
      .maybeSingle();

    if (error || !data?.value) return;
    const parsed = JSON.parse(String(data.value)) as PersistedState;
    if (!parsed?.entries || typeof parsed.entries !== 'object') return;

    let merged = false;
    for (const [k, remote] of Object.entries(parsed.entries)) {
      if (!remote || typeof remote !== 'object') continue;
      const local = entriesMap.get(k);
      if (!local) {
        entriesMap.set(k, remote);
        merged = true;
      } else {
        const remoteTs = new Date(remote.updatedAt || 0).getTime();
        const localTs = new Date(local.updatedAt || 0).getTime();
        if (remoteTs > localTs) {
          entriesMap.set(k, remote);
          merged = true;
        }
      }
    }
    if (merged) writeFileOnly();
    else if (entriesMap.size > Object.keys(parsed.entries).length) await saveStateToSupabase();
  } catch (err: any) {
    console.warn('[LabelAuto] Falha ao sincronizar estado com Supabase:', err?.message || err);
  }
}

function findEntry(phoneDigits: string, jid: string): LabelAutomationEntry | null {
  const canonical = resolveCanonicalKey(phoneDigits, jid);
  if (canonical && entriesMap.has(canonical)) return entriesMap.get(canonical)!;
  if (jid && entriesMap.has(jid)) return entriesMap.get(jid)!;

  const variants = new Set<string>([
    ...(phoneDigits ? getPhoneDigitsVariants(phoneDigits) : []),
    ...(jid ? getPhoneDigitsVariants(jid) : [])
  ]);

  for (const entry of entriesMap.values()) {
    if (jid && entry.jid === jid) return entry;
    if (variants.size > 0 && entry.phoneDigits) {
      if (getPhoneDigitsVariants(entry.phoneDigits).some((v) => variants.has(v))) {
        return entry;
      }
    }
  }
  return null;
}

function getOrCreateEntry(phoneDigits: string, jid: string): LabelAutomationEntry {
  const existing = findEntry(phoneDigits, jid);
  const canonical = resolveCanonicalKey(phoneDigits, jid) || jid;
  if (existing) {
    if (phoneDigits && !existing.phoneDigits) {
      existing.phoneDigits = normalizePhoneKey(phoneDigits) || phoneDigits;
    }
    if (jid && (!existing.jid || (existing.jid.endsWith('@lid') && jid.endsWith('@s.whatsapp.net')))) {
      existing.jid = jid;
    }
    if (canonical && existing.key !== canonical && !entriesMap.has(canonical)) {
      entriesMap.delete(existing.key);
      existing.key = canonical;
      entriesMap.set(canonical, existing);
    }
    return existing;
  }

  const created: LabelAutomationEntry = {
    key: canonical,
    jid: String(jid || (canonical ? `${canonical}@s.whatsapp.net` : '')),
    phoneDigits: normalizePhoneKey(phoneDigits) || phoneDigits,
    apagarFirstSeenAt: null,
    apagarDeletedAt: null,
    acompanharFirstSeenAt: null,
    acompanharFollowUpSentAt: null,
    acompanharDeletedAt: null,
    updatedAt: new Date().toISOString()
  };
  entriesMap.set(created.key, created);
  return created;
}

export function isBrasiliaFollowUpWindow(now: Date = new Date()): boolean {
  const sp = new Date(now.toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  const day = sp.getDay(); // 0 = Domingo
  const hour = sp.getHours();
  if (day === 0) return false;
  return hour >= 15 && hour < 20;
}

export type ApagarDecision = 'delete' | 'clear_removed' | 'blocked_pause' | 'wait';

export function evaluateApagarEntry(
  entry: LabelAutomationEntry,
  hasApagarNow: boolean,
  hasPauseNow: boolean,
  nowMs: number = Date.now()
): ApagarDecision {
  if (!hasApagarNow) return 'clear_removed';
  if (!entry.apagarFirstSeenAt) return 'wait';
  const seenMs = new Date(entry.apagarFirstSeenAt).getTime();
  if (!Number.isFinite(seenMs)) return 'wait';
  if (nowMs - seenMs < ONE_DAY_MS) return 'wait';
  if (hasPauseNow) return 'blocked_pause';
  return 'delete';
}

export type AcompanharDecision =
  | 'clear_removed'
  | 'skip_has_apagar'
  | 'client_replied'
  | 'wait_silent_period'
  | 'wait_send_window'
  | 'send_followup'
  | 'wait_after_followup'
  | 'blocked_delete_pause'
  | 'delete_after_followup';

export function evaluateAcompanharState(
  entry: LabelAutomationEntry,
  opts: {
    hasAcompanharNow: boolean;
    hasApagarNow: boolean;
    hasPauseNow: boolean;
    transcript: StoredChatMessage[];
    nowMs?: number;
    isSendWindow?: boolean;
  }
): AcompanharDecision {
  const nowMs = opts.nowMs ?? Date.now();
  const isSendWindow = opts.isSendWindow ?? isBrasiliaFollowUpWindow(new Date(nowMs));

  if (!opts.hasAcompanharNow) return 'clear_removed';

  const transcript = [...(opts.transcript || [])].sort((a, b) => a.timestampMs - b.timestampMs);
  const lastMsg = transcript[transcript.length - 1] || null;
  const lastIncomingMsg = [...transcript].reverse().find((m) => !m.fromMe) || null;

  if (entry.acompanharFollowUpSentAt) {
    const sentMs = new Date(entry.acompanharFollowUpSentAt).getTime();
    if (Number.isFinite(sentMs)) {
      if (lastIncomingMsg && lastIncomingMsg.timestampMs > sentMs + 1500) {
        return 'client_replied';
      }
      if (nowMs - sentMs >= TWO_DAYS_MS) {
        if (opts.hasPauseNow) return 'blocked_delete_pause';
        return 'delete_after_followup';
      }
      return 'wait_after_followup';
    }
  }

  if (opts.hasApagarNow) return 'skip_has_apagar';

  const firstSeenMs = entry.acompanharFirstSeenAt ? new Date(entry.acompanharFirstSeenAt).getTime() : NaN;

  if (lastMsg) {
    if (!lastMsg.fromMe) {
      // Se a última mensagem foi da própria cliente (não é ausência de resposta da cliente), não dispara "não tive mais resposta"
      return 'wait_silent_period';
    }
    if (nowMs - lastMsg.timestampMs <= ONE_DAY_MS) {
      return 'wait_silent_period';
    }
  } else {
    if (!Number.isFinite(firstSeenMs) || nowMs - firstSeenMs <= ONE_DAY_MS) {
      return 'wait_silent_period';
    }
  }

  if (!isSendWindow) return 'wait_send_window';
  return 'send_followup';
}

function getLookupTarget(entry: { phoneDigits?: string; jid?: string; key?: string }): string {
  return String(entry.phoneDigits || entry.jid || entry.key || '').trim();
}

function verifyLiveLabels(entry: { phoneDigits?: string; jid?: string; key?: string }): {
  hasApagar: boolean;
  hasAcompanhar: boolean;
  hasPause: boolean;
  labels: string[];
} {
  const candidates = Array.from(new Set([entry.phoneDigits, entry.jid, entry.key].filter(Boolean) as string[]));
  const labelSet = new Set<string>();
  let hasApagar = false;
  let hasAcompanhar = false;

  for (const c of candidates) {
    for (const lbl of getChatLabelsForContact(c)) {
      labelSet.add(lbl);
    }
    if (hasChatOrMessageLabel(c, 'apagar')) hasApagar = true;
    if (hasChatOrMessageLabel(c, 'acompanhar')) hasAcompanhar = true;
  }

  const hasPause = isAutomationPausedForContact(entry.phoneDigits || entry.jid || '', entry.jid || null);

  for (const lbl of labelSet) {
    const norm = normalizeLabelToken(lbl);
    if (norm === 'apagar') hasApagar = true;
    if (norm === 'acompanhar') hasAcompanhar = true;
  }

  return { hasApagar, hasAcompanhar, hasPause, labels: Array.from(labelSet) };
}

function handleLabelAssociationEvent(ev: LabelAssociationEvent) {
  ensureLoaded();
  const normLabel = normalizeLabelToken(ev.labelName);
  if (normLabel !== 'apagar' && normLabel !== 'acompanhar') return;

  const nowIso = new Date().toISOString();
  const entry = getOrCreateEntry(ev.phoneDigits, ev.chatId);

  if (normLabel === 'apagar') {
    if (ev.type === 'add') {
      if (!entry.apagarFirstSeenAt) {
        entry.apagarFirstSeenAt = nowIso;
        entry.apagarDeletedAt = null;
        entry.updatedAt = nowIso;
        schedulePersistState();
        console.log(`[LabelAuto] 🏷️ Etiqueta "Apagar" detectada para ${entry.key}. Exclusão programada para 1 dia.`);
      }
    } else if (ev.type === 'remove') {
      const live = verifyLiveLabels(entry);
      if (!live.hasApagar && entry.apagarFirstSeenAt) {
        entry.apagarFirstSeenAt = null;
        entry.updatedAt = nowIso;
        schedulePersistState();
        console.log(`[LabelAuto] 🏷️ Etiqueta "Apagar" removida de ${entry.key}. Temporizador cancelado.`);
      }
    }
  } else if (normLabel === 'acompanhar') {
    if (ev.type === 'add') {
      if (!entry.acompanharFirstSeenAt) {
        entry.acompanharFirstSeenAt = nowIso;
        entry.acompanharDeletedAt = null;
        entry.updatedAt = nowIso;
        schedulePersistState();
        console.log(`[LabelAuto] 🏷️ Etiqueta "Acompanhar" detectada para ${entry.key}.`);
      }
    } else if (ev.type === 'remove') {
      const live = verifyLiveLabels(entry);
      if (!live.hasAcompanhar && (entry.acompanharFirstSeenAt || entry.acompanharFollowUpSentAt)) {
        entry.acompanharFirstSeenAt = null;
        entry.acompanharFollowUpSentAt = null;
        entry.updatedAt = nowIso;
        schedulePersistState();
        console.log(`[LabelAuto] 🏷️ Etiqueta "Acompanhar" removida de ${entry.key}. Acompanhamento cancelado.`);
      }
    }
  }
}

async function resolveFriendlyClientName(phoneDigits: string, jid: string): Promise<string | null> {
  const variants = getPhoneDigitsVariants(phoneDigits || jid);
  if (variants.length > 0) {
    try {
      const supabase = getServerSupabase();
      const { data } = await supabase
        .from('clients')
        .select('name, phone_number')
        .in('phone_number', variants)
        .limit(1);
      if (Array.isArray(data) && data[0]?.name) {
        const clean = String(data[0].name).trim().split(/\s+/)[0];
        if (clean) return clean;
      }
    } catch { }
  }
  const waName = getKnownWhatsAppContactName(phoneDigits || jid);
  if (waName) {
    const first = String(waName).trim().split(/\s+/)[0];
    if (first) return first;
  }
  return null;
}

function formatTimestampBrasilia(tsMs: number): string {
  try {
    return new Date(tsMs).toLocaleString('pt-BR', {
      timeZone: 'America/Sao_Paulo',
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return '';
  }
}

async function buildAcompanharFollowUpMessage(
  firstName: string | null,
  transcript: StoredChatMessage[]
): Promise<string> {
  const recentLines = transcript.map((m) => {
    const who = m.fromMe ? 'EuDorama' : `Cliente${m.pushName ? ` (${m.pushName})` : ''}`;
    const content = [
      m.mediaLabel,
      m.text,
      m.aiSummary ? `[conteúdo da mídia/áudio: ${m.aiSummary}]` : ''
    ]
      .filter(Boolean)
      .join(' ')
      .trim();
    const ts = formatTimestampBrasilia(m.timestampMs);
    return `${ts ? `[${ts}] ` : ''}${who}: ${content || '(mensagem)'}`;
  });

  const fallback = firstName
    ? `Oi, ${firstName}! Tudo bem por aí? 😊 Como não tive mais retorno seu por aqui, passei só para saber se está tudo certinho ou se ficou alguma dúvida. Qualquer coisa que precisar, estou à disposição! 💖`
    : `Oi, tudo bem por aí? 😊 Como não tive mais retorno seu por aqui, passei só para saber se está tudo certinho ou se ficou alguma dúvida. Qualquer coisa que precisar, estou à disposição! 💖`;

  if (recentLines.length === 0) return fallback;

  try {
    const prompt = `Você é o atendimento humano e super acolhedor da *EuDorama* (streaming de doramas) no WhatsApp.
A conversa está marcada com a etiqueta "Acompanhar" e faz mais de 1 dia que a cliente${firstName ? ` (${firstName})` : ''} não respondeu.

Histórico completo da conversa (${recentLines.length} mensagens, incluindo transcrições de áudios e descrições de fotos/documentos):
${recentLines.join('\n')}

Escreva UMA ÚNICA mensagem curta (2 a 3 linhas), natural, simpática e educada, perguntando se está tudo bem e se ficou alguma dúvida (adaptando suavemente ao assunto recente, se fizer sentido, sem pressionar compra nem soar como robô).
Regras:
- Se na última mensagem nossa já saudamos recentemente ou o papo já estava em andamento, vá direto com leveza ("Oi${firstName ? `, ${firstName}` : ''}! Tudo bem?" só cabe se fizer mais de 1 dia — e aqui já faz > 1 dia, então um cumprimento leve e humano cai bem, sem exagero formal).
- NUNCA termine a mensagem com assinatura formal como "Com carinho, Orion", "Atenciosamente" ou "Equipe EuDorama".
- Use no máximo 1 ou 2 emojis suaves (ex: 😊, 💖).
- Retorne APENAS o texto final da mensagem para enviar no WhatsApp, sem aspas.`;

    const res = await callGeminiWithFallback({
      feature: 'privado_credenciais',
      parts: [{ text: prompt }],
      temperature: 0.45,
      maxOutputTokens: 200,
      jsonMode: false
    });

    const text = String(res.text || '')
      .trim()
      .replace(/^["']|["']$/g, '')
      .replace(
        /(?:\s*\n+\s*|\s+)(?:com\s+carinho|com\s+amor|atenciosamente|abra[çc]os?|um\s+abra[çc]o|beijos?|bjs|att\.?)[\s,:-]*(?:orion(?:\s+saimon)?|equipe\s+eudorama|eudorama)?[\s!.,💜💖🌸✨😊🥰❤️]*$/i,
        ''
      )
      .trim();
    if (text && text.length >= 15 && text.length <= 600) {
      return text;
    }
  } catch (err: any) {
    console.warn('[LabelAuto] Fallback no texto Acompanhar (Gemini indisponível):', err?.message || err);
  }

  return fallback;
}

async function ensureFreshTranscript(entry: LabelAutomationEntry): Promise<StoredChatMessage[]> {
  const lookup = getLookupTarget(entry);
  let transcript = getChatTranscript(lookup);
  if (entry.jid && transcript.length > 0 && transcript.length < 50) {
    for (let round = 0; round < 2; round++) {
      const oldest = transcript[0];
      if (!oldest?.id) break;
      const beforeLen = transcript.length;
      await requestOnDemandChatHistory({
        jid: entry.jid,
        anchorMsgId: oldest.id,
        anchorFromMe: oldest.fromMe,
        anchorTimestampMs: oldest.timestampMs,
        count: 50,
        waitMs: 3000
      }).catch(() => 0);
      transcript = getChatTranscript(lookup);
      if (transcript.length <= beforeLen || transcript.length >= 100) break;
    }
  }
  return transcript;
}

function syncActiveLabelsIntoMap(): boolean {
  const nowIso = new Date().toISOString();
  const activeGroups = getAllActiveLabelsWithContacts();
  const seenApagarKeys = new Set<string>();
  const seenAcompanharKeys = new Set<string>();
  let changed = false;

  for (const group of activeGroups) {
    const norm = normalizeLabelToken(group.labelName);
    if (norm !== 'apagar' && norm !== 'acompanhar') continue;

    for (const contact of group.contacts) {
      const entry = getOrCreateEntry(contact.phoneDigits, contact.jid);
      if (norm === 'apagar') {
        seenApagarKeys.add(entry.key);
        if (!entry.apagarFirstSeenAt) {
          entry.apagarFirstSeenAt = nowIso;
          entry.apagarDeletedAt = null;
          entry.updatedAt = nowIso;
          changed = true;
        }
      } else if (norm === 'acompanhar') {
        seenAcompanharKeys.add(entry.key);
        if (!entry.acompanharFirstSeenAt) {
          entry.acompanharFirstSeenAt = nowIso;
          entry.acompanharDeletedAt = null;
          entry.updatedAt = nowIso;
          changed = true;
        }
      }
    }
  }

  // Revalida entradas rastreadas contra etiquetas atuais
  for (const entry of entriesMap.values()) {
    const live = verifyLiveLabels(entry);
    if (!live.hasApagar && !seenApagarKeys.has(entry.key) && entry.apagarFirstSeenAt) {
      entry.apagarFirstSeenAt = null;
      entry.updatedAt = nowIso;
      changed = true;
    }
    if (!live.hasAcompanhar && !seenAcompanharKeys.has(entry.key) && (entry.acompanharFirstSeenAt || entry.acompanharFollowUpSentAt)) {
      entry.acompanharFirstSeenAt = null;
      entry.acompanharFollowUpSentAt = null;
      entry.updatedAt = nowIso;
      changed = true;
    }
  }

  return changed;
}

export async function runLabelAutomationCycle(): Promise<{
  checked: number;
  apagarDeleted: number;
  acompanharSent: number;
  acompanharDeleted: number;
}> {
  if (cycleRunning) {
    return { checked: 0, apagarDeleted: 0, acompanharSent: 0, acompanharDeleted: 0 };
  }
  if (getWhatsAppStatus().state !== 'connected') {
    return { checked: 0, apagarDeleted: 0, acompanharSent: 0, acompanharDeleted: 0 };
  }

  cycleRunning = true;
  ensureLoaded();

  let checked = 0;
  let apagarDeleted = 0;
  let acompanharSent = 0;
  let acompanharDeleted = 0;
  let changed = false;

  try {
    if (syncActiveLabelsIntoMap()) {
      changed = true;
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const isWindow = isBrasiliaFollowUpWindow(new Date(nowMs));

    for (const entry of Array.from(entriesMap.values())) {
      checked++;

      // 1. Etiqueta "Apagar" -> apaga em 1 dia (sempre re-verificando etiquetas atuais)
      if (entry.apagarFirstSeenAt && !entry.apagarDeletedAt) {
        const liveBefore = verifyLiveLabels(entry);
        const decision = evaluateApagarEntry(entry, liveBefore.hasApagar, liveBefore.hasPause, nowMs);

        if (decision === 'clear_removed') {
          entry.apagarFirstSeenAt = null;
          entry.updatedAt = nowIso;
          changed = true;
          continue;
        }

        if (decision === 'delete') {
          const transcript = await ensureFreshTranscript(entry);
          const lastMsg = transcript[transcript.length - 1];
          // Segunda checagem imediata antes de apagar
          const liveNow = verifyLiveLabels(entry);
          if (!liveNow.hasApagar) {
            entry.apagarFirstSeenAt = null;
            entry.updatedAt = nowIso;
            changed = true;
          } else if (liveNow.hasPause) {
            console.log(`[LabelAuto] ⏸️ Exclusão "Apagar" ignorada para ${entry.key}: possui etiqueta "pause".`);
          } else {
            const targetPhoneOrJid = getLookupTarget(entry);
            const delRes = await deleteWhatsAppChat(targetPhoneOrJid, {
              jid: entry.jid || undefined,
              lastMessageId: lastMsg?.id,
              lastMessageTimestamp: lastMsg ? Math.floor(lastMsg.timestampMs / 1000) : undefined
            });
            if (delRes.success) {
              entry.apagarDeletedAt = nowIso;
              entry.apagarFirstSeenAt = null;
              entry.acompanharFirstSeenAt = null;
              entry.acompanharFollowUpSentAt = null;
              entry.updatedAt = nowIso;
              apagarDeleted++;
              changed = true;
              console.log(`[LabelAuto] 🗑️ Conversa apagada pela etiqueta "Apagar" (1 dia): ${entry.key}`);
              continue;
            }
          }
        }
      }

      // 2. Etiqueta "Acompanhar" -> >1 dia sem resposta envia msg amigável -> +2 dias sem resposta apaga (exceto "Pause")
      if (entry.acompanharFirstSeenAt || entry.acompanharFollowUpSentAt) {
        const liveBefore = verifyLiveLabels(entry);
        const transcript = await ensureFreshTranscript(entry);
        const decision = evaluateAcompanharState(entry, {
          hasAcompanharNow: liveBefore.hasAcompanhar,
          hasApagarNow: liveBefore.hasApagar,
          hasPauseNow: liveBefore.hasPause,
          transcript,
          nowMs,
          isSendWindow: isWindow
        });

        if (decision === 'clear_removed') {
          entry.acompanharFirstSeenAt = null;
          entry.acompanharFollowUpSentAt = null;
          entry.updatedAt = nowIso;
          changed = true;
        } else if (decision === 'client_replied') {
          entry.acompanharFollowUpSentAt = null;
          entry.acompanharDeletedAt = null;
          entry.updatedAt = nowIso;
          changed = true;
          console.log(`[LabelAuto] 💬 Cliente ${entry.key} respondeu após "Acompanhar". Contagem de 2 dias cancelada.`);
        } else if (decision === 'send_followup') {
          // Revalida etiquetas e histórico imediatamente antes do envio
          const liveNow = verifyLiveLabels(entry);
          const freshTranscript = getChatTranscript(getLookupTarget(entry));
          const lastFresh = freshTranscript[freshTranscript.length - 1];
          if (!liveNow.hasAcompanhar || liveNow.hasApagar || (lastFresh && !lastFresh.fromMe)) {
            continue;
          }

          const firstName = await resolveFriendlyClientName(entry.phoneDigits, entry.jid);
          const msgText = await buildAcompanharFollowUpMessage(firstName, freshTranscript);
          const sendTarget = entry.phoneDigits || entry.jid;
          const sendRes = await sendWhatsAppTextMessage(sendTarget, msgText);
          if (sendRes.success) {
            entry.jid = sendRes.jidUsed || entry.jid;
            entry.acompanharFollowUpSentAt = new Date().toISOString();
            entry.acompanharDeletedAt = null;
            entry.updatedAt = entry.acompanharFollowUpSentAt;
            acompanharSent++;
            changed = true;
            console.log(`[LabelAuto] 💌 Follow-up "Acompanhar" enviado para ${entry.key} (>1 dia sem resposta).`);
            await new Promise((r) => setTimeout(r, 2000));
          }
        } else if (decision === 'delete_after_followup') {
          const liveNow = verifyLiveLabels(entry);
          const freshTranscript = getChatTranscript(getLookupTarget(entry));
          const sentMs = entry.acompanharFollowUpSentAt ? new Date(entry.acompanharFollowUpSentAt).getTime() : 0;
          const repliedMeanwhile = freshTranscript.some((m) => !m.fromMe && m.timestampMs > sentMs + 1500);

          if (!liveNow.hasAcompanhar) {
            entry.acompanharFirstSeenAt = null;
            entry.acompanharFollowUpSentAt = null;
            entry.updatedAt = nowIso;
            changed = true;
          } else if (repliedMeanwhile) {
            entry.acompanharFollowUpSentAt = null;
            entry.updatedAt = nowIso;
            changed = true;
          } else if (liveNow.hasPause) {
            console.log(`[LabelAuto] ⏸️ Exclusão pós-Acompanhar ignorada para ${entry.key}: possui etiqueta "Pause".`);
          } else {
            const lastMsg = freshTranscript[freshTranscript.length - 1];
            const delRes = await deleteWhatsAppChat(getLookupTarget(entry), {
              jid: entry.jid || undefined,
              lastMessageId: lastMsg?.id,
              lastMessageTimestamp: lastMsg ? Math.floor(lastMsg.timestampMs / 1000) : undefined
            });
            if (delRes.success) {
              entry.acompanharDeletedAt = nowIso;
              entry.acompanharFirstSeenAt = null;
              entry.acompanharFollowUpSentAt = null;
              entry.updatedAt = nowIso;
              acompanharDeleted++;
              changed = true;
              console.log(`[LabelAuto] 🗑️ Conversa apagada 2 dias após follow-up de "Acompanhar": ${entry.key}`);
            }
          }
        }
      }
    }

    if (changed) {
      schedulePersistState();
    }
  } catch (err: any) {
    console.error('[LabelAuto] Erro no ciclo de etiquetas:', err?.message || err);
  } finally {
    cycleRunning = false;
  }

  return { checked, apagarDeleted, acompanharSent, acompanharDeleted };
}

export function initWhatsAppLabelAutomation() {
  if (initialized) return;
  initialized = true;
  ensureLoaded();

  void syncStateFromSupabase();

  registerLabelAssociationHandler((ev) => {
    handleLabelAssociationEvent(ev);
  });

  // Se uma cliente responder após o follow-up de "Acompanhar", cancela imediatamente o temporizador de 2 dias
  registerIncomingMessageHandler((event) => {
    if (event.fromMe || event.jid.endsWith('@g.us')) return;
    const entry = findEntry(event.phoneDigits, event.jid);
    if (entry && entry.acompanharFollowUpSentAt) {
      entry.acompanharFollowUpSentAt = null;
      entry.acompanharDeletedAt = null;
      entry.updatedAt = new Date().toISOString();
      schedulePersistState();
      console.log(`[LabelAuto] 💬 Resposta recebida em tempo real de ${entry.key}. Temporizador de exclusão "Acompanhar" cancelado.`);
    }
  });

  setTimeout(() => void runLabelAutomationCycle(), 45000).unref?.();
  setInterval(() => void runLabelAutomationCycle(), CYCLE_INTERVAL_MS).unref?.();
  console.log('[LabelAuto] Automação de etiquetas ativada ("Apagar" 1d, "Acompanhar" 1d+2d exceto "Pause").');
}

export function getLabelAutomationSnapshot(): LabelAutomationEntry[] {
  ensureLoaded();
  return Array.from(entriesMap.values());
}
