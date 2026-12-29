import crypto from 'crypto';
import {
	Plugin,
	Panel,
	ResourceClass,
	HookContext,
	MediaHookContext,
	getLogger,
	getRequestContext,
} from '@maxal_studio/kratosjs';
import { createLogEntity, type ILog } from './entities/Log';
import type { EntityManager, EntitySchema } from '@mikro-orm/core';
import { LoggerResource } from './LoggerResource';
import { migrations } from './schema';
import en from './lang/en';
import sq from './lang/sq';

/**
 * Field names whose values never reach the log table: passwords and hashes, tokens and
 * session ids, keys, auth headers and cookies, 2FA codes and secrets, payment and identity
 * numbers. Matched without case, `-` or `_`: a part anywhere in the name, a name exactly,
 * or a name ending with one of the suffixes (`cardCvv`, `bankIban`, `loginPin`).
 */
const SENSITIVE_PARTS = [
	'password',
	'passwd',
	'passphrase',
	'passcode',
	'secret',
	'token',
	'apikey',
	'accesskey',
	'signingkey',
	'encryptionkey',
	'masterkey',
	'receipt',
	'privatekey',
	'authorization',
	'cookie',
	'credential',
	'sessionid',
	'totp',
	'otpcode',
	'pincode',
	'mfacode',
	'authcode',
	'securitycode',
	'verificationcode',
	'recoverycode',
	'backupcode',
	'cardnumber',
	'accountnumber',
];
const SENSITIVE_NAMES = ['pass', 'hash', 'salt'];
const SENSITIVE_SUFFIXES = ['otp', 'pin', 'cvv', 'cvc', 'ssn', 'iban', 'jwt'];

/** Nesting `redact` walks; anything deeper is stored as '[truncated]', never as is. */
const MAX_REDACT_DEPTH = 8;

/** Secrets that end up inside error text: JWTs, bearer/basic credentials, URL passwords, key=value pairs. */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
	[/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[redacted]'],
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]'],
	[/(\/\/[^/\s:@]+):[^@\s/]+@/g, '$1:[redacted]@'],
	// KratosJs 5 personal access tokens (`kjs_<id>_<secret>`)
	[/\bkjs_[A-Za-z0-9_]+/g, 'kjs_[redacted]'],
	// Names that are or end in a secret word (`client_secret`, `id_token`, `accessToken`, `userPassword`)
	[/\b([A-Za-z0-9_]*(?:password|passwd|pwd|secret|token|api_?key)|code|payload)=([^&\s]+)/gi, '$1=[redacted]'],
	[
		/("(?:[A-Za-z0-9_]*(?:password|passwd|secret|token|apiKey|api_key)|code|payload)"\s*:\s*)("[^"]*"|\{[^}]*\}|\[[^\]]*\]|[^,}\s]+)/gi,
		'$1"[redacted]"',
	],
	// Unique-constraint errors quote the duplicate value (an API key, an email):
	// MongoDB `dup key: { apiKey: "…" }`, MySQL `Duplicate entry '…' for key`, PostgreSQL `Key (col)=(…)`
	[/(dup key: )\{.*\}/g, '$1{ [redacted] }'],
	[/(Duplicate entry )'.*?'( for key)/g, "$1'[redacted]'$2"],
	[/(Key \([^)]*\)=)\(.*?\)( already exists)/g, '$1([redacted])$2'],
];

