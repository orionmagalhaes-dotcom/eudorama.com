import fs from 'fs';
import path from 'path';
import { getServerSupabase } from './supabaseServer.ts';
import { isAuthorizedAdminPhone, isBlockedAiPhone, mentionsNonMonthlyPlan } from './adminAccess.ts';
import {
  applyChatLabelByName,
  applyMessageLabelByName,
  getChatLabelsForContact,
  getChatTranscript,
  getPhoneDigitsVariants,
  hasChatOrMessageLabel,
  isAutomationPausedForContact,
  registerIncomingMessageHandler,
  removeChatLabelByName,
  replyToGroupMessage,
  sendWhatsAppTextMessage,
  type IncomingWhatsAppMessageEvent
} from './whatsappService.ts';
import { getServicePrice } from '../services/pricingConfig.ts';
import { callGeminiWithFallback, getGeminiApiKey } from './geminiClient.ts';
import { markLeadAsConverted } from './whatsappLeadManager.ts';
import { notifyAdminPaymentSplit, notifyAdminPromoPaymentPending } from './whatsappAdminSelfAi.ts';

const supabase = getServerSupabase();

const PAID_LABEL_BY_APP: Record<string, string> = {
  viki: 'Pago viki',
  iqiyi: 'Pago IQIYI',
  kocowa: 'Pago Kocowa',
  dramabox: 'Pago Dramabox',
  wetv: 'Pago WeTV',
  youku: 'Pago Youku'
};

const TIER_16_18_APPS = new Set(['kocowa', 'wetv', 'youku', 'dramabox']);

const CATALOG_16_18_OPTIONS: Array<{ serviceName: string; canonicalKey: string }> = [
  { serviceName: 'WeTV', canonicalKey: 'wetv' },
  { serviceName: 'Kocowa+', canonicalKey: 'kocowa' },
  { serviceName: 'DramaBox', canonicalKey: 'dramabox' },
  { serviceName: 'Youku', canonicalKey: 'youku' }
];

const ALL_STANDARD_APPS: Array<{ serviceName: string; canonicalKey: string; price: number }> = [
  { serviceName: 'Viki Pass', canonicalKey: 'viki', price: 24.9 },
  { serviceName: 'IQIYI', canonicalKey: 'iqiyi', price: 19.9 },
  { serviceName: 'WeTV', canonicalKey: 'wetv', price: 16.9 },
  { serviceName: 'Kocowa+', canonicalKey: 'kocowa', price: 16.9 },
  { serviceName: 'DramaBox', canonicalKey: 'dramabox', price: 16.9 },
  { serviceName: 'Youku', canonicalKey: 'youku', price: 16.9 }
];

type RecentChatMessage = {
  fromMe: boolean;
  text: string;
  ts: number;
};

const recentChatContext = new Map<string, RecentChatMessage[]>();
const CHAT_CONTEXT_MAX_MSGS = 15;
const CHAT_CONTEXT_TTL_MS = 24 * 60 * 60 * 1000;

function recordChatContextMessage(phoneDigits: string, fromMe: boolean, text: string, ts: number) {
  const clean = String(text || '').trim();
  if (!phoneDigits || !clean) return;
  const list = (recentChatContext.get(phoneDigits) || []).filter((m) => Date.now() - m.ts < CHAT_CONTEXT_TTL_MS);
  list.push({ fromMe, text: clean.slice(0, 400), ts: ts || Date.now() });
  recentChatContext.set(phoneDigits, list.slice(-CHAT_CONTEXT_MAX_MSGS));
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
  if (!clean || /^\+?\d[\d\s-]+$/.test(clean)) return 'Cliente WhatsApp';
  return clean
    .split(' ')
    .slice(0, 4)
    .map((w) => (w.length > 2 ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase()))
    .join(' ');
}

type ClientSubItem = {
  index: number;
  serviceName: string;
  canonicalKey: string;
  startDate: string;
  duration: number;
  expiryDate: Date;
  daysRemaining: number;
  expectedPrice: number;
  isNewAddition?: boolean;
};

type PendingPaymentSelection = {
  clientId: string;
  isNewClient?: boolean;
  newClientName?: string;
  jid: string;
  phoneDigits: string;
  amount: number;
  recipientName?: string | null;
  paidToWrongRecipient?: boolean;
  receiptMessageId?: string;
  options: ClientSubItem[];
  createdAtMs: number;
};

type RenewedSubWithCred = ClientSubItem & {
  email?: string;
  password?: string;
};

const pendingPaymentSelections = new Map<string, PendingPaymentSelection>();
const processedReceiptKeys = new Set<string>();

const PENDING_PROMO_FILE = path.resolve(process.cwd(), 'artifacts', 'pending-promo-approvals.json');

export type PendingPromoApproval = {
  id: number;
  clientId: string | null;
  isNewClient: boolean;
  clientName: string;
  phoneDigits: string;
  formattedPhone: string;
  jid: string;
  amount: number;
  recipientName: string | null;
  paidToWrongRecipient: boolean;
  receiptMessageId?: string;
  promoLabels: string[];
  reason: string;
  existingSubs: Array<{
    serviceName: string;
    canonicalKey: string;
    expiryBr: string;
    daysRemaining: number;
  }>;
  createdAt: string;
  status: 'pending' | 'completed';
};

let pendingPromoStore: { nextId: number; items: PendingPromoApproval[] } | null = null;

function loadPendingPromoStore(): { nextId: number; items: PendingPromoApproval[] } {
  if (pendingPromoStore) return pendingPromoStore;
  try {
    if (fs.existsSync(PENDING_PROMO_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(PENDING_PROMO_FILE, 'utf-8'));
      if (parsed && Array.isArray(parsed.items)) {
        pendingPromoStore = {
          nextId: Number(parsed.nextId) || (parsed.items.reduce((m: number, x: any) => Math.max(m, Number(x?.id) || 0), 0) + 1),
          items: parsed.items
        };
        return pendingPromoStore;
      }
    }
  } catch { }
  pendingPromoStore = { nextId: 1, items: [] };
  return pendingPromoStore;
}

