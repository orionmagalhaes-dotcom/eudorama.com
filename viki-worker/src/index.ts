import puppeteer from '@cloudflare/puppeteer';
import type { Page } from '@cloudflare/puppeteer';
import { runPasswordAutomation } from './passwordWorker';

export interface Env {
	DB: D1Database;
	VIKI_QUEUE: Queue<VikiQueueMessage>;
	BROWSER: Fetcher;
	VIKI_WEBHOOK_TOKEN?: string;
	VIKI_PATCHRIGHT_MOTOR_URL?: string;
	VIKI_PATCHRIGHT_MOTOR_TOKEN?: string;
	INFINITY_PAY_PAYMENT_CHECK_TOKEN?: string;
}

type TvModel = 'samsung' | 'lg' | 'android';
type ExecutionStatus = 'queued' | 'running' | 'success' | 'failed';
type StepStatus = 'pending' | 'running' | 'success' | 'failed';

interface AutomationPayload {
	tvModel?: TvModel;
	tvUrl?: string;
	tvCode?: string;
	credentialEmail: string;
	credentialPassword?: string;
	currentPassword?: string;
	newPassword?: string;
	type?: 'tv' | 'password' | 'iqiyi-tv';
}

interface VikiQueueMessage {
	requestId: string;
	payload: AutomationPayload;
}

interface AutomationStep {
	key: string;
	label: string;
	status: StepStatus;
	details?: string;
	updatedAt?: string;
}

interface StatusRow {
	id: string;
	state: ExecutionStatus;
	steps: string | null;
	error?: string | null;
}

interface RemoteAutomationStatus {
	status?: ExecutionStatus;
	executionStatus?: ExecutionStatus;
	message?: string;
	steps?: AutomationStep[];
}

interface RemoteAutomationResult {
	state: ExecutionStatus;
	steps: AutomationStep[];
	message: string;
}

interface InfinityPayOrderRow {
	order_nsu: string;
	phone_number: string;
	services_json: string | null;
	status: string | null;
	paid: number | null;
	handle?: string | null;
	transaction_nsu?: string | null;
	slug?: string | null;
	receipt_url?: string | null;
	capture_method?: string | null;
	error?: string | null;
	created_at?: string | null;
	updated_at?: string | null;
}

const JSON_HEADERS = {
	'Content-Type': 'application/json',
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
	'Access-Control-Allow-Headers': 'Content-Type,Authorization',
};
const INFINITY_PAY_PAYMENT_CHECK_URL = 'https://api.infinitepay.io/invoices/public/checkout/payment_check';
const INFINITY_PAY_PAYMENT_CHECK_PATH = '/api/infinitypay/payment-check';
const INFINITY_PAY_ORDER_REGISTER_PATH = '/api/infinitypay/order-register';
const INFINITY_PAY_ORDER_LOOKUP_PATH = '/api/infinitypay/order';

const TV_URL_BY_MODEL: Record<TvModel, string> = {
	samsung: 'https://www.viki.com/samsungtv',
	lg: 'https://www.viki.com/lgtv',
	android: 'https://www.viki.com/androidtv',
};

const STEP = {
	request: 'request',
	dispatch: 'dispatch',
	login: 'login',
	code: 'code',
	logout: 'logout',
} as const;

let schemaReady = false;

const nowIso = () => new Date().toISOString();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const cloneSteps = (steps: AutomationStep[]) => steps.map((step) => ({ ...step }));

const createInitialSteps = (): AutomationStep[] => [
	{
		key: STEP.request,
		label: 'Solicitacao recebida',
		status: 'success',
		details: 'Tarefa recebida e na fila',
		updatedAt: nowIso(),
	},
	{ key: STEP.dispatch, label: 'Automacao em background iniciada', status: 'pending' },
	{ key: STEP.login, label: 'Login automatico na Viki', status: 'pending' },
	{ key: STEP.code, label: 'Insercao do codigo informado', status: 'pending' },
	{ key: STEP.logout, label: 'Logout e finalizacao', status: 'pending' },
];

const createInitialIqiyiSteps = (): AutomationStep[] => [
	{
		key: STEP.request,
		label: 'Solicitacao recebida',
		status: 'success',
		details: 'Tarefa recebida e na fila',
		updatedAt: nowIso(),
	},
	{ key: STEP.dispatch, label: 'Automacao em background iniciada', status: 'pending' },
	{ key: STEP.login, label: 'Login automatico na IQIYI', status: 'pending' },
	{ key: STEP.code, label: 'Insercao do codigo informado', status: 'pending' },
	{ key: STEP.logout, label: 'Finalizacao', status: 'pending' },
];

const normalizeId = (value: unknown): string | null => {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	if (!/^[a-zA-Z0-9-_]{8,80}$/.test(trimmed)) return null;
	return trimmed;
};

const normalizePhoneNumber = (value: unknown): string => String(value || '').replace(/\D/g, '');

const normalizeServices = (value: unknown): string[] => {
	if (!Array.isArray(value)) return [];
	return value
		.map((item) => String(item || '').trim())
		.filter((item) => item.length > 0);
};

const parseServicesJson = (raw: string | null | undefined): string[] => {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		return normalizeServices(parsed);
	} catch {
		return [];
	}
};

const normalizeTvCode = (value: unknown): string => {
	if (typeof value !== 'string') return '';
	return value.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6);
};

const parsePayload = (body: unknown): Partial<AutomationPayload> => {
	if (!body || typeof body !== 'object') return {};
	const source = body as Record<string, unknown>;
	const base = source.payload && typeof source.payload === 'object' ? (source.payload as Record<string, unknown>) : source;
	return {
		tvModel: base.tvModel as TvModel,
		tvUrl: String(base.tvUrl || ''),
		tvCode: String(base.tvCode || ''),
		credentialEmail: String(base.credentialEmail || ''),
		credentialPassword: String(base.credentialPassword || ''),
	};
};

const validatePayload = (payload: Partial<AutomationPayload>): { valid: boolean; errors: string[]; normalized?: AutomationPayload } => {
	const errors: string[] = [];
	const tvModel = payload.tvModel;
	if (tvModel !== 'samsung' && tvModel !== 'lg' && tvModel !== 'android') {
		errors.push('tvModel invalido');
	}

	const expectedUrl = tvModel ? TV_URL_BY_MODEL[tvModel] : '';
	const requestedUrl = String(payload.tvUrl || '').trim();
	if (!expectedUrl) {
		errors.push('tvUrl invalida');
	}

	const tvCode = normalizeTvCode(payload.tvCode || '');
	if (!/^[a-z0-9]{6}$/.test(tvCode)) {
		errors.push('tvCode invalido');
	}

	const credentialEmail = String(payload.credentialEmail || '').trim();
	if (!credentialEmail || !credentialEmail.includes('@')) {
		errors.push('credentialEmail invalido');
	}

	const credentialPassword = String(payload.credentialPassword || '').trim();
	if (!credentialPassword) {
		errors.push('credentialPassword invalido');
	}

	if (errors.length > 0) {
		return { valid: false, errors };
	}

	return {
		valid: true,
		errors,
		normalized: {
			tvModel: tvModel as TvModel,
			tvUrl: requestedUrl && requestedUrl.startsWith('https://www.viki.com/') ? requestedUrl : expectedUrl,
			tvCode,
			credentialEmail,
			credentialPassword,
		},
	};
};

