import fs from 'fs';
import path from 'path';
import {
  createTempMailInbox,
  waitForVerificationEmail,
  type TempMailInbox,
  type TempMailProvider,
} from './tempMailClient.ts';
import { getServerSupabase } from './supabaseServer.ts';
import { rebalanceOverloadedCredentialsWithClient } from '../services/credentialRebalance.ts';

export type IqiyiSignupStepStatus = 'pending' | 'running' | 'success' | 'failed' | 'skipped';

export interface IqiyiSignupStep {
  key: string;
  label: string;
  status: IqiyiSignupStepStatus;
  details?: string;
  updatedAt?: string;
}

export interface IqiyiSignupAccountResult {
  index: number;
  status: 'queued' | 'running' | 'success' | 'failed';
  email: string;
  password: string;
  provider?: TempMailProvider;
  emailVerified: boolean;
  verificationNote?: string;
  savedToCredentials: boolean;
  credentialId?: string | null;
  message: string;
  steps: IqiyiSignupStep[];
  createdAt: string;
  finishedAt?: string;
  screenshotPath?: string;
}

export interface IqiyiSignupBatchJob {
  jobId: string;
  status: 'queued' | 'running' | 'completed' | 'partial' | 'failed';
  password: string;
  quantity: number;
  saveToCredentials: boolean;
  completedCount: number;
  successCount: number;
  failedCount: number;
  message: string;
  accounts: IqiyiSignupAccountResult[];
  createdAt: string;
  updatedAt: string;
}

export interface IqiyiSignupHistoryRecord {
  id: string;
  jobId: string;
  email: string;
  password: string;
  provider?: TempMailProvider;
  emailVerified: boolean;
  verificationNote?: string;
  savedToCredentials: boolean;
  credentialId?: string | null;
  createdAt: string;
}

const IQIYI_LOGIN_URL = 'https://www.iq.com/brLogin#';
const HISTORY_FILE_PATH = path.resolve(path.join('artifacts', 'iqiyi-signup-history.json'));
const SCREENSHOTS_DIR = path.resolve(path.join('artifacts', 'iqiyi-signup'));

const nowIso = () => new Date().toISOString();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const envFlag = (value: string | undefined): boolean => /^(1|true|yes|sim)$/i.test(String(value || '').trim());

const buildInitialAccountSteps = (): IqiyiSignupStep[] => [
  { key: 'temp_email', label: 'Gerar e-mail temporário (TempMail)', status: 'pending' },
  { key: 'open_page', label: 'Acessar iQIYI e abrir registro por E-mail', status: 'pending' },
  { key: 'fill_form', label: 'Preencher E-mail, Senha, Nascimento (14/02/1996) e Registrar', status: 'pending' },
  { key: 'verify_email', label: 'Validar e-mail / confirmar conta iQIYI', status: 'pending' },
];

const ensureDir = (dirPath: string) => {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
};

