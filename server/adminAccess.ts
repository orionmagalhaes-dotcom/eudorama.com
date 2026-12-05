import { getPhoneDigitsVariants } from './whatsappService.ts';

const EXTRA_AUTHORIZED_ADMIN_PHONES = ['558586294793'];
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
