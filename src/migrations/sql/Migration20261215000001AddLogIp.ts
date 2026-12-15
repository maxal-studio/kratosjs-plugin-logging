import { Migration } from '@mikro-orm/migrations';

/**
 * Logging plugin migration — the client address of each logged request (4.1).
 */
export class Migration20261215000001AddLogIp extends Migration {
	async up(): Promise<void> {
		this.addSql('alter table `log` add column `ip` varchar(64) null after `user_id`;');
	}

	async down(): Promise<void> {
		this.addSql('alter table `log` drop column `ip`;');
	}
}
