import makeWASocket, {
  Browsers,
  DisconnectReason,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  downloadMediaMessage,
  type WASocket,
  type ConnectionState,
  type proto,
  type CacheStore
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';
import path from 'path';
import fs from 'fs';
import { getServerSupabase } from './supabaseServer.ts';
import { callGeminiWithFallback } from './geminiClient.ts';
import { clearAuthFromSupabaseBackup } from './stateBackupSync.ts';

export type WhatsAppState = 'disconnected' | 'connecting' | 'qr_ready' | 'connected';

export type WhatsAppStatus = {
  state: WhatsAppState;
  userPhone?: string;
  userName?: string;
  hasQr: boolean;
  lastConnectedAt?: string;
  lastDisconnectReason?: string;
};

const AUTH_DIR = path.resolve(process.cwd(), 'artifacts/whatsapp-auth');
const LABELS_FILE = path.resolve(process.cwd(), 'artifacts/whatsapp-labels.json');
const CHAT_LABELS_FILE = path.resolve(process.cwd(), 'artifacts/whatsapp-chat-labels.json');
const CHAT_HISTORY_FILE = path.resolve(process.cwd(), 'artifacts/whatsapp-chat-history.json');
const SUPABASE_CHAT_HISTORY_KEY = 'whatsapp_chat_transcripts_v1';
const MAX_MESSAGES_PER_CHAT = 100;
const MAX_PERSISTED_CHATS = 450;

export type StoredChatMessage = {
  id: string;
  remoteJid: string;
  fromMe: boolean;
  timestampMs: number;
  text: string;
  mediaLabel?: string;
  aiSummary?: string;
  pushName?: string;
};

const chatHistoryByKey = new Map<string, StoredChatMessage[]>();
const whatsappOwnProfileNames = new Map<string, string>();
const contactNamesByKey = new Map<string, string>();
const autoBackfilledChats = new Set<string>();
const transcribedMediaMsgIds = new Set<string>();
let mediaTranscribeChain: Promise<void> = Promise.resolve();
const historySyncWaiters = new Set<() => void>();
let chatHistorySupabaseSynced = false;

function buildContactLookupKeys(contact: { id?: string | null; lid?: string | null; phoneNumber?: string | null; pn?: string | null }): string[] {
  const keys = new Set<string>();
  const addId = (val?: string | null) => {
    const s = String(val || '').trim();
    if (!s) return;
    keys.add(s);
    const digits = s.split('@')[0].split(':')[0].replace(/\D/g, '');
    if (digits.length >= 8) {
      keys.add(digits);
      if (!s.endsWith('@lid')) {
        for (const v of getPhoneDigitsVariants(digits)) keys.add(v);
      }
    }
  };
  addId(contact.phoneNumber);
  addId(contact.pn);
  addId(contact.id);
  addId(contact.lid);
  return Array.from(keys);
}

function rememberOwnWhatsAppProfileName(params: {
  id?: string | null;
  lid?: string | null;
  phoneNumber?: string | null;
  pn?: string | null;
  notify?: string | null;
  verifiedName?: string | null;
}) {
  const ownName = String(params.notify || params.verifiedName || '').trim();
  if (!ownName || /^\+?\d[\d\s()-]*$/.test(ownName)) return;
  for (const k of buildContactLookupKeys(params)) {
    whatsappOwnProfileNames.set(k, ownName);
  }
}

function rememberContactInfo(contact: any) {
  if (!contact || typeof contact !== 'object') return;
  rememberOwnWhatsAppProfileName(contact);

  const rawName = String(contact.notify || contact.verifiedName || contact.name || '').trim();
  if (!rawName || /^\+?\d[\d\s()-]*$/.test(rawName)) return;

  for (const k of buildContactLookupKeys(contact)) {
    if (contact.notify || contact.verifiedName || !contactNamesByKey.has(k)) {
      contactNamesByKey.set(k, rawName);
    }
  }
}

export function getOwnWhatsAppProfileName(keys: Array<string | undefined | null>): string | null {
  const expanded = new Set<string>();
  for (const raw of keys) {
    const s = String(raw || '').trim();
    if (!s) continue;
    expanded.add(s);
    const digits = s.split('@')[0].split(':')[0].replace(/\D/g, '');
    if (digits) {
      expanded.add(digits);
      if (!s.endsWith('@lid')) {
        for (const v of getPhoneDigitsVariants(digits)) expanded.add(v);
      }
    }
  }

  for (const k of expanded) {
    const val = whatsappOwnProfileNames.get(k);
    if (val) return val;
  }

  for (const k of expanded) {
    const transcript = getChatTranscript(k);
    for (let i = transcript.length - 1; i >= 0; i--) {
      const p = String(transcript[i]?.pushName || '').trim();
      if (p && !/^\+?\d[\d\s()-]*$/.test(p)) return p;
    }
  }

  for (const k of expanded) {
    const fallback = contactNamesByKey.get(k);
    if (fallback) return fallback;
  }

  return null;
}

export async function fetchWhatsAppProfileNameFromNetwork(jid: string): Promise<string | null> {
  if (!sock || currentStatus !== 'connected' || !jid) return null;
  try {
    const bizPromise = sock.getBusinessProfile(jid).catch(() => null);
    const timeoutPromise = new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500));
    const biz: any = await Promise.race([bizPromise, timeoutPromise]);
    const bizName = String(biz?.verified_name || biz?.verifiedName || '').trim();
    if (bizName && !/^\+?\d[\d\s()-]*$/.test(bizName)) {
      rememberOwnWhatsAppProfileName({ id: jid, verifiedName: bizName });
      return bizName;
    }
  } catch { }
  return null;
}

export function getKnownWhatsAppContactName(phoneOrJid: string): string | null {
  return getOwnWhatsAppProfileName([phoneOrJid]);
}

try {
  if (fs.existsSync(CHAT_HISTORY_FILE)) {
    const rawHist = JSON.parse(fs.readFileSync(CHAT_HISTORY_FILE, 'utf-8'));
    if (rawHist && typeof rawHist === 'object') {
      for (const [k, list] of Object.entries(rawHist)) {
        if (Array.isArray(list) && list.length > 0) {
          chatHistoryByKey.set(k, list as StoredChatMessage[]);
        }
      }
    }
  }
} catch { }

