# @maxal_studio/kratosjs-plugin-logging

Adds an **audit log** to a KratosJs admin panel. Every create, update, delete, list,
view, custom action, and error across your resources — plus every **media upload and
delete** — is recorded and shown in a browsable **Logs** section. Works on both MongoDB
and SQL.

![General](./images/logs_1.png)

## Install

```bash
npm install @maxal_studio/kratosjs-plugin-logging
```

Version 5 needs `@maxal_studio/kratosjs` `^5.0.0`. For KratosJs 4, install
`@maxal_studio/kratosjs-plugin-logging@4`. On a SQL driver the plugin's migration creates the
`log` table on start, on MySQL, MariaDB, PostgreSQL or SQLite. The migrations can run again
after a run that failed half-way (MySQL keeps the changes it made).

## Register

**Server** (`src/index.ts`):

```ts
import { LoggingPlugin } from "@maxal_studio/kratosjs-plugin-logging";

Panel.make("admin")
  // ...
  .resources([UserResource /* , ... */])
  .plugins([new LoggingPlugin()]);
```

Operations on every resource are logged automatically, including resources that plugins
listed after this one register; there's nothing else to wire up. Sign-ins and the other auth
events are logged too (see below). This is a server-only plugin (no client entry). The Logs
resource is read-only.

For an app that runs its own migrations or builds its own MikroORM config, the package exports
`entities(driver)` and `migrations`.

## What is logged

By default every create, update, delete, action and error, media uploads and deletes, and
auth events.
Each row has the resource, the operation, the record id (all ids in `data.ids`), the user,
the client IP (`ip`, as `req.ip` resolves it: set `panel.http({ trustProxy })` behind a proxy)
and the time. Updates record the **names** of the changed fields (`data.fields`).

Record values are **not** stored unless you ask: everyone who can open the Logs can read
them.

```ts
new LoggingPlugin({
  // add reads ('list', 'listRelated', 'findById') for an access trail; one row per request.
  // add 'reveal' to log every look at a masked field (KratosJs 5.4)
  operations: ["create", "update", "delete", "action", "error", "media", "auth"],
  // store created records, the from/to of changed fields, action form data and results,
  // and the input of failed operations (sensitive fields still [redacted])
  logRecordData: false,
  // delete rows older than this, at start and every 24 hours (default: keep everything)
  retentionDays: 180,
  // more names to redact; list search text and filter values are redacted by default
  redact: { fields: ["nationalId"], params: true },
  // store a keyed hash instead of the value (equal values match, the value is not kept)
  hashFields: ["email"],
  // error rows: 'full' (name, code, status, message, stack) or 'code-only'
  logErrors: "full",
  // or decide per error what is kept (null keeps nothing)
  redactError: (error, { resource, operation }) => ({ name: error.name, code: error.code }),
});
```

### Personal data

