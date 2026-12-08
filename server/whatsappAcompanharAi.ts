import fs from 'fs';
import path from 'path';
import { getServerSupabase } from './supabaseServer.ts';
import { callGeminiWithFallback } from './geminiClient.ts';
import {
  getAllStoredChatSummaries,
  getChatLabelsForContact,
  getChatTranscript,
  getJidsWithChatLabel,
  getLabeledMessageIdsForContact,
  getPhoneDigitsVariants,
  requestOnDemandChatHistory,
  sendWhatsAppTextMessage,
  syncChatHistoryFromSupabase,
  type StoredChatMessage
} from './whatsappService.ts';
import { getLeadsNotPurchasedList } from './whatsappLeadManager.ts';

export type AcompanharProposedItem = {
  index: number;
  phoneDigits: string;
  formattedPhone: string;
  jid: string;
  name: string;
  labels: string[];
  transcriptCount: number;
  shouldSend: boolean;
  summary: string;
  proposedMessage: string;
};

export type AcompanharReviewPlan = {
  createdAt: string;
  speakerName: string;
  onlyMonthly: boolean;
  totalAcompanhar: number;
  toSend: AcompanharProposedItem[];
  skipped: Array<{
    phoneDigits: string;
    formattedPhone: string;
    name: string;
    summary: string;
    transcriptCount: number;
  }>;
  formattedReport: string;
};

const supabase = getServerSupabase();
const PLAN_FILE = path.resolve(process.cwd(), 'artifacts/whatsapp-acompanhar-plan.json');
const CHARGE_LOGS_FILE = path.resolve(process.cwd(), 'artifacts/whatsapp-charge-logs.json');
const plansBySpeaker = new Map<string, AcompanharReviewPlan>();

try {
  if (fs.existsSync(PLAN_FILE)) {
    const raw = JSON.parse(fs.readFileSync(PLAN_FILE, 'utf-8'));
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v === 'object') plansBySpeaker.set(k, v as AcompanharReviewPlan);
      }
    }
  }
} catch { }

