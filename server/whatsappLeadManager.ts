import { getServerSupabase } from './supabaseServer.ts';
import { isAuthorizedAdminPhone, isStudyAiPhone, mentionsNonMonthlyPlan } from './adminAccess.ts';
import path from 'path';
import fs from 'fs';
import {
  applyChatLabelByName,
  removeChatLabelByName,
  deleteWhatsAppChat,
  getJidsWithChatLabel,
  getPhoneDigitsVariants,
  getWhatsAppStatus,
  isAutomationPausedForContact,
  registerIncomingMessageHandler,
  replyToGroupMessage,
  sendWhatsAppTextMessage,
  type IncomingWhatsAppMessageEvent
} from './whatsappService.ts';

const supabase = getServerSupabase();
const LEADS_FILE = path.resolve(process.cwd(), 'artifacts/whatsapp-leads.json');

export const LEAD_WELCOME_MESSAGE = `Olá! 😊 Seja bem-vinda ao atendimento oficial da página *@euu.dorama*.

Aqui você encontra seus Doramas favoritos pelo menor preço, suporte rápido e acesso imediato pelos *aplicativos oficiais* para assistir no *celular, computador ou na Smart TV!*

📌 *Valores MENSAIS:*

• Viki Pass Plus – R$ 24,90
• IQIYI - R$19,90
• WeTV – R$ 16,90
• Kocowa+ - R$16,90
• DramaBox – R$ 16,90
• Youku - R$ 16,90

*Somos 100% transparentes e confiáveis!* Você mesma pode entrar no nosso grupo de clientes reais e falar com elas sobre nós, fique a vontade, tá?!
 https://chat.whatsapp.com/DFCRphd2bqW8ofiHL3xU4t?mode=gi_t

Fique a vontade também para tirar qualquer dúvida! 🫰🏻`;

export const LEAD_STEP1_MESSAGE = `Olá! Tudo bem?☺️

Vi que minha mensagem anterior ficou sem retorno, e tudo bem, às vezes a correria do dia atrapalha mesmo.

Se quiser retomar ou tiver qualquer dúvida é só avisar. 📲💗`;

export const LEAD_STEP2_MESSAGE = `💬 Oi, tudo bem?
Como não tive retorno das últimas mensagens, irei parar de enviar mensagens para não incomodar você, tudo bem?

Se você ainda precisar de algo ou quiser assinar algum dos aplicativos depois, é só salvar meu número e me chamar quando quiser. Estarei sempre à disposição 😊✨

Muito obrigado pela atenção! 💛`;

export type LeadStage = 'lead-1' | 'lead-2' | 'waiting_delete' | 'chat_deleted' | 'converted';

export type WhatsAppLeadRecord = {
  id: string;
  phoneNumber: string;
  jid: string;
  name: string;
  stage: LeadStage;
  firstMessageAt: string;
  lastIncomingAt: string;
  lastOutgoingAt?: string | null;
  lastMessageText?: string;
  step1DueAt: string;
  step1SentAt?: string | null;
  step2DueAt?: string | null;
  step2SentAt?: string | null;
  deleteDueAt?: string | null;
  chatDeletedAt?: string | null;
  repliedAfterFollowup?: boolean;
  updatedAt: string;
};

let leadsMap = new Map<string, WhatsAppLeadRecord>();
let leadsLoaded = false;
let supabaseLeadsSynced = false;
let leadCycleRunning = false;
const SUPABASE_LEADS_KEY = 'whatsapp_leads_v1';

let cachedClientPhoneSet: { variants: Set<string>; fetchedAt: number } | null = null;
const CLIENT_PHONE_CACHE_MS = 10 * 1000;

function loadLeadsFromFile() {
  if (leadsLoaded) return;
  leadsLoaded = true;
  try {
    if (!fs.existsSync(LEADS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(LEADS_FILE, 'utf-8'));
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (item?.id) leadsMap.set(String(item.id), item);
      }
    }
  } catch {}
}

function writeLeadsFileOnly() {
  try {
    const dir = path.dirname(LEADS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${LEADS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Array.from(leadsMap.values()), null, 2), 'utf-8');
    fs.renameSync(tmp, LEADS_FILE);
  } catch (err: any) {
    console.warn('[Leads] Erro ao salvar arquivo de leads:', err?.message || err);
  }
}

async function saveLeadsToSupabase(): Promise<void> {
  try {
    const payload = JSON.stringify(Array.from(leadsMap.values()));
    const { error } = await supabase
      .from('history_settings')
      .upsert({ key: SUPABASE_LEADS_KEY, value: payload }, { onConflict: 'key' });
    if (error) {
      console.warn('[Leads] Erro ao salvar leads no Supabase:', error.message);
    }
  } catch (err: any) {
    console.warn('[Leads] Falha ao persistir leads no Supabase:', err?.message || err);
  }
}

