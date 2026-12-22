# Spec: Datadog and wider observability support in patrols

## Goal
Make error patrol, environments patrol and agent readiness accept and correctly detect common
observability providers (Datadog first, plus the Grafana stack, New Relic and PostHog) across
logging, metrics, tracing and error reporting.

## Requirements
- Environments scan and agent readiness recognise Datadog, Grafana stack (OTel, Loki, Tempo,
  Mimir, Alloy), New Relic and PostHog per category, with no false positives from multi-purpose
  vendors (e.g. PostHog used only for product analytics).
- Error patrol supports a Datadog Error Tracking backend alongside Sentry, selected by which
  credentials are configured. Sentry gains a configurable base URL.
- Grafana is detector-only; it is not an error-patrol backend in this session.

## Out of scope
Rollbar, Bugsnag, Honeybadger, AppSignal and other patrol backends until a real user needs one.
