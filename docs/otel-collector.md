# Collect ForgeHands metrics with OpenTelemetry

## Scope

This collects **metrics only, not traces or logs**. The OpenTelemetry Collector scrapes the existing Prometheus `GET /metrics` endpoint in ForgeHands Direct Mode and forwards the samples as OTLP metrics. Webhook Mode does not serve this endpoint. This setup does not require ForgeHands to export OTLP itself or change its runtime configuration beyond keeping the metrics endpoint authenticated.

## Network reachability

Run the Collector where it can reach both ForgeHands and the OTLP destination. In the example, `forgehands:8080` is the Compose service address on a shared Docker network. Adjust it for your deployment. Compose publishes the port on host loopback by default; `127.0.0.1` inside the Collector container refers to that container, not the host or ForgeHands. If the Collector cannot join the service network, use an internal HTTPS reverse proxy and change `scheme` to `https` and the target to the proxy hostname and port. Use TLS on hops that leave a trusted isolated network; bearer credentials are readable over plain HTTP.

The example uses OTLP over HTTP (commonly port 4318). The Collector must be able to resolve and connect to that destination. Port 4317 is commonly used for OTLP/gRPC and is not the endpoint for this HTTP exporter.

## Collector configuration

Save this as `otelcol.yaml`. The example pins the Collector Contrib distribution to `0.116.1`, which includes the Prometheus receiver.

```yaml
receivers:
  prometheus:
    config:
      scrape_configs:
        - job_name: forgehands
          scheme: http
          metrics_path: /metrics
          scrape_interval: 30s
          static_configs:
            - targets: ["forgehands:8080"]
          authorization:
            type: Bearer
            credentials: "${env:STATUS_TOKEN}"
processors:
  batch:
exporters:
  otlphttp:
    endpoint: "${env:OTLP_ENDPOINT}"
service:
  pipelines:
    metrics:
      receivers: [prometheus]
      processors: [batch]
      exporters: [otlphttp]
```

Supply the ForgeHands `STATUS_TOKEN` (at least 16 characters) to the Collector through its environment, or replace `credentials` with `credentials_file` pointing to a mounted secret. Do not write the token into YAML, commit it, or enable `STATUS_PUBLIC=1` for this setup.

Set `OTLP_ENDPOINT` to the backend's base HTTP URL, for example `https://collector.example.internal:4318`. The exporter appends `/v1/metrics`, so do not include it in the base URL.

## Running it

With both environment variables already set, attach the Collector to the same trusted Docker network as ForgeHands. Replace `<forgehands-network>` with your network name.

```sh
docker run --rm --network '<forgehands-network>' \
  -e STATUS_TOKEN -e OTLP_ENDPOINT \
  -v "$PWD/otelcol.yaml:/etc/otelcol-contrib/config.yaml:ro" \
  otel/opentelemetry-collector-contrib:0.116.1
```

No published Collector port is needed: the Prometheus receiver scrapes ForgeHands and the exporter opens the connection to the backend.

## Troubleshooting

- **Connection refused or target not found:** check container DNS, the selected network, the port and the target's HTTP or HTTPS scheme.
- **401 from ForgeHands:** check that the Collector receives the same `STATUS_TOKEN` as ForgeHands and that an internal proxy forwards the Authorization header. An empty or invalid token must not return metrics.
- **Export fails:** check the OTLP HTTP base URL, TLS trust and any authentication required by your metrics backend. The scrape token is only for ForgeHands; it is not sent to the OTLP backend.

## Verified behaviour

Verified with `otel/opentelemetry-collector-contrib:0.116.1` against ForgeHands Direct Mode on a private Docker network.
Direct `GET /metrics` requests with no token and a wrong bearer token each returned `401`; the test bearer token `test-token-0123456789` returned `200` and `forgehands_*` metrics.
The Collector using this guide's Prometheus receiver config and `debug` exporter logged a `forgehands_infra_failures_total` metric with the test token.
With a wrong or unset `STATUS_TOKEN`, Collector logged failed Prometheus scrapes; the endpoint rejects both credentials with `401`.