function saveLeadsToFile() {
  writeLeadsFileOnly();
  void saveLeadsToSupabase();
}

async function syncLeadsFromSupabase(force = false): Promise<void> {
  loadLeadsFromFile();
  if (supabaseLeadsSynced && !force) return;
  try {
    const { data, error } = await supabase
      .from('history_settings')
      .select('value')
      .eq('key', SUPABASE_LEADS_KEY)
      .maybeSingle();
    supabaseLeadsSynced = true;
    if (error || !data?.value) {
      if (leadsMap.size > 0) await saveLeadsToSupabase();
      return;
    }
    const parsed = JSON.parse(String(data.value));
    if (!Array.isArray(parsed)) return;
    let merged = false;
    for (const item of parsed) {
      if (!item?.id) continue;
      const id = String(item.id);
      const local = leadsMap.get(id);
      if (!local) {
        leadsMap.set(id, item);
        merged = true;
      } else {
        const remoteTs = new Date(item.updatedAt || 0).getTime();
        const localTs = new Date(local.updatedAt || 0).getTime();
        if (remoteTs > localTs) {
          leadsMap.set(id, item);
          merged = true;
        }
      }
    }
    if (merged) writeLeadsFileOnly();
    else if (leadsMap.size > parsed.length) await saveLeadsToSupabase();
  } catch (err: any) {
    console.warn('[Leads] Falha ao carregar leads do Supabase:', err?.message || err);
  }
}

/**
 * Adds N business days (Mon-Fri) in Brasília timezone (UTC-3), preserving time of day.
 */
export function addBusinessDaysBrasilia(baseDate: Date, businessDays: number): Date {
  const brasiliaOffsetMs = -3 * 60 * 60 * 1000;
  const shifted = new Date(baseDate.getTime() + brasiliaOffsetMs);
  let remaining = businessDays;
  while (remaining > 0) {
    shifted.setUTCDate(shifted.getUTCDate() + 1);
    const dow = shifted.getUTCDay(); // 0 = Sun, 6 = Sat
    if (dow !== 0 && dow !== 6) {
      remaining--;
    }
  }
  return new Date(shifted.getTime() - brasiliaOffsetMs);
}

function addCalendarDays(baseDate: Date, days: number): Date {
  return new Date(baseDate.getTime() + days * 24 * 60 * 60 * 1000);
}

function normalizeLeadPhone(phoneDigits: string, jid: string): string {
  const clean = String(phoneDigits || '').replace(/\D/g, '');
  if (clean.length >= 10) {
    return clean.startsWith('55') ? clean : `55${clean}`;
  }
  return jid;
}

async function getAllClientPhoneVariants(forceRefresh = false): Promise<Set<string>> {
  if (!forceRefresh && cachedClientPhoneSet && Date.now() - cachedClientPhoneSet.fetchedAt < CLIENT_PHONE_CACHE_MS) {
    return cachedClientPhoneSet.variants;
  }

  const variants = new Set<string>();
  const { data, error } = await supabase.from('clients').select('phone_number');
  if (!error && Array.isArray(data)) {
    for (const row of data) {
      const phone = String((row as any)?.phone_number || '').trim();
      if (!phone) continue;
      getPhoneDigitsVariants(phone).forEach((v) => variants.add(v));
    }
    cachedClientPhoneSet = { variants, fetchedAt: Date.now() };
  }
  return cachedClientPhoneSet?.variants || variants;
}

function isKnownClientPhone(phoneDigits: string, clientVariants: Set<string>): boolean {
  if (!phoneDigits) return false;
  return getPhoneDigitsVariants(phoneDigits).some((v) => clientVariants.has(v));
}

function findLeadByEvent(phoneDigits: string, jid: string): WhatsAppLeadRecord | null {
  const leadId = normalizeLeadPhone(phoneDigits, jid);
  if (leadsMap.has(leadId)) return leadsMap.get(leadId)!;
  if (leadsMap.has(jid)) return leadsMap.get(jid)!;
  if (phoneDigits) {
    const variants = new Set(getPhoneDigitsVariants(phoneDigits));
    for (const lead of leadsMap.values()) {
      if (lead.jid === jid) return lead;
      if (lead.phoneNumber && getPhoneDigitsVariants(lead.phoneNumber).some((v) => variants.has(v))) {
        return lead;
      }
    }
  }
  return null;
}

