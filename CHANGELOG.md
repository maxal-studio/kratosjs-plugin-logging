# Changelog

## 4.0.0

For KratosJs 4 (`@maxal_studio/kratosjs` `^4.0.0`). For KratosJs 3, stay on `3.x`.

### Fixed

- A failed log write is reported through `panel.logger()` instead of `console`.

### Action needed

- Upgrade `@maxal_studio/kratosjs` to `^4.0.0` together with this plugin.
- Run the migrations (SQL): `Migration20261215000001AddLogIp` adds the `ip` column.
- Reads (`list`, `listRelated`, `findById`) are no longer logged, and record values are no
  longer stored. Pass `new LoggingPlugin({ operations: [...], logRecordData: true })` to keep
  the 3.x behaviour.
- Rows written before this version may hold password hashes or submitted passwords in `data` and `input`. Clear or scrub them if the Logs are readable by staff who should not see those.

### Security

- Record values (salaries, addresses, anything not named like a secret) were copied into the
  log on every read and write; they are stored only with `logRecordData: true`.
- Sensitive fields are stored as `[redacted]` in logged records, action form data and failed inputs: names containing `password`, `passwd`, `secret`, `token`, `apikey`, `receipt` or `privatekey`, or named `pass`, `hash`, `otp`, `pin` or `salt`. Before, listing users logged their password hashes, and a failed create or update logged the submitted password.
- Also redacted: names containing `authorization`, `cookie`, `credential`, `sessionid`, `totp`, `otpcode`, `verificationcode`, `recoverycode`, `backupcode` or `cardnumber`, and names `cvv`, `cvc`, `ssn`, `iban`, `jwt`.
- Logged error messages and stacks (resource and media errors) are scrubbed of JWTs, `Bearer`/`Basic` credentials, passwords in URLs and `password=`/`token=`-style values.

### Added

- `LoggingPluginOptions`: `operations` (what to log) and `logRecordData` (store values).
- The client IP (`ip`) on every resource row, and every id of bulk operations in `data.ids`.
- Updates record the names of the changed fields; with `logRecordData`, their from/to values.
- `redact()`, `isSensitiveField()` and `scrubSecrets()` are exported.
- Tests for media logging and redaction.

### Documentation

- README: the database note and the redaction rules.
