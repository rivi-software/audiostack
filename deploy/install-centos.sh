#!/usr/bin/env bash
# Installs AudioStack on CentOS Stream 10.
# Also fits RHEL 10, AlmaLinux 10 and Rocky Linux 10 (and the 9 releases).
#
# Run as root from the repository:
#   sudo deploy/install-centos.sh
#
# It installs Docker Engine with the Compose plugin, opens the firewall,
# raises the UDP buffer limits SRT needs, creates .env and starts the stack.
# Every step is safe to repeat.
#
# Options:
#   --stream-domain NAME   host name for streams (asked when missing)
#   --admin-domain NAME    own host name for the dashboard (default: the
#                          stream host name at port 8443)
#   --email ADDRESS        contact address for the certificate authority
#   --tls MODE             letsencrypt (default) or internal (self-signed)
#   --no-start             prepare everything, but do not build or start
#   --skip-docker          do not install Docker (it is already there)
#   --skip-firewall        do not touch firewalld
set -euo pipefail

SETUP_ARGS=()
START=1
INSTALL_DOCKER=1
CONFIGURE_FIREWALL=1
while [ $# -gt 0 ]; do
  case "$1" in
    --stream-domain|--admin-domain|--email|--tls) SETUP_ARGS+=("$1" "$2"); shift 2 ;;
    --no-start) START=0; shift ;;
    --skip-docker) INSTALL_DOCKER=0; shift ;;
    --skip-firewall) CONFIGURE_FIREWALL=0; shift ;;
    -h|--help) sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '\n==> %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "Run this script as root (sudo deploy/install-centos.sh)."
cd "$(dirname "$0")/.."
[ -f docker-compose.yml ] || die "docker-compose.yml not found. Run this from the AudioStack repository."

# shellcheck disable=SC1091
. /etc/os-release
case "${ID:-} ${ID_LIKE:-}" in
  *centos*|*rhel*|*fedora*) ;;
  *) die "This installer is for CentOS Stream and its relatives, not ${PRETTY_NAME:-this system}." ;;
esac
say "Installing on ${PRETTY_NAME:-unknown} ($(uname -m))"

have_systemd() { [ -d /run/systemd/system ]; }

# --- Docker ------------------------------------------------------------------
if [ "$INSTALL_DOCKER" -eq 1 ]; then
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 && ! docker --version 2>/dev/null | grep -qi podman; then
    say "Docker with the Compose plugin is already installed: $(docker --version)"
  else
    say "Installing Docker Engine"
    if rpm -q podman-docker >/dev/null 2>&1; then
      die "The package podman-docker provides a fake \"docker\" command. Remove it first: dnf remove podman-docker"
    fi
    # Docker publishes one repository for CentOS and its relatives.
    curl -fsSL https://download.docker.com/linux/centos/docker-ce.repo -o /etc/yum.repos.d/docker-ce.repo
    if ! dnf -y install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin; then
      die "Docker could not be installed. If dnf reports a conflict with podman, buildah or runc, remove those packages (or run: dnf -y install --allowerasing docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin) and run this script again."
    fi
  fi
  if have_systemd; then
    systemctl enable --now docker
  else
    warn "systemd is not running here, so the Docker service was not enabled. Start dockerd yourself."
  fi
fi
docker compose version >/dev/null 2>&1 || die "\"docker compose\" does not work. Install the Docker Compose plugin."

# --- Configuration -------------------------------------------------------------
say "Configuration (.env)"
sh scripts/setup.sh ${SETUP_ARGS[@]+"${SETUP_ARGS[@]}"}

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
SRT_MIN=$(env_value SRT_PORT_MIN); SRT_MIN=${SRT_MIN:-9000}
SRT_MAX=$(env_value SRT_PORT_MAX); SRT_MAX=${SRT_MAX:-9019}
HTTP_PORT=80
HTTPS_PORT=443
STREAM_DOMAIN=$(env_value STREAM_DOMAIN)
ADMIN_DOMAIN=$(env_value ADMIN_DOMAIN)
ADMIN_PORT=$(env_value ADMIN_PORT); ADMIN_PORT=${ADMIN_PORT:-8443}
TLS_MODE=$(env_value TLS_MODE); TLS_MODE=${TLS_MODE:-letsencrypt}
SETUP_CODE=$(env_value SETUP_CODE)
if [ -z "$ADMIN_DOMAIN" ] || [ "$ADMIN_DOMAIN" = "$STREAM_DOMAIN" ]; then
  DASHBOARD_URL="https://${STREAM_DOMAIN}:${ADMIN_PORT}"
  DASHBOARD_PORT_RULE="${ADMIN_PORT}/tcp"
  CHECK_NAMES="$STREAM_DOMAIN"