/** `text` with the secrets error messages commonly carry replaced by '[redacted]'. */
export function scrubSecrets(text: string | undefined): string | undefined {
	if (typeof text !== 'string') return text;
	return SECRET_PATTERNS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

export function isSensitiveField(name: string): boolean {
	const key = name.toLowerCase().replace(/[-_]/g, '');
	return (
		SENSITIVE_NAMES.includes(key) ||
		SENSITIVE_SUFFIXES.some(suffix => key.endsWith(suffix)) ||
		SENSITIVE_PARTS.some(part => key.includes(part))
	);
}

/**
 * A copy of `value` with sensitive fields replaced by '[redacted]'. Objects nested deeper
 * than 8 levels are stored as '[truncated]': never unchecked. Logged records and inputs are
 * readable by everyone who can open the Logs resource.
 */
export function redact(value: unknown, depth = 0): unknown {
	if (value === null || typeof value !== 'object') return value;
	if (value instanceof Date) return value;
	if (depth > MAX_REDACT_DEPTH) return '[truncated]';
	if (Array.isArray(value)) return value.map(item => redact(item, depth + 1));
	const source = typeof (value as any).toJSON === 'function' ? (value as any).toJSON() : value;
	if (source === null || typeof source !== 'object') return source;
	const out: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(source)) {
		out[key] = isSensitiveField(key) ? '[redacted]' : redact(item, depth + 1);
	}
	return out;
}

/** Longest value the `ip` column holds (`varchar(64)`). */
const IP_MAX_LENGTH = 64;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
/** IPv6 in any notation (`::1`, `::ffff:192.0.2.1`), with an optional zone (`%eth0`). */
const IPV6 = /^(?=.*:.*:)[0-9a-f:.]{2,45}(?:%[\w.-]+)?$/i;

/**
 * The client IP when it is one and fits the column, else undefined. The address may come
 * from a client-controlled header (`trustProxy`): an over-long value would fail the insert
 * and lose the whole row.
 */
function storableIp(ip: unknown): string | undefined {
	return typeof ip === 'string' && ip.length <= IP_MAX_LENGTH && (IPV4.test(ip) || IPV6.test(ip)) ? ip : undefined;
}

/** Operations the plugin can log. */
export type LoggedOperation =
	| 'create'
	| 'update'
	| 'delete'
	| 'action'
	| 'reveal'
	| 'error'
	| 'media'
	| 'auth'
	| 'list'
	| 'listRelated'
	| 'findById';

/**
 * The auth events logged by default (`'auth'` operation; rows `resource: 'auth'`,
 * `operation: 'auth.<event>'`): core's, and the 2FA plugin's when it is installed.
 */
export const AUTH_EVENTS = [
	'signed_in',
	'sign_in_failed',
	'signed_out',
	'challenge_passed',
	'challenge_failed',
	'session_revoked',
	'token_created',
	'token_revoked',
	'identity_linked',
	'identity_unlinked',
	'fresh_auth_passed',
	'fresh_auth_failed',
	'password_reset_requested',
	'password_reset_failed',
	'password_reset_completed',
	'email_change_requested',
	'email_changed',
	// auth({ oauthServer }), KratosJs 5.4
	'oauth_authorized',
	'oauth_denied',
	'oauth_grant_revoked',
	// @maxal_studio/kratosjs-plugin-2fa
	'two_factor_setup_started',
	'two_factor_enabled',
	'two_factor_disabled',
	'two_factor_recovery_regenerated',
	'two_factor_recovery_code_used',
	'two_factor_reset',
	'two_factor_failed',
] as const;

/** What an error row keeps of the error. */
export interface LoggedError {
	name?: string;
	code?: string;
	status?: number;
	message?: string;
	stack?: string;
}

/** What `redactError` gets besides the error. */
export interface RedactErrorContext {
	/** The resource slug (`'media'` for a media error without one). */
	resource: string;
	/** The operation that failed (`create`, `action`, `media.upload`, …). */
	operation: string;
	/** The user, when known. */
	userId?: string;
}

