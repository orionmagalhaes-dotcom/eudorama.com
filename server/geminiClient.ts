import { recordGeminiUsage, type GeminiFeatureKey } from './usageTracker.ts';

export const GEMINI_PRIMARY_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.6-flash'
] as const;

export function getGeminiApiKey(): string {
  return String(process.env.API_GEMINI || process.env.GEMINI_API_KEY || '').trim();
}

function parseJsonSafe(rawText: string): any | null {
  if (!rawText) return null;
  const cleaned = rawText
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}

export async function callGeminiWithFallback(params: {
  feature: GeminiFeatureKey;
  parts: any[];
  systemInstruction?: string;
  temperature?: number;
  maxOutputTokens?: number;
  jsonMode?: boolean;
  useSearch?: boolean;
  timeoutMs?: number;
  models?: readonly string[];
}): Promise<{ ok: boolean; status: number; text?: string; json?: any; modelUsed?: string; error?: string }> {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    return { ok: false, status: 0, error: 'API_GEMINI não configurada' };
  }

  let lastStatus = 0;
  let lastError = 'Erro desconhecido';
  const modelList = params.models && params.models.length > 0 ? params.models : FALLBACK_MODELS;

  for (let i = 0; i < modelList.length; i++) {
    const model = modelList[i];
    const body: any = {
      contents: [{ role: 'user', parts: params.parts }],
      generationConfig: {
        temperature: params.temperature ?? 0.1,
        maxOutputTokens: params.maxOutputTokens ?? 500,
        ...(params.jsonMode ? { responseMimeType: 'application/json' } : {})
      }
    };

    if (params.systemInstruction) {
      body.system_instruction = { parts: [{ text: params.systemInstruction }] };
    }
    if (params.useSearch) {
      body.tools = [{ google_search: {} }];
    }

    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(params.timeoutMs ?? 20_000)
      });

      const data: any = await res.json().catch(() => ({}));
      recordGeminiUsage({
        feature: params.feature,
        promptTokens: data?.usageMetadata?.promptTokenCount,
        candidatesTokens: data?.usageMetadata?.candidatesTokenCount,
        is429: res.status === 429,
        searchDisabledUntilMs:
          !res.ok && params.useSearch && (res.status === 429 || res.status === 403 || res.status === 400)
            ? Date.now() + 2 * 60 * 60 * 1000
            : undefined
      });

      if (res.ok) {
        const rawText = (data?.candidates?.[0]?.content?.parts || [])
          .map((p: any) => p?.text || '')
          .join('')
          .trim();

        if (!rawText) {
          lastStatus = res.status;
          lastError = 'Resposta vazia do Gemini';
          continue;
        }

        if (params.jsonMode) {
          const parsed = parseJsonSafe(rawText);
          if (parsed !== null) {
            return { ok: true, status: res.status, text: rawText, json: parsed, modelUsed: model };
          }
          lastStatus = res.status;
          lastError = 'JSON inválido retornado pelo Gemini';
          continue;
        }

        return { ok: true, status: res.status, text: rawText, modelUsed: model };
      }

      lastStatus = res.status;
      lastError = data?.error?.message || `HTTP ${res.status}`;

      // Só tenta fallback se for erro transitório / cota (429, 500, 502, 503, 504) ou modelo indisponível (404)
      const retryable = res.status === 429 || res.status >= 500 || res.status === 404;
      if (!retryable) {
        return { ok: false, status: lastStatus, error: lastError };
      }
      console.warn(`[Gemini] ⚠️ ${model} falhou (${res.status}: ${lastError}). Tentando próximo modelo...`);
    } catch (err: any) {
      lastStatus = 0;
      lastError = err?.message || 'Timeout/erro de rede';
      console.warn(`[Gemini] ⚠️ Erro de rede/timeout em ${model}: ${lastError}. Tentando próximo modelo...`);
    }
  }

  return { ok: false, status: lastStatus, error: lastError };
}
