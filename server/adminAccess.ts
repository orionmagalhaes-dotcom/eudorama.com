import { getPhoneDigitsVariants } from './whatsappService.ts';

const ORION_EXTRA_PHONES = ['5588988136527', '558888136527'];
export const ORION_NOTIFY_PHONE = '5588988136527';
const IOHANNA_PHONES = ['558586294793', '859888294793', '55859888294793', '5585888294793'];
export const IOHANNA_NOTIFY_PHONE = '558586294793';
const EXTRA_AUTHORIZED_ADMIN_PHONES = [...ORION_EXTRA_PHONES, ...IOHANNA_PHONES];
const STUDY_AI_PHONES = ['558894850344'];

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

export function getAdminSpeakerName(phoneDigits: string, fromMe: boolean): 'Orion' | 'Iohanna' {
  if (!fromMe && matchesAnyPhone(phoneDigits, IOHANNA_PHONES)) {
    return 'Iohanna';
  }
  return 'Orion';
}

export function isStudyAiPhone(phoneDigits: string): boolean {
  return matchesAnyPhone(phoneDigits, STUDY_AI_PHONES);
}

export function mentionsNonMonthlyPlan(text?: string | null): boolean {
  const clean = String(text || '').trim();
  if (!clean) return false;
  return /\b(anual|anuais|semestral|semestrais|trimestral|trimestrais|bimestral|bimestrais|quadrimestral|quadrimestrais|vital[ií]ci[oa]|1\s*ano|2\s*anos?|12\s*meses|6\s*meses)\b|\b(?:conta|plano|assinatura)s?\s+(?:de\s+)?(?:3|6|12)\s*meses\b/i.test(
    clean
  );
}
