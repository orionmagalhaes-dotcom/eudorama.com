import fs from 'fs';
import path from 'path';
import { getServerSupabase } from './supabaseServer.ts';
import { isAuthorizedAdminPhone, isBlockedAiPhone, mentionsNonMonthlyPlan } from './adminAccess.ts';
import {
  getChatLabelsForContact,
  getChatTranscript,
  getPhoneDigitsVariants,
  isAutomationPausedForContact,
  registerIncomingMessageHandler,
  replyToGroupMessage,
  sendWhatsAppTextMessage,
  type IncomingWhatsAppMessageEvent
} from './whatsappService.ts';
import { runVikiTvAutomationJob, type VikiTvModel } from './vikiTvAutomationWorker.ts';
import { runIqiyiTvAutomationJob } from './iqiyiTvAutomationWorker.ts';
import { callGeminiWithFallback, getGeminiApiKey } from './geminiClient.ts';
import { type GeminiFeatureKey } from './usageTracker.ts';
import { getServicePrice } from '../services/pricingConfig.ts';
import { hasPendingPaymentSelection } from './whatsappPaymentAi.ts';

const supabase = getServerSupabase();

const TV_URL_BY_MODEL: Record<VikiTvModel, string> = {
  samsung: 'https://www.viki.com/samsungtv',
  lg: 'https://www.viki.com/lgtv',
  android: 'https://www.viki.com/androidtv'
};

const privateCredCooldowns = new Map<string, number>();
const tvJobsInFlight = new Set<string>();

type PendingTvState = {
  tvCode: string;
  app: 'viki' | 'iqiyi' | null;
  tvModel: VikiTvModel | null;
  stage: 'need_app' | 'need_tv_model';
  createdAt: number;
};

const pendingTvRequests = new Map<string, PendingTvState>();
const PENDING_TV_TTL_MS = 4 * 60 * 1000;

const NON_TV_CODE_BLACKLIST = new Set([
  // Apps e planos
  'VIKI', 'VIKIPASS', 'RAKUTEN', 'IQIYI', 'IQYI', 'IQIY', 'IQUE', 'IQUI', 'OQIYI', 'OQYI',
  'WETV', 'KOCOWA', 'KOCOVA', 'DRAMABOX', 'DRAMA', 'YOUKU', 'YOKU', 'DORAMA', 'DORAMAS',
  'EUDORAMA', 'NETFLIX', 'DISNEY', 'PRIME', 'GLOBO', 'PASS', 'PLUS', 'VIP', 'COMBO',
  'MENSAL', 'ANUAL', 'PLANO', 'PLANOS', 'CONTA', 'CONTAS', 'ACESSO', 'ACESSOS', 'LOGIN', 'SENHA', 'EMAIL',
  // Marcas de TV, sistemas e interface
  'SAMSUNG', 'SANSUNG', 'LGTV', 'WEBOS', 'TIZEN', 'ANDROID', 'GOOGLE', 'ROKU', 'ROKUTV',
  'PHILIPS', 'PHILCO', 'TOSHIBA', 'SEMP', 'HISENSE', 'XIAOMI', 'MIBOX', 'TVBOX', 'FIRETV',
  'SONY', 'BRAVIA', 'PANASONIC', 'AOC', 'TCL', 'SMART', 'SMARTTV', 'CELULAR', 'IPHONE', 'TABLET',
  'HDMI', 'HDMI1', 'HDMI2', 'HDMI3', 'HDMI4', 'WIFI', 'REDE', 'TELA', 'CODIGO', 'ENTRAR', 'SAIR',
  'ERRO', 'ERROR', 'FREE', 'HOME', 'MENU', 'PLAY', 'STORE', 'SIGNIN', 'SIGNOUT',
  // Palavras comuns em português de 4 a 8 letras
  'PAGUEI', 'PAGO', 'PAGAR', 'VALOR', 'PRECO', 'RECIBO', 'PIX', 'RENOVAR', 'RENOVEI', 'ATIVAR', 'ATIVEI',
  'QUERO', 'ESSE', 'ESSA', 'ESSES', 'ESSAS', 'DOIS', 'TRES', 'TODOS', 'TODAS', 'TUDO', 'NADA',
  'AQUI', 'AGORA', 'HOJE', 'ONTEM', 'AMANHA', 'SEMANA', 'MESES', 'DIAS', 'HORA', 'HORAS',
  'CERTO', 'CERTA', 'OKAY', 'OKKK', 'SIMM', 'SIMMM', 'NAOO', 'OBGD', 'OBGDA', 'OBRIGADA', 'OBRIGADO',
  'VALEU', 'BOMDIA', 'BOATARDE', 'BOANOITE', 'AMEM', 'AJUDA', 'FAVOR', 'TRAVOU', 'PAROU', 'CAIU',
  'VOLTOU', 'ABRIU', 'FECHOU', 'RUIM', 'OTIMO', 'OTIMA', 'MUITO', 'MAIS', 'MENOS', 'AINDA', 'DEPOIS',
  'ANTES', 'FICAR', 'FICA', 'TENHO', 'TINHA', 'ESTAO', 'ESTA', 'COMO', 'QUAL', 'QUAIS', 'QUANDO', 'ONDE'
]);

const KNOWN_PRICE_DIGITS = new Set(['1690', '1990', '2490', '2990', '3490', '3990', '2000', '2500', '1700', '1500']);

function isValidTvActivationCode(rawCode: string | null | undefined, sourceText?: string): boolean {
  const clean = String(rawCode || '').replace(/[\s-]/g, '').trim();
  if (!/^[a-zA-Z0-9]{4,8}$/.test(clean)) return false;
  const upper = clean.toUpperCase();
  if (NON_TV_CODE_BLACKLIST.has(upper)) return false;
  if (/^(202\d|203\d)$/.test(clean)) return false; // Anos
  if (KNOWN_PRICE_DIGITS.has(clean)) return false; // Preços sem vírgula
  if (/^(.)\1+$/.test(upper)) return false; // Caracteres repetidos (KKKK, 1111)

  if (sourceText) {
    const rawTokens = sourceText
      .replace(/[-–—]/g, '')
      .split(/\s+/)
      .map((t) => t.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, ''));
    const existsAsToken = rawTokens.some((t) => t.toUpperCase() === upper);
    if (!existsAsToken) return false;

    // Se a mensagem tem várias palavras e o candidato é composto só de letras (sem números),
    // exige exatamente 5-6 letras (padrão Viki) e que não seja uma palavra comum minúscula no meio de frase
    const wordCount = sourceText.trim().split(/\s+/).length;
    if (wordCount >= 3 && !/\d/.test(clean)) {
      if (clean.length < 5 || clean.length > 6) return false;
    }
  }
  return true;
}

const CLIENT_LEARNINGS_FILE = path.resolve(process.cwd(), 'artifacts/client-ai-learnings.json');
const ADMIN_LEARNINGS_FILE = path.resolve(process.cwd(), 'artifacts/admin-ai-learnings.json');
const SUPABASE_CLIENT_LEARNINGS_KEY = 'client_ai_context_learnings_v1';
let clientLearningsSynced = false;

type ClientContextLearning = {
  id: string;
  text: string;
  createdAt: string;
};

