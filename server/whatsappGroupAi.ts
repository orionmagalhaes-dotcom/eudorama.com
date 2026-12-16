import {
  fetchWhatsAppProfileNameFromNetwork,
  getOwnWhatsAppProfileName,
  getPhoneDigitsVariants,
  registerGroupMentionHandler,
  registerGroupParticipantJoinHandler,
  replyToGroupMessage,
  type GroupParticipantJoinEvent,
  type IncomingGroupMentionEvent
} from './whatsappService.ts';
import { getLeadsNotPurchasedList } from './whatsappLeadManager.ts';
import { callGeminiWithFallback, getGeminiApiKey } from './geminiClient.ts';
import { isAuthorizedAdminPhone, isBlockedAiPhone, mentionsNonMonthlyPlan } from './adminAccess.ts';

export const GROUP_WELCOME_TEMPLATE = `Seja muito bem-vinda à *Comunidade EuDorama*, {nome}! 💕✨
Aqui você encontra várias amigas dorameiras e clientes trocando dicas, recomendações e falando sobre os lançamentos do momento! 🎬🍿
Se você também quiser garantir seu acesso mensal sem anúncios e com legendas em português, trabalhamos com:
• *Viki:* R$ 24,90/mês
• *iQIYI:* R$ 19,90/mês
• *WeTV, Kocowa, DramaBox e Youku:* R$ 16,90/mês (cada)
Fique à vontade para interagir e, se quiser assinar ou tirar dúvidas, é só me chamar no privado! 🥰`;

const WELCOME_DEDUP_TTL_MS = 5 * 60 * 1000;
const recentGroupWelcomes = new Map<string, number>();

const INVALID_DISPLAY_NAMES = new Set([
  'sem nome',
  'null',
  'undefined',
  'cliente whatsapp',
  'cliente',
  'lead',
  'dorameira',
  'usuario',
  'usuário',
  'desconhecido',
]);

export function cleanPersonDisplayName(rawName?: string | null): string | null {
  let clean = String(rawName || '')
    .replace(/\([^)]*\)\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return null;
  if (/^\+?\d[\d\s()-]*$/.test(clean)) return null;
  if (INVALID_DISPLAY_NAMES.has(clean.toLowerCase())) return null;
  const letterCount = (clean.match(/[A-Za-zÀ-ÖØ-öø-ÿ]/g) || []).length;
  if (letterCount < 2) return null;

  const isAllUpper = clean === clean.toUpperCase() && clean !== clean.toLowerCase();
  const isAllLower = clean === clean.toLowerCase() && clean !== clean.toUpperCase();
  if (isAllUpper || isAllLower) {
    const keepLower = new Set(['da', 'de', 'do', 'das', 'dos', 'e']);
    clean = clean
      .split(' ')
      .map((word, idx) => {
        const lower = word.toLowerCase();
        if (idx > 0 && keepLower.has(lower)) return lower;
        return lower.charAt(0).toUpperCase() + lower.slice(1);
      })
      .join(' ');
  }
  return clean;
}

export function formatGroupWelcomeMessage(name?: string | null): string {
  const raw = String(name || '').trim();
  if (raw.startsWith('@') && raw.length > 2) {
    return GROUP_WELCOME_TEMPLATE.replace(/\{nome\}/gi, raw);
  }
  const cleanName = cleanPersonDisplayName(raw) || 'Dorameira';
  return GROUP_WELCOME_TEMPLATE.replace(/\{nome\}/gi, cleanName);
}

