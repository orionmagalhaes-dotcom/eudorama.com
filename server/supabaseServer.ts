import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const SUPABASE_URL =
  process.env.SUPABASE_URL ||
  process.env.VITE_SUPABASE_URL ||
  'https://mhiormzpctfoyjbrmxfz.supabase.co';
const SUPABASE_ANON_KEY =
  process.env.SUPABASE_ANON_KEY ||
  process.env.VITE_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1oaW9ybXpwY3Rmb3lqYnJteGZ6Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjU4NTkwNjUsImV4cCI6MjA4MTQzNTA2NX0.y5rfFm0XHsieEZ2fCDH6tq5sZI7mqo8V_tYbbkKWroQ';

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 3;
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 522, 524]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const resilientSupabaseFetch: typeof fetch = async (input: any, init?: any) => {
  const method = String(init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
  const isIdempotent = method === 'GET' || method === 'HEAD';
  const attempts = isIdempotent ? MAX_ATTEMPTS : 1;
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Supabase timeout')), REQUEST_TIMEOUT_MS);
    const externalSignal: AbortSignal | undefined = init?.signal;
    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    externalSignal?.addEventListener?.('abort', onExternalAbort, { once: true });

    try {
      const res = await fetch(input, { ...init, signal: controller.signal });
      if (isIdempotent && RETRYABLE_STATUS.has(res.status) && attempt < attempts) {
        await sleep(600 * Math.pow(3, attempt - 1));
        continue;
      }
      return res;
    } catch (err) {
      lastError = err;
      if (externalSignal?.aborted || attempt >= attempts) break;
      await sleep(600 * Math.pow(3, attempt - 1));
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener?.('abort', onExternalAbort);
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Falha de rede ao acessar o Supabase');
};

let sharedClient: SupabaseClient | null = null;

export function getServerSupabase(): SupabaseClient {
  if (!sharedClient) {
    sharedClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: resilientSupabaseFetch }
    });
  }
  return sharedClient;
}
