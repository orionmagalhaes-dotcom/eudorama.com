import { getServerSupabase } from './supabaseServer.ts';
import { getPhoneDigitsVariants, getWhatsAppStatus, sendWhatsAppTextMessage } from './whatsappService.ts';
import { isAuthorizedAdminPhone, isBlockedAiPhone } from './adminAccess.ts';
import {
  getAssignedCredentialId,
  getCanonicalServiceKey,
  getClientServiceExpiryMs,
  normalizeSubscriptions,
} from '../services/credentialRebalance.ts';

const RECENT_NOTIFY_DEDUP_MS = 60 * 1000;
const recentNotifySignatures = new Map<string, number>();

const CANONICAL_DISPLAY: Record<string, string> = {
  viki: 'Viki Pass',
  iqiyi: 'IQIYI',
  kocowa: 'Kocowa+',
  wetv: 'WeTV',
  dramabox: 'DramaBox',
  youku: 'Youku',
};

function getDisplayServiceName(service: string): string {
  const clean = String(service || '').split('|')[0].trim();
  const key = getCanonicalServiceKey(clean);
  return CANONICAL_DISPLAY[key] || clean || 'Aplicativo';
}

function buildCredentialChangedMessage(
  clientName: string | undefined | null,
  serviceDisplay: string,
  email: string,
  password: string
): string {
  const raw = String(clientName || '').trim();
  const firstName =
    raw && raw.toLowerCase() !== 'null' && raw.toLowerCase() !== 'sem nome'
      ? raw.split(/\s+/)[0]
      : 'Dorameira';

  return (
    `Olá, ${firstName}! Tudo bem com você? 💜\n\n` +
    `Passando para avisar com carinho que a credencial de acesso do seu *${serviceDisplay}* foi atualizada.\n\n` +
    `📧 *E-mail:* ${email}\n` +
    `🔑 *Senha:* ${password}\n\n` +
    `Se o aplicativo pedir para entrar novamente na TV ou no celular, basta usar esses novos dados acima. Qualquer dúvida, estou à disposição por aqui! Bom dorama! 🌸🍿✨`
  );
}

export async function notifyClientsOfCredentialChange(params: {
  credentialId?: string;
  service: string;
  email: string;
  password: string;
}): Promise<{ success: boolean; queuedCount: number; message: string }> {
  const service = String(params.service || '').trim();
  const email = String(params.email || '').trim();
  const password = String(params.password || '').trim();
  let credentialId = params.credentialId ? String(params.credentialId).trim() : '';

  if (!email || !password || !service) {
    return { success: false, queuedCount: 0, message: 'Dados da credencial incompletos.' };
  }
  if (email.toLowerCase().includes('demo')) {
    return { success: true, queuedCount: 0, message: 'Credencial demo ignorada.' };
  }

  const supabase = getServerSupabase();
  if (!credentialId) {
    const { data: credRow } = await supabase
      .from('credentials')
      .select('id,is_visible')
      .ilike('email', email)
      .maybeSingle();
    if (!credRow?.id) {
      return { success: false, queuedCount: 0, message: 'Credencial não encontrada no banco.' };
    }
    if (!credRow.is_visible) {
      return { success: true, queuedCount: 0, message: 'Credencial oculta ignorada.' };
    }
    credentialId = String(credRow.id);
  } else {
    const { data: credRow } = await supabase
      .from('credentials')
      .select('is_visible')
      .eq('id', credentialId)
      .maybeSingle();
    if (credRow && credRow.is_visible === false) {
      return { success: true, queuedCount: 0, message: 'Credencial oculta ignorada.' };
    }
  }

  const dedupKey = `${credentialId}::${email.toLowerCase()}::${password}`;
  const lastAt = recentNotifySignatures.get(dedupKey) || 0;
  if (Date.now() - lastAt < RECENT_NOTIFY_DEDUP_MS) {
    return { success: true, queuedCount: 0, message: 'Notificação já disparada recentemente para esta credencial.' };
  }
  recentNotifySignatures.set(dedupKey, Date.now());

  const wsStatus = getWhatsAppStatus();
  if (wsStatus.state !== 'connected') {
    console.warn(`[CredNotify] ⚠️ WhatsApp desconectado; não foi possível notificar clientes de ${email}.`);
    return { success: false, queuedCount: 0, message: 'WhatsApp desconectado no motor.' };
  }

  const { data: clients, error } = await supabase
    .from('clients')
    .select('id,client_name,phone_number,subscriptions,duration_months,deleted,manual_credentials')
    .eq('deleted', false);

  if (error || !Array.isArray(clients)) {
    return { success: false, queuedCount: 0, message: 'Erro ao buscar clientes no Supabase.' };
  }

  const cleanServiceLower = service.split('|')[0].trim().toLowerCase();
  const seenDigits = new Set<string>();
  const myPhone = String(wsStatus.userPhone || '').replace(/\D/g, '');
  const targets: Array<{ phone: string; name: string }> = [];

  for (const client of clients) {
    const linkedCredId = getAssignedCredentialId(client.manual_credentials, cleanServiceLower);
    if (linkedCredId !== credentialId) continue;

    // Garante que apenas clientes ATIVOS neste aplicativo específico recebam a mensagem
    const subs = normalizeSubscriptions(client.subscriptions || [], client.duration_months || 1);
    if (subs.length === 0) continue;
    const subInfo = getClientServiceExpiryMs(client, cleanServiceLower);
    if (!subInfo.hasService || !subInfo.isActive) continue;

    const digits = String(client.phone_number || '').replace(/\D/g, '');
    if (!digits || digits.length < 10) continue;
    if (isAuthorizedAdminPhone(digits) || isBlockedAiPhone(digits)) continue;
    if (myPhone && getPhoneDigitsVariants(myPhone).some((v) => getPhoneDigitsVariants(digits).includes(v))) continue;

    const variants = getPhoneDigitsVariants(digits);
    if (variants.some((v) => seenDigits.has(v))) continue;
    variants.forEach((v) => seenDigits.add(v));

    targets.push({
      phone: digits,
      name: String(client.client_name || '').trim(),
    });
  }

  if (targets.length === 0) {
    console.log(`[CredNotify] Nenhum cliente ativo vinculado à credencial ${email} (${service}).`);
    return { success: true, queuedCount: 0, message: 'Nenhum cliente ativo vinculado a esta credencial.' };
  }

  const serviceDisplay = getDisplayServiceName(service);

  // Dispara em segundo plano com intervalo anti-ban suave entre envios
  void (async () => {
    let sent = 0;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      const msg = buildCredentialChangedMessage(t.name, serviceDisplay, email, password);
      const res = await sendWhatsAppTextMessage(t.phone, msg);
      if (res.success) sent++;
      if (i < targets.length - 1) {
        const delayMs = 4000 + Math.floor(Math.random() * 4000);
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    console.log(
      `[CredNotify] ✅ Notificação de atualização (${serviceDisplay} — ${email}) concluída: ${sent}/${targets.length} cliente(s) ativo(s) avisado(s).`
    );
  })();

  return {
    success: true,
    queuedCount: targets.length,
    message: `Enviando nova credencial para ${targets.length} cliente(s) ativo(s) desta conta.`,
  };
}
