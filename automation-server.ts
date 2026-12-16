import fs from 'fs';
import path from 'path';
import { createServer } from 'http';
import { parse } from 'url';
import {
  createInitialJobStatus,
  runVikiTvAutomationJob,
  type VikiTvAutomationJobStatus,
  type VikiTvModel
} from './server/vikiTvAutomationWorker.ts';
import {
  createInitialPasswordJobStatus,
  runVikiPasswordAutomationJob,
  type VikiPasswordAutomationJobStatus
} from './server/vikiPasswordAutomationWorker.ts';
import {
  checkVikiSubscriptionStatus,
  openVikiPaymentUpdateSession,
  getVikiPaymentUpdateSessionStatus,
  verifyAndRenewVikiPaymentSession,
  closeVikiPaymentUpdateSession,
  syncVikiCredentialFromBillingHistory,
  syncAllVikiCredentialsFromBillingHistory
} from './server/vikiSubscriptionCheckWorker.ts';
import {
  createInitialIqiyiJobStatus,
  runIqiyiTvAutomationJob,
  type IqiyiTvAutomationJobStatus
} from './server/iqiyiTvAutomationWorker.ts';
import {
  connectWhatsApp,
  disconnectWhatsApp,
  resetWhatsAppSession,
  getWhatsAppStatus,
  getQrCodeDataUrl,
  sendWhatsAppTextMessage,
  formatPhoneToJid,
  closeWhatsAppSocketForShutdown
} from './server/whatsappService.ts';
import {
  getChargeQueue,
  runDailyChargeCycle,
  sendSingleCharge,
  getSchedulerState,
  getSchedulerLogs,
  updateSchedulerConfig,
  startDailyChargeScheduler,
  runReactivationCampaign,
  getReactivationStatus,
  getReactivationQueue,
  sendSingleReactivation,
  runClientPromoCampaign,
  getClientPromoStatus,
  getClientPromoQueue,
  sendSingleClientPromo
} from './server/whatsappChargeScheduler.ts';
import {
  getPixBroadcastStatus,
  startPixBroadcastScheduler
} from './server/whatsappPixBroadcast.ts';
import { notifyClientsOfCredentialChange } from './server/whatsappCredentialNotify.ts';
import {
  initWhatsAppLeadListener,
  runLeadAutomationCycle,
  getLeadsNotPurchasedList,
  deleteLeadById
} from './server/whatsappLeadManager.ts';
import { initWhatsAppGroupAi } from './server/whatsappGroupAi.ts';
import { initWhatsAppPrivateAi } from './server/whatsappPrivateAi.ts';
import { initWhatsAppPaymentAi } from './server/whatsappPaymentAi.ts';
import { initWhatsAppAdminSelfAi } from './server/whatsappAdminSelfAi.ts';
import { initWhatsAppLabelAutomation } from './server/whatsappLabelAutomation.ts';
import {
  executeAcompanharSend,
  getLatestAcompanharPlan,
  reviewAcompanharContacts
} from './server/whatsappAcompanharAi.ts';
import { getSystemAndAiUsageSnapshot } from './server/usageTracker.ts';
import {
  backupArtifactsToSupabase,
  restoreArtifactsFromSupabase,
  startArtifactsBackupLoop
} from './server/stateBackupSync.ts';
import {
  createKocowaSignupBatchJob,
  runKocowaSignupBatchJob,
  getKocowaSignupHistory,
  openAssistedKocowaCheckout,
  inspectAssistedKocowaCheckout,
  confirmAssistedKocowaCheckout,
  closeAssistedKocowaCheckout,
  verifyKocowaAccountPlan,
  type KocowaSignupBatchJob
} from './server/kocowaSignupAutomationWorker.ts';
import {
  createIqiyiSignupBatchJob,
  runIqiyiSignupBatchJob,
  getIqiyiSignupHistory,
  validateIqiyiPassword,
  openAssistedIqiyiVipCheckout,
  closeAssistedIqiyiVipCheckout,
  verifyIqiyiAccountVip,
  type IqiyiSignupBatchJob
} from './server/iqiyiSignupAutomationWorker.ts';

function loadEnvFiles() {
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
        const key = line.slice(0, eq).trim();
        const val = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2').trim();
        if (key && !process.env[key]) {
          process.env[key] = val;
        }
      }
    } catch { }
  }
}

loadEnvFiles();

const PORT = Number(process.env.PORT || 3000);
const MOTOR_TOKEN = String(
  process.env.VIKI_MOTOR_TOKEN ||
  process.env.VIKI_WEBHOOK_TOKEN ||
  process.env.VITE_VIKI_TV_AUTOMATION_TOKEN ||
  ''
).trim();

