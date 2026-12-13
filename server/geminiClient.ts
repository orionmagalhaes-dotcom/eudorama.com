import fs from 'fs';
import path from 'path';
import { recordGeminiUsage, type GeminiFeatureKey } from './usageTracker.ts';

export const GEMINI_PRIMARY_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite'
] as const;

let envKeyLoadedFromFile = false;

export function getGeminiApiKey(): string {
  let key = String(process.env.API_GEMINI || process.env.GEMINI_API_KEY || '').trim();
  if (!key && !envKeyLoadedFromFile) {
    envKeyLoadedFromFile = true;
    for (const fname of ['.env', '.env.local']) {
      try {
        const fpath = path.resolve(process.cwd(), fname);
        if (!fs.existsSync(fpath)) continue;
        const lines = fs.readFileSync(fpath, 'utf-8').split(/\r?\n/);
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line || line.startsWith('#')) continue;
          const eq = line.indexOf('=');
          if (eq <= 0) continue;
          const envName = line.slice(0, eq).trim();
          if (envName !== 'API_GEMINI' && envName !== 'GEMINI_API_KEY') continue;
          const envVal = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2').trim();
          if (envVal && !process.env[envName]) {
            process.env[envName] = envVal;
          }
        }
      } catch { }
    }
    key = String(process.env.API_GEMINI || process.env.GEMINI_API_KEY || '').trim();
  }
  return key;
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

export type GeminiFunctionDeclaration = {
  name: string;
  description: string;
  parameters?: Record<string, any>;
};

export type GeminiContentMessage = {
  role: 'user' | 'model';
  parts: any[];
};

export type GeminiFunctionCallPart = {
  name: string;
  args: Record<string, any>;
};

export async function callGeminiWithTools(params: {
  feature: GeminiFeatureKey;
  contents: GeminiContentMessage[];
  systemInstruction: string;
  functionDeclarations: GeminiFunctionDeclaration[];
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  models?: readonly string[];
}): Promise<{
  ok: boolean;
  status: number;
  text: string;
  functionCalls: GeminiFunctionCallPart[];
  modelParts: any[];
  modelUsed?: string;
  error?: string;
}> {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    return { ok: false, status: 0, text: '', functionCalls: [], modelParts: [], error: 'API_GEMINI não configurada' };
  }

  let lastStatus = 0;
  let lastError = 'Erro desconhecido';
  const defaultToolModels = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'] as const;
  const modelList = params.models && params.models.length > 0 ? params.models : defaultToolModels;

  for (let i = 0; i < modelList.length; i++) {
    const model = modelList[i];
    const body: any = {
      contents: params.contents,
      system_instruction: { parts: [{ text: params.systemInstruction }] },
      tools: [{ functionDeclarations: params.functionDeclarations }],
      toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      generationConfig: {
        temperature: params.temperature ?? 0.15,
        maxOutputTokens: params.maxOutputTokens ?? 1800
      }
    };

    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(params.timeoutMs ?? 25_000)
      });

      const data: any = await res.json().catch(() => ({}));
      recordGeminiUsage({
        feature: params.feature,
        promptTokens: data?.usageMetadata?.promptTokenCount,
        candidatesTokens: data?.usageMetadata?.candidatesTokenCount,
        is429: res.status === 429
      });

      if (res.ok) {
        const rawParts: any[] = Array.isArray(data?.candidates?.[0]?.content?.parts)
          ? data.candidates[0].content.parts
          : [];
        const functionCalls: GeminiFunctionCallPart[] = rawParts
          .filter((p) => p?.functionCall?.name)
          .map((p) => ({
            name: String(p.functionCall.name),
            args: p.functionCall.args && typeof p.functionCall.args === 'object' ? p.functionCall.args : {}
          }));
        const text = rawParts
          .filter((p) => typeof p?.text === 'string')
          .map((p) => p.text)
          .join('')
          .trim();

        if (functionCalls.length > 0 || text.length > 0) {
          return {
            ok: true,
            status: res.status,
            text,
            functionCalls,
            modelParts: rawParts,
            modelUsed: model
          };
        }

        lastStatus = res.status;
        lastError = 'Resposta vazia do Gemini (sem texto nem functionCall)';
        continue;
      }

      lastStatus = res.status;
      lastError = data?.error?.message || `HTTP ${res.status}`;

      const retryable = res.status === 429 || res.status >= 500 || res.status === 404;
      if (!retryable) {
        return { ok: false, status: lastStatus, text: '', functionCalls: [], modelParts: [], error: lastError };
      }
      console.warn(`[Gemini Tools] ⚠️ ${model} falhou (${res.status}: ${lastError}). Tentando próximo modelo...`);
    } catch (err: any) {
      lastStatus = 0;
      lastError = err?.message || 'Timeout/erro de rede';
      console.warn(`[Gemini Tools] ⚠️ Erro de rede/timeout em ${model}: ${lastError}. Tentando próximo modelo...`);
    }
  }

  return { ok: false, status: lastStatus, text: '', functionCalls: [], modelParts: [], error: lastError };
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
