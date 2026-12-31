# Reliability config schema

`.shipwright/reliability.yml` in a repo declares the services whose reliability signals are read. It is
optional: a repo without it yields nothing.

```yaml
services:
  - storefront-api
  - worker-*
thresholds:
  error_count: 5
```

| Field | Type | Meaning |
|---|---|---|
| `services` | list of strings, at least one | Watched-service name patterns, matched against the whole name. `*` is the only wildcard. |
| `thresholds` | map of name to number (0 or more) | Optional. |

There is no provider setting. Each data kind (metrics, cluster events, logs) is read from the first
configured provider that returns data, in a fixed order, and the result names it and lists what was
skipped. A provider is configured when its credentials are in the environment. Logs come from Sentry
(`SENTRY_ORG`, `SENTRY_AUTH_TOKEN`, optional `SENTRY_BASE_URL`), matching a watched pattern against a
log's `service` attribute or its project slug, over the last 24 hours. No provider supplies metrics or
cluster events yet.

`service` must be an attribute on the log itself. The Sentry JavaScript SDK does not copy scope tags onto
logs, so a service that sets `service` only as a tag matches by project slug alone, and in a shared
project it reads as `no data`. Set the attribute once where the service initialises Sentry:

```ts
Sentry.getGlobalScope().setAttribute("service", "worker-a");
```

`pattern-check` fails a file that does not match [the JSON Schema](schemas/reliability.schema.json).