export const getIqiyiSignupHistory = (): IqiyiSignupHistoryRecord[] => {
  try {
    if (!fs.existsSync(HISTORY_FILE_PATH)) return [];
    const raw = fs.readFileSync(HISTORY_FILE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const appendIqiyiSignupHistory = (record: IqiyiSignupHistoryRecord) => {
  try {
    ensureDir(path.dirname(HISTORY_FILE_PATH));
    const current = getIqiyiSignupHistory();
    const updated = [record, ...current].slice(0, 200);
    fs.writeFileSync(HISTORY_FILE_PATH, JSON.stringify(updated, null, 2), 'utf8');
  } catch (err: any) {
    console.warn('[IqiyiSignup] Erro ao salvar historico local:', err?.message || err);
  }
};

export const validateIqiyiPassword = (password: string): string | null => {
  const pw = String(password || '').trim();
  if (pw.length < 8 || pw.length > 20) {
    return 'A senha do iQIYI deve ter entre 8 e 20 caracteres.';
  }
  const hasLetters = /[a-zA-Z]/.test(pw);
  const hasNumbers = /\d/.test(pw);
  const hasPunct = /[^a-zA-Z0-9\s]/.test(pw);
  const categories = [hasLetters, hasNumbers, hasPunct].filter(Boolean).length;
  if (categories < 2) {
    return 'A senha do iQIYI deve combinar ao menos 2 tipos entre letras, números e pontuação.';
  }
  return null;
};

function resolveChromiumExecutable(chromium: any): string | undefined {
  const envPath = process.env.VIKI_CHROMIUM_EXECUTABLE_PATH || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '';
  if (envPath && fs.existsSync(envPath)) return envPath;

  try {
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) return bundled;
  } catch {
    // ignore
  }

  if (process.platform !== 'win32') {
    const bins = [
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/snap/bin/chromium',
      '/usr/local/bin/chromium',
    ];
    for (const bin of bins) {
      if (fs.existsSync(bin)) return bin;
    }
  }
  return undefined;
}

const detectIqiyiCaptcha = async (page: any): Promise<string | null> => {
  try {
    return await page.evaluate(() => {
      const selectors = [
        'iframe[src*="recaptcha"]',
        'iframe[src*="hcaptcha"]',
        'iframe[src*="turnstile"]',
        'iframe[src*="geetest"]',
        '.geetest_holder',
        '.geetest_panel',
        '.nc_wrapper',
        '.g-recaptcha',
        '.cf-turnstile',
        '[class*="captcha" i]',
      ];
      for (const sel of selectors) {
        const els = Array.from(document.querySelectorAll(sel));
        for (const node of els) {
          const el = node as HTMLElement;
          const w = el.offsetWidth || 0;
          const h = el.offsetHeight || 0;
          // Ignora recaptcha v2/v3 anchor invisivel de 0px ou pequeno badge lateral
          if (w > 40 && h > 40 && !/ads|aframe/i.test(el.getAttribute('src') || '')) {
            return `Desafio CAPTCHA/Slider detectado (${sel})`;
          }
        }
      }

      const txt = (document.body?.innerText || '').toLowerCase();
      if (
        txt.includes('slide to verify') ||
        txt.includes('deslize para verificar') ||
        txt.includes('verificação de segurança') ||
        txt.includes('verify you are human')
      ) {
        return 'Página exibiu verificação anti-bot / slider';
      }
      return null;
    });
  } catch {
    return null;
  }
};

const dismissIqiyiCookies = async (page: any) => {
  const selectors = ['.accept-all', 'button:has-text("Aceitar todos os cookies")', 'button:has-text("Accept all")'];
  for (const sel of selectors) {
    try {
      const btn = page.locator(sel).first();
      if (await btn.isVisible({ timeout: 1000 })) {
        await btn.click({ force: true, timeout: 2000 }).catch(() => {});
        await page.waitForTimeout(400);
        return;
      }
    } catch {
      // ignore
    }
  }
};

const collectIqiyiVisibleErrors = async (page: any): Promise<string[]> => {
  try {
    return await page.evaluate(() => {
      const nodes = Array.from(
        document.querySelectorAll('.passport-content .passport-error, .passport-content [class*="error" i], [role="alert"], .toast, [class*="toast" i]')
      );
      const out: string[] = [];
      for (const n of nodes) {
        const el = n as HTMLElement;
        const vis = !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
        const text = (el.innerText || el.textContent || '').trim();
        if (vis && text && text.length > 2 && text.length < 250) {
          if (/[êe]xito|sucesso|successfully|registration\s+complete/i.test(text)) continue;
          out.push(text);
        }
      }
      return Array.from(new Set(out));
    });
  } catch {
    return [];
  }
};

const captureDebugScreenshot = async (page: any, prefix: string): Promise<string | undefined> => {
  try {
    ensureDir(SCREENSHOTS_DIR);
    const fullPath = path.join(SCREENSHOTS_DIR, `${prefix}-${Date.now()}.png`);
    await page.screenshot({ path: fullPath, fullPage: true });
    return fullPath;
  } catch {
    return undefined;
  }
};

const selectIqiyiPickerOption = async (
  page: any,
  wrapperSelector: string,
  inputSelector: string,
  targetValue: string,
  matchPattern?: RegExp,
  fallbackIndex?: number
) => {
  const wrapper = page.locator(wrapperSelector).first();
  const input = wrapper.locator(inputSelector).first();
  await input.scrollIntoViewIfNeeded().catch(() => {});
  await input.click({ timeout: 4000 });

  const altNum = String(parseInt(targetValue, 10));
  const listItems = wrapper.locator('.picker-select li.date-item');
  await listItems.first().waitFor({ state: 'visible', timeout: 5000 });

  const regex = matchPattern ?? new RegExp(`^\\s*(?:${targetValue}|${altNum})\\s*$`, 'i');
  const exactItem = listItems.filter({ hasText: regex }).first();
  if ((await exactItem.count().catch(() => 0)) > 0) {
    await exactItem.scrollIntoViewIfNeeded().catch(() => {});
    await exactItem.click({ timeout: 4000 });
  } else if (typeof fallbackIndex === 'number') {
    const fbItem = listItems.nth(fallbackIndex);
    await fbItem.scrollIntoViewIfNeeded().catch(() => {});
    await fbItem.click({ timeout: 4000 });
  } else {
    throw new Error(`Opcao ${targetValue} nao encontrada em ${wrapperSelector}`);
  }
  await page.waitForTimeout(250);
};

const saveIqiyiCredentialToSupabase = async (email: string, password: string): Promise<string | null> => {
  try {
    const supabase = getServerSupabase();
    const { data: existing } = await supabase
      .from('credentials')
      .select('id,is_visible')
      .ilike('email', email.trim())
      .maybeSingle();

    const { data, error } = await supabase
      .from('credentials')
      .upsert({
        service: 'IQIYI',
        email,
        password,
        published_at: nowIso(),
        is_visible: true,
      })
      .select('id')
      .single();

    if (error) {
      console.error('[IqiyiSignup] Erro ao salvar no Supabase credentials:', error.message);
      return null;
    }
    const savedId = data?.id ? String(data.id) : null;
    if (savedId && (!existing?.id || !existing.is_visible)) {
      const rebalance = await rebalanceOverloadedCredentialsWithClient(supabase, 'IQIYI', {
        preferredCredId: savedId,
      }).catch(() => null);
      if (rebalance && (rebalance.movedCount > 0 || rebalance.assignedUnassignedCount > 0)) {
        console.log(
          `[IqiyiSignup] Remanejamento automático: ${rebalance.movedCount} movido(s), ${rebalance.assignedUnassignedCount} alocado(s) (média: ${rebalance.averageTarget})`
        );
      }
    }
    return savedId;
  } catch (err: any) {
    console.error('[IqiyiSignup] Excecao ao salvar no Supabase credentials:', err?.message || err);
    return null;
  }
};

const isDisposableEmailError = (msg: string): boolean =>
  /disposable|tempor[aá]r|domain|dom[ií]nio|e-?mail inv[aá]lido|invalid email|not supported|n[aã]o suportad/i.test(msg);

const runSingleIqiyiAttempt = async (params: {
  jobId: string;
  password: string;
  preferredProvider?: TempMailProvider;
  saveToCredentials: boolean;
  accountState: IqiyiSignupAccountResult;
  setStep: (key: string, status: IqiyiSignupStepStatus, details?: string) => void;
  emitUpdate: () => void;
}): Promise<{ ok: boolean; disposableRejected?: boolean; error?: string; captchaBlocked?: boolean }> => {
  const { jobId, password, preferredProvider, saveToCredentials, accountState, setStep, emitUpdate } = params;
  let browser: any = null;
  let context: any = null;
  let page: any = null;
  let inbox: TempMailInbox | null = null;

  try {
    // 1. Criar email temporario
    setStep('temp_email', 'running', preferredProvider ? `Criando via ${preferredProvider}...` : 'Gerando e-mail temporário...');
    emitUpdate();

    inbox = await createTempMailInbox(preferredProvider);
    accountState.email = inbox.address;
    accountState.provider = inbox.provider;
    setStep('temp_email', 'success', `${inbox.address} (${inbox.provider})`);
    emitUpdate();

    // 2. Abrir brLogin e navegar ate o formulario de registro por Email
    setStep('open_page', 'running', 'Abrindo https://www.iq.com/brLogin#...');
    emitUpdate();

    const { chromium } = await import('patchright');
    const executablePath = resolveChromiumExecutable(chromium);
    const headless = !envFlag(process.env.IQIYI_HEADFUL);
    browser = await chromium.launch({
      headless,
      ...(executablePath ? { executablePath } : {}),
    });
    context = await browser.newContext({ locale: 'pt-BR', viewport: { width: 1280, height: 900 } });
    page = await context.newPage();

    await page.goto(IQIYI_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 35_000 });
    await page.waitForTimeout(3000);
    await dismissIqiyiCookies(page);

    const startBtn = page.locator('button.button, .next-btn-box').first();
    await startBtn.waitFor({ state: 'visible', timeout: 15_000 });
    await startBtn.click({ timeout: 5000 });
    await page.waitForTimeout(2000);

    const goRegLink = page.locator('.passport-login-tip__link').first();
    await goRegLink.waitFor({ state: 'visible', timeout: 10_000 });
    await goRegLink.click({ timeout: 5000 });
    await page.waitForTimeout(2000);

    const regEmailBtn = page.locator('.passport-btn-login').filter({ hasText: /email/i }).first();
    await regEmailBtn.waitFor({ state: 'visible', timeout: 10_000 });
    await regEmailBtn.click({ timeout: 5000 });

    const emailInput = page.locator('.passport-content input.passport-input__input[type="text"]').first();
    await emailInput.waitFor({ state: 'visible', timeout: 10_000 });

    const captchaOnLoad = await detectIqiyiCaptcha(page);
    if (captchaOnLoad) {
      setStep('open_page', 'failed', captchaOnLoad);
      emitUpdate();
      return { ok: false, captchaBlocked: true, error: `CAPTCHA_BLOCKED: ${captchaOnLoad}` };
    }

    setStep('open_page', 'success', 'Formulário "Efetue o registo com Email" aberto');
    emitUpdate();

    // 3. Preencher Email, Senha (2x), Data de nascimento e clicar Efetue o registo
    setStep('fill_form', 'running', `Preenchendo ${inbox.address} e senha...`);
    emitUpdate();

    await emailInput.fill(inbox.address);
    const pwInputs = page.locator('.passport-content input.passport-input__input[type="password"]');
    await pwInputs.nth(0).fill(password);
    await pwInputs.nth(1).fill(password);

    await selectIqiyiPickerOption(page, '.passport-content .year-pikcer-wrapper', 'input.year-picker', '1996');
    await selectIqiyiPickerOption(
      page,
      '.passport-content .month-pikcer-wrapper',
      'input.month-picker',
      '02',
      /^\s*(?:fevereiro|february|fev|feb|0?2)\s*$/i,
      1
    );
    await selectIqiyiPickerOption(page, '.passport-content .day-pikcer-wrapper', 'input.day-picker', '14');
    await page.waitForTimeout(300);

    const apiHits: Array<{ url: string; status: number; body: string }> = [];
    const onResponse = async (res: any) => {
      try {
        const u = String(res.url() || '');
        if (!/iq\.com|iqiyi|passport/i.test(u)) return;
        if (!/reg|sign|user|mail|email|code|verify|passport/i.test(u)) return;
        const ct = String(res.headers()['content-type'] || '');
        if (!ct.includes('json') && !ct.includes('text')) return;
        const body = await res.text().catch(() => '');
        apiHits.push({ url: u, status: res.status(), body: body.slice(0, 350) });
      } catch {
        // ignore
      }
    };
    page.on('response', onResponse);

    const submitBtn = page
      .locator('.passport-content .passport-btn-primary')
      .filter({ hasText: /registo|registrar|sign up|register/i })
      .first();
    await submitBtn.scrollIntoViewIfNeeded().catch(() => {});
    await submitBtn.click({ timeout: 5000 });
    await page.waitForTimeout(4500);

    const captchaAfterSubmit = await detectIqiyiCaptcha(page);
    if (captchaAfterSubmit) {
      page.off('response', onResponse);
      setStep('fill_form', 'failed', captchaAfterSubmit);
      emitUpdate();
      return { ok: false, captchaBlocked: true, error: `CAPTCHA_BLOCKED: ${captchaAfterSubmit}` };
    }

    const visErrors = await collectIqiyiVisibleErrors(page);
    if (visErrors.length > 0) {
      page.off('response', onResponse);
      const errMsg = visErrors.join(' | ');
      accountState.screenshotPath = await captureDebugScreenshot(page, 'fail-form');
      setStep('fill_form', 'failed', errMsg);
      emitUpdate();
      return {
        ok: false,
        disposableRejected: isDisposableEmailError(errMsg),
        error: errMsg,
      };
    }

    setStep('fill_form', 'success', 'Dados submetidos no iQIYI');
    emitUpdate();

    // 4. Verificar email / codigo / cookies de sessao autenticada
    setStep('verify_email', 'running', 'Verificando confirmação de e-mail / criação da conta...');
    emitUpdate();

    const postSubmitInfo = await page
      .evaluate(() => {
        const modal = document.querySelector('.passport-content');
        const modalVisible = !!(modal && ((modal as HTMLElement).offsetWidth || (modal as HTMLElement).offsetHeight));
        const modalText = (modal as HTMLElement | null)?.innerText || '';
        const inputs = Array.from(document.querySelectorAll('.passport-content input')).filter(
          (i) => !!(i as HTMLElement).offsetWidth && (i as HTMLInputElement).type !== 'password'
        );
        return {
          url: location.href,
          modalVisible,
          modalText: modalText.slice(0, 600),
          visibleTextInputs: inputs.length,
        };
      })
      .catch(() => ({ url: page.url(), modalVisible: false, modalText: '', visibleTextInputs: 0 }));

    let emailVerified = false;
    let verificationNote = '';

    const needsEmailAction =
      /c[oó]digo|code|verif|confir|e-?mail/i.test(postSubmitInfo.modalText) && postSubmitInfo.modalVisible;

    if (needsEmailAction) {
      const emailRes = await waitForVerificationEmail(inbox, {
        matchRegex: /iqiyi|iq\.com|verify|confirm|c[oó]digo|code|registo|register|welcome/i,
        timeoutMs: 35_000,
        pollIntervalMs: 3_000,
      });

      if (emailRes.found) {
        if (emailRes.verificationCode) {
          const codeInput = page
            .locator('.passport-content input.passport-input__input[maxlength="6"], .passport-content input[type="text"]:visible, .passport-content input[type="number"]:visible')
            .last();
          await codeInput.waitFor({ state: 'visible', timeout: 5000 });
          await codeInput.fill(emailRes.verificationCode);
          await page.waitForTimeout(450);

          const confirmCodeBtn = page
            .locator('.passport-content .passport-btn-primary')
            .filter({ hasText: /verifica[cç][aã]o|verify|confirm|concluir|submit/i })
            .or(page.locator('.passport-content .passport-btn-primary:visible'))
            .last();
          await confirmCodeBtn.click({ timeout: 5000 });

          const otpWaitDeadline = Date.now() + 10_000;
          while (Date.now() < otpWaitDeadline) {
            await page.waitForTimeout(700);
            const captchaPostCode = await detectIqiyiCaptcha(page);
            if (captchaPostCode) {
              page.off('response', onResponse);
              setStep('verify_email', 'failed', captchaPostCode);
              emitUpdate();
              return { ok: false, captchaBlocked: true, error: `CAPTCHA_BLOCKED: ${captchaPostCode}` };
            }

            const codeErrs = await collectIqiyiVisibleErrors(page);
            if (codeErrs.length > 0) {
              page.off('response', onResponse);
              setStep('verify_email', 'failed', codeErrs.join(' | '));
              emitUpdate();
              return { ok: false, error: codeErrs.join(' | ') };
            }

            const stillOpen = await page
              .evaluate(() => {
                const m = document.querySelector('.passport-content') as HTMLElement | null;
                return !!(m && (m.offsetWidth || m.offsetHeight));
              })
              .catch(() => false);
            const curCookies = await context.cookies('https://www.iq.com').catch(() => []);
            const hasCookieNow = curCookies.some(
              (c: any) =>
                (c.name === 'I00001' || c.name === 'I00002' || c.name === 'P00001' || c.name === 'P00003') &&
                String(c.value || '').length > 5
            );
            if (!stillOpen || hasCookieNow) {
              emailVerified = true;
              break;
            }
          }

          verificationNote = `E-mail validado com código ${emailRes.verificationCode} (${emailRes.subject || 'iQIYI'})`;
        } else if (emailRes.verificationUrl) {
          await page.goto(emailRes.verificationUrl, { waitUntil: 'load', timeout: 30_000 }).catch(() => {});
          await page.waitForTimeout(4000);
          emailVerified = true;
          verificationNote = `E-mail validado via link (${emailRes.subject || 'iQIYI'})`;
        } else {
          verificationNote = `E-mail recebido sem código explícito (${emailRes.subject || 'iQIYI'})`;
        }
      }
    } else {
      // Ainda consulta brevemente caso tenha chegado e-mail de confirmacao automatico
      const quickEmail = await waitForVerificationEmail(inbox, {
        matchRegex: /iqiyi|iq\.com|verify|confirm|c[oó]digo|code|registo|register|welcome/i,
        timeoutMs: 12_000,
        pollIntervalMs: 3_000,
      });
      if (quickEmail.found && quickEmail.verificationUrl) {
        await page.goto(quickEmail.verificationUrl, { waitUntil: 'load', timeout: 25_000 }).catch(() => {});
        await page.waitForTimeout(3000);
        emailVerified = true;
        verificationNote = `E-mail validado via link (${quickEmail.subject || 'iQIYI'})`;
      } else if (quickEmail.found) {
        verificationNote = `E-mail de confirmação/boas-vindas recebido (${quickEmail.subject || 'iQIYI'})`;
      }
    }

    page.off('response', onResponse);

    const iqCookies = await context.cookies('https://www.iq.com').catch(() => []);
    const hasAuthCookie = iqCookies.some(
      (c: any) =>
        (c.name === 'I00001' || c.name === 'I00002' || c.name === 'P00001' || c.name === 'P00003') &&
        String(c.value || '').length > 5
    );
    const modalStillOpen = await page
      .evaluate(() => {
        const m = document.querySelector('.passport-content') as HTMLElement | null;
        return !!(m && (m.offsetWidth || m.offsetHeight));
      })
      .catch(() => false);

    if (!hasAuthCookie && modalStillOpen) {
      accountState.screenshotPath = await captureDebugScreenshot(page, 'post-submit');
      const liveText = await page
        .evaluate(() => (document.querySelector('.passport-content')?.textContent || '').trim().slice(0, 180))
        .catch(() => postSubmitInfo.modalText.slice(0, 180));
      const errNote = `Não houve confirmação nem login automático no iQIYI após verificação. Modal: ${liveText}`;
      setStep('verify_email', 'failed', errNote);
      emitUpdate();
      return { ok: false, error: errNote };
    }

    if (!verificationNote) {
      verificationNote = hasAuthCookie
        ? 'Conta criada e sessão autenticada no iQIYI (cookies ativos).'
        : 'Cadastro submetido sem erros e modal fechado.';
    }

    accountState.emailVerified = emailVerified;
    accountState.verificationNote = verificationNote;
    setStep('verify_email', 'success', verificationNote);
    emitUpdate();

    if (saveToCredentials) {
      const credId = await saveIqiyiCredentialToSupabase(inbox.address, password);
      accountState.savedToCredentials = Boolean(credId);
      accountState.credentialId = credId;
    }

    appendIqiyiSignupHistory({
      id: `iqiyi_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      jobId,
      email: inbox.address,
      password,
      provider: inbox.provider,
      emailVerified,
      verificationNote,
      savedToCredentials: accountState.savedToCredentials,
      credentialId: accountState.credentialId,
      createdAt: nowIso(),
    });

    return { ok: true };
  } catch (err: any) {
    const errMsg = err?.message || String(err);
    if (page) {
      accountState.screenshotPath = await captureDebugScreenshot(page, 'error');
    }
    return {
      ok: false,
      error: errMsg,
      captchaBlocked: errMsg.includes('CAPTCHA_BLOCKED'),
    };
  } finally {
    await context?.close?.().catch(() => {});
    await browser?.close?.().catch(() => {});
  }
};

export const createIqiyiSignupBatchJob = (params: {
  password: string;
  quantity: number;
  saveToCredentials?: boolean;
}): IqiyiSignupBatchJob => {
  const jobId = `iqiyi_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const quantity = Math.max(1, Math.min(20, Math.floor(Number(params.quantity) || 1)));
  const saveToCredentials = Boolean(params.saveToCredentials);
  const createdAt = nowIso();

  const accounts: IqiyiSignupAccountResult[] = Array.from({ length: quantity }, (_, idx) => ({
    index: idx + 1,
    status: 'queued',
    email: '',
    password: params.password,
    emailVerified: false,
    savedToCredentials: false,
    message: 'Na fila...',
    steps: buildInitialAccountSteps(),
    createdAt,
  }));

  return {
    jobId,
    status: 'queued',
    password: params.password,
    quantity,
    saveToCredentials,
    completedCount: 0,
    successCount: 0,
    failedCount: 0,
    message: `Preparando criação de ${quantity} conta(s) iQIYI...`,
    accounts,
    createdAt,
    updatedAt: createdAt,
  };
};

export const runIqiyiSignupBatchJob = async (
  job: IqiyiSignupBatchJob,
  onUpdate: (updated: IqiyiSignupBatchJob) => void
): Promise<IqiyiSignupBatchJob> => {
  const cloneAndEmit = () => {
    job.updatedAt = nowIso();
    onUpdate({
      ...job,
      accounts: job.accounts.map((a) => ({
        ...a,
        steps: a.steps.map((s) => ({ ...s })),
      })),
    });
  };

  job.status = 'running';
  job.message = `Criando ${job.quantity} conta(s) iQIYI...`;
  cloneAndEmit();

  for (let i = 0; i < job.accounts.length; i += 1) {
    const acc = job.accounts[i];
    acc.status = 'running';
    acc.message = `Iniciando conta ${acc.index} de ${job.quantity}...`;
    cloneAndEmit();

    const setStep = (key: string, status: IqiyiSignupStepStatus, details?: string) => {
      acc.steps = acc.steps.map((s) =>
        s.key === key ? { ...s, status, ...(details ? { details } : {}), updatedAt: nowIso() } : s
      );
    };

    let attempt = await runSingleIqiyiAttempt({
      jobId: job.jobId,
      password: job.password,
      saveToCredentials: job.saveToCredentials,
      accountState: acc,
      setStep,
      emitUpdate: cloneAndEmit,
    });

    if (!attempt.ok && !attempt.captchaBlocked && attempt.disposableRejected && acc.provider === 'mail.tm') {
      acc.steps = buildInitialAccountSteps();
      acc.message = 'Domínio mail.tm rejeitado pelo iQIYI, tentando fallback GuerrillaMail...';
      cloneAndEmit();
      attempt = await runSingleIqiyiAttempt({
        jobId: job.jobId,
        password: job.password,
        preferredProvider: 'guerrillamail',
        saveToCredentials: job.saveToCredentials,
        accountState: acc,
        setStep,
        emitUpdate: cloneAndEmit,
      });
    }

    if (attempt.ok) {
      acc.status = 'success';
      acc.message = acc.verificationNote || 'Conta iQIYI criada com sucesso!';
      acc.finishedAt = nowIso();
      job.successCount += 1;
    } else {
      acc.status = 'failed';
      acc.message = attempt.error || 'Falha ao criar conta iQIYI';
      acc.finishedAt = nowIso();
      job.failedCount += 1;
    }

    job.completedCount += 1;
    job.message = `Progresso: ${job.completedCount}/${job.quantity} (${job.successCount} sucesso, ${job.failedCount} falha)`;
    cloneAndEmit();

    if (attempt.captchaBlocked) {
      for (let j = i + 1; j < job.accounts.length; j += 1) {
        job.accounts[j].status = 'failed';
        job.accounts[j].message = 'Lote interrompido por desafio CAPTCHA/anti-bot no iQIYI.';
        job.accounts[j].finishedAt = nowIso();
        job.failedCount += 1;
        job.completedCount += 1;
      }
      break;
    }

    if (i < job.accounts.length - 1) {
      await sleep(2000);
    }
  }

  if (job.successCount === job.quantity) {
    job.status = 'completed';
    job.message = `${job.successCount} conta(s) iQIYI criada(s) com sucesso!`;
  } else if (job.successCount > 0) {
    job.status = 'partial';
    job.message = `${job.successCount} criada(s), ${job.failedCount} falha(s).`;
  } else {
    job.status = 'failed';
    job.message = job.accounts[0]?.message || 'Falha ao criar contas iQIYI.';
  }

  cloneAndEmit();
  return job;
};

// --- ASSISTED VIP CHECKOUT (PC + MOBILE): NEVER READS OR FILLS CARD/CPF DATA, NO CHECKOUT SCREENSHOTS ---

export interface IqiyiVipCheckoutSessionResult {
  success: boolean;
  sessionId?: string;
  url?: string;
  vipClicked?: boolean;
  vipModalText?: string;
  message: string;
}

interface IqiyiVipCheckoutSession {
  sessionId: string;
  email: string;
  browser: any;
  context: any;
  page: any;
  createdAt: string;
  lastUsedAt: number;
  idleTimer?: NodeJS.Timeout;
}

const iqiyiVipCheckoutSessions = new Map<string, IqiyiVipCheckoutSession>();
const IQIYI_CHECKOUT_IDLE_TTL_MS = 10 * 60 * 1000;
const IQIYI_CHECKOUT_PROFILE_DIR = path.resolve(path.join('artifacts', 'iqiyi-checkout-profile'));

const closeIqiyiSessionInternal = async (sessionId: string) => {
  const session = iqiyiVipCheckoutSessions.get(sessionId);
  if (!session) return;
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
  }
  iqiyiVipCheckoutSessions.delete(sessionId);
  await session.context?.close?.().catch(() => {});
  await session.browser?.close?.().catch(() => {});
};

const touchIqiyiSession = (session: IqiyiVipCheckoutSession) => {
  session.lastUsedAt = Date.now();
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    void closeIqiyiSessionInternal(session.sessionId);
  }, IQIYI_CHECKOUT_IDLE_TTL_MS);
  session.idleTimer.unref?.();
};

const signInIqiyiOnPage = async (page: any, context: any, email: string, password: string): Promise<void> => {
  await page.goto(IQIYI_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 35_000 });
  await page.waitForTimeout(2500);
  await dismissIqiyiCookies(page);

  const startBtn = page.locator('button.button, .next-btn-box').first();
  if (await startBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
    await startBtn.click({ timeout: 5000 });
    await page.waitForTimeout(1500);
  }

  const pwLoginBtn = page
    .locator('.passport-btn-login')
    .filter({ hasText: /palavra-passe|password|senha/i })
    .first();
  await pwLoginBtn.waitFor({ state: 'visible', timeout: 10_000 });
  await pwLoginBtn.click({ timeout: 5000 });
  await page.waitForTimeout(1500);

  const emailInput = page.locator('.passport-content input.passport-input__input[type="text"]').first();
  const pwInput = page.locator('.passport-content input.passport-input__input[type="password"]').first();
  await emailInput.waitFor({ state: 'visible', timeout: 10_000 });
  await emailInput.fill(email);
  await pwInput.fill(password);

  const submitLogin = page.locator('.passport-content .passport-btn-primary:visible').first();
  await submitLogin.click({ timeout: 5000 });

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(500);
    const curCookies = await context.cookies('https://www.iq.com').catch(() => []);
    const hasCookie = curCookies.some(
      (c: any) =>
        (c.name === 'I00001' || c.name === 'I00002' || c.name === 'P00001' || c.name === 'P00003') &&
        String(c.value || '').length > 5
    );
    if (hasCookie || !page.url().includes('brLogin')) break;
  }

  const errAfterLogin = await collectIqiyiVisibleErrors(page);
  if (errAfterLogin.length > 0 && page.url().includes('brLogin')) {
    throw new Error(errAfterLogin.join(' | '));
  }
};

