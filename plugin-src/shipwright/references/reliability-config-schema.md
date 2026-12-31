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
configured provider that returns data (or, for cluster events, shows there is none), in a fixed order,
and the result names it and lists what was skipped. A provider is configured when its settings are in the environment. Logs come from Sentry
(`SENTRY_ORG`, `SENTRY_AUTH_TOKEN`, optional `SENTRY_BASE_URL`), matching a watched pattern against a
log's `service` attribute or its project slug, over the last 24 hours. Metrics and cluster events come
from [Google Cloud](#google-cloud-metrics-and-cluster-events).

`service` must be an attribute on the log itself. The Sentry JavaScript SDK does not copy scope tags onto
logs, so a service that sets `service` only as a tag matches by project slug alone, and in a shared
project it reads as `no data`. Set the attribute once where the service initialises Sentry:

```ts
Sentry.getGlobalScope().setAttribute("service", "worker-a");
```

## Google Cloud metrics and cluster events

Reads GKE workloads over the last 24 hours. Container application logs are never read.

| Env var | Needed for | Meaning |
|---|---|---|
| `GOOGLE_CLOUD_PROJECT` | both | Project id of the cluster. |
| `GOOGLE_MONITORING_BASE_URL` | metrics | Base URL for the Cloud Monitoring API (`monitoring.googleapis.com`). |
| `GOOGLE_LOGGING_BASE_URL` | cluster events | Base URL for the Cloud Logging API (`logging.googleapis.com`). |
| `GOOGLE_LOG_VIEW` | optional | Log view to read events through: `projects/P/locations/L/buckets/B/views/V`. Unset reads the whole project. |

A kind is unavailable unless the project id and its base URL are both set. The provider sends no
credential, so each base URL must be a credential broker route that adds `Authorization`. A path prefix
in the URL is kept.

### Broker route rules

| Method | Path under the base URL | Base URL |
|---|---|---|
| `GET` | `/v3/projects/{project}/timeSeries` | `GOOGLE_MONITORING_BASE_URL` |
| `POST` | `/v2/entries:list` | `GOOGLE_LOGGING_BASE_URL` |

### Access

- Metrics: Monitoring Viewer (`roles/monitoring.viewer`).
- Cluster events: a log view that includes cluster events and excludes container logs (view filter
  `log_id("events")`), with `roles/logging.viewAccessor` granted on that view only, and
  `GOOGLE_LOG_VIEW` naming it. The grant applies only to reads that name the view.

The query is restricted to `logName="projects/{project}/logs/events"`. A route rule on method and path
cannot see that, so the log view is what stops the credential itself from reading container logs.

### Metrics

One sample per watched service and metric, across all its pods, containers, namespaces and clusters.

| Metric | Value | Source (`kubernetes.io/`) |
|---|---|---|
| `restart_count` | Restarts in the window (count), summed. | `container/restart_count` |
| `memory_limit_utilization` | Highest non-evictable memory use as a fraction of the limit (0 to 1). | `container/memory/limit_utilization` |
| `volume_utilization` | Fullest volume as a fraction of its capacity (0 to 1). | `pod/volume/utilization` |

### Events

Reasons `Evicted`, `OOMKilling`, `OOMKilled` and, for a failed liveness probe only, `Unhealthy`,
newest first. A message is passed on as the cluster wrote it, and a probe failure message can quote
the probe's response.

Readiness and startup probe failures are normal during a rollout, so they are neither read nor
counted. A startup probe that keeps failing restarts the container, which `restart_count` reports.

When no watched service has such an event, one event of any kind is read from the same log. If there is
one, the services count as healthy and their open event findings can resolve. If the log or log view
holds nothing, the read is `no data` and those findings stay open.

**Limitation:** GKE reports most out-of-memory kills as a Node event (`OOMKilling`) that names no pod.
It cannot be attributed to a service, so it is left out. Read `restart_count` and
`memory_limit_utilization` for a service's memory trouble.

### Matching a service

A watched pattern is matched against the workload name (the pod name without its Deployment,
StatefulSet, DaemonSet, Job or CronJob suffix), then the container name where the data has one. A full
pod name matches only when listed exactly, without `*`.

`pattern-check` fails a file that does not match [the JSON Schema](schemas/reliability.schema.json).

## Default thresholds

The reliability step of `error-scan` records a finding when a service's value is at or above the
threshold. Set a name under `thresholds` to override it for this repo; an unknown name is reported
and ignored.

| Name | Default | Value compared |
|---|---|---|
| `restart_count` | 3 | `restart_count` metric |
| `memory_limit_utilization` | 0.9 | `memory_limit_utilization` metric (0 to 1) |
| `volume_utilization` | 0.85 | `volume_utilization` metric (0 to 1) |
| `eviction_count` | 1 | `Evicted` events |
| `oom_kill_count` | 1 | `OOMKilling` and `OOMKilled` events |
| `unhealthy_count` | 5 | `Unhealthy` events for a failed liveness probe only |
| `error_count` | 10 | log entries of severity `error` or `fatal` |
