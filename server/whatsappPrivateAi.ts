import { createClient } from '@supabase/supabase-js';
import {
  getPhoneDigitsVariants,
  registerIncomingMessageHandler,
  replyToGroupMessage,
  sendWhatsAppTextMessage,
  type IncomingWhatsAppMessageEvent
} from './whatsappService.ts';
import { runVikiTvAutomationJob, type VikiTvModel } from './vikiTvAutomationWorker.ts';
import { runIqiyiTvAutomationJob } from './iqiyiTvAutomationWorker.ts';
import { recordGeminiUsage, type GeminiFeatureKey } from './usageTracker.ts';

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
const PENDING_TV_TTL_MS = 10 * 60 * 1000;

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
    .select('id,client_name,phone_number,subscriptions,duration_months,deleted,manual_credentials')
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
    await supabase.from('clients').update({ manual_credentials: nextManual }).eq('id', client.id).catch(() => {});
  }

  return result;
}

async function callGeminiJson(parts: any[], feature: GeminiFeatureKey): Promise<any | null> {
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
        maxOutputTokens: 300,
        responseMimeType: 'application/json'
      }
    })
  });

  const data: any = await res.json().catch(() => ({}));
  recordGeminiUsage({
    feature,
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

  const prompt = `Analise a imagem enviada no WhatsApp.
1. "isTvCodeScreen": true SOMENTE se mostrar tela de TV/aparelho pedindo código de login/ativação (4-8 letras/números). Comprovantes PIX/cenas = false.
2. "app": "viki" (tela AZUL, viki.com/samsung|lgtv|androidtv ou logo Viki) ou "iqiyi" (NUNCA azul, geralmente escura/verde/branca, iq.com/tv ou logo iQIYI).
3. Se "viki", "tvModel": "samsung" (/samsung), "lg" (/lg), senão "android".
4. "tvCode": 4-8 letras/números sem espaço/hífen.
Legenda: "${event.text || ''}"
JSON: {"isTvCodeScreen": boolean, "app": "viki"|"iqiyi"|null, "tvModel": "samsung"|"lg"|"android"|null, "tvCode": string|null}`;

  const parsed = await callGeminiJson([
    { text: prompt },
    {
      inline_data: {
        mime_type: event.imageMimeType || 'image/jpeg',
        data: event.imageBase64
      }
    }
  ], 'privado_tv');

  if (!parsed?.isTvCodeScreen || !parsed?.app || !parsed?.tvCode) return false;

  const app = parsed.app === 'viki' ? 'viki' : parsed.app === 'iqiyi' ? 'iqiyi' : null;
  const tvCode = String(parsed.tvCode || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
  if (!app || !/^[a-zA-Z0-9]{4,8}$/.test(tvCode)) return false;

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

function detectTvModelFromText(text: string): VikiTvModel | null {
  const lower = text.toLowerCase();
  if (/\bsamsung\b/.test(lower)) return 'samsung';
  if (/\blg\b/.test(lower)) return 'lg';
  if (/\b(android|google\s*tv|tcl|philips|sony|semp|toshiba|aoc|philco|xiaomi|mi\s*box|tv\s*box|fire\s*tv|firestick|multilaser|hisense|roku)\b/.test(lower)) {
    return 'android';
  }
  return null;
}

function extractStrictTvCodeTokens(text: string): string[] {
  const tokens = text
    .replace(/[-–—]/g, '')
    .split(/\s+/)
    .map((t) => t.replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, ''))
    .filter((t) => /^[a-zA-Z0-9]{4,8}$/.test(t) && (/\d/.test(t) || t === t.toUpperCase()));
  return tokens;
}

function tryParseTvCodeLocally(text: string): { tvCode: string; app: 'viki' | 'iqiyi' | null; tvModel: VikiTvModel | null } | null {
  const trimmed = text.trim();
  const compact = trimmed.replace(/[\s-]/g, '');
  if (/^[a-zA-Z0-9]{4,8}$/.test(compact) && (/\d/.test(compact) || compact === compact.toUpperCase())) {
    return { tvCode: compact, app: null, tvModel: null };
  }

  const app = detectAppFromText(trimmed);
  const tvModel = detectTvModelFromText(trimmed);
  const tokens = extractStrictTvCodeTokens(trimmed);
  // Ignora palavras de marca em caixa alta (ex: LG, TV, VIKI, IQIYI, SAMSUNG)
  const codeCandidates = tokens.filter((t) => !/^(VIKI|IQIYI|IQYI|TV|LG|TCL|SONY|AOC|PASS|PLUS|VIP)$/i.test(t));

  if (app && codeCandidates.length === 1) {
    return { tvCode: codeCandidates[0], app, tvModel };
  }
  return null;
}

function looksLikeTvCodeMessage(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 4 || trimmed.length > 180) return false;

  const compact = trimmed.replace(/[\s-]/g, '');
  if (/^[a-zA-Z0-9]{4,8}$/.test(compact) && (/\d/.test(compact) || compact === compact.toUpperCase())) {
    return true;
  }

  const hasTvContext = /\b(tv|c[oó]digo|cod|conectar|ativar|viki|iqiyi|iqyi|iqi|tela|apareceu|samsung|lg|android)\b/i.test(trimmed);
  const tokens = extractStrictTvCodeTokens(trimmed).filter(
    (t) => !/^(VIKI|IQIYI|IQYI|TV|LG|TCL|SONY|AOC|PASS|PLUS|VIP)$/i.test(t)
  );
  return hasTvContext && tokens.length > 0;
}

async function handleTvTextFlow(event: IncomingWhatsAppMessageEvent, client: any): Promise<boolean> {
  const text = String(event.text || '').trim();
  if (!text) return false;

  const existing = pendingTvRequests.get(client.id);
  if (existing && Date.now() - existing.createdAt > PENDING_TV_TTL_MS) {
    pendingTvRequests.delete(client.id);
  }

  const pending = pendingTvRequests.get(client.id);

  // 1. Se a cliente está respondendo à pergunta de app ou marca da TV
  if (pending) {
    if (pending.stage === 'need_app') {
      let app = detectAppFromText(text);
      let tvModel = detectTvModelFromText(text);

      if (!app) {
        const parsed = await callGeminiJson([
          {
            text: `A cliente enviou antes o código de TV "${pending.tvCode}" e perguntamos qual é o app (Viki ou iQIYI).
Resposta da cliente: "${text}"
Responda APENAS JSON: {"app": "viki" | "iqiyi" | null, "tvModel": "samsung" | "lg" | "android" | null, "newCode": string | null}`
          }
        ], 'privado_tv');
        if (parsed?.app === 'viki' || parsed?.app === 'iqiyi') app = parsed.app;
        if (parsed?.tvModel === 'samsung' || parsed?.tvModel === 'lg' || parsed?.tvModel === 'android') tvModel = parsed.tvModel;
        if (parsed?.newCode && /^[a-zA-Z0-9]{4,8}$/.test(String(parsed.newCode))) {
          pending.tvCode = String(parsed.newCode);
        }
      }

      if (app === 'iqiyi') {
        pendingTvRequests.delete(client.id);
        return executeTvAutomationJob({
          event,
          client,
          app: 'iqiyi',
          tvCode: pending.tvCode,
          tvModel: 'android',
          sourceLabel: 'o código da sua TV'
        });
      }

      if (app === 'viki') {
        if (tvModel) {
          pendingTvRequests.delete(client.id);
          return executeTvAutomationJob({
            event,
            client,
            app: 'viki',
            tvCode: pending.tvCode,
            tvModel,
            sourceLabel: 'o código da sua TV'
          });
        }
        pendingTvRequests.set(client.id, {
          ...pending,
          app: 'viki',
          stage: 'need_tv_model',
          createdAt: Date.now()
        });
        await replyPrivate(
          event,
          `Perfeito, é para o *Viki Pass*! 📺✨\nQual é a *marca da sua TV* (ex: Samsung, LG, Android TV, TCL, Philips)?`
        );
        return true;
      }
    } else if (pending.stage === 'need_tv_model') {
      let tvModel = detectTvModelFromText(text);
      if (!tvModel) {
        const parsed = await callGeminiJson([
          {
            text: `A cliente quer conectar o código "${pending.tvCode}" no Viki Pass e perguntamos a marca da TV.
Resposta da cliente: "${text}"
Regras: Samsung -> "samsung", LG -> "lg", qualquer outra TV Android/Google TV/TCL/Philips/Sony/TV Box/Fire TV -> "android". Se não responder marca de TV, retorne null.
Responda APENAS JSON: {"tvModel": "samsung" | "lg" | "android" | null}`
          }
        ], 'privado_tv');
        if (parsed?.tvModel === 'samsung' || parsed?.tvModel === 'lg' || parsed?.tvModel === 'android') {
          tvModel = parsed.tvModel;
        }
      }

      if (tvModel) {
        pendingTvRequests.delete(client.id);
        return executeTvAutomationJob({
          event,
          client,
          app: 'viki',
          tvCode: pending.tvCode,
          tvModel,
          sourceLabel: 'o código da sua TV'
        });
      }
    }
  }

  // 2. Nova mensagem de texto com possível código de TV
  const localTv = tryParseTvCodeLocally(text);
  let tvCode = localTv?.tvCode || '';
  let app: 'viki' | 'iqiyi' | null = localTv?.app || null;
  let tvModel: VikiTvModel | null = localTv?.tvModel || null;

  if (!localTv) {
    if (!looksLikeTvCodeMessage(text)) return false;

    const prompt = `Mensagem privada: "${text}"
"isTvCodeMessage": true SOMENTE se enviar código de ativação de TV (4-8 letras/números), NÃO confundir com senha/valor/telefone.
"tvCode": 4-8 letras/números sem espaço/hífen.
"app": "viki"|"iqiyi"|null (só se citado).
"tvModel": "samsung"|"lg"|"android"|null.
JSON: {"isTvCodeMessage": boolean, "tvCode": string|null, "app": "viki"|"iqiyi"|null, "tvModel": "samsung"|"lg"|"android"|null}`;

    const parsed = await callGeminiJson([{ text: prompt }], 'privado_tv');
    if (!parsed?.isTvCodeMessage || !parsed?.tvCode) return false;

    tvCode = String(parsed.tvCode || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
    if (!/^[a-zA-Z0-9]{4,8}$/.test(tvCode)) return false;

    app = parsed.app === 'viki' ? 'viki' : parsed.app === 'iqiyi' ? 'iqiyi' : detectAppFromText(text);
    tvModel =
      parsed.tvModel === 'samsung' || parsed.tvModel === 'lg' || parsed.tvModel === 'android'
        ? parsed.tvModel
        : detectTvModelFromText(text);
  }

  if (!app) {
    pendingTvRequests.set(client.id, {
      tvCode,
      app: null,
      tvModel,
      stage: 'need_app',
      createdAt: Date.now()
    });
    await replyPrivate(
      event,
      `Recebi o código *${tvCode}*! 📱✨\nPara eu conectar sua TV, qual é o aplicativo: *Viki Pass* ou *iQIYI*?`
    );
    return true;
  }

  if (app === 'viki' && !tvModel) {
    pendingTvRequests.set(client.id, {
      tvCode,
      app: 'viki',
      tvModel: null,
      stage: 'need_tv_model',
      createdAt: Date.now()
    });
    await replyPrivate(
      event,
      `Recebi o código *${tvCode}* para o *Viki Pass*! 📺✨\nQual é a *marca da sua TV* (ex: Samsung, LG, Android TV, TCL, Philips)?`
    );
    return true;
  }

  pendingTvRequests.delete(client.id);
  return executeTvAutomationJob({
    event,
    client,
    app,
    tvCode,
    tvModel: tvModel || 'android',
    sourceLabel: 'o código da sua TV'
  });
}

async function handleCredentialRequestFlow(event: IncomingWhatsAppMessageEvent, client: any): Promise<boolean> {
  if (!event.text || event.text.length < 3) return false;

  // Pré-filtro barato para não gastar IA em qualquer "oi" / "obrigada"
  if (!/email|e-mail|senha|login|acesso|dados|credencial|conta|entrar|logar/i.test(event.text)) {
    return false;
  }

  const lastAt = privateCredCooldowns.get(client.id) || 0;
  if (Date.now() - lastAt < 60 * 1000) return false;

  const obviousCredRequest =
    /^(?:oi[\s,!.]*)?(?:qual\s+(?:[eé]\s+)?(?:o\s+)?(?:meu\s+|a\s+minha\s+)?(?:login|e-?mail|senha|acesso)|(?:me\s+)?(?:manda|envia|passa|inform[ae])\s+(?:o\s+|a\s+|os\s+)?(?:meu\s+|minha\s+|meus\s+)?(?:login|e-?mail|senha|acesso|dados|credenciais)|esqueci\s+(?:a\s+|minha\s+)?senha|quais\s+(?:s[aã]o\s+)?(?:os\s+)?meus\s+dados)/i.test(
      event.text.trim()
    );

  if (!obviousCredRequest) {
    const prompt = `Mensagem privada: "${event.text}"\nA cliente está pedindo e-mail/senha/login da conta dela?\nJSON: {"wantsCredentials": boolean}`;
    const parsed = await callGeminiJson([{ text: prompt }], 'privado_credenciais');
    if (!parsed?.wantsCredentials) return false;
  }

  const creds = await getActiveServicesAndCredentialsForClient(client);
  if (creds.length === 0) return false;

  privateCredCooldowns.set(client.id, Date.now());

  const blocks = creds.map(
    (c) => `🎬 *${c.serviceName}*\n📧 E-mail: \`${c.email}\`\n🔑 Senha: \`${c.password}\``
  );

  const firstName = String(client.client_name || 'Dorameira').trim().split(' ')[0];
  const msg = `Olá, ${firstName}! Aqui estão os seus acessos ativos na *EuDorama*: 🌸\n\n${blocks.join('\n\n')}\n\nSe precisar conectar na TV, pode acessar o painel ou me mandar uma foto do código da TV por aqui! 💜📺`;

  await replyPrivate(event, msg);
  console.log(`[Privado IA] 🔑 Credenciais enviadas para ${client.client_name} (${creds.length} apps).`);
  return true;
}

async function handlePrivateMessageAi(event: IncomingWhatsAppMessageEvent): Promise<void> {
  if (event.fromMe || !getGeminiApiKey()) return;
  if (!event.phoneDigits) return;

  const client = await findActiveClientByPhone(event.phoneDigits);
  if (!client) return; // Não é cliente ativo (segue apenas o fluxo de leads)

  if (event.imageBase64) {
    const handledPhoto = await handleTvPhotoFlow(event, client);
    if (handledPhoto) return;
  }

  if (event.text) {
    const handledTvText = await handleTvTextFlow(event, client);
    if (handledTvText) return;
    await handleCredentialRequestFlow(event, client);
  }
}

export function initWhatsAppPrivateAi() {
  registerIncomingMessageHandler(handlePrivateMessageAi);
}