else
  DASHBOARD_URL="https://${ADMIN_DOMAIN}"
  DASHBOARD_PORT_RULE=""
  CHECK_NAMES="$STREAM_DOMAIN $ADMIN_DOMAIN"
fi

# --- Firewall --------------------------------------------------------------------
if [ "$CONFIGURE_FIREWALL" -eq 1 ]; then
  if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state >/dev/null 2>&1; then
    say "Opening ports in firewalld: ${HTTP_PORT}/tcp, ${HTTPS_PORT}/tcp+udp, ${DASHBOARD_PORT_RULE:+$DASHBOARD_PORT_RULE, }${SRT_MIN}-${SRT_MAX}/udp"
    firewall-cmd --quiet --permanent --add-port="${HTTP_PORT}/tcp"
    firewall-cmd --quiet --permanent --add-port="${HTTPS_PORT}/tcp"
    firewall-cmd --quiet --permanent --add-port="${HTTPS_PORT}/udp"
    [ -z "$DASHBOARD_PORT_RULE" ] || firewall-cmd --quiet --permanent --add-port="$DASHBOARD_PORT_RULE"
    firewall-cmd --quiet --permanent --add-port="${SRT_MIN}-${SRT_MAX}/udp"
    firewall-cmd --quiet --reload
  else
    say "firewalld is not active: nothing to open here"
    echo "If your provider has its own firewall, allow ${HTTP_PORT}/tcp, ${HTTPS_PORT}/tcp, ${HTTPS_PORT}/udp, ${DASHBOARD_PORT_RULE:+$DASHBOARD_PORT_RULE, }and ${SRT_MIN}-${SRT_MAX}/udp there."
  fi
fi

# --- Kernel settings ---------------------------------------------------------------
# SRT asks for large UDP buffers; the defaults cap them at about 200 kB, which
# costs packets on a busy link.
say "Raising UDP buffer limits for SRT"
mkdir -p /etc/sysctl.d
cat > /etc/sysctl.d/90-audiostack.conf <<'EOF'
# AudioStack: room for SRT's UDP buffers.
net.core.rmem_max = 26214400
net.core.wmem_max = 26214400
EOF
if command -v sysctl >/dev/null 2>&1; then
  sysctl --quiet --load /etc/sysctl.d/90-audiostack.conf 2>/dev/null || warn "Could not apply the sysctl settings now; they apply after a reboot."
else
  { echo 26214400 > /proc/sys/net/core/rmem_max && echo 26214400 > /proc/sys/net/core/wmem_max; } 2>/dev/null \
    || warn "Could not apply the sysctl settings now; they apply after a reboot."
fi

# --- DNS check ---------------------------------------------------------------------
if [ "$TLS_MODE" = "letsencrypt" ]; then
  own_ips=$(hostname -I 2>/dev/null || true)
  for name in $CHECK_NAMES; do
    resolved=$(getent ahosts "$name" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')
    if [ -z "$resolved" ]; then
      warn "$name does not resolve yet. Certificates can only be issued once its DNS record points to this server."
      continue
    fi
    match=0
    for address in $resolved; do
      case " $own_ips " in *" $address "*) match=1 ;; esac
    done
    [ "$match" -eq 1 ] || warn "$name resolves to ${resolved}which is not an address of this machine (${own_ips:-unknown}). That is fine behind NAT; otherwise check the DNS record."
  done
fi

# --- Start ---------------------------------------------------------------------------
if [ "$START" -eq 1 ]; then
  say "Building the images (this takes a few minutes the first time)"
  docker compose build
  say "Starting AudioStack"
  docker compose up -d
  docker compose ps
fi

cat <<EOF

AudioStack is installed in $(pwd).

  Dashboard:  ${DASHBOARD_URL}
  First run:  ${DASHBOARD_URL}/?setup=${SETUP_CODE}
              (open this link to create the admin account; the setup code is also in .env)
  Streams:    https://${STREAM_DOMAIN}/<mount>   and   https://${STREAM_DOMAIN}/hls/<station>/master.m3u8
  SRT inputs: UDP ${SRT_MIN}-${SRT_MAX} on this server

  Status:     docker compose ps
  Logs:       docker compose logs -f engine
  Update:     git pull && docker compose up -d --build   (or with prebuilt images: see README)
  Stop:       docker compose down        (this takes every station off air)
EOF