const parseStoredSteps = (raw: string | null): AutomationStep[] => {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];

		return parsed.map((item, index) => {
			if (typeof item === 'string') {
				return {
					key: `legacy_${index + 1}`,
					label: item,
					status: 'pending' as StepStatus,
				};
			}

			const source = item as Record<string, unknown>;
			const status = String(source.status || 'pending').toLowerCase();
			const normalizedStatus: StepStatus =
				status === 'running' || status === 'success' || status === 'failed' ? (status as StepStatus) : 'pending';

			return {
				key: String(source.key || `step_${index + 1}`),
				label: String(source.label || `Etapa ${index + 1}`),
				status: normalizedStatus,
				details: typeof source.details === 'string' ? source.details : undefined,
				updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : undefined,
			};
		});
	} catch {
		return [];
	}
};

const buildStatusMessage = (state: ExecutionStatus, steps: AutomationStep[], error?: string | null): string => {
	if (state === 'failed' && error) return `Falha na automacao: ${error}`;
	if (state === 'success') return 'Ciclo concluido com sucesso.';
	if (state === 'queued') return 'Solicitacao recebida e aguardando execucao.';

	const running = steps.find((step) => step.status === 'running');
	if (running?.details) return running.details;
	if (running) return `${running.label} em andamento.`;
	return 'Automacao em andamento.';
};

const toStatusResponse = (row: StatusRow | null) => {
	if (!row) {
		return {
			success: false,
			requestId: '',
			status: 'failed' as ExecutionStatus,
			executionStatus: 'failed' as ExecutionStatus,
			message: 'requestId nao encontrado',
			steps: [] as AutomationStep[],
		};
	}

	const steps = parseStoredSteps(row.steps);
	return {
		success: row.state === 'success',
		requestId: row.id,
		status: row.state,
		executionStatus: row.state,
		message: buildStatusMessage(row.state, steps, row.error || null),
		steps,
	};
};

const updateStep = (steps: AutomationStep[], key: string, status: StepStatus, details?: string): AutomationStep[] => {
	const updatedAt = nowIso();
	return steps.map((step) => {
		if (step.key !== key) return step;
		return {
			...step,
			status,
			details: details ?? step.details,
			updatedAt,
		};
	});
};

const ensureSchema = async (env: Env): Promise<void> => {
	if (schemaReady) return;

	await env.DB.prepare(`
		CREATE TABLE IF NOT EXISTS status (
			id TEXT PRIMARY KEY,
			state TEXT NOT NULL,
			steps TEXT NOT NULL,
			error TEXT,
			created_at TEXT DEFAULT (datetime('now')),
			updated_at TEXT DEFAULT (datetime('now'))
		)
	`).run();

	await env.DB.prepare(`
		CREATE TABLE IF NOT EXISTS infinitypay_orders (
			order_nsu TEXT PRIMARY KEY,
			phone_number TEXT NOT NULL DEFAULT '',
			services_json TEXT NOT NULL DEFAULT '[]',
			status TEXT NOT NULL DEFAULT 'pending',
			paid INTEGER NOT NULL DEFAULT 0,
			handle TEXT,
			transaction_nsu TEXT,
			slug TEXT,
			receipt_url TEXT,
			capture_method TEXT,
			error TEXT,
			created_at TEXT DEFAULT (datetime('now')),
			updated_at TEXT DEFAULT (datetime('now'))
		)
	`).run();

	await env.DB.prepare(`
		CREATE INDEX IF NOT EXISTS idx_infinitypay_orders_phone
		ON infinitypay_orders(phone_number)
	`).run();

	schemaReady = true;
};

const persistStatus = async (
	env: Env,
	requestId: string,
	state: ExecutionStatus,
	steps: AutomationStep[],
	error: string | null,
): Promise<void> => {
	const stepsJson = JSON.stringify(steps);
	try {
		await env.DB.prepare("UPDATE status SET state = ?, steps = ?, error = ?, updated_at = datetime('now') WHERE id = ?")
			.bind(state, stepsJson, error, requestId)
			.run();
	} catch {
		try {
			await env.DB.prepare('UPDATE status SET state = ?, steps = ?, error = ? WHERE id = ?')
				.bind(state, stepsJson, error, requestId)
				.run();
		} catch {
			await env.DB.prepare('UPDATE status SET state = ?, steps = ? WHERE id = ?').bind(state, stepsJson, requestId).run();
		}
	}
};

const insertQueuedStatus = async (env: Env, requestId: string, steps: AutomationStep[]): Promise<void> => {
	const stepsJson = JSON.stringify(steps);
	try {
		await env.DB.prepare('INSERT OR REPLACE INTO status (id, state, steps, error) VALUES (?, ?, ?, ?)')
			.bind(requestId, 'queued', stepsJson, null)
			.run();
	} catch {
		await env.DB.prepare('INSERT OR REPLACE INTO status (id, state, steps) VALUES (?, ?, ?)')
			.bind(requestId, 'queued', stepsJson)
			.run();
	}
};

const getStatusRow = async (env: Env, requestId: string): Promise<StatusRow | null> => {
	try {
		return await env.DB.prepare('SELECT id, state, steps, error FROM status WHERE id = ?')
			.bind(requestId)
			.first<StatusRow>();
	} catch {
		const fallback = await env.DB.prepare('SELECT id, state, steps FROM status WHERE id = ?')
			.bind(requestId)
			.first<{ id: string; state: ExecutionStatus; steps: string | null }>();
		if (!fallback) return null;
		return { ...fallback, error: null };
	}
};

const resolvePatchrightMotorUrl = (env: Env): string => String(env.VIKI_PATCHRIGHT_MOTOR_URL || '').trim().replace(/\/+$/, '');

const patchrightMotorHeaders = (env: Env): HeadersInit => ({
	'Content-Type': 'application/json',
	...(env.VIKI_PATCHRIGHT_MOTOR_TOKEN?.trim() ? { Authorization: `Bearer ${env.VIKI_PATCHRIGHT_MOTOR_TOKEN.trim()}` } : {}),
});

const normalizeRemoteExecutionStatus = (value: unknown): ExecutionStatus => {
	const raw = String(value || '').toLowerCase();
	if (raw === 'success') return 'success';
	if (raw === 'failed') return 'failed';
	if (raw === 'running' || raw === 'processing' || raw === 'in_progress') return 'running';
	return 'queued';
};

const normalizeRemoteStepStatus = (value: unknown): StepStatus => {
	const raw = String(value || '').toLowerCase();
	if (raw === 'success' || raw === 'done' || raw === 'completed') return 'success';
	if (raw === 'failed' || raw === 'error') return 'failed';
	if (raw === 'running' || raw === 'processing' || raw === 'in_progress') return 'running';
	return 'pending';
};

