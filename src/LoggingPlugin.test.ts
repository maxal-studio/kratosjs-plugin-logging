import { beforeEach, describe, expect, it } from 'vitest';
import { LoggingPlugin, redact, isSensitiveField } from './LoggingPlugin';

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

describe('sensitive fields never reach the log table', () => {
	it('redacts password hashes in logged records', async () => {
		const hooks = resourceHooks.get(Post);
		await hooks.afterList[0](
			hookCtx({ output: { records: [{ id: 1, email: 'a@b.c', password: '$2b$10$hash', profile: { apiToken: 't' } }] } }),
		);
		expect(logged[0].data).toEqual([{ id: 1, email: 'a@b.c', password: '[redacted]', profile: { apiToken: '[redacted]' } }]);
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
