import {
  registerGroupMentionHandler,
  replyToGroupMessage,
  type IncomingGroupMentionEvent
} from './whatsappService.ts';
import { recordGeminiUsage } from './usageTracker.ts';

const GEMINI_MODEL = 'gemini-3.5-flash-lite';
const COOLDOWN_MS = 15 * 1000;
const senderCooldowns = new Map<string, number>();
let searchDisabledUntilMs = 0;

const SYSTEM_INSTRUCTION = `Você é a assistente inteligente da EuDorama no grupo de WhatsApp das clientes dorameiras! 🌸
Regras de resposta:
- Responda sempre em Português do Brasil, com tom simpático, acolhedor e objetivo (formato ideal para WhatsApp, sem textos gigantes).
- Se a cliente enviar uma foto (ou responder uma foto) perguntando qual dorama é, analise a imagem com atenção: informe o nome mais provável do dorama (em português e/ou título original/inglês), um resumo curto sem spoilers e, quando souber, em quais apps costuma estar disponível (ex.: Viki, iQIYI, Kocowa, WeTV, Youku, DramaBox).
- Se não tiver certeza absoluta sobre a cena/ator da foto, diga com sinceridade quais são as possibilidades mais prováveis em vez de inventar.
- Para dúvidas sobre doramas, sinopses, elenco, continuações ou uso geral dos apps da EuDorama (Viki, iQIYI, Kocowa, WeTV, Youku, DramaBox), ajude de forma clara e carinhosa.
- Nunca invente senhas, dados de acesso ou preços que não foram informados; para suporte de assinatura ou acesso individual, oriente chamar no privado.`;

function getGeminiApiKey(): string {
  return String(process.env.API_GEMINI || process.env.GEMINI_API_KEY || '').trim();
}

async function callGemini(params: {
  text: string;
  senderName: string;
  imageBase64?: string;
  imageMimeType?: string;
  useSearch: boolean;
}): Promise<{ ok: boolean; status: number; reply?: string; error?: string }> {
  const apiKey = getGeminiApiKey();
  if (!apiKey) return { ok: false, status: 0, error: 'API_GEMINI não configurada' };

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

  const body: any = {
    system_instruction: {
      parts: [{ text: SYSTEM_INSTRUCTION }]
    },
    contents: [{ role: 'user', parts }],
    generationConfig: {
      temperature: 0.5,
      maxOutputTokens: 700
    }
  };

  if (params.useSearch) {
    body.tools = [{ google_search: {} }];
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  const data: any = await res.json().catch(() => ({}));
  recordGeminiUsage({
    feature: 'grupo',
    promptTokens: data?.usageMetadata?.promptTokenCount,
    candidatesTokens: data?.usageMetadata?.candidatesTokenCount,
    is429: res.status === 429,
    searchDisabledUntilMs: !res.ok && params.useSearch && (res.status === 429 || res.status === 403 || res.status === 400)
      ? Date.now() + 24 * 60 * 60 * 1000
      : undefined
  });
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      error: data?.error?.message || `HTTP ${res.status}`
    };
  }

  const candidateParts = data?.candidates?.[0]?.content?.parts || [];
  const replyText = candidateParts
    .map((p: any) => p?.text || '')
    .join('')
    .trim();

  if (!replyText) {
    return { ok: false, status: res.status, error: 'Resposta vazia do Gemini' };
  }

  return { ok: true, status: res.status, reply: replyText };
}

async function handleGroupMention(event: IncomingGroupMentionEvent): Promise<void> {
  if (!getGeminiApiKey()) return;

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
    searchDisabledUntilMs = Date.now() + 24 * 60 * 60 * 1000;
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