let chatHistorySaveTimer: NodeJS.Timeout | null = null;
function saveChatHistoryToFile() {
  if (chatHistorySaveTimer) return;
  chatHistorySaveTimer = setTimeout(() => {
    chatHistorySaveTimer = null;
    try {
      const dir = path.dirname(CHAT_HISTORY_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const entries = Array.from(chatHistoryByKey.entries())
        .filter(([, msgs]) => msgs.length > 0)
        .sort((a, b) => (b[1][b[1].length - 1]?.timestampMs || 0) - (a[1][a[1].length - 1]?.timestampMs || 0))
        .slice(0, MAX_PERSISTED_CHATS);
      const obj: Record<string, StoredChatMessage[]> = {};
      for (const [k, msgs] of entries) {
        obj[k] = msgs.slice(-MAX_MESSAGES_PER_CHAT);
      }
      const serialized = JSON.stringify(obj);
      const tmp = `${CHAT_HISTORY_FILE}.tmp`;
      fs.writeFileSync(tmp, serialized, 'utf-8');
      fs.renameSync(tmp, CHAT_HISTORY_FILE);
      void getServerSupabase()
        .from('history_settings')
        .upsert({ key: SUPABASE_CHAT_HISTORY_KEY, value: serialized }, { onConflict: 'key' })
        .then(() => { });
    } catch { }
  }, 2500);
  chatHistorySaveTimer.unref?.();
}

export async function syncChatHistoryFromSupabase(): Promise<void> {
  if (chatHistorySupabaseSynced) return;
  chatHistorySupabaseSynced = true;
  try {
    const { data, error } = await getServerSupabase()
      .from('history_settings')
      .select('value')
      .eq('key', SUPABASE_CHAT_HISTORY_KEY)
      .maybeSingle();
    if (error || !data?.value) return;
    const parsed = JSON.parse(String(data.value));
    if (!parsed || typeof parsed !== 'object') return;
    let changed = false;
    for (const [k, list] of Object.entries(parsed)) {
      if (!Array.isArray(list) || list.length === 0) continue;
      const existing = chatHistoryByKey.get(k) || [];
      const byId = new Map<string, StoredChatMessage>();
      for (const m of existing) if (m?.id) byId.set(m.id, m);
      for (const m of list as StoredChatMessage[]) {
        if (m?.id && !byId.has(m.id)) {
          byId.set(m.id, m);
          changed = true;
        }
      }
      if (byId.size > existing.length) {
        const merged = Array.from(byId.values())
          .sort((a, b) => a.timestampMs - b.timestampMs)
          .slice(-MAX_MESSAGES_PER_CHAT);
        chatHistoryByKey.set(k, merged);
      }
    }
    if (changed) saveChatHistoryToFile();
  } catch { }
}

type StoredLabel = { id: string; name: string; color: number; deleted?: boolean };
const labelsById = new Map<string, StoredLabel>();
// Chave: `${chatId}::${labelId}` -> conjunto de alvos ('chat' ou messageId)
const chatLabelAssociations = new Map<string, Set<string>>();

try {
  if (fs.existsSync(LABELS_FILE)) {
    const rawLabels = JSON.parse(fs.readFileSync(LABELS_FILE, 'utf-8'));
    if (Array.isArray(rawLabels)) {
      rawLabels.forEach((l: StoredLabel) => {
        if (l?.id && l?.name) labelsById.set(String(l.id), l);
      });
    }
  }
} catch { }

try {
  if (fs.existsSync(CHAT_LABELS_FILE)) {
    const rawAssoc = JSON.parse(fs.readFileSync(CHAT_LABELS_FILE, 'utf-8'));
    if (rawAssoc && typeof rawAssoc === 'object') {
      Object.entries(rawAssoc).forEach(([k, targets]) => {
        if (Array.isArray(targets) && targets.length > 0) {
          chatLabelAssociations.set(k, new Set(targets.map(String)));
        }
      });
    }
  }
} catch { }

let labelsSaveTimer: NodeJS.Timeout | null = null;
function saveLabelsToFile() {
  if (labelsSaveTimer) return;
  labelsSaveTimer = setTimeout(() => {
    labelsSaveTimer = null;
    try {
      const dir = path.dirname(LABELS_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${LABELS_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Array.from(labelsById.values())), 'utf-8');
      fs.renameSync(tmp, LABELS_FILE);
    } catch { }
  }, 1500);
  labelsSaveTimer.unref?.();
}

let chatLabelsSaveTimer: NodeJS.Timeout | null = null;
function saveChatLabelsToFile() {
  if (chatLabelsSaveTimer) return;
  chatLabelsSaveTimer = setTimeout(() => {
    chatLabelsSaveTimer = null;
    try {
      const dir = path.dirname(CHAT_LABELS_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const obj: Record<string, string[]> = {};
      chatLabelAssociations.forEach((targets, key) => {
        if (targets.size > 0) obj[key] = Array.from(targets);
      });
      const tmp = `${CHAT_LABELS_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(obj), 'utf-8');
      fs.renameSync(tmp, CHAT_LABELS_FILE);
    } catch { }
  }, 1500);
  chatLabelsSaveTimer.unref?.();
}

export function getPhoneDigitsVariants(phoneOrJid: string): string[] {
  const raw = String(phoneOrJid || '').split('@')[0].split(':')[0];
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 8) return [];
  const variants = new Set<string>([digits]);
  const without55 = digits.startsWith('55') && digits.length >= 12 ? digits.slice(2) : digits;
  variants.add(without55);
  variants.add(`55${without55}`);
  if (without55.length === 11 && without55[2] === '9') {
    const noNine = without55.slice(0, 2) + without55.slice(3);
    variants.add(noNine);
    variants.add(`55${noNine}`);
  } else if (without55.length === 10) {
    const withNine = without55.slice(0, 2) + '9' + without55.slice(2);
    variants.add(withNine);
    variants.add(`55${withNine}`);
  }
  return Array.from(variants);
}

export function resolveLidToPhoneDigits(lidDigits: string): string | null {
  if (!lidDigits) return null;
  try {
    const revPath = path.join(AUTH_DIR, `lid-mapping-${lidDigits}_reverse.json`);
    if (!fs.existsSync(revPath)) return null;
    const raw = JSON.parse(fs.readFileSync(revPath, 'utf-8'));
    const digits = String(raw || '').replace(/\D/g, '');
    return digits.length >= 8 ? digits : null;
  } catch {
    return null;
  }
}

function resolvePhoneToLidDigits(pnDigits: string): string | null {
  if (!pnDigits) return null;
  try {
    const fwdPath = path.join(AUTH_DIR, `lid-mapping-${pnDigits}.json`);
    if (!fs.existsSync(fwdPath)) return null;
    const raw = JSON.parse(fs.readFileSync(fwdPath, 'utf-8'));
    const digits = String(raw || '').replace(/\D/g, '');
    return digits.length >= 8 ? digits : null;
  } catch {
    return null;
  }
}

export function hasChatOrMessageLabel(phoneOrJid: string, labelName: string): boolean {
  const targetNorm = normalizeLabelName(labelName);
  if (!targetNorm) return false;

  const matchingLabelIds = new Set<string>();
  for (const l of labelsById.values()) {
    if (!l.deleted && normalizeLabelName(l.name) === targetNorm) {
      matchingLabelIds.add(String(l.id));
    }
  }
  if (matchingLabelIds.size === 0) return false;

  const inputStr = String(phoneOrJid || '').trim();
  const phoneVariants = getPhoneDigitsVariants(inputStr);
  const allMatchDigits = new Set<string>(phoneVariants);
  if (inputStr.endsWith('@lid')) {
    const lidDigits = inputStr.split('@')[0].split(':')[0].replace(/\D/g, '');
    const resolvedPn = resolveLidToPhoneDigits(lidDigits);
    if (resolvedPn) getPhoneDigitsVariants(resolvedPn).forEach((v) => allMatchDigits.add(v));
  } else {
    for (const pv of phoneVariants) {
      const mappedLid = resolvePhoneToLidDigits(pv);
      if (mappedLid) allMatchDigits.add(mappedLid);
    }
  }

  for (const [assocKey, targets] of chatLabelAssociations.entries()) {
    if (targets.size === 0) continue;
    const sepIdx = assocKey.lastIndexOf('::');
    if (sepIdx <= 0) continue;
    const chatId = assocKey.slice(0, sepIdx);
    const labelId = assocKey.slice(sepIdx + 2);
    if (!matchingLabelIds.has(labelId)) continue;

    if (inputStr && chatId === inputStr) return true;
    const chatDigits = chatId.split('@')[0].split(':')[0].replace(/\D/g, '');
    if (chatDigits && allMatchDigits.has(chatDigits)) return true;

    if (chatId.endsWith('@lid') && chatDigits) {
      const resolvedPn = resolveLidToPhoneDigits(chatDigits);
      if (resolvedPn) {
        const resolvedVariants = getPhoneDigitsVariants(resolvedPn);
        if (resolvedVariants.some((v) => allMatchDigits.has(v))) return true;
      }
    }
  }
  return false;
}

export function isAutomationPausedForContact(phoneOrJid: string, extraJid?: string | null): boolean {
  if (phoneOrJid && hasChatOrMessageLabel(phoneOrJid, 'pause')) return true;
  if (extraJid && hasChatOrMessageLabel(extraJid, 'pause')) return true;
  return false;
}

export function getJidsWithChatLabel(labelName: string): string[] {
  const targetNorm = normalizeLabelName(labelName);
  if (!targetNorm) return [];
  const matchingLabelIds = new Set<string>();
  for (const l of labelsById.values()) {
    if (!l.deleted && normalizeLabelName(l.name) === targetNorm) {
      matchingLabelIds.add(String(l.id));
    }
  }
  if (matchingLabelIds.size === 0) return [];
  const result = new Set<string>();
  for (const assocKey of chatLabelAssociations.keys()) {
    const sepIdx = assocKey.indexOf('::');
    if (sepIdx <= 0) continue;
    const chatId = assocKey.slice(0, sepIdx);
    const labelId = assocKey.slice(sepIdx + 2);
    if (!matchingLabelIds.has(labelId)) continue;
    if (chatId.endsWith('@lid')) {
      const lidDigits = chatId.split('@')[0].split(':')[0].replace(/\D/g, '');
      const resolvedPn = resolveLidToPhoneDigits(lidDigits);
      if (resolvedPn) {
        result.add(`${resolvedPn}@s.whatsapp.net`);
        continue;
      }
    }
    result.add(chatId);
  }
  return Array.from(result);
}

function resolveCanonicalChatHistoryKey(jidOrPhone: string, altJid?: string): string | null {
  const candidates = [altJid, jidOrPhone].filter(Boolean) as string[];
  for (const cand of candidates) {
    const clean = String(cand).trim();
    if (!clean || clean.endsWith('@g.us') || clean.endsWith('@broadcast') || clean.endsWith('@newsletter') || clean === 'status@broadcast') {
      continue;
    }
    if (clean.endsWith('@lid')) {
      const lidDigits = clean.split('@')[0].split(':')[0].replace(/\D/g, '');
      const resolvedPn = resolveLidToPhoneDigits(lidDigits);
      if (resolvedPn) {
        const with55 = resolvedPn.startsWith('55') ? resolvedPn : `55${resolvedPn}`;
        return with55;
      }
      return lidDigits ? `lid:${lidDigits}` : null;
    }
    const digits = clean.split('@')[0].split(':')[0].replace(/\D/g, '');
    if (digits.length >= 8) {
      return digits.startsWith('55') ? digits : `55${digits}`;
    }
  }
  return null;
}

function parseTimestampMs(rawTs: any): number {
  if (!rawTs) return Date.now();
  if (typeof rawTs === 'number') {
    return rawTs > 1e12 ? rawTs : rawTs * 1000;
  }
  if (typeof rawTs === 'string') {
    const n = Number(rawTs);
    if (!Number.isNaN(n) && n > 0) return n > 1e12 ? n : n * 1000;
  }
  if (typeof rawTs === 'object' && typeof rawTs.low === 'number') {
    const sec = Number(rawTs.low >>> 0);
    if (sec > 0) return sec * 1000;
  }
  if (typeof rawTs?.toNumber === 'function') {
    const n = rawTs.toNumber();
    if (n > 0) return n > 1e12 ? n : n * 1000;
  }
  return Date.now();
}

function extractTextAndMediaFromMessage(rawMessage: any): { text: string; mediaLabel?: string } | null {
  if (!rawMessage) return null;
  const unwrapped =
    rawMessage.ephemeralMessage?.message ||
    rawMessage.viewOnceMessage?.message ||
    rawMessage.viewOnceMessageV2?.message ||
    rawMessage.viewOnceMessageV2Extension?.message ||
    rawMessage.editedMessage?.message?.protocolMessage?.editedMessage ||
    rawMessage;

  if (unwrapped.protocolMessage || unwrapped.reactionMessage || unwrapped.senderKeyDistributionMessage && Object.keys(unwrapped).length === 1) {
    return null;
  }

  const docMsg = unwrapped.documentMessage || unwrapped.documentWithCaptionMessage?.message?.documentMessage;
  const text = String(
    unwrapped.conversation ||
    unwrapped.extendedTextMessage?.text ||
    unwrapped.imageMessage?.caption ||
    unwrapped.videoMessage?.caption ||
    docMsg?.caption ||
    unwrapped.buttonsResponseMessage?.selectedDisplayText ||
    unwrapped.listResponseMessage?.title ||
    unwrapped.templateButtonReplyMessage?.selectedDisplayText ||
    ''
  ).trim();

  let mediaLabel: string | undefined;
  if (unwrapped.imageMessage) mediaLabel = '[Imagem]';
  else if (docMsg) mediaLabel = `[Documento: ${docMsg.fileName || 'arquivo'}]`;
  else if (unwrapped.audioMessage) mediaLabel = unwrapped.audioMessage.ptt ? '[Áudio de voz]' : '[Áudio]';
  else if (unwrapped.videoMessage) mediaLabel = '[Vídeo]';
  else if (unwrapped.stickerMessage) mediaLabel = '[Figurinha]';
  else if (unwrapped.contactMessage || unwrapped.contactsArrayMessage) mediaLabel = '[Contato]';
  else if (unwrapped.interactiveResponseMessage || unwrapped.interactiveMessage) mediaLabel = '[Interativo/PIX]';

  if (!text && !mediaLabel) return null;
  return { text, mediaLabel };
}

function recordChatMessageEntry(key: string, entry: StoredChatMessage): boolean {
  if (!key || !entry.id) return false;
  const list = chatHistoryByKey.get(key) || [];
  if (list.some((m) => m.id === entry.id)) return false;
  list.push(entry);
  list.sort((a, b) => a.timestampMs - b.timestampMs);
  if (list.length > MAX_MESSAGES_PER_CHAT) {
    list.splice(0, list.length - MAX_MESSAGES_PER_CHAT);
  }
  chatHistoryByKey.set(key, list);
  saveChatHistoryToFile();
  return true;
}

function recordRawBaileysMessage(msg: any): { key: string; entry: StoredChatMessage } | null {
  const remoteJid = String(msg?.key?.remoteJid || '').trim();
  const remoteJidAlt = String(msg?.key?.remoteJidAlt || '').trim();
  if (!remoteJid || remoteJid.endsWith('@g.us')) return null;
  const msgId = String(msg?.key?.id || '').trim();
  if (!msgId) return null;
  const chatKey = resolveCanonicalChatHistoryKey(remoteJid, remoteJidAlt);
  if (!chatKey) return null;
  const extracted = extractTextAndMediaFromMessage(msg?.message);
  if (!extracted) return null;
  const entry: StoredChatMessage = {
    id: msgId,
    remoteJid,
    fromMe: Boolean(msg?.key?.fromMe),
    timestampMs: parseTimestampMs(msg?.messageTimestamp),
    text: extracted.text,
    mediaLabel: extracted.mediaLabel,
    pushName: !msg?.key?.fromMe && msg?.pushName ? String(msg.pushName).trim() : undefined
  };
  recordChatMessageEntry(chatKey, entry);
  return { key: chatKey, entry };
}

export function updateChatMessageAiSummary(phoneOrJid: string, messageId: string, aiSummary: string): boolean {
  const cleanSummary = String(aiSummary || '').replace(/\s+/g, ' ').trim();
  if (!messageId || !cleanSummary) return false;
  let updated = false;
  for (const list of chatHistoryByKey.values()) {
    for (const item of list) {
      if (item.id === messageId) {
        item.aiSummary = cleanSummary;
        updated = true;
      }
    }
  }
  if (!updated) {
    const cKey = resolveCanonicalChatHistoryKey(phoneOrJid);
    if (cKey) {
      const list = chatHistoryByKey.get(cKey) || [];
      const found = list.find((m) => m.id === messageId);
      if (found) {
        found.aiSummary = cleanSummary;
        updated = true;
      }
    }
  }
  if (updated) saveChatHistoryToFile();
  return updated;
}

function enqueueChatMediaUnderstanding(params: {
  chatKey: string;
  messageId: string;
  kind: 'audio' | 'image' | 'pdf';
  mimeType: string;
  base64: string;
}) {
  if (!params.messageId || !params.base64 || transcribedMediaMsgIds.has(params.messageId)) return;
  const existing = (chatHistoryByKey.get(params.chatKey) || []).find((m) => m.id === params.messageId);
  if (existing?.aiSummary) {
    transcribedMediaMsgIds.add(params.messageId);
    return;
  }
  transcribedMediaMsgIds.add(params.messageId);
  if (transcribedMediaMsgIds.size > 600) {
    const first = transcribedMediaMsgIds.values().next().value;
    if (first) transcribedMediaMsgIds.delete(first);
  }

  mediaTranscribeChain = mediaTranscribeChain
    .then(async () => {
      try {
        const prompt =
          params.kind === 'audio'
            ? 'Transcreva fielmente em português tudo o que foi falado neste áudio de WhatsApp. Retorne apenas a fala transcrita, sem comentários extras.'
            : 'Descreva de forma objetiva e curta (1 a 2 frases) o conteúdo desta imagem/documento recebido no WhatsApp da EuDorama: se for comprovante PIX informe valor, data e nome; se for TV informe marca, código ou erro na tela; se for print, resuma o texto principal.';

        const res = await callGeminiWithFallback({
          feature: 'privado_credenciais',
          parts: [
            { text: prompt },
            { inlineData: { mimeType: params.mimeType, data: params.base64 } }
          ],
          temperature: 0.1,
          maxOutputTokens: 240,
          jsonMode: false
        });

        const summaryText = String(res.text || '').replace(/\s+/g, ' ').trim();
        if (res.ok && summaryText) {
          const prefix = params.kind === 'audio' ? 'Áudio transcrito' : params.kind === 'pdf' ? 'PDF analisado' : 'Imagem analisada';
          updateChatMessageAiSummary(params.chatKey, params.messageId, `${prefix}: "${summaryText}"`);
        }
      } catch { }
    })
    .catch(() => { });
}

export function getAllActiveLabelsWithContacts(): Array<{
  labelName: string;
  contacts: Array<{ jid: string; phoneDigits: string }>;
}> {
  const byLabel = new Map<string, Map<string, { jid: string; phoneDigits: string }>>();
  for (const assocKey of chatLabelAssociations.keys()) {
    const sepIdx = assocKey.indexOf('::');
    if (sepIdx <= 0) continue;
    const chatId = assocKey.slice(0, sepIdx);
    const labelId = assocKey.slice(sepIdx + 2);
    if (!chatId || chatId.endsWith('@g.us')) continue;
    const lbl = labelsById.get(labelId);
    if (!lbl || lbl.deleted || !lbl.name) continue;
    const labelName = lbl.name.trim();

    let phoneDigits = chatId.split('@')[0].split(':')[0].replace(/\D/g, '');
    let resolvedJid = chatId;
    if (chatId.endsWith('@lid')) {
      const resolvedPn = resolveLidToPhoneDigits(phoneDigits);
      if (resolvedPn) {
        phoneDigits = resolvedPn.startsWith('55') ? resolvedPn : `55${resolvedPn}`;
        resolvedJid = `${phoneDigits}@s.whatsapp.net`;
      }
    } else if (phoneDigits.length >= 10 && !phoneDigits.startsWith('55')) {
      phoneDigits = `55${phoneDigits}`;
    }

    let mapForLabel = byLabel.get(labelName);
    if (!mapForLabel) {
      mapForLabel = new Map();
      byLabel.set(labelName, mapForLabel);
    }
    const dedupeKey = phoneDigits || chatId;
    if (!mapForLabel.has(dedupeKey)) {
      mapForLabel.set(dedupeKey, { jid: resolvedJid, phoneDigits });
    }
  }

  return Array.from(byLabel.entries()).map(([labelName, cmap]) => ({
    labelName,
    contacts: Array.from(cmap.values())
  }));
}

export function getAllStoredChatSummaries(limit = 40): Array<{
  phoneKey: string;
  messageCount: number;
  lastMessageAt: number;
  lastFromMe: boolean;
  lastPreview: string;
  messages: StoredChatMessage[];
}> {
  const rows: Array<{
    phoneKey: string;
    messageCount: number;
    lastMessageAt: number;
    lastFromMe: boolean;
    lastPreview: string;
    messages: StoredChatMessage[];
  }> = [];

  for (const [k, msgs] of chatHistoryByKey.entries()) {
    if (!msgs || msgs.length === 0) continue;
    const last = msgs[msgs.length - 1];
    const previewParts = [last.mediaLabel, last.text, last.aiSummary ? `(${last.aiSummary})` : ''].filter(Boolean);
    rows.push({
      phoneKey: k,
      messageCount: msgs.length,
      lastMessageAt: last.timestampMs,
      lastFromMe: last.fromMe,
      lastPreview: previewParts.join(' ').slice(0, 200),
      messages: msgs
    });
  }

  return rows
    .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
    .slice(0, Math.max(1, limit));
}

export function getChatTranscript(phoneOrJid: string): StoredChatMessage[] {
  const input = String(phoneOrJid || '').trim();
  if (!input) return [];
  const candidateKeys = new Set<string>();
  const directKey = resolveCanonicalChatHistoryKey(input);
  if (directKey) candidateKeys.add(directKey);

  const digits = input.endsWith('@lid')
    ? resolveLidToPhoneDigits(input.split('@')[0].split(':')[0].replace(/\D/g, '')) || ''
    : input.split('@')[0].split(':')[0].replace(/\D/g, '');

  for (const v of getPhoneDigitsVariants(digits)) {
    candidateKeys.add(v);
    const lid = resolvePhoneToLidDigits(v);
    if (lid) candidateKeys.add(`lid:${lid}`);
  }
  if (input.endsWith('@lid')) {
    const rawLid = input.split('@')[0].split(':')[0].replace(/\D/g, '');
    if (rawLid) candidateKeys.add(`lid:${rawLid}`);
  }

  const byId = new Map<string, StoredChatMessage>();
  for (const k of candidateKeys) {
    const list = chatHistoryByKey.get(k);
    if (!list) continue;
    for (const m of list) {
      if (m?.id && !byId.has(m.id)) byId.set(m.id, m);
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => a.timestampMs - b.timestampMs)
    .slice(-MAX_MESSAGES_PER_CHAT);
}

export function getChatLabelsForContact(phoneOrJid: string): string[] {
  const inputStr = String(phoneOrJid || '').trim();
  if (!inputStr) return [];
  const allMatchDigits = new Set<string>(getPhoneDigitsVariants(inputStr));
  if (inputStr.endsWith('@lid')) {
    const lidDigits = inputStr.split('@')[0].split(':')[0].replace(/\D/g, '');
    if (lidDigits) allMatchDigits.add(lidDigits);
    const resolvedPn = resolveLidToPhoneDigits(lidDigits);
    if (resolvedPn) {
      for (const pv of getPhoneDigitsVariants(resolvedPn)) allMatchDigits.add(pv);
    }
  } else {
    for (const pv of Array.from(allMatchDigits)) {
      const mappedLid = resolvePhoneToLidDigits(pv);
      if (mappedLid) allMatchDigits.add(mappedLid);
    }
  }

  const labelNames = new Set<string>();
  for (const assocKey of chatLabelAssociations.keys()) {
    const sepIdx = assocKey.indexOf('::');
    if (sepIdx <= 0) continue;
    const chatId = assocKey.slice(0, sepIdx);
    const labelId = assocKey.slice(sepIdx + 2);
    const lbl = labelsById.get(labelId);
    if (!lbl || lbl.deleted || !lbl.name) continue;

    let matched = chatId === inputStr;
    if (!matched) {
      const chatDigits = chatId.split('@')[0].split(':')[0].replace(/\D/g, '');
      if (chatDigits && allMatchDigits.has(chatDigits)) matched = true;
      else if (chatId.endsWith('@lid') && chatDigits) {
        const resolvedPn = resolveLidToPhoneDigits(chatDigits);
        if (resolvedPn && getPhoneDigitsVariants(resolvedPn).some((v) => allMatchDigits.has(v))) {
          matched = true;
        }
      }
    }
    if (matched) labelNames.add(lbl.name.trim());
  }
  return Array.from(labelNames);
}

export function getLabeledMessageIdsForContact(phoneOrJid: string, labelName?: string): Array<{ jid: string; messageId: string }> {
  const inputStr = String(phoneOrJid || '').trim();
  if (!inputStr) return [];
  const targetNorm = labelName ? normalizeLabelName(labelName) : null;
  const allMatchDigits = new Set<string>(getPhoneDigitsVariants(inputStr));
  if (inputStr.endsWith('@lid')) {
    const lidDigits = inputStr.split('@')[0].split(':')[0].replace(/\D/g, '');
    if (lidDigits) allMatchDigits.add(lidDigits);
    const resolvedPn = resolveLidToPhoneDigits(lidDigits);
    if (resolvedPn) for (const pv of getPhoneDigitsVariants(resolvedPn)) allMatchDigits.add(pv);
  } else {
    for (const pv of Array.from(allMatchDigits)) {
      const mappedLid = resolvePhoneToLidDigits(pv);
      if (mappedLid) allMatchDigits.add(mappedLid);
    }
  }

  const out: Array<{ jid: string; messageId: string }> = [];
  for (const [assocKey, targets] of chatLabelAssociations.entries()) {
    const sepIdx = assocKey.indexOf('::');
    if (sepIdx <= 0) continue;
    const chatId = assocKey.slice(0, sepIdx);
    const labelId = assocKey.slice(sepIdx + 2);
    if (targetNorm) {
      const lbl = labelsById.get(labelId);
      if (!lbl || lbl.deleted || normalizeLabelName(lbl.name) !== targetNorm) continue;
    }
    const chatDigits = chatId.split('@')[0].split(':')[0].replace(/\D/g, '');
    const matched =
      chatId === inputStr ||
      (chatDigits && allMatchDigits.has(chatDigits)) ||
      (chatId.endsWith('@lid') && chatDigits && (() => {
        const r = resolveLidToPhoneDigits(chatDigits);
        return Boolean(r && getPhoneDigitsVariants(r).some((v) => allMatchDigits.has(v)));
      })());
    if (!matched) continue;
    for (const t of targets) {
      if (t && t !== 'chat') out.push({ jid: chatId, messageId: t });
    }
  }
  return out;
}

export async function requestOnDemandChatHistory(params: {
  jid: string;
  anchorMsgId: string;
  anchorFromMe: boolean;
  anchorTimestampMs: number;
  count?: number;
  waitMs?: number;
}): Promise<number> {
  if (!sock || currentStatus !== 'connected') return 0;
  const fetchFn = (sock as any)?.fetchMessageHistory;
  if (typeof fetchFn !== 'function' || !params.jid || !params.anchorMsgId) return 0;

  const beforeCount = getChatTranscript(params.jid).length;
  const waitMs = Math.max(800, Math.min(8000, params.waitMs ?? 3500));

  try {
    const waitPromise = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        historySyncWaiters.delete(onSync);
        resolve();
      }, waitMs);
      const onSync = () => {
        if (getChatTranscript(params.jid).length > beforeCount) {
          clearTimeout(timer);
          historySyncWaiters.delete(onSync);
          resolve();
        }
      };
      historySyncWaiters.add(onSync);
    });

    await fetchFn(
      params.count ?? 25,
      {
        remoteJid: params.jid,
        fromMe: params.anchorFromMe,
        id: params.anchorMsgId
      },
      params.anchorTimestampMs
    );
    await waitPromise;
  } catch (err: any) {
    console.warn(`[WhatsApp Server] Falha em fetchMessageHistory (${params.jid}):`, err?.message || err);
  }

  return Math.max(0, getChatTranscript(params.jid).length - beforeCount);
}

function normalizeLabelName(name: string): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

async function ensureLabelExists(labelName: string, color: number = 5): Promise<string | null> {
  if (!sock || currentStatus !== 'connected') return null;
  const targetNorm = normalizeLabelName(labelName);
  if (!targetNorm) return null;

  for (const l of labelsById.values()) {
    if (!l.deleted && normalizeLabelName(l.name) === targetNorm) {
      return l.id;
    }
  }

  // Cria nova etiqueta no WhatsApp Business se ainda não existir
  try {
    const numericIds = Array.from(labelsById.keys())
      .map((id) => parseInt(id, 10))
      .filter((n) => Number.isFinite(n) && n > 0);
    const nextId = String(Math.max(10, ...numericIds) + 1);

    await sock.addLabel('', {
      id: nextId,
      name: labelName.trim(),
      color,
      deleted: false
    });

    labelsById.set(nextId, { id: nextId, name: labelName.trim(), color, deleted: false });
    saveLabelsToFile();
    console.log(`[WhatsApp Server] 🏷️ Etiqueta "${labelName}" criada automaticamente (ID: ${nextId}).`);
    return nextId;
  } catch (err: any) {
    console.warn(`[WhatsApp Server] Não foi possível criar etiqueta "${labelName}":`, err?.message || err);
    return null;
  }
}

export async function applyChatLabelByName(jid: string, labelName: string) {
  if (!sock || currentStatus !== 'connected' || !jid || !labelName) return;
  try {
    const defaultColor = normalizeLabelName(labelName) === 'promocao' ? 5 : 2;
    const labelId = await ensureLabelExists(labelName, defaultColor);
    if (!labelId) return;
    await sock.addChatLabel(jid, labelId);
    const key = `${jid}::${labelId}`;
    const set = chatLabelAssociations.get(key) || new Set<string>();
    set.add('chat');
    chatLabelAssociations.set(key, set);
    saveChatLabelsToFile();
    console.log(`[WhatsApp Server] 🏷️ Etiqueta "${labelName}" (ID: ${labelId}) aplicada em ${jid}`);
  } catch (err: any) {
    console.warn(`[WhatsApp Server] Falha ao aplicar etiqueta "${labelName}" em ${jid}:`, err?.message || err);
  }
}

export async function removeChatLabelByName(jidOrPhone: string, labelName: string) {
  if (!sock || currentStatus !== 'connected' || !jidOrPhone || !labelName) return;
  try {
    const targetNorm = normalizeLabelName(labelName);
    const matchingLabelIds = new Set<string>();
    for (const l of labelsById.values()) {
      if (!l.deleted && normalizeLabelName(l.name) === targetNorm) {
        matchingLabelIds.add(String(l.id));
      }
    }
    if (matchingLabelIds.size === 0) return;

    const inputStr = String(jidOrPhone || '').trim();
    const phoneVariants = getPhoneDigitsVariants(inputStr);
    const allMatchDigits = new Set<string>(phoneVariants);
    if (inputStr.endsWith('@lid')) {
      const lidDigits = inputStr.split('@')[0].split(':')[0].replace(/\D/g, '');
      const resolvedPn = resolveLidToPhoneDigits(lidDigits);
      if (resolvedPn) getPhoneDigitsVariants(resolvedPn).forEach((v) => allMatchDigits.add(v));
    } else {
      for (const pv of phoneVariants) {
        const mappedLid = resolvePhoneToLidDigits(pv);
        if (mappedLid) allMatchDigits.add(mappedLid);
      }
    }

    const candidateChatIds = new Set<string>();
    if (inputStr.includes('@')) {
      candidateChatIds.add(inputStr);
    } else {
      const fallbackJid = formatPhoneToJid(inputStr);
      if (fallbackJid) candidateChatIds.add(fallbackJid);
    }

    for (const [assocKey, targets] of chatLabelAssociations.entries()) {
      if (targets.size === 0) continue;
      const sepIdx = assocKey.lastIndexOf('::');
      if (sepIdx <= 0) continue;
      const chatId = assocKey.slice(0, sepIdx);
      const assocLabelId = assocKey.slice(sepIdx + 2);
      if (!matchingLabelIds.has(assocLabelId)) continue;

      if (chatId === inputStr) {
        candidateChatIds.add(chatId);
        continue;
      }
      const chatDigits = chatId.split('@')[0].split(':')[0].replace(/\D/g, '');
      if (chatDigits && allMatchDigits.has(chatDigits)) {
        candidateChatIds.add(chatId);
        continue;
      }
      if (chatId.endsWith('@lid') && chatDigits) {
        const resolvedPn = resolveLidToPhoneDigits(chatDigits);
        if (resolvedPn && getPhoneDigitsVariants(resolvedPn).some((v) => allMatchDigits.has(v))) {
          candidateChatIds.add(chatId);
        }
      }
    }

    let changed = false;
    for (const chatId of candidateChatIds) {
      for (const labelId of matchingLabelIds) {
        try {
          await sock.removeChatLabel(chatId, labelId);
        } catch { }
        const key = `${chatId}::${labelId}`;
        const set = chatLabelAssociations.get(key);
        if (set) {
          set.delete('chat');
          if (set.size === 0) chatLabelAssociations.delete(key);
          changed = true;
        }
      }
      console.log(`[WhatsApp Server] 🏷️ Etiqueta "${labelName}" removida de ${chatId}`);
    }
    if (changed) {
      saveChatLabelsToFile();
    }
  } catch (err: any) {
    console.warn(`[WhatsApp Server] Falha ao remover etiqueta "${labelName}" de ${jidOrPhone}:`, err?.message || err);
  }
}

export async function removeAllLabelsFromChat(jidOrPhone: string, extraJid?: string | null): Promise<void> {
  if (!sock || currentStatus !== 'connected') return;
  try {
    const inputs = [String(jidOrPhone || '').trim(), String(extraJid || '').trim()].filter(Boolean);
    if (inputs.length === 0) return;

    const allMatchDigits = new Set<string>();
    const candidateChatIds = new Set<string>();

    for (const inp of inputs) {
      if (inp.includes('@')) {
        candidateChatIds.add(inp);
      } else {
        const fallbackJid = formatPhoneToJid(inp);
        if (fallbackJid) candidateChatIds.add(fallbackJid);
      }
      const phoneVariants = getPhoneDigitsVariants(inp);
      phoneVariants.forEach((v) => allMatchDigits.add(v));
      if (inp.endsWith('@lid')) {
        const lidDigits = inp.split('@')[0].split(':')[0].replace(/\D/g, '');
        if (lidDigits) allMatchDigits.add(lidDigits);
        const resolvedPn = resolveLidToPhoneDigits(lidDigits);
        if (resolvedPn) {
          getPhoneDigitsVariants(resolvedPn).forEach((v) => allMatchDigits.add(v));
          const resolvedJid = formatPhoneToJid(resolvedPn);
          if (resolvedJid) candidateChatIds.add(resolvedJid);
        }
      } else {
        for (const pv of phoneVariants) {
          const mappedLid = resolvePhoneToLidDigits(pv);
          if (mappedLid) allMatchDigits.add(mappedLid);
        }
      }
    }

    const matchesToRemove: Array<{ assocKey: string; chatId: string; labelId: string; targets: string[] }> = [];
    for (const [assocKey, targets] of chatLabelAssociations.entries()) {
      const sepIdx = assocKey.lastIndexOf('::');
      if (sepIdx <= 0) continue;
      const chatId = assocKey.slice(0, sepIdx);
      const labelId = assocKey.slice(sepIdx + 2);
      const chatDigits = chatId.split('@')[0].split(':')[0].replace(/\D/g, '');

      let belongs = inputs.includes(chatId) || candidateChatIds.has(chatId) || Boolean(chatDigits && allMatchDigits.has(chatDigits));
      if (!belongs && chatId.endsWith('@lid') && chatDigits) {
        const resolvedPn = resolveLidToPhoneDigits(chatDigits);
        if (resolvedPn && getPhoneDigitsVariants(resolvedPn).some((v) => allMatchDigits.has(v))) {
          belongs = true;
        }
      }

      if (belongs) {
        candidateChatIds.add(chatId);
        matchesToRemove.push({ assocKey, chatId, labelId, targets: Array.from(targets) });
      }
    }

    let removedCount = 0;
    for (const item of matchesToRemove) {
      for (const target of item.targets) {
        if (target !== 'chat') {
          try {
            await sock.removeMessageLabel(item.chatId, target, item.labelId);
          } catch { }
        }
      }
      try {
        await sock.removeChatLabel(item.chatId, item.labelId);
      } catch { }
      for (const cid of candidateChatIds) {
        if (cid !== item.chatId) {
          try {
            await sock.removeChatLabel(cid, item.labelId);
          } catch { }
        }
      }
      chatLabelAssociations.delete(item.assocKey);
      removedCount++;
    }

    if (removedCount > 0) {
      saveChatLabelsToFile();
      console.log(`[WhatsApp Server] 🏷️ Todas as etiquetas (${removedCount}) removidas antes de apagar conversa de ${jidOrPhone}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  } catch (err: any) {
    console.warn(`[WhatsApp Server] Falha ao remover todas as etiquetas de ${jidOrPhone}:`, err?.message || err);
  }
}

export async function applyMessageLabelByName(jid: string, messageId: string, labelName: string) {
  if (!sock || currentStatus !== 'connected' || !jid || !messageId || !labelName) return;
  try {
    const labelId = await ensureLabelExists(labelName, 5);
    if (!labelId) return;
    await sock.addMessageLabel(jid, messageId, labelId);
    const key = `${jid}::${labelId}`;
    const set = chatLabelAssociations.get(key) || new Set<string>();
    set.add(messageId);
    chatLabelAssociations.set(key, set);
    saveChatLabelsToFile();
    console.log(`[WhatsApp Server] 🏷️ Etiqueta "${labelName}" (ID: ${labelId}) aplicada na mensagem ${messageId} (${jid})`);
  } catch (err: any) {
    console.warn(`[WhatsApp Server] Falha ao aplicar etiqueta "${labelName}" na mensagem ${messageId}:`, err?.message || err);
  }
}

export type IncomingWhatsAppMessageEvent = {
  jid: string;
  phoneDigits: string;
  fromMe: boolean;
  pushName: string;
  text: string;
  timestampMs: number;
  imageBase64?: string;
  imageMimeType?: string;
  audioBase64?: string;
  audioMimeType?: string;
  documentBase64?: string;
  documentMimeType?: string;
  documentFileName?: string;
  mediaHandled?: boolean;
  quotedMessageId?: string;
  quotedText?: string;
  rawMessage?: proto.IWebMessageInfo;
};

const incomingMessageHandlers = new Set<(event: IncomingWhatsAppMessageEvent) => void | Promise<void>>();

export function registerIncomingMessageHandler(
  handler: (event: IncomingWhatsAppMessageEvent) => void | Promise<void>
) {
  incomingMessageHandlers.add(handler);
}

export type IncomingGroupMentionEvent = {
  groupJid: string;
  senderJid: string;
  senderName: string;
  text: string;
  imageBase64?: string;
  imageMimeType?: string;
  rawMessage: proto.IWebMessageInfo;
};

let groupMentionHandler: ((event: IncomingGroupMentionEvent) => void | Promise<void>) | null = null;

export function registerGroupMentionHandler(
  handler: (event: IncomingGroupMentionEvent) => void | Promise<void>
) {
  groupMentionHandler = handler;
}

export type GroupParticipantJoinEvent = {
  groupJid: string;
  participantJid: string;
  mentionJid: string;
  lidJid?: string;
  phoneDigits: string;
  hintName?: string;
};

let groupParticipantJoinHandler: ((event: GroupParticipantJoinEvent) => void | Promise<void>) | null = null;

export function registerGroupParticipantJoinHandler(
  handler: (event: GroupParticipantJoinEvent) => void | Promise<void>
) {
  groupParticipantJoinHandler = handler;
}

export type LabelAssociationEvent = {
  chatId: string;
  phoneDigits: string;
  labelName: string;
  type: 'add' | 'remove';
};

const labelAssociationHandlers = new Set<(event: LabelAssociationEvent) => void | Promise<void>>();

export function registerLabelAssociationHandler(
  handler: (event: LabelAssociationEvent) => void | Promise<void>
) {
  labelAssociationHandlers.add(handler);
}

export async function replyToGroupMessage(
  groupJid: string,
  text: string,
  quotedMessage?: proto.IWebMessageInfo,
  mentions?: string[]
): Promise<{ success: boolean; error?: string; messageId?: string }> {
  if (!sock || currentStatus !== 'connected') {
    return { success: false, error: 'WhatsApp não conectado.' };
  }
  try {
    const contentPayload: any = { text };
    if (Array.isArray(mentions) && mentions.length > 0) {
      contentPayload.mentions = mentions;
    }
    const sent = await sock.sendMessage(
      groupJid,
      contentPayload,
      quotedMessage ? { quoted: quotedMessage } : undefined
    );
      storeSentMessage(sent?.key?.id, sent?.message);
      if (!groupJid.endsWith('@g.us') && sent?.key?.id) {
        const cKey = resolveCanonicalChatHistoryKey(groupJid);
        if (cKey) {
          recordChatMessageEntry(cKey, {
            id: sent.key.id,
            remoteJid: groupJid,
            fromMe: true,
            timestampMs: parseTimestampMs(sent?.messageTimestamp),
            text
          });
        }
      }
      return { success: true, messageId: sent?.key?.id || undefined };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Falha ao responder no grupo.' };
  }
}

export async function sendWhatsAppVoiceMessage(
  targetJidOrPhone: string,
  oggOpusBuffer: Buffer,
  quotedMessage?: proto.IWebMessageInfo
): Promise<{ success: boolean; error?: string; messageId?: string }> {
  if (!sock || currentStatus !== 'connected') {
    return { success: false, error: 'WhatsApp não conectado.' };
  }
  if (!oggOpusBuffer || oggOpusBuffer.length === 0) {
    return { success: false, error: 'Áudio vazio.' };
  }
  const target = targetJidOrPhone.includes('@')
    ? targetJidOrPhone
    : formatPhoneToJid(targetJidOrPhone) || `${String(targetJidOrPhone).replace(/\D/g, '')}@s.whatsapp.net`;
  try {
    const sent = await sock.sendMessage(
      target,
      {
        audio: oggOpusBuffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true
      },
      quotedMessage ? { quoted: quotedMessage } : undefined
    );
    storeSentMessage(sent?.key?.id, sent?.message);
    if (!target.endsWith('@g.us') && sent?.key?.id) {
      const cKey = resolveCanonicalChatHistoryKey(target);
      if (cKey) {
        recordChatMessageEntry(cKey, {
          id: sent.key.id,
          remoteJid: target,
          fromMe: true,
          timestampMs: parseTimestampMs(sent?.messageTimestamp),
          text: '[Áudio de voz enviado pela IA]',
          mediaLabel: '[Áudio]'
        });
      }
    }
    return { success: true, messageId: sent?.key?.id || undefined };
  } catch (err: any) {
    return { success: false, error: err?.message || 'Falha ao enviar áudio no WhatsApp.' };
  }
}

let sock: WASocket | null = null;
let currentStatus: WhatsAppState = 'disconnected';
let currentQrCodeDataUrl: string | null = null;
let connectedUserPhone: string | undefined = undefined;
let connectedUserName: string | undefined = undefined;
let lastConnectedAt: string | undefined = undefined;
let lastDisconnectReason: string | undefined = undefined;
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectAttempts = 0;
let connectingSinceMs = 0;
let watchdogStarted = false;

function scheduleReconnect(reason: string) {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  const delayMs = Math.min(60_000, 5_000 * Math.pow(2, Math.min(reconnectAttempts, 4)));
  reconnectAttempts += 1;
  console.log(`[WhatsApp Server] Reconectando em ${Math.round(delayMs / 1000)}s (tentativa ${reconnectAttempts}, motivo: ${reason})...`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectWhatsApp();
  }, delayMs);
}

function hasSavedWhatsAppCreds(): boolean {
  try {
    return fs.existsSync(path.join(AUTH_DIR, 'creds.json'));
  } catch {
    return false;
  }
}

export function closeWhatsAppSocketForShutdown(): void {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (sock) {
    try {
      sock.end(new Error('Servidor reiniciando'));
    } catch { }
    sock = null;
  }
}

function startWhatsAppWatchdog() {
  if (watchdogStarted) return;
  watchdogStarted = true;
  const timer = setInterval(() => {
    try {
      if (currentStatus === 'disconnected' && !reconnectTimer && !connectInFlight) {
        console.log('[WhatsApp Watchdog] Conexão parada detectada. Reconectando...');
        scheduleReconnect('watchdog');
        return;
      }
      if (currentStatus === 'connecting' && connectingSinceMs && Date.now() - connectingSinceMs > 3 * 60_000) {
        console.log('[WhatsApp Watchdog] Conexão presa em "connecting" há mais de 3 min. Reiniciando socket...');
        connectingSinceMs = 0;
        try {
          sock?.end(new Error('Watchdog: conexão presa'));
        } catch { }
      }
    } catch { }
  }, 60_000);
  timer.unref?.();
}

// Logger em nível warn para registrar eventuais erros de sessão Signal / retry nos logs do PM2
const logger = pino({ level: 'warn' });

// Armazena mensagens enviadas recentemente para responder a pedidos de retry (evita "Aguardando mensagem")
const sentMessageStore = new Map<string, proto.IMessage>();
function storeSentMessage(id: string | null | undefined, message: proto.IMessage | null | undefined) {
  if (!id || !message) return;
  sentMessageStore.set(id, message);
  if (sentMessageStore.size > 500) {
    const oldestKey = sentMessageStore.keys().next().value;
    if (oldestKey) sentMessageStore.delete(oldestKey);
  }
}

// Cache em memória para contagem de retries de criptografia Signal no Baileys
const retryMap = new Map<string, unknown>();
const msgRetryCounterCache: CacheStore = {
  get: <T>(key: string): T | undefined => retryMap.get(key) as T | undefined,
  set: <T>(key: string, value: T): void => {
    retryMap.set(key, value);
    if (retryMap.size > 1000) {
      const oldestKey = retryMap.keys().next().value;
      if (oldestKey) retryMap.delete(oldestKey);
    }
  },
  del: (key: string): void => {
    retryMap.delete(key);
  },
  flushAll: (): void => {
    retryMap.clear();
  }
};

export function getWhatsAppStatus(): WhatsAppStatus {
  return {
    state: currentStatus,
    userPhone: connectedUserPhone,
    userName: connectedUserName,
    hasQr: Boolean(currentQrCodeDataUrl),
    lastConnectedAt,
    lastDisconnectReason
  };
}

export function getQrCodeDataUrl(): string | null {
  return currentQrCodeDataUrl;
}

let connectInFlight: Promise<WhatsAppStatus> | null = null;

export async function connectWhatsApp(): Promise<WhatsAppStatus> {
  if (sock && currentStatus === 'connected') {
    return getWhatsAppStatus();
  }

  if (currentStatus === 'connecting' && currentQrCodeDataUrl) {
    return getWhatsAppStatus();
  }

  if (connectInFlight) {
    return connectInFlight;
  }

  connectInFlight = (async () => {
    startWhatsAppWatchdog();
    if (!fs.existsSync(AUTH_DIR)) {
      fs.mkdirSync(AUTH_DIR, { recursive: true });
    }

    currentStatus = 'connecting';
    connectingSinceMs = Date.now();
    lastDisconnectReason = undefined;

    try {
      const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
      const waWeb = await fetchLatestWaWebVersion().catch(() => null);
      const version =
        waWeb?.isLatest && Array.isArray(waWeb.version)
          ? waWeb.version
          : (await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1057568012] as [number, number, number] }))).version;

      sock = makeWASocket({
        version,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, logger)
        },
        logger,
        printQRInTerminal: false,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 10000,
        emitOwnEvents: false,
        syncFullHistory: false,
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: false,
        browser: Browsers.ubuntu('Chrome'),
        msgRetryCounterCache,
        getMessage: async (key) => {
          if (!key?.id) return undefined;
          const found = sentMessageStore.get(key.id);
          console.log(`[WhatsApp Server] getMessage(retry) id=${key.id} encontrado=${Boolean(found)}`);
          return found;
        }
      });

      sock.ev.on('creds.update', saveCreds);

      // Correção do loop de desconexão a cada ~50 min ("Stream Errored (ack)" class=status)
      const currentSock = sock;
      currentSock.ws.on('CB:status', async (node: any) => {
        try {
          await (currentSock as any).sendMessageAck?.(node);
        } catch (err: any) {
          logger.warn({ err: err?.message }, 'falha ao confirmar stanza status');
        }
      });

      // Captura atributo notify/display_name diretamente da stanza w:gp2 antes do Baileys v7 descartá-lo
      currentSock.ws.on('CB:notification', (node: any) => {
        try {
          if (node?.attrs?.type !== 'w:gp2') return;
          const topNotify = String(node?.attrs?.notify || '').trim();
          const actingJid = node?.attrs?.participant;
          const actingPn = node?.attrs?.participant_pn;
          if (topNotify && (actingJid || actingPn)) {
            rememberOwnWhatsAppProfileName({
              id: actingJid,
              phoneNumber: actingPn,
              notify: topNotify
            });
          }
          const children = Array.isArray(node?.content) ? node.content : [];
          for (const child of children) {
            const subNodes = Array.isArray(child?.content) ? child.content : [];
            for (const sub of subNodes) {
              if (sub?.tag !== 'participant' || !sub?.attrs) continue;
              const subNotify = String(sub.attrs.notify || sub.attrs.display_name || '').trim();
              if (subNotify) {
                rememberOwnWhatsAppProfileName({
                  id: sub.attrs.jid,
                  lid: sub.attrs.lid,
                  phoneNumber: sub.attrs.phone_number,
                  notify: subNotify
                });
              }
            }
          }
        } catch { }
      });

      sock.ev.on('labels.edit', (label) => {
        if (!label?.id) return;
        labelsById.set(String(label.id), {
          id: String(label.id),
          name: String(label.name || ''),
          color: Number(label.color ?? 0),
          deleted: Boolean(label.deleted)
        });
        saveLabelsToFile();
        console.log(`[WhatsApp Server] 🏷️ Etiqueta sincronizada: "${label.name}" (ID: ${label.id}, deleted: ${Boolean(label.deleted)})`);
      });

      sock.ev.on('labels.association', ({ association, type }) => {
        if (!association?.chatId || !association?.labelId) return;
        const key = `${association.chatId}::${association.labelId}`;
        const targetId = association.type === 'label_message' ? association.messageId : 'chat';
        if (type === 'add') {
          const set = chatLabelAssociations.get(key) || new Set<string>();
          set.add(targetId);
          chatLabelAssociations.set(key, set);
        } else if (type === 'remove') {
          const set = chatLabelAssociations.get(key);
          if (set) {
            set.delete(targetId);
            if (set.size === 0) chatLabelAssociations.delete(key);
          }
        }
        saveChatLabelsToFile();

        const chatId = String(association.chatId || '').trim();
        const lbl = labelsById.get(String(association.labelId));
        if (
          labelAssociationHandlers.size > 0 &&
          chatId &&
          !chatId.endsWith('@g.us') &&
          lbl?.name &&
          !lbl.deleted &&
          (type === 'add' || type === 'remove')
        ) {
          let phoneDigits = chatId.split('@')[0].split(':')[0].replace(/\D/g, '');
          if (chatId.endsWith('@lid')) {
            const resolvedPn = resolveLidToPhoneDigits(phoneDigits);
            if (resolvedPn) {
              phoneDigits = resolvedPn.startsWith('55') ? resolvedPn : `55${resolvedPn}`;
            } else {
              phoneDigits = '';
            }
          } else if (phoneDigits.length >= 10 && !phoneDigits.startsWith('55')) {
            phoneDigits = `55${phoneDigits}`;
          }
          const ev: LabelAssociationEvent = {
            chatId,
            phoneDigits,
            labelName: lbl.name.trim(),
            type
          };
          for (const h of labelAssociationHandlers) {
            Promise.resolve(h(ev)).catch((err) => {
              console.warn('[WhatsApp Server] Erro no listener de labels.association:', err?.message || err);
            });
          }
        }
      });

      sock.ev.on('contacts.upsert', (contacts: any[]) => {
        if (!Array.isArray(contacts)) return;
        for (const c of contacts) rememberContactInfo(c);
      });

      sock.ev.on('contacts.update', (updates: any[]) => {
        if (!Array.isArray(updates)) return;
        for (const c of updates) rememberContactInfo(c);
      });

      sock.ev.on('group-participants.update', async (update: any) => {
        try {
          const groupJid = String(update?.id || '').trim();
          if (!groupJid.endsWith('@g.us') || update?.action !== 'add' || !groupParticipantJoinHandler) {
            return;
          }

          const rawParticipants: any[] = Array.isArray(update?.participants) ? update.participants : [];
          if (rawParticipants.length === 0) return;

          const groupMeta = await sock?.groupMetadata?.(groupJid).catch(() => null);
          if (groupMeta?.isCommunityAnnounce) return;

          const metaByKey = new Map<string, any>();
          if (Array.isArray(groupMeta?.participants)) {
            for (const gp of groupMeta.participants) {
              rememberContactInfo(gp);
              if (gp?.id) metaByKey.set(String(gp.id), gp);
              if ((gp as any)?.lid) metaByKey.set(String((gp as any).lid), gp);
              if ((gp as any)?.phoneNumber) metaByKey.set(String((gp as any).phoneNumber), gp);
            }
          }

          const myPhoneDigits = String(connectedUserPhone || '').replace(/\D/g, '');
          const myLidRaw = String((sock?.user as any)?.lid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
          const myIds = new Set<string>([
            ...getPhoneDigitsVariants(myPhoneDigits),
            ...(myLidRaw ? [myLidRaw] : [])
          ].filter(Boolean));

          for (const rawPart of rawParticipants) {
            const pObj: any = typeof rawPart === 'string' ? { id: rawPart } : rawPart || {};
            rememberContactInfo(pObj);

            const idStr = String(pObj.id || pObj.jid || '').trim();
            const meta = metaByKey.get(idStr) || (pObj.lid ? metaByKey.get(String(pObj.lid)) : undefined);
            if (meta) rememberContactInfo(meta);

            const lidJid =
              String(pObj.lid || meta?.lid || (idStr.endsWith('@lid') ? idStr : '')).trim() || undefined;
            const pnCandidate = String(
              pObj.phoneNumber ||
              pObj.pn ||
              meta?.phoneNumber ||
              (idStr.endsWith('@s.whatsapp.net') ? idStr : '')
            ).trim();

            let phoneDigits = pnCandidate ? pnCandidate.split('@')[0].split(':')[0].replace(/\D/g, '') : '';
            if (!phoneDigits && lidJid) {
              const lidDigits = lidJid.split('@')[0].split(':')[0].replace(/\D/g, '');
              phoneDigits = resolveLidToPhoneDigits(lidDigits) || '';
              if (!phoneDigits) {
                try {
                  const mappedPn = await (sock as any)?.signalRepository?.lidMapping?.getPNForLID?.(lidJid);
                  if (mappedPn) {
                    phoneDigits = String(mappedPn).split('@')[0].split(':')[0].replace(/\D/g, '');
                  }
                } catch { }
              }
            }

            const participantDigits = idStr.split('@')[0].split(':')[0].replace(/\D/g, '');
            if ((phoneDigits && myIds.has(phoneDigits)) || (participantDigits && myIds.has(participantDigits))) {
              continue;
            }

            const participantJid = pnCandidate || idStr || lidJid || '';
            if (!participantJid) continue;
            const mentionJid = idStr || lidJid || pnCandidate || participantJid;

            const hintName = String(
              pObj.notify ||
              pObj.verifiedName ||
              meta?.notify ||
              meta?.verifiedName ||
              pObj.name ||
              meta?.name ||
              ''
            ).trim() || undefined;

            await groupParticipantJoinHandler({
              groupJid,
              participantJid,
              mentionJid,
              lidJid,
              phoneDigits,
              hintName
            });
          }
        } catch (err: any) {
          console.warn('[WhatsApp Server] Erro ao processar entrada no grupo:', err?.message || err);
        }
      });

      sock.ev.on('messaging-history.set', ({ messages, contacts }: any) => {
        if (Array.isArray(contacts)) {
          for (const c of contacts) rememberContactInfo(c);
        }
        if (!Array.isArray(messages) || messages.length === 0) return;
        let saved = 0;
        for (const msg of messages) {
          try {
            if (recordRawBaileysMessage(msg)) saved++;
          } catch { }
        }
        if (saved > 0) {
          console.log(`[WhatsApp Server] 📜 Histórico sincronizado: +${saved} mensagem(ns) salvas.`);
          for (const waiter of Array.from(historySyncWaiters)) {
            try { waiter(); } catch { }
          }
        }
      });

      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (!Array.isArray(messages)) return;
        for (const rawMsg of messages) {
          try {
            const rec = recordRawBaileysMessage(rawMsg);
            if (rec && !autoBackfilledChats.has(rec.key)) {
              const curLen = (chatHistoryByKey.get(rec.key) || []).length;
              if (curLen <= 2 && typeof (sock as any)?.fetchMessageHistory === 'function') {
                autoBackfilledChats.add(rec.key);
                void (sock as any)
                  .fetchMessageHistory(
                    25,
                    {
                      remoteJid: rec.entry.remoteJid,
                      fromMe: rec.entry.fromMe,
                      id: rec.entry.id
                    },
                    rec.entry.timestampMs
                  )
                  .catch(() => { });
              }
            }
          } catch { }
        }
        if (type !== 'notify') return;
        for (const msg of messages) {
          try {
            const remoteJid = String(msg?.key?.remoteJid || '').trim();
            if (!remoteJid) continue;
            if (
              remoteJid === 'status@broadcast' ||
              remoteJid.endsWith('@broadcast') ||
              remoteJid.endsWith('@newsletter')
            ) {
              continue;
            }

            if (remoteJid.endsWith('@g.us')) {
              if (!groupMentionHandler || msg?.key?.fromMe) continue;
              const msgContent = msg?.message;
              const contextInfo =
                msgContent?.extendedTextMessage?.contextInfo ||
                msgContent?.imageMessage?.contextInfo ||
                msgContent?.videoMessage?.contextInfo;

              const myPhoneDigits = String(connectedUserPhone || '').replace(/\D/g, '');
              const myLidRaw = String((sock?.user as any)?.lid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
              const myMappedLid = myPhoneDigits ? resolvePhoneToLidDigits(myPhoneDigits) : null;
              const myIds = new Set<string>(
                [
                  ...getPhoneDigitsVariants(myPhoneDigits),
                  ...(myLidRaw ? [myLidRaw] : []),
                  ...(myMappedLid ? [myMappedLid] : [])
                ].filter(Boolean)
              );

              const mentionedJids: string[] = Array.isArray(contextInfo?.mentionedJid) ? contextInfo.mentionedJid : [];
              const isMentioned = mentionedJids.some((m) => {
                const d = String(m || '').split('@')[0].split(':')[0].replace(/\D/g, '');
                return d && myIds.has(d);
              });

              const quotedParticipant = String(contextInfo?.participant || '').split('@')[0].split(':')[0].replace(/\D/g, '');
              const isReplyToMe = Boolean(quotedParticipant && myIds.has(quotedParticipant));

              if (!isMentioned && !isReplyToMe) continue;

              const rawText = String(
                msgContent?.conversation ||
                msgContent?.extendedTextMessage?.text ||
                msgContent?.imageMessage?.caption ||
                msgContent?.videoMessage?.caption ||
                ''
              ).trim();
              const cleanText = rawText.replace(/@\d{8,20}/g, '').trim();

              let imageBase64: string | undefined;
              let imageMimeType: string | undefined;

              const directImg = msgContent?.imageMessage;
              const quotedImg = contextInfo?.quotedMessage?.imageMessage;
              if (directImg) {
                const buf = await downloadMediaMessage(msg, 'buffer', {}).catch(() => null);
                if (buf && Buffer.isBuffer(buf)) {
                  imageBase64 = buf.toString('base64');
                  imageMimeType = directImg.mimetype || 'image/jpeg';
                }
              } else if (quotedImg && contextInfo?.stanzaId) {
                const quotedFakeMsg: proto.IWebMessageInfo = {
                  key: {
                    remoteJid,
                    id: contextInfo.stanzaId,
                    participant: contextInfo.participant
                  },
                  message: contextInfo.quotedMessage
                };
                const buf = await downloadMediaMessage(quotedFakeMsg, 'buffer', {}).catch(() => null);
                if (buf && Buffer.isBuffer(buf)) {
                  imageBase64 = buf.toString('base64');
                  imageMimeType = quotedImg.mimetype || 'image/jpeg';
                }
              }

              if (!cleanText && !imageBase64) continue;

              await groupMentionHandler({
                groupJid: remoteJid,
                senderJid: String(msg?.key?.participant || remoteJid),
                senderName: String(msg?.pushName || 'Dorameira').trim(),
                text: cleanText || 'Qual dorama é esse da imagem?',
                imageBase64,
                imageMimeType,
                rawMessage: msg
              });
              continue;
            }

            if (incomingMessageHandlers.size === 0) continue;

            const remoteJidAlt = String((msg?.key as any)?.remoteJidAlt || '').trim();
            let phoneDigits = '';
            if (remoteJidAlt.endsWith('@s.whatsapp.net')) {
              phoneDigits = remoteJidAlt.split('@')[0].split(':')[0].replace(/\D/g, '');
            } else if (remoteJid.endsWith('@s.whatsapp.net')) {
              phoneDigits = remoteJid.split('@')[0].split(':')[0].replace(/\D/g, '');
            } else if (remoteJid.endsWith('@lid')) {
              const lidDigits = remoteJid.split('@')[0].split(':')[0].replace(/\D/g, '');
              const fromFile = resolveLidToPhoneDigits(lidDigits);
              if (fromFile) {
                phoneDigits = fromFile;
              } else {
                try {
                  const pnJid = await (sock as any)?.signalRepository?.lidMapping?.getPNForLID?.(remoteJid);
                  if (pnJid) {
                    phoneDigits = String(pnJid).split('@')[0].split(':')[0].replace(/\D/g, '');
                  }
                } catch { }
              }
            }

            const msgContent =
              msg?.message?.ephemeralMessage?.message ||
              msg?.message?.viewOnceMessage?.message ||
              msg?.message?.viewOnceMessageV2?.message ||
              msg?.message;
            const docMsg =
              msgContent?.documentMessage ||
              msgContent?.documentWithCaptionMessage?.message?.documentMessage;
            const audioMsg = msgContent?.audioMessage;
            const text = String(
              msgContent?.conversation ||
              msgContent?.extendedTextMessage?.text ||
              msgContent?.imageMessage?.caption ||
              msgContent?.videoMessage?.caption ||
              docMsg?.caption ||
              ''
            ).trim();

            const myPhoneClean = String(connectedUserPhone || '').replace(/\D/g, '');
            const isOwnerSelfChat = Boolean(
              msg?.key?.fromMe &&
              myPhoneClean &&
              phoneDigits &&
              getPhoneDigitsVariants(myPhoneClean).some((v) => getPhoneDigitsVariants(phoneDigits).includes(v))
            );
            const shouldDownloadForHandlers = !msg?.key?.fromMe || isOwnerSelfChat;
            const chatHistKey = resolveCanonicalChatHistoryKey(remoteJid, remoteJidAlt);
            const msgIdStr = String(msg?.key?.id || '').trim();

            const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
            let imageBase64: string | undefined;
            let imageMimeType: string | undefined;
            if (msgContent?.imageMessage) {
              const imgLen = Number(msgContent.imageMessage.fileLength || 0);
              if (imgLen <= MAX_MEDIA_BYTES && (shouldDownloadForHandlers || imgLen <= 5 * 1024 * 1024)) {
                const buf = await downloadMediaMessage(msg, 'buffer', {}).catch(() => null);
                if (buf && Buffer.isBuffer(buf)) {
                  const b64 = buf.toString('base64');
                  const mime = msgContent.imageMessage.mimetype || 'image/jpeg';
                  if (shouldDownloadForHandlers) {
                    imageBase64 = b64;
                    imageMimeType = mime;
                  }
                  if (chatHistKey && msgIdStr && !isOwnerSelfChat) {
                    enqueueChatMediaUnderstanding({
                      chatKey: chatHistKey,
                      messageId: msgIdStr,
                      kind: 'image',
                      mimeType: mime,
                      base64: b64
                    });
                  }
                }
              }
            }

            let audioBase64: string | undefined;
            let audioMimeType: string | undefined;
            if (audioMsg) {
              const audLen = Number(audioMsg.fileLength || 0);
              if (audLen <= MAX_MEDIA_BYTES) {
                const buf = await downloadMediaMessage(msg, 'buffer', {}).catch(() => null);
                if (buf && Buffer.isBuffer(buf)) {
                  const b64 = buf.toString('base64');
                  const mime = String(audioMsg.mimetype || 'audio/ogg').split(';')[0].trim() || 'audio/ogg';
                  if (shouldDownloadForHandlers) {
                    audioBase64 = b64;
                    audioMimeType = mime;
                  }
                  if (chatHistKey && msgIdStr && !isOwnerSelfChat) {
                    enqueueChatMediaUnderstanding({
                      chatKey: chatHistKey,
                      messageId: msgIdStr,
                      kind: 'audio',
                      mimeType: mime,
                      base64: b64
                    });
                  }
                }
              }
            }

            let documentBase64: string | undefined;
            let documentMimeType: string | undefined;
            let documentFileName: string | undefined;
            if (docMsg) {
              const docLen = Number(docMsg.fileLength || 0);
              const mime = String(docMsg.mimetype || '').toLowerCase();
              const fileName = String(docMsg.fileName || '');
              const isPdfHint = mime.includes('pdf') || /\.pdf$/i.test(fileName);
              const isImageDocHint = mime.startsWith('image/') || /\.(jpe?g|png|webp|gif)$/i.test(fileName);
              const isGenericBinary = !mime || mime === 'application/octet-stream';
              if (docLen <= MAX_MEDIA_BYTES && (isPdfHint || isImageDocHint || isGenericBinary) && (shouldDownloadForHandlers || docLen <= 5 * 1024 * 1024)) {
                const targetMsg = msgContent?.documentWithCaptionMessage?.message
                  ? ({ ...msg, message: msgContent.documentWithCaptionMessage.message } as proto.IWebMessageInfo)
                  : msg;
                const buf = await downloadMediaMessage(targetMsg, 'buffer', {}).catch(() => null);
                if (buf && Buffer.isBuffer(buf)) {
                  const isPdfBytes = buf.subarray(0, 5).toString('latin1') === '%PDF-';
                  const isPdf = isPdfHint || isPdfBytes;
                  const isImageDoc = !isPdf && isImageDocHint;
                  if (!isPdf && !isImageDoc) {
                    // Arquivo binário genérico que não é PDF nem imagem
                  } else {
                    const b64 = buf.toString('base64');
                    if (isPdf) {
                      if (shouldDownloadForHandlers) {
                        documentBase64 = b64;
                        documentMimeType = 'application/pdf';
                        documentFileName = fileName || 'documento.pdf';
                      }
                      if (chatHistKey && msgIdStr && !isOwnerSelfChat) {
                        enqueueChatMediaUnderstanding({
                          chatKey: chatHistKey,
                          messageId: msgIdStr,
                          kind: 'pdf',
                          mimeType: 'application/pdf',
                          base64: b64
                        });
                      }
                    } else {
                      const imgMime = mime || 'image/jpeg';
                      if (shouldDownloadForHandlers && !imageBase64) {
                        imageBase64 = b64;
                        imageMimeType = imgMime;
                      }
                      if (chatHistKey && msgIdStr && !isOwnerSelfChat) {
                        enqueueChatMediaUnderstanding({
                          chatKey: chatHistKey,
                          messageId: msgIdStr,
                          kind: 'image',
                          mimeType: imgMime,
                          base64: b64
                        });
                      }
                    }
                  }
                }
              }
            }

            const tsSec = Number(msg?.messageTimestamp || 0);
            const timestampMs = tsSec > 0 ? tsSec * 1000 : Date.now();

            const privateContextInfo =
              msgContent?.extendedTextMessage?.contextInfo ||
              msgContent?.imageMessage?.contextInfo ||
              msgContent?.videoMessage?.contextInfo ||
              docMsg?.contextInfo ||
              audioMsg?.contextInfo;
            const quotedMessageId = privateContextInfo?.stanzaId
              ? String(privateContextInfo.stanzaId).trim()
              : undefined;
            const quotedRaw =
              privateContextInfo?.quotedMessage?.ephemeralMessage?.message ||
              privateContextInfo?.quotedMessage?.viewOnceMessage?.message ||
              privateContextInfo?.quotedMessage?.viewOnceMessageV2?.message ||
              privateContextInfo?.quotedMessage;
            const quotedDoc =
              quotedRaw?.documentMessage ||
              quotedRaw?.documentWithCaptionMessage?.message?.documentMessage;
            let quotedText = String(
              quotedRaw?.conversation ||
              quotedRaw?.extendedTextMessage?.text ||
              quotedRaw?.imageMessage?.caption ||
              quotedRaw?.videoMessage?.caption ||
              quotedDoc?.caption ||
              ''
            ).trim();
            if (!quotedText && quotedMessageId) {
              const storedQuoted = getChatTranscript(remoteJidAlt.endsWith('@s.whatsapp.net') ? remoteJidAlt : remoteJid)
                .find((m) => m.id === quotedMessageId);
              if (storedQuoted) {
                quotedText = [storedQuoted.text, storedQuoted.aiSummary ? `[${storedQuoted.aiSummary}]` : '']
                  .filter(Boolean)
                  .join(' ')
                  .trim();
              }
            }

            const eventPayload: IncomingWhatsAppMessageEvent = {
              jid: remoteJidAlt.endsWith('@s.whatsapp.net') ? remoteJidAlt : remoteJid,
              phoneDigits,
              fromMe: Boolean(msg?.key?.fromMe),
              pushName: String(msg?.pushName || '').trim(),
              text,
              timestampMs,
              imageBase64,
              imageMimeType,
              audioBase64,
              audioMimeType,
              documentBase64,
              documentMimeType,
              documentFileName,
              quotedMessageId,
              quotedText: quotedText || undefined,
              rawMessage: msg
            };

            if (!eventPayload.fromMe && eventPayload.pushName) {
              rememberContactInfo({
                id: eventPayload.jid,
                phoneNumber: phoneDigits ? `${phoneDigits}@s.whatsapp.net` : undefined,
                lid: remoteJid.endsWith('@lid') ? remoteJid : undefined,
                notify: eventPayload.pushName
              });
            }

            try {
              const dbgLine = JSON.stringify({
                ts: new Date().toISOString(),
                remoteJid,
                remoteJidAlt: remoteJidAlt || undefined,
                phoneDigits: phoneDigits || undefined,
                fromMe: Boolean(msg?.key?.fromMe),
                text: text.slice(0, 80)
              });
              fs.appendFileSync(path.resolve(process.cwd(), 'artifacts/whatsapp-incoming-debug.log'), dbgLine + '\n');
            } catch { }

            for (const handler of incomingMessageHandlers) {
              try {
                await handler(eventPayload);
              } catch (handlerErr: any) {
                console.warn('[WhatsApp Server] Erro em handler de mensagem recebida:', handlerErr?.message || handlerErr);
              }
            }
          } catch (err: any) {
            console.warn('[WhatsApp Server] Erro ao processar mensagem recebida para leads:', err?.message || err);
          }
        }
      });

      sock.ev.on('connection.update', async (update: Partial<ConnectionState>) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          currentStatus = 'qr_ready';
          try {
            currentQrCodeDataUrl = await QRCode.toDataURL(qr, { margin: 2, scale: 6 });
            console.log('[WhatsApp Server] Novo QR Code gerado pronto para leitura no painel.');
          } catch (qrErr) {
            console.error('[WhatsApp Server] Erro ao converter QR Code:', qrErr);
          }
        }

        if (connection === 'open') {
          currentStatus = 'connected';
          currentQrCodeDataUrl = null;
          reconnectAttempts = 0;
          connectingSinceMs = 0;
          lastConnectedAt = new Date().toISOString();
          const userJid = sock?.user?.id || '';
          connectedUserPhone = userJid.split(':')[0] || userJid.split('@')[0];
          connectedUserName = sock?.user?.name || 'EuDorama Atendimento';
          console.log(`[WhatsApp Server] ✅ Conectado com sucesso com o número: ${connectedUserPhone} (${connectedUserName})`);

          // Aguarda sincronização inicial de etiquetas do WhatsApp Business e garante a etiqueta "Promoção"
          void syncChatHistoryFromSupabase();
          setTimeout(() => {
            void ensureLabelExists('Promoção', 5);
          }, 5000);
        }

        if (connection === 'close') {
          const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
          const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
          currentStatus = 'disconnected';
          currentQrCodeDataUrl = null;
          lastDisconnectReason = (lastDisconnect?.error as any)?.message || `Código ${statusCode}`;

          console.log(`[WhatsApp Server] Desconectado. Motivo: ${lastDisconnectReason}. Reconectar? ${shouldReconnect}`);

          if (shouldReconnect) {
            scheduleReconnect(lastDisconnectReason || 'desconhecido');
          } else {
            console.log('[WhatsApp Server] Sessão desconectada permanentemente ou aparelho desvinculado. Limpando sessão antiga e preparando novo QR...');
            try {
              fs.rmSync(AUTH_DIR, { recursive: true, force: true });
            } catch { }
            void clearAuthFromSupabaseBackup();
            reconnectAttempts = 0;
            setTimeout(() => {
              if (currentStatus === 'disconnected' && !connectInFlight && !reconnectTimer) {
                scheduleReconnect('sessão desvinculada - gerando novo QR');
              }
            }, 1500);
          }
        }
      });

      return getWhatsAppStatus();
    } catch (err: any) {
      currentStatus = 'disconnected';
      lastDisconnectReason = err?.message || 'Falha ao iniciar Baileys';
      console.error('[WhatsApp Server] Erro ao conectar:', err);
      if (hasSavedWhatsAppCreds()) {
        scheduleReconnect(lastDisconnectReason || 'erro ao iniciar');
      }
      return getWhatsAppStatus();
    } finally {
      connectInFlight = null;
    }
  })();

  return connectInFlight;
}