function savePendingPromoStore() {
  if (!pendingPromoStore) return;
  try {
    const dir = path.dirname(PENDING_PROMO_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // Mantém histórico recente (até 100 itens)
    pendingPromoStore.items = pendingPromoStore.items.slice(-100);
    const tmp = `${PENDING_PROMO_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(pendingPromoStore, null, 2), 'utf-8');
    fs.renameSync(tmp, PENDING_PROMO_FILE);
  } catch { }
}

function normalizePromoLabelToken(label: string): string {
  return String(label || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export function isPromoLabelName(label: string): boolean {
  const norm = normalizePromoLabelToken(label);
  if (!norm) return false;
  return (
    norm === 'promocao' ||
    norm === 'promocao cliente' ||
    norm === 'promo cliente' ||
    norm === 'promo' ||
    norm.startsWith('promocao ')
  );
}

export function shouldBlockAutoRenewalForPromo(params: {
  labels: string[];
  gameProgress?: Record<string, any> | null;
}): { required: boolean; matchedLabels: string[]; reason: string } {
  const matchedLabels = Array.from(
    new Set((params.labels || []).filter((lbl) => isPromoLabelName(lbl)))
  );
  if (matchedLabels.length > 0) {
    return {
      required: true,
      matchedLabels,
      reason: `Etiqueta(s) de promoção no WhatsApp: ${matchedLabels.join(', ')}`
    };
  }

  const gp = params.gameProgress || {};
  if (
    gp._promo_manual_approval_locked ||
    gp._promo_3m_plan ||
    gp._reactivation_plan?.startedAt ||
    gp._reactivation_campaign_sent_at ||
    gp._reactivation_step2_sent_at ||
    gp._reactivation_step3_sent_at ||
    gp._client_promo_plan?.sentAt ||
    gp._client_promo_sent_at
  ) {
    return {
      required: true,
      matchedLabels: [],
      reason: 'Cliente vinculada a campanha/etiqueta de promoção (bloqueio permanente de renovação automática)'
    };
  }

  return { required: false, matchedLabels: [], reason: '' };
}

export function hasPromoManualApprovalRequirement(
  client: any | null,
  phoneDigits: string,
  jid?: string
): { required: boolean; matchedLabels: string[]; reason: string } {
  const labelCandidates = new Set<string>();
  for (const ref of [jid, phoneDigits, client?.phone_number]) {
    if (!ref) continue;
    for (const lbl of getChatLabelsForContact(String(ref))) {
      labelCandidates.add(lbl);
    }
    for (const checkName of ['Promoção', 'Promoção Cliente', 'promo cliente', 'promocao']) {
      if (hasChatOrMessageLabel(String(ref), checkName)) {
        labelCandidates.add(checkName);
      }
    }
  }
  return shouldBlockAutoRenewalForPromo({
    labels: Array.from(labelCandidates),
    gameProgress: client?.game_progress || null
  });
}

export function getPendingPromoApprovals(): PendingPromoApproval[] {
  const store = loadPendingPromoStore();
  const cutoffMs = Date.now() - 14 * 24 * 60 * 60 * 1000;
  return store.items.filter(
    (item) => item.status === 'pending' && new Date(item.createdAt).getTime() >= cutoffMs
  );
}

function getPendingKeys(phoneDigits: string, jid?: string, clientId?: string): string[] {
  const keys = new Set<string>();
  if (jid) keys.add(jid);
  if (phoneDigits) {
    keys.add(phoneDigits);
    getPhoneDigitsVariants(phoneDigits).forEach((v) => keys.add(v));
  }
  if (clientId) keys.add(clientId);
  return Array.from(keys);
}

function setPendingSelection(entry: PendingPaymentSelection, clientId?: string) {
  for (const k of getPendingKeys(entry.phoneDigits, entry.jid, clientId || entry.clientId)) {
    pendingPaymentSelections.set(k, entry);
  }
}

function findPendingSelection(phoneDigits: string, jid?: string, clientId?: string): PendingPaymentSelection | undefined {
  for (const k of getPendingKeys(phoneDigits, jid, clientId)) {
    const found = pendingPaymentSelections.get(k);
    if (found) return found;
  }
  return undefined;
}

function clearPendingSelection(phoneDigits: string, jid?: string, clientId?: string) {
  for (const k of getPendingKeys(phoneDigits, jid, clientId)) {
    pendingPaymentSelections.delete(k);
  }
}

export function hasPendingPaymentSelection(phoneDigits: string, jid?: string): boolean {
  const pending = findPendingSelection(phoneDigits, jid);
  if (!pending) return false;
  if (Date.now() - pending.createdAtMs > 30 * 60 * 1000) {
    clearPendingSelection(pending.phoneDigits, pending.jid, pending.clientId);
    return false;
  }
  return true;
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

async function findClientByPhone(phoneDigits: string): Promise<any | null> {
  if (!phoneDigits || phoneDigits.length < 10) return null;
  const variants = new Set(getPhoneDigitsVariants(phoneDigits));
  const { data, error } = await supabase
    .from('clients')
    .select('id,client_name,phone_number,subscriptions,duration_months,deleted,game_progress,manual_credentials')
    .order('deleted', { ascending: true });
  if (error || !Array.isArray(data)) return null;

  return (
    data.find((row: any) => {
      const p = String(row.phone_number || '').trim();
      if (!p) return false;
      return getPhoneDigitsVariants(p).some((v) => variants.has(v));
    }) || null
  );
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

function parseClientSubscriptions(client: any): ClientSubItem[] {
  const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  return subs.map((sub, index) => {
    const parts = sub.split('|');
    const serviceName = (parts[0] || '').trim();
    const startDate = parts[1] || new Date().toISOString();
    const duration = parseInt(parts[3] || String(client.duration_months || 1)) || 1;
    const expiryDate = calculateExpiry(startDate, duration);
    const daysRemaining = getDaysRemaining(expiryDate);
    const canonicalKey = getCanonicalServiceKey(serviceName);
    const expectedPrice = getServicePrice(serviceName, 1);
    return {
      index,
      serviceName,
      canonicalKey,
      startDate,
      duration,
      expiryDate,
      daysRemaining,
      expectedPrice
    };
  });
}

async function callGeminiJson(parts: any[]): Promise<any | null> {
  const res = await callGeminiWithFallback({
    feature: 'privado_pix',
    parts,
    temperature: 0.1,
    maxOutputTokens: 800,
    jsonMode: true
  });
  return res.ok ? res.json ?? null : null;
}

async function replyPrivate(event: IncomingWhatsAppMessageEvent, text: string) {
  if (event.rawMessage) {
    const r = await replyToGroupMessage(event.jid, text, event.rawMessage);
    if (r.success) return;
  }
  if (event.phoneDigits) {
    await sendWhatsAppTextMessage(event.phoneDigits, text);
  }
}

function formatExpiryShort(date: Date): string {
  return date.toLocaleDateString('pt-BR');
}

async function renewClientSubscriptions(
  client: any,
  itemsToRenew: ClientSubItem[],
  receiptMessageId?: string,
  jid?: string
): Promise<RenewedSubWithCred[]> {
  const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  const progress = { ...(client.game_progress || {}) };
  const entries = progress._charge_whatsapp_entries && typeof progress._charge_whatsapp_entries === 'object'
    ? { ...progress._charge_whatsapp_entries }
    : {};
  const nextManual: Record<string, string> = { ...(client.manual_credentials || {}) };

  const { data: credsData } = await supabase
    .from('credentials')
    .select('id,service,email,password,published_at,is_visible')
    .eq('is_visible', true);
  const allCreds = (credsData || []).filter((c: any) => !String(c.email || '').toLowerCase().includes('demo'));

  const { data: allClientsData } = await supabase
    .from('clients')
    .select('id,deleted,manual_credentials,subscriptions,duration_months')
    .eq('deleted', false);
  const activeClients = Array.isArray(allClientsData) ? allClientsData : [];

  const now = new Date();
  const renewedItems: RenewedSubWithCred[] = [];

  for (const item of itemsToRenew) {
    let serviceName = item.serviceName;
    let months = item.duration || 1;
    let newExpiry: Date;

    if (item.isNewAddition || item.index < 0 || !subs[item.index]) {
      const nowIso = now.toISOString();
      subs.push(`${serviceName}|${nowIso}|0|${months}||${nowIso}`);
      newExpiry = calculateExpiry(nowIso, months);
    } else {
      const parts = subs[item.index].split('|');
      serviceName = parts[0];
      months = item.duration || parseInt(parts[3] || '1') || 1;
      const currentExpiry = calculateExpiry(parts[1], months);
      const daysSinceExpiry = -getDaysRemaining(currentExpiry);

      // Se venceu há mais de 15 dias, renova a partir de hoje; caso contrário, mantém o ciclo somando 30 dias * duração
      const nextStart = daysSinceExpiry > 15 ? now : currentExpiry;
      const nextIso = nextStart.toISOString();
      const paidNowIso = now.toISOString();
      subs[item.index] = `${serviceName}|${nextIso}|0|${months}||${paidNowIso}`;
      newExpiry = calculateExpiry(nextIso, months);
    }

    // Resolve ou atribui a credencial com menos clientes ativos
    const serviceCreds = allCreds.filter((c: any) => getCanonicalServiceKey(c.service) === item.canonicalKey);
    const existingCredId = getAssignedCredId(nextManual, serviceName);
    let chosenCred = existingCredId ? serviceCreds.find((c: any) => c.id === existingCredId) : null;

    if (!chosenCred && serviceCreds.length > 0) {
      const counts = new Map<string, number>();
      serviceCreds.forEach((c: any) => counts.set(c.id, 0));
      for (const cRow of activeClients) {
        const cid = getAssignedCredId(cRow.manual_credentials, serviceName);
        if (cid && counts.has(cid)) {
          counts.set(cid, (counts.get(cid) || 0) + 1);
        }
      }
      let minCount = Infinity;
      serviceCreds.forEach((c: any) => {
        const cnt = counts.get(c.id) || 0;
        if (cnt < minCount) minCount = cnt;
      });
      const leastCreds = serviceCreds.filter((c: any) => (counts.get(c.id) || 0) === minCount);
      chosenCred = leastCreds[Math.floor(Math.random() * leastCreds.length)];
      if (chosenCred) {
        nextManual[item.canonicalKey] = chosenCred.id;
        nextManual[serviceName] = chosenCred.id;
      }
    }

    renewedItems.push({
      ...item,
      expiryDate: newExpiry,
      email: chosenCred?.email,
      password: chosenCred?.password
    });

    delete entries[item.canonicalKey];
    delete entries[serviceName.toLowerCase()];
  }

  progress._charge_whatsapp_entries = entries;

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
    throw new Error(error.message || 'Erro ao atualizar assinatura no Supabase');
  }

  // Aplicar etiquetas de pagamento (ex.: 'Pago viki', 'Pago IQIYI', 'Pago Kocowa', etc.)
  const targetJid = jid || `${client.phone_number}@s.whatsapp.net`;
  markLeadAsConverted(String(client.phone_number || '').replace(/\D/g, ''), targetJid);
  for (const item of renewedItems) {
    const labelName = PAID_LABEL_BY_APP[item.canonicalKey] || `Pago ${item.serviceName}`;
    await applyChatLabelByName(targetJid, labelName);
    if (receiptMessageId) {
      await applyMessageLabelByName(targetJid, receiptMessageId, labelName);
    }
  }

  // Verifica se ainda restou algum app vencido ou a <= 5 dias de vencer; se não, remove etiqueta Cobrança/Cobranças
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
    const days = getDaysRemaining(exp);
    return days <= 5;
  });

  if (!hasUnpaidDueOrSoon) {
    const phoneRef = client.phone_number || targetJid;
    if (hasChatOrMessageLabel(targetJid, 'Cobrança') || hasChatOrMessageLabel(phoneRef, 'Cobrança')) {
      await removeChatLabelByName(targetJid, 'Cobrança');
    }
    if (hasChatOrMessageLabel(targetJid, 'Cobranças') || hasChatOrMessageLabel(phoneRef, 'Cobranças')) {
      await removeChatLabelByName(targetJid, 'Cobranças');
    }
  }

  return renewedItems;
}

function buildWrongRecipientNotice(paidToWrongRecipient?: boolean, recipientName?: string | null): string {
  if (!paidToWrongRecipient) return '';
  const who = recipientName ? ` (*${recipientName}*)` : '';
  return `\n\n📌 *Aviso importante:* Identificamos que este pagamento caiu em outro nome${who}. Sua conta será renovada normalmente desta vez, mas pedimos com carinho que nos *próximos pagamentos* utilize a nossa chave Pix oficial: *CPF 02446198325* no nome de *Orion Saimon Magalhães*! 💜`;
}

function buildFriendlyThankYou(
  client: any,
  renewedItems: RenewedSubWithCred[],
  amount: number,
  paidToWrongRecipient?: boolean,
  recipientName?: string | null,
  includeUpsell: boolean = true
): string {
  const firstName = String(client.client_name || 'Dorameira').trim().split(' ')[0];
  const amountFmt = `R$ ${amount.toFixed(2).replace('.', ',')}`;
  const lines = renewedItems.map((item) => {
    const credInfo =
      item.email && item.password
        ? `\n   📧 Login: \`${item.email}\`\n   🔑 Senha: \`${item.password}\``
        : '';
    return `✅ *${item.serviceName}* — novo vencimento: *${formatExpiryShort(item.expiryDate)}*${credInfo}`;
  });

  const ownedKeys = new Set<string>([
    ...parseClientSubscriptions(client).map((s) => s.canonicalKey),
    ...renewedItems.map((r) => r.canonicalKey)
  ]);
  const missingApps = includeUpsell ? ALL_STANDARD_APPS.filter((a) => !ownedKeys.has(a.canonicalKey)) : [];
  const subtleUpsell =
    missingApps.length > 0
      ? `\n\n✨ _Caso algum dia tenha interesse em conhecer outros apps que ainda não estão na sua conta (sem compromisso):_\n${missingApps
          .map((a) => `• ${a.serviceName} — R$ ${getServicePrice(a.serviceName, 1).toFixed(2).replace('.', ',')}/mês`)
          .join('\n')}`
      : '';
  const wrongRecipientNotice = buildWrongRecipientNotice(paidToWrongRecipient, recipientName);

  return `Pagamento de *${amountFmt}* confirmado com sucesso, ${firstName}! 🎉💜\n\nSua conta já foi atualizada e aqui estão seus dados de acesso:\n\n${lines.join('\n\n')}${wrongRecipientNotice}\n\nMuito obrigado pela confiança e preferência de sempre! Qualquer coisa é só me chamar por aqui. Bom dorama! 🌸🍿✨${subtleUpsell}`;
}

