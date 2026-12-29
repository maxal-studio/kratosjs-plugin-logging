import type { Migration as MikroMigration } from '@mikro-orm/migrations';

/**
 * What MikroORM's migration runner calls on a migration (the members of `Migration` in
 * `@mikro-orm/migrations` 7). That package is optional: only an app that runs migrations has it,
 * so the plugin must load without it (an app that uses `updateSchema`, or MongoDB).
 */
abstract class SqlMigration {
	private readonly queries: string[] = [];
	private ctx: unknown;
	private em: any;

	constructor(
		protected readonly driver: any,
		protected readonly config: any,
	) {}

	abstract up(): Promise<void>;

	async down(): Promise<void> {
		throw new Error('This migration cannot be reverted');
	}

	isTransactional(): boolean {
		return true;
	}

	addSql(sql: string): void {
		this.queries.push(sql);
	}

	reset(): void {
		this.queries.length = 0;
		this.ctx = undefined;
	}

	setTransactionContext(ctx: unknown): void {
		this.ctx = ctx;
	}

	execute(sql: string, params?: unknown[]): Promise<any[]> {
		return this.driver.execute(sql, params, 'all', this.ctx);
	}

	getEntityManager(): any {
		if (!this.em) {
			this.em = this.driver.createEntityManager();
			this.em.setTransactionContext(this.ctx);
		}
		return this.em;
	}

	getQueries(): string[] {
		return this.queries;
	}
}

/** `Migration` of `@mikro-orm/migrations`, without loading that package. */
export const Migration = SqlMigration as unknown as typeof MikroMigration;
