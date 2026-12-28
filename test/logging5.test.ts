import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BaseResource, FormBuilder, Plugin, TableBuilder, TextColumn, TextInput, type Panel } from '@maxal_studio/kratosjs';
import { EntitySchema } from '@mikro-orm/core';
import * as barrel from '../src/index';
import { LoggerResource } from '../src/LoggerResource';
import { scrubSecrets } from '../src/LoggingPlugin';
import { startPanel, type TestPanel } from './panel';

/**
 * LoggingPlugin 5.0 on a real Panel: auth events (Gamnoid #11), retention and redaction
 * (#21), error rows (#47), the timestamp index (#46), exported entities and migrations (#33),
 * resources registered after the plugin, and no response bodies in the log.
 */

describe('auth events (Gamnoid #11)', () => {
	let app: TestPanel;
	let userId: number;

	beforeAll(async () => {
		app = await startPanel();
		userId = await app.user('ada@example.com', 'ada-password-1');
	});
	afterAll(() => app.close());

	it('logs a sign-in, a sign-out and a refused sign-in, with ids and a keyed hash of the address only', async () => {
		const client = app.client();
		await client.login({ email: 'ada@example.com', password: 'ada-password-1' });
		await client.post('/auth/logout', {});
		const refused = app.client();
		await refused.login({ email: 'nobody@example.com', password: 'wrong-password' }).catch(() => undefined);

		const rows = await app.logs({ resource: 'auth' });
		const ops = rows.map(r => r.operation);
		expect(ops).toContain('auth.signed_in');
		expect(ops).toContain('auth.signed_out');
		const signedIn = rows.find(r => r.operation === 'auth.signed_in');
		expect(signedIn).toMatchObject({ userId: String(userId), recordId: String(userId) });
		expect(signedIn.data).toMatchObject({ guard: 'admin', method: 'password' });

		const failed = rows.find(r => r.operation === 'auth.sign_in_failed');
		expect(failed.data).toMatchObject({ reason: 'invalid_credentials', step: 'password' });
		expect(failed.data.identifier).toMatch(/^[0-9a-f]{32}$/);
		expect(JSON.stringify(rows)).not.toContain('nobody@example.com');
		expect(JSON.stringify(rows)).not.toContain('wrong-password');
	});

	it('the same address gives the same hash (an investigator can match attempts without the address)', async () => {
		for (let i = 0; i < 2; i++) {
			await app.client().login({ email: 'Mallory@Example.com', password: 'x-wrong-password' }).catch(() => undefined);
		}
		const rows = (await app.logs({ operation: 'auth.sign_in_failed' })).slice(-2);
		expect(rows[0].data.identifier).toBe(rows[1].data.identifier);
	});

	it('logs token creation and revocation with the token id, never its secret', async () => {
		const created = await app.panel.auth().tokens.create({ guard: 'api', user: { id: userId }, name: 'ci', expiresIn: '1d' });
		await app.panel.auth().tokens.revoke(created.id);
		const rows = await app.logs({ resource: 'auth' });
		const made = rows.find(r => r.operation === 'auth.token_created');
		expect(made.data).toMatchObject({ tokenId: created.id, name: 'ci' });
		expect(rows.find(r => r.operation === 'auth.token_revoked').data.tokenId).toBe(created.id);
		expect(JSON.stringify(rows)).not.toContain(created.plainText);
	});

	it('logs the connected apps of the OAuth server (KratosJs 5.4)', async () => {
		const who = { guard: 'web', userSource: 'default', userId: String(userId), clientId: 'launcher', grantId: 'g1' };
		const { events } = app.panel.auth();
		await events.emit('oauth_authorized' as any, { ...who, ip: '192.0.2.7', scopes: ['library:read'] });
		await events.emit('oauth_grant_revoked' as any, { ...who, reason: 'refresh_reused' });
		const rows = await app.logs({ resource: 'auth' });
		const allowed = rows.find(r => r.operation === 'auth.oauth_authorized');
		expect(allowed).toMatchObject({ userId: String(userId), recordId: String(userId), ip: '192.0.2.7' });
		expect(allowed.data).toMatchObject({ clientId: 'launcher', grantId: 'g1', scopes: ['library:read'] });
		expect(rows.find(r => r.operation === 'auth.oauth_grant_revoked').data.reason).toBe('refresh_reused');
	});

	it('logs session revocation and fresh-auth confirmations', async () => {
		const client = await app.as(userId);
		await client.post('/auth/confirm', { method: 'password', payload: { password: 'nope-nope-nope' } });
		await client.post('/auth/confirm', { method: 'password', payload: { password: 'ada-password-1' } });
		await app.panel.auth().revokeSessions({ id: userId });
		const ops = (await app.logs({ resource: 'auth' })).map(r => r.operation);
		expect(ops).toEqual(expect.arrayContaining(['auth.fresh_auth_failed', 'auth.fresh_auth_passed', 'auth.session_revoked']));
	});

	it("logs the 2FA plugin's events, actor and subject apart", async () => {
		await app.panel.auth().events.emit('two_factor_reset' as any, {
			guard: 'admin',
			userSource: 'default',
			userId: '42',
			actorId: String(userId),
			factor: 'totp',
			reason: 'lost phone',
			ip: '203.0.113.9',
		});
		const row = (await app.logs({ operation: 'auth.two_factor_reset' }))[0];
		expect(row).toMatchObject({ userId: String(userId), recordId: '42', ip: '203.0.113.9' });
		expect(row.data).toMatchObject({ reason: 'lost phone', factor: 'totp', subjectId: '42', actorId: String(userId) });
	});
});

