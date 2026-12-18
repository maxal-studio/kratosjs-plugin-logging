import { Migration } from '@mikro-orm/migrations';
import { sqlDialect } from './dialect';

/**
 * Logging plugin migration — the client address of each logged request (4.0).
 */
export class Migration20261215000001AddLogIp extends Migration {
	async up(): Promise<void> {
		const dialect = sqlDialect(this.driver.getPlatform());
		if (dialect === 'postgresql') this.addSql('alter table "log" add column "ip" varchar(64) null;');
		else if (dialect === 'sqlite') this.addSql('alter table `log` add column `ip` text null;');
		else this.addSql('alter table `log` add column `ip` varchar(64) null after `user_id`;');
	}

	async down(): Promise<void> {
		if (sqlDialect(this.driver.getPlatform()) === 'postgresql') this.addSql('alter table "log" drop column "ip";');
		else this.addSql('alter table `log` drop column `ip`;');
	}
}