export function markLeadAsConverted(phoneDigits: string, jid: string) {
  loadLeadsFromFile();
  const existing = findLeadByEvent(phoneDigits, jid);
  if (existing && existing.stage !== 'converted') {
    existing.stage = 'converted';
    existing.updatedAt = new Date().toISOString();
    leadsMap.set(existing.id, existing);
    saveLeadsToFile();
  }
}

async function handleIncomingWhatsAppEvent(event: IncomingWhatsAppMessageEvent): Promise<void> {
  if (!event.fromMe && (isAuthorizedAdminPhone(event.phoneDigits) || isStudyAiPhone(event.phoneDigits))) return;
  loadLeadsFromFile();
  const clientVariants = await getAllClientPhoneVariants();
  const knownClient = isKnownClientPhone(event.phoneDigits, clientVariants);
  const existingLead = findLeadByEvent(event.phoneDigits, event.jid);

  if (knownClient) {
    if (existingLead && existingLead.stage !== 'converted') {
      existingLead.stage = 'converted';
      existingLead.updatedAt = new Date().toISOString();
      leadsMap.set(existingLead.id, existingLead);
      saveLeadsToFile();
    }
    return;
  }

  const now = new Date(event.timestampMs || Date.now());
  const nowIso = now.toISOString();

  if (event.fromMe) {
    if (existingLead) {
      existingLead.lastOutgoingAt = nowIso;
      if (existingLead.stage === 'lead-1' && !existingLead.step1SentAt) {
        existingLead.step1DueAt = addBusinessDaysBrasilia(now, 2).toISOString();
      }
      existingLead.updatedAt = nowIso;
      leadsMap.set(existingLead.id, existingLead);
      saveLeadsToFile();
    }
    return;
  }

  // Incoming message (!fromMe) from a number NOT in active or deleted clients
  if (isAutomationPausedForContact(event.phoneDigits, event.jid)) {
    console.log(`[Leads] ⏸️ Conversa com etiqueta "pause" (${event.phoneDigits || event.jid}) — automação pausada.`);
    return;
  }

  if (!existingLead || existingLead.stage === 'converted' || existingLead.stage === 'chat_deleted') {
    if (mentionsNonMonthlyPlan(event.text)) {
      console.log(`[Leads] 🤫 Assunto não mensal detectado para ${event.phoneDigits} — IA em silêncio.`);
      return;
    }
    const leadId = existingLead?.id || normalizeLeadPhone(event.phoneDigits, event.jid);
    const record: WhatsAppLeadRecord = {
      id: leadId,
      phoneNumber: event.phoneDigits || leadId,
      jid: event.jid,
      name: event.pushName || event.phoneDigits || 'Lead WhatsApp',
      stage: 'lead-1',
      firstMessageAt: nowIso,
      lastIncomingAt: nowIso,
      lastOutgoingAt: null,
      lastMessageText: event.text ? event.text.slice(0, 160) : '',
      step1DueAt: addBusinessDaysBrasilia(now, 2).toISOString(),
      step1SentAt: null,
      step2DueAt: null,
      step2SentAt: null,
      deleteDueAt: null,
      chatDeletedAt: null,
      repliedAfterFollowup: false,
      updatedAt: nowIso
    };
    leadsMap.set(record.id, record);
    saveLeadsToFile();

    // Aguarda 5 segundos antes de enviar a primeira mensagem (sem travar outros fluxos)
    setTimeout(() => {
      void (async () => {
        try {
          const latestLead = leadsMap.get(record.id);
          if (!latestLead || latestLead.stage !== 'lead-1' || latestLead.lastOutgoingAt) return;
          if (isAutomationPausedForContact(event.phoneDigits, event.jid)) return;

          const latestClients = await getAllClientPhoneVariants(true);
          if (isKnownClientPhone(event.phoneDigits, latestClients)) {
            latestLead.stage = 'converted';
            latestLead.updatedAt = new Date().toISOString();
            leadsMap.set(latestLead.id, latestLead);
            saveLeadsToFile();
            return;
          }

          const welcomeRes = await replyToGroupMessage(event.jid, LEAD_WELCOME_MESSAGE);
          if (!welcomeRes.success && /^\d{10,15}$/.test(record.phoneNumber)) {
            await sendWhatsAppTextMessage(record.phoneNumber, LEAD_WELCOME_MESSAGE);
          }

          await applyChatLabelByName(event.jid, 'lead-1');
          console.log(`[Leads] 🆕 Novo lead detectado: ${record.name} (${record.phoneNumber}) → boas-vindas enviada após 5s e etiqueta "lead-1" aplicada.`);
        } catch (err: any) {
          console.warn('[Leads] Erro ao enviar boas-vindas após 5s:', err?.message || err);
        }
      })();
    }, 5000).unref?.();
    return;
  }

  existingLead.lastIncomingAt = nowIso;
  if (event.pushName && (!existingLead.name || existingLead.name === 'Lead WhatsApp' || /^\d+$/.test(existingLead.name))) {
    existingLead.name = event.pushName;
  }
  if (event.phoneDigits && (!existingLead.phoneNumber || existingLead.phoneNumber.includes('@lid'))) {
    existingLead.phoneNumber = event.phoneDigits;
  }
  if (event.text) {
    existingLead.lastMessageText = event.text.slice(0, 160);
  }
  existingLead.updatedAt = nowIso;
  leadsMap.set(existingLead.id, existingLead);
  saveLeadsToFile();
}