function loadClientContextLearnings(): ClientContextLearning[] {
  try {
    if (!fs.existsSync(CLIENT_LEARNINGS_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(CLIENT_LEARNINGS_FILE, 'utf-8'));
    return Array.isArray(parsed) ? parsed.filter((x) => x && typeof x.text === 'string') : [];
  } catch {
    return [];
  }
}

function saveClientContextLearnings(items: ClientContextLearning[]) {
  try {
    const dir = path.dirname(CLIENT_LEARNINGS_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const trimmed = items.slice(-50);
    const tmp = `${CLIENT_LEARNINGS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2), 'utf-8');
    fs.renameSync(tmp, CLIENT_LEARNINGS_FILE);
    void supabase
      .from('history_settings')
      .upsert({ key: SUPABASE_CLIENT_LEARNINGS_KEY, value: JSON.stringify(trimmed) }, { onConflict: 'key' })
      .then(() => { }, () => { });
  } catch { }
}

async function syncClientContextLearningsFromSupabase(): Promise<void> {
  if (clientLearningsSynced) return;
  clientLearningsSynced = true;
  try {
    const { data, error } = await supabase
      .from('history_settings')
      .select('value')
      .eq('key', SUPABASE_CLIENT_LEARNINGS_KEY)
      .maybeSingle();
    if (error || !data?.value) return;
    const remote = JSON.parse(String(data.value));
    if (!Array.isArray(remote)) return;
    const local = loadClientContextLearnings();
    const seen = new Set(local.map((i) => i.text.trim().toLowerCase()));
    const merged = [...local];
    for (const item of remote) {
      const txt = String(item?.text || '').trim();
      if (!txt || seen.has(txt.toLowerCase())) continue;
      seen.add(txt.toLowerCase());
      merged.push({ id: String(item.id || `${Date.now()}`), text: txt, createdAt: String(item.createdAt || new Date().toISOString()) });
    }
    if (merged.length > local.length) {
      saveClientContextLearnings(merged);
    }
  } catch { }
}

function recordClientContextLearning(hintText: string) {
  const clean = String(hintText || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  if (clean.length < 8) return;
  const items = loadClientContextLearnings();
  const norm = clean.toLowerCase();
  if (items.some((i) => i.text.toLowerCase() === norm || norm.includes(i.text.toLowerCase()))) return;
  items.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, text: clean, createdAt: new Date().toISOString() });
  saveClientContextLearnings(items);
  console.log(`[Privado IA] 🧠 Novo padrão contextual aprendido: "${clean}"`);
}

function formatClientLearningsPromptBlock(): string {
  const lines: string[] = [];
  for (const item of loadClientContextLearnings().slice(-25)) {
    lines.push(`- [Contexto clientes]: ${item.text}`);
  }
  try {
    if (fs.existsSync(ADMIN_LEARNINGS_FILE)) {
      const adminLearnings = JSON.parse(fs.readFileSync(ADMIN_LEARNINGS_FILE, 'utf-8'));
      if (Array.isArray(adminLearnings)) {
        for (const item of adminLearnings.slice(-20)) {
          const t = String(item?.text || '').trim();
          if (!t) continue;
          if (/iohanna|lucro|receita|gasto|ec2|financeir/i.test(t)) continue;
          if (/cliente|contexto|atendimento|amig[aá]vel|objetiv|eudorama|pix|tv|senha|vencimento/i.test(t)) {
            lines.push(`- [Diretriz Orion]: ${t}`);
          }
        }
      }
    }
  } catch { }
  return lines.length > 0 ? lines.join('\n') : '- Seja sempre simpática, objetiva e baseada estritamente no contexto e nos dados deste número.';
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

function isSubscriptionActiveNow(startDate: string, duration: number, toleranceRaw?: string): boolean {
  const expiry = new Date(startDate);
  if (Number.isNaN(expiry.getTime())) return false;
  expiry.setDate(expiry.getDate() + (duration || 1) * 30);
  const now = new Date();
  const expDay = new Date(expiry);
  expDay.setHours(0, 0, 0, 0);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  if (Math.ceil((expDay.getTime() - today.getTime()) / (1000 * 60 * 60 * 24)) >= 0) return true;
  if (toleranceRaw) {
    const tol = new Date(toleranceRaw);
    if (!Number.isNaN(tol.getTime())) {
      tol.setHours(23, 59, 59, 999);
      return tol.getTime() >= now.getTime();
    }
  }
  return false;
}

function getAssignedCredentialId(manualCreds: Record<string, string> | null | undefined, serviceName: string): string | null {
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

async function findActiveClientByPhone(phoneDigits: string): Promise<any | null> {
  if (!phoneDigits || phoneDigits.length < 10) return null;
  const variants = new Set(getPhoneDigitsVariants(phoneDigits));
  const { data, error } = await supabase
    .from('clients')
    .select('id,client_name,phone_number,client_password,purchase_date,subscriptions,duration_months,deleted,manual_credentials,game_progress')
    .eq('deleted', false);
  if (error || !Array.isArray(data)) return null;

  return (
    data.find((row: any) => {
      const p = String(row.phone_number || '').trim();
      if (!p) return false;
      return getPhoneDigitsVariants(p).some((v) => variants.has(v));
    }) || null
  );
}

async function getActiveServicesAndCredentialsForClient(client: any): Promise<
  Array<{ serviceName: string; canonicalKey: string; email: string; password: string }>
> {
  const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  const activeServices: string[] = [];
  const seenKeys = new Set<string>();

  for (const sub of subs) {
    const parts = sub.split('|');
    const name = (parts[0] || '').trim();
    const startDate = parts[1] || '';
    const duration = parseInt(parts[3] || String(client.duration_months || 1)) || 1;
    const tol = parts[4] || '';
    if (!name || !isSubscriptionActiveNow(startDate, duration, tol)) continue;
    const key = getCanonicalServiceKey(name);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      activeServices.push(name);
    }
  }

  if (activeServices.length === 0) return [];

  const { data: credsData } = await supabase
    .from('credentials')
    .select('id,service,email,password,published_at,is_visible')
    .eq('is_visible', true);
  const allCreds = (credsData || []).filter((c: any) => !String(c.email || '').toLowerCase().includes('demo'));

  const result: Array<{ serviceName: string; canonicalKey: string; email: string; password: string }> = [];
  let manualUpdated = false;
  const nextManual: Record<string, string> = { ...(client.manual_credentials || {}) };

  for (const serviceName of activeServices) {
    const canonicalKey = getCanonicalServiceKey(serviceName);
    const serviceCreds = allCreds.filter((c: any) => getCanonicalServiceKey(c.service) === canonicalKey);
    if (serviceCreds.length === 0) continue;

    const assignedId = getAssignedCredentialId(nextManual, serviceName);
    let chosen = assignedId ? serviceCreds.find((c: any) => c.id === assignedId) : null;

    if (!chosen) {
      chosen = serviceCreds[0];
      nextManual[canonicalKey] = chosen.id;
      nextManual[serviceName] = chosen.id;
      manualUpdated = true;
    }

    result.push({
      serviceName,
      canonicalKey,
      email: chosen.email,
      password: chosen.password
    });
  }

  if (manualUpdated && client.id) {
    try {
      await supabase.from('clients').update({ manual_credentials: nextManual }).eq('id', client.id);
    } catch { }
  }

  return result;
}

async function callGeminiJson(parts: any[], feature: GeminiFeatureKey, maxOutputTokens = 750): Promise<any | null> {
  const res = await callGeminiWithFallback({
    feature,
    parts,
    temperature: 0.15,
    maxOutputTokens,
    jsonMode: true
  });
  return res.ok ? res.json ?? null : null;
}

function isAutomatedSystemOutgoingText(text: string): boolean {
  const t = String(text || '');
  return /🌸|🍿|📱✨|📺✨|Pagamento de \*R\$|Recebi a foto|Recebi o código|dados de acesso|promoção especial|Passando para lembrar|sua assinatura do/i.test(
    t
  );
}

export function stripRoboticSignOff(text: string): string {
  return String(text || '')
    .replace(
      /(?:\s*\n+\s*|\s+)(?:com\s+carinho|com\s+amor|atenciosamente|abra[çc]os?|um\s+abra[çc]o|beijos?|bjs|att\.?)[\s,:-]*(?:orion(?:\s+saimon)?|equipe\s+eudorama|eudorama)?[\s!.,💜💖🌸✨😊🥰❤️]*$/i,
      ''
    )
    .trim();
}

export function isOngoingConversationContext(
  lastMessageMinutesAgo: number | null,
  hasRecentGreeting: boolean
): boolean {
  if (hasRecentGreeting) return true;
  return lastMessageMinutesAgo !== null && lastMessageMinutesAgo <= 180;
}

function buildRecentConversationBlock(event: IncomingWhatsAppMessageEvent): {
  transcriptText: string;
  lastOutgoingMinutesAgo: number | null;
  lastAiOutgoingMinutesAgo: number | null;
  lastHumanAttendantMinutesAgo: number | null;
  lastHumanAttendantTs: number;
  lastMessageMinutesAgo: number | null;
  hasRecentGreeting: boolean;
  recentClientMediaMinutesAgo: number | null;
  labels: string[];
} {
  const msgs = getChatTranscript(event.jid || event.phoneDigits);
  const labels = getChatLabelsForContact(event.jid || event.phoneDigits);
  let lastOutgoingTs = 0;
  let lastAiOutgoingTs = 0;
  let lastHumanAttendantTs = 0;
  let lastClientMediaTs = 0;
  let lastAnyMsgTs = 0;
  let hasRecentGreeting = false;

  const recentSlice = msgs.slice(-8);
  const now = Date.now();
  for (const m of recentSlice) {
    if (m.fromMe && now - m.timestampMs <= 6 * 3600 * 1000) {
      if (/^\s*(?:oi+|ol[aá]+|bom\s+dia|boa\s+tarde|boa\s+noite)\b/i.test(String(m.text || ''))) {
        hasRecentGreeting = true;
      }
    }
  }

  for (const m of msgs) {
    if (m.timestampMs > lastAnyMsgTs) lastAnyMsgTs = m.timestampMs;
    if (m.fromMe) {
      if (m.timestampMs > lastOutgoingTs) lastOutgoingTs = m.timestampMs;
      const isHumanVoice = Boolean(m.mediaLabel && /áudio/i.test(m.mediaLabel));
      const isHumanText = !isAutomatedSystemOutgoingText(m.text || '');
      if (isHumanVoice || isHumanText) {
        if (m.timestampMs > lastHumanAttendantTs) lastHumanAttendantTs = m.timestampMs;
      } else if (m.timestampMs > lastAiOutgoingTs) {
        lastAiOutgoingTs = m.timestampMs;
      }
    } else if (m.mediaLabel && /imagem|documento|pdf/i.test(m.mediaLabel)) {
      if (m.timestampMs > lastClientMediaTs) lastClientMediaTs = m.timestampMs;
    }
  }

  const lastOutgoingMinutesAgo = lastOutgoingTs > 0 ? Math.max(0, Math.round((now - lastOutgoingTs) / 60_000)) : null;
  const lastAiOutgoingMinutesAgo = lastAiOutgoingTs > 0 ? Math.max(0, Math.round((now - lastAiOutgoingTs) / 60_000)) : null;
  const lastHumanAttendantMinutesAgo =
    lastHumanAttendantTs > 0 ? Math.max(0, Math.round((now - lastHumanAttendantTs) / 60_000)) : null;
  const lastMessageMinutesAgo = lastAnyMsgTs > 0 ? Math.max(0, Math.round((now - lastAnyMsgTs) / 60_000)) : null;
  const recentClientMediaMinutesAgo =
    lastClientMediaTs > 0 ? Math.max(0, Math.round((now - lastClientMediaTs) / 60_000)) : null;

  if (msgs.length === 0) {
    return {
      transcriptText: '(Sem mensagens anteriores gravadas nesta sessão)',
      lastOutgoingMinutesAgo,
      lastAiOutgoingMinutesAgo,
      lastHumanAttendantMinutesAgo,
      lastHumanAttendantTs,
      lastMessageMinutesAgo,
      hasRecentGreeting,
      recentClientMediaMinutesAgo,
      labels
    };
  }

  const transcriptText = msgs
    .slice(-22)
    .map((m) => {
      const brTime = new Date(m.timestampMs - 3 * 3600 * 1000).toISOString().slice(5, 16).replace('T', ' ');
      const who = m.fromMe
        ? isAutomatedSystemOutgoingText(m.text || '') && !(m.mediaLabel && /áudio/i.test(m.mediaLabel))
          ? 'EuDorama (Mensagem Automática)'
          : 'EuDorama (Atendente Humano)'
        : 'Cliente';
      const content = [m.mediaLabel, m.text, m.aiSummary ? `[${m.aiSummary}]` : ''].filter(Boolean).join(' ');
      return `[${brTime}] ${who}: ${content.slice(0, 360)}`;
    })
    .join('\n');

  return {
    transcriptText,
    lastOutgoingMinutesAgo,
    lastAiOutgoingMinutesAgo,
    lastHumanAttendantMinutesAgo,
    lastHumanAttendantTs,
    lastMessageMinutesAgo,
    hasRecentGreeting,
    recentClientMediaMinutesAgo,
    labels
  };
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

async function executeTvAutomationJob(params: {
  event: IncomingWhatsAppMessageEvent;
  client: any;
  app: 'viki' | 'iqiyi';
  tvCode: string;
  tvModel: VikiTvModel;
  sourceLabel: string;
}): Promise<boolean> {
  const { event, client, app, tvCode, tvModel, sourceLabel } = params;
  const clientCreds = await getActiveServicesAndCredentialsForClient(client);
  const targetCred = clientCreds.find((c) => c.canonicalKey === app);
  const appLabel = app === 'viki' ? 'Viki Pass' : 'iQIYI';

  if (!targetCred) {
    await replyPrivate(
      event,
      `Recebi ${sourceLabel} com o código *${tvCode}* do *${appLabel}*, mas não encontrei uma assinatura ativa do ${appLabel} no seu cadastro. Se você renovou agora há pouco, aguarde um instante ou me avise por aqui! 💜`
    );
    return true;
  }

  const dedupeKey = `${client.id}:${app}:${tvCode.toUpperCase()}`;
  if (tvJobsInFlight.has(dedupeKey)) return true;
  tvJobsInFlight.add(dedupeKey);

  const modelLabel = app === 'viki' ? ` (${tvModel.toUpperCase()})` : '';
  await replyPrivate(
    event,
    `Recebi ${sourceLabel}! 📱✨\nIdentifiquei o código *${tvCode}* para o *${appLabel}*${modelLabel}.\n\nJá estou conectando sua TV automaticamente, aguarde alguns segundinhos... ⏳`
  );

  void (async () => {
    try {
      const requestId = `wa-${app}-tv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      let finalStatus: string = 'failed';
      let finalMessage = '';

      if (app === 'viki') {
        await runVikiTvAutomationJob(
          {
            requestId,
            tvModel,
            tvUrl: TV_URL_BY_MODEL[tvModel],
            tvCode: tvCode.toLowerCase(),
            credentialEmail: targetCred.email,
            credentialPassword: targetCred.password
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
            credentialEmail: targetCred.email,
            credentialPassword: targetCred.password
          },
          (st) => {
            finalStatus = st.status;
            finalMessage = st.message;
          }
        );
      }

      if (finalStatus === 'success') {
        await replyPrivate(
          event,
          `✅ Pronto! Sua TV foi conectada com sucesso no *${appLabel}*! Bom dorama! 🍿💜`
        );
        console.log(`[Privado IA] ✅ TV conectada (${appLabel} | ${tvCode}) para ${client.client_name}.`);
      } else {
        await replyPrivate(
          event,
          `⚠️ Não consegui concluir a conexão automática da TV com o código *${tvCode}* (${finalMessage || 'código expirado ou erro temporário'}).\nSe o código na TV mudou, pode mandar a foto ou digitar o novo código por aqui! 📲`
        );
        console.warn(`[Privado IA] ❌ Falha TV (${appLabel} | ${tvCode}) para ${client.client_name}:`, finalMessage);
      }
    } finally {
      tvJobsInFlight.delete(dedupeKey);
    }
  })();

  return true;
}