export const openAssistedIqiyiVipCheckout = async (params: {
  email: string;
  password: string;
}): Promise<IqiyiVipCheckoutSessionResult> => {
  const email = String(params.email || '').trim();
  const password = String(params.password || '');
  if (!email || !password) {
    return { success: false, message: 'E-mail e senha são obrigatórios.' };
  }

  for (const oldId of Array.from(iqiyiVipCheckoutSessions.keys())) {
    await closeIqiyiSessionInternal(oldId);
  }

  let browser: any = null;
  let context: any = null;

  try {
    const { chromium } = await import('patchright');
    const executablePath = resolveChromiumExecutable(chromium);
    ensureDir(IQIYI_CHECKOUT_PROFILE_DIR);

    try {
      context = await chromium.launchPersistentContext(IQIYI_CHECKOUT_PROFILE_DIR, {
        headless: false,
        locale: 'pt-BR',
        viewport: { width: 1280, height: 900 },
        ...(executablePath ? { executablePath } : {}),
      });
      browser = { close: () => context.close() };
    } catch (persistErr: any) {
      console.warn('[IqiyiCheckout] Perfil persistente indisponivel, usando contexto efemero:', persistErr?.message || persistErr);
      browser = await chromium.launch({
        headless: false,
        ...(executablePath ? { executablePath } : {}),
      });
      context = await browser.newContext({ locale: 'pt-BR', viewport: { width: 1280, height: 900 } });
    }

    await context.clearCookies().catch(() => {});
    const page = context.pages?.()[0] || (await context.newPage());

    await page.goto('https://www.iq.com/', { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {});
    await page
      .evaluate(() => {
        try { localStorage.clear(); } catch {}
        try { sessionStorage.clear(); } catch {}
      })
      .catch(() => {});

    await signInIqiyiOnPage(page, context, email, password);

    const captcha = await detectIqiyiCaptcha(page);
    if (captcha) {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
      return { success: false, message: `CAPTCHA_BLOCKED: ${captcha}` };
    }

    await page.waitForTimeout(2500);
    await dismissIqiyiCookies(page);

    let vipClicked = false;
    let targetPage: any = page;

    const vipHoverTarget = page.locator('a.user-level-tag').first();
    if (await vipHoverTarget.isVisible({ timeout: 4000 }).catch(() => false)) {
      await vipHoverTarget.hover({ timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(1200);
    }

    const joinVipBtn = page
      .locator('.join-link.header-vip-button-wrapper, [class*="header-vip-button"], a[href*="/vip/order"]')
      .or(page.locator('div, a, button').filter({ hasText: /^Aderir a VIP$/i }))
      .first();

    if (await joinVipBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      const [popup] = await Promise.all([
        page.waitForEvent('popup', { timeout: 5000 }).catch(() => null),
        joinVipBtn.click({ force: true, timeout: 4000 }).catch(() => {}),
      ]);
      if (popup) {
        targetPage = popup;
        await targetPage.waitForLoadState('domcontentloaded', { timeout: 20_000 }).catch(() => {});
      }
      vipClicked = true;
      await targetPage.locator('.new-vip-container').first().waitFor({ state: 'visible', timeout: 6000 }).catch(() => {});
      await targetPage.waitForTimeout(2500);
    } else {
      await page.goto('https://www.iq.com/vip/order?lang=pt_br', { waitUntil: 'domcontentloaded', timeout: 25_000 }).catch(() => {});
      await page.waitForTimeout(4000);
    }

    const captchaVip = await detectIqiyiCaptcha(targetPage);
    if (captchaVip) {
      await context.close().catch(() => {});
      await browser.close().catch(() => {});
      return { success: false, url: targetPage.url(), message: `CAPTCHA_BLOCKED: ${captchaVip}` };
    }

    const vipModalText = await targetPage
      .evaluate(() => {
        const vipBox = document.querySelector('.new-vip-container') as HTMLElement | null;
        return ((vipBox?.innerText || document.body?.innerText || '').trim()).slice(0, 700);
      })
      .catch(() => '');

    const sessionId = `iqiyi_vip_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const session: IqiyiVipCheckoutSession = {
      sessionId,
      email,
      browser,
      context,
      page: targetPage,
      createdAt: nowIso(),
      lastUsedAt: Date.now(),
    };
    iqiyiVipCheckoutSessions.set(sessionId, session);
    touchIqiyiSession(session);

    return {
      success: true,
      sessionId,
      url: targetPage.url(),
      vipClicked,
      vipModalText,
      message: 'Página VIP do iQIYI aberta no navegador visível. Complete o pagamento diretamente na página oficial.',
    };
  } catch (err: any) {
    await context?.close?.().catch(() => {});
    await browser?.close?.().catch(() => {});
    return {
      success: false,
      message: err?.message || 'Erro ao abrir checkout VIP do iQIYI.',
    };
  }
};

export const closeAssistedIqiyiVipCheckout = async (sessionId: string): Promise<{ success: boolean }> => {
  await closeIqiyiSessionInternal(sessionId);
  return { success: true };
};

export const verifyIqiyiAccountVip = async (params: {
  email: string;
  password: string;
}): Promise<{ success: boolean; activated: boolean; vipText: string; url?: string; message: string }> => {
  const email = String(params.email || '').trim();
  const password = String(params.password || '');
  if (!email || !password) {
    return { success: false, activated: false, vipText: '', message: 'E-mail e senha são obrigatórios.' };
  }

  let browser: any = null;
  let context: any = null;
  try {
    const { chromium } = await import('patchright');
    const executablePath = resolveChromiumExecutable(chromium);
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
    });
    context = await browser.newContext({ locale: 'pt-BR', viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();

    await signInIqiyiOnPage(page, context, email, password);
    const captcha = await detectIqiyiCaptcha(page);
    if (captcha) {
      return { success: false, activated: false, vipText: '', url: page.url(), message: `CAPTCHA_BLOCKED: ${captcha}` };
    }

    await page.goto('https://www.iq.com/personal?tab=vip', { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    await page.waitForTimeout(4000);

    const status = await page.evaluate(() => {
      const text = (document.body?.innerText || '').trim();
      const nonVipJoin = /aderir\s+a\s+vip|join\s+vip|ativar\s+vip|torne-se\s+vip/i.test(text);
      const hasVipActive = /vip\s+ativo|validade|v[aá]lido\s+at[eé]|renova|expira|standard\s+vip|premium\s+vip/i.test(text) && !nonVipJoin;
      const snippet = text.slice(0, 600);
      return { activated: hasVipActive, vipText: snippet };
    });

    return {
      success: true,
      activated: status.activated,
      vipText: status.vipText,
      url: page.url(),
      message: status.activated
        ? 'Assinatura VIP ativa nesta conta iQIYI!'
        : 'Conta verificada, porém assinatura VIP ainda não aparece como ativa.',
    };
  } catch (err: any) {
    return {
      success: false,
      activated: false,
      vipText: '',
      message: err?.message || 'Erro ao verificar status VIP da conta iQIYI.',
    };
  } finally {
    await context?.close?.().catch(() => {});
    await browser?.close?.().catch(() => {});
  }
};