function isPromotionalPayment(client: any, renewedItems: RenewedSubWithCred[], amount: number): boolean {
  const gp = client?.game_progress || {};
  if (gp._promo_3m_plan) return true;
  const expectedSum = renewedItems.reduce((acc, r) => acc + (r.expectedPrice || 0), 0);
  if (expectedSum > 0 && amount < expectedSum - 2.0) return true;
  return false;
}

async function finalizePaymentReplyAndNotify(
  event: IncomingWhatsAppMessageEvent,
  client: any,
  renewedItems: RenewedSubWithCred[],
  amount: number,
  isNewClient: boolean,
  recipientName?: string | null,
  paidToWrongRecipient?: boolean
) {
  const isPromotional = isPromotionalPayment(client, renewedItems, amount);

  await replyPrivate(event, buildFriendlyThankYou(client, renewedItems, amount, paidToWrongRecipient, recipientName));

  const recipientLabel = recipientName
    ? /orion/i.test(recipientName) && !/iohanna/i.test(recipientName)
      ? 'Orion Saimon'
      : recipientName
    : paidToWrongRecipient
      ? 'Outro recebedor (não Orion)'
      : null;

  try {
    const appList = renewedItems.map((r) => r.serviceName).join(', ');
    await supabase.from('history_logs').insert({
      action: isNewClient ? 'Assinatura Adicionada' : 'Assinatura Renovada',
      details: `${client.client_name || 'Cliente'} (${client.phone_number || event.phoneDigits}) - Apps: ${appList} - Valor: R$ ${amount.toFixed(2).replace('.', ',')}${recipientLabel ? ` - Recebedor: ${recipientLabel}` : ''}`
    });
  } catch { }

  void notifyAdminPaymentSplit({
    clientName: client.client_name || 'Dorameira',
    phoneNumber: client.phone_number || event.phoneDigits,
    amount,
    isNewClient,
    isPromotional,
    recipientName: recipientLabel,
    items: renewedItems
  });
}