async function handleTvPhotoFlow(event: IncomingWhatsAppMessageEvent, client: any): Promise<boolean> {
  if (!event.imageBase64 || event.mediaHandled) return false;

  const captionLower = String(event.text || '').toLowerCase();
  if (
    captionLower &&
    /\b(pix|comprovante|paguei|pago|transfer[eê]ncia|recibo|pagamento|r\$)\b/i.test(captionLower) &&
    !/\b(tv|c[oó]digo|cod|conectar|tela)\b/i.test(captionLower)
  ) {
    return false;
  }

  const { transcriptText, lastMessageMinutesAgo, hasRecentGreeting } = buildRecentConversationBlock(event);
  const isOngoingChat = isOngoingConversationContext(lastMessageMinutesAgo, hasRecentGreeting);
  const prompt = `Contexto recente da conversa:\n${transcriptText}\n\nAnalise a imagem enviada agora pela cliente no WhatsApp.
Classifique em EXATAMENTE UM "screenType":
1. "viki_sair": A imagem mostra uma tela do aplicativo Rakuten Viki na TV (ex.: menu, perfil, configurações ou conta já logada no Viki) onde existe na parte inferior um botão escrito "Sair" (ou "Sign Out" / "Desconectar"), SEM exibir código curto de pareamento.
2. "viki_entrar": A imagem mostra a tela inicial/de acesso do Rakuten Viki na TV onde existe um botão escrito "Entrar" (ou "Iniciar sessão" / "Log in" / "Sign in"), SEM exibir código curto de pareamento ainda.
3. "tv_code": A foto mostra literalmente a tela de login/pareamento de uma TV exibindo um código curto de ativação (4-8 letras/números) junto de instruções como viki.com/samsungtv, viki.com/lgtv, viki.com/androidtv, iq.com/tv ou QR Code de login na TV.
4. "other": Comprovantes PIX, prints de conversa, telas de erro/loja de aplicativos ("app indisponível"), cenas/capas de doramas ou qualquer outra tela.

Regras adicionais:
- "app": "viki" (tela AZUL/escura da Rakuten Viki / viki.com) ou "iqiyi" (tela escura/verde/branca iQIYI / iq.com/tv) ou null.
- Se "tv_code" e "viki", "tvModel": "samsung" (/samsungtv), "lg" (/lgtv), senão "android".
- Se "tv_code", "tvCode": SOMENTE o código alfanumérico de ativação (4-8 caracteres, NUNCA o nome do app ou da marca).
Legenda da imagem: "${event.text || ''}"
JSON: {"screenType": "tv_code"|"viki_sair"|"viki_entrar"|"other", "app": "viki"|"iqiyi"|null, "tvModel": "samsung"|"lg"|"android"|null, "tvCode": string|null}`;

  const parsed = await callGeminiJson([
    { text: prompt },
    {
      inline_data: {
        mime_type: event.imageMimeType || 'image/jpeg',
        data: event.imageBase64
      }
    }
  ], 'privado_tv');

  if (parsed?.screenType === 'viki_sair') {
    event.mediaHandled = true;
    const firstName = String(client.client_name || '').trim().split(' ')[0];
    const intro = isOngoingChat || !firstName ? 'Vi aqui na foto da sua TV' : `Oi, ${firstName}! Vi aqui na foto da sua TV`;
    await replyPrivate(
      event,
      `${intro} que o Viki ainda aparece com o botão *Sair* na parte de baixo da tela. 😊\n\nPor favor, clique nesse botão *Sair* usando o controle da TV e me mande uma nova foto da tela logo em seguida para eu continuar a conexão! 📺✨`
    );
    console.log(`[Privado IA] 📺 Botão "Sair" identificado na foto do Viki para ${client.client_name}.`);
    return true;
  }

  if (parsed?.screenType === 'viki_entrar') {
    event.mediaHandled = true;
    const firstName = String(client.client_name || '').trim().split(' ')[0];
    const intro = isOngoingChat || !firstName ? 'Perfeito! Agora aparece o botão *Entrar*' : `Oi, ${firstName}! Agora aparece o botão *Entrar*`;
    await replyPrivate(
      event,
      `${intro} aí na tela do Viki. 😊\n\nClique nesse botão *Entrar* com o controle remoto (se pedir, escolha entrar com código / vincular TV) e me mande uma nova foto da tela com o código que aparecer para eu conectar sua TV na hora! 📺💜`
    );
    console.log(`[Privado IA] 📺 Botão "Entrar" identificado na foto do Viki para ${client.client_name}.`);
    return true;
  }

  if (parsed?.screenType !== 'tv_code' || !parsed?.app || !parsed?.tvCode) return false;

  const app = parsed.app === 'viki' ? 'viki' : parsed.app === 'iqiyi' ? 'iqiyi' : null;
  const tvCode = String(parsed.tvCode || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
  if (!app || !isValidTvActivationCode(tvCode)) return false;

  event.mediaHandled = true;
  pendingTvRequests.delete(client.id);
  const tvModel: VikiTvModel =
    parsed.tvModel === 'samsung' || parsed.tvModel === 'lg' || parsed.tvModel === 'android'
      ? parsed.tvModel
      : 'android';

  return executeTvAutomationJob({
    event,
    client,
    app,
    tvCode,
    tvModel,
    sourceLabel: 'a foto da sua TV'
  });
}

function detectAppFromText(text: string): 'viki' | 'iqiyi' | null {
  const lower = text.toLowerCase();
  if (/\bviki\b/.test(lower)) return 'viki';
  if (/\b(iqiyi|iqyi|iqi)\b/.test(lower)) return 'iqiyi';
  return null;
}

function detectAnyCanonicalAppFromText(text: string): string | null {
  const lower = text.toLowerCase();
  if (/\bviki\b/.test(lower)) return 'viki';
  if (/\b(iqiyi|iqyi|iqi)\b/.test(lower)) return 'iqiyi';
  if (/\bkocowa\b/.test(lower)) return 'kocowa';
  if (/\bwetv\b/.test(lower)) return 'wetv';
  if (/\bdramabox\b/.test(lower)) return 'dramabox';
  if (/\byouku\b/.test(lower)) return 'youku';
  return null;
}

function detectTvModelFromText(text: string): VikiTvModel | null {
  const lower = text.toLowerCase();
  if (/\bsamsung\b/.test(lower)) return 'samsung';
  if (/\blg\b/.test(lower)) return 'lg';
  if (/\b(android|google\s*tv|tcl|philips|sony|semp|toshiba|aoc|philco|xiaomi|mi\s*box|tv\s*box|fire\s*tv|firestick|multilaser|hisense|roku)\b/.test(lower)) {
    return 'android';
  }
  return null;
}

function extractCandidateTvTokensFromText(text: string): string[] {
  return text
    .replace(/[-–—]/g, '')
    .split(/\s+/)
    .map((t) => t.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, ''))
    .filter((t) => isValidTvActivationCode(t, text));
}

