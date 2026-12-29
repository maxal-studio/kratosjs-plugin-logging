# Changelog

## 5.2.0 (unreleased)

No action needed. Works with KratosJs `^5.0.0`.

### Added

- **What a reveal asked for**: with KratosJs 5.5 `reveal: { form }`, the `reveal` row's `data.formData` holds the answers (a reason,
  a ticket number), also without `logRecordData`. Sensitive names are stored as `[redacted]`.

### Fixed

- The plugin loads in an app that does not have `@mikro-orm/migrations` (an optional peer: only an app that runs migrations
  needs it). Importing the plugin failed there with "Cannot find package".

## 5.1.0

No action needed. Works with KratosJs `^5.0.0`; masked fields need 5.4.

### Added

- **`'reveal'` in `operations`**: with KratosJs 5.4 masked fields (`static maskedFields`), one row for every look at a
  masked value: who, which field of which record, from which address. Never the value. It is written before the value is
  shown, and when it can't be written the value is not shown. Not on by default; KratosJs refuses to start with a field
  that can be revealed and nothing that records it, and this is one way to record it. New **Reveal** tab in the Logs.

- **Connected apps** (`auth({ oauthServer })` of KratosJs 5.4): `auth.oauth_authorized`, `auth.oauth_denied` and
  `auth.oauth_grant_revoked`, whose `reason` tells a user who disconnected an app from a stolen token that was used twice.

### Changed

- With `logRecordData`, the values of masked fields are stored as `[redacted]`, in every row. List a field in
  `hashFields` to store its keyed hash instead.

## 5.0.0

For KratosJs 5 (`@maxal_studio/kratosjs` `^5.0.0`). For KratosJs 4, stay on `4.x`.

### Action needed

