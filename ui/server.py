#!/usr/bin/env python3
"""
NIOXON Edge Server Setup & Management Web UI Backend
Zero-dependency Python 3 server with PIN auth, HttpOnly sessions, CSRF protection,
strict input validation, and safe subprocess execution.
"""

import argparse
import fcntl
import glob
import hmac
import ipaddress
import json
import os
import pty
import re
import secrets
import select
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import termios
import threading
import time
import urllib.parse
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

UI_DIR = Path(__file__).resolve().parent
BASE_DIR = Path(os.environ.get("NIOXON_BASE_DIR", UI_DIR.parent)).resolve()
CONFIG_DIR = BASE_DIR / "config"
RUNTIME_ENV = CONFIG_DIR / "runtime.env"
STATE_FILE = CONFIG_DIR / "state.log"
FAILED_STEP_FILE = CONFIG_DIR / "failed.step"
LOG_FILE = CONFIG_DIR / "provision.log"
CLONE_HISTORY_FILE = CONFIG_DIR / "clone_history.json"
CLONE_KEY_FILE = CONFIG_DIR / "clone_id_ed25519"
WIFI_NETPLAN_FILE = Path("/etc/netplan/60-nioxon-wifi.yaml")
NIOXON_BIN = BASE_DIR / "bin" / "nioxon"
OTT_API_DIR = Path("/var/www/nioxplay/api")
FRONTEND_DIR = Path("/var/www/nioxplay/frontend")

DEFAULT_SETUP_PIN = "NioxPlay@1605@Setup"
SESSION_TTL_SECONDS = 1800  # 30 minutes
MAX_BODY_BYTES = 64 * 1024  # 64 KB
MAX_LOGIN_ATTEMPTS = 5
LOCKOUT_SECONDS = 60

ALL_STEPS = [
    ("00-system", "System base & packages", 1),
    ("01-security", "Firewall, SSH & Fail2ban", 1),
    ("02-network-manager", "NetworkManager & Wi-Fi tools", 1),
    ("03-nginx", "Nginx core web server", 1),
    ("03b-local-cdn", "Zero-buffering HLS CDN engine", 1),
    ("04-php", "PHP 8.3 & Composer", 1),
    ("05-mysql", "MySQL 8 & security hardening", 1),
    ("06-node", "Node.js 20 LTS & PM2", 1),
    ("07-redis", "Redis caching engine", 1),
    ("08-supervisor", "Supervisor process manager", 1),
    ("09-ssl", "Local CA & Wildcard SSL", 1),
    ("10-lan", "EAP225 LAN & USB Wi-Fi WAN", 2),
    ("11-dns", "Captive DNS & DHCP", 2),
    ("12-redirect", "Captive portal landing & probes", 2),
    ("13-ott-api", "NioxPlay OTT API (Laravel)", 2),
    ("14-niox-play", "NioxPlay Frontend (Vue SPA)", 2),
    ("15-monitoring", "API health watchdog", 2),
    ("16-maintenance", "Logrotate & disk maintenance", 2),
]
ALLOWED_STEP_IDS = {step_id for step_id, _, _ in ALL_STEPS}

ALLOWED_ACTIONS = {
    "install": ["install", "-y"],
    "resume": ["resume", "-y"],
    "retry": ["retry", "-y"],
    "rollback_last": ["rollback"],
    "rollback_all": ["rollback", "all"],
    "deploy": ["deploy"],
    "restart": ["restart"],
    "backup": ["backup"],
    "doctor": ["doctor"],
}

IFACE_RE = re.compile(r"^[a-zA-Z0-9_.-]{1,20}$")
SSH_USER_RE = re.compile(r"^[a-z_][a-z0-9_-]{0,31}$")
DOMAIN_RE = re.compile(r"^[a-z0-9](?:[a-z0-9.-]{0,61}[a-z0-9])?$")
PROJECT_RE = re.compile(r"^[a-zA-Z0-9_-]{1,32}$")
SOURCE_URL_RE = re.compile(r"^(https?://|/|~)[a-zA-Z0-9._/~:-]{1,250}$")
ANSI_RE = re.compile(r"\x1b\[[0-9;]*[a-zA-Z]|\r")
RSYNC_PROG_RE = re.compile(r"(\d[\d,]*)\s+(\d{1,3})%\s+(\S+/s)")
SYNC_ITEM_RE = re.compile(r"^\[(\d+)/(\d+)\s+(\d{1,3})%\]\s*(.+)$")
SYNC_DETAIL_RE = re.compile(
    r"speed=([^|]+?)\s*\|\s*dl=(\d+)\s*\(([^)]+)\)\s*\|\s*cached=(\d+)\s*\|\s*fail=(\d+)"
)

STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
    "/sync-panel.js": ("sync-panel.js", "application/javascript; charset=utf-8"),
    "/library-panel.js": ("library-panel.js", "application/javascript; charset=utf-8"),
    "/manifest.webmanifest": ("manifest.webmanifest", "application/manifest+json; charset=utf-8"),
    "/sw.js": ("sw.js", "application/javascript; charset=utf-8"),
    "/assets/logo-full.png": ("assets/logo-full.png", "image/png"),
    "/assets/logo-icon.png": ("assets/logo-icon.png", "image/png"),
    "/assets/pwa-icon-192.png": ("assets/pwa-icon-192.png", "image/png"),
    "/assets/pwa-icon-512.png": ("assets/pwa-icon-512.png", "image/png"),
    "/assets/apple-touch-icon.png": ("assets/apple-touch-icon.png", "image/png"),
}
QR_POSTER_FILE = CONFIG_DIR / "qr_poster.json"
AUTO_SYNC_FILE = CONFIG_DIR / "auto_sync.json"
AUTO_SYNC_STATE_FILE = CONFIG_DIR / "auto_sync_state.json"
AUTO_SYNC_LOG_FILE = CONFIG_DIR / "auto_sync.log"
AUTO_SYNC_CRON_FILE = Path("/etc/cron.d/nioxon-auto-sync")
AUTO_SYNC_BIN = BASE_DIR / "bin" / "nioxon-auto-sync"

state_lock = threading.RLock()
master_info_lock = threading.Lock()
master_info_cache = {
    "data": None,
    "updated_at": 0.0,
    "refreshing": False,
}
sessions = {}  # sid -> {"csrf": str, "expires": float}
login_failures = {}  # client_ip -> {"count": int, "locked_until": float}
job_state = {
    "running": False,
    "action": None,
    "started_at": None,
    "finished_at": None,
    "exit_code": None,
    "output": "",
}
clone_state = {
    "running": False,
    "target_ip": "",
    "target_mac": "",
    "target_host": "",
    "phase": "Idle",
    "percent": 0,
    "transfer_stats": "",
    "started_at": None,
    "finished_at": None,
    "exit_code": None,
    "error": "",
    "log": "",
}
sync_state = {
    "running": False,
    "mode": "",
    "phase": "idle",
    "percent": 0,
    "current_item": "Idle",
    "speed": "0 B/s",
    "downloaded_count": 0,
    "downloaded_bytes": "0 B",
    "cached_count": 0,
    "failed_count": 0,
    "done_items": 0,
    "total_items": 0,
    "pid": None,
    "summary": "",
    "started_at": None,
    "finished_at": None,
    "exit_code": None,
    "log": "",
}


def clean_ansi(text: str) -> str:
    return ANSI_RE.sub("", text)


def redact_secrets(text: str, env_map: dict) -> str:
    cleaned = clean_ansi(text)
    for secret_key in ("GITHUB_PAT", "WIFI_PASSWORD"):
        secret_val = env_map.get(secret_key, "")
        if secret_val and len(secret_val) >= 3:
            cleaned = cleaned.replace(secret_val, "***REDACTED***")
    return cleaned


def parse_runtime_env() -> dict:
    data = {
        "PROJECT_NAME": "nioxon",
        "SITE_DOMAIN": "nioxplay.lan",
        "LAN_IFACE": "",
        "LAN_IP": "192.168.1.2",
        "LAN_NETMASK": "24",
        "WIFI_IFACE": "",
        "WIFI_SSID": "",
        "WIFI_PASSWORD": "",
        "ENABLE_DHCP": "true",
        "APP_SOURCE_TYPE": "git",
        "API_SOURCE_VALUE": "https://github.com/nioxon/nioxplay-ott-node-server-api",
        "FRONTEND_SOURCE_VALUE": "https://github.com/nioxon/niox-play",
        "GITHUB_PAT": "",
    }
    if not RUNTIME_ENV.is_file():
        return data

    try:
        raw_lines = RUNTIME_ENV.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return data

    for line in raw_lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        key, raw_val = stripped.split("=", 1)
        key = key.strip()
        if key not in data:
            continue
        try:
            parsed = shlex.split(raw_val)
            data[key] = parsed[0] if parsed else ""
        except ValueError:
            data[key] = raw_val.strip().strip('"').strip("'")
    return data


def save_runtime_env(new_cfg: dict) -> None:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(CONFIG_DIR, 0o750)
    except OSError:
        pass

    ordered_keys = [
        "PROJECT_NAME",
        "SITE_DOMAIN",
        "LAN_IFACE",
        "LAN_IP",
        "LAN_NETMASK",
        "WIFI_IFACE",
        "WIFI_SSID",
        "WIFI_PASSWORD",
        "ENABLE_DHCP",
        "APP_SOURCE_TYPE",
        "API_SOURCE_VALUE",
        "FRONTEND_SOURCE_VALUE",
        "GITHUB_PAT",
    ]
    lines = [f"{k}={shlex.quote(str(new_cfg.get(k, '')))}" for k in ordered_keys]
    tmp_path = CONFIG_DIR / ".runtime.env.tmp"
    tmp_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, RUNTIME_ENV)


