import { createClient } from '@supabase/supabase-js';
import {
  getPhoneDigitsVariants,
  getWhatsAppStatus,
  registerIncomingMessageHandler,
  replyToGroupMessage,
  sendWhatsAppTextMessage,
  type IncomingWhatsAppMessageEvent
} from './whatsappService.ts';
import { getServicePrice } from '../services/pricingConfig.ts';
import { recordGeminiUsage } from './usageTracker.ts';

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

const CANONICAL_TO_NAME: Record<string, string> = {
  viki: 'Viki Pass',
  iqiyi: 'IQIYI',
  wetv: 'WeTV',
  kocowa: 'Kocowa+',
  dramabox: 'DramaBox',
  youku: 'Youku'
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

function isSelfChatEvent(event: IncomingWhatsAppMessageEvent): boolean {
  if (!event.fromMe) return false;
  if (!event.jid || event.jid.endsWith('@g.us')) return false;
  const myPhone = String(getWhatsAppStatus().userPhone || '').replace(/\D/g, '');
  if (!myPhone || !event.phoneDigits) return false;
  const myVariants = new Set(getPhoneDigitsVariants(myPhone));
  return getPhoneDigitsVariants(event.phoneDigits).some((v) => myVariants.has(v));
}

async function replySelf(event: IncomingWhatsAppMessageEvent, text: string) {
  const clean = text.trim();
  recentSentAiTexts.set(clean, Date.now());
  for (const [k, ts] of recentSentAiTexts.entries()) {
    if (Date.now() - ts > 60_000) recentSentAiTexts.delete(k);
  }

  selfChatHistory.push({ role: 'assistant', text: clean, ts: Date.now() });
  while (selfChatHistory.length > 12) selfChatHistory.shift();

  const res = await replyToGroupMessage(event.jid, clean);
  if (res.messageId) {
    sentAiMsgIds.add(res.messageId);
    if (sentAiMsgIds.size > 200) {
      const first = sentAiMsgIds.values().next().value;
      if (first) sentAiMsgIds.delete(first);
    }
    return;
  }
  if (!res.success && event.phoneDigits) {
    const fallback = await sendWhatsAppTextMessage(event.phoneDigits, clean);
    if (fallback.messageId) sentAiMsgIds.add(fallback.messageId);
  }
}

async function callGeminiAdminJson(prompt: string): Promise<any | null> {
  const apiKey = getGeminiApiKey();
  if (!apiKey) return null;

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 500,
        responseMimeType: 'application/json'
      }
    })
  });

  const data: any = await res.json().catch(() => ({}));
  recordGeminiUsage({
    feature: 'privado_credenciais',
    promptTokens: data?.usageMetadata?.promptTokenCount,
    candidatesTokens: data?.usageMetadata?.candidatesTokenCount,
    is429: res.status === 429
  });
  if (!res.ok) return null;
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

  // Se houver exatamente 1 ativo e outros na lixeira, prioriza o ativo
  const activeMatches = matches.filter((m) => !m.deleted);
  if (activeMatches.length === 1) return activeMatches;
  if (activeMatches.length > 1) return activeMatches;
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

    // Resolve ou atribui a credencial com menos clientes ativos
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

  await replySelf(
    event,
    `Feito! Cadastro de *${client.client_name || 'Sem nome'}* (${client.phone_number}) atualizado:\n\n${summaryLines.join('\n\n')}`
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

async function executeCalculateCommission(
  event: IncomingWhatsAppMessageEvent,
  params: {
    clientName?: string | null;
    phoneSuffix?: string | null;
    apps: string[];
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
    await replySelf(event, 'Quais aplicativos ela renovou para eu calcular a divisão (70% / 30%)?');
    return;
  }

  const pctA = Number(params.splitPrimary || 70);
  const pctB = Number(params.splitSecondary || (100 - pctA));

  let totalGross = 0;
  let totalA = 0;
  let totalB = 0;

  const lines = appKeys.map((k) => {
    const name = CANONICAL_TO_NAME[k] || k;
    const price = getServicePrice(name, 1);
    const valA = Number(((price * pctA) / 100).toFixed(2));
    const valB = Number((price - valA).toFixed(2));
    totalGross += price;
    totalA += valA;
    totalB += valB;
    return `• *${name}* (R$ ${price.toFixed(2).replace('.', ',')}) → *${pctA}%*: R$ ${valA.toFixed(2).replace('.', ',')} | *${pctB}%*: R$ ${valB.toFixed(2).replace('.', ',')}`;
  });

  const header = clientLabel ? `Cálculo da divisão para *${clientLabel}*:` : 'Cálculo da divisão de ganhos:';
  await replySelf(
    event,
    `${header}\n\n${lines.join('\n')}\n\n💰 *Total bruto:* R$ ${totalGross.toFixed(2).replace('.', ',')}\n📊 *${pctA}%:* *R$ ${totalA.toFixed(2).replace('.', ',')}*\n📊 *${pctB}%:* *R$ ${totalB.toFixed(2).replace('.', ',')}*`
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

  // Limpa histórico antigo (> 30 min)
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
- "get_credential": consultar e-mail/senha de credencial(is) de uma cliente.
- "get_expiry": consultar quando vence(m) a(s) conta(s)/assinatura(s) de uma cliente.
- "calculate_commission": calcular divisão de ganhos/comissão (ex: 70%/30%) sobre apps renovados.
- "clarify": se faltar alguma informação importante ou houver dúvida sobre o que o Admin quer.
- "general_reply": apenas se for uma saudação ou pergunta geral que não precisa de ação no banco.

Responda APENAS JSON válido:
{
  "action": "add_app" | "renew_app" | "remove_app" | "get_credential" | "get_expiry" | "calculate_commission" | "clarify" | "general_reply",
  "clientName": string | null,
  "phoneSuffix": string | null,
  "apps": Array<"viki" | "iqiyi" | "wetv" | "kocowa" | "dramabox" | "youku">,
  "durationMonths": number | null,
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
      await replySelf(event, parsed.replyText || 'Não entendi bem o pedido. Pode me dizer o nome ou final do número da cliente e o que deseja fazer?');
      return;
    }
    case 'calculate_commission': {
      await executeCalculateCommission(event, {
        clientName,
        phoneSuffix,
        apps,
        splitPrimary: parsed.splitPrimary,
        splitSecondary: parsed.splitSecondary
      });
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
  }
}

export function initWhatsAppAdminSelfAi() {
  registerIncomingMessageHandler(handleSelfChatMessage);
}