export interface LoggingPluginOptions {
	/**
	 * What to log. Default: writes (`create`, `update`, `delete`, `action`), `error` and
	 * `media`. Reads (`list`, `listRelated`, `findById`) add one row per request; opt in only
	 * when you need an access trail. `reveal` (KratosJs 5.4 masked fields) writes who looked at
	 * which field of which record **before** the value is shown: when the row cannot be written,
	 * the value is not shown. What the reveal's form asked for (KratosJs 5.5) is in the row's
	 * `data.formData`, also without `logRecordData`; sensitive names are redacted.
	 */
	operations?: LoggedOperation[];
	/**
	 * Store record values: created/listed records, the from/to of updated fields, action form
	 * data and results, and the input of failed operations (sensitive fields still
	 * `[redacted]`). Default `false`: ids, changed field names and the action name only,
	 * because everyone who can open the Logs can read them.
	 */
	logRecordData?: boolean;
	/**
	 * Delete rows older than this many days: once at start and every 24 hours (an in-process
	 * timer), in batches. Default: keep everything. Rows hold IP addresses (personal data):
	 * set it to what your privacy policy says.
	 */
	retentionDays?: number;
	/**
	 * More redaction. `fields`: names whose values are always stored as `'[redacted]'`
	 * (records, changes, action form data, error input), besides the built-in sensitive
	 * names. `params` (default true): a list's search text and filter values are stored as
	 * `'[redacted]'` (the filter names are kept); false stores them as typed.
	 */
	redact?: { fields?: string[]; params?: boolean };
	/**
	 * Names whose values are stored as a keyed hash (`hmac:<16 hex>`, HMAC-SHA256 with a key
	 * derived from the auth secret): equal values give equal hashes, so rows can be matched
	 * without the value. Needs `panel.auth({ secret })`; without it they are redacted.
	 */
	hashFields?: string[];
	/**
	 * What an error row keeps: `'full'` (default): name, code, status, message and stack
	 * (through `scrubSecrets`); `'code-only'`: name, code and status.
	 */
	logErrors?: 'full' | 'code-only';
	/**
	 * Decide what an error row keeps (after `logErrors`): return the fields to store, or
	 * null to store no error details. Values still go through `scrubSecrets`.
	 */
	redactError?: (error: any, context: RedactErrorContext) => LoggedError | null;
	/** The auth events to log when `'auth'` is on. Default: {@link AUTH_EVENTS}. */
	authEvents?: string[];
}

/** What the plugin reads of core's `RevealEvent` (KratosJs 5.4). */
interface RevealedField {
	field: string;
	recordId: unknown;
	/** What the reveal asked for first (KratosJs 5.5). */
	formData?: Record<string, unknown>;
	user?: { id?: unknown };
	ip?: string;
}

const DEFAULT_OPERATIONS: LoggedOperation[] = ['create', 'update', 'delete', 'action', 'error', 'media', 'auth'];

/** Rows a prune deletes per statement. */
const PRUNE_BATCH = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Largest JSON a row's `data` or `input` keeps; a bigger value is stored as '[truncated]'. */
const MAX_VALUE_BYTES = 64 * 1024;

const normalizeName = (name: string) => name.toLowerCase().replace(/[-_]/g, '');

/** The list params that say nothing about the person searching (page, sort, which fields). */
const PLAIN_PARAMS = new Set(['page', 'perPage', 'sort', 'sortDirection', 'searchFields', 'searchModes', 'skipCount']);

/**
 * Logging Plugin — records resource operations to the database.
 * Driver-agnostic: builds the Log entity for the active driver and only
 * registers SQL migrations on SQL drivers (MongoDB creates collections lazily).
 */
export class LoggingPlugin extends Plugin {
	private logEntity!: EntitySchema<ILog>;
	private panel!: Panel;
	private readonly operations: Set<LoggedOperation>;
	private readonly logRecordData: boolean;
	private readonly options: LoggingPluginOptions;
	private readonly redactNames: Set<string>;
	private readonly hashNames: Set<string>;
	private readonly hooked = new Set<ResourceClass>();
	private timer?: ReturnType<typeof setInterval>;
	private unsubscribe: Array<() => void> = [];
	private hashKey?: Buffer | null;
	private maskedNames?: Set<string>;

	constructor(options: LoggingPluginOptions = {}) {
		super();
		this.options = options;
		this.operations = new Set(options.operations ?? DEFAULT_OPERATIONS);
		this.logRecordData = options.logRecordData === true;
		this.redactNames = new Set((options.redact?.fields ?? []).map(normalizeName));
		this.hashNames = new Set((options.hashFields ?? []).map(normalizeName));
		const days = options.retentionDays;
		if (days !== undefined && !(typeof days === 'number' && days > 0 && Number.isFinite(days))) {
			throw new Error('[LoggingPlugin] retentionDays must be a positive number of days.');
		}
		if (options.logErrors !== undefined && options.logErrors !== 'full' && options.logErrors !== 'code-only') {
			throw new Error("[LoggingPlugin] logErrors must be 'full' or 'code-only'.");
		}
	}

