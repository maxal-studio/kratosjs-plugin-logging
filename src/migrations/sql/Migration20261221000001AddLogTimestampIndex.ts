import { Migration } from '@mikro-orm/migrations';
import { sqlSchema } from '@maxal_studio/kratosjs';

/**
 * Logging plugin migration — an index on `log.timestamp` (5.0, Gamnoid #46), for retention
 * (`retentionDays`) and time-range reads. MySQL has no `create index if not exists`: the
 * index is looked up first, so a rerun after a failed run does not fail.
 */
export class Migration20261221000001AddLogTimestampIndex extends Migration {
	async up(): Promise<void> {
		const schema = sqlSchema(this);
		const { q } = schema;
		if (schema.dialect === 'mysql') {
			if (await this.hasMySqlIndex()) return;
			this.addSql(`create index ${q('log_timestamp_index')} on ${q('log')} (${q('timestamp')});`);
			return;
		}
		this.addSql(`create index if not exists ${q('log_timestamp_index')} on ${q('log')} (${q('timestamp')});`);
	}

	async down(): Promise<void> {
		const schema = sqlSchema(this);
		const { q } = schema;
		if (schema.dialect === 'mysql') {
			if (!(await this.hasMySqlIndex())) return;
			this.addSql(`drop index ${q('log_timestamp_index')} on ${q('log')};`);
			return;
		}
		this.addSql(`drop index if exists ${q('log_timestamp_index')};`);
	}

	private async hasMySqlIndex(): Promise<boolean> {
		const rows = await this.execute(
			"select count(*) as c from information_schema.statistics where table_schema = database() and table_name = 'log' and index_name = 'log_timestamp_index'",
		);
		return Number((rows as any[])[0]?.c ?? 0) > 0;
	}
}
