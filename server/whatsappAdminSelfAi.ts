import { getServerSupabase } from './supabaseServer.ts';
import {
  getPhoneDigitsVariants,
  getWhatsAppStatus,
  hasChatOrMessageLabel,
  registerIncomingMessageHandler,
  removeChatLabelByName,
  replyToGroupMessage,
  sendWhatsAppTextMessage,
  type IncomingWhatsAppMessageEvent
} from './whatsappService.ts';
import { getServicePrice } from '../services/pricingConfig.ts';
import {
  getAccountDaysRemaining,
  getAccountMonthlyCost,
  getCapacityLimit,
  getCostSplit,
  getRevenueSplit
} from '../services/financeConfig.ts';
import { runVikiTvAutomationJob, type VikiTvModel } from './vikiTvAutomationWorker.ts';
import { runIqiyiTvAutomationJob } from './iqiyiTvAutomationWorker.ts';
import { callGeminiWithFallback } from './geminiClient.ts';
import { EUDORAMA_SYSTEM_KNOWLEDGE } from './eudoramaSystemKnowledge.ts';
import { getSystemAndAiUsageSnapshot } from './usageTracker.ts';
import { getSchedulerState } from './whatsappChargeScheduler.ts';
import { getLeadsNotPurchasedList } from './whatsappLeadManager.ts';

const supabase = getServerSupabase();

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

