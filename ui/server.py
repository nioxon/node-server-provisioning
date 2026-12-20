#!/usr/bin/env python3
"""
NIOXON Edge Server Setup & Management Web UI Backend
Zero-dependency Python 3 server with PIN auth, HttpOnly sessions, CSRF protection,
strict input validation, and safe subprocess execution.
"""

import argparse
import glob
import hmac
import ipaddress
import json
import os
import re
import secrets
import shlex
import signal
import subprocess
import sys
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
NIOXON_BIN = BASE_DIR / "bin" / "nioxon"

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
DOMAIN_RE = re.compile(r"^[a-z0-9](?:[a-z0-9.-]{0,61}[a-z0-9])?$")
PROJECT_RE = re.compile(r"^[a-zA-Z0-9_-]{1,32}$")
SOURCE_URL_RE = re.compile(r"^(https?://|/|~)[a-zA-Z0-9._/~:-]{1,250}$")
ANSI_RE = re.compile(r"\x1b\[[0-9;]*[a-zA-Z]|\r")

STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
}

state_lock = threading.Lock()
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
    ]
    result = []
    for svc in services:
        rc, out, _ = run_cmd(["systemctl", "is-active", svc], timeout=3)
        status = out.strip() if out.strip() else ("active" if rc == 0 else "inactive")
        result.append({"name": svc, "status": status})
    return result


def get_system_metrics():
    metrics = {"disk_free": "N/A", "disk_used_pct": "N/A", "mem_summary": "N/A"}
    rc, out, _ = run_cmd(["df", "-h", "/"], timeout=3)
    if rc == 0:
        lines = out.splitlines()
        if len(lines) >= 2:
            cols = lines[1].split()
            if len(cols) >= 5:
                metrics["disk_free"] = cols[3]
                metrics["disk_used_pct"] = cols[4]

    rc, out, _ = run_cmd(["free", "-m"], timeout=3)
    if rc == 0:
        for line in out.splitlines():
            if line.startswith("Mem:"):
                cols = line.split()
                if len(cols) >= 3:
                    metrics["mem_summary"] = f"{cols[2]} MB / {cols[1]} MB"
                break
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


class NioxonUIHandler(BaseHTTPRequestHandler):
    server_version = "NioxonSetupUI/1.0"

    def log_message(self, format, *args):
        # Suppress default HTTP access logs so credentials/paths are never logged
        return

    def send_security_headers(self, content_type: str, extra_headers=None):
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
        self.send_header("Cache-Control", "no-store, max-age=0")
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

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path in STATIC_FILES:
            fname, ctype = STATIC_FILES[path]
            file_path = (UI_DIR / fname).resolve()
            if not str(file_path).startswith(str(UI_DIR) + os.sep) or not file_path.is_file():
                self.send_json(404, {"error": "Asset not found"})
                return
            content = file_path.read_bytes()
            self.send_response(200)
            self.send_security_headers(ctype)
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)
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

        self.send_json(404, {"error": "Endpoint not found"})

    def do_POST(self):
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

        self.send_json(404, {"error": "Endpoint not found"})


def main():
    parser = argparse.ArgumentParser(description="NIOXON Edge Setup & Management UI")
    parser.add_argument("--bind", default="127.0.0.1", help="Bind IP (127.0.0.1 or specific LAN IP, never 0.0.0.0)")
    parser.add_argument("--port", type=int, default=9090, help="TCP port (default: 9090)")
    args = parser.parse_args()

    if args.bind == "0.0.0.0" or args.bind == "::":
        print("Error: Refusing to bind to 0.0.0.0/::. Use 127.0.0.1 or the EAP225 LAN IP.", file=sys.stderr)
        sys.exit(1)

    env_pin = os.environ.get("NIOXON_UI_PIN", "").strip()
    if env_pin:
        if len(env_pin) < 8:
            print("Error: NIOXON_UI_PIN must be at least 8 characters.", file=sys.stderr)
            sys.exit(1)
        setup_pin = env_pin
    else:
        setup_pin = secrets.token_urlsafe(9)

    httpd = ThreadingHTTPServer((args.bind, args.port), NioxonUIHandler)
    httpd.setup_pin = setup_pin

    def shutdown_handler(signum, frame):
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, shutdown_handler)
    signal.signal(signal.SIGINT, shutdown_handler)

    actual_port = httpd.server_address[1]
    print("====================================================", flush=True)
    print("  NIOXON Web Setup & Management UI Ready", flush=True)
    print(f"  URL:       http://{args.bind}:{actual_port}", flush=True)
    if not env_pin:
        print(f"  Setup PIN: {setup_pin}", flush=True)
    else:
        print("  Setup PIN: (loaded from NIOXON_UI_PIN)", flush=True)
    print("====================================================", flush=True)

    try:
        httpd.serve_forever()
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
