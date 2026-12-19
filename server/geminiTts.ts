import { spawn } from 'node:child_process';
import { getGeminiApiKey } from './geminiClient.ts';

const GEMINI_TTS_MODEL = 'gemini-2.5-flash-preview-tts';
const GEMINI_TTS_VOICE = 'Aoede'; // Voz feminina jovem, suave e acolhedora

export function shouldReplyWithAudio(text: string): boolean {
  const clean = String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  if (!clean) return false;

  return /\b(?:respond\w*|mand\w*|envi\w*|fal\w*|grav\w*|me\s+diz\w*|explic\w*|resum\w*)\s+(?:isso\s+)?(?:por|em|via|num|um|de|no|com)\s+(?:audio|voz|mensagem\s+de\s+voz)\b/.test(
    clean
  ) || /\b(?:audio|voz)\s+por\s+favor\b/.test(clean) || /^\s*(?:em|por)\s+audio\b/.test(clean);
}

export function stripMarkdownForSpeech(text: string): string {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/_([^_\n]+)_/g, '$1')
    .replace(/~([^~\n]+)~/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^\s*[•\-*]+\s+/gm, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\n{2,}/g, '. ')
    .replace(/\n/g, ', ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\.\s*\./g, '.')
    .trim()
    .slice(0, 2200);
}

function pcmToOggOpus(pcmBuffer: Buffer, sampleRate = 24000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      's16le',
      '-ar',
      String(sampleRate),
      '-ac',
      '1',
      '-i',
      'pipe:0',
      '-c:a',
      'libopus',
      '-b:a',
      '32k',
      '-vbr',
      'on',
      '-application',
      'voip',
      '-f',
      'ogg',
      'pipe:1'
    ];

    const proc = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('Timeout na conversão de áudio com ffmpeg.'));
    }, 20_000);

    proc.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    proc.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && outChunks.length > 0) {
        resolve(Buffer.concat(outChunks));
      } else {
        const stderr = Buffer.concat(errChunks).toString('utf-8').trim();
        reject(new Error(`ffmpeg falhou (exit ${code}): ${stderr || 'sem saída'}`));
      }
    });

    proc.stdin.write(pcmBuffer);
    proc.stdin.end();
  });
}

export async function synthesizePortugueseVoiceOgg(rawText: string): Promise<Buffer> {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new Error('API_GEMINI não configurada.');
  }

  const spokenText = stripMarkdownForSpeech(rawText);
  if (!spokenText) {
    throw new Error('Texto vazio para conversão em áudio.');
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_TTS_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const instruction =
    'Leia o texto abaixo em português do Brasil com uma voz feminina, jovem, acolhedora, suave, envolvente e levemente sensual, falando de forma natural e próxima como em um áudio de WhatsApp (não leia instruções, apenas o texto):\n\n' +
    spokenText;

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: instruction }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: GEMINI_TTS_VOICE }
          }
        }
      }
    })
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    throw new Error(`Gemini TTS falhou (${res.status}): ${errBody.slice(0, 200)}`);
  }

  const data = (await res.json()) as any;
  const inline = data?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
  if (!inline?.data) {
    throw new Error('Gemini TTS não retornou dados de áudio.');
  }

  const mime = String(inline.mimeType || '');
  const rateMatch = mime.match(/rate=(\d+)/i);
  const sampleRate = rateMatch ? Number(rateMatch[1]) || 24000 : 24000;
  const pcmBuffer = Buffer.from(inline.data, 'base64');

  return pcmToOggOpus(pcmBuffer, sampleRate);
}
