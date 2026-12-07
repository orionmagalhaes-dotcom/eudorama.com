import fs from 'fs';
import path from 'path';
import { chromium, devices } from 'patchright';
import { getServerSupabase } from '../server/supabaseServer.ts';
import { createVikiPatchrightContext } from '../server/vikiPatchrightBrowser.ts';

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const randomDelayMs = (minSec: number, maxSec: number) =>
  Math.floor((minSec + Math.random() * (maxSec - minSec)) * 1000);

async function preloginViki(email: string, password: string): Promise<'already' | 'logged' | 'failed'> {
  const { context, profileDir } = await createVikiPatchrightContext(chromium, devices, null, email, {
    forcePersistentProfile: true
  });
  const marker = path.join(profileDir, '.viki-session-confirmed.json');
  if (fs.existsSync(marker)) {
    await context.close().catch(() => {});
    return 'already';
  }

  try {
    const page = await context.newPage();
    await page.goto('https://www.viki.com/androidtv', { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await page.waitForTimeout(2500);

    const tvCodeSelector =
      'input[aria-label^="Character" i], input[autocomplete="one-time-code"], input[placeholder*="Enter code" i], input[name="code"], input[name="linkingCode"], input[id="linkingCode"]';

    const emailBtnLoc = page
      .locator('button[aria-label="Email Sign In Button" i]')
      .or(page.getByRole('button', { name: /^continue with e-?mail$|^continuar com e-?mail$/i }));

    for (let i = 0; i < 20; i++) {
      if ((await page.locator(tvCodeSelector).count().catch(() => 0)) > 0) {
        fs.writeFileSync(marker, JSON.stringify({ email, confirmedAt: new Date().toISOString() }), 'utf-8');
        return 'already';
      }
      if ((await emailBtnLoc.count().catch(() => 0)) > 0) break;
      await page.waitForTimeout(500);
    }

    if ((await emailBtnLoc.count()) > 0 && (await emailBtnLoc.first().isVisible().catch(() => false))) {
      await emailBtnLoc.first().click({ timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(800);
    }

    const switchToLogin = page
      .getByRole('button', { name: /^log in with email$|^fazer login com e-?mail$|^iniciar sess[aã]o com e-?mail$|^entrar com (o )?e-?mail$/i })
      .or(page.getByText(/^log in with email$|^fazer login com e-?mail$|^iniciar sess[aã]o com e-?mail$|^entrar com (o )?e-?mail$/i));
    if ((await switchToLogin.count().catch(() => 0)) > 0) {
      for (let i = 0; i < (await switchToLogin.count()); i++) {
        const el = switchToLogin.nth(i);
        if (await el.isVisible().catch(() => false)) {
          await el.click({ timeout: 3000 }).catch(() => {});
          await page.waitForTimeout(600);
          break;
        }
      }
    }

    const emailInput = page.locator('input[placeholder="Email"], input[type="email"], input[name*="email" i]');
    const passInput = page.locator('input[placeholder="Password"], input[placeholder="Senha"], input[type="password"]');
    if (!(await emailInput.count()) || !(await passInput.count())) {
      const urlNow = page.url();
      console.warn(`[PreLogin Viki] Formulário não encontrado para ${email} (url=${urlNow})`);
      return 'failed';
    }

    await emailInput.first().fill(email);
    await passInput.first().fill(password);

    const passwordForm = passInput.first().locator('xpath=ancestor::form[1]');
    const formSubmit = passwordForm.getByRole('button', {
      name: /^(continue|continuar|prosseguir|entrar|log in|fazer login|sign in)$/i
    });
    if (await formSubmit.isVisible().catch(() => false)) {
      await formSubmit.click({ timeout: 3000 });
    } else {
      await passInput.first().press('Enter');
    }

    for (let i = 0; i < 45; i++) {
      await page.waitForTimeout(350);
      if ((await page.locator(tvCodeSelector).count().catch(() => 0)) > 0) {
        fs.writeFileSync(marker, JSON.stringify({ email, confirmedAt: new Date().toISOString() }), 'utf-8');
        return 'logged';
      }
      if ((await emailInput.count().catch(() => 0)) === 0) {
        fs.writeFileSync(marker, JSON.stringify({ email, confirmedAt: new Date().toISOString() }), 'utf-8');
        return 'logged';
      }
    }

    const errText = await page.locator('[role="alert"], [class*="error" i]').first().innerText().catch(() => '');
    console.warn(`[PreLogin Viki] Falha em ${email}: ${errText || 'não concluiu login'}`);
    return 'failed';
  } finally {
    await context.close().catch(() => {});
  }
}

async function preloginIqiyi(email: string, password: string): Promise<'already' | 'logged' | 'failed'> {
  const profileKey = `iqiyi_${email.trim().toLowerCase()}`;
  const { context, profileDir } = await createVikiPatchrightContext(chromium, devices, null, profileKey, {
    forcePersistentProfile: true
  });
  const marker = path.join(profileDir, '.iqiyi-session-confirmed.json');

  try {
    const page = await context.newPage();
    await page.goto('https://www.iq.com/brLogin', { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await page.waitForTimeout(3500);

    const acceptCookies = page.locator('.accept-all').or(page.getByText(/Aceitar todos os cookies|Accept all/i));
    if (await acceptCookies.count()) {
      await acceptCookies.first().click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(400);
    }

    const loginBtn = page
      .getByRole('button', { name: /^(sign in|log in|iniciar sess[aã]o(\s+agora)?)$/i })
      .or(page.getByText(/^(sign in|log in|iniciar sess[aã]o(\s+agora)?)$/i));

    for (let i = 0; i < 10; i++) {
      if (!page.url().includes('brLogin')) break;
      if ((await loginBtn.count().catch(() => 0)) > 0 && (await loginBtn.first().isVisible().catch(() => false))) break;
      await page.waitForTimeout(500);
    }

    const hasLanding = page.url().includes('brLogin') && (await loginBtn.count()) > 0 && (await loginBtn.first().isVisible().catch(() => false));
    if (!hasLanding && !page.url().includes('brLogin')) {
      fs.writeFileSync(marker, JSON.stringify({ email, confirmedAt: new Date().toISOString() }), 'utf-8');
      return 'already';
    }
    if (!hasLanding) {
      console.warn(`[PreLogin IQIYI] Botão Sign In não apareceu para ${email} (url=${page.url()})`);
      return 'failed';
    }

    await loginBtn.first().click({ force: true, timeout: 5000 });
    await page.waitForTimeout(800);

    const modal = page.locator('#login-sdk-container');
    const passOption = modal
      .locator('.passport-btn-login:has(.passport-icon_password), .passport-btn:has(.passport-icon_password)')
      .or(modal.locator('.passport-btn', { hasText: /password|palavra-passe|palavra passe|senha/i }))
      .or(modal.getByText(/log in with password|sign in with password|iniciar sess[aã]o com palavra-passe|entrar com senha/i));
    await passOption.first().waitFor({ state: 'visible', timeout: 10_000 });
    await passOption.first().click({ force: true });
    await page.waitForTimeout(1500);

    const inputs = modal.locator('input.passport-input__input');
    if ((await inputs.count()) < 2) return 'failed';
    await inputs.nth(0).fill(email);
    await inputs.nth(1).fill(password);
    await page.waitForTimeout(300);

    const submitBtn = modal
      .locator('.passport-btn.passport-btn-primary')
      .or(modal.locator('input[type="submit"], input[type="button"][value*="login" i], input[type="button"][value*="sign in" i]'));
    await submitBtn.last().click({ force: true });

    for (let i = 0; i < 25; i++) {
      await page.waitForTimeout(450);
      const stillVisible = (await inputs.count().catch(() => 0)) > 0 && (await inputs.first().isVisible().catch(() => false));
      if (!page.url().includes('brLogin') || !stillVisible) {
        fs.writeFileSync(marker, JSON.stringify({ email, confirmedAt: new Date().toISOString() }), 'utf-8');
        return 'logged';
      }
    }
    return 'failed';
  } finally {
    await context.close().catch(() => {});
  }
}

async function main() {
  const supabase = getServerSupabase();
  const { data, error } = await supabase
    .from('credentials')
    .select('service,email,password,is_visible')
    .eq('is_visible', true);

  if (error || !Array.isArray(data)) {
    throw new Error(error?.message || 'Erro ao carregar credenciais');
  }

  const vikiCreds = data.filter((c: any) => String(c.service || '').toLowerCase().includes('viki'));
  const iqiyiCreds = data.filter((c: any) => String(c.service || '').toLowerCase().includes('iqiyi'));

  console.log(`[PreLogin] Encontradas ${vikiCreds.length} contas Viki e ${iqiyiCreds.length} contas IQIYI.`);

  let okCount = 0;
  let alreadyCount = 0;
  let failCount = 0;

  for (let i = 0; i < iqiyiCreds.length; i++) {
    const c = iqiyiCreds[i];
    const res = await preloginIqiyi(c.email, c.password).catch(() => 'failed' as const);
    console.log(`[PreLogin IQIYI ${i + 1}/${iqiyiCreds.length}] ${c.email} -> ${res}`);
    if (res === 'logged') okCount++;
    else if (res === 'already') alreadyCount++;
    else failCount++;
    if (res !== 'already') await sleep(randomDelayMs(20, 32));
  }

  for (let i = 0; i < vikiCreds.length; i++) {
    const c = vikiCreds[i];
    const res = await preloginViki(c.email, c.password).catch(() => 'failed' as const);
    console.log(`[PreLogin Viki ${i + 1}/${vikiCreds.length}] ${c.email} -> ${res}`);
    if (res === 'logged') {
      okCount++;
      await sleep(randomDelayMs(25, 40));
    } else if (res === 'already') {
      alreadyCount++;
      await sleep(2000);
    } else {
      failCount++;
      await sleep(30_000);
    }
  }

  console.log(`[PreLogin] Finalizado! Novas logadas: ${okCount} | Já estavam logadas: ${alreadyCount} | Falhas: ${failCount}`);
}

main().catch((err) => {
  console.error('[PreLogin] Erro fatal:', err);
  process.exit(1);
});
