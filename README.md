# 🎬 NIOXON Server Provisioning CLI (Production Edition)

NIOXON is an automated provisioning system and production command-line interface engineered to deploy, secure, and operate **in-bus offline edge media streaming boxes**. It establishes a high-throughput, zero-buffering captive network environment capable of serving dozens of passenger devices simultaneously without requiring active internet connectivity.

---

## 🏗️ Architecture & Production Pipeline

```mermaid
graph TD
    A[install.sh Entrypoint] --> B[NIOXON Production CLI: bin/nioxon]
    B --> C[Phase 1: System Base & Infrastructure]
    C --> C0[00-system: Base Tools & Time Sync]
    C --> C1[01-security: UFW Firewall & Fail2ban]
    C --> C2[02-network-manager: nmcli]
    C --> C3[03-nginx: Nginx Web Server]
    C --> C3B[03b-local-cdn: Zero-Buffering HLS Kernel]
    C --> C4[04-php: PHP 8.3 & Composer]
    C --> C5[05-mysql: MySQL 8 Database Engine]
    C --> C6[06-node: Node.js 20 LTS & PM2]
    C --> C7[07-redis: Redis LRU Cache]
    C --> C8[08-supervisor: Process Daemon]
    C --> C9[09-ssl: Local CA & Wildcard TLS]
    
    B --> D[Phase 2: In-Bus Network & Applications]
    D --> D1[10-lan: Static Netplan IP]
    D --> D2[11-dns: Dnsmasq Captive DNS/DHCP]
    D --> D3[12-redirect: App-First Gateway & Offline APK Host]
    D --> D4[13-ott-api: Private Laravel API & Cron]
    D --> D5[14-niox-play: Vite Vue SPA & Caching]
    D --> D6[15-monitoring: Self-Healing Watchdog]
    D --> D7[16-maintenance: Logrotate & Disk Hygiene]
```

### 1. Core Services & Infrastructure (Phase 1)
* **Time Synchronization**: Configures `systemd-timesyncd` with fallback NTP servers for offline RTC clock drift resilience.
* **Firewall & Security**: Strict UFW firewall locking down all incoming ports by default, allowing only SSH, HTTP (80), and HTTPS (443), while binding DNS (53) and DHCP (67/68) solely to the local LAN interface. Configures **Fail2ban** to thwart brute-force attempts.
* **Zero-Buffering Kernel Tuning (`03b-local-cdn`)**: Sockets and file limits tuned (`fs.file-max=2097152`, `net.core.somaxconn=65535`, `aio threads`, `directio 8m`) for kernel zero-copy HLS streaming directly from NVMe storage to passenger Wi-Fi.
* **Modern PHP 8.3**: Production FPM pool concurrency (`pm.max_children=50`), OPcache precompilation, and 10GB upload limits.
* **Database & Cache Engines**: MySQL 8 hardened with local-only binding (`127.0.0.1`), InnoDB buffer pool tuning, and Redis with strict LRU memory caps (256MB) to protect edge hardware RAM.
* **Local CA & Wildcard SSL (`09-ssl`)**: Generates an on-box Certificate Authority and CA-signed wildcard SSL certificate (`*.nioxplay.lan`) with HTTP/2 and modern TLS ciphers.

### 2. Network & Captive Environment (Phase 2)
* **Static LAN Netplan (`10-lan`)**: Configures static IP allocation on the Ethernet/Wi-Fi adapter with NetworkManager fallback.
* **Captive DNS & DHCP (`11-dns`)**:
  * Seamless `systemd-resolved` port 53 conflict resolution.
  * Wildcard DNS mapping routes client traffic directly to the local server IP.
  * Local DHCP server providing passenger IP pools (`192.168.1.50` - `192.168.1.220`).
* **App-First Gateway & Offline APK Host (`12-redirect`)**:
  * **Silent Connectivity Probes**: Responds to Android/ChromeOS `/generate_204` with **HTTP 204 No Content**, preventing intrusive OS "Sign in to network" popups and ensuring the Android app immediately auto-detects the in-bus edge server.
  * **Offline Android APK Hosting**: Distributes `/nioxplay.apk` from `/opt/nioxon/media/apk/` at high local Wi-Fi speeds without requiring internet or Google Play.
  * **Fallback Web Player**: Serves a clean glassmorphic landing page allowing iPhone, iPad, and laptop users to stream directly via web browser on `http://nioxplay.lan`.

### 3. Edge Applications & Maintenance (Phase 2)
* **Laravel Backend API (`13-ott-api`)**:
  * Clones/updates private repository using GitHub Personal Access Tokens or USB/local archives.
  * Runs composer production optimization (`--no-dev --optimize-autoloader`).
  * Generates application keys, database migrations, and cached route/config files.
  * Sets up Linux system cron (`/etc/cron.d/nioxplay-scheduler`) for offline ad sync & revenue computation.
  * Configures Supervisor worker (`ott-api-worker`) for background queue execution.
* **Vite Vue Frontend (`14-niox-play`)**:
  * Node memory safety limits (`NODE_OPTIONS="--max-old-space-size=2048"`).
  * Fast SPA routing and HTTP/2 immutable caching for static assets.