export async function disconnectWhatsApp(): Promise<{ success: boolean; message: string }> {
  try {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    if (sock) {
      try {
        await sock.logout();
      } catch { }
      try {
        sock.end(new Error('Desconectado pelo usuário via painel'));
      } catch { }
      sock = null;
    }

    currentStatus = 'disconnected';
    currentQrCodeDataUrl = null;
    connectedUserPhone = undefined;
    connectedUserName = undefined;

    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
    await clearAuthFromSupabaseBackup();

    return { success: true, message: 'WhatsApp desconectado com sucesso.' };
  } catch (err: any) {
    return { success: false, message: err?.message || 'Erro ao desconectar WhatsApp' };
  }
}

export async function resetWhatsAppSession(): Promise<{ success: boolean; message: string; status: WhatsAppStatus }> {
  await disconnectWhatsApp();
  sentMessageStore.clear();
  retryMap.clear();
  const status = await connectWhatsApp();
  return {
    success: true,
    message: 'Sessão limpa com sucesso. Escaneie o novo QR Code para gerar novas chaves de criptografia.',
    status
  };
}

export function formatPhoneToJid(phone: string): string | null {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return null;

  let normalized = digits;
  if (!normalized.startsWith('55')) {
    if (normalized.length === 10 || normalized.length === 11) {
      normalized = `55${normalized}`;
    }
  }

  // Se o número brasileiro tiver 13 dígitos (55 + DDD de 2 + 9 dígitos começando com 9)
  // O WhatsApp frequentemente espera o JID com 12 ou 13 dígitos
  return `${normalized}@s.whatsapp.net`;
}