const normalizeRemoteSteps = (steps: unknown, fallback: AutomationStep[]): AutomationStep[] => {
	if (!Array.isArray(steps) || steps.length === 0) return cloneSteps(fallback);

	return steps.map((step, index) => {
		const source = step && typeof step === 'object' ? (step as Record<string, unknown>) : {};
		return {
			key: String(source.key || `step_${index + 1}`),
			label: String(source.label || `Etapa ${index + 1}`),
			status: normalizeRemoteStepStatus(source.status),
			details: typeof source.details === 'string' ? source.details : undefined,
			updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : undefined,
		};
	});
};

const fetchPatchrightMotorStatus = async (
	env: Env,
	requestId: string,
	fallbackSteps: AutomationStep[],
	kind: 'tv' | 'password' | 'iqiyi-tv' = 'tv',
): Promise<RemoteAutomationResult> => {
	const motorUrl = resolvePatchrightMotorUrl(env);
	const statusPath = kind === 'password' ? '/api/viki-password-automation/status' : kind === 'iqiyi-tv' ? '/api/iqiyi-tv-automation/status' : '/api/viki-tv-automation/status';
	const response = await fetch(`${motorUrl}${statusPath}?requestId=${encodeURIComponent(requestId)}`, {
		method: 'GET',
		headers: patchrightMotorHeaders(env),
	});

	const body = (await response.json().catch(() => ({}))) as RemoteAutomationStatus;
	if (!response.ok) {
		throw new Error(`Motor Patchright status HTTP ${response.status}: ${String(body?.message || 'sem detalhes')}`);
	}

	const state = normalizeRemoteExecutionStatus(body.status || body.executionStatus);
	return {
		state,
		steps: normalizeRemoteSteps(body.steps, fallbackSteps),
		message: String(body.message || ''),
	};
};

const runPatchrightMotorAutomation = async (
	env: Env,
	requestId: string,
	payload: AutomationPayload,
	currentSteps: AutomationStep[],
	onRemoteStatus: (state: ExecutionStatus, steps: AutomationStep[], message?: string) => Promise<void>,
	kind: 'tv' | 'password' | 'iqiyi-tv' = 'tv',
): Promise<RemoteAutomationResult> => {
	const motorUrl = resolvePatchrightMotorUrl(env);
	if (!motorUrl) {
		throw new Error('Motor Patchright nao configurado');
	}

	await onRemoteStatus('running', updateStep(currentSteps, STEP.dispatch, 'running', 'Encaminhando automacao para motor Patchright.'));

	const automationPath = kind === 'password' ? '/api/viki-password-automation' : kind === 'iqiyi-tv' ? '/api/iqiyi-tv-automation' : '/api/viki-tv-automation';
	const response = await fetch(`${motorUrl}${automationPath}`, {
		method: 'POST',
		headers: patchrightMotorHeaders(env),
		body: JSON.stringify({
			requestId,
			source: 'cloudflare-worker-patchright-motor',
			payload,
		}),
	});

	const body = (await response.json().catch(() => ({}))) as RemoteAutomationStatus;
	if (!response.ok) {
		throw new Error(`Motor Patchright HTTP ${response.status}: ${String(body?.message || 'sem detalhes')}`);
	}

	let latest: RemoteAutomationResult = {
		state: normalizeRemoteExecutionStatus(body.status || body.executionStatus),
		steps: normalizeRemoteSteps(body.steps, currentSteps),
		message: String(body.message || 'Solicitacao encaminhada ao motor Patchright.'),
	};
	await onRemoteStatus(latest.state === 'queued' ? 'running' : latest.state, latest.steps, latest.message);

	if (latest.state === 'success' || latest.state === 'failed') return latest;

	for (let attempt = 0; attempt < 72; attempt += 1) {
		await sleep(5000);
		latest = await fetchPatchrightMotorStatus(env, requestId, latest.steps, kind);
		await onRemoteStatus(latest.state === 'queued' ? 'running' : latest.state, latest.steps, latest.message);

		if (latest.state === 'success' || latest.state === 'failed') {
			return latest;
		}
	}

	return {
		state: 'failed',
		steps: updateStep(latest.steps, STEP.dispatch, 'failed', 'Motor Patchright nao concluiu dentro do tempo limite.'),
		message: 'Motor Patchright nao concluiu dentro do tempo limite.',
	};
};

const toInfinityPayOrderResponse = (row: InfinityPayOrderRow) => ({
	order_nsu: row.order_nsu,
	phone_number: row.phone_number || '',
	services: parseServicesJson(row.services_json),
	status: String(row.status || '').trim() || 'pending',
	paid: Number(row.paid || 0) === 1,
	handle: row.handle || undefined,
	transaction_nsu: row.transaction_nsu || undefined,
	slug: row.slug || undefined,
	receipt_url: row.receipt_url || undefined,
	capture_method: row.capture_method || undefined,
	error: row.error || undefined,
	created_at: row.created_at || undefined,
	updated_at: row.updated_at || undefined,
});

const upsertInfinityPayOrderContext = async (
	env: Env,
	input: {
		orderNsu: string;
		phoneNumber: string;
		services: string[];
		handle?: string;
	},
): Promise<void> => {
	await env.DB.prepare(
		'INSERT OR IGNORE INTO infinitypay_orders (order_nsu, phone_number, services_json, status, paid, handle, error) VALUES (?, ?, ?, ?, ?, ?, ?)',
	)
		.bind(
			input.orderNsu,
			input.phoneNumber,
			JSON.stringify(input.services),
			'pending',
			0,
			input.handle || null,
			null,
		)
		.run();

	await env.DB.prepare(
		"UPDATE infinitypay_orders SET phone_number = ?, services_json = ?, handle = COALESCE(?, handle), updated_at = datetime('now') WHERE order_nsu = ?",
	)
		.bind(input.phoneNumber, JSON.stringify(input.services), input.handle || null, input.orderNsu)
		.run();
};

const getInfinityPayOrderRow = async (env: Env, orderNsu: string): Promise<InfinityPayOrderRow | null> => {
	return await env.DB
		.prepare(
			'SELECT order_nsu, phone_number, services_json, status, paid, handle, transaction_nsu, slug, receipt_url, capture_method, error, created_at, updated_at FROM infinitypay_orders WHERE order_nsu = ?',
		)
		.bind(orderNsu)
		.first<InfinityPayOrderRow>();
};

const persistInfinityPayPaymentCheckResult = async (
	env: Env,
	input: {
		orderNsu: string;
		handle: string;
		transactionNsu: string;
		slug: string;
		paid: boolean;
		status: string;
		error: string | null;
	},
): Promise<void> => {
	await env.DB.prepare(
		'INSERT OR IGNORE INTO infinitypay_orders (order_nsu, phone_number, services_json, status, paid, handle, transaction_nsu, slug, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
	)
		.bind(
			input.orderNsu,
			'',
			'[]',
			input.status || (input.paid ? 'PAID' : 'PENDING'),
			input.paid ? 1 : 0,
			input.handle || null,
			input.transactionNsu || null,
			input.slug || null,
			input.error || null,
		)
		.run();

	await env.DB.prepare(
		"UPDATE infinitypay_orders SET handle = COALESCE(?, handle), transaction_nsu = ?, slug = ?, status = ?, paid = ?, error = ?, updated_at = datetime('now') WHERE order_nsu = ?",
	)
		.bind(
			input.handle || null,
			input.transactionNsu || null,
			input.slug || null,
			input.status || (input.paid ? 'PAID' : 'PENDING'),
			input.paid ? 1 : 0,
			input.error || null,
			input.orderNsu,
		)
		.run();
};

