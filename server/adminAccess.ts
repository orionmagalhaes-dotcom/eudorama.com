import { getPhoneDigitsVariants } from './whatsappService.ts';

const ORION_EXTRA_PHONES = ['5588988136527', '558888136527'];
export const ORION_NOTIFY_PHONE = '5588988136527';
const EXTRA_AUTHORIZED_ADMIN_PHONES = [...ORION_EXTRA_PHONES];
const BLOCKED_AI_PHONES = ['558894850344', '5588994850344'];

function matchesAnyPhone(phoneDigits: string, list: string[]): boolean {
  const digits = String(phoneDigits || '').replace(/\D/g, '');
  if (!digits) return false;
  const incomingVariants = new Set(getPhoneDigitsVariants(digits));
  for (const target of list) {
    if (getPhoneDigitsVariants(target).some((v) => incomingVariants.has(v))) {
      return true;
    }
  }
  return false;
}

export function isAuthorizedAdminPhone(phoneDigits: string): boolean {
  return matchesAnyPhone(phoneDigits, EXTRA_AUTHORIZED_ADMIN_PHONES);
}

export function getAdminSpeakerName(_phoneDigits: string, _fromMe: boolean): 'Orion' {
  return 'Orion';
}

export function isBlockedAiPhone(phoneDigits: string): boolean {
  return matchesAnyPhone(phoneDigits, BLOCKED_AI_PHONES);
}

export function isStudyAiPhone(_phoneDigits: string): boolean {
  return false;
}

export function mentionsNonMonthlyPlan(text?: string | null): boolean {
  const clean = String(text || '').trim();
  if (!clean) return false;
  return /\b(anual|anuais|semestral|semestrais|trimestral|trimestrais|bimestral|bimestrais|quadrimestral|quadrimestrais|vital[ií]ci[oa]|1\s*ano|2\s*anos?|12\s*meses|6\s*meses)\b|\b(?:conta|plano|assinatura)s?\s+(?:de\s+)?(?:3|6|12)\s*meses\b/i.test(
    clean
  );
}
