/** The SQL databases this plugin's migrations support. */
export type SqlDialect = 'mysql' | 'postgresql' | 'sqlite';

/**
 * The SQL dialect of the database a migration runs on, from MikroORM's platform
 * (`this.driver.getPlatform()` in a migration). MariaDB uses the MySQL statements.
 */
export function sqlDialect(platform: object): SqlDialect {
	const name = platform.constructor.name.toLowerCase();
	if (name.includes('postgre')) return 'postgresql';
	if (name.includes('sqlite') || name.includes('libsql')) return 'sqlite';
	if (name.includes('mysql') || name.includes('mariadb')) return 'mysql';
	throw new Error(
		`[kratosjs] This plugin's migrations support MySQL, MariaDB, PostgreSQL and SQLite, not ${platform.constructor.name}.`,
	);
}