describe('retention (Gamnoid #21)', () => {
	let app: TestPanel;

	beforeAll(async () => {
		app = await startPanel({ plugin: { retentionDays: 30 } });
	});
	afterAll(() => app.close());

	it('deletes rows older than retentionDays, in batches, and keeps newer ones', async () => {
		const em = app.panel.getEm().fork();
		const Log = em.getMetadata().get('Log').class as any;
		const old = new Date(Date.now() - 40 * 86_400_000);
		for (let i = 0; i < 5; i++) em.create(Log, { resource: 'posts', operation: 'create', timestamp: old });
		em.create(Log, { resource: 'posts', operation: 'create', timestamp: new Date() });
		await em.flush();
		const removed = await app.plugin.prune({ batchSize: 2 });
		expect(removed).toBe(5);
		const left = await app.logs({ resource: 'posts' });
		expect(left).toHaveLength(1);
	});

	it('prunes once at start and then every 24 hours (an unref-ed timer, stopped by stop())', async () => {
		const { LoggingPlugin } = barrel;
		const plugin = new LoggingPlugin({ retentionDays: 1 });
		const spy = vi.spyOn(plugin, 'prune').mockResolvedValue(0);
		const setInterval = vi.spyOn(globalThis, 'setInterval');
		await plugin.boot(app.panel.getEm().fork(), app.panel);
		expect(spy).toHaveBeenCalledTimes(1);
		expect(setInterval).toHaveBeenCalledWith(expect.any(Function), 24 * 60 * 60 * 1000);
		plugin.stop();
		setInterval.mockRestore();
	});
});

