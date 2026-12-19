import { Migration } from '@mikro-orm/migrations';
import { sqlSchema } from '@maxal_studio/kratosjs';

/**
 * Logging plugin migration — the client address of each logged request (4.0). Checks the
 * column first: MySQL keeps the changes of a run that failed, and the rerun must not add it
 * twice.
 */
export class Migration20261215000001AddLogIp extends Migration {
	async up(): Promise<void> {
		const schema = sqlSchema(this);
		if (await schema.hasColumn('log', 'ip')) return;
		const { q } = schema;
		if (schema.dialect === 'postgresql') this.addSql(`alter table ${q('log')} add column ${q('ip')} varchar(64) null;`);
		else if (schema.dialect === 'sqlite') this.addSql(`alter table ${q('log')} add column ${q('ip')} text null;`);
		else this.addSql(`alter table ${q('log')} add column ${q('ip')} varchar(64) null after ${q('user_id')};`);
	}

	async down(): Promise<void> {
		const schema = sqlSchema(this);
		if (!(await schema.hasColumn('log', 'ip'))) return;
		this.addSql(`alter table ${schema.q('log')} drop column ${schema.q('ip')};`);
	}
}