const clickByText = async (page: Page, values: string[]): Promise<boolean> => {
	const targets = values.map((item) => item.toLowerCase());
	const elements = await page.$$('button,a,[role="button"]');

	for (const element of elements) {
		const matches = await element.evaluate((node: any, texts: string[]) => {
			const htmlElement = node as any;
			const text = String(htmlElement.innerText || htmlElement.textContent || '').trim().toLowerCase();
			const style = (globalThis as any).getComputedStyle(htmlElement);
			const visible = style.display !== 'none' && style.visibility !== 'hidden' && htmlElement.getClientRects().length > 0;
			const disabled = Boolean(htmlElement.disabled) || htmlElement.getAttribute('aria-disabled') === 'true';
			return visible && !disabled && texts.some((candidate) => text.includes(candidate));
		}, targets);

		if (!matches) continue;
		try {
			// Usa o clique nativo do Puppeteer: a Viki ignora, em alguns fluxos,
			// eventos artificiais disparados com element.click() dentro da pagina.
			await element.click();
			return true;
		} catch {
			// Tenta o próximo elemento compatível.
		}
	}

	return false;
};

const extractVisibleVikiTvError = async (page: Page): Promise<string> => {
	return (page.evaluate(`(() => {
		const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
		const isGlobalNotice = (text) => {
			const lower = normalize(text).toLowerCase();
			return lower.includes('termos de uso') || lower.includes('política de privacidade') || lower.includes('politica de privacidade') || lower.includes('rastreamento');
		};
		const looksLikeTvCodeError = (value) => {
			const lower = normalize(value).toLowerCase();
			if (!lower || isGlobalNotice(lower)) return false;
			return (/code|tv|c[oó]digo|codigo|televis/i.test(lower) && /invalid|valid|expired|expir|inv[aá]lid|v[aá]lid|n[aã]o|nao/i.test(lower));
		};

		// 1. Prioriza erro renderizado diretamente no container do form / componente de linking da Viki
		const formErrorEl = document.querySelector('main [class*="sc-c46d3ac9-8"], main form ~ div, main form + div');
		if (formErrorEl) {
			const text = normalize(formErrorEl.innerText || formErrorEl.textContent || '');
			// O seletor também encontra contêineres normais do formulário. Só considere
			// o conteúdo um erro se ele realmente tiver o padrão de erro do código.
			if (text && !isGlobalNotice(text) && looksLikeTvCodeError(text)) return text;
		}

		const selectors = ['main [role="alert"]:not(#__next-route-announcer__)', 'main .alert', 'main .error', 'main [class*="error" i]'];
		const candidates = selectors.flatMap((selector) =>
			Array.from(document.querySelectorAll(selector))
				.map((element) => normalize(element.innerText || element.textContent || ''))
				.filter((text) => text && !isGlobalNotice(text))
		);

		const patterns = [
			/Please enter a valid (?:Samsung|LG|Android)?\\s*TV code\\.?/i,
			/Code is not valid\\.?/i,
			/O c[oó]digo[^.!?]*(?:inv[aá]lido|v[aá]lido)[^.!?]*[.!?]?/i,
			/Por favor, insira um c[oó]digo v[aá]lido/i
		];

		for (const cand of candidates) {
			for (const pattern of patterns) {
				const match = cand.match(pattern);
				if (match) return match[0];
			}
			if (looksLikeTvCodeError(cand)) return cand;
		}

		// Busca no texto principal (excluindo avisos do topo)
		const mainEl = document.querySelector('main');
		const mainText = normalize(mainEl ? mainEl.innerText : '');
		for (const pattern of patterns) {
			const match = mainText.match(pattern);
			if (match) return match[0];
		}

		return candidates.find(looksLikeTvCodeError) || '';
	})()`) as unknown as Promise<string>);
};

const extractVisibleVikiLoginError = async (page: Page): Promise<string> => {
	return (page.evaluate(`(() => {
		const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
		const looksLikeLoginError = (value) => {
			const lower = normalize(value).toLowerCase();
			if (!lower) return false;
			return /unexpected issue|try again|wrong password|incorrect|invalid|recaptcha|something went wrong|email or password|senha|incorret|inval/i.test(lower);
		};
		const selectors = ['[role="alert"]', '[aria-live]', '.alert', '.error', '[class*="error" i]', '[class*="alert" i]'];
		const candidates = selectors.flatMap((selector) => Array.from(document.querySelectorAll(selector)).map((element) => normalize(element.innerText || element.textContent || '')).filter(Boolean));
		const allText = normalize(candidates.join(' ') + ' ' + (document.body.innerText || ''));
		const patterns = [
			/Oh no, something went wrong!/i,
			/There has been an unexpected issue\\. Please try again in a few minutes\\./i,
			/The email or password you entered did not match our records\\. Please double-check and try again\\./i,
			/Your password is incorrect\\./i,
		];
		for (const pattern of patterns) {
			const match = allText.match(pattern);
			if (match) return match[0];
		}
		const specific = candidates.find(looksLikeLoginError);
		if (specific) return specific;
		const bodySentences = normalize(document.body.innerText || '').split(/(?<=[.!?])\\s+/).map(normalize).filter(Boolean);
		return bodySentences.find(looksLikeLoginError) || '';
	})()`) as unknown as Promise<string>);
};

const clickLoginCta = async (page: Page): Promise<boolean> => {
	return page.evaluate(() => {
		const doc = (globalThis as any).document;
		if (!doc) return false;
		const elements = Array.from(doc.querySelectorAll('a,button,[role="button"]')) as any[];
		const logins = elements.filter((element) => /log in/i.test(String(element?.textContent || '').trim()));
		if (logins.length === 0) return false;

		const preferred = logins.find((element) => {
			const rect = element.getBoundingClientRect();
			return rect.y > 80 && rect.width > 40 && rect.height > 20;
		});

		(preferred || logins[0]).click();
		return true;
	});
};

const firstSelector = async (page: Page, selectors: string[]): Promise<string | null> => {
	for (const selector of selectors) {
		const found = await page.$(selector);
		if (found) return selector;
	}
	return null;
};

const fillInput = async (page: Page, selectors: string[], value: string): Promise<void> => {
	const selector = await firstSelector(page, selectors);
	if (!selector) throw new Error(`Campo nao encontrado: ${selectors[0]}`);
	await page.click(selector, { clickCount: 3 });
	await page.keyboard.press('Backspace');
	await page.type(selector, value, { delay: 20 });
};