function findMatchingSubsets(items: ClientSubItem[], targetAmount: number, tolerance = 2.0): ClientSubItem[][] {
  const matches: Array<{ subset: ClientSubItem[]; diff: number; proximityScore: number }> = [];
  const n = items.length;
  if (n === 0 || n > 12) return [];

  for (let mask = 1; mask < 1 << n; mask++) {
    const subset: ClientSubItem[] = [];
    let sum = 0;
    for (let i = 0; i < n; i++) {
      if (mask & (1 << i)) {
        subset.push(items[i]);
        sum += items[i].expectedPrice;
      }
    }
    const diff = Math.abs(sum - targetAmount);
    if (subset.length >= 2 && diff <= tolerance) {
      // Menor daysRemaining = mais próximo do vencimento ou já vencido
      const avgDays = subset.reduce((acc, s) => acc + s.daysRemaining, 0) / subset.length;
      matches.push({ subset, diff, proximityScore: avgDays });
    }
  }

  matches.sort((a, b) => {
    if (Math.abs(a.diff - b.diff) > 0.05) return a.diff - b.diff;
    return a.proximityScore - b.proximityScore;
  });

  return matches.map((m) => m.subset);
}

async function createNewClientRecord(phoneDigits: string, clientName: string): Promise<any> {
  const formattedPhone = formatBrazilianPhone(phoneDigits);
  const displayName = formatClientDisplayName(clientName);
  const { data, error } = await supabase
    .from('clients')
    .insert({
      client_name: displayName,
      phone_number: formattedPhone,
      subscriptions: [],
      duration_months: 1,
      deleted: false,
      manual_credentials: {},
      game_progress: {}
    })
    .select('id,client_name,phone_number,subscriptions,duration_months,deleted,game_progress,manual_credentials')
    .single();

  if (error || !data) {
    throw new Error(error?.message || 'Erro ao criar novo cliente no Supabase');
  }
  console.log(`[Pagamento IA] 🆕 Novo cliente criado: ${data.client_name} (${data.phone_number})`);
  return data;
}

async function inferAppsFromConversationContext(
  phoneDigits: string,
  amount: number,
  caption?: string
): Promise<Array<{ serviceName: string; canonicalKey: string; price: number }>> {
  const storedMsgs = getChatTranscript(phoneDigits).slice(-12);
  const storedTranscript = storedMsgs
    .map((m) => `${m.fromMe ? 'Atendente' : 'Cliente'}: ${[m.mediaLabel, m.text, m.aiSummary ? `[${m.aiSummary}]` : ''].filter(Boolean).join(' ').slice(0, 240)}`)
    .join('\n');
  const history = (recentChatContext.get(phoneDigits) || []).slice(-8);
  const memTranscript = history
    .map((m) => `${m.fromMe ? 'Atendente' : 'Cliente'}: ${String(m.text || '').slice(0, 180)}`)
    .join('\n');
  const transcript = storedTranscript || memTranscript;
  const fullContext = [transcript, caption ? `Legenda: ${caption.slice(0, 180)}` : '']
    .filter(Boolean)
    .join('\n')
    .trim();

  if (!fullContext) return [];

  const prompt = `Cliente nova enviou PIX de R$ ${amount.toFixed(2)}.
Catálogo mensal: viki=24.90, iqiyi=19.90, wetv=16.90, kocowa=16.90, dramabox=16.90, youku=16.90.
Conversa:
${fullContext}
Identifique os apps escolhidos cuja soma bata com R$ ${amount.toFixed(2)} (±2.00). Se incerto, retorne [].
JSON: {"apps": Array<"viki"|"iqiyi"|"wetv"|"kocowa"|"dramabox"|"youku">}`;

  const parsed = await callGeminiJson([{ text: prompt }]);
  const keys: string[] = Array.isArray(parsed?.apps) ? parsed.apps : [];
  const chosen: Array<{ serviceName: string; canonicalKey: string; price: number }> = [];
  const seen = new Set<string>();

  for (const k of keys) {
    const app = ALL_STANDARD_APPS.find((a) => a.canonicalKey === String(k).toLowerCase());
    if (app && !seen.has(app.canonicalKey)) {
      seen.add(app.canonicalKey);
      chosen.push(app);
    }
  }

  if (chosen.length === 0) return [];
  const sum = chosen.reduce((acc, a) => acc + a.price, 0);
  if (Math.abs(sum - amount) > 2.0) return [];
  return chosen;
}