export function initWhatsAppLeadListener() {
  loadLeadsFromFile();
  void syncLeadsFromSupabase();
  registerIncomingMessageHandler(handleIncomingWhatsAppEvent);
}

function syncLabeledLeadsFromWhatsApp(): boolean {
  let added = false;
  const nowIso = new Date().toISOString();
  const pairs: Array<{ label: string; stage: 'lead-1' | 'lead-2' }> = [
    { label: 'lead-1', stage: 'lead-1' },
    { label: 'lead-2', stage: 'lead-2' }
  ];
  for (const { label, stage } of pairs) {
    for (const jid of getJidsWithChatLabel(label)) {
      if (!jid || jid.endsWith('@g.us')) continue;
      const phoneDigits = jid.split('@')[0].split(':')[0].replace(/\D/g, '');
      if (phoneDigits.length < 8) continue;
      if (findLeadByEvent(phoneDigits, jid)) continue;
      const leadId = normalizeLeadPhone(phoneDigits, jid);
      leadsMap.set(leadId, {
        id: leadId,
        phoneNumber: phoneDigits,
        jid,
        name: phoneDigits,
        stage,
        firstMessageAt: nowIso,
        lastIncomingAt: nowIso,
        lastOutgoingAt: null,
        lastMessageText: '',
        step1DueAt: nowIso,
        step1SentAt: stage === 'lead-2' ? nowIso : null,
        step2DueAt: stage === 'lead-2' ? nowIso : null,
        step2SentAt: null,
        deleteDueAt: null,
        chatDeletedAt: null,
        repliedAfterFollowup: false,
        updatedAt: nowIso
      });
      added = true;
    }
  }
  return added;
}