* **Self-Healing Watchdog (`15-monitoring`)**: Continuous local API health probe with auto-remediation (auto-restarting PHP-FPM if 3 consecutive failures occur).
* **Disk Hygiene & Logrotate (`16-maintenance`)**: Daily log rotation, systemd journal caps (`200M`), and automated temporary file pruning to prevent edge disk overflow.

---

## 🚀 How to Download, Install and Run

### 1. Download on the Server & Run `install.sh`

#### **A. Recommended: Download via Git (`git clone`) & Install**
First install `git` (if not already present), clone the repository onto the Ubuntu/Debian server, and run `install.sh`:
```bash
sudo apt-get update && sudo apt-get install -y git
git clone https://github.com/nioxon/node-server-provisioning.git
cd node-server-provisioning
sudo bash install.sh
```
*(Or make the script executable first: `chmod +x install.sh && sudo ./install.sh`.)*

> To immediately start interactive provisioning right after installing the CLI, pass `--setup`:
> ```bash
> sudo bash install.sh --setup
> ```

#### **B. Alternative: Download ZIP Without Git (`curl` + `unzip`)**
If you prefer downloading an archive without `git`:
```bash
sudo apt-get update && sudo apt-get install -y curl unzip
curl -fsSL -L https://github.com/nioxon/node-server-provisioning/archive/refs/heads/main.zip -o node-server-provisioning.zip
unzip -q node-server-provisioning.zip
cd node-server-provisioning-main
sudo bash install.sh
```

#### **C. One-Liner Remote Server Installer**
Downloads and clones directly into `/opt/nioxon` in one step:
```bash
curl -fsSL https://raw.githubusercontent.com/nioxon/node-server-provisioning/main/install.sh | sudo bash
```

---

## 🛠️ Operational CLI Commands

Once installed, use the global `nioxon` command:

| Command | Description |
| :--- | :--- |
| `sudo nioxon ui` | Launch Web Setup & Management UI. |
| `sudo nioxon setup` | Interactive full-stack configuration and installation. Resumes if interrupted. |
| `sudo nioxon setup -y` | Fully unattended deployment using automated production defaults. |
| `sudo nioxon setup --force` | Cleans previous installation state and runs fresh from Step 0. |
| `sudo nioxon resume` | **Resume Execution**: Automatically picks up from the exact step that previously failed or was interrupted, skipping all finished steps. |
| `sudo nioxon retry` | **Retry Failed Step**: Re-runs the recorded failed step and continues the installation pipeline. |
| `sudo nioxon rollback [step\|all]` | **Rollback**: Cleanly reverts a specific failed step, the last executed step, or `all` completed steps in reverse order (LIFO). |
| `sudo nioxon configure` | Prompts for and updates settings in `runtime.env` without provisioning. |
| `sudo nioxon install` | Runs provisioner using current `runtime.env` configuration (supports `--auto-rollback`). |
| `sudo nioxon deploy` | **Fast Production Update**: Pulls latest API & Frontend code, runs migrations, rebuilds Vite bundle, and reloads services without touching databases or OS packages. |
| `sudo nioxon doctor` | **System Diagnostics**: Verifies MySQL, Redis, Nginx, SSL, storage permissions, and service health. |
| `sudo nioxon status` | Displays live operational dashboard of services, workers, memory, and disk usage. |
| `sudo nioxon restart` | Safely restarts all stack services and workers in correct sequence. |
| `sudo nioxon logs [service]` | Live-streams logs for `api`, `worker`, `nginx`, `health`, `cron`, or `provision`. |
| `sudo nioxon backup` | Generates compressed database dumps and configuration archives into `/opt/nioxon/backups`. |

### 🛡️ Failure Recovery & Rollback Workflow

When any provisioning step fails:
1. **Interactive Prompt**: The CLI automatically pauses and prompts you with options:
   - `[r] Retry`: Immediately retry the failed step.
   - `[b] Rollback`: Revert changes made by the failed step and clean up.
   - `[a] Rollback ALL`: Roll back all previously completed steps in reverse order and reset state.
   - `[s] Skip`: Mark the step as resolved and continue to the next step.
   - `[q] Quit`: Abort cleanly (state is preserved so you can run `sudo nioxon resume` later).
2. **Unattended Flag**: Run `sudo nioxon setup --auto-rollback` or `--auto-rollback=all` in automated environments to automatically roll back on failure.


---

## 📹 Video HLS Packager CLI

The installer equips the system with `niox-hls-packager` to slice raw media files into keyframe-aligned HLS segments for zero-buffering in-bus playback:

```bash
# Package a single movie into 4-second chunks
sudo niox-hls-packager /media/usb/movie.mp4 /opt/nioxon/media/hls/movies/101 4

# Batch package an entire directory of videos
sudo niox-hls-packager /media/usb/videos /opt/nioxon/media/hls/movies 4
```

---

## 🧪 Local Mock Testing Harness (macOS & Linux Safe)

Developers can verify the logical execution, configuration generation, and diagnostic checks locally on macOS or Linux without needing a physical Debian server:

```bash
./test_mock.sh
```
This test harness intercepts system calls with isolated mocks in `/tmp/nioxon_mock_test`, tests the entire 16-step deployment pipeline, validates all generated configuration files, and executes diagnostic assertions.
