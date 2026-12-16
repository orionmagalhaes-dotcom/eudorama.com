import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { getServerSupabase } from './supabaseServer.ts';

const ARTIFACTS_DIR = path.resolve(process.cwd(), 'artifacts');
const AUTH_DIR = path.join(ARTIFACTS_DIR, 'whatsapp-auth');
const BACKUP_KEY = 'viki_motor_state_backup_v1';
const MAX_COMPRESSED_BYTES = 4 * 1024 * 1024; // 4 MB

const STATE_JSON_FILES = [
  'whatsapp-leads.json',
  'pending-promo-approvals.json',
  'whatsapp-label-automations.json',
  'whatsapp-labels.json',
  'whatsapp-chat-labels.json',
  'whatsapp-chat-history.json',
  'whatsapp-scheduler-config.json',
  'whatsapp-scheduler-runtime.json',
  'whatsapp-charge-logs.json',
  'admin-ai-learnings.json',
  'study-ai-state.json',
  'ai-usage-stats.json'
];

function isPriorityAuthFile(name: string): boolean {
  return (
    name === 'creds.json' ||
    name.startsWith('app-state-sync-') ||
    name.startsWith('lid-mapping-') ||
    name.startsWith('session-')
  );
}

export async function restoreArtifactsFromSupabase(): Promise<boolean> {
  try {
    // Só restaura automaticamente se não houver sessão local (ex.: container novo no Hugging Face)
    if (fs.existsSync(path.join(AUTH_DIR, 'creds.json'))) {
      return false;
    }

    const supabase = getServerSupabase();
    const { data, error } = await supabase
      .from('history_settings')
      .select('value')
      .eq('key', BACKUP_KEY)
      .maybeSingle();

    if (error || !data?.value) return false;

    const gzBuf = Buffer.from(String(data.value), 'base64');
    const jsonStr = zlib.gunzipSync(gzBuf).toString('utf-8');
    const payload = JSON.parse(jsonStr) as { files?: Record<string, string>; savedAt?: string };
    if (!payload?.files || typeof payload.files !== 'object') return false;

    fs.mkdirSync(AUTH_DIR, { recursive: true });
    let restoredCount = 0;

    for (const [relPath, b64] of Object.entries(payload.files)) {
      if (!relPath || relPath.includes('..') || typeof b64 !== 'string') continue;
      const fullPath = path.join(ARTIFACTS_DIR, relPath);
      if (!fullPath.startsWith(ARTIFACTS_DIR)) continue;
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, Buffer.from(b64, 'base64'));
      restoredCount += 1;
    }

    console.log(`[StateSync] ♻️ Estado restaurado do Supabase (${restoredCount} arquivos, salvo em ${payload.savedAt || '?'}).`);
    return restoredCount > 0;
  } catch (err: any) {
    console.warn('[StateSync] Falha ao restaurar estado do Supabase:', err?.message || err);
    return false;
  }
}

export async function clearAuthFromSupabaseBackup(): Promise<boolean> {
  try {
    const supabase = getServerSupabase();
    const { data, error } = await supabase
      .from('history_settings')
      .select('value')
      .eq('key', BACKUP_KEY)
      .maybeSingle();

    if (error || !data?.value) return false;

    const gzBuf = Buffer.from(String(data.value), 'base64');
    const jsonStr = zlib.gunzipSync(gzBuf).toString('utf-8');
    const payload = JSON.parse(jsonStr) as { files?: Record<string, string>; savedAt?: string };
    if (!payload?.files || typeof payload.files !== 'object') return false;

    let removed = 0;
    for (const key of Object.keys(payload.files)) {
      if (key.startsWith('whatsapp-auth/')) {
        delete payload.files[key];
        removed += 1;
      }
    }
    if (removed === 0) return false;

    payload.savedAt = new Date().toISOString();
    const nextGz = zlib.gzipSync(Buffer.from(JSON.stringify(payload), 'utf-8'), { level: 6 });
    const { error: upsertErr } = await supabase
      .from('history_settings')
      .upsert({ key: BACKUP_KEY, value: nextGz.toString('base64') }, { onConflict: 'key' });

    if (upsertErr) {
      console.warn('[StateSync] Erro ao limpar whatsapp-auth do backup no Supabase:', upsertErr.message);
      return false;
    }

    console.log(`[StateSync] 🧹 Credenciais antigas de whatsapp-auth removidas do backup no Supabase (${removed} arquivos; histórico e etiquetas preservados).`);
    return true;
  } catch (err: any) {
    console.warn('[StateSync] Falha ao limpar whatsapp-auth do backup:', err?.message || err);
    return false;
  }
}

export async function backupArtifactsToSupabase(): Promise<boolean> {
  try {
    if (!fs.existsSync(path.join(AUTH_DIR, 'creds.json'))) {
      return false;
    }

    const files: Record<string, string> = {};

    for (const jsonFile of STATE_JSON_FILES) {
      const full = path.join(ARTIFACTS_DIR, jsonFile);
      if (fs.existsSync(full)) {
        files[jsonFile] = fs.readFileSync(full).toString('base64');
      }
    }

    if (fs.existsSync(AUTH_DIR)) {
      const entries = fs.readdirSync(AUTH_DIR).sort((a, b) => {
        const pa = isPriorityAuthFile(a) ? 0 : 1;
        const pb = isPriorityAuthFile(b) ? 0 : 1;
        return pa - pb;
      });
      for (const name of entries) {
        const full = path.join(AUTH_DIR, name);
        if (!fs.statSync(full).isFile()) continue;
        // Limita arquivos individuais grandes para caber com folga no backup
        if (fs.statSync(full).size > 512 * 1024 && !isPriorityAuthFile(name)) continue;
        files[`whatsapp-auth/${name}`] = fs.readFileSync(full).toString('base64');
      }
    }

    const jsonBuf = Buffer.from(JSON.stringify({ savedAt: new Date().toISOString(), files }), 'utf-8');
    const gzBuf = zlib.gzipSync(jsonBuf, { level: 6 });

    if (gzBuf.length > MAX_COMPRESSED_BYTES) {
      console.warn(`[StateSync] Backup excedeu ${MAX_COMPRESSED_BYTES} bytes (${gzBuf.length}). Pulando.`);
      return false;
    }

    const supabase = getServerSupabase();
    const { error } = await supabase
      .from('history_settings')
      .upsert({ key: BACKUP_KEY, value: gzBuf.toString('base64') }, { onConflict: 'key' });

    if (error) {
      console.warn('[StateSync] Erro ao salvar backup no Supabase:', error.message);
      return false;
    }

    return true;
  } catch (err: any) {
    console.warn('[StateSync] Falha ao gerar backup:', err?.message || err);
    return false;
  }
}

let backupIntervalStarted = false;

export function startArtifactsBackupLoop() {
  if (backupIntervalStarted) return;
  backupIntervalStarted = true;

  // Faz primeiro backup 45s após iniciar e depois a cada 10 minutos
  setTimeout(() => void backupArtifactsToSupabase(), 45_000).unref?.();
  const timer = setInterval(() => {
    void backupArtifactsToSupabase();
  }, 10 * 60 * 1000);
  timer.unref?.();
}