	getName(): string {
		return 'logging';
	}

	async register(panel: Panel): Promise<void> {
		this.panel = panel;
		const driver = panel.getDriverKind();
		const Log = createLogEntity(driver);
		this.logEntity = Log;

		panel.registerTranslations('logging', { en, sq });

		panel.registerEntities([Log]);
		if (driver === 'sql') {
			panel.registerMigrations([...migrations]);
		}

		LoggerResource.entity = Log;
		panel.registerResource(LoggerResource);

		this.hooked.clear();
		this.hookResources(panel);

		if (this.operations.has('auth')) this.subscribeAuthEvents(panel);

		// Media uploads/deletes don't flow through resource CRUD, so log them via
		// the panel's media lifecycle hooks.
		if (this.operations.has('media')) {
			panel.registerMediaHooks({
				afterMediaUpload: [async (ctx: MediaHookContext) => this.logMedia(ctx, 'upload')],
				afterMediaDelete: [async (ctx: MediaHookContext) => this.logMedia(ctx, 'delete')],
				onMediaError: [async (ctx: MediaHookContext) => this.logMediaError(ctx)],
			});
		}
	}

	/**
	 * After every plugin registered and the ORM is up: hook the resources plugins listed after
	 * this one registered, prune old rows and start the daily prune.
	 */
	async boot(_em: EntityManager, panel: Panel = this.panel): Promise<void> {
		this.panel ??= panel;
		this.maskedNames = undefined;
		if (this.logEntity) this.hookResources(this.panel);
		if (this.options.retentionDays !== undefined) {
			this.stop();
			const run = () =>
				this.prune().catch(error => getLogger().error('[LoggingPlugin] Failed to prune old log rows', { error }));
			void run();
			this.timer = setInterval(run, DAY_MS);
			this.timer.unref?.();
		}
	}

	/** Stop the daily prune (tests, a panel that stops for good). */
	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/**
	 * Delete rows older than `retentionDays` (or `olderThan`), `batchSize` at a time.
	 * Returns how many were deleted.
	 */
	async prune(options: { olderThan?: Date; batchSize?: number } = {}): Promise<number> {
		const days = this.options.retentionDays;
		const before = options.olderThan ?? (days !== undefined ? new Date(Date.now() - days * DAY_MS) : undefined);
		if (!before) return 0;
		const batchSize = Math.max(1, Math.floor(options.batchSize ?? PRUNE_BATCH));
		let removed = 0;
		for (;;) {
			const em = this.panel.getEm().fork();
			const rows = (await em.find(this.logEntity, { timestamp: { $lt: before } } as any, {
				fields: ['id'] as any,
				limit: batchSize,
				orderBy: { timestamp: 'asc' } as any,
			})) as ILog[];
			if (rows.length === 0) break;
			const deleted = await em.nativeDelete(this.logEntity, { id: { $in: rows.map(row => row.id) } } as any);
			removed += deleted;
			// Nothing deleted (another instance got there first, or the ids don't match): the same
			// rows would come back forever
			if (deleted === 0 || rows.length < batchSize) break;
		}
		return removed;
	}

	/** Hook every registered resource not hooked yet (each once). */
	private hookResources(panel: Panel): void {
		for (const [_slug, registered] of panel.getResources()) {
			const ResourceClass = registered.resourceClass;
			if (ResourceClass === LoggerResource || this.hooked.has(ResourceClass)) continue;
			this.hooked.add(ResourceClass);
			panel.registerResourceHooks(ResourceClass, this.createLoggingHooks(ResourceClass));
		}
	}