describe('redaction, hashing and what rows hold (Gamnoid #21)', () => {
	let app: TestPanel;
	let userId: number;

	beforeAll(async () => {
		app = await startPanel({
			plugin: {
				operations: ['create', 'update', 'list', 'error', 'action'],
				logRecordData: true,
				redact: { fields: ['nationalId'] },
				hashFields: ['email'],
			},
		});
		userId = await app.user('ops@example.com', 'ops-password-1');
	});
	afterAll(() => app.close());

	it('keeps the search text and filter values of a list out by default (redact.params)', async () => {
		const client = await app.as(userId);
		const listed = await client.post('/posts/list', { search: 'jane.doe@example.com', page: 1 });
		expect(listed.status).toBe(200);
		const row = (await app.logs({ operation: 'list' })).at(-1);
		expect(JSON.stringify(row)).not.toContain('jane.doe@example.com');
		expect(row.data.params.search).toBe('[redacted]');
	});

	it('redacts redact.fields and hashes hashFields in stored records and changes', async () => {
		const client = await app.as(userId);
		const created = await client.post<any>('/posts', { title: 'Hello', email: 'jane@example.com', nationalId: 'AB123456' });
		expect(created.status).toBeLessThan(300);
		const id = created.body.data?.id ?? created.body.id;
		const updated = await client.post(`/posts/update/${id}`, { title: 'Hello', email: 'joe@example.com', nationalId: 'CD654321' });
		expect(updated.status).toBe(200);
		const rows = await app.logs({ resource: 'posts' });
		const text = JSON.stringify(rows);
		for (const value of ['AB123456', 'CD654321', 'jane@example.com', 'joe@example.com']) expect(text).not.toContain(value);
		const create = rows.find(r => r.operation === 'create');
		expect(create.data.records[0].nationalId).toBe('[redacted]');
		expect(create.data.records[0].email).toMatch(/^hmac:[0-9a-f]{16}$/);
		const update = rows.find(r => r.operation === 'update');
		expect(update.data.fields).toEqual(expect.arrayContaining(['email', 'nationalId']));
		expect(update.data.changes.email.to).toMatch(/^hmac:/);
		expect(update.data.changes.email.to).not.toBe(update.data.changes.email.from);
	});

	it('error rows have the operation "error" and name the failed operation in data (Gamnoid #47)', async () => {
		const client = await app.as(userId);
		app.panel.registerResourceHooks(app.panel.getResource('posts')!.resourceClass as any, {
			beforeCreate: [
				async ctx => {
					if (ctx.input.data?.[0]?.title === 'boom') throw new Error('no account for jane@example.com token=abc123');
				},
			],
		});
		await client.post('/posts', { title: 'boom' });
		const row = (await app.logs({ operation: 'error' })).at(-1);
		expect(row).toMatchObject({ resource: 'posts', operation: 'error' });
		expect(row.data).toMatchObject({ operation: 'create' });
		expect(row.error.message).not.toContain('abc123');
		expect((await app.logs({ operation: 'create' })).every(r => r.error == null)).toBe(true);
	});
});

describe("logErrors: 'code-only' and redactError (Gamnoid #47)", () => {
	let app: TestPanel;
	let userId: number;
	beforeAll(async () => {
		app = await startPanel({ plugin: { logErrors: 'code-only' } });
		userId = await app.user('err@example.com', 'err-password-1');
		app.panel.registerResourceHooks(app.panel.getResource('posts')!.resourceClass as any, {
			beforeCreate: [
				async () => {
					throw Object.assign(new Error('no account for jane@example.com'), { code: 'no_account' });
				},
			],
		});
	});
	afterAll(() => app.close());

	it('stores the error name and code, never its message or stack', async () => {
		const client = await app.as(userId);
		await client.post('/posts', { title: 'x' });
		const row = (await app.logs({ operation: 'error' })).at(-1);
		expect(row.error).toMatchObject({ name: 'Error', code: 'no_account' });
		expect(row.error.message).toBeUndefined();
		expect(row.error.stack).toBeUndefined();
		expect(JSON.stringify(row)).not.toContain('jane@example.com');
	});

	it('redactError decides what is kept (null keeps nothing of the error)', async () => {
		const other = await startPanel({
			plugin: { redactError: (error: any) => ({ name: 'Refused', message: String(error.message).replace(/\S+@\S+/g, '<email>') }) },
		});
		try {
			other.panel.registerResourceHooks(other.panel.getResource('posts')!.resourceClass as any, {
				beforeCreate: [
					async () => {
						throw new Error('no account for jane@example.com');
					},
				],
			});
			const id = await other.user('r@example.com', 'r-password-123');
			await (await other.as(id)).post('/posts', { title: 'x' });
			const row = (await other.logs({ operation: 'error' })).at(-1);
			expect(row.error).toEqual({ name: 'Refused', message: 'no account for <email>' });
		} finally {
			await other.close();
		}
	});
});