function shouldRunContextualClientAi(
  text: string,
  hasPendingTv: boolean,
  lastAiOutgoingMinutesAgo: number | null
): boolean {
  const clean = text.trim();
  if (clean.length < 2) return false;
  if (hasPendingTv) return true;

  // Cortesia/confirmações curtas isoladas ou apenas nome de um app -> silêncio imediato!
  if (
    /^(?:oi+|ol[aá]+|bom\s+dia|boa\s+tarde|boa\s+noite|ok+|okay|certo|t[aá]\s*bom|beleza|entendi|obrigad[oa]+|obgd[oa]?|valeu|am[eé]m|sim+|n[aã]o+|pronto|feito|viki(?:\s+pass)?|iqiyi|iqyi|wetv|kocowa\+?|dramabox|youku|os\s+dois|todos?)[\s!.,?🌸💜❤️👍🙏]*$/i.test(
      clean
    )
  ) {
    return false;
  }

  const candidateCodes = extractCandidateTvTokensFromText(clean);
  const isStandaloneValidCode = clean.split(/\s+/).length === 1 && candidateCodes.length === 1;
  const hasExplicitTvCodeIntent =
    candidateCodes.length > 0 && /\b(c[oó]digo|cod|conectar|parear|ativar|viki\.com|iq\.com)\b/i.test(clean);
  const hasCredOrAccountQuestionSignal =
    /\b(venc\w*|validade|expir\w*|renova\w*|quando|que\s+dia|dia\s+(?:de\s+|que\s+)?pagar|pagar|pagamento|quais\s+(?:s[aã]o\s+)?(?:os\s+)?(?:meus?\s+|seus?\s+|voc[êe]s?\s+)?(?:apps?|aplicativos?|planos?|assinaturas?|valores?|pre[çc]os?|op[çc][õo]es)|apps?\s+(?:que\s+)?(?:voc[êe]s?|eu)\s+(?:t[êe]m|trabalha\w*|tenho)|cat[aá]logo|tabela|qual\s+(?:[eé]\s+)?(?:o\s+|a\s+)?(?:meu|minha|chave|pix|valor|pre[çc]o|meio|forma|data|dia)|aplicativos?\s+que\s+tenho|meus?\s+apps?|minha\s+assinatura|est[aá]\s+em\s+dia|quantos?\s+dias\s+faltam|falta\s+quanto|acabou|encerrou|ativo|e-?mail|senha|login|meus?\s+acessos?|dados\s+(?:de\s+acesso|do\s+pix|para\s+pagar|para\s+entrar)|credencia\w*|esqueci\s+a?\s*senha|eudorama(?:\.com)?|painel|site|plataforma|4\s*d[ií]gitos|quatro\s*d[ií]gitos|minha\s+conta|entrar\s+n[oa]|conectar\s+no\s+celular|pix|meio\s+de\s+pagamento|forma\s+de\s+pagamento|como\s+(?:pag\w*|entr\w*|acess\w*)|valor\w*|pre[çc]o\w*|quanto\s+(?:custa|[eé]|fica|t[aá]|pago|seria|d[aá]|falta)|(?:manda|envia|passa)\s+(?:o|os|a|as)?\s*(?:do|da|de)?\s*(?:viki|iqiyi|iqyi|kocowa|wetv|dramabox|youku))\b/i.test(
      clean
    );

  const mentionsAppWithRequest =
    Boolean(detectAnyCanonicalAppFromText(clean)) &&
    (clean.includes('?') ||
      /\b(qual|quando|como|onde|manda|envia|passa|preciso|quero|esqueci|login|senha|e-?mail|acesso|vence|vencimento|valor|pre[çc]o|pagar|ativo|entra|entrar)\b/i.test(clean));

  const isRecentAiFollowUp =
    lastAiOutgoingMinutesAgo !== null &&
    lastAiOutgoingMinutesAgo <= 10 &&
    clean.split(/\s+/).length >= 2;

  return isStandaloneValidCode || hasExplicitTvCodeIntent || hasCredOrAccountQuestionSignal || mentionsAppWithRequest || isRecentAiFollowUp;
}