async function handlePendingDisambiguationReply(
  event: IncomingWhatsAppMessageEvent,
  client: any | null
): Promise<boolean> {
  const pending = findPendingSelection(event.phoneDigits, event.jid, client?.id);
  if (!pending) return false;

  const storedMsgs = getChatTranscript(event.jid || event.phoneDigits);
  const humanSpokeAfterPending = storedMsgs.some(
    (m) =>
      m.fromMe &&
      m.timestampMs > pending.createdAtMs + 2500 &&
      (Boolean(m.mediaLabel && /áudio/i.test(m.mediaLabel)) || !/🌸|🍿|comprovante|Qual aplicativo você deseja|gostaria de comprar ou renovar/i.test(m.text || ''))
  );

  if (Date.now() - pending.createdAtMs > 30 * 60 * 1000 || humanSpokeAfterPending) {
    clearPendingSelection(event.phoneDigits, event.jid, client?.id || pending.clientId);
    return false;
  }

  if (!event.text) return false;

  const recentContext = storedMsgs
    .slice(-8)
    .map((m) => `${m.fromMe ? 'EuDorama' : 'Cliente'}: ${[m.mediaLabel, m.text, m.aiSummary ? `[${m.aiSummary}]` : ''].filter(Boolean).join(' ').slice(0, 220)}`)
    .join('\n');

  const optionsText = pending.options
    .map((o, idx) => `${idx + 1} - ${o.serviceName}${o.isNewAddition ? '' : ` (vence ${formatExpiryShort(o.expiryDate)})`}`)
    .join('\n');

  const prompt = `Contexto recente da conversa:\n${recentContext}\n\nPerguntamos anteriormente qual(is) aplicativo(s) a cliente deseja ativar/renovar com o comprovante enviado.
Opções disponíveis:
${optionsText}

Nova mensagem da cliente: "${event.text}"

Identifique os números das opções (1-based) SOMENTE se a cliente estiver genuinamente respondendo qual app quer ativar com aquele comprovante. Se a mensagem for sobre outro assunto, dúvida técnica, agradecimento ou conversa com o atendente, retorne "matched": false!
Responda APENAS JSON válido: {"matched": boolean, "selectedNumbers": number[]}`;

  const parsed = await callGeminiJson([{ text: prompt }]);
  if (!parsed?.matched || !Array.isArray(parsed.selectedNumbers) || parsed.selectedNumbers.length === 0) {
    return false;
  }

  const chosen = parsed.selectedNumbers
    .map((num: number) => pending.options[Number(num) - 1])
    .filter(Boolean);

  if (chosen.length === 0) return false;

  clearPendingSelection(event.phoneDigits, event.jid, client?.id || pending.clientId);

  let targetClient = client;
  if (!targetClient && pending.isNewClient) {
    targetClient = await createNewClientRecord(pending.phoneDigits, pending.newClientName || event.pushName || 'Cliente WhatsApp');
    await removeChatLabelByName(event.jid, 'lead-1');
    await removeChatLabelByName(event.jid, 'lead-2');
  }
  if (!targetClient) return false;

  const renewed = await renewClientSubscriptions(targetClient, chosen, pending.receiptMessageId, event.jid);
  await finalizePaymentReplyAndNotify(
    event,
    targetClient,
    renewed,
    pending.amount,
    Boolean(pending.isNewClient),
    pending.recipientName,
    pending.paidToWrongRecipient
  );
  console.log(`[Pagamento IA] ✅ Ativado/renovado após confirmação de ${targetClient.client_name}: ${renewed.map((r) => r.serviceName).join(', ')}`);
  return true;
}

