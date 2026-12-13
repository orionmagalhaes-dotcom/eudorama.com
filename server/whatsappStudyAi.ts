import fs from 'fs';
import path from 'path';
import {
  registerIncomingMessageHandler,
  replyToGroupMessage,
  sendWhatsAppTextMessage,
  type IncomingWhatsAppMessageEvent
} from './whatsappService.ts';
import { callGeminiWithFallback, getGeminiApiKey } from './geminiClient.ts';
import { isStudyAiPhone } from './adminAccess.ts';

const DAILY_LIMIT = 10;
const STATE_FILE = path.resolve(process.cwd(), 'artifacts/study-ai-state.json');

type StudyTurn = {
  role: 'user' | 'assistant';
  text: string;
  ts: number;
};

type StudyLearningNote = {
  id: string;
  text: string;
  createdAt: string;
};

type StudyAiPersistedState = {
  dailyUsage: {
    date: string;
    count: number;
  };
  learnings: StudyLearningNote[];
  history: StudyTurn[];
};

const processedMsgIds = new Set<string>();
let searchDisabledUntilMs = 0;

function getBrasiliaDateKey(): string {
  return new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function loadStudyState(): StudyAiPersistedState {
  const today = getBrasiliaDateKey();
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
      const usageDate = raw?.dailyUsage?.date === today ? today : today;
      const usageCount = raw?.dailyUsage?.date === today ? Number(raw?.dailyUsage?.count || 0) : 0;
      return {
        dailyUsage: { date: usageDate, count: usageCount },
        learnings: Array.isArray(raw?.learnings) ? raw.learnings.slice(-60) : [],
        history: Array.isArray(raw?.history) ? raw.history.slice(-14) : []
      };
    }
  } catch { }
  return {
    dailyUsage: { date: today, count: 0 },
    learnings: [],
    history: []
  };
}

function saveStudyState(state: StudyAiPersistedState) {
  try {
    const dir = path.dirname(STATE_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf-8');
    fs.renameSync(tmp, STATE_FILE);
  } catch { }
}

async function replyStudy(event: IncomingWhatsAppMessageEvent, text: string) {
  const clean = text.trim();
  const res = await replyToGroupMessage(event.jid, clean, event.rawMessage);
  if (!res.success && event.phoneDigits) {
    await sendWhatsAppTextMessage(event.phoneDigits, clean);
  }
}

function handleLocalMemoryCommands(text: string, state: StudyAiPersistedState): string | null {
  const trimmed = text.trim();

  if (/^(?:liste|listar|ver|quais)\s+(?:o\s+que\s+(?:voc[eê]\s+)?aprendeu|minhas\s+notas|meus\s+aprendizados|regras)\b/i.test(trimmed)) {
    if (state.learnings.length === 0) {
      return 'Ainda não salvei nenhuma preferência ou anotação sua. Quando quiser que eu memorize algo, diga: _"aprenda que..."_ ou _"lembre que..."_! 📚';
    }
    const list = state.learnings.map((l, idx) => `*${idx + 1}.* ${l.text}`).join('\n');
    return `🧠 *O que já memorizei para os seus estudos (${state.learnings.length}):*\n\n${list}`;
  }

  const forgetMatch = trimmed.match(/^(?:esque[çc]a|apague|remova)\s+(?:a\s+nota|o\s+item|a\s+regra)?\s*(\d{1,2})\b/i);
  if (forgetMatch) {
    const idx = parseInt(forgetMatch[1], 10) - 1;
    if (idx >= 0 && idx < state.learnings.length) {
      const removed = state.learnings.splice(idx, 1)[0];
      saveStudyState(state);
      return `🗑️ Removido da memória: _"${removed.text}"_`;
    }
    return 'Não encontrei esse número na sua lista. Diga *"listar aprendizados"* para conferir.';
  }

  const learnMatch = trimmed.match(/^(?:aprenda\s+que|lembre(?:-se)?\s+que|memorize\s+que|anote\s+que|saiba\s+que)\s+(.+)/i);
  if (learnMatch && learnMatch[1]?.trim()) {
    const note = learnMatch[1].trim();
    state.learnings.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      text: note,
      createdAt: new Date().toISOString()
    });
    saveStudyState(state);
    return `🧠 *Memorizado!* Vou levar isso em conta nas próximas respostas:\n\n_"${note}"_`;
  }

  return null;
}

async function handleStudyAiMessage(_event: IncomingWhatsAppMessageEvent): Promise<void> {
  // Acesso à IA pelo número 88994850344 foi completamente removido.
  return;
}

