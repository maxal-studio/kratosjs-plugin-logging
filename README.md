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

Version 4 needs `@maxal_studio/kratosjs` `^4.0.0`. For KratosJs 3, install
`@maxal_studio/kratosjs-plugin-logging@3`. On a SQL driver the plugin's migration creates the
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

Operations on the resources registered on the panel are logged automatically — there's
nothing else to wire up. This is a server-only plugin (no client entry).

## What is logged

By default every create, update, delete, action and error, and media uploads and deletes.
Each row has the resource, the operation, the record id (all ids in `data.ids`), the user,
the client IP (`ip`, as `req.ip` resolves it: set `panel.http({ trustProxy })` behind a proxy)
and the time. Updates record the **names** of the changed fields (`data.fields`).

Record values are **not** stored unless you ask: everyone who can open the Logs can read
them.

```ts
new LoggingPlugin({
  // add reads ('list', 'listRelated', 'findById') for an access trail; one row per request
  operations: ["create", "update", "delete", "action", "error", "media"],
  // store created records, the from/to of changed fields, action form data and results,
  // and the input of failed operations (sensitive fields still [redacted])
  logRecordData: false,
});
```

Rows are written through their own EntityManager fork, outside the request's unit of work
and transaction: logging never flushes what the request left pending, and a row stays
written if the request's transaction is rolled back afterwards.

`data` holds `{ ids }` (create, delete, findById), `{ ids, fields }` (update), `{ count,
params }` (list) or `{ action, ids }` (action); with `logRecordData`, also `records`,
`changes` (`{ from, to }` per field), `formData` and `result`. Error rows keep `{ ids }` in
`input` (the redacted request input with `logRecordData`).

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
`jwt`. Objects nested deeper than 8 levels are stored as `[truncated]`. Logged error messages
and stacks have JWTs, `Bearer`/`Basic` credentials, passwords in URLs,
`password=`/`token=`-style values and the duplicate value of unique-constraint errors
(MongoDB `dup key`, MySQL `Duplicate entry`, PostgreSQL `Key (…)=(…)`) replaced too. The
helpers are exported as `redact()`, `isSensitiveField()` and `scrubSecrets()`.
Everyone who can open the **Logs** resource can read the rest, so restrict it to the staff who
need it (for example with the permissions plugin).

## License

[MIT](./LICENSE)