	/** Log core's auth events (and the 2FA plugin's): ids only, never secrets (Gamnoid #11). */
	private subscribeAuthEvents(panel: Panel): void {
		for (const off of this.unsubscribe) off();
		this.unsubscribe = [];
		const auth = panel.getAuthService?.();
		if (!auth) return;
		for (const name of this.options.authEvents ?? AUTH_EVENTS) {
			this.unsubscribe.push(auth.on(name as any, (event: any) => this.logAuthEvent(name, event)));
		}
	}

	/**
	 * One row per auth event: `userId` is who acted (`actorId`, else the user), `recordId`
	 * the user it is about. A refused sign-in for an unknown user carries a keyed hash of the
	 * address typed (`identifier`), never the address.
	 */
	private async logAuthEvent(name: string, event: Record<string, unknown>): Promise<void> {
		try {
			const { ip, userId, actorId, tokenId, ...rest } = (event ?? {}) as Record<string, any>;
			const subject = userId !== undefined && userId !== null ? String(userId) : undefined;
			const actor = actorId !== undefined && actorId !== null ? String(actorId) : subject;
			// A token's id is its public part (the secret is never in an event): kept as is
			// Counts of tokens (`tokens`, `tokensRevoked`) are kept, though their names say "token":
			// a number is never a token. Any other sensitive name stays redacted (a numeric PIN).
			const counts = Object.fromEntries(
				Object.entries(rest).filter(([key, value]) => typeof value === 'number' && /tokens/i.test(key)),
			);
			const data: Record<string, unknown> = {
				...(this.redactValue(rest) as Record<string, unknown>),
				...counts,
				...(tokenId !== undefined && tokenId !== null ? { tokenId: String(tokenId) } : {}),
			};
			if (subject !== undefined && actor !== subject) {
				data.subjectId = subject;
				data.actorId = actor;
			}
			if (name === 'sign_in_failed') {
				const identifier = this.identifierHash();
				if (identifier) data.identifier = identifier;
			}
			await this.write({
				resource: 'auth',
				operation: `auth.${name}`,
				recordId: subject ?? (tokenId !== undefined && tokenId !== null ? String(tokenId) : undefined),
				userId: actor,
				ip: storableIp(ip),
				data: this.capped(data),
			});
		} catch (error) {
			getLogger().error('[LoggingPlugin] Failed to log auth event', { error });
		}
	}

	/** A keyed hash of the address the request signed in with (the request's own body). */
	private identifierHash(): string | undefined {
		const body = (getRequestContext()?.request?.body ?? {}) as Record<string, unknown>;
		const value = [body.email, body.username, body.identifier].find(v => typeof v === 'string' && v !== '');
		if (typeof value !== 'string') return undefined;
		const key = this.keyFor('logging:identifier');
		if (!key) return undefined;
		return crypto.createHmac('sha256', key).update(value.trim().toLowerCase()).digest('hex').slice(0, 32);
	}

	/** A key derived from the auth secret, or null without one. */
	private keyFor(purpose: string): Buffer | null {
		try {
			return this.panel.deriveKey(purpose);
		} catch {
			return null;
		}
	}

	/** `hmac:<16 hex>` of a value (hashFields). */
	private hashValue(value: unknown): string {
		if (this.hashKey === undefined) this.hashKey = this.keyFor('logging:hash-fields');
		if (!this.hashKey) return '[redacted]';
		const text = typeof value === 'string' ? value.trim().toLowerCase() : JSON.stringify(value);
		return `hmac:${crypto.createHmac('sha256', this.hashKey).update(text).digest('hex').slice(0, 16)}`;
	}

	/**
	 * The masked fields of the panel's resources (KratosJs 5.4 `static maskedFields`), by the names
	 * records carry them under: what the panel hides is not in the log either.
	 */
	private maskedFieldNames(): Set<string> {
		if (this.maskedNames) return this.maskedNames;
		const names = new Set<string>();
		// Not in KratosJs before 5.4
		const masking = (this.panel as { masking?: { rowNamesOf?(registered: unknown): Iterable<string> } }).masking;
		if (typeof masking?.rowNamesOf === 'function') {
			for (const registered of this.panel.getResources().values()) {
				for (const name of masking.rowNamesOf(registered)) names.add(normalizeName(name));
			}
		}
		return (this.maskedNames = names);
	}