describe('scrubSecrets (5.0 additions)', () => {
	it('removes personal access tokens, codes and payloads', () => {
		const token = 'kjs_AbCdEfGhIjKlMnOpQrSt_0123456789abcdefghijABCDEFGHIJ0123456789';
		expect(scrubSecrets(`bad token ${token}`)).not.toContain('AbCdEf');
		expect(scrubSecrets('code=123456&x=1')).toBe('code=[redacted]&x=1');
		expect(scrubSecrets('{"payload": "secret-stuff", "code": "654321"}')).not.toMatch(/secret-stuff|654321/);
	});
});

describe('the Log entity, migrations and exports (Gamnoid #46, #33)', () => {
	it('declares an index on timestamp (and the two of the migration)', () => {
		const Log = barrel.entities('sql')[0] as EntitySchema<any>;
		const indexes = (Log.meta.indexes ?? []).map((i: any) => [i.name, [].concat(i.properties)]);
		expect(indexes).toEqual(
			expect.arrayContaining([
				['log_timestamp_index', ['timestamp']],
				['log_resource_timestamp_index', ['resource', 'timestamp']],
				['log_operation_timestamp_index', ['operation', 'timestamp']],
			]),
		);
	});

	it('exports entities() and migrations for apps that run their own migrations', () => {
		expect(barrel.migrations.map(m => m.name)).toEqual([
			'Migration20250103000001CreateLogTable',
			'Migration20261215000001AddLogIp',
			'Migration20261221000001AddLogTimestampIndex',
		]);
		expect(barrel.entities('mongo')[0]).toBeInstanceOf(EntitySchema);
	});

	it('the logs resource is read-only', () => {
		expect(LoggerResource.isReadOnly()).toBe(true);
	});
});

describe('review: the Logs over HTTP, prune, event counts, error text', () => {
	let app: TestPanel;
	let userId: number;

	beforeAll(async () => {
		app = await startPanel({ plugin: { retentionDays: 30 } });
		userId = await app.user('ro@example.com', 'ro-password-123');
	});
	afterAll(() => app.close());

	it('no route writes a log row: create, update, bulk delete, actions, media, relations', async () => {
		const client = await app.as(userId);
		await client.post('/posts', { title: 'x' });
		const before = await app.logs();
		const id = String(before[0].id);
		const statuses = {
			create: (await client.post('/logs', { resource: 'forged', operation: 'create' })).status,
			update: (await client.post(`/logs/update/${id}`, { resource: 'forged' })).status,
			bulkDelete: (await client.post('/logs/bulk-delete', { ids: [id] })).status,
			action: (await client.post('/logs/actions', { action: 'delete', data: { recordIds: [id] } })).status,
			media: (await client.post('/logs/media/delete', { key: 'x' })).status,
			relation: (await client.post(`/logs/${id}/relations/anything`, {})).status,
		};
		for (const [route, status] of Object.entries(statuses)) {
			expect([route, status >= 400 && status < 500]).toEqual([route, true]);
		}
		expect(await app.logs()).toEqual(before);
		// Reading stays possible
		expect((await client.post('/logs/list', {})).status).toBe(200);
	});

	it('a prune whose delete removes nothing stops instead of looping', async () => {
		const em = app.panel.getEm().fork();
		const Log = em.getMetadata().get('Log').class as any;
		em.create(Log, { resource: 'posts', operation: 'create', timestamp: new Date(Date.now() - 40 * 86_400_000) });
		em.create(Log, { resource: 'posts', operation: 'create', timestamp: new Date(Date.now() - 40 * 86_400_000) });
		await em.flush();
		const proto = Object.getPrototypeOf(app.panel.getEm());
		const spy = vi.spyOn(proto, 'nativeDelete').mockResolvedValue(0 as never);
		try {
			expect(await app.plugin.prune({ batchSize: 1 })).toBe(0);
			expect(spy).toHaveBeenCalledTimes(1);
		} finally {
			spy.mockRestore();
		}
		expect(await app.plugin.prune({ batchSize: 1 })).toBe(2);
	}, 3000);

	it('keeps the counts of an auth event (session_revoked tokens), redacting only secrets', async () => {
		await app.panel.auth().revokeSessions({ id: userId });
		const row = (await app.logs({ operation: 'auth.session_revoked' })).at(-1);
		expect(typeof row.data.sessions).toBe('number');
		expect(typeof row.data.tokens).toBe('number');
		await app.panel.auth().events.emit('two_factor_reset' as any, {
			userSource: 'default',
			userId: '7',
			factor: 'totp',
			sessionsRevoked: 2,
			tokensRevoked: 1,
			secretToken: 'kjs_abc_def',
			pin: 1234,
		});
		const reset = (await app.logs({ operation: 'auth.two_factor_reset' })).at(-1);
		expect(reset.data).toMatchObject({ sessionsRevoked: 2, tokensRevoked: 1, secretToken: '[redacted]', pin: '[redacted]' });
	});

	it('scrubs compound secret names out of error text (client_secret, id_token, accessToken)', () => {
		const text = scrubSecrets(
			'POST /token failed: client_secret=s3cr3t&id_token=abc.def&grant_type=x {"client_secret":"s3cr3t","accessToken":"tok1","userPassword":"pw1"}',
		)!;
		for (const secret of ['s3cr3t', 'abc.def', 'tok1', 'pw1']) expect(text).not.toContain(secret);
		expect(text).toContain('grant_type=x');
	});
});