/* desativado */
async function _legacyHandleStudyAiMessage(event: IncomingWhatsAppMessageEvent): Promise<void> {
  if (event.fromMe || !event.jid || event.jid.endsWith('@g.us')) return;
  if (!event.phoneDigits || !isStudyAiPhone(event.phoneDigits)) return;
  if (!getGeminiApiKey()) return;

  const hasText = Boolean(event.text && event.text.trim());
  const hasImage = Boolean(event.imageBase64);
  const hasPdf = Boolean(event.documentBase64);
  if (!hasText && !hasImage && !hasPdf) return;

  const msgId = event.rawMessage?.key?.id;
  if (msgId && processedMsgIds.has(msgId)) return;
  if (msgId) {
    processedMsgIds.add(msgId);
    if (processedMsgIds.size > 300) {
      const first = processedMsgIds.values().next().value;
      if (first) processedMsgIds.delete(first);
    }
  }

  // Marca mídia como tratada para nenhum outro fluxo comercial tocar nela
  event.mediaHandled = true;

  const state = loadStudyState();
  const today = getBrasiliaDateKey();
  if (state.dailyUsage.date !== today) {
    state.dailyUsage = { date: today, count: 0 };
  }

  if (state.dailyUsage.count >= DAILY_LIMIT) {
    await replyStudy(
      event,
      `⏳ Você atingiu o limite diário de *${DAILY_LIMIT} perguntas* por hoje (${today.split('-').reverse().join('/')}).\n\nAmanhã a partir das 00h00 (horário de Brasília) seu limite será renovado automaticamente! 📚✨`
    );
    return;
  }

  const userText = (event.text || '').trim();
  if (userText) {
    const localReply = handleLocalMemoryCommands(userText, state);
    if (localReply) {
      state.dailyUsage.count += 1;
      state.history.push({ role: 'user', text: userText, ts: Date.now() });
      state.history.push({ role: 'assistant', text: localReply, ts: Date.now() });
      state.history = state.history.slice(-14);
      saveStudyState(state);
      await replyStudy(event, `${localReply}\n\n_(Pergunta ${state.dailyUsage.count}/${DAILY_LIMIT} de hoje)_`);
      return;
    }
  }

  const learningsBlock =
    state.learnings.length > 0
      ? state.learnings.map((l, i) => `${i + 1}. ${l.text}`).join('\n')
      : 'Nenhuma preferência salva ainda.';

  const historyBlock =
    state.history.length > 0
      ? state.history
          .slice(-10)
          .map((t) => `${t.role === 'user' ? 'Usuário' : 'Tutora IA'}: ${t.text}`)
          .join('\n')
      : 'Início da conversa.';

  const systemInstruction = `Você é uma assistente de IA geral, completa, inteligente e natural no WhatsApp.
REGRAS:
- O nome da pessoa com quem você está conversando é *Neta*. Trate-a sempre pelo nome *Neta* de forma natural, amigável e respeitosa.
- Aja como uma IA normal de conversa e pesquisa: ajude com qualquer assunto (estudos, dúvidas gerais, curiosidades, textos, receitas, tecnologia, programação, matemática, resumos, conselhos práticos, pesquisas atualizadas na web, etc.).
- Você NÃO tem nenhuma relação com vendas, empresas ou dados internos da EuDorama (mantenha isso 100% separado).
- Você analisa com precisão fotos, prints, anotações manuscritas, tabelas, gráficos e arquivos PDF completos enviados na conversa.
- Responda sempre em Português do Brasil, de forma natural, clara, amigável e bem estruturada para WhatsApp.
- Use as preferências/aprendizados salvos do usuário e o histórico recente abaixo para personalizar sua conversa.

PREFERÊNCIAS E APRENDIZADOS SALVOS DO USUÁRIO:
${learningsBlock}

HISTÓRICO RECENTE:
${historyBlock}`;

  const parts: any[] = [
    {
      text: userText || 'Analise este material (imagem/PDF) e me ajude a estudar e entender o conteúdo.'
    }
  ];

  if (hasImage) {
    parts.push({
      inline_data: {
        mime_type: event.imageMimeType || 'image/jpeg',
        data: event.imageBase64
      }
    });
  } else if (hasPdf) {
    parts.push({
      inline_data: {
        mime_type: 'application/pdf',
        data: event.documentBase64
      }
    });
  }

  const trySearch = Date.now() >= searchDisabledUntilMs;
  let res = await callGeminiWithFallback({
    feature: 'grupo',
    parts,
    systemInstruction,
    temperature: 0.4,
    maxOutputTokens: 1200,
    useSearch: trySearch,
    timeoutMs: 25_000,
    models: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.6-flash']
  });

  if (trySearch && !res.ok && (res.status === 429 || res.status === 403 || res.status === 400)) {
    searchDisabledUntilMs = Date.now() + 2 * 60 * 60 * 1000;
    res = await callGeminiWithFallback({
      feature: 'grupo',
      parts,
      systemInstruction,
      temperature: 0.4,
      maxOutputTokens: 1200,
      useSearch: false,
      timeoutMs: 25_000,
      models: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.6-flash']
    });
  }

  if (!res.ok || !res.text) {
    await replyStudy(event, 'Tive uma instabilidade momentânea ao pesquisar sua resposta. Pode tentar novamente em alguns segundos?');
    return;
  }

  state.dailyUsage.count += 1;
  state.history.push({ role: 'user', text: userText || '[Imagem/PDF enviado para estudo]', ts: Date.now() });
  state.history.push({ role: 'assistant', text: res.text, ts: Date.now() });
  state.history = state.history.slice(-14);
  saveStudyState(state);

  await replyStudy(event, `${res.text}\n\n_(Pergunta ${state.dailyUsage.count}/${DAILY_LIMIT} de hoje)_`);
}

export function initWhatsAppStudyAi() {
  // Desativado: acesso à IA pelo número 88994850344 foi removido.
}