export async function sendWhatsAppTextMessage(
  phoneNumber: string,
  messageText: string,
  options?: { labelName?: string }
): Promise<{ success: boolean; messageId?: string; messageTimestamp?: number; error?: string; jidUsed?: string }> {
  if (!sock || currentStatus !== 'connected') {
    return { success: false, error: 'WhatsApp não está conectado. Conecte via QR Code no painel.' };
  }

  if (!sock.user?.id) {
    return { success: false, error: 'Sessão do WhatsApp não está totalmente inicializada. Aguarde alguns segundos e tente novamente.' };
  }

  const digits = String(phoneNumber || '').replace(/\D/g, '');
  if (!digits || digits.length < 10) {
    return { success: false, error: `Número de telefone inválido: "${phoneNumber}"` };
  }

  if (!messageText || !messageText.trim()) {
    return { success: false, error: 'A mensagem está vazia.' };
  }

  // Verifica se o número está no WhatsApp e obtém o JID correto
  let finalJid: string;
  try {
    const normalized = digits.startsWith('55') ? digits : `55${digits}`;
    const [result] = await sock.onWhatsApp(normalized);
    if (result?.exists) {
      finalJid = result.jid;
      console.log(`[WhatsApp Server] Número verificado: ${phoneNumber} → JID: ${finalJid}`);
    } else {
      // Tenta sem o dígito 9 (números antigos brasileiros)
      const withoutNine = normalized.length === 13
        ? normalized.slice(0, 4) + normalized.slice(5)
        : null;
      if (withoutNine) {
        const [r2] = await sock.onWhatsApp(withoutNine);
        if (r2?.exists) {
          finalJid = r2.jid;
          console.log(`[WhatsApp Server] Número encontrado sem dígito 9: ${withoutNine} → JID: ${finalJid}`);
        } else {
          return { success: false, error: `Número ${phoneNumber} não está no WhatsApp (verificado com e sem dígito 9).` };
        }
      } else {
        return { success: false, error: `Número ${phoneNumber} não encontrado no WhatsApp.` };
      }
    }
  } catch (err: any) {
    // Se onWhatsApp falhar, usa o JID formatado normalmente como fallback
    console.warn(`[WhatsApp Server] Falha ao verificar número ${phoneNumber}, usando JID padrão:`, err?.message);
    finalJid = formatPhoneToJid(digits) || `${digits.startsWith('55') ? digits : '55' + digits}@s.whatsapp.net`;
  }

  try {
    // Garante sessão Signal válida sem fechar sessões abertas desnecessariamente
    try {
      await sock.assertSessions([finalJid], false);
    } catch { }

    // Pausa humanizada anti-ban
    await new Promise((resolve) => setTimeout(resolve, 1200));

    const result = await sock.sendMessage(finalJid, { text: messageText });
    storeSentMessage(result?.key?.id, result?.message);
    const msgTs = Number(result?.messageTimestamp) || Math.floor(Date.now() / 1000);
    if (!finalJid.endsWith('@g.us') && result?.key?.id) {
      const cKey = resolveCanonicalChatHistoryKey(finalJid, digits);
      if (cKey) {
        recordChatMessageEntry(cKey, {
          id: result.key.id,
          remoteJid: finalJid,
          fromMe: true,
          timestampMs: msgTs * 1000,
          text: messageText
        });
      }
    }
    console.log(`[WhatsApp Server] ✅ Mensagem enviada para ${finalJid} | ID: ${result?.key?.id}`);
    if (options?.labelName) {
      await applyChatLabelByName(finalJid, options.labelName);
    }
    return { success: true, messageId: result?.key?.id || undefined, messageTimestamp: msgTs, jidUsed: finalJid };
  } catch (err: any) {
    console.error(`[WhatsApp Server] ❌ Erro ao enviar para ${finalJid}:`, err?.message || err);
    return { success: false, error: err?.message || 'Falha ao enviar mensagem pelo WhatsApp' };
  }
}

