import { Migration } from '@mikro-orm/migrations';
import { sqlDialect } from '@maxal_studio/kratosjs';

/**
 * Logging plugin migration — creates the `log` table for operation audit records
 * (MySQL/MariaDB, PostgreSQL or SQLite).
 */
export class Migration20250103000001CreateLogTable extends Migration {
	async up(): Promise<void> {
		const dialect = sqlDialect(this.driver.getPlatform());
		if (dialect === 'postgresql') {
			this.addSql(`
				create table if not exists "log" (
					"id" serial primary key,
					"resource" varchar(255) not null,
					"operation" varchar(50) not null,
					"record_id" varchar(255) null,
					"user_id" varchar(255) null,
					"timestamp" timestamptz not null,
					"data" jsonb null,
					"error" jsonb null,
					"input" jsonb null
				);
			`);
			this.addSql('create index if not exists "log_resource_timestamp_index" on "log" ("resource", "timestamp");');
			this.addSql('create index if not exists "log_operation_timestamp_index" on "log" ("operation", "timestamp");');
			return;
		}
		if (dialect === 'sqlite') {
			this.addSql(`
				create table if not exists \`log\` (
					\`id\` integer not null primary key autoincrement,
					\`resource\` text not null,
					\`operation\` text not null,
					\`record_id\` text null,
					\`user_id\` text null,
					\`timestamp\` datetime not null,
					\`data\` json null,
					\`error\` json null,
					\`input\` json null
				);
			`);
			this.addSql('create index if not exists `log_resource_timestamp_index` on `log` (`resource`, `timestamp`);');
			this.addSql('create index if not exists `log_operation_timestamp_index` on `log` (`operation`, `timestamp`);');
			return;
		}
		this.addSql(`
			create table if not exists \`log\` (
				\`id\` int unsigned not null auto_increment primary key,
				\`resource\` varchar(255) not null,
				\`operation\` varchar(50) not null,
				\`record_id\` varchar(255) null,
				\`user_id\` varchar(255) null,
				\`timestamp\` datetime not null,
				\`data\` json null,
				\`error\` json null,
				\`input\` json null,
				index \`log_resource_timestamp_index\` (\`resource\`, \`timestamp\`),
				index \`log_operation_timestamp_index\` (\`operation\`, \`timestamp\`)
			) default character set utf8mb4 engine = InnoDB;
		`);
	}

	async down(): Promise<void> {
		const quote = sqlDialect(this.driver.getPlatform()) === 'postgresql' ? '"' : '`';
		this.addSql(`drop table if exists ${quote}log${quote};`);
	}
}