async function resolveJoiningWhatsAppName(event: GroupParticipantJoinEvent): Promise<{
  displayToken: string;
  mentions?: string[];
  source: string;
}> {
  // 1. Nome do próprio perfil cadastrado no WhatsApp (notify / verifiedName / pushName capturado ao vivo)
  const ownProfileName = cleanPersonDisplayName(
    getOwnWhatsAppProfileName([
      event.participantJid,
      event.lidJid,
      event.mentionJid,
      event.phoneDigits
    ])
  );
  if (ownProfileName) {
    return { displayToken: ownProfileName, source: 'whatsapp_profile' };
  }

  // 2. Hint direto do evento ou metadados do grupo
  const hintCandidate = cleanPersonDisplayName(event.hintName);
  if (hintCandidate) {
    return { displayToken: hintCandidate, source: 'group_hint' };
  }

  // 3. pushName salvo quando a pessoa chamou antes como Lead no WhatsApp
  const phoneVariants = new Set<string>(
    event.phoneDigits ? getPhoneDigitsVariants(event.phoneDigits) : []
  );
  try {
    const leads = await getLeadsNotPurchasedList();
    if (Array.isArray(leads)) {
      for (const lead of leads) {
        const leadDigits = String(lead?.phoneNumber || '').replace(/\D/g, '');
        const matchesPhone =
          phoneVariants.size > 0 &&
          leadDigits &&
          getPhoneDigitsVariants(leadDigits).some((v) => phoneVariants.has(v));
        const matchesJid =
          (event.participantJid && lead?.jid === event.participantJid) ||
          (event.lidJid && lead?.jid === event.lidJid);
        if (matchesPhone || matchesJid) {
          const candidate = cleanPersonDisplayName(lead?.name);
          if (candidate) return { displayToken: candidate, source: 'lead_pushName' };
        }
      }
    }
  } catch { }

  // 4. Consulta rápida na rede para perfis WhatsApp Business
  const networkTarget = event.participantJid || event.mentionJid;
  if (networkTarget) {
    const bizName = cleanPersonDisplayName(await fetchWhatsAppProfileNameFromNetwork(networkTarget));
    if (bizName) {
      return { displayToken: bizName, source: 'whatsapp_business_profile' };
    }
  }

  // 5. Fallback nativo: menção @ no grupo (o WhatsApp exibe o nome do perfil da pessoa automaticamente)
  const mentionJid = String(event.mentionJid || event.participantJid || '').trim();
  const mentionUser = mentionJid.split('@')[0].split(':')[0].trim();
  if (mentionJid && mentionUser) {
    return {
      displayToken: `@${mentionUser}`,
      mentions: [mentionJid],
      source: 'whatsapp_mention'
    };
  }

  return { displayToken: 'Dorameira', source: 'fallback' };
}

async function handleGroupParticipantJoin(event: GroupParticipantJoinEvent): Promise<void> {
  const checkPhoneOrJid = event.phoneDigits || event.participantJid;
  if (isBlockedAiPhone(checkPhoneOrJid) || (event.phoneDigits && isAuthorizedAdminPhone(event.phoneDigits))) {
    return;
  }

  const memberKey = `${event.groupJid}::${event.phoneDigits || event.lidJid || event.participantJid}`;
  const now = Date.now();
  for (const [k, ts] of recentGroupWelcomes.entries()) {
    if (now - ts > WELCOME_DEDUP_TTL_MS) recentGroupWelcomes.delete(k);
  }
  const prevTs = recentGroupWelcomes.get(memberKey);
  if (prevTs && now - prevTs < WELCOME_DEDUP_TTL_MS) {
    return;
  }
  recentGroupWelcomes.set(memberKey, now);

  // Pausa natural para aparecer logo abaixo da entrada no grupo
  await new Promise((resolve) => setTimeout(resolve, 1800));

  const resolved = await resolveJoiningWhatsAppName(event);
  const mentionJid = String(event.mentionJid || event.participantJid || '').trim();
  const mentionUser = mentionJid.split('@')[0].split(':')[0].trim();
  const mentions = resolved.mentions?.length
    ? resolved.mentions
    : mentionJid
      ? [mentionJid]
      : undefined;
  const displayWithMention =
    mentionUser && !resolved.displayToken.startsWith('@') && resolved.displayToken !== 'Dorameira'
      ? `${resolved.displayToken} (@${mentionUser})`
      : resolved.displayToken;
  const welcomeText = formatGroupWelcomeMessage(displayWithMention);
  const sent = await replyToGroupMessage(event.groupJid, welcomeText, undefined, mentions);

  if (sent.success) {
    console.log(
      `[Grupo IA] 👋 Boas-vindas enviada no grupo ${event.groupJid} para "${resolved.displayToken}" (fonte=${resolved.source}, phone=${event.phoneDigits || 'lid'}).`
    );
  } else {
    console.warn(`[Grupo IA] ❌ Falha ao enviar boas-vindas no grupo ${event.groupJid}:`, sent.error);
  }
}