export async function runLeadAutomationCycle(options?: { force?: boolean }): Promise<{
  checked: number;
  step1Sent: number;
  step2Sent: number;
  deleted: number;
  converted: number;
}> {
  loadLeadsFromFile();
  await syncLeadsFromSupabase();
  if (syncLabeledLeadsFromWhatsApp()) saveLeadsToFile();
  if (!options?.force) {
    const brasiliaHour = new Date(Date.now() - 3 * 60 * 60 * 1000).getUTCHours();
    if (brasiliaHour < 15 || brasiliaHour >= 20) {
      return { checked: 0, step1Sent: 0, step2Sent: 0, deleted: 0, converted: 0 };
    }
  }
  if (leadCycleRunning) {
    return { checked: 0, step1Sent: 0, step2Sent: 0, deleted: 0, converted: 0 };
  }
  if (getWhatsAppStatus().state !== 'connected') {
    return { checked: 0, step1Sent: 0, step2Sent: 0, deleted: 0, converted: 0 };
  }

  leadCycleRunning = true;
  let checked = 0;
  let step1Sent = 0;
  let step2Sent = 0;
  let deleted = 0;
  let converted = 0;

  try {
    const clientVariants = await getAllClientPhoneVariants(true);
    const now = new Date();
    const nowMs = now.getTime();
    let changed = false;

    for (const lead of leadsMap.values()) {
      if (lead.stage === 'converted' || lead.stage === 'chat_deleted') continue;
      checked++;

      if (isKnownClientPhone(lead.phoneNumber, clientVariants)) {
        lead.stage = 'converted';
        lead.updatedAt = now.toISOString();
        converted++;
        changed = true;
        continue;
      }

      if (isAutomationPausedForContact(lead.phoneNumber, lead.jid)) continue;

      if (lead.stage === 'lead-1' && nowMs >= new Date(lead.step1DueAt).getTime()) {
        const target = /^\d{10,15}$/.test(lead.phoneNumber) ? lead.phoneNumber : lead.jid;
        const sendRes = await sendWhatsAppTextMessage(target, LEAD_STEP1_MESSAGE);
        if (sendRes.success) {
          const jid = sendRes.jidUsed || lead.jid;
          await removeChatLabelByName(jid, 'lead-1');
          await applyChatLabelByName(jid, 'lead-2');
          lead.jid = jid;
          lead.stage = 'lead-2';
          lead.step1SentAt = now.toISOString();
          lead.step2DueAt = addBusinessDaysBrasilia(now, 2).toISOString();
          lead.updatedAt = now.toISOString();
          step1Sent++;
          changed = true;
          console.log(`[Leads] 📩 Mensagem 1 (lead-1 → lead-2) enviada para ${lead.name} (${lead.phoneNumber}).`);
        }
      } else if (lead.stage === 'lead-2' && lead.step2DueAt && nowMs >= new Date(lead.step2DueAt).getTime()) {
        const target = /^\d{10,15}$/.test(lead.phoneNumber) ? lead.phoneNumber : lead.jid;
        const sendRes = await sendWhatsAppTextMessage(target, LEAD_STEP2_MESSAGE);
        if (sendRes.success) {
          lead.jid = sendRes.jidUsed || lead.jid;
          lead.stage = 'waiting_delete';
          lead.step2SentAt = now.toISOString();
          lead.deleteDueAt = addCalendarDays(now, 2).toISOString();
          lead.updatedAt = now.toISOString();
          step2Sent++;
          changed = true;
          console.log(`[Leads] 📩 Mensagem 2 (despedida) enviada para ${lead.name} (${lead.phoneNumber}).`);
        }
      } else if (lead.stage === 'waiting_delete' && lead.deleteDueAt && nowMs >= new Date(lead.deleteDueAt).getTime()) {
        const delRes = await deleteWhatsAppChat(lead.phoneNumber, { jid: lead.jid });
        if (delRes.success) {
          lead.stage = 'chat_deleted';
          lead.chatDeletedAt = now.toISOString();
          lead.updatedAt = now.toISOString();
          deleted++;
          changed = true;
          console.log(`[Leads] 🗑️ Conversa de lead apagada após 2 dias sem resposta: ${lead.name} (${lead.phoneNumber}).`);
        }
      }
    }

    if (changed) saveLeadsToFile();
  } finally {
    leadCycleRunning = false;
  }

  return { checked, step1Sent, step2Sent, deleted, converted };
}

export async function getLeadsNotPurchasedList(): Promise<
  Array<WhatsAppLeadRecord & { isProtectedAcompanhar: boolean }>
> {
  loadLeadsFromFile();
  await syncLeadsFromSupabase();
  let changed = syncLabeledLeadsFromWhatsApp();
  const clientVariants = await getAllClientPhoneVariants(true);

  const list: Array<WhatsAppLeadRecord & { isProtectedAcompanhar: boolean }> = [];
  for (const lead of leadsMap.values()) {
    if (lead.stage !== 'converted' && isKnownClientPhone(lead.phoneNumber, clientVariants)) {
      lead.stage = 'converted';
      lead.updatedAt = new Date().toISOString();
      changed = true;
    }

    const isProtectedAcompanhar = isAutomationPausedForContact(lead.phoneNumber, lead.jid);

    list.push({
      ...lead,
      isProtectedAcompanhar
    });
  }

  if (changed) saveLeadsToFile();

  return list.sort((a, b) => new Date(b.lastIncomingAt).getTime() - new Date(a.lastIncomingAt).getTime());
}

/**
 * Remove um lead do registro (persistido em artifacts/whatsapp-leads.json na máquina do motor).
 * Aceita o id, o jid ou o número (com ou sem máscara). Retorna true se removeu algo.
 */
export function deleteLeadById(leadId: string): boolean {
  loadLeadsFromFile();
  const rawId = String(leadId || '').trim();
  if (!rawId) return false;

  let target = leadsMap.get(rawId) || null;
  if (!target) {
    const digits = rawId.replace(/\D/g, '');
    for (const lead of leadsMap.values()) {
      if (
        lead.id === rawId ||
        lead.jid === rawId ||
        lead.phoneNumber === rawId ||
        (digits.length > 0 && lead.phoneNumber.replace(/\D/g, '') === digits)
      ) {
        target = lead;
        break;
      }
    }
  }

  if (!target) return false;
  leadsMap.delete(target.id);
  saveLeadsToFile();
  if (target.jid) {
    void removeChatLabelByName(target.jid, 'lead-1');
    void removeChatLabelByName(target.jid, 'lead-2');
  }
  return true;
}