const closeAllSessions = async (env: Env) => {
	try {
		console.log('[Cleaner] Verificando sessoes ativas para limpeza...');
		const sessions = await puppeteer.sessions(env.BROWSER);
		if (sessions.length > 0) {
			console.log(`[Cleaner] Encontradas ${sessions.length} sessoes. Encerrando todas...`);
			for (const s of sessions) {
				try {
					const b = await puppeteer.connect(env.BROWSER, s.sessionId);
					await b.close();
				} catch {
					// ignore
				}
			}
			// Wait a bit for Cloudflare to release resources
			await sleep(3000);
		}
	} catch (e) {
		console.warn('[Cleaner] Erro ao limpar sessoes:', e);
	}
};

const performLogout = async (page: Page): Promise<void> => {
	await sleep(1200);

	await page.evaluate(() => {
		const doc = (globalThis as any).document;
		if (!doc) return;
		const clickable = Array.from(doc.querySelectorAll('button,a,[role="button"]')) as any[];
		const byAria = clickable.find((element) => {
			const label = String(
				element?.getAttribute?.('aria-label') ||
					element?.getAttribute?.('title') ||
					'',
			).toLowerCase();
			return label.includes('account') || label.includes('profile') || label.includes('menu');
		});

		if (byAria) {
			byAria.click();
			return;
		}

		const topRight = clickable
			.map((element) => ({ element, rect: element.getBoundingClientRect() }))
			.filter((item) => item.rect.y <= 120 && item.rect.x >= 130)
			.sort((a, b) => b.rect.x - a.rect.x);

		if (topRight.length > 0) {
			topRight[0].element.click();
		}
	});

	await sleep(700);
	let clicked = await clickByText(page, ['log out', 'logout']);
	if (!clicked) {
		await sleep(700);
		clicked = await clickByText(page, ['log out', 'logout']);
	}
	if (!clicked) throw new Error('Botao Log Out nao encontrado');

	await sleep(2200);
	const text = (await page.evaluate(() => {
		const doc = (globalThis as any).document;
		return doc?.body?.innerText || '';
	})).replace(/\s+/g, ' ');
	if (!/log in|create account|watchlist/i.test(text)) {
		throw new Error('Nao foi possivel confirmar logout');
	}
};

