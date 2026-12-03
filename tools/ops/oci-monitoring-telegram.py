#!/usr/bin/env python3
"""
Nightlines 1.3.0 — OCI Monitoring, ONS Alerts & Telegram Webhook Helper.

Security rules:
- Zero hardcoded tokens, chat IDs, OCIDs, fingerprints, or live hostnames.
- Reads secrets exclusively from environment variables (or a chmod 600 env file).
- Never prints token/OCID values to stdout/stderr/logs.
- Dry-run by default on mutating subcommands (`apply`, `publish-metrics`).
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import stat
import sys
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any


NAMESPACE = "nightlines_ops"
DEFAULT_TOPIC_NAME = "nightlines-ops-alerts"


def redact_ocid(value: str | None) -> str:
    s = str(value or "").strip()
    if not s:
        return "<unset>"
    if "." in s:
        head = s.split(".")[0]
        return f"{head}.<redacted>"
    return "<redacted>"


def load_env_file_if_given(env_file: str | None) -> None:
    if not env_file:
        return
    p = Path(env_file).expanduser().resolve()
    if not p.is_file():
        raise FileNotFoundError(f"Env file not found: {p}")
    mode = stat.S_IMODE(p.stat().st_mode)
    if mode & 0o077:
        raise PermissionError(f"Refusing env file with group/world permissions ({oct(mode)}): {p}. Run chmod 600.")
    for raw in p.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        k = k.strip()
        v = v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v


def normalize_oci_home(oci_config_path: str) -> str:
    resolved = Path(oci_config_path).expanduser().resolve()
    # If config is /home/ubuntu/.oci/config, ensure ~ expands to /home/ubuntu even under sudo.
    if resolved.parent.name == ".oci":
        os.environ["HOME"] = str(resolved.parent.parent)
    return str(resolved)


def build_alarm_specs(compartment_id: str, topic_id: str) -> list[dict[str, Any]]:
    return [
        {
            "display_name": "nightlines-worker-health-down",
            "compartment_id": compartment_id,
            "metric_compartment_id": compartment_id,
            "namespace": NAMESPACE,
            "query": "WorkerHealthOk[1m].min() < 1",
            "severity": "CRITICAL",
            "pending_duration": "PT2M",
            "repeat_notification_duration": "PT30M",
            "is_enabled": True,
            "destinations": [topic_id],
            "body": "Nightlines Worker /health check failed (WorkerHealthOk < 1 for 2m).",
            "message_format": "ONS_OPTIMIZED",
        },
        {
            "display_name": "nightlines-tunnel-down",
            "compartment_id": compartment_id,
            "metric_compartment_id": compartment_id,
            "namespace": NAMESPACE,
            "query": "TunnelReadyConnections[1m].min() < 1",
            "severity": "CRITICAL",
            "pending_duration": "PT2M",
            "repeat_notification_duration": "PT30M",
            "is_enabled": True,
            "destinations": [topic_id],
            "body": "Cloudflare Tunnel readyConnections dropped to 0 on VPS.",
            "message_format": "ONS_OPTIMIZED",
        },
        {
            "display_name": "nightlines-vps-resource-quota",
            "compartment_id": compartment_id,
            "metric_compartment_id": compartment_id,
            "namespace": "oci_computeagent",
            "query": "CpuUtilization[5m].mean() > 85 || MemoryUtilization[5m].mean() > 88",
            "severity": "WARNING",
            "pending_duration": "PT10M",
            "repeat_notification_duration": "PT2H",
            "is_enabled": True,
            "destinations": [topic_id],
            "body": "Oracle VPS CPU (>85%) or Memory (>88%) utilization elevated.",
            "message_format": "ONS_OPTIMIZED",
        },
        {
            "display_name": "nightlines-vps-disk-high",
            "compartment_id": compartment_id,
            "metric_compartment_id": compartment_id,
            "namespace": NAMESPACE,
            "query": "DiskUsedPct[5m].max() > 85",
            "severity": "WARNING",
            "pending_duration": "PT5M",
            "repeat_notification_duration": "PT4H",
            "is_enabled": True,
            "destinations": [topic_id],
            "body": "Oracle VPS root filesystem usage exceeded 85%.",
            "message_format": "ONS_OPTIMIZED",
        },
        {
            "display_name": "nightlines-oci-idle-reclaim-guard",
            "compartment_id": compartment_id,
            "metric_compartment_id": compartment_id,
            "namespace": "oci_computeagent",
            "query": "CpuUtilization[1h].percentile(.95) < 20",
            "severity": "INFO",
            "pending_duration": "PT12H",
            "repeat_notification_duration": "P1D",
            "is_enabled": True,
            "destinations": [topic_id],
            "body": "OCI Always Free idle-reclamation watch: 95th percentile CPU < 20% for 12h.",
            "message_format": "ONS_OPTIMIZED",
        },
    ]


def cmd_setup_plan(args: argparse.Namespace) -> int:
    has_webhook = bool(os.environ.get("OCI_ALERT_WEBHOOK_URL", "").strip())
    has_tg = bool(os.environ.get("TELEGRAM_BOT_TOKEN", "").strip() and os.environ.get("TELEGRAM_CHAT_ID", "").strip())
    alarms = build_alarm_specs("<OCI_COMPARTMENT_OCID>", "<OCI_ONS_TOPIC_OCID>")
    plan = {
        "ok": True,
        "mode": "plan-only",
        "topic": {
            "name": args.topic_name,
            "description": "Nightlines observability & uptime alerts",
        },
        "subscription": {
            "protocol": "HTTPS",
            "endpoint_env": "OCI_ALERT_WEBHOOK_URL",
            "endpoint_configured": has_webhook,
            "note": "Point OCI_ALERT_WEBHOOK_URL to a lightweight Worker/relay that formats ONS JSON and forwards to Telegram Bot API.",
        },
        "telegram_runtime_env": {
            "TELEGRAM_BOT_TOKEN_set": bool(os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()),
            "TELEGRAM_CHAT_ID_set": bool(os.environ.get("TELEGRAM_CHAT_ID", "").strip()),
            "ready": has_tg,
        },
        "custom_metric_namespace": NAMESPACE,
        "alarms": [
            {
                "display_name": a["display_name"],
                "namespace": a["namespace"],
                "query": a["query"],
                "severity": a["severity"],
                "pending_duration": a["pending_duration"],
            }
            for a in alarms
        ],
    }
    print(json.dumps(plan, indent=2))
    return 0


def cmd_notify_telegram(args: argparse.Namespace) -> int:
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not token or not chat_id:
        print(
            json.dumps(
                {
                    "ok": False,
                    "skipped": True,
                    "reason": "TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not set in environment",
                }
            )
        )
        return 0

    text = f"[{args.severity}] {args.title}\n{args.message}".strip()
    payload = json.dumps(
        {
            "chat_id": chat_id,
            "text": text[:4000],
            "disable_web_page_preview": True,
        }
    ).encode("utf-8")
    url = f"https://api.telegram.org/bot{token}/sendMessage"
    req = urllib.request.Request(url, data=payload, headers={"content-type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            body = json.loads(resp.read().decode("utf-8"))
            print(json.dumps({"ok": bool(body.get("ok")), "status": resp.status}))
            return 0 if body.get("ok") else 1
    except urllib.error.HTTPError as exc:
        print(json.dumps({"ok": False, "status": exc.code, "error": "Telegram API HTTP error"}))
        return 1
    except Exception as exc:
        print(json.dumps({"ok": False, "error": type(exc).__name__}))
        return 1


def cmd_publish_metrics(args: argparse.Namespace) -> int:
    now_iso = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    compartment = os.environ.get("OCI_COMPARTMENT_ID", "").strip() or "<OCI_COMPARTMENT_OCID>"
    datapoints = [{"timestamp": now_iso, "value": float(args.worker_ok), "count": 1}]
    metrics = [
        {
            "namespace": NAMESPACE,
            "compartmentId": compartment,
            "name": "WorkerHealthOk",
            "dimensions": {"host": args.host_label, "target": "worker-test"},
            "datapoints": datapoints,
        },
        {
            "namespace": NAMESPACE,
            "compartmentId": compartment,
            "name": "TunnelReadyConnections",
            "dimensions": {"host": args.host_label},
            "datapoints": [{"timestamp": now_iso, "value": float(args.tunnel_conns), "count": 1}],
        },
        {
            "namespace": NAMESPACE,
            "compartmentId": compartment,
            "name": "DiskUsedPct",
            "dimensions": {"host": args.host_label},
            "datapoints": [{"timestamp": now_iso, "value": float(args.disk_pct), "count": 1}],
        },
        {
            "namespace": NAMESPACE,
            "compartmentId": compartment,
            "name": "HostLoad1m",
            "dimensions": {"host": args.host_label},
            "datapoints": [{"timestamp": now_iso, "value": float(args.load1), "count": 1}],
        },
    ]

    if not args.apply:
        sanitized = [{**m, "compartmentId": redact_ocid(m["compartmentId"])} for m in metrics]
        print(json.dumps({"ok": True, "dry_run": True, "metrics": sanitized}, indent=2))
        return 0

    import oci  # type: ignore

    cfg_path = normalize_oci_home(args.oci_config)
    cfg = oci.config.from_file(cfg_path)
    real_compartment = os.environ.get("OCI_COMPARTMENT_ID", "").strip() or cfg.get("tenancy")
    region = cfg.get("region", "eu-frankfurt-1")
    endpoint = f"https://telemetry-ingestion.{region}.oraclecloud.com"
    client = oci.monitoring.MonitoringClient(cfg, service_endpoint=endpoint)
    metric_objs = []
    for m in metrics:
        metric_objs.append(
            oci.monitoring.models.MetricDataDetails(
                namespace=m["namespace"],
                compartment_id=real_compartment,
                name=m["name"],
                dimensions=m["dimensions"],
                datapoints=[
                    oci.monitoring.models.Datapoint(
                        timestamp=dt.datetime.now(dt.timezone.utc),
                        value=m["datapoints"][0]["value"],
                        count=1,
                    )
                ],
            )
        )
    resp = client.post_metric_data(oci.monitoring.models.PostMetricDataDetails(metric_data=metric_objs))
    print(json.dumps({"ok": True, "dry_run": False, "failed_count": getattr(resp.data, "failed_metrics_count", 0)}))
    return 0


def cmd_apply(args: argparse.Namespace) -> int:
    webhook_url = os.environ.get("OCI_ALERT_WEBHOOK_URL", "").strip()
    if not args.confirm:
        print(
            json.dumps(
                {
                    "ok": True,
                    "dry_run": True,
                    "message": "Pass --confirm to create OCI ONS topic, subscription, and alarms.",
                    "topic_name": args.topic_name,
                    "webhook_configured": bool(webhook_url),
                    "alarm_count": len(build_alarm_specs("<OCI_COMPARTMENT_OCID>", "<OCI_ONS_TOPIC_OCID>")),
                },
                indent=2,
            )
        )
        return 0

    import oci  # type: ignore

    cfg_path = normalize_oci_home(args.oci_config)
    cfg = oci.config.from_file(cfg_path)
    compartment = os.environ.get("OCI_COMPARTMENT_ID", "").strip() or cfg["tenancy"]

    cp_client = oci.ons.NotificationControlPlaneClient(cfg)
    dp_client = oci.ons.NotificationDataPlaneClient(cfg)
    mon_client = oci.monitoring.MonitoringClient(cfg)

    existing_topics = cp_client.list_topics(compartment_id=compartment, name=args.topic_name).data
    if existing_topics:
        topic_id = existing_topics[0].topic_id
        topic_action = "reused"
    else:
        created = cp_client.create_topic(
            oci.ons.models.CreateTopicDetails(
                name=args.topic_name,
                compartment_id=compartment,
                description="Nightlines observability & uptime alerts",
            )
        ).data
        topic_id = created.topic_id
        topic_action = "created"

    sub_status = "skipped_no_OCI_ALERT_WEBHOOK_URL"
    if webhook_url:
        subs = dp_client.list_subscriptions(compartment_id=compartment, topic_id=topic_id).data
        if not any(s.protocol == "HTTPS" and s.endpoint == webhook_url for s in subs):
            dp_client.create_subscription(
                oci.ons.models.CreateSubscriptionDetails(
                    topic_id=topic_id,
                    compartment_id=compartment,
                    protocol="HTTPS",
                    endpoint=webhook_url,
                )
            )
            sub_status = "created"
        else:
            sub_status = "reused"

    existing_alarms = {a.display_name: a for a in mon_client.list_alarms(compartment_id=compartment).data}
    alarm_results = []
    for spec in build_alarm_specs(compartment, topic_id):
        name = spec["display_name"]
        if name in existing_alarms:
            alarm_results.append({"name": name, "action": "exists"})
            continue
        mon_client.create_alarm(oci.monitoring.models.CreateAlarmDetails(**spec))
        alarm_results.append({"name": name, "action": "created"})

    print(
        json.dumps(
            {
                "ok": True,
                "dry_run": False,
                "topic_name": args.topic_name,
                "topic_action": topic_action,
                "topic_id": redact_ocid(topic_id),
                "subscription": sub_status,
                "alarms": alarm_results,
            },
            indent=2,
        )
    )
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Nightlines OCI Monitoring & Telegram alert setup helper")
    p.add_argument("--env-file", default=None, help="Optional chmod 600 env file with runtime secrets")
    p.add_argument("--oci-config", default=os.environ.get("OCI_CONFIG_FILE", "~/.oci/config"))
    sub = p.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("setup-plan", help="Print OCI Monitoring + Telegram setup plan (read-only)")
    sp.add_argument("--topic-name", default=DEFAULT_TOPIC_NAME)

    ap = sub.add_parser("apply", help="Create OCI ONS topic/subscription/alarms (dry-run unless --confirm)")
    ap.add_argument("--topic-name", default=DEFAULT_TOPIC_NAME)
    ap.add_argument("--confirm", action="store_true", help="Execute live OCI API creation")

    pm = sub.add_parser("publish-metrics", help="Build or publish custom Nightlines metrics to OCI Monitoring")
    pm.add_argument("--host-label", default="oracle-amd-fr1")
    pm.add_argument("--worker-ok", type=int, default=1)
    pm.add_argument("--tunnel-conns", type=int, default=4)
    pm.add_argument("--disk-pct", type=float, default=27.0)
    pm.add_argument("--load1", type=float, default=0.2)
    pm.add_argument("--apply", action="store_true", help="Send metrics to OCI Monitoring ingestion endpoint")

    nt = sub.add_parser("notify-telegram", help="Send alert via Telegram Bot API using env vars")
    nt.add_argument("--severity", default="INFO")
    nt.add_argument("--title", default="Nightlines Alert")
    nt.add_argument("--message", required=True)
    return p


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    load_env_file_if_given(args.env_file)

    if args.cmd == "setup-plan":
        return cmd_setup_plan(args)
    if args.cmd == "apply":
        return cmd_apply(args)
    if args.cmd == "publish-metrics":
        return cmd_publish_metrics(args)
    if args.cmd == "notify-telegram":
        return cmd_notify_telegram(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