const tvJobs = new Map<string, VikiTvAutomationJobStatus>();
const iqiyiTvJobs = new Map<string, IqiyiTvAutomationJobStatus>();
const passwordJobs = new Map<string, VikiPasswordAutomationJobStatus>();
const kocowaSignupJobs = new Map<string, KocowaSignupBatchJob>();
const iqiyiSignupJobs = new Map<string, IqiyiSignupBatchJob>();
const MAX_CACHED_JOBS = 200;
const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

const pruneJobMap = <T>(map: Map<string, T>) => {
  while (map.size > MAX_CACHED_JOBS) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) break;
    map.delete(oldestKey);
  }
};

const jsonHeaders = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};

const sendJson = (res: any, statusCode: number, body: unknown) => {
  if (res.writableEnded) return;
  res.statusCode = statusCode;
  Object.entries(jsonHeaders).forEach(([key, value]) => res.setHeader(key, value));
  res.end(JSON.stringify(body));
};

const readJsonBody = async (req: any): Promise<any> => {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  await new Promise<void>((resolve, reject) => {
    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        reject(new Error('Payload excedeu o limite de 1 MB'));
        req.destroy();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on('end', resolve);
    req.on('error', reject);
  });
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('JSON invalido no corpo da requisicao');
  }
};

const isAuthorized = (req: any) => {
  if (!MOTOR_TOKEN) return true;
  return String(req.headers.authorization || '') === `Bearer ${MOTOR_TOKEN}`;
};

const normalizeTvModel = (value: unknown): VikiTvModel | null => {
  if (value === 'samsung' || value === 'lg' || value === 'android') return value;
  return null;
};

const normalizeTvCode = (value: unknown): string => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6);