const runAutomationAttempt = async (
	env: Env,
	payload: AutomationPayload,
	onStep: (key: string, status: StepStatus, details?: string) => Promise<void>,
	attemptInfo: string
): Promise<void> => {
	let browser: any;
	let page: Page;
	let launchAttempts = 3;

	// Garante que não há sessões presas antes de começar
	await closeAllSessions(env);
	
	while (launchAttempts > 0) {
		try {
			browser = await puppeteer.launch(env.BROWSER);
			// Pequeno delay para estabilizar o handshake com a Cloudflare
			await sleep(1000);
			page = await browser.newPage();
			break; // Sucesso total
		} catch (err: any) {
			launchAttempts--;
			const is429 = err.message.includes('429');
			const isSessionError = err.message.includes('Unable to connect to existing session') || err.message.includes('reading \'accept\'');
			
			if (launchAttempts > 0 && (is429 || isSessionError)) {
				const reason = is429 ? 'Limite da Cloudflare' : 'Sessao instavel';
				await onStep(STEP.dispatch, 'running', `${reason}. Tentando reconectar... (${3 - launchAttempts}/3)`);
				await sleep(is429 ? 10000 : 2000); 
				continue;
			}
			throw err;
		}
	}

	try {
		await onStep(STEP.dispatch, 'running', `Inicializando navegador em modo smartphone. ${attemptInfo}`);

		await page.setViewport({
			width: 412,
			height: 915,
			deviceScaleFactor: 2,
			isMobile: true,
			hasTouch: true,
		});
		await page.setUserAgent(
			'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
		);
		await onStep(STEP.dispatch, 'success', 'Navegador iniciado.');
		await onStep(STEP.login, 'running', 'Abrindo pagina de conexao.');

		await page.goto(payload.tvUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
		await sleep(1300);

		const clickedLogin = await clickLoginCta(page);
		if (!clickedLogin) {
			const isLogado = await page.evaluate(() => {
				const doc = (globalThis as any).document;
				return !!doc?.querySelector('button[aria-label*="Account" i], button[aria-label*="Profile" i], .sc-avatar, a[href*="/sign-out"]');
			});
			if (isLogado) {
				await onStep(STEP.login, 'success', 'Login ja estava ativo.');
			} else {
				throw new Error('Botao Log in nao encontrado');
			}
		} else {
			await sleep(1000);
			await fillInput(page, ['input[placeholder="Email"]', 'input[type="email"]'], payload.credentialEmail);
			await fillInput(page, ['input[placeholder="Password"]', 'input[type="password"]'], payload.credentialPassword);

			const clickedContinue = await clickByText(page, ['continue']);
			if (!clickedContinue) throw new Error('Botao Continue nao encontrado');

			await sleep(4500);
			const urlAgora = page.url();
			if (urlAgora.includes('sign-in') || urlAgora.includes('login') || urlAgora.includes('web-sign-in')) {
				const visibleLoginError = await extractVisibleVikiLoginError(page);
				const loginErrorText = await page.evaluate(() => {
					const doc = (globalThis as any).document;
					return String(doc?.body?.innerText || '').replace(/\s+/g, ' ');
				});
				if (visibleLoginError) {
					throw new Error(visibleLoginError);
				}
				if (/wrong password|senha incorreta|invalid password|incorrect password|invalid credentials/i.test(loginErrorText)) {
					throw new Error(visibleLoginError || 'E-mail ou Senha incorretos na Viki. Verifique as credenciais e tente novamente.');
				}
				if (/oh no, something went wrong|unexpected issue|try again in a few minutes/i.test(loginErrorText)) {
					throw new Error('Limite de tentativas atingido ou Erro Temporário na Viki. O acesso foi bloqueado por segurança. Tente novamente em alguns minutos.');
				}
				throw new Error(visibleLoginError || 'Login nao foi concluido. A pagina de login ainda esta aberta apos tentativa.');
			}

			await onStep(STEP.login, 'success', 'Login executado.');
		}
		await onStep(STEP.code, 'running', 'Preenchendo codigo da TV.');

		let codeSelector = await firstSelector(page, ['input[placeholder*="Enter code" i]', 'input[name="code"]', 'input[name="linkingCode"]', 'input[id="linkingCode"]', 'input[placeholder*="código" i]', 'input[placeholder*="codigo" i]']);
		if (!codeSelector) {
			await page.goto(payload.tvUrl, { waitUntil: 'domcontentloaded', timeout: 120000 });
			await sleep(2200);
			codeSelector = await firstSelector(page, ['input[placeholder*="Enter code" i]', 'input[name="code"]', 'input[name="linkingCode"]', 'input[id="linkingCode"]', 'input[placeholder*="código" i]', 'input[placeholder*="codigo" i]']);
		}
		if (!codeSelector) throw new Error('Campo de codigo da TV nao encontrado');

		await page.click(codeSelector, { clickCount: 3 });
		await page.keyboard.press('Backspace');
		await page.type(codeSelector, payload.tvCode, { delay: 20 });
		await page.evaluate((code: string) => {
			const doc = (globalThis as any).document;
			const input = doc?.querySelector('input[name="linkingCode"], input[id="linkingCode"], input[placeholder*="código" i], input[placeholder*="codigo" i], input[placeholder*="code" i]');
			if (input) {
				input.value = code;
				input.dispatchEvent(new Event('input', { bubbles: true }));
				input.dispatchEvent(new Event('change', { bubbles: true }));
			}
		}, payload.tvCode);
		await sleep(300);

		const clickedLink = await clickByText(page, [
			'link now', 'conectar agora', 'vincular agora', 'vincular tv',
			'link tv', 'link device', 'conectar', 'vincular', 'submit', 'continue', 'continuar'
		]);
		if (!clickedLink) {
			await page.keyboard.press('Enter');
		}

		await sleep(4000); // aguarda resposta HTTP
		const vikiErrorText = await extractVisibleVikiTvError(page);
		const { afterCode, isInputStillThere } = await page.evaluate(() => {
			const doc = (globalThis as any).document;
			const inputField = doc?.querySelector('input[name="linkingCode"], input[id="linkingCode"], input[name="code"]');
			return {
				afterCode: doc?.body?.innerText || '',
				isInputStillThere: !!inputField
			};
		});
		const afterCodeClean = afterCode.replace(/\s+/g, ' ');
		const invalid = Boolean(vikiErrorText) || /code is not valid|valid (?:samsung|lg|android)?\s*tv code|não é válido|código inválido/i.test(afterCodeClean);
		const isSuccessText = /bem-sucedida|conectada|sucesso|success|linked my device|device linked/i.test(afterCodeClean);

		if (invalid || (isInputStillThere && !isSuccessText)) {
			throw new Error(vikiErrorText || 'O codigo inserido e invalido ou ja expirou. Verifique o codigo exibido na TV e tente novamente.');
		}

		await onStep(
			STEP.code,
			'success',
			'Codigo enviado para vinculacao.',
		);

		await onStep(STEP.logout, 'running', 'Executando logout de seguranca.');
		await performLogout(page);
		await onStep(STEP.logout, 'success', 'Logout confirmado.');
	} finally {
		await browser.close();
	}
};

const runAutomation = async (
	env: Env,
	payload: AutomationPayload,
	onStep: (key: string, status: StepStatus, details?: string) => Promise<void>,
): Promise<void> => {
	const maxRetries = 2;
	for (let i = 1; i <= maxRetries; i++) {
		try {
			await runAutomationAttempt(env, payload, onStep, `(Tentativa ${i}/${maxRetries})`);
			return; // Finalizou sem erro
		} catch (err: any) {
			if (i < maxRetries && (err.message.includes('erro temporario') || err.message.includes('something went wrong'))) {
				await sleep(3000); // Aguarda antes de tentar de novo
				continue;
			}
			throw err; // Lança se for o último ou erro definitivo
		}
	}
};

const resolveExpectedAuthToken = (pathname: string, env: Env): string => {
	if (pathname.startsWith('/api/infinitypay/')) {
		return env.INFINITY_PAY_PAYMENT_CHECK_TOKEN?.trim() || env.VIKI_WEBHOOK_TOKEN?.trim() || '';
	}
	return env.VIKI_WEBHOOK_TOKEN?.trim() || '';
};

const authorizeIfNeeded = (request: Request, env: Env, pathname: string): Response | null => {
	const token = resolveExpectedAuthToken(pathname, env);
	if (!token) return null;

	const authHeader = request.headers.get('authorization') || '';
	const expected = `Bearer ${token}`;
	if (authHeader !== expected) {
		return new Response(JSON.stringify({ success: false, message: 'Nao autorizado' }), {
			status: 401,
			headers: JSON_HEADERS,
		});
	}
	return null;
};

const withJson = (body: unknown, status = 200, headers: HeadersInit = {}): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { ...JSON_HEADERS, ...headers },
	});

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);

		if (request.method === 'OPTIONS') {
			return new Response(null, { status: 204, headers: JSON_HEADERS });
		}

		if (url.pathname.startsWith('/api/whatsapp/')) {
			const motorUrl = resolvePatchrightMotorUrl(env);
			if (!motorUrl) {
				return withJson({ success: false, message: 'VIKI_PATCHRIGHT_MOTOR_URL nao configurado no Worker.' }, 503);
			}
			const targetUrl = `${motorUrl}${url.pathname}${url.search}`;
			const fwdHeaders = new Headers();
			const contentType = request.headers.get('content-type');
			if (contentType) fwdHeaders.set('content-type', contentType);
			const motorToken = String(env.VIKI_PATCHRIGHT_MOTOR_TOKEN || '').trim();
			if (motorToken) fwdHeaders.set('x-viki-motor-token', motorToken);
			try {
				const init: RequestInit = {
					method: request.method,
					headers: fwdHeaders,
				};
				if (request.method !== 'GET' && request.method !== 'HEAD') {
					init.body = await request.arrayBuffer();
				}
				const upstream = await fetch(targetUrl, init);
				const respText = await upstream.text();
				return new Response(respText, {
					status: upstream.status,
					headers: {
						...JSON_HEADERS,
						'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
					},
				});
			} catch (err: any) {
				return withJson({ success: false, message: err?.message || 'Falha ao conectar no motor via tunnel.' }, 502);
			}
		}

		const unauthorized = authorizeIfNeeded(request, env, url.pathname);
		if (unauthorized) return unauthorized;

		await ensureSchema(env);

		if (request.method === 'POST' && url.pathname === INFINITY_PAY_ORDER_REGISTER_PATH) {
			try {
				const body = await request.json().catch(() => ({} as Record<string, unknown>));
				const orderNsu = normalizeId((body as Record<string, unknown>)?.order_nsu || (body as Record<string, unknown>)?.orderNsu);
				const phoneNumber = normalizePhoneNumber((body as Record<string, unknown>)?.phone_number || (body as Record<string, unknown>)?.phoneNumber);
				const services = normalizeServices((body as Record<string, unknown>)?.services);
				const handle = String((body as Record<string, unknown>)?.handle || '').trim();

				if (!orderNsu) {
					return withJson(
						{
							success: false,
							message: 'order_nsu invalido',
						},
						400,
					);
				}

				if (!phoneNumber || phoneNumber.length < 8) {
					return withJson(
						{
							success: false,
							message: 'phone_number invalido',
						},
						400,
					);
				}

				if (services.length === 0) {
					return withJson(
						{
							success: false,
							message: 'services vazio',
						},
						400,
					);
				}

				await upsertInfinityPayOrderContext(env, {
					orderNsu,
					phoneNumber,
					services,
					handle,
				});

				const row = await getInfinityPayOrderRow(env, orderNsu);
				if (!row) {
					return withJson(
						{
							success: false,
							message: 'Falha ao recuperar pedido apos registro',
						},
						500,
					);
				}

				return withJson({
					success: true,
					message: 'Pedido InfinityPay registrado no backend.',
					order: toInfinityPayOrderResponse(row),
				});
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : 'Erro ao registrar pedido InfinityPay';
				return withJson(
					{
						success: false,
						message: errorMessage,
					},
					500,
				);
			}
		}

		if (request.method === 'GET' && url.pathname === INFINITY_PAY_ORDER_LOOKUP_PATH) {
			const orderNsu = normalizeId(url.searchParams.get('order_nsu'));
			if (!orderNsu) {
				return withJson(
					{
						success: false,
						message: 'order_nsu ausente ou invalido',
					},
					400,
				);
			}

			const row = await getInfinityPayOrderRow(env, orderNsu);
			if (!row) {
				return withJson(
					{
						success: false,
						message: 'Pedido InfinityPay nao encontrado',
					},
					404,
				);
			}

			return withJson({
				success: true,
				order: toInfinityPayOrderResponse(row),
			});
		}

		if (request.method === 'POST' && url.pathname === INFINITY_PAY_PAYMENT_CHECK_PATH) {
			const body = await request.json().catch(() => ({} as Record<string, unknown>));
			const handle = String((body as Record<string, unknown>)?.handle || '').trim();
			const orderNsu = normalizeId((body as Record<string, unknown>)?.order_nsu || (body as Record<string, unknown>)?.orderNsu);
			const transactionNsu = String((body as Record<string, unknown>)?.transaction_nsu || (body as Record<string, unknown>)?.transactionNsu || '').trim();
			const slug = String((body as Record<string, unknown>)?.slug || '').trim();

			if (!handle || !orderNsu || !transactionNsu || !slug) {
				return withJson(
					{
						success: false,
						paid: false,
						message: 'handle, order_nsu, transaction_nsu e slug sao obrigatorios',
					},
					400,
				);
			}

			try {
				const upstream = await fetch(INFINITY_PAY_PAYMENT_CHECK_URL, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						handle,
						order_nsu: orderNsu,
						transaction_nsu: transactionNsu,
						slug,
					}),
				});

				const upstreamText = await upstream.text().catch(() => '');
				let upstreamBody: Record<string, unknown> | null = null;
				try {
					upstreamBody = upstreamText ? (JSON.parse(upstreamText) as Record<string, unknown>) : null;
				} catch {
					upstreamBody = upstreamText ? ({ message: upstreamText.slice(0, 220) } as Record<string, unknown>) : null;
				}

				const status = String(upstreamBody?.status || '').toUpperCase();
				const apiSuccess = typeof upstreamBody?.success === 'boolean' ? Boolean(upstreamBody?.success) : upstream.ok;
				const paidFromFlag = typeof upstreamBody?.paid === 'boolean' ? Boolean(upstreamBody?.paid) : null;
				const paidFromStatus = ['PAID', 'APPROVED', 'CONFIRMED', 'CAPTURED'].includes(status);
				const paid = paidFromFlag ?? paidFromStatus;

				if (!upstream.ok || !apiSuccess) {
					const apiMessage = String(upstreamBody?.error || upstreamBody?.message || '').trim();
					await persistInfinityPayPaymentCheckResult(env, {
						orderNsu,
						handle,
						transactionNsu,
						slug,
						paid: false,
						status: status || 'FAILED',
						error: apiMessage || `Falha ao validar pagamento (HTTP ${upstream.status}).`,
					});
					return withJson(
						{
							success: false,
							paid: false,
							status,
							message: apiMessage || `Falha ao validar pagamento (HTTP ${upstream.status}).`,
							raw: upstreamBody,
						},
						upstream.ok ? 200 : upstream.status,
					);
				}

				await persistInfinityPayPaymentCheckResult(env, {
					orderNsu,
					handle,
					transactionNsu,
					slug,
					paid,
					status: status || (paid ? 'PAID' : 'PENDING'),
					error: null,
				});

				return withJson({
					success: true,
					paid,
					status,
					raw: upstreamBody,
				});
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : 'Falha de rede no backend de pagamento';
				await persistInfinityPayPaymentCheckResult(env, {
					orderNsu,
					handle,
					transactionNsu,
					slug,
					paid: false,
					status: 'ERROR',
					error: errorMessage,
				});
				return withJson(
					{
						success: false,
						paid: false,
						message: errorMessage,
					},
					502,
				);
			}
		}

		if (request.method === 'POST' && url.pathname === '/api/viki-tv-automation') {
			const body = await request.json().catch(() => ({}));
			const payloadInput = parsePayload(body);
			const validation = validatePayload(payloadInput);

			if (!validation.valid || !validation.normalized) {
				return withJson(
					{
						success: false,
						message: `Payload invalido: ${validation.errors.join(', ')}`,
						executionStatus: 'failed',
					},
					400,
				);
			}

			const requestId = normalizeId((body as Record<string, unknown>)?.requestId) || crypto.randomUUID();
			const steps = createInitialSteps();

			await insertQueuedStatus(env, requestId, steps);

			await env.VIKI_QUEUE.send({
				requestId,
				payload: validation.normalized,
			});

			return withJson(
				{
					success: true,
					requestId,
					status: 'queued',
					executionStatus: 'queued',
					message: 'Solicitacao recebida e enviada para fila.',
					steps,
				},
				202,
			);
		}

		if (request.method === 'POST' && url.pathname === '/api/viki-password-automation') {
			const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
			const payloadInput = (body.payload && typeof body.payload === 'object' ? body.payload : {}) as Record<string, unknown>;

			if (!payloadInput.credentialEmail || !payloadInput.newPassword) {
				return withJson({ success: false, message: 'Payload invalido: email ou senha nova vazios' }, 400);
			}

			const requestId = normalizeId((body as Record<string, unknown>)?.requestId) || crypto.randomUUID();
			
			const steps = [
				{ key: 'request', label: 'Solicitacao recebida', status: 'success' as StepStatus, updatedAt: nowIso() },
				{ key: 'dispatch', label: 'Navegador na nuvem iniciado', status: 'pending' as StepStatus },
				{ key: 'login', label: 'Login na Viki', status: 'pending' as StepStatus },
				{ key: 'openSettings', label: 'Abrir formulario de senha', status: 'pending' as StepStatus },
				{ key: 'changePassword', label: 'Trocar a Senha', status: 'pending' as StepStatus },
				{ key: 'logout', label: 'Sincronizar banco e concluir', status: 'pending' as StepStatus },
			];

			await insertQueuedStatus(env, requestId, steps);

			await env.VIKI_QUEUE.send({
				requestId,
				payload: { ...payloadInput, type: 'password' } as unknown as AutomationPayload,
			});

			return withJson({ success: true, requestId, status: 'queued', executionStatus: 'queued', message: 'Solicitacao encaminhada', steps }, 202);
		}

		if (request.method === 'POST' && url.pathname === '/api/iqiyi-tv-automation') {
			const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
			const payloadInput = (body.payload && typeof body.payload === 'object' ? body.payload : body) as Record<string, unknown>;
			const tvCode = String(payloadInput.tvCode || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
			const credentialEmail = String(payloadInput.credentialEmail || '').trim();
			const credentialPassword = String(payloadInput.credentialPassword || '');

			if (!/^[a-zA-Z0-9]{4,8}$/.test(tvCode) || !credentialEmail || !credentialPassword) {
				return withJson(
					{
						success: false,
						message: 'Payload IQIYI TV incompleto ou invalido',
						executionStatus: 'failed',
					},
					400,
				);
			}

			const requestId = normalizeId(body?.requestId) || crypto.randomUUID();
			const steps = createInitialIqiyiSteps();

			await insertQueuedStatus(env, requestId, steps);

			await env.VIKI_QUEUE.send({
				requestId,
				payload: {
					tvCode,
					credentialEmail,
					credentialPassword,
					type: 'iqiyi-tv',
				},
			});

			return withJson(
				{
					success: true,
					requestId,
					status: 'queued',
					executionStatus: 'queued',
					message: 'Solicitacao recebida e enviada para fila.',
					steps,
				},
				202,
			);
		}

		if (
			request.method === 'GET' &&
			(url.pathname === '/api/viki-tv-automation/status' ||
				url.pathname === '/api/viki-password-automation/status' ||
				url.pathname === '/api/iqiyi-tv-automation/status')
		) {
			const requestId = normalizeId(url.searchParams.get('requestId'));
			if (!requestId) {
				return withJson(
					{
						success: false,
						message: 'requestId ausente',
					},
					400,
				);
			}

			const row = await getStatusRow(env, requestId);

			if (!row) {
				return withJson(
					{
						success: false,
						requestId,
						status: 'failed',
						executionStatus: 'failed',
						message: 'requestId nao encontrado',
						steps: [],
					},
					404,
				);
			}

			return withJson(toStatusResponse(row));
		}

		return new Response('Nao encontrado', { status: 404 });
	},

	async queue(batch: MessageBatch<VikiQueueMessage>, env: Env): Promise<void> {
		await ensureSchema(env);

		for (const message of batch.messages) {
			const requestId = normalizeId(message.body?.requestId);
			const payload = message.body?.payload;

			if (!requestId || !payload) {
				message.ack();
				continue;
			}

			// Delay de segurança para o banco processar a inserção inicial do worker e evitar race conditions
			await sleep(2000);

			// Tenta recuperar o status atual para evitar resetar passos (Fix: FEITO -> AGUARDANDO)
			const existing = await getStatusRow(env, requestId);
			if (existing && (existing.state === 'success' || (existing.state === 'failed' && !message.retry))) {
				console.log(`[Queue] Task ${requestId} ja esta em estado final (${existing.state}). Pulando.`);
				message.ack();
				continue;
			}

			// Define os passos iniciais ou recupera os existentes
			let steps: AutomationStep[] = existing ? parseStoredSteps(existing.steps) : [];
			if (steps.length === 0) {
				if (payload.type === 'password') {
					steps = [
						{ key: 'request', label: 'Solicitacao recebida', status: 'success' as StepStatus, updatedAt: nowIso() },
						{ key: 'dispatch', label: 'Navegador na nuvem iniciado', status: 'pending' as StepStatus },
						{ key: 'login', label: 'Login na Viki', status: 'pending' as StepStatus },
						{ key: 'openSettings', label: 'Abrir formulario de senha', status: 'pending' as StepStatus },
						{ key: 'changePassword', label: 'Trocar a Senha', status: 'pending' as StepStatus },
						{ key: 'logout', label: 'Sincronizar banco e concluir', status: 'pending' as StepStatus },
					];
				} else if (payload.type === 'iqiyi-tv') {
					steps = createInitialIqiyiSteps();
				} else {
					steps = createInitialSteps();
				}
			}

			let state: ExecutionStatus = 'running';

			try {
				const setStep = async (key: string, status: StepStatus, details?: string) => {
					steps = updateStep(steps, key, status, details);
					await persistStatus(env, requestId, 'running', steps, null);
					// Delay entre passos para evitar atropelos na UI e no D1
					await sleep(1000);
				};

				// Garante que o ambiente está limpo antes de qualquer automação (Senha ou TV)
				if (payload.type === 'password') {
					const patchrightMotorUrl = resolvePatchrightMotorUrl(env);
					if (patchrightMotorUrl) {
						const remoteResult = await runPatchrightMotorAutomation(
							env,
							requestId,
							payload,
							steps,
							async (remoteState, remoteSteps, remoteMessage) => {
								steps = remoteSteps;
								await persistStatus(
									env,
									requestId,
									remoteState,
									steps,
									remoteState === 'failed' ? (remoteMessage || 'Falha no motor Patchright') : null,
								);
							},
							'password',
						);
						steps = remoteResult.steps;
						state = remoteResult.state;
						if (state === 'failed') {
							await persistStatus(env, requestId, state, steps, remoteResult.message || 'Falha no motor Patchright');
							message.ack();
							continue;
						}
					} else {
						await closeAllSessions(env);
						await runPasswordAutomation(env, payload, setStep);
						state = 'success';
					}
				} else if (payload.type === 'iqiyi-tv') {
					const patchrightMotorUrl = resolvePatchrightMotorUrl(env);
					if (!patchrightMotorUrl) {
						throw new Error('Motor Patchright nao configurado para automacao IQIYI TV.');
					}
					const remoteResult = await runPatchrightMotorAutomation(
						env,
						requestId,
						payload,
						steps,
						async (remoteState, remoteSteps, remoteMessage) => {
							steps = remoteSteps;
							await persistStatus(
								env,
								requestId,
								remoteState,
								steps,
								remoteState === 'failed' ? (remoteMessage || 'Falha no motor Patchright') : null,
							);
						},
						'iqiyi-tv',
					);
					steps = remoteResult.steps;
					state = remoteResult.state;
					if (state === 'failed') {
						await persistStatus(env, requestId, state, steps, remoteResult.message || 'Falha no motor Patchright');
						message.ack();
						continue;
					}
				} else {
					const patchrightMotorUrl = resolvePatchrightMotorUrl(env);
					if (patchrightMotorUrl) {
						const remoteResult = await runPatchrightMotorAutomation(
							env,
							requestId,
							payload,
							steps,
							async (remoteState, remoteSteps, remoteMessage) => {
								steps = remoteSteps;
								await persistStatus(
									env,
									requestId,
									remoteState,
									steps,
									remoteState === 'failed' ? (remoteMessage || 'Falha no motor Patchright') : null,
								);
							},
						);
						steps = remoteResult.steps;
						state = remoteResult.state;
						if (state === 'failed') {
							await persistStatus(env, requestId, state, steps, remoteResult.message || 'Falha no motor Patchright');
							message.ack();
							continue;
						}
					} else {
						await closeAllSessions(env);
						await runAutomation(env, payload, setStep);
						state = 'success';
					}
				}

				await persistStatus(env, requestId, state, steps, null);
			} catch (error) {
				const messageText = error instanceof Error ? error.message : 'Erro inesperado';
				const runningKey =
					steps.find((step) => step.status === 'running')?.key || steps.find((step) => step.status === 'pending')?.key || STEP.dispatch;
				steps = updateStep(steps, runningKey, 'failed', messageText);
				state = 'failed';
				await persistStatus(env, requestId, state, steps, messageText);
			} finally {
				message.ack();
			}
		}
	},
} satisfies ExportedHandler<Env, VikiQueueMessage>;
