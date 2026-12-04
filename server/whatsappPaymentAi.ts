import { createClient } from '@supabase/supabase-js';
import {
  applyChatLabelByName,
  applyMessageLabelByName,
  getPhoneDigitsVariants,
  registerIncomingMessageHandler,
  replyToGroupMessage,
  sendWhatsAppTextMessage,
  type IncomingWhatsAppMessageEvent
} from './whatsappService.ts';
import { getServicePrice } from '../services/pricingConfig.ts';

const SUPABASE_URL =
  process.env.SUPABASE_URL ||
  process.env.VITE_SUPABASE_URL ||
  'https://mhiormzpctfoyjbrmxfz.supabase.co';
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  process.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1oaW9ybXpwY3Rmb3lqYnJteGZ6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjU4NTkwNjUsImV4cCI6MjA4MTQzNTA2NX0.y5rfFm0XHsieEZ2fCDH6tq5sZI7mqo8V_tYbbkKWroQ';

const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const GEMINI_MODEL = 'gemini-3.5-flash-lite';

const PAID_LABEL_BY_APP: Record<string, string> = {
  viki: 'Pago viki',
  iqiyi: 'Pago IQIYI',
  kocowa: 'Pago Kocowa',
  dramabox: 'Pago Dramabox',
  wetv: 'Pago WeTV',
  youku: 'Pago Youku'
};

const TIER_16_18_APPS = new Set(['kocowa', 'wetv', 'youku', 'dramabox']);

type ClientSubItem = {
  index: number;
  serviceName: string;
  canonicalKey: string;
  startDate: string;
  duration: number;
  expiryDate: Date;
  daysRemaining: number;
  expectedPrice: number;
};

type PendingPaymentSelection = {
  clientId: string;
  jid: string;
  phoneDigits: string;
  amount: number;
  receiptMessageId?: string;
  options: ClientSubItem[];
  createdAtMs: number;
};

const pendingPaymentSelections = new Map<string, PendingPaymentSelection>();
const processedReceiptKeys = new Set<string>();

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

async function findClientByPhone(phoneDigits: string): Promise<any | null> {
  if (!phoneDigits || phoneDigits.length < 10) return null;
  const variants = new Set(getPhoneDigitsVariants(phoneDigits));
  const { data, error } = await supabase
    .from('clients')
    .select('id,client_name,phone_number,subscriptions,duration_months,deleted,game_progress')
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
  const apiKey = getGeminiApiKey();
  if (!apiKey) return null;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 400,
        responseMimeType: 'application/json'
      }
    })
  });

  if (!res.ok) return null;
  const data: any = await res.json().catch(() => ({}));
  const rawText = (data?.candidates?.[0]?.content?.parts || []).map((p: any) => p?.text || '').join('').trim();
  if (!rawText) return null;
  try {
    return JSON.parse(rawText);
  } catch {
    const match = rawText.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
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
): Promise<ClientSubItem[]> {
  const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  const progress = { ...(client.game_progress || {}) };
  const entries = progress._charge_whatsapp_entries && typeof progress._charge_whatsapp_entries === 'object'
    ? { ...progress._charge_whatsapp_entries }
    : {};

  const now = new Date();
  const renewedItems: ClientSubItem[] = [];

  for (const item of itemsToRenew) {
    if (!subs[item.index]) continue;
    const parts = subs[item.index].split('|');
    const serviceName = parts[0];
    const months = parseInt(parts[3] || '1') || 1;
    const currentExpiry = calculateExpiry(parts[1], months);
    const daysSinceExpiry = -getDaysRemaining(currentExpiry);

    // Se venceu há mais de 15 dias, renova a partir de hoje; caso contrário, mantém o ciclo somando 30 dias
    const nextStart = daysSinceExpiry > 15 ? now : currentExpiry;
    const nextIso = nextStart.toISOString();
    subs[item.index] = `${serviceName}|${nextIso}|0|${months}||${nextIso}`;

    const newExpiry = calculateExpiry(nextIso, months);
    renewedItems.push({ ...item, expiryDate: newExpiry });

    delete entries[item.canonicalKey];
    delete entries[serviceName.toLowerCase()];
  }

  progress._charge_whatsapp_entries = entries;

  const { error } = await supabase
    .from('clients')
    .update({
      subscriptions: subs,
      deleted: false,
      game_progress: progress
    })
    .eq('id', client.id);

  if (error) {
    throw new Error(error.message || 'Erro ao atualizar assinatura no Supabase');
  }

  // Aplicar etiquetas de pagamento (ex.: 'Pago viki', 'Pago IQIYI', 'Pago Kocowa', etc.)
  const targetJid = jid || `${client.phone_number}@s.whatsapp.net`;
  for (const item of renewedItems) {
    const labelName = PAID_LABEL_BY_APP[item.canonicalKey] || `Pago ${item.serviceName}`;
    await applyChatLabelByName(targetJid, labelName);
    if (receiptMessageId) {
      await applyMessageLabelByName(targetJid, receiptMessageId, labelName);
    }
  }

  return renewedItems;
}