Log rows are personal data: they hold user ids, IP addresses, (with `logRecordData`) record
values, and the user agent of media uploads. Set `retentionDays` to what your privacy policy
says, restrict the Logs resource to the staff who need it, and list the fields to redact or
hash. The prune runs in the process (a timer, `unref`'d), deletes 1000 rows per statement, and
can be run by hand: `await plugin.prune()` (`{ olderThan, batchSize }`). `plugin.stop()` stops
the timer. Start does not wait for it. Every instance of the app prunes: they delete the same old
rows, which is harmless (a batch another instance deleted first ends that run).

Rows are written through their own EntityManager fork, outside the request's unit of work
and transaction: logging never flushes what the request left pending, and a row stays
written if the request's transaction is rolled back afterwards.

`data` holds `{ ids }` (create, delete, findById), `{ ids, fields }` (update), `{ count,
params }` (list) or `{ action, ids }` (action); with `logRecordData`, also `records`,
`changes` (`{ from, to }` per field), `formData` and `result`. A list's `params` keep the page,
sort and search fields; the search text and filter values are `[redacted]` unless
`redact: { params: false }`. An action's `result` never holds a file's body: a download is
stored as `{ filename, contentType, bytes }`. A `records`, `changes`, `formData`, `result` or
`input` value over 64 KB is stored as `[truncated]`.

Failures are rows with the operation **`error`** (one Error tab), `data: { operation, action? }`
(the operation that failed), `error` (see `logErrors`; messages and stacks through
`scrubSecrets`) and `{ ids }` in `input` (the redacted request input with `logRecordData`).

### Masked fields

KratosJs 5.4 can mask fields (`static maskedFields = { email: mask.email({ reveal: true }) }`). With `'reveal'` in
`operations`, every look at a value is a row with the operation **`reveal`** (the **Reveal** tab): `userId`, `recordId`, `ip`
and `data: { field, ids }`, never the value. When the reveal asks for something first (`reveal: { form }`, KratosJs 5.5), the
answers are in `data.formData`, with or without `logRecordData` (sensitive names as `[redacted]`). The row is written first: when that fails, the value is not shown.

```ts
new LoggingPlugin({ operations: ["create", "update", "delete", "action", "error", "media", "auth", "reveal"] });
```

With `logRecordData`, masked fields are stored as `[redacted]` in every row (or as a hash, when listed in `hashFields`).

### Auth events

Core's auth events (and the 2FA plugin's) are rows with `resource: 'auth'` and
`operation: 'auth.<event>'` (the **Sign-in** tab): `signed_in`, `sign_in_failed`, `signed_out`,
`challenge_passed`, `challenge_failed`, `session_revoked`, `token_created`, `token_revoked`,
`identity_linked`, `identity_unlinked`, `fresh_auth_passed`, `fresh_auth_failed`, the password
reset and email change events, `oauth_authorized`, `oauth_denied` and `oauth_grant_revoked` (your own
apps signing in through the site, KratosJs 5.4), and `two_factor_*`. `userId` is who acted, `recordId` the user
the event is about (both in `data` as `actorId` and `subjectId` when they differ: an admin's
2FA reset), `ip` the client's. `data` is the event's payload: guard, method, reason codes, token
ids, counts (`sessions`, `tokens`); never a password, a code, a token or a secret (the payload
goes through the same redaction as records). A refused sign-in stores the reason
(`invalid_credentials`, `rate_limited`, …) and `identifier`, an HMAC of the address typed (with a key
derived from the auth secret): attempts on one address can be grouped without storing it.
`authEvents: [...]` picks the events; leave `'auth'` out of `operations` to log none.

The IP is stored only when it is an IP address of up to 64 characters (the column's size);
anything else is stored as `null`, and the row is still written.

Media events are logged via the panel's media lifecycle hooks under the operations
`media.upload`, `media.delete`, and `media.error` (filterable as their own tabs in the
Logs UI). Each row records the user, the resource the file belongs to (if any), the
storage key, and file metadata. Media rows have no `ip`: the media hooks don't carry the
request.

## Sensitive fields

With `logRecordData: true`, logged records, changes, action form data and failed inputs are copied with sensitive fields replaced
by `[redacted]`: any field whose name contains `password`, `passwd`, `passphrase`,
`passcode`, `secret`, `token`, `apikey`, `accesskey`, `signingkey`, `encryptionkey`,
`masterkey`, `receipt`, `privatekey`, `authorization`, `cookie`, `credential`, `sessionid`,
`totp`, `otpcode`, `pincode`, `mfacode`, `authcode`, `securitycode`, `verificationcode`,
`recoverycode`, `backupcode`, `cardnumber` or `accountnumber` (ignoring case, `-` and `_`),
is named `pass`, `hash` or `salt`, or ends in `otp`, `pin`, `cvv`, `cvc`, `ssn`, `iban` or
`jwt`, plus the names in `redact.fields` (`hashFields` are stored as `hmac:<16 hex>`). Objects
nested deeper than 8 levels are stored as `[truncated]`. Logged error messages
and stacks have JWTs, `Bearer`/`Basic` credentials, KratosJs tokens (`kjs_…`), passwords in
URLs, `password=`/`token=`/`code=`/`payload=`-style values (also names ending in a secret word:
`client_secret=`, `id_token=`, `"accessToken":`; and the same JSON keys) and the
duplicate value of unique-constraint errors
(MongoDB `dup key`, MySQL `Duplicate entry`, PostgreSQL `Key (…)=(…)`) replaced too. The
helpers are exported as `redact()`, `isSensitiveField()` and `scrubSecrets()`.
Everyone who can open the **Logs** resource can read the rest, so restrict it to the staff who
need it (for example with the permissions plugin).

## License

[MIT](./LICENSE)
