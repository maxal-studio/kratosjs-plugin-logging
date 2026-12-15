import { beforeEach, describe, expect, it } from 'vitest';
import { Panel, consoleLogger, type KratosLogger } from '@maxal_studio/kratosjs';
import { LoggingPlugin, redact, isSensitiveField, scrubSecrets } from './LoggingPlugin';

class Post {}
let logged: any[];
let mediaHooks: any;
let resourceHooks: Map<unknown, any>;

const em = {
	create: (_entity: unknown, data: any) => logged.push(data),
	flush: async () => {},
	fork: () => em,
};

function fakePanel() {
	resourceHooks = new Map();
	return new Proxy(
		{
			getDriverKind: () => 'sql',
			getEm: () => em,
			getResources: () => new Map([['posts', { resourceClass: Object.assign(Post, { slug: 'posts', getSlug: () => 'posts' }) }]]),
			registerMediaHooks: (hooks: any) => (mediaHooks = hooks),
			registerResourceHooks: (resource: unknown, hooks: any) => resourceHooks.set(resource, hooks),
		},
		{ get: (target: any, prop: string) => (prop in target ? target[prop] : () => {}) },
	) as any;
}

const hookCtx = (extra: Record<string, unknown>) =>
	({
		adapter: { getEm: () => em },
		user: { id: 'u-1' },
		ip: '203.0.113.7',
		input: {},
		output: {},
		...extra,
	}) as any;

beforeEach(async () => {
	logged = [];
	await new LoggingPlugin().register(fakePanel());
});

describe('media logging', () => {
	it('logs uploads, deletes and errors with the user and key', async () => {
		const ctx = {
			operation: 'upload',
			user: { id: 'u-1' },
			filename: 'a.png',
			result: { key: 'uploads/abc.png', bucket: 'local', url: '/u/abc.png', receipt: 'r' },
		};
		await mediaHooks.afterMediaUpload[0](ctx);
		await mediaHooks.afterMediaDelete[0]({ operation: 'delete', user: { id: 'u-1' }, key: 'uploads/abc.png' });
		await mediaHooks.onMediaError[0]({ operation: 'upload', user: { id: 'u-1' }, error: new Error('disk full') });

		expect(logged.map(l => l.operation)).toEqual(['media.upload', 'media.delete', 'media.error']);
		expect(logged[0]).toMatchObject({ userId: 'u-1', recordId: 'uploads/abc.png' });
		expect(logged[0].data.receipt).toBeUndefined();
		expect(logged[2].error.message).toBe('disk full');
	});
});

describe('what is logged by default', () => {
	it('logs writes with ids, the user and the IP, but no record values', async () => {
		const hooks = resourceHooks.get(Post);
		await hooks.afterCreate[0](hookCtx({ output: { records: [{ id: 7, title: 'Salary review', salary: 90000 }] } }));
		expect(logged[0]).toMatchObject({ operation: 'create', recordId: '7', userId: 'u-1', ip: '203.0.113.7' });
		expect(logged[0].data).toEqual({ ids: ['7'] });
	});

	it('logs the names of updated fields, not their values', async () => {
		const hooks = resourceHooks.get(Post);
		await hooks.afterUpdate[0](
			hookCtx({
				input: { ids: ['7'] },
				output: { records: [{ id: 7 }], changes: { salary: { from: 80000, to: 90000 } } },
			}),
		);
		expect(logged[0].data).toEqual({ ids: ['7'], fields: ['salary'] });
	});

	it('does not log reads unless asked', async () => {
		const hooks = resourceHooks.get(Post);
		expect(hooks.afterList).toBeUndefined();
		expect(hooks.afterFindById).toBeUndefined();

		logged = [];
		await new LoggingPlugin({ operations: ['list'] }).register(fakePanel());
		await resourceHooks.get(Post).afterList[0](hookCtx({ input: { params: { page: 1 } }, output: { records: [{ id: 1 }, { id: 2 }] } }));
		expect(logged[0].data).toEqual({ count: 2, params: { page: 1 } });
		expect(resourceHooks.get(Post).afterCreate).toBeUndefined();
	});

	it('keeps the input of a failed operation out unless logRecordData', async () => {
		await resourceHooks.get(Post).onError[0](
			hookCtx({ operation: 'update', error: new Error('boom'), input: { ids: ['3'], data: [{ salary: 1 }] } }),
		);
		expect(logged[0].input).toEqual({ ids: ['3'] });
	});
});