describe('resources registered after the plugin are logged too', () => {
	let app: TestPanel;
	let userId: number;
	const Note = new EntitySchema<any>({
		name: 'Note',
		properties: { id: { type: 'number', primary: true, autoincrement: true }, body: { type: 'string' } } as any,
	});
	class NoteResource extends BaseResource {
		static slug = 'notes';
		static entity = Note;
		static form() {
			return FormBuilder.make().schema([TextInput.make('body')]);
		}
		static table() {
			return TableBuilder.make().columns([TextColumn.make('body')]);
		}
	}
	class NotesPlugin extends Plugin {
		getName() {
			return 'notes';
		}
		register(panel: Panel) {
			panel.registerEntities([Note]);
			panel.registerResource(NoteResource as any);
		}
	}

	beforeAll(async () => {
		app = await startPanel({ after: [new NotesPlugin()] });
		userId = await app.user('n@example.com', 'n-password-123');
	});
	afterAll(() => app.close());

	it('hooks a resource a later plugin registers, once', async () => {
		const client = await app.as(userId);
		const res = await client.post('/notes', { body: 'hello' });
		expect(res.status).toBeLessThan(300);
		const rows = await app.logs({ resource: 'notes', operation: 'create' });
		expect(rows).toHaveLength(1);
	});
});

describe('action results', () => {
	it('never stores a download body, even with logRecordData', async () => {
		const { LoggingPlugin } = barrel;
		const plugin: any = new LoggingPlugin({ logRecordData: true });
		const rows: any[] = [];
		plugin.write = async (row: any) => void rows.push(row);
		plugin.panel = { getAuthService: () => undefined };
		await plugin.logAction(
			{
				user: { id: 1 },
				input: { ids: ['1'] },
				output: {
					action: {
						success: true,
						download: { filename: 'r.csv', contentType: 'text/csv', body: 'a,b\n'.repeat(1000) },
					},
				},
				action: { name: 'export', formData: {} },
			},
			'posts',
		);
		expect(JSON.stringify(rows)).not.toContain('a,b');
		expect(rows[0].data.result.download).toEqual({ filename: 'r.csv', contentType: 'text/csv', bytes: 4000 });
	});
});