def run_cmd(args, timeout=10):
    try:
        proc = subprocess.run(
            args,
            shell=False,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        return proc.returncode, proc.stdout, proc.stderr
    except (OSError, subprocess.TimeoutExpired) as exc:
        return 1, "", str(exc)


def detect_interfaces():
    ethernets = []
    wifis = []
    seen = set()

    rc, out, _ = run_cmd(["nmcli", "-t", "-f", "DEVICE,TYPE,STATE", "device"], timeout=5)
    if rc == 0 and out.strip():
        for row in out.splitlines():
            parts = row.split(":", 2)
            if len(parts) < 2:
                continue
            dev, dtype = parts[0].strip(), parts[1].strip()
            state = parts[2].strip() if len(parts) > 2 else "unknown"
            if not dev or dev == "lo" or dev in seen:
                continue
            seen.add(dev)
            ip_addr = get_iface_ipv4(dev)
            entry = {"name": dev, "type": dtype, "state": state, "ip": ip_addr}
            if dtype == "ethernet":
                ethernets.append(entry)
            elif dtype == "wifi":
                wifis.append(entry)

    # Fallback via /sys/class/net on Linux if nmcli wasn't available or missed devices
    for path in sorted(glob.glob("/sys/class/net/*")):
        dev = os.path.basename(path)
        if dev == "lo" or dev in seen:
            continue
        is_wifi = os.path.isdir(os.path.join(path, "wireless")) or dev.startswith("wl")
        dtype = "wifi" if is_wifi else "ethernet"
        entry = {"name": dev, "type": dtype, "state": "detected", "ip": get_iface_ipv4(dev)}
        seen.add(dev)
        if is_wifi:
            wifis.append(entry)
        else:
            ethernets.append(entry)

    return ethernets, wifis


def get_iface_ipv4(dev: str) -> str:
    if not IFACE_RE.match(dev):
        return ""
    rc, out, _ = run_cmd(["ip", "-4", "-o", "addr", "show", "dev", dev], timeout=3)
    if rc == 0 and out.strip():
        parts = out.strip().split()
        if len(parts) >= 4:
            return parts[3]
    return ""


def scan_wifi_networks(wifi_iface: str):
    networks = []
    if wifi_iface and not IFACE_RE.match(wifi_iface):
        return networks

    cmd = ["nmcli", "-t", "-f", "SSID,SIGNAL,SECURITY,ACTIVE", "device", "wifi", "list"]
    if wifi_iface:
        cmd.extend(["ifname", wifi_iface])
    rc, out, _ = run_cmd(cmd, timeout=12)
    if rc != 0:
        return networks

    seen_ssids = set()
    for row in out.splitlines():
        parts = row.split(":")
        if len(parts) < 3:
            continue
        ssid = parts[0].strip()
        if not ssid or ssid in seen_ssids:
            continue
        seen_ssids.add(ssid)
        try:
            signal_val = int(parts[1].strip() or "0")
        except ValueError:
            signal_val = 0
        security = parts[2].strip() or "Open"
        active = len(parts) > 3 and parts[3].strip().lower() == "yes"
        networks.append({
            "ssid": ssid,
            "signal": signal_val,
            "security": security,
            "active": active,
        })

    networks.sort(key=lambda item: (not item["active"], -item["signal"], item["ssid"]))
    return networks


def check_ip_forward() -> str:
    fwd_path = Path("/proc/sys/net/ipv4/ip_forward")
    if fwd_path.is_file():
        try:
            return fwd_path.read_text(encoding="utf-8").strip()
        except OSError:
            return "unknown"
    return "unknown"


def get_service_statuses():
    services = [
        "nginx",
        "php8.3-fpm",
        "mysql",
        "redis-server",
        "dnsmasq",
        "supervisor",
        "ufw",
        "NetworkManager",
        "nioxon-ui",
    ]
    result = []
    for svc in services:
        rc, out, _ = run_cmd(["systemctl", "is-active", svc], timeout=3)
        status = out.strip() if out.strip() else ("active" if rc == 0 else "inactive")
        result.append({"name": svc, "status": status})
    return result


_prev_cpu_sample = None


def _read_proc_cpu():
    stat_file = Path("/proc/stat")
    if not stat_file.is_file():
        return None
    try:
        first_line = stat_file.read_text(encoding="utf-8").splitlines()[0]
        parts = [int(x) for x in first_line.split()[1:]]
        idle = parts[3] + (parts[4] if len(parts) > 4 else 0)
        total = sum(parts)
        return idle, total
    except (OSError, ValueError, IndexError):
        return None


def get_system_metrics():
    global _prev_cpu_sample
    metrics = {
        "disk_free": "N/A",
        "disk_used": "N/A",
        "disk_total": "N/A",
        "disk_used_pct": "N/A",
        "mem_summary": "N/A",
        "mem_used_mb": 0,
        "mem_total_mb": 0,
        "mem_avail_mb": 0,
        "mem_used_pct": 0.0,
        "cpu_used_pct": None,
        "cpu_cores": os.cpu_count() or 1,
        "load_avg": "",
        "cpu_temp_c": None,
    }
    rc, out, _ = run_cmd(["df", "-h", "/"], timeout=3)
    if rc == 0:
        lines = out.splitlines()
        if len(lines) >= 2:
            cols = lines[1].split()
            if len(cols) >= 5:
                metrics["disk_total"] = cols[1]
                metrics["disk_used"] = cols[2]
                metrics["disk_free"] = cols[3]
                metrics["disk_used_pct"] = cols[4]

    # Exact memory stats (prefer /proc/meminfo for accurate MemAvailable on Linux, fallback to free -m)
    meminfo_path = Path("/proc/meminfo")
    if meminfo_path.is_file():
        try:
            kv = {}
            for line in meminfo_path.read_text(encoding="utf-8").splitlines():
                if ":" in line:
                    k, v = line.split(":", 1)
                    num = v.strip().split()[0]
                    if num.isdigit():
                        kv[k.strip()] = int(num)
            total_kb = kv.get("MemTotal", 0)
            avail_kb = kv.get("MemAvailable", kv.get("MemFree", 0))
            if total_kb > 0:
                used_kb = max(0, total_kb - avail_kb)
                total_mb = round(total_kb / 1024)
                used_mb = round(used_kb / 1024)
                avail_mb = round(avail_kb / 1024)
                pct = round((used_kb / total_kb) * 100.0, 1)
                metrics["mem_total_mb"] = total_mb
                metrics["mem_used_mb"] = used_mb
                metrics["mem_avail_mb"] = avail_mb
                metrics["mem_used_pct"] = pct
                metrics["mem_summary"] = f"{used_mb} MB / {total_mb} MB ({pct}%)"
        except OSError:
            pass

    if metrics["mem_summary"] == "N/A":
        rc, out, _ = run_cmd(["free", "-m"], timeout=3)
        if rc == 0:
            for line in out.splitlines():
                if line.startswith("Mem:"):
                    cols = line.split()
                    if len(cols) >= 3 and cols[1].isdigit() and cols[2].isdigit():
                        total_mb = int(cols[1])
                        used_mb = int(cols[2])
                        avail_mb = int(cols[6]) if len(cols) >= 7 and cols[6].isdigit() else max(0, total_mb - used_mb)
                        pct = round((used_mb / max(1, total_mb)) * 100.0, 1)
                        metrics["mem_total_mb"] = total_mb
                        metrics["mem_used_mb"] = used_mb
                        metrics["mem_avail_mb"] = avail_mb
                        metrics["mem_used_pct"] = pct
                        metrics["mem_summary"] = f"{used_mb} MB / {total_mb} MB ({pct}%)"
                    break

    # CPU percentage from /proc/stat delta
    sample_now = _read_proc_cpu()
    if sample_now is not None:
        if _prev_cpu_sample is None:
            time.sleep(0.15)
            _prev_cpu_sample = sample_now
            sample_now = _read_proc_cpu() or sample_now
        idle_d = sample_now[0] - _prev_cpu_sample[0]
        total_d = sample_now[1] - _prev_cpu_sample[1]
        _prev_cpu_sample = sample_now
        if total_d > 0:
            metrics["cpu_used_pct"] = round(((total_d - idle_d) / total_d) * 100.0, 1)

    try:
        l1, l5, l15 = os.getloadavg()
        metrics["load_avg"] = f"{l1:.2f}, {l5:.2f}, {l15:.2f}"
    except (OSError, AttributeError):
        pass

    temp_path = Path("/sys/class/thermal/thermal_zone0/temp")
    if temp_path.is_file():
        try:
            raw_temp = temp_path.read_text(encoding="utf-8").strip()
            if raw_temp.isdigit():
                metrics["cpu_temp_c"] = round(int(raw_temp) / 1000.0, 1)
        except OSError:
            pass

    return metrics


def get_steps_progress():
    done = set()
    if STATE_FILE.is_file():
        try:
            done = {
                line.strip()
                for line in STATE_FILE.read_text(encoding="utf-8", errors="replace").splitlines()
                if line.strip()
            }
        except OSError:
            pass

    failed = ""
    if FAILED_STEP_FILE.is_file():
        try:
            failed = FAILED_STEP_FILE.read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            pass

    steps = []
    for step_id, label, phase in ALL_STEPS:
        if step_id == failed:
            status = "failed"
        elif step_id in done:
            status = "done"
        else:
            status = "pending"
        steps.append({"id": step_id, "label": label, "phase": phase, "status": status})
    return steps, failed


def read_provision_log_tail(env_map: dict, max_lines: int = 80) -> str:
    if not LOG_FILE.is_file():
        return ""
    try:
        lines = LOG_FILE.read_text(encoding="utf-8", errors="replace").splitlines()
        tail = "\n".join(lines[-max_lines:])
        return redact_secrets(tail, env_map)
    except OSError:
        return ""


def validate_config_payload(payload: dict, existing: dict) -> tuple:
    errors = []

    project_name = str(payload.get("PROJECT_NAME", existing.get("PROJECT_NAME", "nioxon"))).strip()
    if not PROJECT_RE.match(project_name):
        errors.append("Project name must be 1-32 alphanumeric, dash, or underscore characters.")

    site_domain = str(payload.get("SITE_DOMAIN", existing.get("SITE_DOMAIN", "nioxplay.lan"))).strip().lower()
    if not DOMAIN_RE.match(site_domain) or "." not in site_domain:
        errors.append("Site domain must be a valid local domain (e.g., nioxplay.lan).")

    lan_iface = str(payload.get("LAN_IFACE", "")).strip()
    if not IFACE_RE.match(lan_iface):
        errors.append("Select a valid LAN Ethernet interface for the TP-Link EAP225.")

    lan_ip = str(payload.get("LAN_IP", "192.168.1.2")).strip()
    try:
        ip_obj = ipaddress.IPv4Address(lan_ip)
        if not ip_obj.is_private:
            errors.append("LAN IP must be a private IPv4 address (e.g., 192.168.1.2).")
    except ipaddress.AddressValueError:
        errors.append("LAN IP must be a valid IPv4 address.")

    try:
        netmask = int(str(payload.get("LAN_NETMASK", "24")).strip())
        if netmask < 8 or netmask > 30:
            errors.append("LAN subnet mask CIDR must be between 8 and 30.")
    except ValueError:
        errors.append("LAN subnet mask CIDR must be an integer (e.g., 24).")
        netmask = 24

    enable_dhcp = "true" if str(payload.get("ENABLE_DHCP", "true")).lower() in ("true", "1", "yes") else "false"

    wifi_iface = str(payload.get("WIFI_IFACE", "")).strip()
    if wifi_iface and not IFACE_RE.match(wifi_iface):
        errors.append("Invalid USB Wi-Fi interface name.")
    if wifi_iface and wifi_iface == lan_iface:
        errors.append("LAN interface (EAP225) and USB Wi-Fi WAN interface must be different.")

    wifi_ssid = str(payload.get("WIFI_SSID", "")).strip()
    if len(wifi_ssid) > 32 or any(ch in wifi_ssid for ch in ("\r", "\n", "\0")):
        errors.append("Wi-Fi SSID must be 32 characters or fewer with no line breaks.")

    if "WIFI_PASSWORD" in payload and payload.get("WIFI_PASSWORD") != "":
        wifi_password = str(payload.get("WIFI_PASSWORD"))
    elif payload.get("CLEAR_WIFI_PASSWORD"):
        wifi_password = ""
    else:
        wifi_password = existing.get("WIFI_PASSWORD", "")

    if len(wifi_password) > 63 or any(ch in wifi_password for ch in ("\r", "\n", "\0")):
        errors.append("Wi-Fi password must be 63 characters or fewer with no line breaks.")

    app_source_type = str(payload.get("APP_SOURCE_TYPE", "git")).strip().lower()
    if app_source_type not in ("git", "usb", "local"):
        errors.append("App source type must be git, usb, or local.")

    api_source = str(payload.get("API_SOURCE_VALUE", "")).strip()
    frontend_source = str(payload.get("FRONTEND_SOURCE_VALUE", "")).strip()
    if app_source_type == "git":
        if not SOURCE_URL_RE.match(api_source) or ".." in api_source:
            errors.append("Invalid API Git repository URL.")
        if not SOURCE_URL_RE.match(frontend_source) or ".." in frontend_source:
            errors.append("Invalid Frontend Git repository URL.")
    elif app_source_type == "local":
        if not api_source.startswith("/") or ".." in api_source:
            errors.append("Local API path must be an absolute path without '..'.")
        if not frontend_source.startswith("/") or ".." in frontend_source:
            errors.append("Local Frontend path must be an absolute path without '..'.")
    else:
        api_source = api_source or "nioxplay-ott-node-server-api"
        frontend_source = frontend_source or "niox-play"

    if "GITHUB_PAT" in payload and payload.get("GITHUB_PAT") != "":
        github_pat = str(payload.get("GITHUB_PAT")).strip()
    elif payload.get("CLEAR_GITHUB_PAT"):
        github_pat = ""
    else:
        github_pat = existing.get("GITHUB_PAT", "")

    if any(ch in github_pat for ch in ("\r", "\n", "\0")):
        errors.append("GitHub PAT contains invalid characters.")

    if errors:
        return None, errors

    return {
        "PROJECT_NAME": project_name,
        "SITE_DOMAIN": site_domain,
        "LAN_IFACE": lan_iface,
        "LAN_IP": lan_ip,
        "LAN_NETMASK": str(netmask),
        "WIFI_IFACE": wifi_iface,
        "WIFI_SSID": wifi_ssid,
        "WIFI_PASSWORD": wifi_password,
        "ENABLE_DHCP": enable_dhcp,
        "APP_SOURCE_TYPE": app_source_type,
        "API_SOURCE_VALUE": api_source,
        "FRONTEND_SOURCE_VALUE": frontend_source,
        "GITHUB_PAT": github_pat,
    }, []


def start_background_action(action_key: str, step_arg: str = ""):
    with state_lock:
        if job_state["running"]:
            return False, "Another provisioning or management task is already running."

        cmd_args = [str(NIOXON_BIN)] + list(ALLOWED_ACTIONS[action_key])
        if action_key == "rollback_step":
            cmd_args = [str(NIOXON_BIN), "rollback", step_arg]

        job_state["running"] = True
        job_state["action"] = action_key if not step_arg else f"rollback:{step_arg}"
        job_state["started_at"] = time.time()
        job_state["finished_at"] = None
        job_state["exit_code"] = None
        job_state["output"] = ""

    def worker():
        env = os.environ.copy()
        env["NIOXON_NONINTERACTIVE"] = "1"
        env_map = parse_runtime_env()
        try:
            proc = subprocess.run(
                cmd_args,
                shell=False,
                env=env,
                capture_output=True,
                text=True,
                timeout=3600,
            )
            combined = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
            code = proc.returncode
        except (OSError, subprocess.TimeoutExpired) as exc:
            combined = f"Execution error: {exc}"
            code = 1

        safe_output = redact_secrets(combined[-12000:], env_map)
        with state_lock:
            job_state["running"] = False
            job_state["finished_at"] = time.time()
            job_state["exit_code"] = code
            job_state["output"] = safe_output

    threading.Thread(target=worker, daemon=True).start()
    return True, "Started"


# ---------------- LAN Fleet Cloner Helpers ----------------
def format_human_bytes(num_bytes: int) -> str:
    val = float(max(0, num_bytes))
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if val < 1024.0 or unit == "TB":
            return f"{val:.1f} {unit}" if unit != "B" else f"{int(val)} B"
        val /= 1024.0
    return f"{num_bytes} B"


def dir_size_bytes(path: Path) -> int:
    if not path.exists():
        return 0
    rc, out, _ = run_cmd(["du", "-sb", str(path)], timeout=8)
    if rc == 0 and out.strip():
        try:
            return int(out.strip().split()[0])
        except (ValueError, IndexError):
            pass
    return 0


def read_clone_history() -> list:
    if not CLONE_HISTORY_FILE.is_file():
        return []
    try:
        data = json.loads(CLONE_HISTORY_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except (OSError, json.JSONDecodeError):
        return []


def save_clone_history(entries: list) -> None:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    tmp_path = CLONE_HISTORY_FILE.with_suffix(".tmp")
    tmp_path.write_text(json.dumps(entries[:100], indent=2), encoding="utf-8")
    os.replace(tmp_path, CLONE_HISTORY_FILE)


def upsert_clone_history(record: dict) -> None:
    with state_lock:
        entries = read_clone_history()
        key_mac = (record.get("mac") or "").lower()
        key_ip = record.get("ip") or ""
        updated = False
        for idx, item in enumerate(entries):
            same_mac = key_mac and (item.get("mac") or "").lower() == key_mac
            same_ip = key_ip and item.get("ip") == key_ip
            if same_mac or (not key_mac and same_ip):
                entries[idx] = {**item, **record}
                updated = True
                break
        if not updated:
            entries.insert(0, record)
        save_clone_history(entries)


def parse_ott_env_keys() -> dict:
    env_file = OTT_API_DIR / ".env"
    vals = {}
    if not env_file.is_file():
        return vals
    try:
        for line in env_file.read_text(encoding="utf-8", errors="replace").splitlines():
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            k, v = s.split("=", 1)
            vals[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return vals


def _compute_master_info_uncached() -> dict:
    env_map = parse_runtime_env()
    ott_env = parse_ott_env_keys()
    device_id = ott_env.get("NIOXADS_DEVICE_ID", "").strip()
    bus_id = ott_env.get("BUS_ID", "").strip()

    pub_bytes = dir_size_bytes(OTT_API_DIR / "storage" / "app" / "public")
    hls_bytes = dir_size_bytes(Path("/opt/nioxon/media"))
    total_media_bytes = pub_bytes + hls_bytes

    db_counts = {}
    db_pass_file = Path("/opt/nioxon/config/db.pass")
    if db_pass_file.is_file():
        try:
            db_pass = db_pass_file.read_text(encoding="utf-8").strip()
            sql = (
                "SELECT 'movies', COUNT(*) FROM movie_videos "
                "UNION ALL SELECT 'series', COUNT(*) FROM series "
                "UNION ALL SELECT 'episodes', COUNT(*) FROM episodes "
                "UNION ALL SELECT 'sliders', COUNT(*) FROM slider;"
            )
            rc, out, _ = run_cmd(
                ["mysql", "-unioxplay", f"-p{db_pass}", "-h", "127.0.0.1", "-N", "-B", "nioxplay", "-e", sql],
                timeout=3,
            )
            if rc == 0:
                for line in out.splitlines():
                    parts = line.split("\t")
                    if len(parts) == 2:
                        db_counts[parts[0]] = int(parts[1]) if parts[1].isdigit() else 0
        except OSError:
            pass

    return {
        "lan_ip": env_map.get("LAN_IP", "192.168.1.2"),
        "lan_iface": env_map.get("LAN_IFACE", ""),
        "site_domain": env_map.get("SITE_DOMAIN", "nioxplay.lan"),
        "is_unlinked": not bool(device_id or bus_id),
        "device_id": device_id,
        "bus_id": bus_id,
        "media_bytes": total_media_bytes,
        "media_human": format_human_bytes(total_media_bytes),
        "catalog_counts": db_counts,
        "api_ready": (OTT_API_DIR / "artisan").is_file(),
        "frontend_ready": (FRONTEND_DIR / "dist" / "index.html").is_file(),
    }


def _trigger_master_info_refresh() -> None:
    def _runner():
        try:
            fresh = _compute_master_info_uncached()
            with master_info_lock:
                master_info_cache["data"] = fresh
                master_info_cache["updated_at"] = time.time()
        finally:
            with master_info_lock:
                master_info_cache["refreshing"] = False

    with master_info_lock:
        if master_info_cache["refreshing"]:
            return
        master_info_cache["refreshing"] = True
    threading.Thread(target=_runner, daemon=True).start()


def get_master_info() -> dict:
    """Return master node info using a non-blocking 20s TTL cache so status polls never stall on du/mysql."""
    now = time.time()
    with master_info_lock:
        cached = master_info_cache["data"]
        age = now - master_info_cache["updated_at"]

    if cached is not None and age >= 20.0:
        _trigger_master_info_refresh()
    elif cached is None:
        _trigger_master_info_refresh()

    env_map = parse_runtime_env()
    ott_env = parse_ott_env_keys()
    device_id = ott_env.get("NIOXADS_DEVICE_ID", "").strip()
    bus_id = ott_env.get("BUS_ID", "").strip()

    if cached is not None:
        out = dict(cached)
        out["lan_ip"] = env_map.get("LAN_IP", "192.168.1.2")
        out["lan_iface"] = env_map.get("LAN_IFACE", "")
        out["site_domain"] = env_map.get("SITE_DOMAIN", "nioxplay.lan")
        out["is_unlinked"] = not bool(device_id or bus_id)
        out["device_id"] = device_id
        out["bus_id"] = bus_id
        return out

    return {
        "lan_ip": env_map.get("LAN_IP", "192.168.1.2"),
        "lan_iface": env_map.get("LAN_IFACE", ""),
        "site_domain": env_map.get("SITE_DOMAIN", "nioxplay.lan"),
        "is_unlinked": not bool(device_id or bus_id),
        "device_id": device_id,
        "bus_id": bus_id,
        "media_bytes": 0,
        "media_human": "Scanning...",
        "catalog_counts": {},
        "api_ready": (OTT_API_DIR / "artisan").is_file(),
        "frontend_ready": (FRONTEND_DIR / "dist" / "index.html").is_file(),
    }


def clear_master_bus_identity() -> tuple:
    env_file = OTT_API_DIR / ".env"
    if env_file.is_file():
        lines = env_file.read_text(encoding="utf-8", errors="replace").splitlines()
        strip_keys = ("NIOXADS_DEVICE_ID=", "NIOXADS_API_TOKEN=", "NIOXADS_DEVICE_TOKEN=", "BUS_ID=")
        filtered = [ln for ln in lines if not any(ln.strip().startswith(prefix) for prefix in strip_keys)]
        env_file.write_text("\n".join(filtered) + "\n", encoding="utf-8")

    db_pass_file = Path("/opt/nioxon/config/db.pass")
    if db_pass_file.is_file():
        db_pass = db_pass_file.read_text(encoding="utf-8").strip()
        run_cmd(
            ["mysql", "-unioxplay", f"-p{db_pass}", "-h", "127.0.0.1", "nioxplay", "-e", "TRUNCATE TABLE ad_logs;"],
            timeout=5,
        )

    if (OTT_API_DIR / "artisan").is_file():
        run_cmd(["php", str(OTT_API_DIR / "artisan"), "config:clear"], timeout=10)
    with master_info_lock:
        master_info_cache["updated_at"] = 0.0
    _trigger_master_info_refresh()
    return True, "Master bus linking cleared. Server is now an Unassigned Golden Master."


def tcp_port_open(ip: str, port: int, timeout_sec: float = 0.35) -> bool:
    try:
        with socket.create_connection((ip, port), timeout=timeout_sec):
            return True
    except OSError:
        return False


def discover_lan_peers() -> list:
    env_map = parse_runtime_env()
    master_ip = env_map.get("LAN_IP", "192.168.1.2").strip()
    lan_iface = env_map.get("LAN_IFACE", "").strip()
    peers_by_ip = {}

    # 1. Read Dnsmasq DHCP leases
    for lease_path in (Path("/var/lib/misc/dnsmasq.leases"), Path("/var/lib/dnsmasq/dnsmasq.leases")):
        if not lease_path.is_file():
            continue
        try:
            for row in lease_path.read_text(encoding="utf-8", errors="replace").splitlines():
                cols = row.split()
                if len(cols) >= 4:
                    mac, ip_str, host = cols[1].lower(), cols[2], cols[3]
                    if ip_str == master_ip:
                        continue
                    peers_by_ip[ip_str] = {
                        "ip": ip_str,
                        "mac": mac,
                        "hostname": "" if host == "*" else host,
                        "source": "DHCP",
                        "arp_state": "LEASED",
                    }
        except OSError:
            pass

    # 2. Read live ARP / Neighbor table on LAN interface
    neigh_cmd = ["ip", "-4", "neigh", "show"]
    if lan_iface and IFACE_RE.match(lan_iface):
        neigh_cmd.extend(["dev", lan_iface])
    rc, out, _ = run_cmd(neigh_cmd, timeout=4)
    if rc == 0 and out.strip():
        for line in out.splitlines():
            parts = line.split()
            if not parts:
                continue
            ip_str = parts[0]
            if ip_str == master_ip:
                continue
            try:
                ip_obj = ipaddress.IPv4Address(ip_str)
                if not ip_obj.is_private:
                    continue
            except ipaddress.AddressValueError:
                continue
            arp_state = parts[-1]
            if arp_state == "FAILED":
                continue
            mac = ""
            if "lladdr" in parts:
                idx = parts.index("lladdr")
                if idx + 1 < len(parts):
                    mac = parts[idx + 1].lower()
            existing = peers_by_ip.get(ip_str, {"ip": ip_str, "mac": mac, "hostname": "", "source": "ARP"})
            if mac:
                existing["mac"] = mac
            existing["arp_state"] = arp_state
            peers_by_ip[ip_str] = existing

    # 3. Probe SSH port 22 concurrently & merge clone history
    history = read_clone_history()
    hist_by_mac = {(h.get("mac") or "").lower(): h for h in history if h.get("mac")}
    hist_by_ip = {h.get("ip"): h for h in history if h.get("ip")}

    peer_list = list(peers_by_ip.values())
    ssh_results = {}

    def probe_one(ip_val: str):
        ssh_results[ip_val] = tcp_port_open(ip_val, 22, 0.35)

    threads = [threading.Thread(target=probe_one, args=(p["ip"],), daemon=True) for p in peer_list]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=1.0)

    with state_lock:
        active_ip = clone_state["target_ip"] if clone_state["running"] else ""
        active_pct = clone_state["percent"]
        active_phase = clone_state["phase"]

    enriched = []
    for p in peer_list:
        ip_str = p["ip"]
        mac = p.get("mac", "")
        ssh_open = ssh_results.get(ip_str, False)
        prev = hist_by_mac.get(mac) or hist_by_ip.get(ip_str) or {}

        is_ap = ip_str == "192.168.1.10" and not ssh_open
        if ip_str == active_ip:
            status = f"Cloning ({active_pct}%)"
            status_kind = "running"
        elif is_ap:
            status = "TP-Link EAP225 AP"
            status_kind = "neutral"
        elif prev.get("status"):
            status = prev["status"]
            status_kind = prev.get("status_kind", "ok" if "Completed" in status else "fail")
        elif ssh_open:
            status = "Ready for Clone (SSH Open)"
            status_kind = "ready"
        else:
            status = "LAN Connected (No SSH)"
            status_kind = "neutral"

        enriched.append({
            "ip": ip_str,
            "mac": mac or "-",
            "hostname": p.get("hostname") or prev.get("hostname") or "unknown",
            "source": p.get("source", "ARP"),
            "arp_state": p.get("arp_state", ""),
            "ssh_open": ssh_open,
            "is_ap": is_ap,
            "clone_status": status,
            "status_kind": status_kind,
            "last_cloned_at": prev.get("finished_at_iso", ""),
            "media_human": prev.get("media_human", ""),
            "phase_detail": active_phase if ip_str == active_ip else prev.get("note", ""),
        })

    # Sort SSH-open servers first, then active/ARP reachable, AP last
    enriched.sort(key=lambda x: (x["is_ap"], not x["ssh_open"], x["ip"]))
    return enriched


def append_clone_log(line: str, secret: str = "") -> None:
    safe = redact_secrets(line, parse_runtime_env())
    if secret and len(secret) >= 2:
        safe = safe.replace(secret, "***")
    with state_lock:
        buf = clone_state["log"]
        new_buf = (buf + ("\n" if buf else "") + safe)[-16000:]
        clone_state["log"] = new_buf


def update_clone_progress(phase: str = None, percent: int = None, transfer_stats: str = None) -> None:
    with state_lock:
        if phase is not None:
            clone_state["phase"] = phase
        if percent is not None:
            clone_state["percent"] = max(0, min(100, int(percent)))
        if transfer_stats is not None:
            clone_state["transfer_stats"] = transfer_stats


def ensure_clone_keypair() -> Path:
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    pub_file = Path(str(CLONE_KEY_FILE) + ".pub")
    if not CLONE_KEY_FILE.is_file() or not pub_file.is_file():
        if CLONE_KEY_FILE.exists():
            CLONE_KEY_FILE.unlink()
        if pub_file.exists():
            pub_file.unlink()
        run_cmd(["ssh-keygen", "-t", "ed25519", "-N", "", "-f", str(CLONE_KEY_FILE), "-C", "nioxon-master-cloner"], timeout=10)
        os.chmod(CLONE_KEY_FILE, 0o600)
    return CLONE_KEY_FILE


def run_pty_command(cmd_args: list, password: str = "", timeout_sec: int = 120) -> tuple:
    """Execute ssh/scp via a real controlling PTY so OpenSSH password prompts work under systemd."""
    master_fd, slave_fd = pty.openpty()

    def _setup_ctty():
        os.setsid()
        try:
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        except OSError:
            pass

    proc_env = os.environ.copy()
    proc_env.pop("SSH_ASKPASS", None)
    proc_env.pop("DISPLAY", None)
    proc_env["SSH_ASKPASS_REQUIRE"] = "never"

    proc = subprocess.Popen(
        cmd_args,
        stdin=slave_fd,
        stdout=slave_fd,
        stderr=slave_fd,
        env=proc_env,
        preexec_fn=_setup_ctty,
        close_fds=True,
    )
    os.close(slave_fd)

    output_chunks = []
    sent_pw_count = 0
    deadline = time.time() + timeout_sec
    buf_tail = ""

    try:
        while True:
            remaining = deadline - time.time()
            if remaining <= 0:
                proc.kill()
                output_chunks.append("\n[Timed out waiting for SSH command]")
                return 124, "".join(output_chunks)

            rlist, _, _ = select.select([master_fd], [], [], min(0.5, remaining))
            if master_fd in rlist:
                try:
                    data = os.read(master_fd, 4096).decode("utf-8", errors="replace")
                except OSError:
                    break
                if not data:
                    break
                output_chunks.append(data)
                buf_tail = (buf_tail + data)[-256:]
                low = buf_tail.lower()
                if password and sent_pw_count < 3 and ("password:" in low or "[sudo] password" in low):
                    os.write(master_fd, (password + "\n").encode("utf-8"))
                    sent_pw_count += 1
                    buf_tail = ""
            elif proc.poll() is not None:
                break
        rc = proc.wait(timeout=5)
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass

    return rc, "".join(output_chunks)


def run_remote_ssh(ip: str, user: str, key_path: Path, remote_cmd: str, password: str = "", use_sudo: bool = False, timeout_sec: int = 300) -> tuple:
    ssh_base = [
        "ssh",
        "-i", str(key_path),
        "-o", "StrictHostKeyChecking=no",
        "-o", "UserKnownHostsFile=/dev/null",
        "-o", "ConnectTimeout=10",
        "-o", "BatchMode=yes",
        f"{user}@{ip}",
    ]
    if use_sudo and user != "root":
        wrapped = f"sudo -S -p '' bash -lc {shlex.quote(remote_cmd)}"
        proc = subprocess.run(
            ssh_base + [wrapped],
            input=(password + "\n") if password else "",
            capture_output=True,
            text=True,
            timeout=timeout_sec,
        )
    else:
        proc = subprocess.run(
            ssh_base + [f"bash -lc {shlex.quote(remote_cmd)}"],
            capture_output=True,
            text=True,
            timeout=timeout_sec,
        )
    return proc.returncode, (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")


def run_rsync_with_progress(src: str, dst: str, key_path: Path, ssh_user: str, password: str, base_pct: int, span_pct: int, label: str, extra_args=None) -> tuple:
    ssh_cmd = f"ssh -i {shlex.quote(str(key_path))} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o BatchMode=yes"
    cmd = ["rsync", "-ah", "--info=progress2", "-e", ssh_cmd]
    if extra_args:
        cmd.extend(extra_args)
    if ssh_user != "root":
        # Requires passwordless sudo for rsync so echo|sudo never steals rsync protocol stdin
        cmd.extend(["--rsync-path", "sudo -n rsync"])
    cmd.extend([src, dst])

    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
    tail_lines = []
    last_pct = -1

    while True:
        chunk = proc.stdout.readline() if proc.stdout else ""
        if chunk == "" and proc.poll() is not None:
            break
        if not chunk:
            continue
        clean_line = clean_ansi(chunk).strip()
        m = RSYNC_PROG_RE.search(clean_line)
        if m:
            transferred, pct_str, speed = m.group(1), m.group(2), m.group(3)
            sub_pct = int(pct_str)
            overall = base_pct + int((sub_pct / 100.0) * span_pct)
            stats_txt = f"{transferred} bytes ({sub_pct}% of {label}) @ {speed}"
            update_clone_progress(percent=overall, transfer_stats=stats_txt)
            if sub_pct >= last_pct + 10:
                last_pct = sub_pct
                append_clone_log(f"[{label}] {sub_pct}% • {speed}", password)
        elif clean_line:
            tail_lines.append(clean_line)
            if len(tail_lines) > 25:
                tail_lines.pop(0)

    rc = proc.wait()
    return rc, "\n".join(tail_lines)


def get_master_wan_iface(lan_iface: str) -> str:
    rc, out, _ = run_cmd(["ip", "-4", "route", "show", "default"], timeout=3)
    if rc == 0 and out.strip():
        for line in out.splitlines():
            parts = line.split()
            if "dev" in parts:
                idx = parts.index("dev")
                if idx + 1 < len(parts):
                    dev = parts[idx + 1].strip()
                    if dev and dev != lan_iface and dev != "lo" and IFACE_RE.match(dev):
                        return dev
    return ""


def enable_temp_clone_nat(target_ip: str, wan_iface: str) -> dict:
    """Temporarily share Master WAN internet ONLY with target_ip during Step 2 package install."""
    state = {"active": False, "prev_forward": "0", "target_ip": target_ip, "wan_iface": wan_iface}
    if not wan_iface:
        return state
    _, prev_fwd, _ = run_cmd(["sysctl", "-n", "net.ipv4.ip_forward"], timeout=3)
    state["prev_forward"] = prev_fwd.strip() or "0"
    run_cmd(["sysctl", "-w", "net.ipv4.ip_forward=1"], timeout=3)
    rules = [
        ["iptables", "-t", "nat", "-I", "POSTROUTING", "1", "-s", f"{target_ip}/32", "-o", wan_iface, "-j", "MASQUERADE"],
        ["iptables", "-I", "FORWARD", "1", "-s", f"{target_ip}/32", "-o", wan_iface, "-j", "ACCEPT"],
        ["iptables", "-I", "FORWARD", "1", "-d", f"{target_ip}/32", "-i", wan_iface, "-m", "conntrack", "--ctstate", "RELATED,ESTABLISHED", "-j", "ACCEPT"],
    ]
    for rule in rules:
        run_cmd(rule, timeout=3)
    state["active"] = True
    return state


def disable_temp_clone_nat(nat_state: dict) -> None:
    if not nat_state or not nat_state.get("active"):
        return
    target_ip = nat_state["target_ip"]
    wan_iface = nat_state["wan_iface"]
    rules = [
        ["iptables", "-t", "nat", "-D", "POSTROUTING", "-s", f"{target_ip}/32", "-o", wan_iface, "-j", "MASQUERADE"],
        ["iptables", "-D", "FORWARD", "-s", f"{target_ip}/32", "-o", wan_iface, "-j", "ACCEPT"],
        ["iptables", "-D", "FORWARD", "-d", f"{target_ip}/32", "-i", wan_iface, "-m", "conntrack", "--ctstate", "RELATED,ESTABLISHED", "-j", "ACCEPT"],
    ]
    for rule in rules:
        run_cmd(rule, timeout=3)
    prev_fwd = nat_state.get("prev_forward", "0")
    run_cmd(["sysctl", "-w", f"net.ipv4.ip_forward={prev_fwd}"], timeout=3)
    nat_state["active"] = False


def wrap_apt_with_public_dns(script_body: str, remote_nic: str) -> str:
    """Bypass Master 192.168.1.2 captive DNS/default-route during Secondary apt-get calls."""
    q_nic = shlex.quote(remote_nic)
    q_dev = shlex.quote(f"dev {remote_nic}")
    return (
        f"if ip -4 route show default | grep -vqF {q_dev}; then "
        f"  ip route del default dev {q_nic} 2>/dev/null || true; "
        "fi; "
        "RESTORE_DNS() { "
        "  if [ -L /tmp/nioxon_resolv.bak ] || [ -f /tmp/nioxon_resolv.bak ]; then "
        "    rm -f /etc/resolv.conf; mv -f /tmp/nioxon_resolv.bak /etc/resolv.conf; "
        "  fi; "
        "}; "
        "trap RESTORE_DNS EXIT; "
        "if [ -L /etc/resolv.conf ] || [ -f /etc/resolv.conf ]; then "
        "  mv -f /etc/resolv.conf /tmp/nioxon_resolv.bak; "
        "fi; "
        "printf 'nameserver 8.8.8.8\\nnameserver 1.1.1.1\\n' > /etc/resolv.conf; "
        + script_body
    )


def start_clone_job(target_ip: str, ssh_user: str, ssh_password: str, options: dict) -> tuple:
    with state_lock:
        if clone_state["running"]:
            return False, "A server clone job is already running."
        if job_state["running"]:
            return False, "Another provisioning task is running on Master."

    # Discover peer metadata without holding state_lock (avoids blocking HTTP polls or lock re-entry)
    peers = discover_lan_peers()
    matched = next((p for p in peers if p["ip"] == target_ip), None)

    with state_lock:
        if clone_state["running"]:
            return False, "A server clone job is already running."
        if job_state["running"]:
            return False, "Another provisioning task is running on Master."

        clone_state.update({
            "running": True,
            "target_ip": target_ip,
            "target_mac": matched["mac"] if matched and matched["mac"] != "-" else "",
            "target_host": matched["hostname"] if matched else target_ip,
            "phase": "1/6 Preflight & SSH Auth",
            "percent": 2,
            "transfer_stats": "",
            "started_at": time.time(),
            "finished_at": None,
            "exit_code": None,
            "error": "",
            "log": f"Starting LAN clone to {ssh_user}@{target_ip}...",
        })

    def worker():
        rc_final = 1
        err_msg = ""
        nat_state = None
        master_info = get_master_info()
        env_map = parse_runtime_env()
        target_mac = clone_state["target_mac"]
        target_host = clone_state["target_host"]
        dump_path = Path("/tmp/nioxon_clone_catalog.sql")

        try:
            # 1. Install ephemeral SSH key on secondary over LAN (try existing key first, then password PTY)
            update_clone_progress("1/6 Preflight & SSH Auth", 5, "")
            key_path = ensure_clone_keypair()
            pub_key = Path(str(key_path) + ".pub").read_text(encoding="utf-8").strip()

            key_rc, _ = run_remote_ssh(target_ip, ssh_user, key_path, "echo OK", timeout_sec=8)
            if key_rc != 0:
                install_key_cmd = (
                    f"mkdir -p ~/.ssh && chmod 700 ~/.ssh && "
                    f"grep -qxF {shlex.quote(pub_key)} ~/.ssh/authorized_keys 2>/dev/null || "
                    f"echo {shlex.quote(pub_key)} >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
                )
                ssh_pw_cmd = [
                    "ssh",
                    "-o", "StrictHostKeyChecking=no",
                    "-o", "UserKnownHostsFile=/dev/null",
                    "-o", "ConnectTimeout=10",
                    "-o", "PubkeyAuthentication=no",
                    "-o", "NumberOfPasswordPrompts=1",
                    "-o", "PreferredAuthentications=password,keyboard-interactive",
                    f"{ssh_user}@{target_ip}",
                    install_key_cmd,
                ]
                rc, out = run_pty_command(ssh_pw_cmd, ssh_password, timeout_sec=30)
                if rc != 0:
                    detail = clean_ansi(out or "").strip().splitlines()[-1] if (out or "").strip() else f"exit code {rc}"
                    append_clone_log(f"SSH auth detail: {out.strip()}", ssh_password)
                    raise RuntimeError(f"SSH login failed for {ssh_user}@{target_ip} ({detail}). Check password/username/SSH access.")
            append_clone_log("✔ SSH key verified on secondary server.", ssh_password)

            # Inspect remote NIC & packages
            probe_script = (
                "ACTUAL_NIC=$(ip -o link show | awk -F': ' '$2 !~ /^(lo|wl|docker|br-|veth)/ {print $2; exit}'); "
                "WIFI_NIC=$(ip -o link show | awk -F': ' '$2 ~ /^wl/ {print $2; exit}'); "
                "echo NIC=$ACTUAL_NIC; "
                "echo WIFI_NIC=$WIFI_NIC; "
                "hostname; "
                "df -BG --output=avail / | tail -n1"
            )
            rc, probe_out = run_remote_ssh(target_ip, ssh_user, key_path, probe_script, ssh_password, use_sudo=False, timeout_sec=15)
            if rc != 0:
                raise RuntimeError(f"Remote probe failed: {probe_out}")
            remote_nic = env_map.get("LAN_IFACE", "eth0")
            remote_wifi_nic = ""
            for ln in probe_out.splitlines():
                if ln.startswith("NIC=") and ln.split("=", 1)[1].strip():
                    remote_nic = ln.split("=", 1)[1].strip()
                elif ln.startswith("WIFI_NIC=") and ln.split("=", 1)[1].strip():
                    remote_wifi_nic = ln.split("=", 1)[1].strip()
            append_clone_log(f"✔ Remote NIC detected: {remote_nic}" + (f" (Wi-Fi: {remote_wifi_nic})" if remote_wifi_nic else ""), ssh_password)

            # 2. Ensure rsync exists on secondary, bypassing Master captive DNS (and sharing Master WAN temporarily if available)
            update_clone_progress("2/6 Syncing Provisioner & Base Stack", 12, "")
            wan_iface = get_master_wan_iface(env_map.get("LAN_IFACE", ""))
            if wan_iface:
                nat_state = enable_temp_clone_nat(target_ip, wan_iface)
                append_clone_log(f"🌐 Temporarily routing Secondary package installs via Master WAN ({wan_iface}).", ssh_password)

            ensure_rsync_cmd = wrap_apt_with_public_dns(
                "if ! command -v rsync >/dev/null 2>&1; then "
                "  export DEBIAN_FRONTEND=noninteractive; "
                "  apt-get update -qq && apt-get install -y -q rsync; "
                "fi; "
                "RSYNC_BIN=$(command -v rsync) && "
                "mkdir -p /etc/sudoers.d /opt/nioxon && "
                f"printf '%s ALL=(root) NOPASSWD: %s\\n' {shlex.quote(ssh_user)} \"$RSYNC_BIN\" > /etc/sudoers.d/99-nioxon-rsync && "
                "chmod 440 /etc/sudoers.d/99-nioxon-rsync",
                remote_nic,
            )
            rc, out = run_remote_ssh(target_ip, ssh_user, key_path, ensure_rsync_cmd, ssh_password, use_sudo=True, timeout_sec=180)
            if rc != 0:
                append_clone_log(out[-1000:], ssh_password)
                raise RuntimeError("Secondary server is missing 'rsync' and auto-install failed. Ensure Master or Secondary has working internet (not captive DNS).")
            append_clone_log("✔ Verified rsync on secondary server.", ssh_password)

            update_clone_progress("2/6 Syncing Provisioner & Base Stack", 15, "")
            rc, out = run_rsync_with_progress(
                f"{BASE_DIR}/",
                f"{ssh_user}@{target_ip}:/opt/nioxon/",
                key_path, ssh_user, ssh_password, 15, 10, "Provisioner",
                extra_args=["--exclude=config/runtime.env", "--exclude=config/state.log", "--exclude=config/failed.step", "--exclude=config/provision.log", "--exclude=config/clone_*", "--exclude=config/db.pass"],
            )
            if rc != 0:
                raise RuntimeError(f"Failed syncing /opt/nioxon: {out}")

            # Write clean secondary runtime.env pointing to local synced app
            sec_cfg = {
                "PROJECT_NAME": env_map.get("PROJECT_NAME", "nioxon"),
                "SITE_DOMAIN": env_map.get("SITE_DOMAIN", "nioxplay.lan"),
                "LAN_IFACE": remote_nic,
                "LAN_IP": env_map.get("LAN_IP", "192.168.1.2"),
                "LAN_NETMASK": env_map.get("LAN_NETMASK", "24"),
                "WIFI_IFACE": remote_wifi_nic,
                "WIFI_SSID": env_map.get("WIFI_SSID", ""),
                "WIFI_PASSWORD": env_map.get("WIFI_PASSWORD", ""),
                "ENABLE_DHCP": env_map.get("ENABLE_DHCP", "true"),
                "APP_SOURCE_TYPE": "local",
                "API_SOURCE_VALUE": "/var/www/nioxplay/api",
                "FRONTEND_SOURCE_VALUE": "/var/www/nioxplay/frontend",
                "GITHUB_PAT": "",
            }
            sec_env_str = "\n".join(f"{k}={shlex.quote(str(v))}" for k, v in sec_cfg.items()) + "\n"
            prep_cmd = (
                "mkdir -p /opt/nioxon/config /var/www/nioxplay/api /var/www/nioxplay/frontend /opt/nioxon/media && "
                "chmod 750 /opt/nioxon/config && "
                f"printf %s {shlex.quote(sec_env_str)} > /opt/nioxon/config/runtime.env && chmod 600 /opt/nioxon/config/runtime.env"
            )
            rc, out = run_remote_ssh(target_ip, ssh_user, key_path, prep_cmd, ssh_password, use_sudo=True, timeout_sec=30)
            if rc != 0:
                raise RuntimeError(f"Failed preparing secondary /opt/nioxon config: {out}")

            if options.get("sync_app", True):
                # Install missing OS services on secondary if fresh Ubuntu (with public DNS bypass)
                pkg_check_cmd = wrap_apt_with_public_dns(
                    "missing=''; "
                    "for p in nginx php8.3-fpm mysql-server redis-server dnsmasq supervisor ffmpeg; do "
                    "  dpkg -s $p >/dev/null 2>&1 || missing=\"$missing $p\"; "
                    "done; "
                    "if [ -n \"$missing\" ]; then "
                    "  echo \"Installing base stack packages:$missing\"; "
                    "  for s in 00-system 02-network-manager 03-nginx 03b-local-cdn 04-php 05-mysql 06-node 07-redis 08-supervisor 09-ssl; do "
                    "    bash /opt/nioxon/provision/${s}.sh || exit 1; "
                    "  done; "
                    "  command -v dnsmasq >/dev/null 2>&1 || DEBIAN_FRONTEND=noninteractive apt-get install -y -q dnsmasq; "
                    "else "
                    "  echo 'Base stack packages already installed.'; "
                    "  bash /opt/nioxon/provision/03b-local-cdn.sh; "
                    "  bash /opt/nioxon/provision/09-ssl.sh; "
                    "fi",
                    remote_nic,
                )
                rc, out = run_remote_ssh(target_ip, ssh_user, key_path, pkg_check_cmd, ssh_password, use_sudo=True, timeout_sec=1200)
                disable_temp_clone_nat(nat_state)
                append_clone_log(out[-2000:], ssh_password)
                if rc != 0:
                    raise RuntimeError("Base stack installation failed on secondary (if offline Ubuntu, pre-install base packages or connect Wi-Fi).")

                # 3. Sync OTT API (with vendor/) & Vue Frontend (with dist/)
                update_clone_progress("3/6 Syncing OTT API & Frontend Bundle", 30, "")
                rc, out = run_rsync_with_progress(
                    f"{OTT_API_DIR}/",
                    f"{ssh_user}@{target_ip}:{OTT_API_DIR}/",
                    key_path, ssh_user, ssh_password, 30, 12, "OTT API",
                    extra_args=["--delete", "--exclude=.env", "--exclude=.git", "--exclude=storage/logs/*", "--exclude=storage/app/public/*", "--exclude=bootstrap/cache/*.php"],
                )
                if rc != 0:
                    raise RuntimeError(f"Failed syncing OTT API: {out}")

                rc, out = run_rsync_with_progress(
                    f"{FRONTEND_DIR}/",
                    f"{ssh_user}@{target_ip}:{FRONTEND_DIR}/",
                    key_path, ssh_user, ssh_password, 42, 6, "Frontend UI",
                    extra_args=["--delete", "--exclude=.git", "--exclude=node_modules"],
                )
                if rc != 0:
                    raise RuntimeError(f"Failed syncing Frontend UI: {out}")
                append_clone_log("✔ OTT API & Frontend bundle synced over LAN.", ssh_password)
            else:
                disable_temp_clone_nat(nat_state)

            # 4. Sync Media Storage (the heavy payload, streamed live!)
            if options.get("sync_media", True):
                update_clone_progress("4/6 Streaming Offline Media Over LAN", 48, "")
                pub_src = OTT_API_DIR / "storage" / "app" / "public"
                rc, out = run_remote_ssh(
                    target_ip, ssh_user, key_path,
                    f"mkdir -p {shlex.quote(str(pub_src))} /opt/nioxon/media/hls /opt/nioxon/media/apk",
                    ssh_password, use_sudo=True, timeout_sec=15,
                )
                if rc != 0:
                    raise RuntimeError(f"Failed creating media directories on secondary: {out}")

                if pub_src.is_dir():
                    rc, out = run_rsync_with_progress(
                        f"{pub_src}/",
                        f"{ssh_user}@{target_ip}:{pub_src}/",
                        key_path, ssh_user, ssh_password, 48, 22, "Public Media",
                    )
                    if rc != 0:
                        raise RuntimeError(f"Media rsync failed: {out}")

                if Path("/opt/nioxon/media").is_dir():
                    rc, out = run_rsync_with_progress(
                        "/opt/nioxon/media/",
                        f"{ssh_user}@{target_ip}:/opt/nioxon/media/",
                        key_path, ssh_user, ssh_password, 70, 12, "HLS/APK Media",
                    )
                    if rc != 0:
                        raise RuntimeError(f"HLS/Media rsync failed: {out}")
                run_remote_ssh(
                    target_ip, ssh_user, key_path,
                    "chown -R www-data:www-data /var/www/nioxplay/api/storage/app/public /opt/nioxon/media 2>/dev/null || true",
                    ssh_password, use_sudo=True, timeout_sec=30,
                )
                append_clone_log("✔ All media assets cloned over LAN.", ssh_password)

            # 5. Clone Catalog DB & Strip Bus Identity on Secondary
            if options.get("sync_db", True):
                update_clone_progress("5/6 Cloning Catalog DB & Resetting Bus Identity", 84, "")
                db_pass_file = Path("/opt/nioxon/config/db.pass")
                if not db_pass_file.is_file():
                    raise RuntimeError("Master /opt/nioxon/config/db.pass not found.")
                master_db_pass = db_pass_file.read_text(encoding="utf-8").strip()
                tables = [
                    "settings", "language", "genres", "actor_director", "series",
                    "season", "episodes", "movie_videos", "slider", "home_sections",
                    "creator_contents", "pages", "campaigns", "creatives",
                    "campaign_targets", "ad_settings", "media_sync_tasks",
                ]
                # Only dump tables that actually exist on Master
                rc, tbl_out, _ = run_cmd(
                    ["mysql", "-unioxplay", f"-p{master_db_pass}", "-h", "127.0.0.1", "-N", "-B", "nioxplay", "-e", "SHOW TABLES;"],
                    timeout=5,
                )
                existing_tables = [t for t in tables if t in set(tbl_out.splitlines())]
                if existing_tables:
                    dump_cmd = [
                        "mysqldump", "-unioxplay", f"-p{master_db_pass}", "-h", "127.0.0.1",
                        "--no-create-info", "--replace", "nioxplay",
                    ] + existing_tables
                    with open(dump_path, "w", encoding="utf-8") as df:
                        proc = subprocess.run(dump_cmd, stdout=df, stderr=subprocess.PIPE, text=True, timeout=60)
                    if proc.returncode != 0:
                        raise RuntimeError(f"Master mysqldump failed: {proc.stderr}")

                    # Configure secondary API DB, Nginx vhost, and migrations via 13-ott-api + copy frontend nginx config
                    sec_api_cmd = (
                        f"cd {OTT_API_DIR} && "
                        "bash /opt/nioxon/provision/13-ott-api.sh || exit 1; "
                        "sed -i -E '/^(NIOXADS_DEVICE_ID|NIOXADS_API_TOKEN|NIOXADS_DEVICE_TOKEN|BUS_ID)=/d' /var/www/nioxplay/api/.env; "
                        "chown -R www-data:www-data /var/www/nioxplay /opt/nioxon/media"
                    )
                    # Run 13-ott-api only for env/db/nginx/cron/supervisor (skip git pull since APP_SOURCE_TYPE=local)
                    # Update secondary runtime.env briefly? Actually 13-ott-api with APP_SOURCE_TYPE=local rsyncs /var/www/nioxplay/api onto itself harmlessly if skipped; safer to run DB/nginx steps directly:
                    site_domain = env_map.get("SITE_DOMAIN", "nioxplay.lan")
                    lan_ip = env_map.get("LAN_IP", "192.168.1.2")
                    import_script = (
                        f"cd {OTT_API_DIR} && "
                        "if [ ! -f .env ] && [ -f .env.example ]; then cp .env.example .env; fi && "
                        "DB_PASS_FILE=/opt/nioxon/config/db.pass && "
                        "if [ ! -f \"$DB_PASS_FILE\" ]; then printf 'A1!a%s' \"$(openssl rand -hex 20)\" > \"$DB_PASS_FILE\"; chmod 600 \"$DB_PASS_FILE\"; fi && "
                        "DB_PASS=$(cat \"$DB_PASS_FILE\") && "
                        "mysql --protocol=socket -u root -e \"CREATE DATABASE IF NOT EXISTS nioxplay CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; CREATE USER IF NOT EXISTS 'nioxplay'@'localhost' IDENTIFIED BY '${DB_PASS}'; ALTER USER 'nioxplay'@'localhost' IDENTIFIED BY '${DB_PASS}'; GRANT ALL PRIVILEGES ON nioxplay.* TO 'nioxplay'@'localhost'; FLUSH PRIVILEGES;\" && "
                        "sed -i -E '/^(APP_NAME|APP_ENV|APP_DEBUG|APP_URL|IS_BUS_SERVER|EDGE_LAN_IP|CLOUD_SERVER_URL|CLOUD_SYNC_TOKEN|DB_CONNECTION|DB_HOST|DB_PORT|DB_DATABASE|DB_USERNAME|DB_PASSWORD|CACHE_STORE|CACHE_DRIVER|SESSION_DRIVER|QUEUE_CONNECTION|REDIS_HOST|NIOXADS_DEVICE_ID|NIOXADS_API_TOKEN|NIOXADS_DEVICE_TOKEN|BUS_ID)=/d' .env && "
                        "cat >> .env <<EOF\n"
                        "APP_NAME=NioxPlay-API\nAPP_ENV=production\nAPP_DEBUG=false\n"
                        f"APP_URL=http://api.{site_domain}\nIS_BUS_SERVER=true\nEDGE_LAN_IP={lan_ip}\n"
                        "CLOUD_SERVER_URL=https://nioxplay.nioxon.cloud\nCLOUD_SYNC_TOKEN=NioxPlayToken16052025April\n"
                        "DB_CONNECTION=mysql\nDB_HOST=127.0.0.1\nDB_PORT=3306\nDB_DATABASE=nioxplay\nDB_USERNAME=nioxplay\nDB_PASSWORD=${DB_PASS}\n"
                        "CACHE_STORE=redis\nCACHE_DRIVER=redis\nSESSION_DRIVER=redis\nQUEUE_CONNECTION=redis\nREDIS_HOST=127.0.0.1\n"
                        "EOF\n"
                        "grep -q '^APP_KEY=base64:' .env || sudo -u www-data php artisan key:generate --force && "
                        "sudo -u www-data php artisan storage:link 2>/dev/null || true && "
                        "sudo -u www-data php artisan migrate --force && "
                        "chown -R www-data:www-data /var/www/nioxplay /opt/nioxon/media"
                    )
                    rc, out = run_remote_ssh(target_ip, ssh_user, key_path, import_script, ssh_password, use_sudo=True, timeout_sec=120)
                    append_clone_log(out[-1500:], ssh_password)
                    if rc != 0:
                        raise RuntimeError("Secondary DB setup/migration failed.")

                    # Push catalog SQL dump and import
                    rc, out = run_rsync_with_progress(
                        str(dump_path), f"{ssh_user}@{target_ip}:/tmp/nioxon_clone_catalog.sql",
                        key_path, ssh_user, ssh_password, 90, 4, "Catalog DB",
                    )
                    if rc != 0:
                        raise RuntimeError(f"Catalog SQL transfer failed: {out}")

                    load_sql_cmd = (
                        "DB_PASS=$(cat /opt/nioxon/config/db.pass) && "
                        "mysql -unioxplay -p\"$DB_PASS\" -h 127.0.0.1 nioxplay -e 'SET FOREIGN_KEY_CHECKS=0; SOURCE /tmp/nioxon_clone_catalog.sql; SET FOREIGN_KEY_CHECKS=1;' && "
                        "rm -f /tmp/nioxon_clone_catalog.sql && "
                        f"sudo -u www-data php {OTT_API_DIR}/artisan cache:clear && "
                        f"sudo -u www-data php {OTT_API_DIR}/artisan config:clear"
                    )
                    rc, out = run_remote_ssh(target_ip, ssh_user, key_path, load_sql_cmd, ssh_password, use_sudo=True, timeout_sec=60)
                    if rc != 0:
                        raise RuntimeError(f"Catalog SQL import failed: {out}")
                    append_clone_log("✔ Catalog database cloned (Unassigned Stock mode — bus linking cleared).", ssh_password)

            # 6. Write Secondary Nginx vhosts, captive redirect, monitoring & finalize 192.168.1.2
            update_clone_progress("6/6 Finalizing Nginx, Captive DNS & LAN Identity", 95, "")
            finalize_cmd = (
                "bash /opt/nioxon/provision/12-redirect.sh && "
                "bash /opt/nioxon/provision/15-monitoring.sh && "
                "bash /opt/nioxon/provision/16-maintenance.sh && "
                # Ensure Cron, Supervisor workers, and Nginx sites for API & Frontend exist
                "awk '/^# 6\\. Cron Schedule Runner/{f=1} f' /opt/nioxon/provision/13-ott-api.sh > /tmp/nx_api_nginx.sh && "
                "SITE_DOMAIN=" + shlex.quote(env_map.get("SITE_DOMAIN", "nioxplay.lan")) + " LAN_IP=" + shlex.quote(env_map.get("LAN_IP", "192.168.1.2")) + " API_DIR=/var/www/nioxplay/api bash /tmp/nx_api_nginx.sh && "
                "awk '/^# 3\\. Nginx Virtual Host/{f=1} f' /opt/nioxon/provision/14-niox-play.sh > /tmp/nx_web_nginx.sh && "
                "SITE_DOMAIN=" + shlex.quote(env_map.get("SITE_DOMAIN", "nioxplay.lan")) + " LAN_IP=" + shlex.quote(env_map.get("LAN_IP", "192.168.1.2")) + " FRONTEND_DIR=/var/www/nioxplay/frontend bash /tmp/nx_web_nginx.sh && "
                "rm -f /tmp/nx_api_nginx.sh /tmp/nx_web_nginx.sh && "
                "ln -sf /opt/nioxon/bin/nioxon /usr/local/bin/nioxon && chmod +x /opt/nioxon/bin/nioxon && "
                "rm -f /etc/sudoers.d/99-nioxon-rsync && "
                "systemctl restart php8.3-fpm nginx redis-server supervisor"
            )
            rc, out = run_remote_ssh(target_ip, ssh_user, key_path, finalize_cmd, ssh_password, use_sudo=True, timeout_sec=120)
            if rc != 0:
                append_clone_log(out[-1500:], ssh_password)
                raise RuntimeError("Failed configuring Nginx/Services on secondary server.")

            if options.get("switch_ip_on_finish", True):
                # Apply 192.168.1.2 LAN + Dnsmasq + UFW cleanly at the very end (2s delay so SSH exit returns 0 cleanly!)
                net_cmd = (
                    "nohup bash -c 'sleep 2; "
                    "bash /opt/nioxon/provision/10-lan.sh; "
                    "bash /opt/nioxon/provision/11-dns.sh; "
                    "bash /opt/nioxon/provision/01-security.sh' >/var/log/nioxon-clone-net.log 2>&1 &"
                )
                run_remote_ssh(target_ip, ssh_user, key_path, net_cmd, ssh_password, use_sudo=True, timeout_sec=20)
                append_clone_log(f"✔ Secondary server switching to {env_map.get('LAN_IP', '192.168.1.2')} (unplug from Master LAN before booting next PC).", ssh_password)

            update_clone_progress("Completed (Ready for Bus Linking)", 100, "Clone finished")
            rc_final = 0
        except Exception as exc:
            err_msg = str(exc)
            append_clone_log(f"❌ ERROR: {err_msg}", ssh_password)
            update_clone_progress("Failed", None, "")
        finally:
            disable_temp_clone_nat(nat_state)
            if dump_path.is_file():
                try:
                    dump_path.unlink()
                except OSError:
                    pass
            finished = time.time()
            with state_lock:
                clone_state["running"] = False
                clone_state["finished_at"] = finished
                clone_state["exit_code"] = rc_final
                clone_state["error"] = err_msg

            upsert_clone_history({
                "ip": target_ip,
                "mac": target_mac,
                "hostname": target_host,
                "nic": remote_nic if "remote_nic" in locals() else "",
                "status": "Completed (Unassigned Stock)" if rc_final == 0 else "Failed",
                "status_kind": "ok" if rc_final == 0 else "fail",
                "media_human": master_info.get("media_human", ""),
                "finished_at_iso": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(finished)),
                "note": "Ready for: sudo nioxon link-bus <KEY>" if rc_final == 0 else err_msg[:120],
            })

    threading.Thread(target=worker, daemon=True).start()
    return True, f"LAN clone started for {target_ip}"


# ---------------- Cloud Media & Catalog Sync Helpers ----------------
def _launch_artisan_sync_worker(artisan_args: list, label: str, initial_phase: str) -> tuple:
    if not (OTT_API_DIR / "artisan").is_file():
        return False, f"OTT API not installed yet at {OTT_API_DIR}."
    artisan = str(OTT_API_DIR / "artisan")

    with state_lock:
        if sync_state["running"]:
            return False, "A cloud sync job is already running."
        if job_state["running"] or clone_state["running"]:
            return False, "Another provisioning or clone task is running."
        sync_state.update({
            "running": True,
            "mode": label,
            "phase": initial_phase,
            "percent": 3,
            "current_item": "Connecting to Cloud Server...",
            "speed": "0 B/s",
            "downloaded_count": 0,
            "downloaded_bytes": "0 B",
            "cached_count": 0,
            "failed_count": 0,
            "done_items": 0,
            "total_items": 0,
            "pid": None,
            "summary": "",
            "started_at": time.time(),
            "finished_at": None,
            "exit_code": None,
            "log": f"▶ Starting {label}...",
        })

    def worker():
        rc = 1
        proc = None
        try:
            check_user = subprocess.run(["id", "www-data"], capture_output=True)
            if check_user.returncode == 0 and os.geteuid() == 0:
                cmd = ["sudo", "-u", "www-data", "php", artisan] + artisan_args
            else:
                cmd = ["php", artisan] + artisan_args

            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
                start_new_session=True,
            )
            with state_lock:
                sync_state["pid"] = proc.pid

            while True:
                line = proc.stdout.readline() if proc.stdout else ""
                if line == "" and proc.poll() is not None:
                    break
                if not line:
                    continue
                cleaned = clean_ansi(line).strip()
                if not cleaned:
                    continue
                m = SYNC_ITEM_RE.match(cleaned)
                dm = SYNC_DETAIL_RE.search(cleaned)
                with state_lock:
                    if m:
                        done_i = int(m.group(1))
                        tot_i = int(m.group(2))
                        pct_i = min(99, max(5, int(m.group(3))))
                        msg_part = m.group(4).split("|")[0].strip()
                        sync_state["done_items"] = done_i
                        sync_state["total_items"] = tot_i
                        sync_state["percent"] = pct_i
                        sync_state["current_item"] = msg_part
                        if msg_part.startswith("HLS:"):
                            sync_state["phase"] = "hls"
                        elif sync_state["phase"] in ("catalog", "database"):
                            sync_state["phase"] = "media"
                    elif "Updating local database tables" in cleaned or cleaned.startswith("Updating table:"):
                        sync_state["phase"] = "database"
                        sync_state["percent"] = max(sync_state["percent"], 8)
                        sync_state["current_item"] = cleaned
                    elif cleaned.startswith("Found ") or "parallel streams" in cleaned:
                        sync_state["phase"] = "hls" if "HLS" in cleaned else "media"
                        sync_state["percent"] = max(sync_state["percent"], 12)
                        sync_state["current_item"] = cleaned
                    elif cleaned.startswith("Sync Summary"):
                        sync_state["summary"] = cleaned
                        sync_state["phase"] = "done"
                        sync_state["percent"] = 100

                    if dm:
                        sync_state["speed"] = dm.group(1).strip()
                        sync_state["downloaded_count"] = int(dm.group(2))
                        sync_state["downloaded_bytes"] = dm.group(3).strip()
                        sync_state["cached_count"] = int(dm.group(4))
                        sync_state["failed_count"] = int(dm.group(5))

                    if not m or "|" not in cleaned or "FAILED" in cleaned or sync_state["done_items"] == sync_state["total_items"]:
                        buf = sync_state["log"]
                        sync_state["log"] = (buf + "\n" + cleaned)[-16000:]
            rc = proc.wait()
        except Exception as exc:
            with state_lock:
                sync_state["log"] = (sync_state["log"] + f"\n❌ Error: {exc}")[-16000:]
        finally:
            with state_lock:
                sync_state["running"] = False
                sync_state["pid"] = None
                sync_state["finished_at"] = time.time()
                sync_state["exit_code"] = rc
                if rc == 0:
                    sync_state["percent"] = 100
                    sync_state["phase"] = "done"
                    if not sync_state["summary"]:
                        sync_state["current_item"] = "Completed"
                else:
                    sync_state["phase"] = "error"

    threading.Thread(target=worker, daemon=True).start()
    return True, f"Started {label}"


def start_cloud_sync_job(mode: str) -> tuple:
    if mode == "images":
        return _launch_artisan_sync_worker(["ott:sync-cloud", "--images-only", "--concurrency=8"], "Posters & Catalog Sync", "catalog")
    if mode == "videos":
        return _launch_artisan_sync_worker(["ott:sync-cloud", "--videos-only", "--concurrency=6"], "Videos & HLS Only Sync", "catalog")
    if mode == "full":
        return _launch_artisan_sync_worker(["ott:sync-cloud", "--concurrency=6"], "Full Cloud Media & Video Sync", "catalog")
    if mode == "ads":
        return _launch_artisan_sync_worker(["niox:sync"], "Ads & Telemetry Sync", "ads")
    return False, "Unsupported sync mode."


def _run_artisan_json(artisan_args: list, timeout_sec: int = 25) -> tuple:
    if not (OTT_API_DIR / "artisan").is_file():
        return False, {"error": f"OTT API not installed yet at {OTT_API_DIR}."}
    artisan = str(OTT_API_DIR / "artisan")
    check_user = subprocess.run(["id", "www-data"], capture_output=True)
    if check_user.returncode == 0 and os.geteuid() == 0:
        cmd = ["sudo", "-u", "www-data", "php", artisan] + artisan_args
    else:
        cmd = ["php", artisan] + artisan_args
    rc, out, err = run_cmd(cmd, timeout=timeout_sec)
    raw = (out or "").strip()
    try:
        parsed = json.loads(raw) if raw else {}
    except json.JSONDecodeError:
        parsed = {"ok": False, "error": (err or raw or f"Artisan exited {rc}")[:240]}
    return (rc == 0 and bool(parsed.get("ok", rc == 0))), parsed


def get_library_list(media_type: str, status_filter: str, search: str) -> tuple:
    if media_type not in ("all", "movies", "series", "masala", "ads"):
        media_type = "all"
    if status_filter not in ("all", "downloaded", "missing"):
        status_filter = "all"
    clean_search = re.sub(r"[\r\n\0]+", "", search or "")[:80]
    args = ["ott:library", "list", f"--type={media_type}", f"--status={status_filter}"]
    if clean_search:
        args.append(f"--search={clean_search}")
    return _run_artisan_json(args, timeout_sec=30)


def start_library_fetch_job(media_type: str, item_id: int = 0, missing_only: bool = False) -> tuple:
    if media_type not in ("all", "movies", "movie", "series", "episode", "masala", "ads", "ad"):
        return False, "Unsupported media library type."
    if missing_only:
        return _launch_artisan_sync_worker(
            ["ott:library", "fetch", f"--type={media_type}", "--missing"],
            f"Fetch Missing ({media_type})",
            "media",
        )
    if item_id <= 0:
        return False, "Valid item ID is required."
    return _launch_artisan_sync_worker(
        ["ott:library", "fetch", f"--type={media_type}", f"--id={item_id}"],
        f"Fetch {media_type} #{item_id}",
        "media",
    )


def delete_library_item_local(media_type: str, item_id: int) -> tuple:
    if media_type not in ("movie", "movies", "episode", "series", "masala", "ad", "ads"):
        return False, {"error": "Unsupported media type."}
    if item_id <= 0:
        return False, {"error": "Invalid item ID."}
    return _run_artisan_json(["ott:library", "delete-local", f"--type={media_type}", f"--id={item_id}"], timeout_sec=20)


def get_media_queue_status() -> dict:
    ok, data = _run_artisan_json(["ott:library", "queue-status"], timeout_sec=10)
    if ok and isinstance(data, dict):
        return data
    return {
        "ok": False,
        "table_ready": False,
        "worker_active": False,
        "counts": {"pending": 0, "downloading": 0, "completed": 0, "failed": 0, "missing_404": 0, "paused": 0},
        "total_speed_human": "0 B/s",
        "bytes_downloaded_human": "0 B",
        "bytes_total_human": "0 B",
        "active_jobs": [],
        "recent_jobs": [],
    }


def retry_media_queue() -> tuple:
    return _run_artisan_json(["ott:library", "retry-failed"], timeout_sec=25)


def pause_media_queue() -> tuple:
    return _run_artisan_json(["ott:library", "pause-queue"], timeout_sec=15)


def stop_cloud_sync_job() -> tuple:
    with state_lock:
        if not sync_state["running"] or not sync_state.get("pid"):
            return False, "No cloud sync job is currently running."
        pid = int(sync_state["pid"])
    try:
        try:
            os.killpg(pid, signal.SIGTERM)
        except OSError:
            os.kill(pid, signal.SIGTERM)
        with state_lock:
            sync_state["log"] = (sync_state["log"] + "\n⏹ Sync stopped by operator.")[-16000:]
        return True, "Stopping cloud sync job..."
    except OSError as exc:
        return False, f"Failed to stop sync: {exc}"


# ---------------- Auto-Sync Cron & Data-Safe Queue Helpers ----------------
ADS_CRON_EXPRS = {
    "1m": "* * * * *",
    "2m": "*/2 * * * *",
    "5m": "*/5 * * * *",
    "15m": "*/15 * * * *",
    "30m": "*/30 * * * *",
    "1h": "0 * * * *",
}


def default_auto_sync_config() -> dict:
    return {
        "ads_enabled": True,
        "ads_interval": "5m",
        "ott_enabled": True,
        "ott_interval": "24h",
        "ott_hour": 2,
        "ott_mode": "full",
        "catch_up_on_reconnect": True,
    }


def read_auto_sync_config() -> dict:
    cfg = default_auto_sync_config()
    if AUTO_SYNC_FILE.is_file():
        try:
            raw = json.loads(AUTO_SYNC_FILE.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                cfg.update(raw)
        except (OSError, json.JSONDecodeError):
            pass
    return cfg


def get_unsynced_ad_logs_count() -> int:
    db_pass_file = Path("/opt/nioxon/config/db.pass")
    if not db_pass_file.is_file():
        return 0
    try:
        db_pass = db_pass_file.read_text(encoding="utf-8").strip()
        rc, out, _ = run_cmd(
            ["mysql", "-unioxplay", f"-p{db_pass}", "-h", "127.0.0.1", "-N", "-B", "nioxplay", "-e", "SELECT COUNT(*) FROM ad_logs WHERE is_synced = 0;"],
            timeout=4,
        )
        if rc == 0:
            val = out.strip().splitlines()[-1].strip()
            return int(val) if val.isdigit() else 0
    except Exception:
        pass
    return 0


def build_auto_sync_cron(cfg: dict) -> str:
    lines = [
        "# Managed by NIOXON Edge Setup UI — offline-safe Auto-Sync schedules",
        "SHELL=/bin/bash",
        "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        f"NIOXON_BASE_DIR={BASE_DIR}",
        "",
    ]
    runner = f"/usr/bin/python3 {AUTO_SYNC_BIN}"
    if cfg.get("ads_enabled"):
        expr = ADS_CRON_EXPRS.get(cfg.get("ads_interval", "5m"), "*/5 * * * *")
        lines.append(f"{expr} root {runner} --type=ads >/dev/null 2>&1")
    if cfg.get("ott_enabled"):
        hr = max(0, min(23, int(cfg.get("ott_hour", 2))))
        interval = cfg.get("ott_interval", "24h")
        if interval == "12h":
            ott_expr = "0 */12 * * *"
        elif interval == "6h":
            ott_expr = "0 */6 * * *"
        else:
            ott_expr = f"0 {hr} * * *"
        lines.append(f"{ott_expr} root {runner} --type=ott >/dev/null 2>&1")
    if cfg.get("catch_up_on_reconnect") and (cfg.get("ads_enabled") or cfg.get("ott_enabled")):
        lines.append(f"* * * * * root {runner} --type=watchdog >/dev/null 2>&1")
    return "\n".join(lines) + "\n"


def get_auto_sync_payload() -> dict:
    cfg = read_auto_sync_config()
    state = {}
    if AUTO_SYNC_STATE_FILE.is_file():
        try:
            raw_s = json.loads(AUTO_SYNC_STATE_FILE.read_text(encoding="utf-8"))
            if isinstance(raw_s, dict):
                state = raw_s
        except (OSError, json.JSONDecodeError):
            state = {}
    log_text = "No auto-sync cron events yet."
    if AUTO_SYNC_LOG_FILE.is_file():
        try:
            log_text = "\n".join(AUTO_SYNC_LOG_FILE.read_text(encoding="utf-8", errors="replace").splitlines()[-80:])
        except OSError:
            pass
    return {
        "config": cfg,
        "state": state,
        "log": log_text,
        "unsynced_logs": get_unsynced_ad_logs_count(),
        "cron_installed": AUTO_SYNC_CRON_FILE.is_file(),
        "cron_file": str(AUTO_SYNC_CRON_FILE),
        "cron_preview": build_auto_sync_cron(cfg),
    }


def save_auto_sync_config(payload: dict) -> tuple:
    ads_interval = str(payload.get("ads_interval", "5m")).strip()
    if ads_interval not in ADS_CRON_EXPRS:
        return False, "Invalid Ads sync interval."
    ott_interval = str(payload.get("ott_interval", "24h")).strip()
    if ott_interval not in ("24h", "12h", "6h"):
        return False, "Invalid OTT sync interval."
    try:
        ott_hour = int(payload.get("ott_hour", 2))
    except (TypeError, ValueError):
        return False, "OTT daily hour must be 0 to 23."
    if ott_hour < 0 or ott_hour > 23:
        return False, "OTT daily hour must be between 0 and 23."
    ott_mode = str(payload.get("ott_mode", "full")).strip()
    if ott_mode not in ("full", "images", "videos", "videos_first"):
        return False, "Invalid OTT sync mode."

    clean_cfg = {
        "ads_enabled": bool(payload.get("ads_enabled", False)),
        "ads_interval": ads_interval,
        "ott_enabled": bool(payload.get("ott_enabled", False)),
        "ott_interval": ott_interval,
        "ott_hour": ott_hour,
        "ott_mode": ott_mode,
        "catch_up_on_reconnect": bool(payload.get("catch_up_on_reconnect", True)),
    }

    try:
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        AUTO_SYNC_FILE.write_text(json.dumps(clean_cfg, indent=2), encoding="utf-8")
    except OSError as exc:
        return False, f"Failed to write auto_sync.json: {exc}"

    cron_note = "Saved."
    if AUTO_SYNC_CRON_FILE.parent.is_dir():
        try:
            if clean_cfg["ads_enabled"] or clean_cfg["ott_enabled"]:
                AUTO_SYNC_CRON_FILE.write_text(build_auto_sync_cron(clean_cfg), encoding="utf-8")
                os.chmod(AUTO_SYNC_CRON_FILE, 0o644)
                cron_note = f"Auto-sync cron updated at {AUTO_SYNC_CRON_FILE}."
            elif AUTO_SYNC_CRON_FILE.is_file():
                AUTO_SYNC_CRON_FILE.unlink()
                cron_note = "Auto-sync disabled and cron removed."
            else:
                cron_note = "Auto-sync disabled."
        except PermissionError:
            cron_note = "Saved config (run UI as root/systemd to write /etc/cron.d/nioxon-auto-sync)."
        except OSError as exc:
            return False, f"Saved config, but failed updating cron: {exc}"

    return True, cron_note


# ---------------- Netplan Wi-Fi Manager Helpers ----------------
def yaml_dq(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def unquote_yaml_scalar(raw: str) -> str:
    s = raw.strip()
    if len(s) >= 2 and s.startswith('"') and s.endswith('"'):
        inner = s[1:-1]
        return inner.replace('\\"', '"').replace("\\\\", "\\")
    if len(s) >= 2 and s.startswith("'") and s.endswith("'"):
        return s[1:-1].replace("''", "'")
    return s


def read_wifi_netplan() -> dict:
    """Parse /etc/netplan/60-nioxon-wifi.yaml without external PyYAML dependency."""
    result = {"iface": "", "access_points": {}}
    if not WIFI_NETPLAN_FILE.is_file():
        return result

    try:
        lines = WIFI_NETPLAN_FILE.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return result

    in_wifis = False
    in_aps = False
    current_ssid = None
    iface_indent = None
    ap_indent = None

    for line in lines:
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        indent = len(line) - len(line.lstrip(" "))
        stripped = line.strip()

        if indent == 2 and stripped == "wifis:":
            in_wifis = True
            in_aps = False
            continue
        if indent <= 2 and stripped != "wifis:":
            in_wifis = False
            in_aps = False
            continue
        if not in_wifis:
            continue

        if iface_indent is None or indent <= iface_indent:
            if stripped.endswith(":") and stripped != "access-points:":
                result["iface"] = unquote_yaml_scalar(stripped[:-1])
                iface_indent = indent
                in_aps = False
                current_ssid = None
                continue

        if stripped == "access-points:":
            in_aps = True
            ap_indent = None
            current_ssid = None
            continue

        if in_aps:
            if ap_indent is None:
                ap_indent = indent
            if indent == ap_indent and ":" in stripped:
                key_part, rest = stripped.split(":", 1)
                current_ssid = unquote_yaml_scalar(key_part)
                if current_ssid:
                    result["access_points"][current_ssid] = ""
                if rest.strip() == "{}":
                    current_ssid = None
            elif current_ssid and indent > ap_indent and stripped.startswith("password:"):
                pw_raw = stripped.split(":", 1)[1].strip()
                result["access_points"][current_ssid] = unquote_yaml_scalar(pw_raw)

    return result


def build_wifi_netplan_yaml(iface: str, access_points: dict, mask_passwords: bool = False) -> str:
    lines = [
        "network:",
        "  version: 2",
        "  renderer: NetworkManager",
        "  wifis:",
        f"    {iface}:",
        "      optional: true",
        "      dhcp4: true",
        "      dhcp6: false",
    ]
    if access_points:
        lines.append("      access-points:")
        for ssid, pw in access_points.items():
            if pw:
                shown_pw = "***REDACTED***" if mask_passwords else pw
                lines.append(f"        {yaml_dq(ssid)}:")
                lines.append(f"          password: {yaml_dq(shown_pw)}")
            else:
                lines.append(f"        {yaml_dq(ssid)}: {{}}")
    else:
        lines.append("      access-points: {}")
    return "\n".join(lines) + "\n"


def apply_wifi_netplan(iface: str, access_points: dict) -> tuple:
    if not IFACE_RE.match(iface):
        return False, "Select a valid USB Wi-Fi interface."

    WIFI_NETPLAN_FILE.parent.mkdir(parents=True, exist_ok=True)
    yaml_text = build_wifi_netplan_yaml(iface, access_points, mask_passwords=False)
    tmp_file = WIFI_NETPLAN_FILE.with_suffix(".yaml.tmp")
    try:
        tmp_file.write_text(yaml_text, encoding="utf-8")
        os.chmod(tmp_file, 0o600)
        os.replace(tmp_file, WIFI_NETPLAN_FILE)
    except OSError as exc:
        return False, f"Failed writing {WIFI_NETPLAN_FILE}: {exc}"

    run_cmd(["rfkill", "unblock", "wifi"], timeout=5)
    run_cmd(["nmcli", "radio", "wifi", "on"], timeout=5)
    run_cmd(["nmcli", "device", "set", iface, "managed", "yes"], timeout=5)
    run_cmd(["nmcli", "connection", "delete", "nioxon-wan"], timeout=5)

    rc, out, err = run_cmd(["netplan", "generate"], timeout=15)
    if rc != 0:
        return False, f"netplan generate failed: {(err or out).strip()}"

    rc, out, err = run_cmd(["netplan", "apply"], timeout=25)
    if rc != 0:
        return False, f"netplan apply failed: {(err or out).strip()}"

    return True, f"Saved Netplan config ({WIFI_NETPLAN_FILE}) and applied."


def get_wifi_status_payload(scan: bool = False, requested_iface: str = "") -> dict:
    env_map = parse_runtime_env()
    _, wifis = detect_interfaces()
    saved_np = read_wifi_netplan()

    active_iface = requested_iface.strip() or saved_np.get("iface") or env_map.get("WIFI_IFACE", "")
    if not active_iface and wifis:
        active_iface = wifis[0]["name"]

    networks = scan_wifi_networks(active_iface) if scan else []
    active_ssid = ""
    for net in networks:
        if net.get("active"):
            active_ssid = net["ssid"]
            break
    if not active_ssid and active_iface:
        rc, out, _ = run_cmd(["nmcli", "-t", "-f", "ACTIVE,SSID,DEVICE", "device", "wifi"], timeout=6)
        if rc == 0:
            for row in out.splitlines():
                parts = row.split(":")
                if len(parts) >= 3 and parts[0] == "yes" and parts[2] == active_iface:
                    active_ssid = parts[1]
                    break

    wan_ip = get_iface_ipv4(active_iface) if active_iface else ""
    lan_ip = env_map.get("LAN_IP", "192.168.1.2")
    overlap = bool(wan_ip and lan_ip and wan_ip.split("/")[0].rsplit(".", 1)[0] == lan_ip.rsplit(".", 1)[0])

    saved_list = [
        {"ssid": s, "has_password": bool(pw), "active": (s == active_ssid)}
        for s, pw in saved_np.get("access_points", {}).items()
    ]
    preview_yaml = ""
    if WIFI_NETPLAN_FILE.is_file() and saved_np.get("iface"):
        preview_yaml = build_wifi_netplan_yaml(saved_np["iface"], saved_np["access_points"], mask_passwords=True)

    return {
        "wifis": wifis,
        "active_iface": active_iface,
        "active_ssid": active_ssid,
        "wan_ip": wan_ip,
        "subnet_overlap": overlap,
        "netplan_file": str(WIFI_NETPLAN_FILE),
        "saved_networks": saved_list,
        "netplan_yaml_preview": preview_yaml,
        "networks": networks,
    }


class NioxonUIHandler(BaseHTTPRequestHandler):
    server_version = "NioxonSetupUI/1.0"

    def log_message(self, format, *args):
        # Suppress default HTTP access logs so credentials/paths are never logged
        return

    def send_security_headers(self, content_type: str, extra_headers=None, cache_control="no-store, max-age=0"):
        self.send_header("Content-Type", content_type)
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self'; "
            "img-src 'self' data:; connect-src 'self'; "
            "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'",
        )
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        self.send_header("Cache-Control", cache_control)
        if extra_headers:
            for k, v in extra_headers:
                self.send_header(k, v)

    def send_json(self, status_code: int, payload: dict, extra_headers=None):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status_code)
        self.send_security_headers("application/json; charset=utf-8", extra_headers)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_json_body(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return None, "Invalid Content-Length"
        if length <= 0 or length > MAX_BODY_BYTES:
            return None, "Invalid request body size"
        raw = self.rfile.read(length)
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None, "Malformed JSON payload"
        if not isinstance(parsed, dict):
            return None, "JSON payload must be an object"
        return parsed, None

    def get_session(self):
        cookie_hdr = self.headers.get("Cookie", "")
        if not cookie_hdr:
            return None, None
        jar = cookies.SimpleCookie()
        try:
            jar.load(cookie_hdr)
        except cookies.CookieError:
            return None, None
        morsel = jar.get("nioxon_session")
        if not morsel:
            return None, None
        sid = morsel.value
        now = time.time()
        with state_lock:
            sess = sessions.get(sid)
            if not sess or sess["expires"] < now:
                sessions.pop(sid, None)
                return None, None
            sess["expires"] = now + SESSION_TTL_SECONDS
            return sid, dict(sess)

    def require_auth(self, check_csrf: bool = False):
        sid, sess = self.get_session()
        if not sess:
            self.send_json(401, {"error": "Authentication required"})
            return None, None
        if check_csrf:
            csrf_hdr = self.headers.get("X-CSRF-Token", "")
            if not csrf_hdr or not hmac.compare_digest(csrf_hdr, sess["csrf"]):
                self.send_json(403, {"error": "Invalid CSRF token"})
                return None, None
        return sid, sess

    def handle_unsupported_method(self):
        self.send_json(405, {"error": "Method not allowed"})

    do_PUT = handle_unsupported_method
    do_DELETE = handle_unsupported_method
    do_PATCH = handle_unsupported_method
    do_OPTIONS = handle_unsupported_method
    do_TRACE = handle_unsupported_method

    def check_private_client(self) -> bool:
        if not getattr(self.server, "private_only", False):
            return True
        raw_ip = str(self.client_address[0]).strip()
        if raw_ip.startswith("::ffff:"):
            raw_ip = raw_ip[7:]
        try:
            ip_obj = ipaddress.ip_address(raw_ip)
            if ip_obj.is_loopback or ip_obj.is_private or ip_obj.is_link_local:
                return True
        except ValueError:
            pass
        self.send_json(403, {"error": "Access restricted to local/LAN/private Wi-Fi networks."})
        return False

    def do_GET(self):
        if not self.check_private_client():
            return
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path in STATIC_FILES:
            fname, ctype = STATIC_FILES[path]
            file_path = (UI_DIR / fname).resolve()
            if not str(file_path).startswith(str(UI_DIR) + os.sep) or not file_path.is_file():
                self.send_json(404, {"error": "Asset not found"})
                return
            content = file_path.read_bytes()
            extra_hdrs = []
            cache_ctrl = "no-store, max-age=0"
            if path == "/sw.js":
                cache_ctrl = "no-cache"
                extra_hdrs.append(("Service-Worker-Allowed", "/"))
            elif path == "/manifest.webmanifest" or path.startswith("/assets/"):
                cache_ctrl = "public, max-age=3600"
            self.send_response(200)
            self.send_security_headers(ctype, extra_headers=extra_hdrs or None, cache_control=cache_ctrl)
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)
            return

        if path == "/ca.crt":
            for ca_cand in (Path("/var/www/captive/ca.crt"), Path("/etc/nginx/ssl/NioxonCA.pem")):
                if ca_cand.is_file():
                    content = ca_cand.read_bytes()
                    self.send_response(200)
                    self.send_security_headers(
                        "application/x-x509-ca-cert",
                        extra_headers=[("Content-Disposition", 'attachment; filename="NioxonCA.crt"')],
                        cache_control="public, max-age=3600",
                    )
                    self.send_header("Content-Length", str(len(content)))
                    self.end_headers()
                    self.wfile.write(content)
                    return
            self.send_json(404, {"error": "Local CA certificate not generated yet (run 09-ssl.sh)."})
            return

        if path == "/api/session":
            _, sess = self.get_session()
            if not sess:
                self.send_json(200, {"authenticated": False})
            else:
                self.send_json(200, {"authenticated": True, "csrf_token": sess["csrf"]})
            return

        _, sess = self.require_auth(check_csrf=False)
        if not sess:
            return

        if path == "/api/config":
            env_map = parse_runtime_env()
            safe_cfg = {
                k: v for k, v in env_map.items() if k not in ("GITHUB_PAT", "WIFI_PASSWORD")
            }
            safe_cfg["HAS_GITHUB_PAT"] = bool(env_map.get("GITHUB_PAT"))
            safe_cfg["HAS_WIFI_PASSWORD"] = bool(env_map.get("WIFI_PASSWORD"))
            self.send_json(200, {"config": safe_cfg})
            return

        if path == "/api/network":
            qs = urllib.parse.parse_qs(parsed.query)
            scan = qs.get("scan", ["0"])[0] == "1"
            wifi_iface = qs.get("wifi_iface", [""])[0].strip()
            ethernets, wifis = detect_interfaces()
            if not wifi_iface and wifis:
                wifi_iface = wifis[0]["name"]
            networks = scan_wifi_networks(wifi_iface) if scan else []
            self.send_json(
                200,
                {
                    "ethernets": ethernets,
                    "wifis": wifis,
                    "networks": networks,
                    "ip_forward": check_ip_forward(),
                },
            )
            return

        if path == "/api/status":
            env_map = parse_runtime_env()
            steps, failed_step = get_steps_progress()
            with state_lock:
                job_copy = dict(job_state)
            self.send_json(
                200,
                {
                    "steps": steps,
                    "failed_step": failed_step,
                    "services": get_service_statuses(),
                    "metrics": get_system_metrics(),
                    "ip_forward": check_ip_forward(),
                    "job": job_copy,
                    "log_tail": read_provision_log_tail(env_map),
                },
            )
            return

        if path == "/api/clone/peers":
            self.send_json(200, {"peers": discover_lan_peers()})
            return

        if path == "/api/clone/status":
            with state_lock:
                cstate = dict(clone_state)
            self.send_json(
                200,
                {
                    "master": get_master_info(),
                    "clone": cstate,
                    "history": read_clone_history(),
                },
            )
            return

        if path == "/api/wifi/status":
            qs = urllib.parse.parse_qs(parsed.query)
            scan = qs.get("scan", ["0"])[0] == "1"
            iface = qs.get("wifi_iface", [""])[0].strip()
            self.send_json(200, get_wifi_status_payload(scan=scan, requested_iface=iface))
            return

        if path == "/api/sync/status":
            with state_lock:
                sstate = dict(sync_state)
            self.send_json(
                200,
                {
                    "sync": sstate,
                    "master": get_master_info(),
                    "autosync": get_auto_sync_payload(),
                    "queue": get_media_queue_status(),
                },
            )
            return

        if path == "/api/sync/queue":
            self.send_json(200, get_media_queue_status())
            return

        if path == "/api/sync/autosync":
            self.send_json(200, get_auto_sync_payload())
            return

        if path == "/api/library":
            qs = urllib.parse.parse_qs(parsed.query)
            media_type = qs.get("type", ["all"])[0].strip().lower()
            status_filter = qs.get("status", ["all"])[0].strip().lower()
            search = qs.get("search", [""])[0]
            ok, data = get_library_list(media_type, status_filter, search)
            self.send_json(200 if ok else 500, data)
            return

        if path == "/api/qr/config":
            env_map = parse_runtime_env()
            master = get_master_info()
            saved = {}
            if QR_POSTER_FILE.is_file():
                try:
                    raw_saved = json.loads(QR_POSTER_FILE.read_text(encoding="utf-8"))
                    if isinstance(raw_saved, dict):
                        saved = raw_saved
                except (OSError, json.JSONDecodeError):
                    saved = {}
            cfg = {
                "bus_wifi_ssid": str(saved.get("bus_wifi_ssid") or "NioxPlay-Bus")[:32],
                "bus_wifi_security": "WPA" if saved.get("bus_wifi_security") == "WPA" else "nopass",
                "bus_wifi_password": str(saved.get("bus_wifi_password") or "")[:63],
                "edge_ip": str(saved.get("edge_ip") or env_map.get("LAN_IP", "192.168.1.2")),
                "portal_domain": str(saved.get("portal_domain") or env_map.get("SITE_DOMAIN", "nioxplay.lan")),
                "bus_number": str(saved.get("bus_number") or master.get("bus_id") or master.get("device_id") or "")[:40],
                "operator_name": str(saved.get("operator_name") or "0-DATA IN-BUS ENTERTAINMENT")[:48],
                "card_size": str(saved.get("card_size") or "standee_4x6"),
                "theme": str(saved.get("theme") or "phonepe_classic"),
                "show_password": bool(saved.get("show_password", True)),
                "embed_logo": bool(saved.get("embed_logo", True)),
            }
            self.send_json(200, {"qr": cfg})
            return

        self.send_json(404, {"error": "Endpoint not found"})

    def do_POST(self):
        if not self.check_private_client():
            return
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/login":
            client_ip = self.client_address[0]
            now = time.time()
            with state_lock:
                fail_info = login_failures.get(client_ip, {"count": 0, "locked_until": 0.0})
                if fail_info["locked_until"] > now:
                    self.send_json(429, {"error": "Too many failed attempts. Try again shortly."})
                    return

            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return

            pin = str(payload.get("pin", "")).strip()
            expected_pin = self.server.setup_pin
            if not pin or not hmac.compare_digest(pin, expected_pin):
                with state_lock:
                    fail_info["count"] += 1
                    if fail_info["count"] >= MAX_LOGIN_ATTEMPTS:
                        fail_info["locked_until"] = now + LOCKOUT_SECONDS
                        fail_info["count"] = 0
                    login_failures[client_ip] = fail_info
                self.send_json(401, {"error": "Invalid setup PIN"})
                return

            sid = secrets.token_urlsafe(32)
            csrf_tok = secrets.token_hex(32)
            with state_lock:
                login_failures.pop(client_ip, None)
                sessions[sid] = {"csrf": csrf_tok, "expires": now + SESSION_TTL_SECONDS}

            # TODO(security): Local edge setup UI runs over HTTP before TLS/Nginx is provisioned;
            # Secure cookie flag is omitted on plain HTTP so localhost/LAN browsers send the session cookie.
            cookie_val = f"nioxon_session={sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age={SESSION_TTL_SECONDS}"
            self.send_json(
                200,
                {"authenticated": True, "csrf_token": csrf_tok},
                extra_headers=[("Set-Cookie", cookie_val)],
            )
            return

        if path == "/api/logout":
            sid, _ = self.require_auth(check_csrf=True)
            if not sid:
                return
            with state_lock:
                sessions.pop(sid, None)
            clear_cookie = "nioxon_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0"
            self.send_json(200, {"ok": True}, extra_headers=[("Set-Cookie", clear_cookie)])
            return

        _, sess = self.require_auth(check_csrf=True)
        if not sess:
            return

        if path == "/api/config":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return
            existing = parse_runtime_env()
            validated, val_errors = validate_config_payload(payload, existing)
            if val_errors:
                self.send_json(400, {"error": val_errors[0], "errors": val_errors})
                return
            save_runtime_env(validated)
            self.send_json(200, {"ok": True, "message": "Configuration saved to runtime.env"})
            return

        if path == "/api/action":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return
            action = str(payload.get("action", "")).strip()
            step_arg = str(payload.get("step", "")).strip()

            if action == "rollback_step":
                if step_arg not in ALLOWED_STEP_IDS:
                    self.send_json(400, {"error": "Invalid step identifier"})
                    return
                ok, msg = start_background_action("rollback_step", step_arg)
            elif action in ALLOWED_ACTIONS:
                if action in ("install", "resume", "retry") and not RUNTIME_ENV.is_file():
                    self.send_json(400, {"error": "Save configuration before running provisioning."})
                    return
                ok, msg = start_background_action(action)
            else:
                self.send_json(400, {"error": "Unsupported action"})
                return

            if not ok:
                self.send_json(409, {"error": msg})
                return
            self.send_json(202, {"ok": True, "message": msg})
            return

        if path == "/api/sync/stop":
            pause_media_queue()
            ok, msg = stop_cloud_sync_job()
            if not ok:
                self.send_json(200, {"ok": True, "message": "Background media download queue paused (.part files kept for resume)."})
                return
            self.send_json(200, {"ok": True, "message": msg})
            return

        if path == "/api/sync/retry-failed":
            ok, data = retry_media_queue()
            self.send_json(200 if ok else 400, data)
            return

        if path == "/api/sync/pause":
            ok, data = pause_media_queue()
            self.send_json(200 if ok else 400, data)
            return

        if path == "/api/library/fetch":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return
            media_type = str(payload.get("type", "all")).strip().lower()
            missing_only = bool(payload.get("missing_only", False))
            try:
                item_id = int(payload.get("id", 0) or 0)
            except (TypeError, ValueError):
                item_id = 0
            ok, msg = start_library_fetch_job(media_type, item_id=item_id, missing_only=missing_only)
            if not ok:
                code = 409 if "already running" in msg or "Another" in msg else 400
                self.send_json(code, {"error": msg})
                return
            self.send_json(202, {"ok": True, "message": msg})
            return

        if path == "/api/library/delete-local":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return
            media_type = str(payload.get("type", "")).strip().lower()
            try:
                item_id = int(payload.get("id", 0) or 0)
            except (TypeError, ValueError):
                item_id = 0
            ok, data = delete_library_item_local(media_type, item_id)
            self.send_json(200 if ok else 400, data)
            return

        if path == "/api/sync/autosync":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return
            ok, msg = save_auto_sync_config(payload)
            if not ok:
                self.send_json(400, {"error": msg})
                return
            self.send_json(200, {"ok": True, "message": msg, **get_auto_sync_payload()})
            return

        if path == "/api/clone/prepare-master":
            ok, msg = clear_master_bus_identity()
            self.send_json(200, {"ok": ok, "message": msg, "master": get_master_info()})
            return

        if path == "/api/clone/start":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return

            target_ip = str(payload.get("target_ip", "")).strip()
            ssh_user = str(payload.get("ssh_user", "")).strip()
            ssh_password = str(payload.get("ssh_password", ""))
            env_map = parse_runtime_env()
            master_ip = env_map.get("LAN_IP", "192.168.1.2").strip()

            try:
                ip_obj = ipaddress.IPv4Address(target_ip)
                if not ip_obj.is_private or target_ip == master_ip:
                    self.send_json(400, {"error": f"Target IP must be a private LAN IP different from Master ({master_ip})."})
                    return
            except ipaddress.AddressValueError:
                self.send_json(400, {"error": "Enter a valid target LAN IPv4 address."})
                return

            if not SSH_USER_RE.match(ssh_user):
                self.send_json(400, {"error": "Enter a valid Linux SSH username (e.g., nioxplay or ubuntu)."})
                return

            options = {
                "sync_app": bool(payload.get("sync_app", True)),
                "sync_media": bool(payload.get("sync_media", True)),
                "sync_db": bool(payload.get("sync_db", True)),
                "switch_ip_on_finish": bool(payload.get("switch_ip_on_finish", True)),
            }
            ok, msg = start_clone_job(target_ip, ssh_user, ssh_password, options)
            if not ok:
                self.send_json(409, {"error": msg})
                return
            self.send_json(202, {"ok": True, "message": msg})
            return

        if path == "/api/sync/stop":
            pause_media_queue()
            ok, msg = stop_cloud_sync_job()
            if not ok:
                self.send_json(200, {"ok": True, "message": "Background media download queue paused (.part files kept for resume)."})
                return
            self.send_json(200, {"ok": True, "message": msg})
            return

        if path == "/api/sync/retry-failed":
            ok, data = retry_media_queue()
            self.send_json(200 if ok else 400, data)
            return

        if path == "/api/sync/pause":
            ok, data = pause_media_queue()
            self.send_json(200 if ok else 400, data)
            return

        if path == "/api/library/fetch":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return
            media_type = str(payload.get("type", "all")).strip().lower()
            missing_only = bool(payload.get("missing_only", False))
            try:
                item_id = int(payload.get("id", 0) or 0)
            except (TypeError, ValueError):
                item_id = 0
            ok, msg = start_library_fetch_job(media_type, item_id=item_id, missing_only=missing_only)
            if not ok:
                code = 409 if "already running" in msg or "Another" in msg else 400
                self.send_json(code, {"error": msg})
                return
            self.send_json(202, {"ok": True, "message": msg})
            return

        if path == "/api/library/delete-local":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return
            media_type = str(payload.get("type", "")).strip().lower()
            try:
                item_id = int(payload.get("id", 0) or 0)
            except (TypeError, ValueError):
                item_id = 0
            ok, data = delete_library_item_local(media_type, item_id)
            self.send_json(200 if ok else 400, data)
            return

        if path == "/api/sync/autosync":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return
            ok, msg = save_auto_sync_config(payload)
            if not ok:
                self.send_json(400, {"error": msg})
                return
            self.send_json(200, {"ok": True, "message": msg, **get_auto_sync_payload()})
            return

        if path == "/api/wifi/save":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return

            iface = str(payload.get("wifi_iface", "")).strip()
            ssid = str(payload.get("ssid", "")).strip()
            password = str(payload.get("password", ""))
            open_network = bool(payload.get("open_network", False))
            replace_all = bool(payload.get("replace_all", False))

            if not IFACE_RE.match(iface):
                self.send_json(400, {"error": "Select a valid USB Wi-Fi interface."})
                return
            if not ssid or len(ssid) > 32 or any(ch in ssid for ch in ("\r", "\n", "\0")):
                self.send_json(400, {"error": "Enter a valid Wi-Fi SSID (1-32 characters)."})
                return
            if len(password) > 63 or any(ch in password for ch in ("\r", "\n", "\0")):
                self.send_json(400, {"error": "Wi-Fi password must be 63 characters or fewer with no line breaks."})
                return

            existing_env = parse_runtime_env()
            if iface == existing_env.get("LAN_IFACE", ""):
                self.send_json(400, {"error": "USB Wi-Fi interface cannot be the same as LAN_IFACE."})
                return

            saved_np = read_wifi_netplan()
            aps = {} if replace_all else dict(saved_np.get("access_points", {}))
            if open_network:
                aps[ssid] = ""
            elif password != "":
                aps[ssid] = password
            elif ssid not in aps:
                aps[ssid] = ""

            ok, msg = apply_wifi_netplan(iface, aps)
            if not ok:
                self.send_json(500, {"error": msg})
                return

            # Keep runtime.env synced with active Wi-Fi settings
            existing_env["WIFI_IFACE"] = iface
            existing_env["WIFI_SSID"] = ssid
            existing_env["WIFI_PASSWORD"] = aps.get(ssid, "")
            save_runtime_env(existing_env)

            status_payload = get_wifi_status_payload(scan=False, requested_iface=iface)
            self.send_json(200, {"ok": True, "message": msg, "wifi": status_payload})
            return

        if path == "/api/wifi/forget":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return
            ssid = str(payload.get("ssid", "")).strip()
            saved_np = read_wifi_netplan()
            aps = dict(saved_np.get("access_points", {}))
            if ssid not in aps:
                self.send_json(404, {"error": f"SSID '{ssid}' is not in Netplan."})
                return
            del aps[ssid]
            iface = saved_np.get("iface") or parse_runtime_env().get("WIFI_IFACE", "")
            if aps and iface and IFACE_RE.match(iface):
                ok, msg = apply_wifi_netplan(iface, aps)
                if not ok:
                    self.send_json(500, {"error": msg})
                    return
            else:
                if WIFI_NETPLAN_FILE.is_file():
                    WIFI_NETPLAN_FILE.unlink()
                run_cmd(["netplan", "generate"], timeout=10)
                run_cmd(["netplan", "apply"], timeout=20)
                msg = f"Removed '{ssid}' and cleared {WIFI_NETPLAN_FILE}."

            existing_env = parse_runtime_env()
            if existing_env.get("WIFI_SSID") == ssid:
                next_ssid = next(iter(aps.keys()), "")
                existing_env["WIFI_SSID"] = next_ssid
                existing_env["WIFI_PASSWORD"] = aps.get(next_ssid, "") if next_ssid else ""
                save_runtime_env(existing_env)

            status_payload = get_wifi_status_payload(scan=False, requested_iface=iface)
            self.send_json(200, {"ok": True, "message": msg, "wifi": status_payload})
            return

        if path == "/api/sync/start":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return
            mode = str(payload.get("mode", "images")).strip().lower()
            ok, msg = start_cloud_sync_job(mode)
            if not ok:
                code = 409 if "already running" in msg or "Another" in msg else 400
                self.send_json(code, {"error": msg})
                return
            self.send_json(202, {"ok": True, "message": msg})
            return

        if path == "/api/sync/stop":
            pause_media_queue()
            ok, msg = stop_cloud_sync_job()
            if not ok:
                self.send_json(200, {"ok": True, "message": "Background media download queue paused (.part files kept for resume)."})
                return
            self.send_json(200, {"ok": True, "message": msg})
            return

        if path == "/api/sync/retry-failed":
            ok, data = retry_media_queue()
            self.send_json(200 if ok else 400, data)
            return

        if path == "/api/sync/pause":
            ok, data = pause_media_queue()
            self.send_json(200 if ok else 400, data)
            return

        if path == "/api/library/fetch":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return
            media_type = str(payload.get("type", "all")).strip().lower()
            missing_only = bool(payload.get("missing_only", False))
            try:
                item_id = int(payload.get("id", 0) or 0)
            except (TypeError, ValueError):
                item_id = 0
            ok, msg = start_library_fetch_job(media_type, item_id=item_id, missing_only=missing_only)
            if not ok:
                code = 409 if "already running" in msg or "Another" in msg else 400
                self.send_json(code, {"error": msg})
                return
            self.send_json(202, {"ok": True, "message": msg})
            return

        if path == "/api/library/delete-local":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return
            media_type = str(payload.get("type", "")).strip().lower()
            try:
                item_id = int(payload.get("id", 0) or 0)
            except (TypeError, ValueError):
                item_id = 0
            ok, data = delete_library_item_local(media_type, item_id)
            self.send_json(200 if ok else 400, data)
            return

        if path == "/api/sync/autosync":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return
            ok, msg = save_auto_sync_config(payload)
            if not ok:
                self.send_json(400, {"error": msg})
                return
            self.send_json(200, {"ok": True, "message": msg, **get_auto_sync_payload()})
            return

        if path == "/api/wifi-test":
            env_map = parse_runtime_env()
            lan_ip = env_map.get("LAN_IP", "192.168.1.2")
            wifi_iface = env_map.get("WIFI_IFACE", "")
            wan_ip = get_iface_ipv4(wifi_iface) if wifi_iface else ""
            overlap = False
            if wan_ip and lan_ip:
                overlap = wan_ip.split("/")[0].rsplit(".", 1)[0] == lan_ip.rsplit(".", 1)[0]
            rc, _, _ = run_cmd(["curl", "-fsSL", "--connect-timeout", "4", "https://1.1.1.1"], timeout=6)
            self.send_json(
                200,
                {
                    "internet_ok": rc == 0,
                    "wan_ip": wan_ip,
                    "subnet_overlap": overlap,
                },
            )
            return

        if path == "/api/qr/config":
            payload, err = self.read_json_body()
            if err:
                self.send_json(400, {"error": err})
                return
            ssid = str(payload.get("bus_wifi_ssid", "")).strip()
            if not ssid or len(ssid) > 32:
                self.send_json(400, {"error": "Bus Wi-Fi SSID must be 1 to 32 characters."})
                return
            sec = "WPA" if payload.get("bus_wifi_security") == "WPA" else "nopass"
            pw = str(payload.get("bus_wifi_password", ""))
            if sec == "WPA" and (len(pw) < 8 or len(pw) > 63):
                self.send_json(400, {"error": "WPA2 Wi-Fi password must be 8 to 63 characters."})
                return
            edge_ip = str(payload.get("edge_ip", "192.168.1.2")).strip()
            try:
                ipaddress.IPv4Address(edge_ip)
            except ipaddress.AddressValueError:
                self.send_json(400, {"error": "Invalid Edge Server IPv4 address."})
                return
            portal_domain = str(payload.get("portal_domain", "nioxplay.lan")).strip().lower()
            if portal_domain and not DOMAIN_RE.match(portal_domain):
                self.send_json(400, {"error": "Invalid portal domain."})
                return
            card_size = str(payload.get("card_size", "standee_4x6"))
            if card_size not in ("standee_4x6", "poster_a5", "sticker_4x5", "square_4x4"):
                card_size = "standee_4x6"
            theme = "nioxplay_dark" if payload.get("theme") == "nioxplay_dark" else "phonepe_classic"

            clean_cfg = {
                "bus_wifi_ssid": ssid,
                "bus_wifi_security": sec,
                "bus_wifi_password": pw if sec == "WPA" else "",
                "edge_ip": edge_ip,
                "portal_domain": portal_domain or "nioxplay.lan",
                "bus_number": str(payload.get("bus_number", "")).strip()[:40],
                "operator_name": str(payload.get("operator_name", "0-DATA IN-BUS ENTERTAINMENT")).strip()[:48]
                or "0-DATA IN-BUS ENTERTAINMENT",
                "card_size": card_size,
                "theme": theme,
                "show_password": bool(payload.get("show_password", True)),
                "embed_logo": bool(payload.get("embed_logo", True)),
            }
            try:
                CONFIG_DIR.mkdir(parents=True, exist_ok=True)
                QR_POSTER_FILE.write_text(json.dumps(clean_cfg, indent=2), encoding="utf-8")
                os.chmod(QR_POSTER_FILE, 0o600)
            except OSError as exc:
                self.send_json(500, {"error": f"Failed to save QR defaults: {exc}"})
                return
            self.send_json(200, {"ok": True, "qr": clean_cfg, "message": "QR poster defaults saved for this bus."})
            return

        self.send_json(404, {"error": "Endpoint not found"})


def main():
    parser = argparse.ArgumentParser(description="NIOXON Edge Setup & Management UI")
    parser.add_argument("--bind", default="127.0.0.1", help="Bind IP (127.0.0.1, LAN IP, or 0.0.0.0 with --private-only)")
    parser.add_argument("--port", type=int, default=9090, help="TCP port (default: 9090)")
    parser.add_argument("--private-only", action="store_true", help="Restrict HTTP access strictly to localhost and private RFC1918 LAN/Wi-Fi IPs")
    args = parser.parse_args()

    if (args.bind == "0.0.0.0" or args.bind == "::") and not args.private_only:
        print("Error: Refusing to bind to 0.0.0.0/:: without --private-only.", file=sys.stderr)
        sys.exit(1)

    env_pin = os.environ.get("NIOXON_UI_PIN", "").strip()
    if env_pin:
        if len(env_pin) < 8:
            print("Error: NIOXON_UI_PIN must be at least 8 characters.", file=sys.stderr)
            sys.exit(1)
        setup_pin = env_pin
    else:
        setup_pin = DEFAULT_SETUP_PIN

    httpd = ThreadingHTTPServer((args.bind, args.port), NioxonUIHandler)
    httpd.setup_pin = setup_pin
    httpd.private_only = bool(args.private_only)

    def shutdown_handler(signum, frame):
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, shutdown_handler)
    signal.signal(signal.SIGINT, shutdown_handler)

    actual_port = httpd.server_address[1]
    print("====================================================", flush=True)
    print("  NIOXON Web Setup & Management UI Ready", flush=True)
    if args.bind == "0.0.0.0":
        print(f"  Local URL: http://127.0.0.1:{actual_port}", flush=True)
        print(f"  LAN URL:   http://{parse_runtime_env().get('LAN_IP', '192.168.1.2')}:{actual_port}", flush=True)
    else:
        print(f"  URL:       http://{args.bind}:{actual_port}", flush=True)
    if not env_pin:
        print(f"  Setup PIN: {setup_pin}", flush=True)
    else:
        print("  Setup PIN: (loaded from NIOXON_UI_PIN)", flush=True)
    print("====================================================", flush=True)

    script_path = Path(__file__).resolve()
    try:
        initial_mtime = script_path.stat().st_mtime
    except OSError:
        initial_mtime = 0.0

    def watch_code_updates():
        while True:
            time.sleep(2.5)
            try:
                cur_mtime = script_path.stat().st_mtime
            except OSError:
                continue
            if initial_mtime and cur_mtime != initial_mtime:
                with state_lock:
                    busy = job_state["running"] or clone_state["running"] or sync_state["running"]
                if not busy:
                    httpd.shutdown()
                    break

    threading.Thread(target=watch_code_updates, daemon=True).start()

    try:
        httpd.serve_forever()
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