function savePlansToFile() {
  try {
    const dir = path.dirname(PLAN_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const obj: Record<string, AcompanharReviewPlan> = {};
    for (const [k, v] of plansBySpeaker.entries()) obj[k] = v;
    fs.writeFileSync(PLAN_FILE, JSON.stringify(obj, null, 2), 'utf-8');
  } catch { }
}

export function getLatestAcompanharPlan(speakerName = 'Orion'): AcompanharReviewPlan | null {
  return plansBySpeaker.get(speakerName) || plansBySpeaker.get('Orion') || null;
}

function formatPhoneBr(digitsRaw: string): string {
  const digits = String(digitsRaw || '').replace(/\D/g, '');
  const with55 = digits.startsWith('55') ? digits : digits.length >= 10 ? `55${digits}` : digits;
  if (with55.startsWith('55') && with55.length === 12) {
    return `+55 ${with55.slice(2, 4)} ${with55.slice(4, 8)}-${with55.slice(8)}`;
  }
  if (with55.startsWith('55') && with55.length === 13) {
    return `+55 ${with55.slice(2, 4)} ${with55.slice(4, 9)}-${with55.slice(9)}`;
  }
  return with55 ? `+${with55}` : digitsRaw;
}

function formatTsBrasilia(tsMs: number): string {
  const d = new Date(tsMs - 3 * 3600 * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${dd}/${mm} ${hh}:${mi}`;
}

function calculateExpiry(startDateStr: string, durationMonths: number): Date {
  const d = new Date(startDateStr);
  if (Number.isNaN(d.getTime())) return new Date(0);
  const next = new Date(d);
  next.setDate(next.getDate() + (durationMonths || 1) * 30);
  return next;
}

function getDaysRemaining(expiry: Date): number {
  const now = new Date();
  const todayMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const expMidnight = new Date(expiry.getFullYear(), expiry.getMonth(), expiry.getDate()).getTime();
  return Math.round((expMidnight - todayMidnight) / 86400_000);
}

function normalizeSubs(subs: any, defaultDuration = 1): string[] {
  if (Array.isArray(subs)) return subs.map((s) => String(s || '').trim()).filter(Boolean);
  if (typeof subs === 'string') {
    const cleaned = subs.replace(/^\{|\}$/g, '').trim();
    if (!cleaned) return [];
    return cleaned.split(/[;,+]/).map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
  }
  return [];
}

function formatTranscriptForPrompt(messages: StoredChatMessage[]): string {
  if (!messages.length) {
    return '(Sem mensagens sincronizadas do aparelho neste momento — baseie-se nas etiquetas, campanhas enviadas e status do Supabase)';
  }
  return messages
    .slice(-20)
    .map((m) => {
      const who = m.fromMe ? 'EuDorama' : `Cliente${m.pushName ? ` (${m.pushName})` : ''}`;
      const body = [m.mediaLabel, m.text, m.aiSummary ? `[${m.aiSummary}]` : ''].filter(Boolean).join(' ');
      return `[${formatTsBrasilia(m.timestampMs)}] ${who}: ${body.slice(0, 420)}`;
    })
    .join('\n');
}

export async function reviewAcompanharContacts(options?: {
  onlyMonthly?: boolean;
  speakerName?: string;
  labelName?: string | null;
  onlyUnanswered?: boolean;
  customInstruction?: string | null;
  adminLearningsText?: string | null;
}): Promise<AcompanharReviewPlan> {
  const speakerName = options?.speakerName || 'Orion';
  const onlyMonthly = Boolean(options?.onlyMonthly);
  const onlyUnanswered = Boolean(options?.onlyUnanswered);
  const targetLabel = options?.labelName?.trim() || (onlyUnanswered ? '' : 'ACOMPANHAR');
  const customInstruction = String(options?.customInstruction || '').trim();
  const adminLearningsText = String(options?.adminLearningsText || '').trim();

  await syncChatHistoryFromSupabase();

  let targetJids: string[] = [];
  if (targetLabel) {
    targetJids = getJidsWithChatLabel(targetLabel);
  } else if (onlyUnanswered) {
    targetJids = getAllStoredChatSummaries(35)
      .filter((s) => !s.lastFromMe && /^\d{10,15}$/.test(s.phoneKey))
      .map((s) => `${s.phoneKey}@s.whatsapp.net`);
  } else {
    targetJids = getJidsWithChatLabel('ACOMPANHAR');
  }
  const [{ data: clientsData }, { data: historyLogsData }, leadsList] = await Promise.all([
    supabase
      .from('clients')
      .select('id,client_name,phone_number,subscriptions,duration_months,deleted,game_progress,created_at'),
    supabase
      .from('history_logs')
      .select('action,details,created_at')
      .order('created_at', { ascending: false })
      .limit(150),
    getLeadsNotPurchasedList().catch(() => [])
  ]);

  const allClients = Array.isArray(clientsData) ? clientsData : [];
  const recentHistoryLogs = Array.isArray(historyLogsData) ? historyLogsData : [];
  let recentChargeLogs: any[] = [];
  try {
    if (fs.existsSync(CHARGE_LOGS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CHARGE_LOGS_FILE, 'utf-8'));
      if (Array.isArray(parsed)) recentChargeLogs = parsed.slice(0, 250);
    }
  } catch { }

  type ContactDossier = {
    phoneDigits: string;
    formattedPhone: string;
    jid: string;
    displayName: string;
    labels: string[];
    transcript: StoredChatMessage[];
    dossierText: string;
  };

  const dossiers: ContactDossier[] = [];
  const seenPhones = new Set<string>();

  for (const jid of targetJids) {
    const rawDigits = jid.split('@')[0].split(':')[0].replace(/\D/g, '');
    if (rawDigits.length < 8) continue;
    const phoneDigits = rawDigits.startsWith('55') ? rawDigits : `55${rawDigits}`;
    const variants = new Set(getPhoneDigitsVariants(phoneDigits));
    if (Array.from(variants).some((v) => seenPhones.has(v))) continue;
    for (const v of variants) seenPhones.add(v);

    const client = allClients.find((c: any) => {
      const cd = String(c.phone_number || '').replace(/\D/g, '');
      return getPhoneDigitsVariants(cd).some((v) => variants.has(v));
    });

    if (onlyMonthly && client) {
      const rawSubs = normalizeSubs(client.subscriptions, client.duration_months || 1);
      const hasAnyMonthly = rawSubs.some((s) => (parseInt(s.split('|')[3] || String(client.duration_months || 1)) || 1) === 1);
      const hasNonMonthly = rawSubs.some((s) => (parseInt(s.split('|')[3] || String(client.duration_months || 1)) || 1) > 1);
      if (hasNonMonthly && !hasAnyMonthly) {
        continue; // Restrição da Iohanna: oculta contas exclusivamente não mensais/anuais
      }
    }

    const gp = (client?.game_progress || {}) as Record<string, any>;

    // Tenta puxar histórico sob demanda se tivermos poucas mensagens salvas
    let transcript = getChatTranscript(jid);
    if (transcript.length < 4) {
      const labeledMsgs = getLabeledMessageIdsForContact(jid);
      if (transcript.length > 0) {
        const oldest = transcript[0];
        await requestOnDemandChatHistory({
          jid: oldest.remoteJid || jid,
          anchorMsgId: oldest.id,
          anchorFromMe: oldest.fromMe,
          anchorTimestampMs: oldest.timestampMs,
          count: 25,
          waitMs: 2200
        });
      } else if (gp._client_promo_last_msg_id && gp._client_promo_last_msg_ts) {
        await requestOnDemandChatHistory({
          jid: gp._client_promo_last_jid || jid,
          anchorMsgId: String(gp._client_promo_last_msg_id),
          anchorFromMe: true,
          anchorTimestampMs: Number(gp._client_promo_last_msg_ts) * 1000,
          count: 25,
          waitMs: 2200
        });
      } else if (gp._reactivation_last_msg_id && gp._reactivation_last_msg_ts) {
        await requestOnDemandChatHistory({
          jid: gp._reactivation_last_jid || jid,
          anchorMsgId: String(gp._reactivation_last_msg_id),
          anchorFromMe: true,
          anchorTimestampMs: Number(gp._reactivation_last_msg_ts) * 1000,
          count: 25,
          waitMs: 2200
        });
      } else if (labeledMsgs.length > 0) {
        await requestOnDemandChatHistory({
          jid: labeledMsgs[0].jid,
          anchorMsgId: labeledMsgs[0].messageId,
          anchorFromMe: false,
          anchorTimestampMs: Date.now(),
          count: 25,
          waitMs: 1800
        });
      }
      transcript = getChatTranscript(jid);
    }

    const lead = leadsList.find((l) => getPhoneDigitsVariants(l.phoneNumber).some((v) => variants.has(v)));
    const pushNameFromChat = [...transcript].reverse().find((m) => !m.fromMe && m.pushName)?.pushName;
    const rawName = String(client?.client_name || lead?.name || pushNameFromChat || '').trim();
    const displayName = rawName && !/^\+?\d[\d\s()-]+$/.test(rawName) ? rawName : formatPhoneBr(phoneDigits);
    const labels = getChatLabelsForContact(jid);

    let dbStatusLines: string[] = [];
    if (!client) {
      dbStatusLines.push('Cadastro em clients: NÃO CADASTRADO (Lead / novo interessado que ainda não concluiu compra).');
      if (lead) {
        dbStatusLines.push(`Registro de Lead: estágio=${lead.stage}, entrada=${lead.firstMessageAt}, última msg="${lead.lastMessageText || ''}"`);
      }
    } else if (client.deleted) {
      dbStatusLines.push(`Cadastro em clients: EX-CLIENTE NA LIXEIRA (deleted=true, sem acesso ativo).`);
      if (gp._last_services) dbStatusLines.push(`Últimos apps que já teve: ${JSON.stringify(gp._last_services)}`);
      if (gp._reactivation_campaign_sent_at) {
        dbStatusLines.push(
          `Campanha Reativação enviada: etapa1=${gp._reactivation_campaign_sent_at}, etapa2=${gp._reactivation_step2_sent_at || '-'}, etapa3=${gp._reactivation_step3_sent_at || '-'}`
        );
      }
    } else {
      const subs = normalizeSubs(client.subscriptions, client.duration_months || 1);
      const subDescriptions = subs.map((s) => {
        const p = s.split('|');
        const app = p[0] || 'App';
        const start = p[1] || '';
        const dur = parseInt(p[3] || String(client.duration_months || 1)) || 1;
        const tol = p[4] || '';
        const paidAt = p[5] || start;
        const exp = calculateExpiry(start, dur);
        const rem = getDaysRemaining(exp);
        return `${app} (início/pago=${paidAt.slice(0, 10)}, vence em ${exp.toLocaleDateString('pt-BR')}, saldo=${rem}d${tol ? `, tolerância=${tol}` : ''})`;
      });
      dbStatusLines.push(`Cadastro em clients: CLIENTE ATIVO (${subDescriptions.length} app(s)): ${subDescriptions.join(' ; ') || 'nenhum app'}`);
      if (gp._client_promo_sent_at) {
        dbStatusLines.push(
          `Recebeu Promo Cliente (apps extras ${JSON.stringify(gp._client_promo_offered_apps || [])}) em ${gp._client_promo_sent_at}${gp._client_promo_purchased_at ? ` (comprou em ${gp._client_promo_purchased_at})` : ' (ainda não comprou os apps extras)'}`
        );
      }
    }

    if (gp._observation) {
      dbStatusLines.push(`Observação do admin no painel: "${String(gp._observation).slice(0, 220)}"`);
    }
    if (gp._charge_whatsapp_last_at) {
      dbStatusLines.push(`Última cobrança automática: ${gp._charge_whatsapp_last_service || ''} em ${gp._charge_whatsapp_last_at}`);
    }

    const contactChargeLogs = recentChargeLogs
      .filter((l) => getPhoneDigitsVariants(String(l.phoneNumber || '')).some((v) => variants.has(v)) && l.status === 'success')
      .slice(0, 3)
      .map((l) => `${String(l.timestamp || '').slice(0, 16)} - ${l.stage} (${l.service || ''})`);
    if (contactChargeLogs.length > 0) {
      dbStatusLines.push(`Últimos disparos automáticos: ${contactChargeLogs.join(' | ')}`);
    }

    const lastDigits4 = phoneDigits.slice(-4);
    const matchingSysLogs = recentHistoryLogs
      .filter((h: any) => {
        const det = String(h.details || '').toLowerCase();
        return (
          (rawName && rawName.length > 2 && det.includes(rawName.toLowerCase())) ||
          det.includes(lastDigits4)
        );
      })
      .slice(0, 3)
      .map((h: any) => `${String(h.created_at || '').slice(0, 16)} [${h.action}] ${String(h.details || '').slice(0, 120)}`);
    if (matchingSysLogs.length > 0) {
      dbStatusLines.push(`Logs recentes no sistema: ${matchingSysLogs.join(' | ')}`);
    }

    const dossierText = [
      `TELEFONE: ${phoneDigits} (${formatPhoneBr(phoneDigits)})`,
      `NOME IDENTIFICADO: ${displayName}`,
      `ETIQUETAS NO WHATSAPP: ${labels.join(', ') || 'Acompanhar'}`,
      ...dbStatusLines,
      `CONVERSA NO WHATSAPP (${transcript.length} msg(s) carregadas):`,
      formatTranscriptForPrompt(transcript)
    ].join('\n');

    dossiers.push({
      phoneDigits,
      formattedPhone: formatPhoneBr(phoneDigits),
      jid,
      displayName,
      labels,
      transcript,
      dossierText
    });
  }

  const aiDecisions = new Map<string, { shouldSend: boolean; summary: string; proposedMessage: string }>();
  const CHUNK_SIZE = 8;

  const scopeDescription = targetLabel
    ? `marcados com a etiqueta *"${targetLabel}"*`
    : 'com mensagens recentes aguardando resposta';
  const learningsSection = adminLearningsText
    ? `\nREGRAS E PREFERÊNCIAS APRENDIDAS COM O ADMIN (SIGA SEMPRE):\n${adminLearningsText}\n`
    : '';
  const customSection = customInstruction
    ? `\nINSTRUÇÃO ESPECÍFICA DO ADMIN PARA ESTA TAREFA:\n"${customInstruction}"\n`
    : '';

  for (let i = 0; i < dossiers.length; i += CHUNK_SIZE) {
    const chunk = dossiers.slice(i, i + CHUNK_SIZE);
    const prompt = `Você é o assistente comercial e de relacionamento da *EuDorama* (assinaturas compartilhadas de apps de doramas: Viki Pass, IQIYI, WeTV, Kocowa+, DramaBox e Youku).
Data/hora atual (Brasília): ${formatTsBrasilia(Date.now())}.
${learningsSection}${customSection}
Abaixo estão ${chunk.length} contatos do WhatsApp Business ${scopeDescription}.
Muitos desses contatos pediram chave PIX, enviaram áudios ou imagens (cujas transcrições/descrições já aparecem entre colchetes na conversa!), demonstraram interesse em assinar/renovar ou receberam proposta promocional, mas ainda não concluíram o pagamento.

SUA TAREFA PARA CADA CONTATO:
1. Leia atentamente toda a conversa do WhatsApp (incluindo áudios transcritos e imagens analisadas), as etiquetas, os números, as campanhas recebidas e triangule com o status real no Supabase.
2. Decida \`shouldSend\` (true ou false):
   - \`true\`: se há indício de pagamento/contratação/renovação/promoção/dúvida em aberto (ou conforme a instrução específica do admin acima).
   - \`false\`: se o cliente JÁ realizou o pagamento/renovação recentemente (está com tudo ativo em dia sem nenhum pedido novo pendente depois disso), OU se recusou explicitamente na conversa, OU se não se encaixa no filtro específico pedido pelo admin.
3. Escreva \`summary\` (1 a 2 frases curtas e diretas): explique claramente ao administrador o que você entendeu do contexto daquela conversa/cliente (ex.: "Pediu a chave PIX para Viki Pass e ainda não enviou comprovante", ou "Ex-cliente na lixeira após campanha de reativação, demonstrou interesse mas não finalizou", ou "Já pagou o IQIYI hoje, acesso ativo"). Se não havia mensagens antigas sincronizadas do celular para aquele chat, mencione isso com transparência no resumo indicando em que dados você se baseou.
4. Quando \`shouldSend = true\`, escreva \`proposedMessage\`:
   - Mensagem para enviar no WhatsApp da pessoa, **muito amigável, leve, educada e natural** (em português brasileiro, com 1 ou 2 emojis suaves como 🌸, 😊 ou 💜).
   - **NÃO faça cobrança dura nem pressione.** Pergunte com carinho se ela ainda tem interesse, se conseguiu fazer o PIX tranquilamente ou se ficou alguma dúvida em que você possa ajudar.
   - Personalize com o primeiro nome da pessoa (se souber o nome real; se o nome for apenas número ou "Dorameira", diga apenas "Oi! Tudo bem? 🌸") e mencione sutilmente o contexto (ex.: o app, o PIX, a promoção ou a renovação) apenas quando você tiver certeza pelo contexto.

CONTATOS PARA ANALISAR:
${chunk.map((c, idx) => `--- CONTATO ${idx + 1} ---\n${c.dossierText}`).join('\n\n')}

Responda APENAS JSON válido no formato:
{
  "items": [
    {
      "phoneDigits": "string (exatamente o TELEFONE numérico informado)",
      "shouldSend": boolean,
      "summary": "string",
      "proposedMessage": "string (vazio se shouldSend=false)"
    }
  ]
}`;

    const res = await callGeminiWithFallback({
      feature: 'privado_credenciais',
      parts: [{ text: prompt }],
      temperature: 0.25,
      maxOutputTokens: 3500,
      jsonMode: true
    });

    const items = Array.isArray(res.json?.items) ? res.json.items : [];
    for (const item of items) {
      const p = String(item?.phoneDigits || '').replace(/\D/g, '');
      if (p) {
        aiDecisions.set(p, {
          shouldSend: Boolean(item.shouldSend),
          summary: String(item.summary || '').trim(),
          proposedMessage: String(item.proposedMessage || '').trim()
        });
      }
    }
  }

  const toSend: AcompanharProposedItem[] = [];
  const skipped: AcompanharReviewPlan['skipped'] = [];

  for (const d of dossiers) {
    const decision = aiDecisions.get(d.phoneDigits);
    const firstName = d.displayName.startsWith('+') ? '' : d.displayName.split(' ')[0];
    const fallbackMsg = `Oi${firstName ? `, ${firstName}` : ''}! Tudo bem com você? 🌸 Passando só para saber se ficou alguma dúvida ou se você ainda tem interesse em ativar seu acesso aqui na EuDorama. Se precisar de qualquer ajuda, estou por aqui! 😊`;

    const shouldSend = decision ? decision.shouldSend : true;
    const summary = decision?.summary || 'Contato marcado com ACOMPANHAR pendente de retorno.';
    const proposedMessage = decision?.proposedMessage || fallbackMsg;

    if (shouldSend) {
      toSend.push({
        index: toSend.length + 1,
        phoneDigits: d.phoneDigits,
        formattedPhone: d.formattedPhone,
        jid: d.jid,
        name: d.displayName,
        labels: d.labels,
        transcriptCount: d.transcript.length,
        shouldSend: true,
        summary,
        proposedMessage
      });
    } else {
      skipped.push({
        phoneDigits: d.phoneDigits,
        formattedPhone: d.formattedPhone,
        name: d.displayName,
        summary,
        transcriptCount: d.transcript.length
      });
    }
  }

  const lines: string[] = [];
  const headerTitle = targetLabel
    ? `📋 *Análise das Conversas — Etiqueta "${targetLabel}"*`
    : `📋 *Análise das Conversas Recentes sem Resposta*`;
  lines.push(headerTitle);
  lines.push(`Total analisado: *${dossiers.length}* | Sugeridos para retorno amigável: *${toSend.length}* | Pulados (já pagos/em dia): *${skipped.length}*`);

  if (toSend.length > 0) {
    lines.push(`\n💬 *Mensagens que vou enviar (aguardando sua aprovação):*`);
    for (const item of toSend) {
      lines.push(
        `\n*${item.index}. ${item.name}* (${item.formattedPhone})\n• *O que entendi:* ${item.summary}\n• *Mensagem:* _"${item.proposedMessage}"_`
      );
    }
  } else {
    lines.push(`\n✅ Nenhum contato com *ACOMPANHAR* parece precisar de follow-up de pagamento neste momento.`);
  }

  if (skipped.length > 0) {
    lines.push(`\n⏭️ *Pulados por já estarem pagos/ativos ou sem pendência (${skipped.length}):*`);
    for (const sk of skipped) {
      lines.push(`• *${sk.name}* (${sk.formattedPhone}): ${sk.summary}`);
    }
  }

  if (toSend.length > 0) {
    lines.push(
      `\n👉 *Deseja que eu envie essas ${toSend.length} mensagens agora?*\nVocê pode responder:\n• *"Sim, pode enviar todas"*\n• *"Envie só a 1, 3 e 5"* (ou pelos nomes)\n• Ou pedir para eu ajustar o texto de alguma antes de disparar.`
    );
  }

  const plan: AcompanharReviewPlan = {
    createdAt: new Date().toISOString(),
    speakerName,
    onlyMonthly,
    totalAcompanhar: dossiers.length,
    toSend,
    skipped,
    formattedReport: lines.join('\n')
  };

  plansBySpeaker.set(speakerName, plan);
  savePlansToFile();
  return plan;
}

export async function executeAcompanharSend(params: {
  speakerName?: string;
  selectedIndices?: number[] | null;
  excludeIndices?: number[] | null;
  customOverrides?: Array<{ index: number; message: string }> | null;
}): Promise<{
  success: boolean;
  sentCount: number;
  failedCount: number;
  replyText: string;
}> {
  const speakerName = params.speakerName || 'Orion';
  const plan = getLatestAcompanharPlan(speakerName);

  if (!plan || plan.toSend.length === 0) {
    return {
      success: false,
      sentCount: 0,
      failedCount: 0,
      replyText: `Ainda não há nenhuma lista pendente de mensagens do *ACOMPANHAR* para enviar. Peça primeiro: *"analise as conversas com acompanhar"* para eu montar o resumo e te mostrar as mensagens.`
    };
  }

  const overrideMap = new Map<number, string>();
  for (const ov of params.customOverrides || []) {
    if (ov?.index && ov?.message?.trim()) {
      overrideMap.set(Number(ov.index), ov.message.trim());
    }
  }

  const includeSet =
    Array.isArray(params.selectedIndices) && params.selectedIndices.length > 0
      ? new Set(params.selectedIndices.map(Number))
      : null;
  const excludeSet =
    Array.isArray(params.excludeIndices) && params.excludeIndices.length > 0
      ? new Set(params.excludeIndices.map(Number))
      : new Set<number>();

  const targets = plan.toSend.filter((item) => {
    if (excludeSet.has(item.index)) return false;
    if (includeSet && !includeSet.has(item.index)) return false;
    return true;
  });

  if (targets.length === 0) {
    return {
      success: false,
      sentCount: 0,
      failedCount: 0,
      replyText: `Nenhum número válido foi selecionado da lista (os itens vão de 1 a ${plan.toSend.length}). Quais números você quer que eu envie?`
    };
  }

  let sentCount = 0;
  let failedCount = 0;
  const resultLines: string[] = [];

  for (let i = 0; i < targets.length; i++) {
    const item = targets[i];
    const finalMsg = overrideMap.get(item.index) || item.proposedMessage;

    if (i > 0) {
      // Pausa humanizada anti-ban entre envios (8 a 13 segundos)
      const pauseMs = 8000 + Math.floor(Math.random() * 5000);
      await new Promise((r) => setTimeout(r, pauseMs));
    }

    const res = await sendWhatsAppTextMessage(item.phoneDigits, finalMsg);
    if (res.success) {
      sentCount++;
      resultLines.push(`✅ *${item.index}. ${item.name}* (${item.formattedPhone})`);
    } else {
      failedCount++;
      resultLines.push(`❌ *${item.index}. ${item.name}* (${item.formattedPhone}) — ${res.error || 'falha ao enviar'}`);
    }
  }

  // Remove da fila pendente os que já foram enviados com sucesso
  const sentIndices = new Set(
    targets
      .filter((_, idx) => resultLines[idx]?.startsWith('✅'))
      .map((t) => t.index)
  );
  plan.toSend = plan.toSend.filter((item) => !sentIndices.has(item.index));
  plansBySpeaker.set(speakerName, plan);
  savePlansToFile();

  const replyText = [
    `📨 *Follow-up Amigável ("ACOMPANHAR") Concluído!*`,
    `Enviadas com sucesso: *${sentCount}* | Falhas: *${failedCount}*`,
    '',
    ...resultLines
  ].join('\n');

  return {
    success: sentCount > 0,
    sentCount,
    failedCount,
    replyText
  };
}