- Upgrade `@maxal_studio/kratosjs` to `^5.0.0` together with this plugin.
- Run the migrations (SQL): `Migration20261221000001AddLogTimestampIndex` adds an index on
  `log.timestamp` (the entity also declares `resource, timestamp` and `operation, timestamp`
  indexes, which MongoDB gets from the entity). (Gamnoid #46)
- **Auth events are logged by default** (`'auth'` in `operations`): sign-ins, refused sign-ins,
  sign-outs, 2FA steps, fresh-auth confirmations, revoked sessions, tokens and linked
  accounts, as `resource: 'auth'` rows. Pass `operations` without `'auth'` to keep 4.x's set.
  (Gamnoid #11)
- **Error rows use the operation `error`**; the failed operation is in `data.operation` (they
  used the failed operation's name, so `operation = 'create'` also matched failures). Update
  queries and dashboards that read error rows. (Gamnoid #47)
- **List params are redacted by default**: a list's search text and filter values are stored
  as `[redacted]` (only with `'list'` in `operations`). `redact: { params: false }` keeps them.
- **No file bodies in action results.** With `logRecordData`, an action's `result.download` is
  stored as `{ filename, contentType, bytes }` (it stored the whole body, up to 10 MB), and any
  stored value over 64 KB becomes `[truncated]`.
- Log rows are personal data (user ids, IP addresses, user agents): set `retentionDays`. Rows
  are kept forever otherwise, as before. (Gamnoid #21)

### Added

- `retentionDays`: rows older than that are deleted at start and every 24 hours, 1000 per
  statement; `plugin.prune()` and `plugin.stop()`. (Gamnoid #21)
- `redact: { fields, params }` and `hashFields` (keyed hash, `hmac:<16 hex>`). (Gamnoid #21)
- `logErrors: 'full' | 'code-only'` and `redactError(error, context)`. (Gamnoid #47)
- `entities(driver)` and `migrations` exports. (Gamnoid #33)
- A **Sign-in** tab in the Logs; `AUTH_EVENTS` export and `authEvents` option.

### Fixed

- Resources registered by plugins listed after this one are logged (they were skipped).
- The Logs resource is read-only (`static readOnly`): no create, edit or delete through the
  API.
- `scrubSecrets` also replaces KratosJs tokens (`kjs_…`) and `code=`/`payload=` values, and the
  JSON keys `code` and `payload` with an object or array value; and names ending in a secret
  word (`client_secret=`, `id_token=`, `"accessToken":`, `"userPassword":`), which it missed.
- A prune whose delete removes nothing (another instance deleted the batch first) ends instead
  of reading the same rows forever.
- Auth event rows keep their token counts (`session_revoked`'s `tokens`, `two_factor_reset`'s
  `tokensRevoked`); the redaction stored them as `[redacted]`.

## 4.0.0

For KratosJs 4 (`@maxal_studio/kratosjs` `^4.0.0`). For KratosJs 3, stay on `3.x`.

### License

- MIT (was ISC), with a `LICENSE` file in the package.

### Fixed

- The migrations run on PostgreSQL and SQLite as well as MySQL and MariaDB (they used MySQL-only
  SQL; `{ migrate: false, updateSchema: true }` is no longer needed there). Tested on all three.
- The `ip` column migration checks the column before adding it, so it can run again after a
  run that failed on MySQL (it failed with `Duplicate column name`). It uses core's
  `sqlSchema()`; the plugin's own `dialect.ts` is gone.

- A failed log write is reported through `panel.logger()` instead of `console`.
- A client IP that is not an IP address or is longer than the `ip` column (64 characters) is
  stored as `null`. Before, such a value (from a forged `X-Forwarded-For` with `trustProxy`)
  failed the insert and the whole audit row was lost.

### Action needed

- Upgrade `@maxal_studio/kratosjs` to `^4.0.0` together with this plugin.
- Run the migrations (SQL): `Migration20261215000001AddLogIp` adds the `ip` column.
- Reads (`list`, `listRelated`, `findById`) are no longer logged, and record values are no
  longer stored. `new LoggingPlugin({ operations: [...], logRecordData: true })` logs reads
  and stores values again, but in the new `data` shape below and with sensitive fields
  `[redacted]`: it is not the 3.x row format.
- The shape of `data` changed on every row. In 3.x it was the raw `records` array (and
  `input` on error rows was the whole request input). Now:
  - create, delete, findById: `{ ids }`; with `logRecordData` (not delete), `{ ids, records }`
  - update: `{ ids, fields }` (the changed field names); with `logRecordData`,
    `{ ids, fields, changes }` with each field's `{ from, to }` instead of the updated records
  - list, listRelated: `{ count, params }`; with `logRecordData`, `{ count, params, records }`
  - action: `{ action, ids }`; with `logRecordData`, also `formData` and `result`
  - error rows: `input` is `{ ids }`; with `logRecordData`, the redacted request input

  Dashboards, widgets or exports that read `data[0].field` must read `data.records[0].field`
  (with `logRecordData`) or `data.ids`.
- Rows written before this version may hold password hashes or submitted passwords in `data` and `input`. Clear or scrub them if the Logs are readable by staff who should not see those.

### Security

- Record values (salaries, addresses, anything not named like a secret) were copied into the
  log on every read and write; they are stored only with `logRecordData: true`.
- Sensitive fields are stored as `[redacted]` in logged records, action form data and failed inputs: names containing `password`, `passwd`, `secret`, `token`, `apikey`, `receipt` or `privatekey`, or named `pass`, `hash`, `otp`, `pin` or `salt`. Before, listing users logged their password hashes, and a failed create or update logged the submitted password.
- Also redacted: names containing `authorization`, `cookie`, `credential`, `sessionid`, `totp`, `otpcode`, `verificationcode`, `recoverycode`, `backupcode` or `cardnumber`, and names `cvv`, `cvc`, `ssn`, `iban`, `jwt`.
- Also redacted: names containing `passphrase`, `passcode`, `accesskey`, `signingkey`, `encryptionkey`, `masterkey`, `pincode`, `mfacode`, `authcode`, `securitycode` or `accountnumber`, and names ending in `otp`, `pin`, `cvv`, `cvc`, `ssn`, `iban` or `jwt` (`cardCvv`, `bankIban`, `loginPin`).
- Values nested deeper than 8 levels are stored as `[truncated]`. Before, past that depth they were stored as is, unredacted.
- Logged error messages and stacks (resource and media errors) are scrubbed of JWTs, `Bearer`/`Basic` credentials, passwords in URLs and `password=`/`token=`-style values, and of the duplicate value unique-constraint errors quote (MongoDB `dup key: { … }`, MySQL `Duplicate entry '…'`, PostgreSQL `Key (…)=(…)`).

### Added

- `LoggingPluginOptions`: `operations` (what to log) and `logRecordData` (store values).
- The client IP (`ip`) on every resource row, and every id of bulk operations in `data.ids`. Media rows have no `ip`: the media hooks don't carry the request.
- Updates record the names of the changed fields; with `logRecordData`, their from/to values.
- `redact()`, `isSensitiveField()` and `scrubSecrets()` are exported.
- Tests for media logging and redaction.

### Changed

- Rows are written through a fork of the panel's EntityManager, outside the request's unit of
  work and transaction. Logging no longer flushes what the request left pending, and a row
  stays written when the request's transaction is rolled back afterwards. In 3.x rows were
  flushed with the request's EntityManager.

### Documentation

- README: the database note and the redaction rules.