async function handleReceiptMedia(event: IncomingWhatsAppMessageEvent, client: any | null): Promise<boolean> {
  const hasImage = Boolean(event.imageBase64);
  const hasPdf = Boolean(event.documentBase64);
  if ((!hasImage && !hasPdf) || event.mediaHandled) return false;

  const captionLower = String(event.text || '').toLowerCase();
  if (
    hasImage &&
    captionLower &&
    /\b(tv|c[oó]digo|conectar|viki|iqiyi|samsung|lg|tela)\b/i.test(captionLower) &&
    !/\b(pix|comprovante|paguei|pago|transfer[eê]ncia|recibo|pagamento|r\$)\b/i.test(captionLower)
  ) {
    return false;
  }

  const mediaKey = `${event.jid}:${event.rawMessage?.key?.id || event.timestampMs}`;
  if (processedReceiptKeys.has(mediaKey)) return true;

  const prompt = `Analise este arquivo (imagem/print ou PDF) enviado no WhatsApp.
1. "isValidReceipt": true se for um comprovante de pagamento/PIX/transferência concluído/efetivado (mesmo que o recebedor seja outra pessoa, incluindo Iohanna).
2. "recipientName": nome completo de quem RECEBEU o valor (recebedor/favorecido/destinatário) exatamente como consta no comprovante, ou null se não aparecer.
3. "recipientCpf": CPF/CNPJ ou chave do recebedor visível no comprovante, se houver, ou null.
4. "isOrionRecipient": true SOMENTE se o recebedor/favorecido for claramente "Orion Saimon Magalhães" / "Orion Saimon Magalhães Costa" ou chave/CPF 02446198325. false se for outra pessoa (ex: Iohanna ou terceiros).
5. "amount": valor numérico pago em reais (ex: 24.90).
6. "payerName": nome do pagador/remetente, se visível.
JSON: {"isValidReceipt": boolean, "recipientName": string|null, "recipientCpf": string|null, "isOrionRecipient": boolean, "payerName": string|null, "amount": number|null}`;

  const mediaPart = hasPdf
    ? { inline_data: { mime_type: 'application/pdf', data: event.documentBase64 } }
    : { inline_data: { mime_type: event.imageMimeType || 'image/jpeg', data: event.imageBase64 } };

  const parsed = await callGeminiJson([{ text: prompt }, mediaPart]);
  if (!parsed?.isValidReceipt || typeof parsed?.amount !== 'number' || parsed.amount <= 0) {
    if (hasPdf) {
      console.warn(`[Pagamento IA] ⚠️ PDF não reconhecido como comprovante válido (${event.phoneDigits}): ${JSON.stringify(parsed)}`);
    }
    return false;
  }

  event.mediaHandled = true;
  processedReceiptKeys.add(mediaKey);
  const amount = Number(parsed.amount);
  const recipientName = parsed.recipientName ? String(parsed.recipientName).trim() : null;
  const recipientCpfDigits = String(parsed.recipientCpf || '').replace(/\D/g, '');
  const isOrionRecipient =
    Boolean(parsed.isOrionRecipient) ||
    (/orion/i.test(recipientName || '') && !/iohanna/i.test(recipientName || '')) ||
    recipientCpfDigits.includes('02446198325');
  const paidToWrongRecipient = !isOrionRecipient && (Boolean(recipientName) || parsed.isOrionRecipient === false);
  const receiptMessageId = event.rawMessage?.key?.id || undefined;
  const now = new Date();
  console.log(
    `[Pagamento IA] 🧾 Comprovante (${hasPdf ? 'PDF' : 'IMG'}) | valor=R$${amount} | recebedor="${recipientName || '?'}" | orion=${isOrionRecipient} | wrongRecipient=${paidToWrongRecipient}`
  );

  const makeNewSubItem = (
    serviceName: string,
    canonicalKey: string,
    expectedPrice: number,
    duration: number = 1
  ): ClientSubItem => ({
    index: -1,
    serviceName,
    canonicalKey,
    startDate: now.toISOString(),
    duration,
    expiryDate: calculateExpiry(now.toISOString(), duration),
    daysRemaining: duration * 30,
    expectedPrice,
    isNewAddition: true
  });

  // ═══════════════════════════════════════════════════
  // REGRA OBRIGATÓRIA DE PROMOÇÃO ("promoção" / "promoção cliente"):
  // NUNCA renova automaticamente (independente do valor ou se passaram 2+ meses).
  // Envia mensagem ao Orion informando o pagamento, valor e apps atuais para ele responder
  // o que renovar/acrescentar, e só então atualiza e envia UMA única mensagem à cliente.
  // ═══════════════════════════════════════════════════
  const promoReq = hasPromoManualApprovalRequirement(client, event.phoneDigits, event.jid);
  if (promoReq.required) {
    if (client && !client.game_progress?._promo_manual_approval_locked) {
      try {
        await supabase
          .from('clients')
          .update({
            game_progress: {
              ...(client.game_progress || {}),
              _promo_manual_approval_locked: true,
              _promo_locked_since: now.toISOString()
            }
          })
          .eq('id', client.id);
      } catch { }
    }

    const parsedSubs = client ? parseClientSubscriptions(client) : [];
    const displayName = client
      ? formatClientDisplayName(client.client_name || '')
      : formatClientDisplayName(String(parsed.payerName || event.pushName || 'Cliente WhatsApp'));
    const store = loadPendingPromoStore();
    const approval: PendingPromoApproval = {
      id: store.nextId++,
      clientId: client?.id || null,
      isNewClient: !client,
      clientName: displayName,
      phoneDigits: event.phoneDigits,
      formattedPhone: formatBrazilianPhone(client?.phone_number || event.phoneDigits),
      jid: event.jid,
      amount,
      recipientName,
      paidToWrongRecipient,
      receiptMessageId,
      promoLabels: promoReq.matchedLabels,
      reason: promoReq.reason,
      existingSubs: parsedSubs.map((s) => ({
        serviceName: s.serviceName,
        canonicalKey: s.canonicalKey,
        expiryBr: formatExpiryShort(s.expiryDate),
        daysRemaining: s.daysRemaining
      })),
      createdAt: now.toISOString(),
      status: 'pending'
    };
    store.items.push(approval);
    savePendingPromoStore();

    await notifyAdminPromoPaymentPending(approval);
    console.log(
      `[Pagamento IA] 🏷️⏳ Pagamento R$${amount} de ${displayName} bloqueado para renovação automática (${promoReq.reason}). Aguardando definição do Orion (#${approval.id}).`
    );
    return true;
  }

  // ═══════════════════════════════════════════════════
  // CASO 1: CLIENTE NOVO (ainda não existe em clients)
  // ═══════════════════════════════════════════════════
  if (!client) {
    const newClientName = String(parsed.payerName || event.pushName || 'Cliente WhatsApp').trim();
    const activateNewClientWithItems = async (items: ClientSubItem[]) => {
      const created = await createNewClientRecord(event.phoneDigits, newClientName);
      await removeChatLabelByName(event.jid, 'lead-1');
      await removeChatLabelByName(event.jid, 'lead-2');
      const renewed = await renewClientSubscriptions(created, items, receiptMessageId, event.jid);
      await finalizePaymentReplyAndNotify(event, created, renewed, amount, true, recipientName, paidToWrongRecipient);
      console.log(`[Pagamento IA] 🆕✅ Cliente novo ativado (${created.phone_number}): ${renewed.map((r) => r.serviceName).join(', ')}`);
    };

    // Regra 1: R$ 23,00 a R$ 26,00 -> Viki Pass automático
    if (amount >= 23 && amount <= 26) {
      await activateNewClientWithItems([makeNewSubItem('Viki Pass', 'viki', 24.9)]);
      return true;
    }

    // Regra 2: R$ 19,00 a R$ 21,00 -> iQIYI automático
    if (amount >= 19 && amount <= 21) {
      await activateNewClientWithItems([makeNewSubItem('IQIYI', 'iqiyi', 19.9)]);
      return true;
    }

    // Regra 3: Faixa de R$ 16,90 (R$ 15,50 a R$ 18,99) -> NUNCA ativa automaticamente; sempre pergunta antes
    if (amount >= 15.5 && amount < 19) {
      const candidates = CATALOG_16_18_OPTIONS.map((opt) => makeNewSubItem(opt.serviceName, opt.canonicalKey, 16.9));
      setPendingSelection({
        clientId: event.phoneDigits,
        isNewClient: true,
        newClientName,
        jid: event.jid,
        phoneDigits: event.phoneDigits,
        amount,
        recipientName,
        paidToWrongRecipient,
        receiptMessageId,
        options: candidates,
        createdAtMs: Date.now()
      });
      const optionsMsg = candidates.map((opt, idx) => `*${idx + 1}* - ${opt.serviceName}`).join('\n');
      await replyPrivate(
        event,
        `Recebi seu comprovante de *R$ ${amount.toFixed(2).replace('.', ',')}*! 💜\n\nQual aplicativo você deseja comprar/ativar com esse pagamento?\n\n${optionsMsg}\n\nÉ só me responder o *número* ou o *nome* do aplicativo para eu liberar o seu acesso! 😊`
      );
      console.log(`[Pagamento IA] 🆕❓ Perguntando app de R$ ${amount} para novo contato ${event.phoneDigits}.`);
      return true;
    }

    // Tenta entender combos sem apps de R$ 16,90 pelo contexto (ex: Viki + iQIYI)
    const contextApps = await inferAppsFromConversationContext(event.phoneDigits, amount, event.text);
    if (contextApps.length > 0 && !contextApps.some((a) => TIER_16_18_APPS.has(a.canonicalKey))) {
      await activateNewClientWithItems(
        contextApps.map((a) => makeNewSubItem(a.serviceName, a.canonicalKey, a.price))
      );
      return true;
    }

    // Regra 4 (combo exato sem ambiguidade e sem apps de R$ 16,90: ex. Viki + iQIYI = R$ 44,80 ± 2)
    const allCatalogItems = ALL_STANDARD_APPS
      .filter((a) => !TIER_16_18_APPS.has(a.canonicalKey))
      .map((a) => makeNewSubItem(a.serviceName, a.canonicalKey, a.price));
    const comboMatches = findMatchingSubsets(allCatalogItems, amount, 2.0);
    if (comboMatches.length === 1) {
      await activateNewClientWithItems(comboMatches[0]);
      return true;
    }

    // Valor diferente da regra padrão -> NÃO cria usuário, aplica etiqueta "Atenção"
    await applyChatLabelByName(event.jid, 'Atenção');
    if (receiptMessageId) {
      await applyMessageLabelByName(event.jid, receiptMessageId, 'Atenção');
    }
    await replyPrivate(
      event,
      `Recebi seu comprovante de *R$ ${amount.toFixed(2).replace('.', ',')}*! 🌸 Como esse valor está fora do padrão automático, já encaminhei para conferência e liberação manual rapidinho. Muito obrigado! 💜${buildWrongRecipientNotice(paidToWrongRecipient, recipientName)}`
    );
    console.log(`[Pagamento IA] 🆕⚠️ Novo contato ${event.phoneDigits} com valor fora da regra (R$ ${amount}) → etiqueta "Atenção".`);
    return true;
  }

  // ═══════════════════════════════════════════════════
  // CASO 2: CLIENTE EXISTENTE / EXCLUÍDO
  // ═══════════════════════════════════════════════════
  const subs = parseClientSubscriptions(client);

  // Regra 1: R$ 23,00 a R$ 26,00 -> Viki Pass automático
  if (amount >= 23 && amount <= 26) {
    const vikiSub = subs.find((s) => s.canonicalKey === 'viki') || makeNewSubItem('Viki Pass', 'viki', 24.9);
    const renewed = await renewClientSubscriptions(client, [vikiSub], receiptMessageId, event.jid);
    await finalizePaymentReplyAndNotify(event, client, renewed, amount, false, recipientName, paidToWrongRecipient);
    console.log(`[Pagamento IA] ✅ Viki renovado/adicionado (R$ ${amount}) para ${client.client_name}.`);
    return true;
  }

  // Regra 2: R$ 19,00 a R$ 21,00 -> iQIYI automático
  if (amount >= 19 && amount <= 21) {
    const iqiyiSub = subs.find((s) => s.canonicalKey === 'iqiyi') || makeNewSubItem('IQIYI', 'iqiyi', 19.9);
    const renewed = await renewClientSubscriptions(client, [iqiyiSub], receiptMessageId, event.jid);
    await finalizePaymentReplyAndNotify(event, client, renewed, amount, false, recipientName, paidToWrongRecipient);
    console.log(`[Pagamento IA] ✅ iQIYI renovado/adicionado (R$ ${amount}) para ${client.client_name}.`);
    return true;
  }

  // Regra 3: Aplicativos de R$ 16,90 (R$ 15,50 a R$ 18,99) -> NUNCA renova automaticamente; sempre pergunta qual app comprar ou renovar
  if (amount >= 15.5 && amount < 19) {
    const ownedTierApps = subs
      .filter((s) => TIER_16_18_APPS.has(s.canonicalKey))
      .sort((a, b) => a.daysRemaining - b.daysRemaining);
    const ownedKeys = new Set(ownedTierApps.map((s) => s.canonicalKey));
    const extraTierApps = CATALOG_16_18_OPTIONS
      .filter((opt) => !ownedKeys.has(opt.canonicalKey))
      .map((opt) => makeNewSubItem(opt.serviceName, opt.canonicalKey, 16.9));
    const candidates: ClientSubItem[] = [...ownedTierApps, ...extraTierApps];

    setPendingSelection(
      {
        clientId: client.id,
        jid: event.jid,
        phoneDigits: event.phoneDigits,
        amount,
        recipientName,
        paidToWrongRecipient,
        receiptMessageId,
        options: candidates,
        createdAtMs: Date.now()
      },
      client.id
    );

    const optionsMsg = candidates
      .map((opt, idx) => {
        if (opt.isNewAddition) return `*${idx + 1}* - Comprar ${opt.serviceName}`;
        const statusTxt =
          opt.daysRemaining < 0
            ? `vencido há ${Math.abs(opt.daysRemaining)} dia(s)`
            : opt.daysRemaining === 0
              ? 'vence hoje'
              : `vence em ${opt.daysRemaining} dia(s) (${formatExpiryShort(opt.expiryDate)})`;
        return `*${idx + 1}* - Renovar ${opt.serviceName} (${statusTxt})`;
      })
      .join('\n');

    await replyPrivate(
      event,
      `Recebi seu comprovante de *R$ ${amount.toFixed(2).replace('.', ',')}*! 💜\n\nQual aplicativo você gostaria de comprar ou renovar com esse pagamento?\n\n${optionsMsg}\n\nÉ só me responder o *número* ou o *nome* do aplicativo para eu já atualizar! 😊`
    );
    console.log(`[Pagamento IA] ❓ Perguntando app R$ 16,90 (${amount}) para ${client.client_name}.`);
    return true;
  }

  // Regra 4: Valor somado de vários apps mensais sem envolver apps de R$ 16,90 (ex: Viki + iQIYI) com margem de ±R$ 2,00
  const matchingSubsets = findMatchingSubsets(
    subs.filter((s) => s.duration === 1),
    amount,
    2.0
  ).filter((subset) => !subset.some((item) => TIER_16_18_APPS.has(item.canonicalKey)));
  if (matchingSubsets.length > 0) {
    const bestSubset = matchingSubsets[0];
    const renewed = await renewClientSubscriptions(client, bestSubset, receiptMessageId, event.jid);
    await finalizePaymentReplyAndNotify(event, client, renewed, amount, false, recipientName, paidToWrongRecipient);
    console.log(
      `[Pagamento IA] ✅ Combo/soma (R$ ${amount}) renovado para ${client.client_name}: ${renewed.map((r) => r.serviceName).join(', ')}`
    );
    return true;
  }

  // Valor fora das regras: não renova automaticamente e aplica etiqueta "Atenção"
  await applyChatLabelByName(event.jid, 'Atenção');
  if (receiptMessageId) {
    await applyMessageLabelByName(event.jid, receiptMessageId, 'Atenção');
  }
  await replyPrivate(
    event,
    `Recebi seu comprovante de *R$ ${amount.toFixed(2).replace('.', ',')}*! 🌸 Como esse valor está fora do padrão automático, já encaminhei para conferência e atualização manual rapidinho. Muito obrigado! 💜${buildWrongRecipientNotice(paidToWrongRecipient, recipientName)}`
  );
  console.log(`[Pagamento IA] ⚠️ Valor fora da regra (R$ ${amount}) para ${client.client_name} → etiqueta "Atenção" aplicada.`);
  return true;
}