async function handleUnifiedClientTextFlow(
  event: IncomingWhatsAppMessageEvent,
  client: any,
  queryText: string
): Promise<boolean> {
  const clean = String(queryText || '').trim();
  if (!clean) return false;
  if (hasPendingPaymentSelection(event.phoneDigits, event.jid)) return false;

  const ctx = buildRecentConversationBlock(event);

  // Limpa estado pendente de TV se expirou OU se um atendente humano falou manualmente depois que a pergunta foi feita
  const existingPending = pendingTvRequests.get(client.id);
  if (existingPending) {
    const expired = Date.now() - existingPending.createdAt > PENDING_TV_TTL_MS;
    const humanIntervenedAfter = ctx.lastHumanAttendantTs > existingPending.createdAt + 2000;
    const codeActuallyInvalid = !isValidTvActivationCode(existingPending.tvCode);
    if (expired || humanIntervenedAfter || codeActuallyInvalid) {
      pendingTvRequests.delete(client.id);
    }
  }

  const pendingTv = pendingTvRequests.get(client.id) || null;

  // Se a cliente acabou de enviar imagem/PDF (ex: comprovante PIX há <= 2 min) e escreveu apenas nome de app/valor, nunca interceptar aqui
  if (
    !pendingTv &&
    ctx.recentClientMediaMinutesAgo !== null &&
    ctx.recentClientMediaMinutesAgo <= 2 &&
    clean.length <= 30 &&
    !/\b(senha|login|e-?mail|quando\s+vence)\b/i.test(clean)
  ) {
    return false;
  }

  if (!shouldRunContextualClientAi(clean, Boolean(pendingTv), ctx.lastAiOutgoingMinutesAgo)) {
    return false;
  }

  const ownSubs = buildClientOwnMonthlySubsSummary(client);
  const creds = await getActiveServicesAndCredentialsForClient(client);
  const firstName = String(client.client_name || 'Dorameira').trim().split(' ')[0];
  const phoneDigitsOnly = String(client.phone_number || event.phoneDigits || '').replace(/\D/g, '');
  const last4Digits = phoneDigitsOnly.slice(-4);
  const panelPassword = String(client.client_password || '').trim();
  const panelAccessInfo = [
    `- Site/Painel da cliente: https://eudorama.com`,
    `- 4 últimos dígitos para acessar: ${last4Digits || 'não disponível'}`,
    panelPassword
      ? `- Senha atual cadastrada no painel eudorama.com: \`${panelPassword}\``
      : `- Senha no painel eudorama.com: ainda não definida (no primeiro acesso, após digitar os 4 últimos dígitos \`${last4Digits}\`, o site pede para ela criar uma senha de no mínimo 4 dígitos na hora)`
  ].join('\n');

  const subsLines = ownSubs.map((s) => {
    const expBr = s.expiryDate.toLocaleDateString('pt-BR');
    const paidBr = !Number.isNaN(new Date(s.paidAtStr).getTime())
      ? new Date(s.paidAtStr).toLocaleDateString('pt-BR')
      : '-';
    const unitPrice = getServicePrice(s.serviceName, 1);
    const priceBr = unitPrice.toFixed(2).replace('.', ',');
    const statusTxt =
      s.daysRemaining > 0
        ? `ativo (faltam ${s.daysRemaining} dia(s))`
        : s.daysRemaining === 0
          ? 'vence HOJE'
          : `vencido há ${Math.abs(s.daysRemaining)} dia(s)`;
    const tolTxt = s.toleranceStr ? ` | tolerância até ${new Date(s.toleranceStr).toLocaleDateString('pt-BR')}` : '';
    return `- ${s.serviceName}: vence/renova em ${expBr} (${statusTxt}, valor mensal de renovação: R$ ${priceBr}, último pagamento em ${paidBr}${tolTxt})`;
  });

  const activeCredsDetailed =
    creds.length > 0
      ? creds.map((c) => `- ${c.serviceName}: e-mail \`${c.email}\` | senha \`${c.password}\``).join('\n')
      : 'nenhum';

  const pendingBlock = pendingTv
    ? `\nESTADO PENDENTE DE CONEXÃO DE TV: há poucos instantes a cliente enviou o código validado "${pendingTv.tvCode}" e perguntamos ${pendingTv.stage === 'need_app' ? 'qual é o aplicativo (Viki Pass ou iQIYI)' : 'qual é a marca da TV para o Viki Pass (Samsung, LG ou Android TV)'}. Verifique se a nova mensagem dela responde DIRETAMENTE a essa pergunta; se ela mudou de assunto, reclamou de problema ou está falando de outra coisa, retorne "action": "none"!\n`
    : '';

  const isOngoingChat = isOngoingConversationContext(ctx.lastMessageMinutesAgo, ctx.hasRecentGreeting);

  const prompt = `Você é o atendimento super acolhedor, simpático e natural da *EuDorama* conversando no WhatsApp com a cliente *${firstName}* (${client.phone_number}).
Hoje é ${new Date().toLocaleDateString('pt-BR')}. Etiquetas do chat: [${ctx.labels.join(', ') || 'nenhuma'}].${ctx.lastHumanAttendantMinutesAgo !== null ? ` Última mensagem de ATENDENTE HUMANO há ${ctx.lastHumanAttendantMinutesAgo} min.` : ''}
Estado do diálogo agora: ${isOngoingChat ? 'CONVERSA JÁ EM ANDAMENTO (NÃO comece com "Oi, ' + firstName + '", "Olá, ' + firstName + '" nem saudações repetidas — responda direto na continuação natural do papo!)' : 'INÍCIO DE CONVERSA OU RETOMADA APÓS HORAS (pode usar uma saudação leve e simpática, sem parecer robô)'}.

=== APRENDIZADO CONTÍNUO DE CONTEXTO E DIRETRIZES ===
${formatClientLearningsPromptBlock()}

=== HISTÓRICO RECENTE DA CONVERSA (ATÉ 22 MENSAGENS — LEIA COM ATENÇÃO TOTAL!) ===
${ctx.transcriptText}
${pendingBlock}
=== NOVA MENSAGEM DA CLIENTE ===
"${clean}"

=== DADOS EXCLUSIVOS PUXADOS DO SISTEMA PARA O NÚMERO ${client.phone_number} ===
Assinaturas mensais (${ownSubs.length}):
${subsLines.join('\n') || 'nenhuma'}

Credenciais ativas vinculadas ao cadastro dela:
${activeCredsDetailed}

Acesso ao Painel EuDorama (para ver logins, senhas e lista de doramas no site):
${panelAccessInfo}

=== CATÁLOGO E VALORES MENSAIS OFICIAIS DA EUDORAMA ===
- *Viki Pass*: R$ 24,90/mês
- *iQIYI*: R$ 19,90/mês
- *WeTV, Kocowa+, DramaBox e Youku*: R$ 16,90/mês cada
(Todos legendados em português, sem anúncios, funcionando no celular ou TV, com acesso garantido.)

=== MEIO DE PAGAMENTO OFICIAL DA EUDORAMA (PIX) ===
- Chave Pix: CPF 02446198325
- Favorecido/Nome: Orion Saimon Magalhães
- Após o pagamento, a cliente pode enviar o comprovante (imagem ou PDF) aqui mesmo no WhatsApp.

SUA MISSÃO: entender o contexto real da conversa e escolher EXATAMENTE UMA ação abaixo. Na dúvida, escolha SEMPRE "none" (ficar em silêncio para o humano atender)!

1. "none" (FICAR 100% EM SILÊNCIO — USE EM TODOS ESTES CASOS):
   - Quando um ATENDENTE HUMANO está conversando ativamente com a cliente (ex: trocando áudios/mensagens nos últimos minutos, tirando dúvida técnica, negociando promoção/combo específico fora do padrão) e a mensagem da cliente faz parte desse diálogo humano;
   - Quando a cliente está relatando um problema técnico, reclamando ou comentando algo sobre a TV/celular/app SEM enviar um código real de ativação (ex.: "minha smart TV da AOC Roku não tem mais o app IQIYI", "fica ruim assistir pelo celular", "a TV saiu da conta", "está travando", "não consigo baixar");
   - Quando a cliente apenas citou o nome de um aplicativo ("IQIYI", "Viki", "os dois") após mandar comprovante PIX ou respondendo cobrança/promoção;
   - Quando a resposta já foi enviada nas últimas mensagens acima (zero repetição!).

2. "connect_tv":
   - SOMENTE quando a cliente estiver genuinamente querendo logar/ativar o app na TV AGORA e:
     (a) enviou na mensagem um CÓDIGO REAL DE ATIVAÇÃO exibido na tela da TV (4 a 8 caracteres alfanuméricos como "tun7dr", "aakekx", "x8p4k2" — NUNCA confunda o nome de um app como "IQIYI"/"VIKI", marca de TV como "ROKU"/"AOC"/"SAMSUNG", valor ou palavra em português com um código!), OU
     (b) está respondendo diretamente ao ESTADO PENDENTE DE CONEXÃO DE TV acima informando o app ("viki" ou "iqiyi") ou a marca da TV ("samsung", "lg" ou "android").

3. "send_credentials":
   - Quando a cliente pedir SOMENTE o login / e-mail / senha / credencial de acesso de algum aplicativo que ela tenha ATIVO acima (ex: "qual meu login e senha do Viki?", "me manda o email e senha do Kocowa", "esqueci minha senha do WeTV", "me manda meus dados de acesso") e os acessos ainda não acabaram de ser enviados logo acima.
   - Se ela pediu uma credencial de um app específico que NÃO está na lista "Credenciais ativas vinculadas ao cadastro dela", NÃO use "send_credentials" — use "answer_account_question" explicando de forma amigável que esse app não consta ativo na conta dela no momento.
   - Se ela pedir acesso ao painel *eudorama.com* (não a um app específico) ou fizer pergunta mista (ex: "me manda a senha do Viki e quando vence"), use "answer_account_question" com os dados exatos acima!

4. "answer_account_question":
   - Quando o contexto mostrar que a cliente está perguntando sobre:
     (a) Quando terá que pagar / data de vencimento / renovação ou quais apps possui ativos (use os dados exatos acima);
     (b) Quais aplicativos a EuDorama tem / valores dos planos ou renovação dela (use os valores exatos listados acima);
     (c) E-mail e senha de um app ativo junto com outra dúvida (somente dos apps ativos dela acima, NUNCA exponha credencial de app não ativo);
     (d) Como entrar / fazer login no painel *https://eudorama.com* (passe exatamente o link https://eudorama.com, os 4 últimos dígitos do WhatsApp dela e a senha cadastrada do painel ou instrução de criar na hora se estiver sem senha);
     (e) Meio de pagamento / chave PIX (informe a chave CPF *02446198325* no nome de *Orion Saimon Magalhães*, e diga que basta enviar o comprovante aqui mesmo após pagar).
   - TOM DE VOZ OBRIGATÓRIO para "replyText": seja super amigável, carinhosa e natural como uma pessoa real atendendo no WhatsApp — NUNCA soe como robô, NUNCA use frases engessadas ("Prezada", "Seguem seus dados abaixo", "Estou à disposição para eventuais dúvidas"), NUNCA termine com assinatura ou despedida formal como "Com carinho, Orion", "Atenciosamente" ou "Equipe EuDorama" (especialmente se a conversa já tem contexto!), e SE O DIÁLOGO JÁ ESTIVER EM ANDAMENTO, NÃO repita "Oi, ${firstName}" / "Olá, ${firstName}"! Seja direta, clara e objetiva (até 6 linhas curtas).

5. Campo "learnedContextHint":
   - Se você identificou na mensagem/conversa uma forma nova ou coloquial útil de como clientes perguntam algo (sem incluir nomes, telefones, senhas ou dados pessoais!), preencha uma regra genérica curta (ex: "Quando a cliente pergunta 'que dia acerto' ou 'dia do acerto', refere-se à data de vencimento/pagamento da assinatura"). Caso contrário, retorne null.

Responda APENAS JSON válido:
{
  "action": "none" | "connect_tv" | "send_credentials" | "answer_account_question",
  "tvCode": string | null,
  "app": "viki" | "iqiyi" | "kocowa" | "wetv" | "dramabox" | "youku" | null,
  "tvModel": "samsung" | "lg" | "android" | null,
  "replyText": string | null,
  "learnedContextHint": string | null
}`;

  const parsed = await callGeminiJson([{ text: prompt }], 'privado_credenciais', 650);
  if (typeof parsed?.learnedContextHint === 'string' && parsed.learnedContextHint.trim()) {
    recordClientContextLearning(parsed.learnedContextHint.trim());
  }
  if (!parsed?.action || parsed.action === 'none') {
    if (pendingTv) pendingTvRequests.delete(client.id);
    return false;
  }

  // AÇÃO 1: CONECTAR TV (com validação rígida anti-falso-positivo em TypeScript!)
  if (parsed.action === 'connect_tv') {
    const rawCandidateCode = parsed.tvCode || pendingTv?.tvCode || null;
    const cleanedCode = String(rawCandidateCode || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
    const cameFromPending = Boolean(pendingTv && cleanedCode.toUpperCase() === pendingTv.tvCode.toUpperCase());

    if (!isValidTvActivationCode(cleanedCode, cameFromPending ? undefined : clean)) {
      console.log(`[Privado IA] 🛑 Código de TV rejeitado pela validação estrita ("${cleanedCode}") na msg: "${clean}"`);
      pendingTvRequests.delete(client.id);
      return false;
    }

    const app: 'viki' | 'iqiyi' | null =
      parsed.app === 'viki' || parsed.app === 'iqiyi'
        ? parsed.app
        : pendingTv?.app || detectAppFromText(clean);
    const tvModel: VikiTvModel | null =
      parsed.tvModel === 'samsung' || parsed.tvModel === 'lg' || parsed.tvModel === 'android'
        ? parsed.tvModel
        : pendingTv?.tvModel || detectTvModelFromText(clean);

    // Se a cliente só tem 1 entre Viki/iQIYI ativo no cadastro e não especificou qual app, já infere pelo cadastro dela!
    let resolvedApp = app;
    if (!resolvedApp) {
      const activeTvApps = creds
        .map((c) => c.canonicalKey)
        .filter((k): k is 'viki' | 'iqiyi' => k === 'viki' || k === 'iqiyi');
      if (activeTvApps.length === 1) {
        resolvedApp = activeTvApps[0];
      }
    }

    if (!resolvedApp) {
      pendingTvRequests.set(client.id, {
        tvCode: cleanedCode,
        app: null,
        tvModel,
        stage: 'need_app',
        createdAt: Date.now()
      });
      await replyPrivate(
        event,
        `Recebi o código *${cleanedCode}*! 📺\nÉ para conectar no *Viki Pass* ou no *iQIYI*?`
      );
      return true;
    }

    if (resolvedApp === 'viki' && !tvModel) {
      pendingTvRequests.set(client.id, {
        tvCode: cleanedCode,
        app: 'viki',
        tvModel: null,
        stage: 'need_tv_model',
        createdAt: Date.now()
      });
      await replyPrivate(
        event,
        `Qual é a *marca da sua TV* para eu conectar o *Viki Pass* (código *${cleanedCode}*)? (Ex: Samsung, LG, TCL, Android TV)`
      );
      return true;
    }

    pendingTvRequests.delete(client.id);
    return executeTvAutomationJob({
      event,
      client,
      app: resolvedApp,
      tvCode: cleanedCode,
      tvModel: tvModel || 'android',
      sourceLabel: 'o código da sua TV'
    });
  }

  // AÇÃO 2: ENVIAR CREDENCIAIS
  if (parsed.action === 'send_credentials') {
    const lastAt = privateCredCooldowns.get(client.id) || 0;
    if (Date.now() - lastAt < 60 * 1000) return false;
    if (creds.length === 0) return false;

    const requestedApp = parsed.app || detectAnyCanonicalAppFromText(clean);
    const filteredCreds = requestedApp
      ? creds.filter((c) => c.canonicalKey === requestedApp)
      : creds;
    if (requestedApp && filteredCreds.length === 0) {
      return false;
    }
    const targetCreds = filteredCreds.length > 0 ? filteredCreds : creds;

    privateCredCooldowns.set(client.id, Date.now());
    const blocks = targetCreds.map(
      (c) => `🎬 *${c.serviceName}*\n📧 E-mail: \`${c.email}\`\n🔑 Senha: \`${c.password}\``
    );
    const credIntro = isOngoingChat
      ? `Aqui estão seus acessos certinhos: 🌸`
      : `Oi, ${firstName}! Aqui estão os seus acessos certinhos: 🌸`;
    await replyPrivate(
      event,
      `${credIntro}\n\n${blocks.join('\n\n')}`
    );
    console.log(`[Privado IA] 🔑 Credenciais enviadas para ${client.client_name} (${targetCreds.length} apps).`);
    return true;
  }

  // AÇÃO 3: RESPONDER DÚVIDA OBJETIVA SOBRE A CONTA DELA
  if (parsed.action === 'answer_account_question' && String(parsed.replyText || '').trim()) {
    const lastAt = privateCredCooldowns.get(client.id) || 0;
    if (Date.now() - lastAt < 15 * 1000) return false;

    const rawReply = String(parsed.replyText).trim();
    const finalReply = ctx.transcriptText && !ctx.transcriptText.startsWith('(Sem mensagens')
      ? stripRoboticSignOff(rawReply) || rawReply
      : rawReply;
    privateCredCooldowns.set(client.id, Date.now());
    await replyPrivate(event, finalReply);
    console.log(`[Privado IA] 📋 Dúvida contextual respondida para ${client.client_name}.`);
    return true;
  }

  return false;
}

async function transcribeClientAudio(event: IncomingWhatsAppMessageEvent): Promise<string> {
  if (!event.audioBase64) return '';
  const apiKey = getGeminiApiKey();
  if (!apiKey) return '';
  const res = await callGeminiWithFallback({
    feature: 'privado_credenciais',
    parts: [
      { text: 'Transcreva fielmente em português o que a cliente falou neste áudio de WhatsApp. Retorne apenas a transcrição.' },
      { inlineData: { mimeType: event.audioMimeType || 'audio/ogg', data: event.audioBase64 } }
    ],
    temperature: 0.1,
    maxOutputTokens: 300,
    jsonMode: false
  });
  return res.ok ? String(res.text || '').replace(/\s+/g, ' ').trim() : '';
}

function buildClientOwnMonthlySubsSummary(client: any): Array<{
  serviceName: string;
  startDateStr: string;
  paidAtStr: string;
  expiryDate: Date;
  daysRemaining: number;
  toleranceStr: string;
}> {
  const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  const out: Array<{
    serviceName: string;
    startDateStr: string;
    paidAtStr: string;
    expiryDate: Date;
    daysRemaining: number;
    toleranceStr: string;
  }> = [];

  for (const s of subs) {
    const p = s.split('|');
    const serviceName = String(p[0] || '').trim();
    const startDateStr = String(p[1] || '').trim();
    const duration = parseInt(p[3] || String(client.duration_months || 1)) || 1;
    // Garante estritamente apenas assinaturas mensais da própria cliente (1 mês = 30 dias, igual ao AdminPanel)
    if (duration > 1 || !serviceName || !startDateStr) continue;
    const expiryDate = new Date(startDateStr);
    if (Number.isNaN(expiryDate.getTime())) continue;
    expiryDate.setDate(expiryDate.getDate() + duration * 30);

    const now = new Date();
    const todayMid = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const expMid = new Date(expiryDate.getFullYear(), expiryDate.getMonth(), expiryDate.getDate()).getTime();
    const daysRemaining = Math.round((expMid - todayMid) / 86400_000);

    out.push({
      serviceName,
      startDateStr,
      paidAtStr: String(p[5] || startDateStr).trim(),
      expiryDate,
      daysRemaining,
      toleranceStr: String(p[4] || '').trim()
    });
  }
  return out;
}

const REACTIVATION_CATALOG_APPS: Array<{ canonicalKey: string; serviceName: string }> = [
  { canonicalKey: 'viki', serviceName: 'Viki Pass' },
  { canonicalKey: 'iqiyi', serviceName: 'iQIYI' },
  { canonicalKey: 'wetv', serviceName: 'WeTV' },
  { canonicalKey: 'kocowa', serviceName: 'Kocowa+' },
  { canonicalKey: 'dramabox', serviceName: 'DramaBox' },
  { canonicalKey: 'youku', serviceName: 'Youku' }
];

export function computeReactivationDiscountQuote(selectedAppKeys: string[]): {
  items: Array<{ canonicalKey: string; serviceName: string; regularPrice: number }>;
  count: number;
  discountPercent: number;
  subtotal: number;
  discountedTotal: number;
  savings: number;
} | null {
  const seen = new Set<string>();
  const items: Array<{ canonicalKey: string; serviceName: string; regularPrice: number }> = [];
  for (const rawKey of selectedAppKeys || []) {
    const k = getCanonicalServiceKey(rawKey);
    if (!k || seen.has(k)) continue;
    const found = REACTIVATION_CATALOG_APPS.find((a) => a.canonicalKey === k);
    if (!found) continue;
    seen.add(k);
    items.push({
      canonicalKey: found.canonicalKey,
      serviceName: found.serviceName,
      regularPrice: getServicePrice(found.serviceName, 1)
    });
  }
  if (items.length === 0) return null;

  const count = items.length;
  const discountPercent = count === 1 ? 25 : count === 2 ? 35 : 45;
  const subtotal = Math.round(items.reduce((acc, item) => acc + item.regularPrice, 0) * 100) / 100;
  const discountedTotal = Math.round(subtotal * (1 - discountPercent / 100) * 100) / 100;
  const savings = Math.round((subtotal - discountedTotal) * 100) / 100;

  return {
    items,
    count,
    discountPercent,
    subtotal,
    discountedTotal,
    savings
  };
}

async function findReactivationExClientByPhone(phoneDigits: string): Promise<any | null> {
  if (!phoneDigits || phoneDigits.length < 10) return null;
  const variants = new Set(getPhoneDigitsVariants(phoneDigits));
  const { data, error } = await supabase
    .from('clients')
    .select('id,client_name,phone_number,deleted,game_progress,subscriptions')
    .eq('deleted', true);
  if (error || !Array.isArray(data)) return null;

  return (
    data.find((row: any) => {
      const p = String(row.phone_number || '').trim();
      if (!p) return false;
      return getPhoneDigitsVariants(p).some((v) => variants.has(v));
    }) || null
  );
}

async function handleReactivationExClientFlow(
  event: IncomingWhatsAppMessageEvent,
  exClient: any,
  queryText: string
): Promise<boolean> {
  const gp = exClient?.game_progress || {};
  if (!gp._reactivation_campaign_sent_at) return false;
  const clean = String(queryText || '').trim();
  if (!clean || clean.length < 2) return false;

  const ctx = buildRecentConversationBlock(event);
  if (ctx.lastHumanAttendantMinutesAgo !== null && ctx.lastHumanAttendantMinutesAgo <= 5) {
    return false;
  }

  const firstName = String(exClient.client_name || '').trim().split(' ')[0];
  const isOngoingChat = isOngoingConversationContext(ctx.lastMessageMinutesAgo, ctx.hasRecentGreeting);
  const catalogLines = REACTIVATION_CATALOG_APPS.map(
    (a) => `- ${a.serviceName} (chave "${a.canonicalKey}"): R$ ${getServicePrice(a.serviceName, 1).toFixed(2).replace('.', ',')}/mês`
  ).join('\n');

  const prompt = `Você é o atendimento acolhedor e humano da *EuDorama* no WhatsApp falando com a ex-cliente *${firstName || 'Dorameira'}*.
Ela recebeu a primeira mensagem da nossa campanha promocional de retorno ("Você teria interesse em saber mais sobre a nossa promoção?") e respondeu agora.
Estado do diálogo: ${isOngoingChat ? 'CONVERSA JÁ EM ANDAMENTO (não repita "Oi/Olá" no começo)' : 'RETOMADA (pode cumprimentar com leveza)'}.

Histórico recente:
${ctx.transcriptText}

Nova mensagem dela:
"${clean}"

Valores mensais atuais sem desconto:
${catalogLines}

Regras de interpretação ("intent"):
1. "interested_general": quando ela responder qualquer coisa demonstrando interesse ou abertura para saber sobre a promoção (ex.: "sim", "tenho interesse", "quero", "quanto é", "quais os valores", "como funciona", "me explica", "pode falar", "quero saber", "oi, tenho sim", "gostaria") SEM ainda especificar quais apps quer.
2. "selected_apps": quando ela responder citando quais aplicativos tem interesse ou quer contratar (1, 2, 3 ou mais apps entre: viki, iqiyi, wetv, kocowa, dramabox, youku). Preencha "selectedApps" com as chaves exatas!
3. "question_pix": quando ela pedir a chave PIX ou forma de pagamento após ver a proposta.
4. "none": quando não for resposta à promoção, quando ela recusar ("não tenho interesse"), ou quando um atendente humano já estiver conduzindo.

Responda APENAS JSON válido:
{
  "intent": "interested_general" | "selected_apps" | "question_pix" | "none",
  "selectedApps": Array<"viki"|"iqiyi"|"wetv"|"kocowa"|"dramabox"|"youku">
}`;

  const parsed = await callGeminiJson([{ text: prompt }], 'privado_credenciais', 350);
  const intent = String(parsed?.intent || 'none');
  if (intent === 'none') return false;

  const lastAt = privateCredCooldowns.get(exClient.id) || 0;
  if (Date.now() - lastAt < 10 * 1000) return false;
  privateCredCooldowns.set(exClient.id, Date.now());

  const greet = !isOngoingChat && firstName ? `Oi, ${firstName}! ` : '';

  if (intent === 'interested_general') {
    const pricesBlock = REACTIVATION_CATALOG_APPS.map(
      (a) => `🌸 *${a.serviceName}:* R$ ${getServicePrice(a.serviceName, 1).toFixed(2).replace('.', ',')}/mês`
    ).join('\n');

    await replyPrivate(
      event,
      `${greet}Que alegria falar com você novamente! 💖✨\n\nHoje os valores mensais atuais das nossas assinaturas (sem desconto) são:\n\n${pricesBlock}\n\nQuais desses aplicativos você tem interesse? Assim que você escolher os apps, eu já aplico o desconto especial no valor para você! 😊`
    );
    console.log(`[Privado IA] 🎁 Valores atuais enviados para ex-cliente ${exClient.client_name} (pós-1ª msg promo).`);
    return true;
  }

  if (intent === 'selected_apps') {
    const selectedKeys: string[] = Array.isArray(parsed?.selectedApps) ? parsed.selectedApps : [];
    const quote = computeReactivationDiscountQuote(selectedKeys);
    if (!quote) return false;

    const itemsLines = quote.items
      .map((i) => `• *${i.serviceName}* (R$ ${i.regularPrice.toFixed(2).replace('.', ',')})`)
      .join('\n');
    const subFmt = quote.subtotal.toFixed(2).replace('.', ',');
    const totalFmt = quote.discountedTotal.toFixed(2).replace('.', ',');
    const savingsFmt = quote.savings.toFixed(2).replace('.', ',');

    await replyPrivate(
      event,
      `${greet}Ótima escolha! 💜\n\n${itemsLines}\n\n💰 Valor normal: ~R$ ${subFmt}~\n🎁 *Desconto especial de ${quote.discountPercent}%* (-R$ ${savingsFmt})\n✨ *Total com desconto: R$ ${totalFmt}*\n\nSe quiser ativar agora, é só fazer o PIX na chave *CPF 02446198325* (em nome de *Orion Saimon Magalhães*) e mandar o comprovante aqui mesmo! Qualquer dúvida estou por aqui. 😊🍿`
    );
    console.log(
      `[Privado IA] 🎁 Orçamento com ${quote.discountPercent}% OFF enviado para ${exClient.client_name}: ${quote.items.map((i) => i.serviceName).join(', ')} → R$ ${totalFmt}`
    );
    return true;
  }

  if (intent === 'question_pix') {
    await replyPrivate(
      event,
      `${greet}Nossa chave PIX é o *CPF 02446198325*, em nome de *Orion Saimon Magalhães*. 💜\n\nAssim que fizer o pagamento, é só enviar o comprovante aqui mesmo para eu liberar seu acesso! 😊`
    );
    return true;
  }

  return false;
}

async function handlePrivateMessageAi(event: IncomingWhatsAppMessageEvent): Promise<void> {
  if (event.fromMe || !getGeminiApiKey()) return;
  if (!event.phoneDigits || isAuthorizedAdminPhone(event.phoneDigits) || isBlockedAiPhone(event.phoneDigits)) return;
  await syncClientContextLearningsFromSupabase();
  if (isAutomationPausedForContact(event.phoneDigits, event.jid)) {
    console.log(`[Privado IA] ⏸️ Conversa pausada pela etiqueta "pause" (${event.phoneDigits}) — permanecendo em silêncio.`);
    return;
  }
  if (mentionsNonMonthlyPlan(event.text)) {
    console.log(`[Privado IA] 🤫 Assunto referente a conta não mensal (${event.phoneDigits}) — permanecendo em silêncio.`);
    return;
  }

  const client = await findActiveClientByPhone(event.phoneDigits);
  if (!client) {
    const exClient = await findReactivationExClientByPhone(event.phoneDigits);
    if (exClient) {
      let exText = String(event.text || '').trim();
      if (!exText && event.audioBase64) {
        exText = await transcribeClientAudio(event);
        if (mentionsNonMonthlyPlan(exText)) return;
      }
      if (exText) {
        await handleReactivationExClientFlow(event, exClient, exText);
      }
    }
    return;
  }

  // Se o cliente possui APENAS assinaturas não mensais (duration > 1), a IA permanece em silêncio
  const rawSubs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
  if (rawSubs.length > 0 && rawSubs.every((s) => (parseInt(s.split('|')[3] || String(client.duration_months || 1)) || 1) > 1)) {
    console.log(`[Privado IA] 🤫 Cliente ${client.client_name} possui apenas contas não mensais — permanecendo em silêncio.`);
    return;
  }

  if (event.imageBase64) {
    const handledPhoto = await handleTvPhotoFlow(event, client);
    if (handledPhoto) return;
  }

  let effectiveText = String(event.text || '').trim();
  if (!effectiveText && event.audioBase64) {
    effectiveText = await transcribeClientAudio(event);
    if (mentionsNonMonthlyPlan(effectiveText)) return;
  }

  if (effectiveText) {
    const textEvent = effectiveText === event.text ? event : { ...event, text: effectiveText };
    await handleUnifiedClientTextFlow(textEvent, client, effectiveText);
  }
}

export function initWhatsAppPrivateAi() {
  void syncClientContextLearningsFromSupabase();
  registerIncomingMessageHandler(handlePrivateMessageAi);
}