const server = createServer(async (req, res) => {
  const parsedUrl = parse(req.url || '', true);
  const path = parsedUrl.pathname;
  const method = String(req.method || '').toUpperCase();

  Object.entries(jsonHeaders).forEach(([key, value]) => res.setHeader(key, value));

  if (method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (method === 'GET' && (path === '/' || path === '/health' || path === '/api/health')) {
    const mem = process.memoryUsage();
    sendJson(res, 200, {
      ok: true,
      uptimeSeconds: Math.round(process.uptime()),
      rssMb: Math.round(mem.rss / 1024 / 1024),
      whatsapp: getWhatsAppStatus().state,
      tvJobsCached: tvJobs.size,
      passwordJobsCached: passwordJobs.size
    });
    return;
  }

  if (((path || '').startsWith('/api/viki-') || (path || '').startsWith('/api/iqiyi-')) && !isAuthorized(req)) {
    sendJson(res, 401, { success: false, message: 'Nao autorizado' });
    return;
  }

  if (method === 'POST' && path === '/api/iqiyi-tv-automation') {
    try {
      const data = await readJsonBody(req);
      const requestId = String(data.requestId || '').trim();
      const payload = data.payload || data;
      const tvCode = String(payload.tvCode || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
      const credentialEmail = String(payload.credentialEmail || '').trim();
      const credentialPassword = String(payload.credentialPassword || '');

      if (!requestId || !/^[a-zA-Z0-9]{4,8}$/.test(tvCode) || !credentialEmail || !credentialPassword) {
        sendJson(res, 400, { success: false, message: 'Payload IQIYI TV incompleto ou invalido', executionStatus: 'failed' });
        return;
      }

      const initial = createInitialIqiyiJobStatus(requestId);
      iqiyiTvJobs.set(requestId, initial);
      pruneJobMap(iqiyiTvJobs);

      void runIqiyiTvAutomationJob(
        {
          requestId,
          tvCode,
          credentialEmail,
          credentialPassword
        },
        (updated) => {
          iqiyiTvJobs.set(requestId, updated);
        }
      );

      sendJson(res, 202, {
        success: true,
        requestId: initial.requestId,
        status: initial.status,
        executionStatus: initial.status,
        message: initial.message,
        steps: initial.steps
      });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro interno no motor IQIYI TV', executionStatus: 'failed' });
    }
    return;
  }

  if (method === 'GET' && path === '/api/iqiyi-tv-automation/status') {
    const requestId = String(parsedUrl.query.requestId || '').trim();
    if (!requestId) {
      sendJson(res, 400, { success: false, message: 'requestId missing', executionStatus: 'failed' });
      return;
    }

    const job = iqiyiTvJobs.get(requestId);
    if (!job) {
      sendJson(res, 404, { success: false, requestId, message: 'requestId not found', status: 'failed', executionStatus: 'failed', steps: [] });
      return;
    }

    sendJson(res, 200, {
      success: job.status === 'success',
      requestId: job.requestId,
      status: job.status,
      executionStatus: job.status,
      message: job.message,
      steps: job.steps
    });
    return;
  }

  if (method === 'POST' && path === '/api/viki-tv-automation') {
    try {
      const data = await readJsonBody(req);
      const requestId = String(data.requestId || '').trim();
      const payload = data.payload || data;
      const tvModel = normalizeTvModel(payload.tvModel);
      const tvCode = normalizeTvCode(payload.tvCode);
      const tvUrl = String(payload.tvUrl || '').trim();
      const credentialEmail = String(payload.credentialEmail || '').trim();
      const credentialPassword = String(payload.credentialPassword || '');

      if (!requestId || !tvModel || !tvUrl || !/^[a-z0-9]{6}$/.test(tvCode) || !credentialEmail || !credentialPassword) {
        sendJson(res, 400, { success: false, message: 'Payload TV incompleto ou invalido', executionStatus: 'failed' });
        return;
      }

      const initial = createInitialJobStatus(requestId);
      tvJobs.set(requestId, initial);
      pruneJobMap(tvJobs);

      void runVikiTvAutomationJob(
        {
          requestId,
          tvModel,
          tvUrl,
          tvCode,
          credentialEmail,
          credentialPassword
        },
        (updated) => {
          tvJobs.set(requestId, updated);
        }
      );

      sendJson(res, 202, {
        success: true,
        requestId: initial.requestId,
        status: initial.status,
        executionStatus: initial.status,
        message: initial.message,
        steps: initial.steps
      });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro interno no motor TV', executionStatus: 'failed' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/viki-password-automation') {
    try {
      const data = await readJsonBody(req);
      const requestId = String(data.requestId || '').trim();
      const payload = data.payload || data;

      if (!requestId || !payload?.credentialEmail || !payload?.currentPassword || !payload?.newPassword) {
        sendJson(res, 400, { success: false, message: 'Payload senha incompleto', executionStatus: 'failed' });
        return;
      }

      const initial = createInitialPasswordJobStatus(requestId);
      passwordJobs.set(requestId, initial);
      pruneJobMap(passwordJobs);

      void runVikiPasswordAutomationJob(
        {
          requestId,
          credentialEmail: String(payload.credentialEmail || '').trim(),
          currentPassword: String(payload.currentPassword || ''),
          newPassword: String(payload.newPassword || '')
        },
        (updated) => {
          passwordJobs.set(requestId, updated);
        }
      );

      sendJson(res, 202, {
        success: true,
        requestId: initial.requestId,
        status: initial.status,
        executionStatus: initial.status,
        message: initial.message,
        steps: initial.steps
      });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro interno no motor de senha', executionStatus: 'failed' });
    }
    return;
  }

  if (method === 'GET' && (path === '/api/viki-tv-automation/status' || path === '/api/viki-password-automation/status')) {
    const requestId = String(parsedUrl.query.requestId || '').trim();
    if (!requestId) {
      sendJson(res, 400, { success: false, message: 'requestId missing', executionStatus: 'failed' });
      return;
    }

    const job = tvJobs.get(requestId) || passwordJobs.get(requestId);
    if (!job) {

      sendJson(res, 404, { success: false, requestId, message: 'requestId not found', status: 'failed', executionStatus: 'failed', steps: [] });
      return;
    }

    sendJson(res, 200, {
      success: job.status === 'success',
      requestId: job.requestId,
      status: job.status,
      executionStatus: job.status,
      message: job.message,
      steps: job.steps
    });
    return;
  }

  // --- ROTAS DO WHATSAPP E COBRANÇAS ---
  if (method === 'GET' && path === '/api/whatsapp/status') {
    const wsStatus = getWhatsAppStatus();
    const scheduler = getSchedulerState();
    sendJson(res, 200, { success: true, ...wsStatus, scheduler });
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/qr') {
    const qrCodeDataUrl = getQrCodeDataUrl();
    const wsStatus = getWhatsAppStatus();
    sendJson(res, 200, { success: true, qrCodeDataUrl, status: wsStatus.state, hasQr: Boolean(qrCodeDataUrl) });
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/connect') {
    const status = await connectWhatsApp();
    sendJson(res, 200, { success: true, status });
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/disconnect') {
    const result = await disconnectWhatsApp();
    sendJson(res, 200, result);
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/reset-session') {
    const result = await resetWhatsAppSession();
    sendJson(res, 200, result);
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/queue') {
    try {
      const queue = await getChargeQueue();
      sendJson(res, 200, { success: true, queue });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao carregar fila de cobranças' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/trigger-cycle') {
    void runDailyChargeCycle(true);
    sendJson(res, 202, {
      success: true,
      message: 'Ciclo de cobranças iniciado em segundo plano no servidor.'
    });
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/send-single') {
    try {
      const data = await readJsonBody(req);
      const clientId = String(data.clientId || '').trim();
      const serviceName = String(data.serviceName || '').trim();

      if (!clientId || !serviceName) {
        sendJson(res, 400, { success: false, message: 'clientId e serviceName são obrigatórios' });
        return;
      }

      const result = await sendSingleCharge(clientId, serviceName);
      sendJson(res, result.success ? 200 : 400, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao processar envio individual' });
    }
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/logs') {
    const logs = getSchedulerLogs();
    sendJson(res, 200, { success: true, logs });
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/scheduler-config') {
    try {
      const body = await readJsonBody(req);
      updateSchedulerConfig(body);
      sendJson(res, 200, { success: true, scheduler: getSchedulerState() });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao atualizar agendador' });
    }
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/reactivation-status') {
    sendJson(res, 200, { success: true, status: getReactivationStatus() });
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/reactivation-queue') {
    try {
      const queue = await getReactivationQueue();
      sendJson(res, 200, { success: true, queue });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao carregar fila de reativação' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/send-reactivation-single') {
    try {
      const data = await readJsonBody(req);
      const clientId = String(data.clientId || '').trim();
      if (!clientId) {
        sendJson(res, 400, { success: false, message: 'clientId é obrigatório' });
        return;
      }
      const result = await sendSingleReactivation(clientId);
      sendJson(res, result.success ? 200 : 400, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao enviar mensagem promocional' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/trigger-reactivation') {
    try {
      const result = await runReactivationCampaign(true);
      sendJson(res, 200, { success: true, ...result });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao disparar campanha de reativação' });
    }
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/client-promo-status') {
    sendJson(res, 200, { success: true, status: getClientPromoStatus() });
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/client-promo-queue') {
    try {
      const queue = await getClientPromoQueue();
      sendJson(res, 200, { success: true, queue });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao carregar fila de promo cliente' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/send-client-promo-single') {
    try {
      const data = await readJsonBody(req);
      const clientId = String(data.clientId || '').trim();
      if (!clientId) {
        sendJson(res, 400, { success: false, message: 'clientId é obrigatório' });
        return;
      }
      const result = await sendSingleClientPromo(clientId);
      sendJson(res, result.success ? 200 : 400, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao enviar promoção para cliente' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/trigger-client-promo') {
    try {
      const result = await runClientPromoCampaign(true);
      sendJson(res, 200, { success: true, ...result });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao disparar campanha promo cliente' });
    }
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/leads') {
    try {
      const leads = await getLeadsNotPurchasedList();
      sendJson(res, 200, { success: true, leads });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao carregar leads' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/leads/trigger') {
    try {
      const result = await runLeadAutomationCycle({ force: true });
      sendJson(res, 200, { success: true, ...result });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao executar ciclo de leads' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/leads/delete') {
    try {
      const data = await readJsonBody(req);
      const id = String(data.id || '').trim();
      if (!id) {
        sendJson(res, 400, { success: false, message: 'id do lead é obrigatório' });
        return;
      }
      const removed = deleteLeadById(id);
      sendJson(res, removed ? 200 : 404, {
        success: removed,
        message: removed ? 'Lead excluído' : 'Lead não encontrado'
      });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao excluir lead' });
    }
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/acompanhar-review') {
    try {
      const plan = await reviewAcompanharContacts({ speakerName: 'Orion', onlyMonthly: false });
      sendJson(res, 200, { success: true, plan });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao analisar conversas ACOMPANHAR' });
    }
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/acompanhar-plan') {
    sendJson(res, 200, { success: true, plan: getLatestAcompanharPlan('Orion') });
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/acompanhar-send') {
    try {
      const data = await readJsonBody(req);
      const result = await executeAcompanharSend({
        speakerName: 'Orion',
        selectedIndices: Array.isArray(data.selectedIndices) ? data.selectedIndices : null,
        excludeIndices: Array.isArray(data.excludeIndices) ? data.excludeIndices : null,
        customOverrides: Array.isArray(data.customOverrides) ? data.customOverrides : null
      });
      sendJson(res, 200, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao enviar mensagens ACOMPANHAR' });
    }
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/system-usage') {
    try {
      const usage = getSystemAndAiUsageSnapshot();
      sendJson(res, 200, { success: true, ...usage });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao consultar consumo' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/viki-check-subscription') {
    try {
      const data = await readJsonBody(req);
      const email = String(data.email || '').trim();
      const password = String(data.password || '');
      if (!email || !password) {
        sendJson(res, 400, { success: false, active: false, error: 'Email e senha são obrigatórios.' });
        return;
      }
      const result = await checkVikiSubscriptionStatus({ email, password });
      sendJson(res, 200, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, active: false, error: e?.message || 'Erro ao verificar assinatura Viki' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/viki-payment-update/open') {
    try {
      const data = await readJsonBody(req);
      const credentialId = data.credentialId ? String(data.credentialId) : undefined;
      const email = String(data.email || '').trim();
      const password = String(data.password || '');
      const result = await openVikiPaymentUpdateSession({ credentialId, email, password });
      sendJson(res, result.success ? 200 : 400, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, status: 'error', message: e?.message || 'Erro ao abrir atualização de pagamento Viki' });
    }
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/viki-payment-update/status') {
    const sessionId = String(parsedUrl.query?.sessionId || '').trim();
    if (!sessionId) {
      sendJson(res, 400, { success: false, status: 'error', message: 'sessionId é obrigatório.' });
      return;
    }
    const result = await getVikiPaymentUpdateSessionStatus(sessionId);
    sendJson(res, result.success ? 200 : 404, result);
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/viki-payment-update/verify-renew') {
    try {
      const data = await readJsonBody(req);
      const sessionId = String(data.sessionId || '').trim();
      if (!sessionId) {
        sendJson(res, 400, { success: false, status: 'error', message: 'sessionId é obrigatório.' });
        return;
      }
      const result = await verifyAndRenewVikiPaymentSession(sessionId);
      sendJson(res, result.success ? 200 : 400, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, status: 'error', message: e?.message || 'Erro ao verificar atualização Viki' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/viki-payment-update/close') {
    try {
      const data = await readJsonBody(req);
      const sessionId = String(data.sessionId || '').trim();
      if (!sessionId) {
        sendJson(res, 400, { success: false, message: 'sessionId é obrigatório.' });
        return;
      }
      const result = await closeVikiPaymentUpdateSession(sessionId);
      sendJson(res, 200, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao fechar sessão Viki' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/viki-billing/sync') {
    try {
      const data = await readJsonBody(req);
      const syncAll = Boolean(data.syncAll);
      if (syncAll) {
        const credentialIds = Array.isArray(data.credentialIds) ? data.credentialIds.map(String) : undefined;
        const result = await syncAllVikiCredentialsFromBillingHistory(credentialIds);
        sendJson(res, result.success ? 200 : 400, result);
        return;
      }
      const credentialId = data.credentialId ? String(data.credentialId) : undefined;
      const email = String(data.email || '').trim();
      const password = String(data.password || '');
      const result = await syncVikiCredentialFromBillingHistory({ credentialId, email, password });
      sendJson(res, result.success ? 200 : 400, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao sincronizar histórico Viki' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/kocowa-signup/start') {
    try {
      const data = await readJsonBody(req);
      const password = String(data.password || '').trim();
      const quantity = Math.max(1, Math.min(20, Math.floor(Number(data.quantity) || 1)));
      const saveToCredentials = Boolean(data.saveToCredentials);
      const name = String(data.name || 'eudorama').trim() || 'eudorama';

      if (password.length < 6) {
        sendJson(res, 400, { success: false, message: 'A senha precisa ter pelo menos 6 caracteres.' });
        return;
      }

      const job = createKocowaSignupBatchJob({ password, quantity, saveToCredentials, name });
      kocowaSignupJobs.set(job.jobId, job);
      pruneJobMap(kocowaSignupJobs);

      void runKocowaSignupBatchJob(job, (updated) => {
        kocowaSignupJobs.set(job.jobId, updated);
      }).catch((err: any) => {
        console.error('[KocowaSignup] Erro fatal no lote:', err?.message || err);
        const current = kocowaSignupJobs.get(job.jobId);
        if (current) {
          current.status = 'failed';
          current.message = err?.message || 'Erro interno no worker Kocowa+';
          current.updatedAt = new Date().toISOString();
          kocowaSignupJobs.set(job.jobId, { ...current });
        }
      });

      sendJson(res, 200, { success: true, jobId: job.jobId, job });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao iniciar automação Kocowa+' });
    }
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/kocowa-signup/status') {
    const jobId = String(parsedUrl.query?.jobId || '').trim();
    if (!jobId) {
      sendJson(res, 400, { success: false, message: 'jobId é obrigatório.' });
      return;
    }
    const job = kocowaSignupJobs.get(jobId);
    if (!job) {
      sendJson(res, 404, { success: false, message: 'Job Kocowa+ não encontrado.' });
      return;
    }
    sendJson(res, 200, { success: true, job });
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/kocowa-signup/history') {
    try {
      const accounts = getKocowaSignupHistory();
      sendJson(res, 200, { success: true, accounts });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao carregar histórico Kocowa+' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/kocowa-signup/open-checkout') {
    try {
      const data = await readJsonBody(req);
      const email = String(data.email || '').trim();
      const password = String(data.password || '');
      const bp = data.billingProfile && typeof data.billingProfile === 'object' ? data.billingProfile : undefined;
      const billingProfile = bp
        ? {
            firstName: bp.firstName ? String(bp.firstName) : undefined,
            lastName: bp.lastName ? String(bp.lastName) : undefined,
            address1: bp.address1 ? String(bp.address1) : undefined,
            city: bp.city ? String(bp.city) : undefined,
            state: bp.state ? String(bp.state) : undefined,
            cep: bp.cep ? String(bp.cep) : undefined,
          }
        : undefined;
      const result = await openAssistedKocowaCheckout({ email, password, billingProfile });
      sendJson(res, result.success ? 200 : 400, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao abrir checkout Kocowa+' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/kocowa-signup/checkout-inspect') {
    try {
      const data = await readJsonBody(req);
      const sessionId = String(data.sessionId || '').trim();
      if (!sessionId) {
        sendJson(res, 400, { success: false, message: 'sessionId é obrigatório.' });
        return;
      }
      const result = await inspectAssistedKocowaCheckout(sessionId);
      sendJson(res, result.success ? 200 : 400, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao inspecionar checkout Kocowa+' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/kocowa-signup/checkout-confirm') {
    try {
      const data = await readJsonBody(req);
      const sessionId = String(data.sessionId || '').trim();
      const authorized = Boolean(data.authorized);
      if (!sessionId) {
        sendJson(res, 400, { success: false, message: 'sessionId é obrigatório.' });
        return;
      }
      const result = await confirmAssistedKocowaCheckout(sessionId, authorized);
      sendJson(res, result.success ? 200 : 400, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao confirmar pagamento Kocowa+' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/kocowa-signup/checkout-close') {
    try {
      const data = await readJsonBody(req);
      const sessionId = String(data.sessionId || '').trim();
      if (!sessionId) {
        sendJson(res, 400, { success: false, message: 'sessionId é obrigatório.' });
        return;
      }
      const result = await closeAssistedKocowaCheckout(sessionId);
      sendJson(res, 200, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao fechar sessão Kocowa+' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/kocowa-signup/check-plan') {
    try {
      const data = await readJsonBody(req);
      const email = String(data.email || '').trim();
      const password = String(data.password || '');
      const result = await verifyKocowaAccountPlan({ email, password });
      sendJson(res, result.success ? 200 : 400, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao verificar plano Kocowa+' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/iqiyi-signup/start') {
    try {
      const data = await readJsonBody(req);
      const password = String(data.password || '').trim();
      const quantity = Math.max(1, Math.min(20, Math.floor(Number(data.quantity) || 1)));
      const saveToCredentials = Boolean(data.saveToCredentials);

      const pwErr = validateIqiyiPassword(password);
      if (pwErr) {
        sendJson(res, 400, { success: false, message: pwErr });
        return;
      }

      const job = createIqiyiSignupBatchJob({ password, quantity, saveToCredentials });
      iqiyiSignupJobs.set(job.jobId, job);
      pruneJobMap(iqiyiSignupJobs);

      void runIqiyiSignupBatchJob(job, (updated) => {
        iqiyiSignupJobs.set(job.jobId, updated);
      }).catch((err: any) => {
        console.error('[IqiyiSignup] Erro fatal no lote:', err?.message || err);
        const current = iqiyiSignupJobs.get(job.jobId);
        if (current) {
          current.status = 'failed';
          current.message = err?.message || 'Erro interno no worker iQIYI';
          current.updatedAt = new Date().toISOString();
          iqiyiSignupJobs.set(job.jobId, { ...current });
        }
      });

      sendJson(res, 200, { success: true, jobId: job.jobId, job });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao iniciar automação iQIYI' });
    }
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/iqiyi-signup/status') {
    const jobId = String(parsedUrl.query?.jobId || '').trim();
    if (!jobId) {
      sendJson(res, 400, { success: false, message: 'jobId é obrigatório.' });
      return;
    }
    const job = iqiyiSignupJobs.get(jobId);
    if (!job) {
      sendJson(res, 404, { success: false, message: 'Job iQIYI não encontrado.' });
      return;
    }
    sendJson(res, 200, { success: true, job });
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/iqiyi-signup/history') {
    try {
      const accounts = getIqiyiSignupHistory();
      sendJson(res, 200, { success: true, accounts });
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao carregar histórico iQIYI' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/iqiyi-signup/open-vip-checkout') {
    try {
      const data = await readJsonBody(req);
      const email = String(data.email || '').trim();
      const password = String(data.password || '');
      const result = await openAssistedIqiyiVipCheckout({ email, password });
      sendJson(res, result.success ? 200 : 400, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao abrir checkout VIP do iQIYI' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/iqiyi-signup/close-vip-checkout') {
    try {
      const data = await readJsonBody(req);
      const sessionId = String(data.sessionId || '').trim();
      if (!sessionId) {
        sendJson(res, 400, { success: false, message: 'sessionId é obrigatório.' });
        return;
      }
      const result = await closeAssistedIqiyiVipCheckout(sessionId);
      sendJson(res, 200, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao fechar sessão iQIYI' });
    }
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/iqiyi-signup/check-vip') {
    try {
      const data = await readJsonBody(req);
      const email = String(data.email || '').trim();
      const password = String(data.password || '');
      const result = await verifyIqiyiAccountVip({ email, password });
      sendJson(res, result.success ? 200 : 400, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, message: e?.message || 'Erro ao verificar VIP do iQIYI' });
    }
    return;
  }

  if (method === 'GET' && path === '/api/whatsapp/pix-cpf-broadcast/status') {
    sendJson(res, 200, { success: true, ...getPixBroadcastStatus() });
    return;
  }

  if (method === 'POST' && path === '/api/whatsapp/credential-changed/notify') {
    try {
      const data = await readJsonBody(req);
      const result = await notifyClientsOfCredentialChange({
        credentialId: data.credentialId ? String(data.credentialId) : undefined,
        service: String(data.service || '').trim(),
        email: String(data.email || '').trim(),
        password: String(data.password || '').trim(),
      });
      sendJson(res, result.success ? 200 : 400, result);
    } catch (e: any) {
      sendJson(res, 500, { success: false, queuedCount: 0, message: e?.message || 'Erro ao notificar clientes' });
    }
    return;
  }

  // Rota de TESTE: envia mensagem de teste para um número específico com prefixo [TESTE]
  if (method === 'POST' && path === '/api/whatsapp/send-test') {
    try {
      const data = await readJsonBody(req);
      const phone = String(data.phone || '').replace(/\D/g, '').trim();
      const stage = String(data.stage || 'due');
      const clientName = String(data.clientName || 'Dorameira').trim();
      const service = String(data.service || 'Viki').trim();
      const price = String(data.price || 'R$ 24,90').trim();
      const expiryDate = String(data.expiryDate || new Date().toLocaleDateString('pt-BR')).trim();

      if (!phone || phone.length < 10) {
        sendJson(res, 400, { success: false, message: 'Número de telefone inválido (mínimo 10 dígitos)' });
        return;
      }

      const wsStatus = getWhatsAppStatus();
      if (wsStatus.state !== 'connected') {
        sendJson(res, 400, { success: false, message: 'WhatsApp não está conectado no servidor. Conecte primeiro.' });
        return;
      }

      let messageBody = '';
      if (stage === 'reminder') {
        messageBody = `Olá, ${clientName}! Tudo bem com você? ✨ Passando apenas para te avisar com carinho que a sua assinatura do *${service}* vence no dia ${expiryDate}. O valor da assinatura é de *${price}*. É apenas um lembrete para você poder se organizar com calma! Se tiver qualquer dúvida ou precisar de algo, estamos sempre à disposição por aqui. Tenha um ótimo dia e aproveite seus doramas! 🌸🍿`;
      } else if (stage === 'due') {
        messageBody = `Olá, ${clientName}! Tudo bem? Esperamos que sim! 🌸 Passando para lembrar que hoje é o dia do vencimento da sua assinatura do *${service}* no valor de *${price}*. Quer renovar hoje para manter seu acesso ativo? Se já realizou o pagamento, por favor desconsidere este recadinho. Qualquer dúvida, estou por aqui! 🍿✨`;
      } else if (stage === 'followup') {
        messageBody = `Olá, ${clientName}! Tudo bem? Notamos que o acesso à sua assinatura do *${service}* encerrou. Sabemos bem como a rotina do dia a dia é corrida! Caso queira continuar acompanhando seus doramas favoritos, me avise por aqui. Se precisar de qualquer ajuda, estou super à disposição! 💜`;
      } else if (stage === 'reactivation') {
        messageBody = `Olá, ${clientName}! Tudo bem? Sentimos muito a sua falta aqui na EuDorama! 🥰 Preparamos uma condição super especial para você voltar a maratonar seus doramas preferidos por apenas *${price}*! O que acha? Se quiser aproveitar ou se tiver qualquer dúvida, é só me responder aqui. Tenha um lindo dia! ✨🍿`;
      } else {
        messageBody = `Olá, ${clientName}! Esta é uma mensagem de teste da EuDorama. ✨`;
      }

      const fullMessage = `🧪 *[MENSAGEM DE TESTE - IGNORAR]*\n\n${messageBody}\n\n_— Teste enviado pelo painel EuDorama às ${new Date().toLocaleTimeString('pt-BR')} (Brasília)_`;

      // sendWhatsAppTextMessage já converte phone para JID internamente
      const jidPreview = formatPhoneToJid(phone);
      console.log('[Teste] Enviando para ' + phone + ' JID: ' + jidPreview);
      const result = await sendWhatsAppTextMessage(phone, fullMessage);
      console.log('[Teste] Resultado: success=' + result.success + ' id=' + result.messageId + ' err=' + result.error);

      if (result.success) {
        sendJson(res, 200, { success: true, message: 'Mensagem de teste enviada para +' + phone + '! ID: ' + (result.messageId || 'N/A'), jid: jidPreview });
      } else {
        sendJson(res, 400, { success: false, message: result.error || 'Falha ao enviar mensagem de teste' });
      }
    } catch (e) {
      sendJson(res, 500, { success: false, message: (e && e.message) || 'Erro interno ao enviar teste' });
    }
    return;
  }

  sendJson(res, 404, { success: false, message: 'Not Found' });
});

// Alinha keep-alive com Cloudflare Tunnel / Edge (evita erros 502 por fechamento prematuro de socket)
server.keepAliveTimeout = 95_000;
server.headersTimeout = 100_000;
server.requestTimeout = 120_000;

server.listen(PORT, '0.0.0.0', async () => {
  console.log('\nMotor de Automacao Eudorama rodando.');
  console.log(`Porta: ${PORT}`);
  console.log('Endpoints: /api/viki-tv-automation, /api/viki-password-automation e /api/whatsapp/*');
  console.log(MOTOR_TOKEN ? 'Auth: Bearer token ativo.' : 'Auth: sem token local configurado.');

  // Restaura sessão WhatsApp e leads do Supabase caso o container seja efêmero (ex.: Hugging Face Spaces)
  await restoreArtifactsFromSupabase();

  // Registra listeners de leads e IA (grupos + privado + comprovantes PIX) e inicia conexão WhatsApp
  initWhatsAppLeadListener();
  initWhatsAppGroupAi();
  initWhatsAppPrivateAi();
  initWhatsAppPaymentAi();
  initWhatsAppAdminSelfAi();
  initWhatsAppLabelAutomation();
  void connectWhatsApp();
  startArtifactsBackupLoop();

  // Inicia o agendador de cobranças e a verificação diária de leads (Seg-Sáb SOMENTE entre 15h e 20h Brasília)
  startDailyChargeScheduler();
  startPixBroadcastScheduler();
  let lastLeadCycleDay = '';
  const checkDailyLeadCycle = () => {
    const brasilia = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const dayKey = brasilia.toISOString().slice(0, 10);
    const dayOfWeek = brasilia.getUTCDay(); // 0 = Domingo
    const hour = brasilia.getUTCHours();
    if (dayOfWeek !== 0 && hour >= 15 && hour < 20 && lastLeadCycleDay !== dayKey) {
      if (getWhatsAppStatus().state !== 'connected') return;
      lastLeadCycleDay = dayKey;
      void runLeadAutomationCycle();
    }
  };
  setInterval(checkDailyLeadCycle, 60 * 1000);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Motor] Unhandled Rejection capturado (servidor mantido ativo):', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[Motor] Uncaught Exception capturada:', err);
});

const shutdownGracefully = (signal: string) => {
  console.log(`\n[Motor] Recebido ${signal}. Encerrando socket WhatsApp, salvando estado e encerrando servidor HTTP com segurança...`);
  closeWhatsAppSocketForShutdown();
  void backupArtifactsToSupabase().finally(() => {
    server.close(() => {
      process.exit(0);
    });
  });
  setTimeout(() => process.exit(0), 5000).unref();
};

process.on('SIGINT', () => shutdownGracefully('SIGINT'));
process.on('SIGTERM', () => shutdownGracefully('SIGTERM'));
