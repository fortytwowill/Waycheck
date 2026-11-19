# Sentry as an optional operator credential

Waycheck reports errors to Sentry when the platform operator sets `SENTRY_DSN`. The DSN is held by the platform operator in the environment, not per Company. Like email in `0009-resend-over-smtp-for-email.md` this narrows `0001-companies-supply-their-own-service-keys.md` rather than reversing it: an error belongs to the installation, not to one Company, and the reporter must be running before the database that would hold a Company's key is reachable. Unset, the SDK never starts and nothing leaves the machine.

The SDK is a passive sink: no default integrations, no module patching, and every data-collection category off, so it receives only what `src/server/error-reporting.ts` hands it — the same lines and fields the log writes, with the log's own masking and redaction applied (invariant 7, as it applies to the log). Sentry never decides whether a process exits: a crash is reported first, then the process exits with the code it would have exited with anyway.

Browser errors and performance traces are not reported. Tracing has its own opt-in path (`OTEL_EXPORTER_OTLP_ENDPOINT`). Either is a later decision.