describe('sensitive fields never reach the log table (logRecordData)', () => {
	beforeEach(async () => {
		logged = [];
		await new LoggingPlugin({ logRecordData: true, operations: ['list', 'error', 'update'] }).register(fakePanel());
	});

	it('stores update values when asked, redacted', async () => {
		await resourceHooks.get(Post).afterUpdate[0](
			hookCtx({ input: { ids: ['1'] }, output: { changes: { password: { from: 'a', to: 'b' }, name: { from: 'x', to: 'y' } } } }),
		);
		expect(logged[0].data.changes).toEqual({ password: '[redacted]', name: { from: 'x', to: 'y' } });
	});

	it('redacts password hashes in logged records', async () => {
		const hooks = resourceHooks.get(Post);
		await hooks.afterList[0](
			hookCtx({ output: { records: [{ id: 1, email: 'a@b.c', password: '$2b$10$hash', profile: { apiToken: 't' } }] } }),
		);
		expect(logged[0].data.records).toEqual([{ id: 1, email: 'a@b.c', password: '[redacted]', profile: { apiToken: '[redacted]' } }]);
	});

	it('redacts submitted passwords in the input logged with an error', async () => {
		const hooks = resourceHooks.get(Post);
		await hooks.onError[0](
			hookCtx({
				operation: 'create',
				error: new Error('boom'),
				input: { data: [{ email: 'a@b.c', password: 'hunter22', confirm_password: 'hunter22' }] },
			}),
		);
		expect(logged[0].input.data[0]).toEqual({ email: 'a@b.c', password: '[redacted]', confirm_password: '[redacted]' });
	});

	it('only matches sensitive names', () => {
		expect(['password', 'newPassword', 'secret', 'twoFactorSecret', 'refresh_token', 'apiKey', 'hash', 'otp'].every(isSensitiveField)).toBe(true);
		expect(['footprint', 'hashtag', 'email', 'name', 'shipping', 'topic'].some(isSensitiveField)).toBe(false);
		const when = new Date(0);
		expect(redact({ when, n: 1, list: [{ pass: 'x' }] })).toEqual({ when, n: 1, list: [{ pass: '[redacted]' }] });
	});
});

describe('more sensitive data', () => {
	it('redacts auth headers, cookies, 2FA codes and payment / identity numbers', () => {
		const names = [
			'authorization',
			'cookie',
			'set-cookie',
			'totp',
			'otpCode',
			'verificationCode',
			'recoveryCodes',
			'backup_codes',
			'cvv',
			'cvc',
			'cardNumber',
			'iban',
			'ssn',
			'jwt',
			'sessionId',
			'credentials',
		];
		expect(names.filter(name => !isSensitiveField(name))).toEqual([]);
		expect(['postcode', 'countryCode', 'zipCode', 'productCode', 'session_count', 'description'].some(isSensitiveField)).toBe(false);
	});

	it('scrubs tokens and passwords out of logged error messages and stacks', async () => {
		const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJpZCI6MX0.c2lnbmF0dXJl';
		const error = new Error(`Upstream refused Bearer ${jwt} for mysql://app:s3cret@db/app?password=hunter22`);
		await resourceHooks.get(Post).onError[0](hookCtx({ error, input: {} }));
		const text = `${logged[0].error.message}\n${logged[0].error.stack}`;
		expect(text).not.toContain(jwt);
		expect(text).not.toContain('s3cret');
		expect(text).not.toContain('hunter22');
		expect(logged[0].error.message).toContain('Upstream refused');
	});
});