const selfChatHistory: SelfChatTurn[] = [];
const sentAiMsgIds = new Set<string>();
const recentSentAiTexts = new Map<string, number>();
const processedIncomingIds = new Set<string>();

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
  if (!event.fromMe) return false;
  if (!event.jid || event.jid.endsWith('@g.us')) return false;
  const myPhone = String(getWhatsAppStatus().userPhone || '').replace(/\D/g, '');
  if (!myPhone || !event.phoneDigits) return false;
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

  selfChatHistory.push({ role: 'assistant', text: clean, ts: Date.now() });
  while (selfChatHistory.length > 12) selfChatHistory.shift();

  const res = await replyToGroupMessage(event.jid, clean);
  if (res.messageId) {
    registerSentSelfText(clean, res.messageId);
    return;
  }
  if (!res.success && event.phoneDigits) {
    const fallback = await sendWhatsAppTextMessage(event.phoneDigits, clean);
    if (fallback.messageId) registerSentSelfText(clean, fallback.messageId);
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
  items: Array<{ serviceName: string; canonicalKey: string; expectedPrice: number }>;
}) {
  try {
    const status = getWhatsAppStatus();
    const myPhone = String(status.userPhone || '').replace(/\D/g, '');
    if (status.state !== 'connected' || !myPhone) return;

    const { clientName, phoneNumber, amount, isNewClient, isPromotional, items } = params;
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

    const msg = [
      `💰 *Pagamento Confirmado!* (${isNewClient ? 'Cliente Novo' : 'Renovação'})`,
      `👤 *Cliente:* ${clientName || 'Sem nome'} (${phoneNumber})`,
      `💵 *Valor pago:* *${fmtBrl(amount)}*`,
      `🏷️ *Regra:* ${isPromotional ? 'Promocional (70% Orion / 30% Iohanna)' : 'Padrão por app'}`,
      ``,
      ...itemLines,
      ``,
      `📊 *Resumo da Divisão:*`,
      `• *Orion:* *${fmtBrl(orionTotal)}*`,
      `• *Iohanna:* *${fmtBrl(iohannaTotal)}*`
    ].join('\n');

    registerSentSelfText(msg);
    const sendRes = await sendWhatsAppTextMessage(myPhone, msg);
    if (sendRes.messageId) {
      registerSentSelfText(msg, sendRes.messageId);
    }
  } catch (err: any) {
    console.warn('[Admin Self IA] Falha ao notificar divisão de pagamento:', err?.message || err);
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
    .select('id,client_name,phone_number,subscriptions,duration_months,deleted,manual_credentials,game_progress')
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

async function resolveSingleClientOrAsk(
  event: IncomingWhatsAppMessageEvent,
  clientName?: string | null,
  phoneSuffix?: string | null
): Promise<any | null> {
  if (!clientName && !phoneSuffix) {
    await replySelf(event, 'Qual é a cliente? Me informe o *nome* ou os *últimos 4 dígitos do WhatsApp* dela.');
    return null;
  }

  const matches = await searchClients({ clientName, phoneSuffix });
  if (matches.length === 0) {
    const ref = [clientName, phoneSuffix ? `final ${phoneSuffix}` : ''].filter(Boolean).join(' / ');
    await replySelf(event, `Não encontrei nenhuma cliente no banco de dados para *${ref}*. Pode conferir o nome ou o final do número?`);
    return null;
  }

  if (matches.length > 1) {
    const listText = matches
      .slice(0, 6)
      .map((c, idx) => `*${idx + 1}* - ${c.client_name || 'Sem nome'} (${c.phone_number})${c.deleted ? ' [Lixeira]' : ''}`)
      .join('\n');
    await replySelf(
      event,
      `Encontrei *${matches.length}* clientes parecidas:\n\n${listText}\n\nQual delas você quer? Pode me responder com o nome completo ou o número.`
    );
    return null;
  }

  return matches[0];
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
      subs[existingIdx] = `${parts[0]}|${nextIso}|0|${months}||${nextIso}`;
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

async function executeGetCredentials(event: IncomingWhatsAppMessageEvent, client: any, apps: string[]) {
  const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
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

async function executeGetExpiry(event: IncomingWhatsAppMessageEvent, client: any, apps: string[]) {
  const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  if (subs.length === 0) {
    await replySelf(
      event,
      `*${client.client_name || 'Sem nome'}* (${client.phone_number})${client.deleted ? ' [Lixeira]' : ''} não tem nenhuma assinatura cadastrada no momento.`
    );
    return;
  }

  const filterKeys = apps.length > 0 ? new Set(apps.map((a) => getCanonicalServiceKey(a))) : null;
  const filtered = filterKeys ? subs.filter((s) => filterKeys.has(getCanonicalServiceKey(s.split('|')[0]))) : subs;

  if (filtered.length === 0) {
    await replySelf(event, `*${client.client_name || client.phone_number}* não possui assinatura do(s) app(s) consultado(s).`);
    return;
  }

  const lines = filtered.map((s) => {
    const parts = s.split('|');
    const name = parts[0];
    const duration = parseInt(parts[3] || String(client.duration_months || 1)) || 1;
    const expiry = calculateExpiry(parts[1], duration);
    const days = getDaysRemaining(expiry);
    const status =
      days > 0
        ? `faltam ${days} dia(s)`
        : days === 0
          ? 'vence HOJE'
          : `vencida há ${Math.abs(days)} dia(s)`;
    return `• *${name}* (${duration} mês/es): vence em *${expiry.toLocaleDateString('pt-BR')}* (${status})`;
  });

  await replySelf(
    event,
    `Vencimentos de *${client.client_name || 'Sem nome'}* (${client.phone_number})${client.deleted ? ' [Lixeira]' : ''}:\n\n${lines.join('\n')}`
  );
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
    await replySelf(event, 'Quais aplicativos ela renovou para eu calcular a divisão de ganhos?');
    return;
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
    `${header}\nRegra: ${params.isPromotional ? 'Promocional (70% Orion / 30% Iohanna)' : 'Padrão por app'}\n\n${lines.join('\n')}\n\n💰 *Total bruto:* ${fmtBrl(totalGross)}\n👤 *Orion:* *${fmtBrl(totalOrion)}*\n👤 *Iohanna:* *${fmtBrl(totalIohanna)}*`
  );
}

async function buildLiveFinanceSnapshot() {
  const [{ data: clientsData }, { data: credsData }, { data: historyData }] = await Promise.all([
    supabase
      .from('clients')
      .select('id,client_name,phone_number,subscriptions,duration_months,deleted,purchase_date,created_at,game_progress'),
    supabase
      .from('credentials')
      .select('id,service,is_visible'),
    supabase
      .from('history_logs')
      .select('action,details,created_at')
      .gte('created_at', new Date(Date.now() - 31 * 86400_000).toISOString())
      .order('created_at', { ascending: false })
  ]);

  const allClients = Array.isArray(clientsData) ? clientsData : [];
  const allCreds = (Array.isArray(credsData) ? credsData : []).filter((c: any) => c.is_visible);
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
    const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);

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
      const fullPrice = getServicePrice(sName, duration);
      const monthlyPrice = Number((fullPrice / duration).toFixed(2));
      const expiry = calculateExpiry(startDate, duration);
      const daysLeft = getDaysRemaining(expiry);
      const promoActive = isPromo3mSub(client.game_progress, sName, duration, expiry);
      const split = promoActive ? { orion: 0.7, iohanna: 0.3 } : getRevenueSplit(sName);

      if (!Number.isNaN(startMs)) {
        if (startMs < earliestStartMs) earliestStartMs = startMs;
        if (getBrasiliaDateKey(new Date(startMs)) === todayKey) {
          soldTodayCount++;
          soldTodayGross += fullPrice;
          soldTodayOrion += Number((fullPrice * split.orion).toFixed(2));
          soldTodayIohanna += Number((fullPrice * split.iohanna).toFixed(2));
        }
      }

      if (!byApp[sName]) byApp[sName] = { count: 0, revenue: 0 };

      if (daysLeft >= 0) {
        grossRevenue += monthlyPrice;
        activeSubCount++;
        byApp[sName].count++;
        byApp[sName].revenue += monthlyPrice;
        orionRevenue += monthlyPrice * split.orion;
        iohannaRevenue += monthlyPrice * split.iohanna;
      } else {
        pendingRevenue += fullPrice;
      }

      if (daysLeft >= -5 && daysLeft <= 30) {
        const renewalPrice = getServicePrice(sName, duration);
        const oVal = Number((renewalPrice * split.orion).toFixed(2));
        const iVal = Number((renewalPrice - oVal).toFixed(2));
        upcomingItems.push({
          daysLeft,
          expiryStr: expiry.toLocaleDateString('pt-BR'),
          clientName: client.client_name || 'Sem nome',
          phoneNumber: client.phone_number || '',
          serviceName: sName,
          gross: renewalPrice,
          orion: oVal,
          iohanna: iVal
        });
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

  // Complementa vendas/exclusões registradas no history_logs hoje
  let logsSalesToday = 0;
  for (const log of logs) {
    const logDate = new Date(log.created_at);
    if (getBrasiliaDateKey(logDate) === todayKey) {
      if (log.action === 'Assinatura Adicionada' || log.action === 'Assinatura Renovada') logsSalesToday++;
    }
  }

  const netProfitNoAds = grossRevenue - totalAccountCosts;
  const orionProfitNoAds = orionRevenue - orionCosts;
  const iohannaProfitNoAds = iohannaRevenue - iohannaCosts;
  const avgTicket = activeSubCount > 0 ? grossRevenue / activeSubCount : 19.9;
  const netGrowth30d = newClients30d - autoTrashed30dCount;
  const monthlyGrowthRevenue = netGrowth30d * avgTicket;

  return {
    activeClientsCount: allClients.filter((c) => !c.deleted).length,
    trashedClientsCount: allClients.filter((c) => c.deleted).length,
    activeSubCount,
    grossRevenue,
    pendingRevenue,
    totalAccountCosts,
    netProfitNoAds,
    orionRevenue,
    orionCosts,
    orionProfitNoAds,
    iohannaRevenue,
    iohannaCosts,
    iohannaProfitNoAds,
    byApp,
    soldTodayCount: Math.max(soldTodayCount, logsSalesToday),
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

async function getPaymentsSummaryForDate(targetDateKey: string, allClients: any[], recentLogs: any[]) {
  // Se a data pedida for mais antiga que 30 dias, busca os logs daquela data específica no Supabase
  let logsToUse = recentLogs;
  const targetMs = new Date(`${targetDateKey}T12:00:00-03:00`).getTime();
  if (!Number.isNaN(targetMs) && Date.now() - targetMs > 29 * 86400_000) {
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
    const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
    for (const s of subs) {
      const p = s.split('|');
      const sName = CANONICAL_TO_NAME[getCanonicalServiceKey(p[0])] || p[0];
      const startDate = p[1] || '';
      const duration = Math.max(1, parseInt(p[3] || String(client.duration_months || 1)) || 1);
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

async function executeFinanceQuery(event: IncomingWhatsAppMessageEvent, userQuestion: string) {
  const s = await buildLiveFinanceSnapshot();
  const appBreakdownText = Object.entries(s.byApp)
    .map(([app, info]) => `- ${app}: ${info.count} assinaturas (${fmtBrl(info.revenue)})`)
    .join('\n');

  const customDaysMatch = userQuestion.match(/(?:pr[oó]ximos?|nos?\s+pr[oó]ximos?|em)\s+(\d{1,2})\s*dias?/i);
  const customDays = customDaysMatch ? Math.min(30, Math.max(1, parseInt(customDaysMatch[1], 10))) : null;
  const customWin = customDays ? s.sumWindow(0, customDays) : null;

  const requestedDate = parseRequestedDateKey(userQuestion);
  const datePaymentSummary = requestedDate
    ? await getPaymentsSummaryForDate(requestedDate.dateKey, s.allClients, s.logs)
    : null;

  const datePaymentBlock =
    requestedDate && datePaymentSummary
      ? `\n- REGISTRO ESPECÍFICO DO DIA ${requestedDate.label}:
  * Pessoas que pagaram/renovaram (base de assinaturas): ${datePaymentSummary.uniquePayersCount} pessoa(s) | Total de apps: ${datePaymentSummary.totalAppsCount}
  * Apps pagos nessa data: ${Object.entries(datePaymentSummary.appCounts).map(([a, c]) => `${a}: ${c}`).join(', ') || 'nenhum registrado'}
  * Valor estimado (tabela): Bruto ${fmtBrl(datePaymentSummary.totalGross)} | Orion ${fmtBrl(datePaymentSummary.totalOrion)}
  * Lista de pagantes/apps: ${datePaymentSummary.payersPreview.length ? '\n    - ' + datePaymentSummary.payersPreview.join('\n    - ') : 'nenhum'}
  * Logs de histórico nessa data (${datePaymentSummary.matchingLogs.length}): ${datePaymentSummary.matchingLogs.length ? '\n    - ' + datePaymentSummary.matchingLogs.join('\n    - ') : 'nenhum'}`
      : '';

  const rec7Preview = s.rec7d.items
    .slice(0, 15)
    .map((i) => `  * ${i.expiryStr} (${i.daysLeft === 0 ? 'hoje' : `em ${i.daysLeft}d`}): ${i.clientName} - ${i.serviceName} | Bruto ${fmtBrl(i.gross)} (Orion ${fmtBrl(i.orion)} / Iohanna ${fmtBrl(i.iohanna)})`)
    .join('\n');

  const prompt = `Assistente financeiro privado da EuDorama respondendo ao dono (Orion) no WhatsApp.
Responda em PT-BR usando EXCLUSIVAMENTE os dados reais abaixo (não invente números). Use *negrito* e emojis leves.

Pergunta do Orion: "${userQuestion}"

DADOS REAIS ATUAIS (hoje = ${getBrasiliaDateKey()}):
- Clientes ativos: ${s.activeClientsCount} | Lixeira: ${s.trashedClientsCount}
- Assinaturas ativas (em dia): ${s.activeSubCount} | Ticket médio: ${fmtBrl(s.avgTicket)}
- Receita Mensal Bruta Ativa: ${fmtBrl(s.grossRevenue)} (Vencidas em carência: ${fmtBrl(s.pendingRevenue)})
- Custo mensal das contas: ${fmtBrl(s.totalAccountCosts)}
- Lucro Líquido Mensal Atual (sem anúncios): ${fmtBrl(s.netProfitNoAds)}
  * Orion: Receita ${fmtBrl(s.orionRevenue)} - Custos ${fmtBrl(s.orionCosts)} = *${fmtBrl(s.orionProfitNoAds)}*
  * Iohanna: Receita ${fmtBrl(s.iohannaRevenue)} - Custos ${fmtBrl(s.iohannaCosts)} = *${fmtBrl(s.iohannaProfitNoAds)}*
- Por app:
${appBreakdownText}
- Vendas/Renovações hoje: ${s.soldTodayCount} conta(s) | Bruto hoje: ${fmtBrl(s.soldTodayGross)} (Orion: ${fmtBrl(s.soldTodayOrion)} | Iohanna: ${fmtBrl(s.soldTodayIohanna)})
- Clientes novos: Hoje = ${s.newClientsToday}${s.newClientsTodayNames.length ? ` (${s.newClientsTodayNames.join(', ')})` : ''} | 7 dias = ${s.newClients7d} | 30 dias = ${s.newClients30d}
- A RECEBER (renovações previstas com divisão Orion/Iohanna já calculada):
  * Hoje: ${s.recToday.count} conta(s) | Bruto ${fmtBrl(s.recToday.gross)} | *Orion: ${fmtBrl(s.recToday.orion)}* | Iohanna: ${fmtBrl(s.recToday.iohanna)}
  * Próximos 7 dias: ${s.rec7d.count} conta(s) | Bruto ${fmtBrl(s.rec7d.gross)} | *Orion: ${fmtBrl(s.rec7d.orion)}* | Iohanna: ${fmtBrl(s.rec7d.iohanna)}
  * Próximos 15 dias: ${s.rec15d.count} conta(s) | Bruto ${fmtBrl(s.rec15d.gross)} | *Orion: ${fmtBrl(s.rec15d.orion)}* | Iohanna: ${fmtBrl(s.rec15d.iohanna)}
  * Próximos 30 dias: ${s.rec30d.count} conta(s) | Bruto ${fmtBrl(s.rec30d.gross)} | *Orion: ${fmtBrl(s.rec30d.orion)}* | Iohanna: ${fmtBrl(s.rec30d.iohanna)}
  * Já vencidos (-5d a -1d, em cobrança): ${s.recOverdue.count} conta(s) | Bruto ${fmtBrl(s.recOverdue.gross)} | *Orion: ${fmtBrl(s.recOverdue.orion)}* | Iohanna: ${fmtBrl(s.recOverdue.iohanna)}
${customWin ? `  * Janela pedida (próximos ${customDays} dias): ${customWin.count} conta(s) | Bruto ${fmtBrl(customWin.gross)} | *Orion: ${fmtBrl(customWin.orion)}* | Iohanna: ${fmtBrl(customWin.iohanna)}` : ''}
- Detalhe vencimentos próximos 7 dias:
${rec7Preview || '  * Nenhum vencimento nos próximos 7 dias.'}
- Lixeira automática (sem pagamento): Hoje = ${s.autoTrashedToday.length} | 7d = ${s.autoTrashed7d.length} | 30d = ${s.autoTrashed30dCount}
- Projeção de lucro futuro (saldo líquido 30d = ${s.netGrowth30d >= 0 ? '+' : ''}${s.netGrowth30d} contas/mês): 1m = ${fmtBrl(s.proj1Month)} | 3m = ${fmtBrl(s.proj3Months)} | 6m = ${fmtBrl(s.proj6Months)}${datePaymentBlock}

JSON: {"replyText": string}`;

  const parsed = await callGeminiAdminJson(prompt);
  if (parsed?.replyText) {
    await replySelf(event, String(parsed.replyText));
    return;
  }

  await replySelf(
    event,
    `📊 *Resumo Financeiro Atual*\n\n• Receita Bruta Ativa: *${fmtBrl(s.grossRevenue)}*\n• Lucro Líquido (sem anúncios): *${fmtBrl(s.netProfitNoAds)}*\n• A receber nos próximos 7 dias: Bruto *${fmtBrl(s.rec7d.gross)}* | *Orion: ${fmtBrl(s.rec7d.orion)}* (${s.rec7d.count} contas)\n• Vendas hoje: *${s.soldTodayCount}* | Novos hoje: *${s.newClientsToday}*`
  );
}

async function executeSystemOrOpsQuery(
  event: IncomingWhatsAppMessageEvent,
  userQuestion: string,
  historyText: string
) {
  const [{ data: clientsData }, { data: credsData }] = await Promise.all([
    supabase
      .from('clients')
      .select('id,deleted,manual_credentials')
      .eq('deleted', false),
    supabase
      .from('credentials')
      .select('id,service,email,published_at,is_visible')
      .eq('is_visible', true)
  ]);

  const activeClients = Array.isArray(clientsData) ? clientsData : [];
  const visibleCreds = (Array.isArray(credsData) ? credsData : []).filter(
    (c: any) => !String(c.email || '').toLowerCase().includes('demo')
  );

  // Conta clientes por credencial e identifica contas perto de vencer ou lotadas
  const credCounts = new Map<string, number>();
  for (const c of activeClients) {
    const manual = (c as any).manual_credentials || {};
    const uniqueIds = new Set<string>(Object.values(manual).map(String).filter(Boolean));
    for (const cid of uniqueIds) {
      credCounts.set(cid, (credCounts.get(cid) || 0) + 1);
    }
  }

  const credsByApp: Record<string, number> = {};
  const expiringCreds: string[] = [];
  const fullCreds: string[] = [];

  for (const cred of visibleCreds as any[]) {
    const appName = CANONICAL_TO_NAME[getCanonicalServiceKey(cred.service)] || cred.service;
    credsByApp[appName] = (credsByApp[appName] || 0) + 1;
    const used = credCounts.get(cred.id) || 0;
    const cap = getCapacityLimit(appName);
    if (cap < 999 && used >= cap) {
      fullCreds.push(`${appName} (${cred.email}: ${used}/${cap})`);
    }
    if (cred.published_at) {
      const daysLeft = getAccountDaysRemaining(cred.published_at, appName);
      if (daysLeft <= 5) {
        expiringCreds.push(`${appName} (${cred.email}: ${daysLeft < 0 ? `vencida há ${Math.abs(daysLeft)}d` : daysLeft === 0 ? 'vence hoje' : `vence em ${daysLeft}d`})`);
      }
    }
  }

  const leads = getLeadsNotPurchasedList();
  const leadCounts = {
    total: leads.length,
    lead1: leads.filter((l) => l.stage === 'lead-1').length,
    lead2: leads.filter((l) => l.stage === 'lead-2').length,
    waitingDelete: leads.filter((l) => l.stage === 'waiting_delete').length,
    converted: leads.filter((l) => l.stage === 'converted').length
  };

  const sched = getSchedulerState();
  const ws = getWhatsAppStatus();
  const usage = getSystemAndAiUsageSnapshot();

  const liveOpsBlock = `ESTADO REAL DO SISTEMA AGORA (${getBrasiliaDateKey()}):
- WhatsApp: ${ws.state} (${ws.userPhone || 'N/A'})
- Clientes ativos: ${activeClients.length} | Credenciais visíveis: ${visibleCreds.length} (${Object.entries(credsByApp).map(([k, v]) => `${k}: ${v}`).join(', ') || 'nenhuma'})
- Contas de credenciais vencidas/vencendo (<= 5d): ${expiringCreds.length ? expiringCreds.slice(0, 8).join('; ') : 'nenhuma'}
- Contas de credenciais lotadas: ${fullCreds.length ? fullCreds.slice(0, 8).join('; ') : 'nenhuma'}
- Leads registrados: ${leadCounts.total} (lead-1: ${leadCounts.lead1}, lead-2: ${leadCounts.lead2}, aguardando exclusão: ${leadCounts.waitingDelete}, convertidos: ${leadCounts.converted})
- Agendador de cobranças: ${sched.enabled ? 'Ativo' : 'Pausado'} | Reativação: ${sched.enableReactivation ? 'Ativa' : 'Pausada'} | Promo Cliente: ${sched.enableClientPromo ? 'Ativa' : 'Pausada'} | Último ciclo: ${sched.lastCycleAt || 'ainda não rodou'}
- AWS EC2: Limite crítico ${usage.aws.ec2OverallPct}% | RAM ${usage.aws.ramUsedMb}/${usage.aws.ramTotalMb}MB (${usage.aws.ramUsedPct}%) | Disco ${usage.aws.diskUsedGb}/${usage.aws.diskTotalGb}GB (${usage.aws.diskUsedPct}%) | Saída ${usage.aws.netOutGb}/${usage.aws.maxFreeNetOutGb}GB (${usage.aws.netOutUsedPct}%) | Horas mês ${usage.aws.hoursElapsedMonth}/${usage.aws.maxFreeHoursMonth}h (${usage.aws.hoursUsedPct}%) | Ref. mês ~US$ ${usage.aws.referencePaidUsdMonth.toFixed(2)}
- Gemini API: Cota gratuita ${usage.gemini.geminiOverallPct}% | Hoje ${usage.gemini.today.requests}/${usage.gemini.maxFreeRpd} reqs (${usage.gemini.rpdUsedPct}%) | Projeção dia ${usage.gemini.projectedRpdPct}% | Erros 429 hoje: ${usage.gemini.today.errors429 || 0}`;

  const prompt = `Você é a assistente inteligente oficial da EuDorama conversando EXCLUSIVAMENTE com o dono (Orion) no WhatsApp pessoal dele.
Você domina 100% o funcionamento do sistema eudorama.com (manual completo abaixo) e tem acesso aos dados reais do servidor agora.
Responda à pergunta do Orion em português do Brasil, de forma clara, direta, útil e bem formatada para WhatsApp (use *negrito* e listas curtas quando ajudar). Não invente funcionalidades ou números fora do manual e dos dados reais.

${EUDORAMA_SYSTEM_KNOWLEDGE}

${liveOpsBlock}

Histórico recente da conversa:
${historyText}

Pergunta atual do Orion:
"${userQuestion}"

Responda APENAS JSON válido: {"replyText": string}`;

  const parsed = await callGeminiAdminJson(prompt, 1100);
  if (parsed?.replyText) {
    await replySelf(event, String(parsed.replyText));
    return;
  }

  await replySelf(
    event,
    `Desculpe, tive uma instabilidade momentânea ao montar a resposta. Pode repetir sua pergunta?`
  );
}

async function handleSelfChatMessage(event: IncomingWhatsAppMessageEvent): Promise<void> {
  if (!getGeminiApiKey() || !event.text) return;
  if (!isSelfChatEvent(event)) return;

  const msgId = event.rawMessage?.key?.id;
  if (msgId && sentAiMsgIds.has(msgId)) return;
  if (msgId && processedIncomingIds.has(msgId)) return;

  const cleanText = event.text.trim();
  if (!cleanText) return;
  const recentTs = recentSentAiTexts.get(cleanText);
  if (recentTs && Date.now() - recentTs < 60_000) return;

  if (msgId) {
    processedIncomingIds.add(msgId);
    if (processedIncomingIds.size > 300) {
      const first = processedIncomingIds.values().next().value;
      if (first) processedIncomingIds.delete(first);
    }
  }

  const cutoff = Date.now() - 30 * 60 * 1000;
  while (selfChatHistory.length > 0 && selfChatHistory[0].ts < cutoff) {
    selfChatHistory.shift();
  }

  selfChatHistory.push({ role: 'admin', text: cleanText, ts: Date.now() });
  while (selfChatHistory.length > 12) selfChatHistory.shift();

  const historyText = selfChatHistory
    .slice(-8)
    .map((t) => `${t.role === 'admin' ? 'Admin' : 'Assistente'}: ${t.text}`)
    .join('\n');

  const prompt = `Você é o assistente administrativo privado da EuDorama falando EXCLUSIVAMENTE com o dono no WhatsApp pessoal dele.
Analise a conversa recente e a última mensagem do Admin para identificar o comando ou dúvida.

Apps oficiais do sistema (chaves válidas):
- "viki" (Viki Pass - R$ 24,90)
- "iqiyi" (IQIYI - R$ 19,90)
- "wetv" (WeTV - R$ 16,90)
- "kocowa" (Kocowa+ - R$ 16,90)
- "dramabox" (DramaBox - R$ 16,90)
- "youku" (Youku - R$ 16,90)

Histórico recente:
${historyText}

Última mensagem do Admin:
"${cleanText}"

Escolha EXATAMENTE uma action:
- "add_app": adicionar/ativar app(s) na conta de uma cliente.
- "renew_app": renovar app(s) existente(s) na conta de uma cliente.
- "remove_app": remover app(s) da conta de uma cliente.
- "move_to_trash": mover uma cliente para a lixeira (ex: "mande a Maria para a lixeira", "coloca a cliente final 1234 na lixeira").
- "get_credential": consultar e-mail/senha de credencial(is) de uma cliente.
- "get_expiry": consultar quando vence(m) a(s) conta(s)/assinatura(s) de uma cliente.
- "connect_tv": conectar a TV de uma cliente (Viki ou iQIYI) usando um código de TV (ex: "conecte a cliente Maria no Viki samsung codigo 123456").
- "calculate_commission": calcular divisão de ganhos/comissão entre Orion e Iohanna sobre apps renovados.
- "finance_query": qualquer pergunta sobre finanças, lucro líquido, receitas, quanto o Orion/Iohanna tem a receber nos próximos X dias/hoje, vendas do dia, clientes novos, lixeira automática, ou projeção futura.
- "system_knowledge": qualquer pergunta sobre COMO o sistema eudorama.com funciona (cadastro de clientes, contas ativas, credenciais, capacidade/vencimento das contas, financeiro, cobranças, etiquetas, leads, promoções, comprovantes PIX, conexão de TV, infraestrutura AWS/Cloudflare/Supabase/Gemini, consumo da EC2/Gemini, status do agendador ou leads).
- "clarify": se faltar alguma informação importante para executar uma ação em uma cliente (ex: pediu para adicionar app mas não disse qual cliente).
- "general_reply": apenas saudações simples (ex: "oi", "bom dia", "obrigado").

Responda APENAS JSON válido:
{
  "action": "add_app" | "renew_app" | "remove_app" | "move_to_trash" | "get_credential" | "get_expiry" | "connect_tv" | "calculate_commission" | "finance_query" | "system_knowledge" | "clarify" | "general_reply",
  "clientName": string | null,
  "phoneSuffix": string | null,
  "apps": Array<"viki" | "iqiyi" | "wetv" | "kocowa" | "dramabox" | "youku">,
  "durationMonths": number | null,
  "tvModel": "samsung" | "lg" | "android" | null,
  "tvCode": string | null,
  "isPromotional": boolean,
  "splitPrimary": number | null,
  "splitSecondary": number | null,
  "replyText": string | null
}`;

  const parsed = await callGeminiAdminJson(prompt);
  if (!parsed?.action) return;

  const apps: string[] = Array.isArray(parsed.apps) ? parsed.apps : [];
  const clientName = parsed.clientName || null;
  const phoneSuffix = parsed.phoneSuffix || null;

  switch (parsed.action) {
    case 'clarify':
    case 'general_reply': {
      await replySelf(event, parsed.replyText || 'Não entendi bem o pedido. Pode me dizer o que você precisa?');
      return;
    }
    case 'finance_query': {
      await executeFinanceQuery(event, cleanText);
      return;
    }
    case 'system_knowledge': {
      await executeSystemOrOpsQuery(event, cleanText, historyText);
      return;
    }
    case 'calculate_commission': {
      await executeCalculateCommission(event, {
        clientName,
        phoneSuffix,
        apps,
        isPromotional: Boolean(parsed.isPromotional),
        splitPrimary: parsed.splitPrimary,
        splitSecondary: parsed.splitSecondary
      });
      return;
    }
    case 'connect_tv': {
      const client = await resolveSingleClientOrAsk(event, clientName, phoneSuffix);
      if (!client) return;
      await executeConnectTv(event, client, apps[0] || null, parsed.tvModel || null, parsed.tvCode || null);
      return;
    }
    case 'get_expiry': {
      const client = await resolveSingleClientOrAsk(event, clientName, phoneSuffix);
      if (!client) return;
      await executeGetExpiry(event, client, apps);
      return;
    }
    case 'get_credential': {
      const client = await resolveSingleClientOrAsk(event, clientName, phoneSuffix);
      if (!client) return;
      await executeGetCredentials(event, client, apps);
      return;
    }
    case 'add_app': {
      const client = await resolveSingleClientOrAsk(event, clientName, phoneSuffix);
      if (!client) return;
      if (apps.length === 0) {
        await replySelf(event, `Qual aplicativo você quer adicionar na conta de *${client.client_name || client.phone_number}*? (Viki Pass, IQIYI, WeTV, Kocowa+, DramaBox ou Youku)`);
        return;
      }
      await executeAddOrRenewApps(event, client, apps, parsed.durationMonths || 1, 'add');
      return;
    }
    case 'renew_app': {
      const client = await resolveSingleClientOrAsk(event, clientName, phoneSuffix);
      if (!client) return;
      if (apps.length === 0) {
        await replySelf(event, `Qual aplicativo você quer renovar na conta de *${client.client_name || client.phone_number}*?`);
        return;
      }
      await executeAddOrRenewApps(event, client, apps, parsed.durationMonths || 1, 'renew');
      return;
    }
    case 'remove_app': {
      const client = await resolveSingleClientOrAsk(event, clientName, phoneSuffix);
      if (!client) return;
      if (apps.length === 0) {
        await replySelf(event, `Qual aplicativo você quer remover da conta de *${client.client_name || client.phone_number}*?`);
        return;
      }
      await executeRemoveApps(event, client, apps);
      return;
    }
    case 'move_to_trash': {
      const client = await resolveSingleClientOrAsk(event, clientName, phoneSuffix);
      if (!client) return;
      await executeMoveToTrash(event, client);
      return;
    }
  }
}

export function initWhatsAppAdminSelfAi() {
  registerIncomingMessageHandler(handleSelfChatMessage);
}
