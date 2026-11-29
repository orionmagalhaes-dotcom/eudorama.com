import path from 'path';
import fs from 'fs';

type ProxyConfig = { server: string; username?: string; password?: string } | null;
type PatchrightContextOptions = {
  forcePersistentProfile?: boolean;
};

const envFlag = (value: string | undefined): boolean => /^(1|true|yes|sim)$/i.test(String(value || '').trim());

const sanitizeEmailForPath = (email?: string): string => {
  if (!email || typeof email !== 'string') return 'default-profile';
  return email.toLowerCase().trim().replace(/[^a-z0-9]/g, '_');
};

/**
 * Retorna o caminho do executável do Chromium a ser usado.
 * Prioridade:
 * 1. Variável de ambiente VIKI_CHROMIUM_EXECUTABLE_PATH
 * 2. chromium.executablePath() — Patchright bundled (instalado via "npx patchright install chromium")
 * 3. Binários do sistema (Linux): /usr/bin/chromium, /usr/bin/chromium-browser, /snap/bin/chromium
 * 4. Sem executablePath (deixa o Patchright encontrar sozinho — último recurso)
 */
function resolveChromiumExecutable(chromium: any): string | undefined {
  // 1. Env override explícito
  const envPath = process.env.VIKI_CHROMIUM_EXECUTABLE_PATH || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || '';
  if (envPath && fs.existsSync(envPath)) {
    console.log('[Patchright] Usando executável via env:', envPath);
    return envPath;
  }

  // 2. Patchright bundled chromium (via executablePath())
  try {
    const bundledPath = chromium.executablePath();
    if (bundledPath && fs.existsSync(bundledPath)) {
      console.log('[Patchright] Usando Patchright bundled chromium:', bundledPath);
      return bundledPath;
    }
  } catch {
    // executablePath() pode lançar se não instalado
  }

  // 3. Binários do sistema (Linux/EC2)
  if (process.platform !== 'win32') {
    const systemBins = [
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/snap/bin/chromium',
      '/usr/local/bin/chromium'
    ];
    for (const bin of systemBins) {
      if (fs.existsSync(bin)) {
        console.log('[Patchright] Usando binário do sistema:', bin);
        return bin;
      }
    }
  }

  // 4. Último recurso: deixa sem executablePath (pode falhar se channel "chrome" não existir)
  console.warn('[Patchright] Nenhum executável encontrado — tentando sem executablePath');
  return undefined;
}

export const createVikiPatchrightContext = async (
  chromium: any,
  devices: any,
  proxy: ProxyConfig,
  email?: string,
  options: PatchrightContextOptions = {}
): Promise<{ browser: any; context: any; profileDir: string; headless: boolean }> => {
  const baseProfilesDir = process.env.VIKI_PATCHRIGHT_PROFILES_DIR || path.join('artifacts', 'viki-profiles');
  const profileSubdir = sanitizeEmailForPath(email);
  const profileDir = path.resolve(path.join(baseProfilesDir, profileSubdir));
  const usePersistentProfile = options.forcePersistentProfile || envFlag(process.env.VIKI_PATCHRIGHT_PERSISTENT_PROFILE ?? 'true');
  const headless = !envFlag(process.env.VIKI_PATCHRIGHT_HEADFUL || process.env.VIKI_PATCHRIGHT_HEADED);
  const device = devices?.['Pixel 7'] || {};

  // Resolve o executável sem depender de channel (evita erro "chrome not found")
  const executablePath = resolveChromiumExecutable(chromium);

  const launchOptions = {
    headless,
    ...(executablePath ? { executablePath } : {}),
    ...(proxy ? { proxy } : {})
  };

  const contextOptions = {
    ...device,
    ...launchOptions
  };

  if (usePersistentProfile && typeof chromium.launchPersistentContext === 'function') {
    const context = await chromium.launchPersistentContext(profileDir, contextOptions);
    return {
      browser: { close: () => context.close() },
      context,
      profileDir,
      headless
    };
  }

  const browser = await chromium.launch(launchOptions);
  const context = await browser.newContext(device);
  return { browser, context, profileDir, headless };
};