	/** `redact()` plus the app's `redact.fields` and `hashFields`, and the panel's masked fields. */
	private redactValue(value: unknown, depth = 0): unknown {
		if (value === null || typeof value !== 'object') return value;
		if (value instanceof Date) return value;
		if (depth > MAX_REDACT_DEPTH) return '[truncated]';
		if (Array.isArray(value)) return value.map(item => this.redactValue(item, depth + 1));
		const source = typeof (value as any).toJSON === 'function' ? (value as any).toJSON() : value;
		if (source === null || typeof source !== 'object') return source;
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(source)) {
			const name = normalizeName(key);
			if (isSensitiveField(key) || this.redactNames.has(name)) out[key] = '[redacted]';
			else if (this.hashNames.has(name)) out[key] = item === null || item === undefined ? item : this.hashField(item);
			else if (this.maskedFieldNames().has(name)) out[key] = '[redacted]';
			else out[key] = this.redactValue(item, depth + 1);
		}
		return out;
	}

	/** A hashed field: an update's `{ from, to }` hashes both values. */
	private hashField(value: unknown): unknown {
		if (value && typeof value === 'object' && !Array.isArray(value) && ('from' in value || 'to' in value)) {
			const change = value as { from?: unknown; to?: unknown };
			return {
				from: change.from === null || change.from === undefined ? change.from : this.hashValue(change.from),
				to: change.to === null || change.to === undefined ? change.to : this.hashValue(change.to),
			};
		}
		return this.hashValue(value);
	}

	/** A list's params: search text and filter values out unless `redact.params: false`. */
	private listParams(params: unknown): unknown {
		if (!params || typeof params !== 'object') return params;
		if (this.options.redact?.params === false) return this.redactValue(params);
		const out: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(params as Record<string, unknown>)) {
			if (key === 'scope' || value === undefined) continue;
			if (PLAIN_PARAMS.has(key)) out[key] = value;
			else if ((key === 'filters' || key === 'queryBuilders') && value && typeof value === 'object') {
				out[key] = Object.fromEntries(Object.keys(value).map(name => [name, '[redacted]']));
			} else if (key === 'search') out[key] = value === '' ? value : '[redacted]';
		}
		return out;
	}

	/** A value too big for a log row is stored as '[truncated]'. */
	private capped<T>(value: T): T | string {
		try {
			return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8') > MAX_VALUE_BYTES ? '[truncated]' : value;
		} catch {
			return '[truncated]';
		}
	}

	/**
	 * An action's result as stored with `logRecordData`: a file to download keeps its name,
	 * type and size, never its body.
	 */
	private actionResult(result: any): unknown {
		if (!result || typeof result !== 'object') return this.redactValue(result);
		const { download, ...rest } = result;
		const out = this.redactValue(rest) as Record<string, unknown>;
		if (download && typeof download === 'object') {
			const body = (download as any).body;
			const bytes =
				typeof body === 'string'
					? Buffer.byteLength(body, 'utf8')
					: body && typeof body.length === 'number'
						? body.length
						: body && typeof body.byteLength === 'number'
							? body.byteLength
							: undefined;
			out.download = {
				...(typeof download.filename === 'string' ? { filename: download.filename } : {}),
				...(typeof download.contentType === 'string' ? { contentType: download.contentType } : {}),
				...(bytes !== undefined ? { bytes } : {}),
			};
		}
		return out;
	}

	/** What an error row keeps (logErrors, then redactError, then scrubSecrets). */
	private errorDetails(error: any, context: RedactErrorContext): LoggedError | null {
		const base: LoggedError = {
			name: error?.name || 'Error',
			...(typeof error?.code === 'string' || typeof error?.code === 'number' ? { code: String(error.code) } : {}),
			...(typeof error?.status === 'number'
				? { status: error.status }
				: typeof error?.statusCode === 'number'
					? { status: error.statusCode }
					: {}),
		};
		let details: LoggedError | null =
			this.options.logErrors === 'code-only'
				? base
				: { ...base, message: scrubSecrets(error?.message) || 'Unknown error', stack: scrubSecrets(error?.stack) };
		if (this.options.redactError) {
			try {
				details = this.options.redactError(error, context);
			} catch (failure) {
				getLogger().error('[LoggingPlugin] redactError failed: storing the code only', { error: failure });
				details = base;
			}
		}
		if (!details) return null;
		const out: LoggedError = {};
		for (const [key, value] of Object.entries(details)) {
			if (value === undefined) continue;
			(out as any)[key] = typeof value === 'string' ? scrubSecrets(value) : value;
		}
		return out;
	}

	private createLoggingHooks(ResourceClass: ResourceClass) {
		const resourceSlug = ResourceClass.getSlug();
		const hooks: Record<string, Array<(ctx: any) => Promise<void>>> = {};
		const on = (operation: LoggedOperation, hook: string, fn: (ctx: HookContext) => Promise<void>) => {
			if (this.operations.has(operation)) hooks[hook] = [fn];
		};
		on('create', 'afterCreate', ctx => this.logOperation(ctx, resourceSlug, 'create'));
		on('update', 'afterUpdate', ctx => this.logOperation(ctx, resourceSlug, 'update'));
		on('delete', 'afterDelete', ctx => this.logOperation(ctx, resourceSlug, 'delete'));
		on('list', 'afterList', ctx => this.logOperation(ctx, resourceSlug, 'list'));
		on('listRelated', 'afterListRelated', ctx => this.logOperation(ctx, resourceSlug, 'listRelated'));
		on('findById', 'afterFindById', ctx => this.logOperation(ctx, resourceSlug, 'findById'));
		on('action', 'afterAction', ctx => this.logAction(ctx, resourceSlug));
		on('error', 'onError', ctx => this.logError(ctx, resourceSlug));
		// KratosJs before 5.4 has no masked fields and never calls it
		if (this.operations.has('reveal')) hooks.onReveal = [event => this.logReveal(event, resourceSlug)];
		return hooks;
	}

	/**
	 * Write one row through its own fork: flushing the request's EntityManager would also
	 * flush whatever the request left pending.
	 */
	private async write(row: Partial<ILog>): Promise<void> {
		const em = this.panel.getEm().fork();
		em.create(this.logEntity, { timestamp: new Date(), ...row } as any);
		await em.flush();
	}

	private recordIds(ctx: HookContext): string[] {
		if (ctx.input.ids?.length) return ctx.input.ids.map(id => String(id));
		return (ctx.output.records ?? [])
			.map((record: any) => record?.id ?? record?._id)
			.filter((id: unknown) => id !== undefined && id !== null)
			.map((id: unknown) => String(id));
	}

	private common(ctx: HookContext, resourceSlug: string) {
		const ids = this.recordIds(ctx);
		return {
			resource: resourceSlug,
			recordId: ids[0],
			userId: ctx.user?.id !== undefined && ctx.user?.id !== null ? String(ctx.user.id) : undefined,
			ip: storableIp(ctx.ip),
			ids,
		};
	}

	private async logOperation(
		ctx: HookContext,
		resourceSlug: string,
		operation: 'create' | 'update' | 'delete' | 'list' | 'listRelated' | 'findById',
	): Promise<void> {
		try {
			const { ids, ...row } = this.common(ctx, resourceSlug);
			const data: Record<string, unknown> = {};
			if (operation === 'list' || operation === 'listRelated') {
				data.count = ctx.output.records?.length ?? 0;
				data.params = this.listParams(ctx.input.params);
			} else {
				data.ids = ids;
			}
			if (operation === 'update' && ctx.output.changes) {
				data.fields = Object.keys(ctx.output.changes);
				if (this.logRecordData) data.changes = this.capped(this.redactValue(ctx.output.changes));
			} else if (this.logRecordData && operation !== 'delete') {
				data.records = this.capped(this.redactValue(ctx.output.records));
			}
			await this.write({ ...row, operation, data });
		} catch (error) {
			getLogger().error('[LoggingPlugin] Failed to log operation', { error });
		}
	}

	/**
	 * Who looked at the value behind a mask. Unlike every other row a failure is **not** swallowed:
	 * KratosJs shows the value only after this finished. The value itself is never stored.
	 */
	private async logReveal(event: RevealedField, resourceSlug: string): Promise<void> {
		const { user, field, recordId, formData } = event;
		try {
			await this.write({
				resource: resourceSlug,
				operation: 'reveal',
				recordId: String(recordId),
				userId: user?.id !== undefined && user?.id !== null ? String(user.id) : undefined,
				ip: storableIp(event.ip),
				data: {
					field,
					ids: [String(recordId)],
					// Also without logRecordData: the form asks for it to have it in this row
					...(formData && Object.keys(formData).length > 0
						? { formData: this.capped(this.redactValue(formData)) }
						: {}),
				},
			});
		} catch (error) {
			getLogger().error('[LoggingPlugin] Failed to log a reveal: the value is not shown', { error });
			throw error;
		}
	}

	private async logAction(ctx: HookContext, resourceSlug: string): Promise<void> {
		try {
			const { ids, ...row } = this.common(ctx, resourceSlug);
			await this.write({
				...row,
				operation: 'action',
				data: {
					action: ctx.action?.name,
					ids,
					...(this.logRecordData
						? {
								formData: this.capped(this.redactValue(ctx.action?.formData)),
								result: this.capped(this.actionResult(ctx.output.action)),
							}
						: {}),
				},
			});
		} catch (error) {
			getLogger().error('[LoggingPlugin] Failed to log action', { error });
		}
	}

	private async logError(ctx: HookContext, resourceSlug: string): Promise<void> {
		try {
			const { ids, ...row } = this.common(ctx, resourceSlug);
			// One operation for every failure (the Error tab); the failed one is in data
			await this.write({
				...row,
				operation: 'error',
				data: { operation: ctx.operation, ...(ctx.action?.name ? { action: ctx.action.name } : {}) },
				error: this.errorDetails(ctx.error, { resource: resourceSlug, operation: ctx.operation, userId: row.userId }),
				input: this.logRecordData ? this.capped(this.redactValue(ctx.input)) : { ids },
			});
		} catch (error) {
			getLogger().error('[LoggingPlugin] Failed to log error', { error });
		}
	}

	private async logMedia(ctx: MediaHookContext, operation: 'upload' | 'delete'): Promise<void> {
		try {
			await this.write({
				resource: ctx.resourceSlug ?? 'media',
				operation: `media.${operation}`,
				recordId: ctx.result?.key ?? ctx.key,
				userId: ctx.user?.id !== undefined && ctx.user?.id !== null ? String(ctx.user.id) : undefined,
				data: {
					filename: ctx.filename,
					path: ctx.path,
					contentType: ctx.contentType,
					bucket: ctx.result?.bucket ?? ctx.bucket,
					key: ctx.result?.key ?? ctx.key,
					url: ctx.result?.url,
					fieldName: ctx.fieldName,
				},
			});
		} catch (error) {
			getLogger().error('[LoggingPlugin] Failed to log media', { error });
		}
	}

	private async logMediaError(ctx: MediaHookContext): Promise<void> {
		try {
			await this.write({
				resource: ctx.resourceSlug ?? 'media',
				operation: 'media.error',
				recordId: ctx.result?.key ?? ctx.key,
				userId: ctx.user?.id !== undefined && ctx.user?.id !== null ? String(ctx.user.id) : undefined,
				error: this.errorDetails(ctx.error, {
					resource: ctx.resourceSlug ?? 'media',
					operation: `media.${ctx.operation}`,
					userId: ctx.user?.id !== undefined && ctx.user?.id !== null ? String(ctx.user.id) : undefined,
				}),
				data: {
					operation: ctx.operation,
					filename: ctx.filename,
					key: ctx.key,
					fieldName: ctx.fieldName,
				},
			});
		} catch (error) {
			getLogger().error('[LoggingPlugin] Failed to log media error', { error });
		}
	}
}