function buildFriendlyThankYou(client: any, renewedItems: ClientSubItem[], amount: number): string {
  const firstName = String(client.client_name || 'Dorameira').trim().split(' ')[0];
  const amountFmt = `R$ ${amount.toFixed(2).replace('.', ',')}`;
  const lines = renewedItems.map(
    (item) => `✅ *${item.serviceName}* — novo vencimento: *${formatExpiryShort(item.expiryDate)}*`
  );

  return `Pagamento de *${amountFmt}* confirmado com sucesso, ${firstName}! 🎉💜\n\nSua conta já foi atualizada automaticamente:\n${lines.join('\n')}\n\nMuito obrigado pela confiança e preferência de sempre! Qualquer coisa é só me chamar por aqui. Bom dorama! 🌸🍿✨`;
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
    if (diff <= tolerance) {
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

async function handlePendingDisambiguationReply(
  event: IncomingWhatsAppMessageEvent,
  client: any
): Promise<boolean> {
  const key = event.jid;
  const pending = pendingPaymentSelections.get(key) || pendingPaymentSelections.get(client.id);
  if (!pending) return false;

  if (Date.now() - pending.createdAtMs > 24 * 60 * 60 * 1000) {
    pendingPaymentSelections.delete(key);
    pendingPaymentSelections.delete(client.id);
    return false;
  }

  if (!event.text) return false;

  const optionsText = pending.options
    .map((o, idx) => `${idx + 1} - ${o.serviceName} (vence ${formatExpiryShort(o.expiryDate)})`)
    .join('\n');

  const prompt = `A cliente está respondendo qual(is) aplicativo(s) deseja renovar com o comprovante enviado.
Opções disponíveis:
${optionsText}

Resposta da cliente: "${event.text}"

Identifique os números das opções (1-based) que a cliente escolheu. Se ela disser "todos" ou "os dois", inclua todas as opções correspondentes. Se a mensagem NÃO tiver relação com essa escolha, retorne "matched": false.
Responda APENAS JSON válido: {"matched": boolean, "selectedNumbers": number[]}`;

  const parsed = await callGeminiJson([{ text: prompt }]);
  if (!parsed?.matched || !Array.isArray(parsed.selectedNumbers) || parsed.selectedNumbers.length === 0) {
    return false;
  }

  const chosen = parsed.selectedNumbers
    .map((num: number) => pending.options[Number(num) - 1])
    .filter(Boolean);

  if (chosen.length === 0) return false;

  pendingPaymentSelections.delete(key);
  pendingPaymentSelections.delete(client.id);

  const renewed = await renewClientSubscriptions(client, chosen, pending.receiptMessageId, event.jid);
  await replyPrivate(event, buildFriendlyThankYou(client, renewed, pending.amount));
  console.log(`[Pagamento IA] ✅ Renovado após confirmação de ${client.client_name}: ${renewed.map((r) => r.serviceName).join(', ')}`);
  return true;
}

async function handleReceiptMedia(event: IncomingWhatsAppMessageEvent, client: any): Promise<boolean> {
  const hasImage = Boolean(event.imageBase64);
  const hasPdf = Boolean(event.documentBase64);
  if (!hasImage && !hasPdf) return false;

  const mediaKey = `${event.jid}:${event.rawMessage?.key?.id || event.timestampMs}`;
  if (processedReceiptKeys.has(mediaKey)) return true;

  const prompt = `Analise este arquivo (imagem ou PDF) enviado por uma cliente no WhatsApp.
Verifique se é um COMPROVANTE DE PAGAMENTO / PIX enviado para um dos proprietários autorizados:
- "Orion Saimon Magalhães Costa" (ou variações como Orion Saimon, Orion Magalhaes)
- "Iohanna Brena" (ou variações com Iohanna)

Regras:
1. Só marque "isValidReceipt": true se for claramente um comprovante de pagamento/transferência/PIX concluído E o recebedor/favorecido for Orion Saimon Magalhães Costa ou Iohanna Brena.
2. Extraia o valor numérico pago em reais (ex: 24.90, 16.90, 19.90, 44.80).

Responda APENAS JSON válido:
{"isValidReceipt": boolean, "recipientName": string | null, "amount": number | null}`;

  const mediaPart = hasPdf
    ? { inline_data: { mime_type: 'application/pdf', data: event.documentBase64 } }
    : { inline_data: { mime_type: event.imageMimeType || 'image/jpeg', data: event.imageBase64 } };

  const parsed = await callGeminiJson([{ text: prompt }, mediaPart]);
  if (!parsed?.isValidReceipt || typeof parsed?.amount !== 'number' || parsed.amount <= 0) {
    return false;
  }

  processedReceiptKeys.add(mediaKey);
  const amount = Number(parsed.amount);
  const receiptMessageId = event.rawMessage?.key?.id || undefined;
  const subs = parseClientSubscriptions(client);

  if (subs.length === 0) {
    await replyPrivate(
      event,
      `Recebi seu comprovante de R$ ${amount.toFixed(2).replace('.', ',')}, mas não encontrei assinaturas vinculadas ao seu cadastro. Vou verificar e já te respondo! 💜`
    );
    return true;
  }

  // Regra 1: R$ 24,00 a R$ 26,00 -> Viki Pass
  if (amount >= 24 && amount <= 26) {
    const vikiSub = subs.find((s) => s.canonicalKey === 'viki');
    if (vikiSub) {
      const renewed = await renewClientSubscriptions(client, [vikiSub], receiptMessageId, event.jid);
      await replyPrivate(event, buildFriendlyThankYou(client, renewed, amount));
      console.log(`[Pagamento IA] ✅ Viki renovado (R$ ${amount}) para ${client.client_name}.`);
      return true;
    }
  }

  // Regra 2: R$ 19,00 a R$ 21,00 -> iQIYI
  if (amount >= 19 && amount <= 21) {
    const iqiyiSub = subs.find((s) => s.canonicalKey === 'iqiyi');
    if (iqiyiSub) {
      const renewed = await renewClientSubscriptions(client, [iqiyiSub], receiptMessageId, event.jid);
      await replyPrivate(event, buildFriendlyThankYou(client, renewed, amount));
      console.log(`[Pagamento IA] ✅ iQIYI renovado (R$ ${amount}) para ${client.client_name}.`);
      return true;
    }
  }

  // Regra 3: R$ 16,00 a R$ 18,00 -> Apps desse valor (Kocowa, WeTV, Youku, DramaBox)
  if (amount >= 16 && amount <= 18) {
    const tierApps = subs
      .filter((s) => TIER_16_18_APPS.has(s.canonicalKey))
      .sort((a, b) => a.daysRemaining - b.daysRemaining);

    if (tierApps.length === 1) {
      const renewed = await renewClientSubscriptions(client, [tierApps[0]], receiptMessageId, event.jid);
      await replyPrivate(event, buildFriendlyThankYou(client, renewed, amount));
      console.log(`[Pagamento IA] ✅ ${tierApps[0].serviceName} renovado (R$ ${amount}) para ${client.client_name}.`);
      return true;
    }

    if (tierApps.length > 1) {
      const dueOrClosest = tierApps.filter((a) => a.daysRemaining <= 7);
      const candidates = dueOrClosest.length > 0 ? dueOrClosest : tierApps;

      pendingPaymentSelections.set(event.jid, {
        clientId: client.id,
        jid: event.jid,
        phoneDigits: event.phoneDigits,
        amount,
        receiptMessageId,
        options: candidates,
        createdAtMs: Date.now()
      });

      const optionsMsg = candidates
        .map((opt, idx) => {
          const statusTxt =
            opt.daysRemaining < 0
              ? `vencido há ${Math.abs(opt.daysRemaining)} dia(s)`
              : opt.daysRemaining === 0
                ? 'vence hoje'
                : `vence em ${opt.daysRemaining} dia(s) (${formatExpiryShort(opt.expiryDate)})`;
          return `*${idx + 1}* - ${opt.serviceName} (${statusTxt})`;
        })
        .join('\n');

      await replyPrivate(
        event,
        `Recebi seu comprovante de *R$ ${amount.toFixed(2).replace('.', ',')}*! 💜\n\nVi que você possui mais de um aplicativo nessa faixa de valor. Qual deles você gostaria de renovar?\n\n${optionsMsg}\n\nÉ só me responder o *número* ou o *nome* do aplicativo! 😊`
      );
      console.log(`[Pagamento IA] ❓ Perguntando app de R$ ${amount} para ${client.client_name}.`);
      return true;
    }
  }

  // Regra 4: Valor somado de vários apps (ex: Viki + iQIYI + Kocowa) com margem de ±R$ 2,00
  const matchingSubsets = findMatchingSubsets(subs, amount, 2.0);
  if (matchingSubsets.length > 0) {
    const bestSubset = matchingSubsets[0];
    const renewed = await renewClientSubscriptions(client, bestSubset, receiptMessageId, event.jid);
    await replyPrivate(event, buildFriendlyThankYou(client, renewed, amount));
    console.log(
      `[Pagamento IA] ✅ Combo/soma (R$ ${amount}) renovado para ${client.client_name}: ${renewed.map((r) => r.serviceName).join(', ')}`
    );
    return true;
  }

  await replyPrivate(
    event,
    `Recebi seu comprovante de *R$ ${amount.toFixed(2).replace('.', ',')}*! 🌸 Não consegui identificar automaticamente qual assinatura corresponde a esse valor, mas já deixei separado aqui para conferirmos rapidinho! 💜`
  );
  return true;
}

async function handlePrivatePaymentEvent(event: IncomingWhatsAppMessageEvent): Promise<void> {
  if (event.fromMe || !getGeminiApiKey()) return;
  if (!event.phoneDigits) return;

  const client = await findClientByPhone(event.phoneDigits);
  if (!client) return;

  if (event.imageBase64 || event.documentBase64) {
    await handleReceiptMedia(event, client);
    return;
  }

  if (event.text) {
    await handlePendingDisambiguationReply(event, client);
  }
}

export function initWhatsAppPaymentAi() {
  registerIncomingMessageHandler(handlePrivatePaymentEvent);
}
