import { Plugin, Panel, ResourceClass, HookContext, MediaHookContext, getLogger } from '@maxal_studio/kratosjs';
import { createLogEntity, type ILog } from './entities/Log';
import type { EntitySchema } from '@mikro-orm/core';
import { LoggerResource } from './LoggerResource';
import { Migration20250103000001CreateLogTable } from './migrations/sql/Migration20250103000001CreateLogTable';
import { Migration20261215000001AddLogIp } from './migrations/sql/Migration20261215000001AddLogIp';
import en from './lang/en';
import sq from './lang/sq';

/**
 * Field names whose values never reach the log table: passwords and hashes, tokens and
 * session ids, auth headers and cookies, 2FA codes and secrets, payment and identity numbers.
 * Matched without case, `-` or `_`: a part anywhere in the name, a name exactly.
 */
const SENSITIVE_PARTS = [
	'password',
	'passwd',
	'secret',
	'token',
	'apikey',
	'receipt',
	'privatekey',
	'authorization',
	'cookie',
	'credential',
	'sessionid',
	'totp',
	'otpcode',
	'verificationcode',
	'recoverycode',
	'backupcode',
	'cardnumber',
];
const SENSITIVE_NAMES = ['pass', 'hash', 'otp', 'pin', 'salt', 'cvv', 'cvc', 'ssn', 'iban', 'jwt'];

/** Secrets that end up inside error text: JWTs, bearer/basic credentials, URL passwords, key=value pairs. */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
	[/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[redacted]'],
	[/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]'],
	[/(\/\/[^/\s:@]+):[^@\s/]+@/g, '$1:[redacted]@'],
	[/\b(password|passwd|pwd|secret|token|api_?key|access_token|refresh_token)=([^&\s]+)/gi, '$1=[redacted]'],
	[/("(?:password|passwd|secret|token|apiKey|api_key)"\s*:\s*)"[^"]*"/gi, '$1"[redacted]"'],
];

/** `text` with the secrets error messages commonly carry replaced by '[redacted]'. */
export function scrubSecrets(text: string | undefined): string | undefined {
	if (typeof text !== 'string') return text;
	return SECRET_PATTERNS.reduce((out, [pattern, replacement]) => out.replace(pattern, replacement), text);
}

export function isSensitiveField(name: string): boolean {
	const key = name.toLowerCase().replace(/[-_]/g, '');
	return SENSITIVE_NAMES.includes(key) || SENSITIVE_PARTS.some(part => key.includes(part));
}

/**
 * A copy of `value` with sensitive fields replaced by '[redacted]', at any depth.
 * Logged records and inputs are readable by everyone who can open the Logs resource.
 */
export function redact(value: unknown, depth = 0): unknown {
	if (value === null || typeof value !== 'object' || depth > 8) return value;
	if (value instanceof Date) return value;
	if (Array.isArray(value)) return value.map(item => redact(item, depth + 1));
	const source = typeof (value as any).toJSON === 'function' ? (value as any).toJSON() : value;
	if (source === null || typeof source !== 'object') return source;
	const out: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(source)) {
		out[key] = isSensitiveField(key) ? '[redacted]' : redact(item, depth + 1);
	}
	return out;
}

/** Operations the plugin can log. */
export type LoggedOperation =
	| 'create'
	| 'update'
	| 'delete'
	| 'action'
	| 'error'
	| 'media'
	| 'list'
	| 'listRelated'
	| 'findById';

export interface LoggingPluginOptions {
	/**
	 * What to log. Default: writes (`create`, `update`, `delete`, `action`), `error` and
	 * `media`. Reads (`list`, `listRelated`, `findById`) add one row per request; opt in only
	 * when you need an access trail.
	 */
	operations?: LoggedOperation[];
	/**
	 * Store record values: created/listed records, the from/to of updated fields, action form
	 * data and results, and the input of failed operations (sensitive fields still
	 * `[redacted]`). Default `false`: ids, changed field names and the action name only,
	 * because everyone who can open the Logs can read them.
	 */
	logRecordData?: boolean;
}

const DEFAULT_OPERATIONS: LoggedOperation[] = ['create', 'update', 'delete', 'action', 'error', 'media'];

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

	constructor(options: LoggingPluginOptions = {}) {
		super();
		this.operations = new Set(options.operations ?? DEFAULT_OPERATIONS);
		this.logRecordData = options.logRecordData === true;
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
			panel.registerMigrations([Migration20250103000001CreateLogTable, Migration20261215000001AddLogIp]);
		}

		LoggerResource.entity = Log;
		panel.registerResource(LoggerResource);

		for (const [_slug, registered] of panel.getResources()) {
			const ResourceClass = registered.resourceClass;
			if (ResourceClass === LoggerResource) continue;
			panel.registerResourceHooks(ResourceClass, this.createLoggingHooks(ResourceClass));
		}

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

	private createLoggingHooks(ResourceClass: ResourceClass) {
		const resourceSlug = ResourceClass.getSlug();
		const hooks: Record<string, Array<(ctx: HookContext) => Promise<void>>> = {};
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
			ip: ctx.ip,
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
				data.params = redact(ctx.input.params);
			} else {
				data.ids = ids;
			}
			if (operation === 'update' && ctx.output.changes) {
				data.fields = Object.keys(ctx.output.changes);
				if (this.logRecordData) data.changes = redact(ctx.output.changes);
			} else if (this.logRecordData && operation !== 'delete') {
				data.records = redact(ctx.output.records);
			}
			await this.write({ ...row, operation, data });
		} catch (error) {
			getLogger().error('[LoggingPlugin] Failed to log operation', { error });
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
						? { formData: redact(ctx.action?.formData), result: redact(ctx.output.action) }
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
			await this.write({
				...row,
				operation: ctx.operation,
				error: {
					name: ctx.error?.name || 'Error',
					message: scrubSecrets(ctx.error?.message) || 'Unknown error',
					stack: scrubSecrets(ctx.error?.stack),
				},
				input: this.logRecordData ? redact(ctx.input) : { ids },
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
				error: {
					name: ctx.error?.name || 'Error',
					message: scrubSecrets(ctx.error?.message) || 'Unknown error',
					stack: scrubSecrets(ctx.error?.stack),
				},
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