const COOLDOWN_MS = 15 * 1000;
const senderCooldowns = new Map<string, number>();
let searchDisabledUntilMs = 0;

const SYSTEM_INSTRUCTION = `Assistente da EuDorama no grupo de WhatsApp das dorameiras. 🌸
- Responda em PT-BR, tom acolhedor e objetivo (formato WhatsApp, curto).
- Se enviarem foto perguntando qual dorama é: indique o título mais provável (PT/EN/original), resumo curto sem spoilers e apps onde costuma estar (Viki, iQIYI, Kocowa, WeTV, Youku, DramaBox). Se incerto, diga as possibilidades sem inventar.
- Ajude com sinopses, elenco, continuações e uso dos apps. Nunca invente senhas, preços ou dados de acesso; para suporte individual, oriente chamar no privado.`;

async function callGemini(params: {
  text: string;
  senderName: string;
  imageBase64?: string;
  imageMimeType?: string;
  useSearch: boolean;
}): Promise<{ ok: boolean; status: number; reply?: string; error?: string }> {
  const parts: any[] = [
    {
      text: `Cliente no grupo (${params.senderName}) perguntou: ${params.text}`
    }
  ];

  if (params.imageBase64) {
    parts.push({
      inline_data: {
        mime_type: params.imageMimeType || 'image/jpeg',
        data: params.imageBase64
      }
    });
  }

  const res = await callGeminiWithFallback({
    feature: 'grupo',
    parts,
    systemInstruction: SYSTEM_INSTRUCTION,
    temperature: 0.4,
    maxOutputTokens: 550,
    useSearch: params.useSearch
  });

  if (!res.ok) {
    return { ok: false, status: res.status, error: res.error };
  }
  return { ok: true, status: res.status, reply: res.text };
}

async function handleGroupMention(event: IncomingGroupMentionEvent): Promise<void> {
  if (!getGeminiApiKey()) return;
  if (isBlockedAiPhone(event.senderJid)) return;
  if (mentionsNonMonthlyPlan(event.text)) {
    console.log(`[Grupo IA] 🤫 Pergunta sobre conta não mensal — permanecendo em silêncio.`);
    return;
  }

  const cooldownKey = `${event.groupJid}::${event.senderJid}`;
  const lastAt = senderCooldowns.get(cooldownKey) || 0;
  if (Date.now() - lastAt < COOLDOWN_MS) return;
  senderCooldowns.set(cooldownKey, Date.now());

  console.log(
    `[Grupo IA] 🤖 Pergunta de ${event.senderName} no grupo ${event.groupJid} (imagem: ${Boolean(event.imageBase64)}): "${event.text.slice(0, 80)}"`
  );

  const trySearch = Date.now() >= searchDisabledUntilMs;
  let result = await callGemini({
    text: event.text,
    senderName: event.senderName,
    imageBase64: event.imageBase64,
    imageMimeType: event.imageMimeType,
    useSearch: trySearch
  });

  if (trySearch && !result.ok && (result.status === 429 || result.status === 403 || result.status === 400)) {
    searchDisabledUntilMs = Date.now() + 2 * 60 * 60 * 1000;
    result = await callGemini({
      text: event.text,
      senderName: event.senderName,
      imageBase64: event.imageBase64,
      imageMimeType: event.imageMimeType,
      useSearch: false
    });
  }

  if (result.ok && result.reply) {
    const sent = await replyToGroupMessage(event.groupJid, result.reply, event.rawMessage);
    if (sent.success) {
      console.log(`[Grupo IA] ✅ Resposta enviada no grupo ${event.groupJid} para ${event.senderName}.`);
    } else {
      console.warn(`[Grupo IA] ❌ Falha ao enviar resposta no grupo:`, sent.error);
    }
  } else {
    console.warn(`[Grupo IA] ❌ Falha ao consultar Gemini (${result.status}):`, result.error);
  }
}

export function initWhatsAppGroupAi() {
  registerGroupMentionHandler(handleGroupMention);
  registerGroupParticipantJoinHandler(handleGroupParticipantJoin);
}
