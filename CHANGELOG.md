# Changelog

## 4.0.0

For KratosJs 4 (`@maxal_studio/kratosjs` `^4.0.0`). For KratosJs 3, stay on `3.x`.

### Action needed

- Upgrade `@maxal_studio/kratosjs` to `^4.0.0` together with this plugin.
- Rows written before this version may hold password hashes or submitted passwords in `data` and `input`. Clear or scrub them if the Logs are readable by staff who should not see those.

### Security

- Sensitive fields are stored as `[redacted]` in logged records, action form data and failed inputs: names containing `password`, `passwd`, `secret`, `token`, `apikey`, `receipt` or `privatekey`, or named `pass`, `hash`, `otp`, `pin` or `salt`. Before, listing users logged their password hashes, and a failed create or update logged the submitted password.

### Added

- `redact()` and `isSensitiveField()` are exported.
- Tests for media logging and redaction.

### Documentation

- README: the database note and the redaction rules.
