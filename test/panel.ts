import { EntitySchema } from '@mikro-orm/core';
import { SqliteDriver } from '@mikro-orm/sqlite';
import {
	BaseResource,
	FormBuilder,
	Panel,
	TableBuilder,
	TextColumn,
	TextInput,
	entityUsers,
	hashPassword,
	password,
	tokenGuard,
	sessionGuard,
	type AuthConfig,
} from '@maxal_studio/kratosjs';
import { InMemoryHttpAdapter, MemoryAuthStore, createTestClient, type TestClient } from '@maxal_studio/kratosjs/testing';
import { LoggingPlugin, type LoggingPluginOptions } from '../src/LoggingPlugin';

process.env.NODE_ENV ??= 'test';

export const SECRET = 'a-test-secret-that-is-long-enough-for-the-panel-0123456789';

export function makeEntities() {
	const User = new EntitySchema<any>({
		name: 'User',
		properties: {
			id: { type: 'number', primary: true, autoincrement: true },
			email: { type: 'string', unique: true },
			password: { type: 'string', nullable: true },
		} as any,
	});
	const Post = new EntitySchema<any>({
		name: 'Post',
		properties: {
			id: { type: 'number', primary: true, autoincrement: true },
			title: { type: 'string' },
			email: { type: 'string', nullable: true },
			nationalId: { type: 'string', nullable: true },
		} as any,
	});
	return { User, Post };
}

export interface TestPanel {
	panel: Panel;
	plugin: LoggingPlugin;
	store: MemoryAuthStore;
	User: EntitySchema<any>;
	Post: EntitySchema<any>;
	user(email: string, plain: string): Promise<number>;
	client(): TestClient;
	as(userId: number): Promise<TestClient>;
	/** Every log row, oldest first. */
	logs(where?: Record<string, unknown>): Promise<any[]>;
	close(): Promise<void>;
}

/** A real Panel over in-memory SQLite with session + token auth and a `posts` resource. */
export async function startPanel(
	options: {
		plugin?: LoggingPluginOptions;
		/** Plugins listed after the logging plugin. */
		after?: any[];
		configure?: (panel: Panel) => void;
		auth?: Partial<AuthConfig>;
	} = {},
): Promise<TestPanel> {
	const { User, Post } = makeEntities();
	class PostResource extends BaseResource {
		static slug = 'posts';
		static entity = Post;
		static form() {
			return FormBuilder.make().schema([TextInput.make('title'), TextInput.make('email'), TextInput.make('nationalId')]);
		}
		static table() {
			return TableBuilder.make().columns([TextColumn.make('title').searchable(), TextColumn.make('email')]);
		}
	}
	const store = new MemoryAuthStore();
	const plugin = new LoggingPlugin(options.plugin);
	const panel = Panel.make('admin')
		.httpAdapter(new InMemoryHttpAdapter())
		.adminClient(false)
		.orm(
			{ driver: SqliteDriver, dbName: ':memory:', entities: [User, Post], allowGlobalContext: true },
			{ migrate: false, updateSchema: true },
		)
		.auth({
			secret: SECRET,
			store,
			users: { default: entityUsers({ entity: User }) },
			guards: { admin: sessionGuard({ users: 'default' }), api: tokenGuard({ users: 'default' }) },
			methods: [password({ cost: 4 })],
			...options.auth,
		} as AuthConfig)
		.resources([PostResource] as any);
	options.configure?.(panel);
	panel.plugins([plugin, ...(options.after ?? [])]);
	await panel.start(0);
	return {
		panel,
		plugin,
		store,
		User,
		Post,
		async user(email, plain) {
			const em = panel.getEm().fork();
			const row: any = em.create(User, { email, password: await hashPassword(plain) });
			await em.flush();
			return row.id;
		},
		client: () => createTestClient(panel),
		as: userId => createTestClient(panel).actingAs({ id: userId }),
		async logs(where = {}) {
			const em = panel.getEm().fork();
			const Log = em.getMetadata().get('Log').class;
			return em.find(Log as any, where as any, { orderBy: { id: 'asc' } as any });
		},
		close: () => panel.stop(),
	};
}
