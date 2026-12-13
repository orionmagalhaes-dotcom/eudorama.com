import {
  registerGroupMentionHandler,
  replyToGroupMessage,
  type IncomingGroupMentionEvent
} from './whatsappService.ts';
import { callGeminiWithFallback, getGeminiApiKey } from './geminiClient.ts';
import { isBlockedAiPhone, mentionsNonMonthlyPlan } from './adminAccess.ts';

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
}
