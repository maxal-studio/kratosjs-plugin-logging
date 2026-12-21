import type { EntitySchema } from '@mikro-orm/core';
import type { DriverKind } from '@maxal_studio/kratosjs';
import { createLogEntity, type ILog } from './entities/Log';
import { Migration20250103000001CreateLogTable } from './migrations/sql/Migration20250103000001CreateLogTable';
import { Migration20261215000001AddLogIp } from './migrations/sql/Migration20261215000001AddLogIp';
import { Migration20261221000001AddLogTimestampIndex } from './migrations/sql/Migration20261221000001AddLogTimestampIndex';

/**
 * The plugin's entities for a driver (`'sql'` or `'mongo'`), for an app that builds its own
 * MikroORM config or compares its schema (Gamnoid #33). The plugin registers its own.
 */
export function entities(driver: DriverKind = 'sql'): EntitySchema<ILog>[] {
	return [createLogEntity(driver)];
}

/**
 * The plugin's SQL migrations (MySQL/MariaDB, PostgreSQL, SQLite), in order, for an app that
 * runs its own migrations (`migrate: false`). The plugin registers them too; a migration
 * listed twice runs once (by class name).
 */
export const migrations = [
	Migration20250103000001CreateLogTable,
	Migration20261215000001AddLogIp,
	Migration20261221000001AddLogTimestampIndex,
];

export { Migration20250103000001CreateLogTable, Migration20261215000001AddLogIp, Migration20261221000001AddLogTimestampIndex };
