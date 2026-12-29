import { afterEach, describe, expect, it, vi } from 'vitest';
import { EntitySchema } from '@mikro-orm/core';
import * as core from '@maxal_studio/kratosjs';
import { BaseResource, FormBuilder, TableBuilder, TextColumn, TextInput } from '@maxal_studio/kratosjs';
import type { LoggingPluginOptions } from '../src/LoggingPlugin';
import { startPanel, type TestPanel } from './panel';

/**
 * Masked fields (KratosJs 5.4, `static maskedFields`): who looked at a value is written before
 * the value is shown, and masked values stay out of the log. Skipped on an older core.
 */
const mask = (core as any).mask;
const EMAIL = 'jane.doe@example.com';

describe.skipIf(!mask)('masked fields', () => {
	let app: TestPanel | undefined;
	afterEach(async () => {
		vi.restoreAllMocks();
		await app?.close();
		app = undefined;
	});

	/** A `customers` resource beside the panel's own, whose email can be revealed. */
	async function start(plugin: LoggingPluginOptions, reveal: unknown = true) {
		const Customer = new EntitySchema<any>({
			name: 'Customer',
			properties: {
				id: { type: 'number', primary: true, autoincrement: true },
				name: { type: 'string' },
				email: { type: 'string', serializedName: 'mail' },
			} as any,
		});
		class CustomerResource extends BaseResource {
			static slug = 'customers';
			static entity = Customer;
			static maskedFields = { email: mask.email({ reveal }) };
			static form() {
				return FormBuilder.make().schema([TextInput.make('name'), TextInput.make('email')]);
			}
			static table() {
				return TableBuilder.make().columns([TextColumn.make('name'), TextColumn.make('email')]);
			}
		}
		// A resource that a plugin listed after the logging plugin registers
		const after = [{ getName: () => 'shop', register: (panel: any) => panel.registerResource(CustomerResource) }];
		app = await startPanel({
			plugin,
			after,
			configure: panel => void panel.registerEntities([Customer]),
		});
		const userId = await app.user('ada@example.com', 'ada-password-1');
		const client = await app.as(userId);
		const created = await client.post<any>('/customers', { name: 'Jane', email: EMAIL });
		expect(created.status).toBe(201);
		return { userId, client, id: String(created.body.data.id) };
	}

	it('writes who looked at what, never the value', async () => {
		const { userId, client, id } = await start({ operations: ['reveal'] });
		const res = await client.post<any>('/customers/reveal', { id, field: 'email' });
		expect(res.status).toBe(200);
		expect(res.body.value).toBe(EMAIL);
		const rows = await app!.logs();
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			resource: 'customers',
			operation: 'reveal',
			recordId: id,
			userId: String(userId),
			data: { field: 'email', ids: [id] },
		});
		expect(JSON.stringify(rows)).not.toContain('jane');
		// The Reveal tab lists it
		const tabs = (await client.get<any>('/logs/schema/table')).body.schema.tabs;
		expect(tabs.map((tab: any) => tab.key)).toContain('reveal');
	});

	it('writes what the reveal asked for', async context => {
		const form = FormBuilder.make().schema([TextInput.make('reason').required(), TextInput.make('pin_token')]);
		const { client, id } = await start({ operations: ['reveal'] }, { form });
		const formData = { reason: 'A call', pin_token: 'abc', other: 1 };
		const missing = await client.post<any>('/customers/reveal', { id, field: 'email' });
		if (missing.status === 200) return context.skip(); // KratosJs 5.4: no form
		expect(missing.status).toBe(400);
		expect((await client.post<any>('/customers/reveal', { id, field: 'email', formData })).status).toBe(200);
		const rows = await app!.logs();
		expect(rows).toHaveLength(1);
		expect(rows[0].data).toEqual({
			field: 'email',
			ids: [id],
			formData: { reason: 'A call', pin_token: '[redacted]' },
		});
	});

	it('shows nothing when the row cannot be written', async () => {
		const { client, id } = await start({ operations: ['reveal'] });
		await app!.panel.getEm().fork().getConnection().execute('drop table log');
		const res = await client.post<any>('/customers/reveal', { id, field: 'email' });
		expect(res.status).toBe(500);
		expect(JSON.stringify(res.body)).not.toContain('jane');
	});

	it('is what core needs to start: without it, a field that can be revealed is refused', async () => {
		await expect(start({})).rejects.toThrow('nothing records it');
	});

	it('stores masked values as [redacted], or as a hash when asked', async () => {
		const operations = ['create', 'update', 'findById', 'reveal'] as const;
		const { client, id } = await start({ operations: [...operations], logRecordData: true });
		await client.get(`/customers/${id}`);
		await client.post(`/customers/update/${id}`, { email: 'new.address@example.com' });
		const text = JSON.stringify(await app!.logs());
		expect(text).toContain('[redacted]');
		expect(text).toContain('"Jane"');
		for (const value of ['jane.doe', 'new.address']) expect(text).not.toContain(value);
		await app!.close();

		await start({ operations: [...operations], logRecordData: true, hashFields: ['email', 'mail'] });
		const hashed = JSON.stringify(await app!.logs());
		expect(hashed).toContain('hmac:');
		expect(hashed).not.toContain('jane.doe');
	});
});