export async function deleteWhatsAppChat(
  phoneNumber: string,
  options?: { jid?: string; lastMessageId?: string; lastMessageTimestamp?: number }
): Promise<{ success: boolean; error?: string; jidUsed?: string; skippedProtectedLabel?: boolean }> {
  if (!sock || currentStatus !== 'connected') {
    return { success: false, error: 'WhatsApp não está conectado. Conecte via QR Code no painel.' };
  }

  if (!sock.user?.id) {
    return { success: false, error: 'Sessão do WhatsApp não está totalmente inicializada.' };
  }

  // Proteção absoluta: somente conversas/mensagens etiquetadas com "pause" param automação/exclusão
  if (isAutomationPausedForContact(phoneNumber, options?.jid)) {
    console.log(`[WhatsApp Server] ⏸️ Exclusão bloqueada: conversa de ${options?.jid || phoneNumber} possui etiqueta "pause".`);
    return {
      success: false,
      skippedProtectedLabel: true,
      error: 'Conversa pausada pela etiqueta pause (não excluída).'
    };
  }

  let finalJid = options?.jid || '';
  if (!finalJid) {
    const digits = String(phoneNumber || '').replace(/\D/g, '');
    if (!digits || digits.length < 10) {
      return { success: false, error: `Número de telefone inválido: "${phoneNumber}"` };
    }
    try {
      const normalized = digits.startsWith('55') ? digits : `55${digits}`;
      const [result] = await sock.onWhatsApp(normalized);
      if (result?.exists) {
        finalJid = result.jid;
      } else {
        const withoutNine = normalized.length === 13 ? normalized.slice(0, 4) + normalized.slice(5) : null;
        if (withoutNine) {
          const [r2] = await sock.onWhatsApp(withoutNine);
          if (r2?.exists) finalJid = r2.jid;
        }
      }
    } catch { }
    if (!finalJid) {
      finalJid = formatPhoneToJid(digits) || `${digits.startsWith('55') ? digits : '55' + digits}@s.whatsapp.net`;
    }
  }

  if (isAutomationPausedForContact(finalJid)) {
    console.log(`[WhatsApp Server] ⏸️ Exclusão bloqueada: JID ${finalJid} possui etiqueta "pause".`);
    return {
      success: false,
      skippedProtectedLabel: true,
      jidUsed: finalJid,
      error: 'Conversa pausada pela etiqueta pause (não excluída).'
    };
  }

  try {
    await removeAllLabelsFromChat(finalJid, phoneNumber);

    const lastMessages =
      options?.lastMessageId && options?.lastMessageTimestamp
        ? [
          {
            key: { remoteJid: finalJid, id: options.lastMessageId, fromMe: true },
            messageTimestamp: options.lastMessageTimestamp
          }
        ]
        : { lastMessageTimestamp: options?.lastMessageTimestamp || Math.floor(Date.now() / 1000) };

    await sock.chatModify({ delete: true, lastMessages }, finalJid);
    console.log(`[WhatsApp Server] 🗑️ Conversa apagada automaticamente no WhatsApp: ${finalJid}`);
    return { success: true, jidUsed: finalJid };
  } catch (err: any) {
    console.error(`[WhatsApp Server] ❌ Erro ao apagar conversa ${finalJid}:`, err?.message || err);
    return { success: false, error: err?.message || 'Falha ao apagar conversa pelo WhatsApp' };
  }
}