async function handlePrivatePaymentEvent(event: IncomingWhatsAppMessageEvent): Promise<void> {
  if (!event.phoneDigits) return;

  if (event.text) {
    recordChatContextMessage(event.phoneDigits, event.fromMe, event.text, event.timestampMs);
  }

  if (event.fromMe || !getGeminiApiKey() || isAuthorizedAdminPhone(event.phoneDigits) || isBlockedAiPhone(event.phoneDigits)) return;
  if (isAutomationPausedForContact(event.phoneDigits, event.jid)) {
    console.log(`[Pagamento IA] ⏸️ Conversa pausada pela etiqueta "pause" (${event.phoneDigits}) — permanecendo em silêncio.`);
    return;
  }
  if (mentionsNonMonthlyPlan(event.text)) {
    console.log(`[Pagamento IA] 🤫 Mensagem sobre conta não mensal (${event.phoneDigits}) — permanecendo em silêncio.`);
    return;
  }

  const client = await findClientByPhone(event.phoneDigits);
  const isPromoAccount = client ? hasPromoManualApprovalRequirement(client, event.phoneDigits, event.jid).required : false;
  if (client && !isPromoAccount) {
    const subs = parseClientSubscriptions(client);
    if (subs.length > 0 && subs.every((s) => s.duration > 1)) {
      console.log(`[Pagamento IA] 🤫 Cliente ${client.client_name} possui apenas contas não mensais — permanecendo em silêncio.`);
      return;
    }
  }

  if (event.imageBase64 || event.documentBase64) {
    await handleReceiptMedia(event, client);
    return;
  }

  if (event.text) {
    await handlePendingDisambiguationReply(event, client);
  }
}