describe('redaction gaps', () => {
	it('never stores values nested deeper than the redaction walks', () => {
		let deep: any = { password: 'hunter22', apiKey: 'k-123' };
		for (let i = 0; i < 12; i++) deep = { level: deep };
		const text = JSON.stringify(redact({ records: [deep] }));
		expect(text).not.toContain('hunter22');
		expect(text).not.toContain('k-123');
		expect(text).toContain('[truncated]');
	});

	it('redacts other secret-looking names', () => {
		const names = [
			'passphrase',
			'passcode',
			'pinCode',
			'mfaCode',
			'authCode',
			'securityCode',
			'accessKey',
			'aws_access_key',
			'signingKey',
			'encryptionKey',
			'masterKey',
			'bankIban',
			'cardCvv',
			'card_cvc',
			'userSsn',
			'loginPin',
			'idJwt',
			'accountNumber',
		];
		expect(names.filter(name => !isSensitiveField(name))).toEqual([]);
		expect(
			['postcode', 'countryCode', 'zipCode', 'productCode', 'keyboard', 'monkey', 'shipping', 'spinner', 'className', 'description'].some(
				isSensitiveField,
			),
		).toBe(false);
	});

	it('scrubs the duplicate value out of unique-constraint errors', () => {
		const mongo = scrubSecrets('E11000 duplicate key error collection: app.users index: apiKey_1 dup key: { apiKey: "sk_live_abc}123" }')!;
		expect(mongo).not.toContain('sk_live_abc');
		expect(mongo).toContain('E11000 duplicate key error collection: app.users index: apiKey_1 dup key:');
		const mysql = scrubSecrets("Duplicate entry 'sk_live_abc' for key 'users.api_key'")!;
		expect(mysql).not.toContain('sk_live_abc');
		expect(mysql).toContain("for key 'users.api_key'");
		const pg = scrubSecrets('duplicate key value violates unique constraint "users_api_key_unique"\nKey (api_key)=(sk_live_abc) already exists.')!;
		expect(pg).not.toContain('sk_live_abc');
		expect(pg).toContain('Key (api_key)=');
	});
});

describe('the client IP', () => {
	it('is stored only when it is an IP address that fits the column (the row is kept)', async () => {
		const hooks = resourceHooks.get(Post);
		const ips = ['1'.repeat(100), `::${'1:'.repeat(30)}1`, 'not-an-ip', '203.0.113.7, 10.0.0.1', '999.1.1.1'];
		const valid = ['203.0.113.7', '2001:db8::1', '::1', '::ffff:192.0.2.1', 'fe80::1%eth0'];
		for (const ip of [...ips, ...valid]) {
			await hooks.afterDelete[0](hookCtx({ ip, input: { ids: ['7'] } }));
		}
		expect(logged).toHaveLength(ips.length + valid.length);
		expect(logged.map(l => l.ip)).toEqual([...ips.map(() => undefined), ...valid]);
		expect(logged[0]).toMatchObject({ operation: 'delete', recordId: '7' });
	});
});

describe('a failed write', () => {
	it("goes to the panel's logger, not the console", async () => {
		const lines: Array<{ message: string; fields?: Record<string, unknown> }> = [];
		const capture: KratosLogger = {
			debug: () => {},
			info: () => {},
			warn: () => {},
			error: (message, fields) => lines.push({ message, fields }),
		};
		Panel.make('test').logger(capture);
		const create = em.create;
		em.create = () => {
			throw new Error('log table missing');
		};
		try {
			await mediaHooks.afterMediaDelete[0]({ operation: 'delete', user: { id: 'u-1' }, key: 'k' });
		} finally {
			em.create = create;
			Panel.make('test').logger(consoleLogger);
		}
		expect(lines).toHaveLength(1);
		expect(lines[0].message).toMatch(/LoggingPlugin/);
		expect((lines[0].fields?.error as Error).message).toBe('log table missing');
	});
});
