export { LoggingPlugin, redact, isSensitiveField, scrubSecrets, AUTH_EVENTS } from './LoggingPlugin';
export type { LoggingPluginOptions, LoggedOperation, LoggedError, RedactErrorContext } from './LoggingPlugin';
export { LoggerResource } from './LoggerResource';
export { createLogEntity } from './entities/Log';
export type { ILog } from './entities/Log';
export {
	entities,
	migrations,
	Migration20250103000001CreateLogTable,
	Migration20261215000001AddLogIp,
	Migration20261221000001AddLogTimestampIndex,
} from './schema';