export async function resolvePendingPromoApproval(params: {
  approvalId?: number;
  clientName?: string;
  phoneNumber?: string;
  phoneSuffix?: string;
  apps: string[];
  durationMonths?: number;
}): Promise<{
  ok: boolean;
  error?: string;
  message?: string;
  choices?: Array<{ id: number; clientName: string; phone: string; amount: number; createdAt: string }>;
  approvalId?: number;
  clientName?: string;
  phone?: string;
  amount?: number;
  appliedApps?: Array<{ serviceName: string; action: 'renewed' | 'added'; expiryBr: string; email?: string; password?: string }>;
}> {
  const store = loadPendingPromoStore();
  const pendingList = getPendingPromoApprovals();
  if (pendingList.length === 0) {
    return {
      ok: false,
      error: 'NOT_FOUND',
      message: 'Não há nenhum pagamento promocional pendente aguardando definição no momento.'
    };
  }

  const rawApps = Array.isArray(params.apps) ? params.apps : [];
  const requestedKeys = Array.from(new Set(rawApps.map((a) => getCanonicalServiceKey(a)).filter(Boolean)));
  if (requestedKeys.length === 0) {
    return {
      ok: false,
      error: 'MISSING_APPS',
      message: 'Informe qual ou quais aplicativos devo renovar ou acrescentar (ex: Viki, iQIYI, WeTV, Kocowa, DramaBox, Youku).'
    };
  }

  let matched: PendingPromoApproval[] = pendingList;
  if (typeof params.approvalId === 'number' && params.approvalId > 0) {
    matched = pendingList.filter((p) => p.id === params.approvalId);
  } else if (params.phoneNumber || params.phoneSuffix || params.clientName) {
    const phoneDigits = String(params.phoneNumber || '').replace(/\D/g, '');
    const suffix = String(params.phoneSuffix || '').replace(/\D/g, '');
    const nameQuery = String(params.clientName || '').trim().toLowerCase();
    matched = pendingList.filter((p) => {
      if (phoneDigits && getPhoneDigitsVariants(p.phoneDigits).some((v) => getPhoneDigitsVariants(phoneDigits).includes(v))) {
        return true;
      }
      if (suffix && p.phoneDigits.endsWith(suffix)) return true;
      if (nameQuery && p.clientName.toLowerCase().includes(nameQuery)) return true;
      return false;
    });
  } else if (pendingList.length === 1) {
    matched = [pendingList[0]];
  }

  if (matched.length === 0) {
    return {
      ok: false,
      error: 'NOT_FOUND',
      message: 'Nenhum pagamento promocional pendente corresponde a essa cliente/ID.',
      choices: pendingList.map((p) => ({
        id: p.id,
        clientName: p.clientName,
        phone: p.formattedPhone,
        amount: p.amount,
        createdAt: p.createdAt
      }))
    };
  }

  if (matched.length > 1) {
    return {
      ok: false,
      error: 'MULTIPLE_PENDING',
      message: 'Existem múltiplos pagamentos promocionais aguardando definição. Informe o ID (#) ou nome/telefone exato.',
      choices: matched.map((p) => ({
        id: p.id,
        clientName: p.clientName,
        phone: p.formattedPhone,
        amount: p.amount,
        createdAt: p.createdAt
      }))
    };
  }

  const approval = matched[0];
  let client: any = null;
  if (approval.clientId) {
    const { data } = await supabase
      .from('clients')
      .select('id,client_name,phone_number,subscriptions,duration_months,deleted,game_progress,manual_credentials')
      .eq('id', approval.clientId)
      .maybeSingle();
    client = data || null;
  }
  if (!client && approval.phoneDigits) {
    client = await findClientByPhone(approval.phoneDigits);
  }
  if (!client) {
    client = await createNewClientRecord(approval.phoneDigits, approval.clientName);
    await removeChatLabelByName(approval.jid, 'lead-1');
    await removeChatLabelByName(approval.jid, 'lead-2');
  }

  // Garante bloqueio permanente de promo mesmo após 2+ meses
  const currentGp = { ...(client.game_progress || {}) };
  if (!currentGp._promo_manual_approval_locked) {
    currentGp._promo_manual_approval_locked = true;
    currentGp._promo_locked_since = currentGp._promo_locked_since || new Date().toISOString();
    client.game_progress = currentGp;
  }

  const existingSubs = parseClientSubscriptions(client);
  const overrideDuration =
    typeof params.durationMonths === 'number' && params.durationMonths >= 1
      ? Math.round(params.durationMonths)
      : undefined;
  const now = new Date();
  const itemsToApply: ClientSubItem[] = [];

  for (const key of requestedKeys) {
    const catalogApp = ALL_STANDARD_APPS.find((a) => a.canonicalKey === key);
    const existing = existingSubs.find((s) => s.canonicalKey === key);
    if (existing) {
      itemsToApply.push({
        ...existing,
        duration: overrideDuration || existing.duration || 1,
        isNewAddition: false
      });
    } else if (catalogApp) {
      const dur = overrideDuration || 1;
      itemsToApply.push({
        index: -1,
        serviceName: catalogApp.serviceName,
        canonicalKey: catalogApp.canonicalKey,
        startDate: now.toISOString(),
        duration: dur,
        expiryDate: calculateExpiry(now.toISOString(), dur),
        daysRemaining: dur * 30,
        expectedPrice: catalogApp.price,
        isNewAddition: true
      });
    }
  }

  if (itemsToApply.length === 0) {
    return { ok: false, error: 'INVALID_APPS', message: 'Nenhum aplicativo válido foi reconhecido na solicitação.' };
  }

  const renewed = await renewClientSubscriptions(client, itemsToApply, approval.receiptMessageId, approval.jid);

  // Envia UMA ÚNICA mensagem à cliente informando os apps, credenciais e agradecendo
  const singleMessage = buildFriendlyThankYou(
    client,
    renewed,
    approval.amount,
    approval.paidToWrongRecipient,
    approval.recipientName,
    false
  );
  const sendTarget = approval.phoneDigits || client.phone_number || approval.jid;
  const sendRes = await sendWhatsAppTextMessage(sendTarget, singleMessage);
  if (!sendRes.success) {
    return {
      ok: false,
      error: 'SEND_FAILED',
      message: `Conta atualizada, mas falhou ao enviar WhatsApp para a cliente: ${sendRes.error || 'erro desconhecido'}`
    };
  }

  try {
    const appList = renewed.map((r) => `${r.serviceName} (${r.isNewAddition ? 'novo' : 'renovado'})`).join(', ');
    await supabase.from('history_logs').insert({
      action: 'Assinatura Promo Definida pelo Orion',
      details: `${client.client_name || approval.clientName} (${approval.formattedPhone}) - Apps: ${appList} - Valor: R$ ${approval.amount.toFixed(2).replace('.', ',')}`
    });
  } catch { }

  approval.status = 'completed';
  savePendingPromoStore();

  console.log(
    `[Pagamento IA] ✅ Pagamento promo #${approval.id} definido pelo Orion para ${approval.clientName}: ${renewed.map((r) => r.serviceName).join(', ')}`
  );

  return {
    ok: true,
    approvalId: approval.id,
    clientName: client.client_name || approval.clientName,
    phone: approval.formattedPhone,
    amount: approval.amount,
    appliedApps: renewed.map((r) => ({
      serviceName: r.serviceName,
      action: r.isNewAddition ? 'added' : 'renewed',
      expiryBr: formatExpiryShort(r.expiryDate),
      email: r.email,
      password: r.password
    }))
  };
}

export function initWhatsAppPaymentAi() {
  registerIncomingMessageHandler(handlePrivatePaymentEvent);
}
