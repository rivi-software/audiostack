#!/bin/sh
# Installs AudioStack on a Linux server.
#
# Supported: Debian, Ubuntu and their derivatives (Mint, Pop!_OS, Raspberry Pi
# OS, ...), CentOS Stream, RHEL, AlmaLinux, Rocky Linux, Oracle Linux, Fedora,
# Amazon Linux, openSUSE and SLES, Arch Linux (and Manjaro, EndeavourOS) and
# Alpine Linux. On any other distribution, install Docker yourself and pass
# --skip-docker.
#
# Run as root from the repository:
#   sudo deploy/install.sh
#
# It installs Docker Engine with the Compose plugin, opens the firewall,
# raises the UDP buffer limits SRT needs, creates .env, pulls the prebuilt
# images from ghcr.io and starts the stack. Every step is safe to repeat.
#
# Options:
#   --stream-domain NAME   host name for streams (asked when missing)
#   --admin-domain NAME    own host name for the dashboard (default: the
#                          stream host name at port 8443)
#   --email ADDRESS        contact address for the certificate authority
#   --tls MODE             letsencrypt (default) or internal (self-signed)
#   --build                build the images on this server instead of pulling
#                          them (always so on anything but x86_64, which is
#                          all the prebuilt images are for)
#   --no-start             prepare everything, but do not pull, build or start
#   --skip-docker          do not install Docker (it is already there)
#   --skip-firewall        do not touch firewalld or ufw
#
# Plain POSIX sh on purpose: Alpine and some minimal images have no bash.
set -eu

STREAM_DOMAIN_ARG=""
ADMIN_DOMAIN_ARG=""
EMAIL_ARG=""
TLS_ARG=""
BUILD=0
START=1
INSTALL_DOCKER=1
CONFIGURE_FIREWALL=1
while [ $# -gt 0 ]; do
  case "$1" in
    --stream-domain|--admin-domain|--email|--tls)
      [ $# -ge 2 ] || { echo "Option $1 needs a value." >&2; exit 2; }
      case "$1" in
        --stream-domain) STREAM_DOMAIN_ARG=$2 ;;
        --admin-domain) ADMIN_DOMAIN_ARG=$2 ;;
        --email) EMAIL_ARG=$2 ;;
        --tls) TLS_ARG=$2 ;;
      esac
      shift 2 ;;
    --build) BUILD=1; shift ;;
    --no-start) START=0; shift ;;
    --skip-docker) INSTALL_DOCKER=0; shift ;;
    --skip-firewall) CONFIGURE_FIREWALL=0; shift ;;
    -h|--help) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '\n==> %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

[ "$(id -u)" -eq 0 ] || die "Run this script as root (sudo deploy/install.sh)."
cd "$(dirname "$0")/.."
[ -f docker-compose.yml ] || die "docker-compose.yml not found. Run this from the AudioStack repository."
[ "$(uname -s)" = "Linux" ] || die "This installer is for Linux servers."

ID="" ID_LIKE="" VERSION_CODENAME="" UBUNTU_CODENAME="" PRETTY_NAME=""
if [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
fi
say "Installing on ${PRETTY_NAME:-an unknown Linux distribution} ($(uname -m))"

# Package family: apt, rhel, fedora, amzn, suse, arch, alpine or unknown.
detect_family() {
  case "$ID" in
    debian|ubuntu|raspbian) echo apt; return ;;
    fedora) echo fedora; return ;;
    rhel|centos|almalinux|rocky|ol|circle|eurolinux|navylinux) echo rhel; return ;;
    amzn) echo amzn; return ;;
    sles|sled|opensuse*) echo suse; return ;;
    arch|archarm|manjaro*|endeavouros|garuda|artix) echo arch; return ;;
    alpine|postmarketos) echo alpine; return ;;
  esac
  # Derivatives name their parent in ID_LIKE. rhel and centos go before
  # fedora, since Oracle Linux and others list "fedora" there too.
  case " $ID_LIKE " in
    *" debian "*|*" ubuntu "*) echo apt ;;
    *" rhel "*|*" centos "*) echo rhel ;;
    *" fedora "*) echo fedora ;;
    *suse*) echo suse ;;
    *" arch "*) echo arch ;;
    *" alpine "*) echo alpine ;;
    *) echo unknown ;;
  esac
}
FAMILY=$(detect_family)

env_value() { [ ! -f .env ] || sed -n "s/^$1=//p" .env | tail -n 1; }

# --- Prebuilt images or building -----------------------------------------------
# REGISTRY and VERSION go into .env. A registry or version that is already
# there is kept, except with --build, which empties both.
REGISTRY="" VERSION=""
if [ "$BUILD" -eq 0 ]; then
  REGISTRY=$(env_value AUDIOSTACK_REGISTRY)
  VERSION=$(env_value AUDIOSTACK_VERSION)
  if [ -z "$REGISTRY" ]; then
    case "$(uname -m)" in
      x86_64|amd64) REGISTRY=ghcr.io/rivi-software/audiostack ;;
      *)
        say "There are no prebuilt images for $(uname -m): they will be built on this server"
        BUILD=1 VERSION="" ;;
    esac
  fi
fi
if [ "$BUILD" -eq 0 ]; then
  case "$VERSION" in
    ""|local)
      VERSION=main
      # A checked out release tag gets the images of that release, so that they
      # match its docker-compose.yml.
      if have git && ! git symbolic-ref -q HEAD >/dev/null 2>&1; then
        VERSION=$(git describe --tags --exact-match --match 'v[0-9]*' 2>/dev/null) || VERSION=main
      fi ;;
  esac
fi

has_systemd() { [ -d /run/systemd/system ]; }
has_openrc() { have rc-service && [ -d /run/openrc ]; }

# A working docker command that is Docker, not Podman's stand-in.
real_docker() {
  have docker && ! docker --version 2>/dev/null | grep -qi podman
}

# --- Docker ------------------------------------------------------------------
pkg_install() {
  case "$FAMILY" in
    apt) DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@" ;;
    rhel|fedora|amzn) if have dnf; then dnf -y install "$@"; else yum -y install "$@"; fi ;;
    suse) zypper --non-interactive install --no-recommends "$@" ;;
    arch) pacman -S --needed --noconfirm "$@" ;;
    alpine) apk add --no-cache "$@" ;;
    *) return 1 ;;
  esac
}

ensure_curl() {
  have curl && return 0
  say "Installing curl"
  case "$FAMILY" in
    apt) apt-get update -q && pkg_install ca-certificates curl ;;
    *) pkg_install ca-certificates curl ;;
  esac
}

install_docker_apt() {
  apt-get update -q
  pkg_install ca-certificates curl
  # Docker's own repository has the current Engine and the Compose plugin.
  # It knows Debian, Ubuntu and Raspbian by code name; derivatives such as
  # Mint carry their parent's code name in UBUNTU_CODENAME.
  repo="" codename=""
  case "$ID $ID_LIKE" in
    raspbian*) repo=raspbian; codename=$VERSION_CODENAME ;;
    ubuntu*|*ubuntu*) repo=ubuntu; codename=${UBUNTU_CODENAME:-$VERSION_CODENAME} ;;
    *) repo=debian; codename=$VERSION_CODENAME ;;
  esac
  if [ -n "$codename" ] && curl -fsSI "https://download.docker.com/linux/$repo/dists/$codename/Release" >/dev/null 2>&1; then
    for pkg in docker.io docker-compose docker-compose-v2 docker-doc podman-docker containerd runc; do
      if dpkg -s "$pkg" >/dev/null 2>&1; then
        die "The package $pkg conflicts with Docker's packages. Remove it first (apt-get remove $pkg), or keep it and run this script with --skip-docker."
      fi
    done
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL "https://download.docker.com/linux/$repo/gpg" -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$repo $codename stable" \
      > /etc/apt/sources.list.d/docker.list
    apt-get update -q
    pkg_install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  else
    warn "Docker's repository has nothing for ${repo} ${codename:-(no code name)}; using the distribution's own Docker packages."
    pkg_install docker.io
    # The Compose and Buildx plugins go by different names per release; what
    # is missing afterwards is fetched by ensure_plugins.
    for pkg in docker-compose-v2 docker-compose-plugin docker-buildx docker-buildx-plugin; do
      if apt-cache show "$pkg" >/dev/null 2>&1; then pkg_install "$pkg" || true; fi
    done
  fi
}

install_docker_rpm_repo() {
  # $1: the directory on download.docker.com (centos, rhel or fedora).
  if rpm -q podman-docker >/dev/null 2>&1; then
    die "The package podman-docker provides a fake \"docker\" command. Remove it first: dnf remove podman-docker"
  fi
  ensure_curl
  curl -fsSL "https://download.docker.com/linux/$1/docker-ce.repo" -o /etc/yum.repos.d/docker-ce.repo
  if ! pkg_install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin; then
    die "Docker could not be installed. If dnf reports a conflict with podman, buildah or runc, remove those packages (or run: dnf -y install --allowerasing docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin) and run this script again."
  fi
}

install_docker() {
  case "$FAMILY" in
    apt) install_docker_apt ;;
    rhel)
      # RHEL has its own repository; the CentOS one serves its rebuilds.
      if [ "$ID" = "rhel" ]; then install_docker_rpm_repo rhel; else install_docker_rpm_repo centos; fi ;;
    fedora) install_docker_rpm_repo fedora ;;
    amzn)
      # Amazon ships Docker itself; Compose and Buildx come from ensure_plugins.
      pkg_install docker ;;
    suse)
      zypper --non-interactive refresh
      pkg_install docker
      pkg_install docker-compose || true
      pkg_install docker-buildx || true ;;
    arch)
      # Arch does not support partial upgrades, so this updates the system.
      pacman -Syu --needed --noconfirm docker docker-compose docker-buildx ;;
    alpine)
      pkg_install docker docker-cli-compose
      pkg_install docker-cli-buildx || true ;;
    *)
      die "No automatic Docker install for ${PRETTY_NAME:-this distribution}. Install Docker Engine and the Compose plugin (https://docs.docker.com/engine/install/), then run this script again with --skip-docker." ;;
  esac
}

# Architecture names in the Compose and Buildx release files.
compose_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo x86_64 ;;
    aarch64|arm64) echo aarch64 ;;
    armv7l|armv7*) echo armv7 ;;
    armv6l) echo armv6 ;;
    ppc64le|s390x|riscv64) uname -m ;;
    *) return 1 ;;
  esac
}
buildx_arch() {
  case "$(uname -m)" in
    x86_64|amd64) echo amd64 ;;
    aarch64|arm64) echo arm64 ;;
    armv7l|armv7*) echo arm-v7 ;;
    armv6l) echo arm-v6 ;;
    ppc64le|s390x|riscv64) uname -m ;;
    *) return 1 ;;
  esac
}

# Fills in the Compose and Buildx plugins from Docker's GitHub releases when
# the distribution does not package them. Only building the images needs Buildx.
PLUGIN_DIR=/usr/local/lib/docker/cli-plugins

# Compose builds through Buildx and refuses Buildx older than 0.17.
buildx_recent() {
  version=$(docker buildx version 2>/dev/null | awk '{print $2}' | sed 's/^v//')
  major=$(echo "$version" | cut -d. -f1)
  minor=$(echo "$version" | cut -d. -f2 | sed 's/[^0-9].*//')
  case "$major$minor" in ''|*[!0-9]*) return 1 ;; esac
  [ "$major" -gt 0 ] || [ "$minor" -ge 17 ]
}
buildx_ok() { [ "$BUILD" -eq 0 ] || buildx_recent; }

ensure_plugins() {
  if ! docker compose version >/dev/null 2>&1; then
    arch=$(compose_arch) || die "No Docker Compose build for $(uname -m). Install the Compose plugin yourself."
    say "Installing the Docker Compose plugin from GitHub"
    ensure_curl
    mkdir -p "$PLUGIN_DIR"
    curl -fsSL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-$arch" -o "$PLUGIN_DIR/docker-compose.tmp"
    chmod 0755 "$PLUGIN_DIR/docker-compose.tmp"
    mv "$PLUGIN_DIR/docker-compose.tmp" "$PLUGIN_DIR/docker-compose"
  fi
  if ! buildx_ok; then
    arch=$(buildx_arch) || { warn "No Docker Buildx build for $(uname -m); building the images may fail."; return 0; }
    say "Installing the Docker Buildx plugin from GitHub"
    ensure_curl
    # The release files carry the version in their name, so find it first.
    tag=$(curl -fsSLI -o /dev/null -w '%{url_effective}' https://github.com/docker/buildx/releases/latest | sed 's#.*/##')
    case "$tag" in v[0-9]*) ;; *) die "Could not find the latest Docker Buildx release." ;; esac
    mkdir -p "$PLUGIN_DIR"
    curl -fsSL "https://github.com/docker/buildx/releases/download/$tag/buildx-$tag.linux-$arch" -o "$PLUGIN_DIR/docker-buildx.tmp"
    chmod 0755 "$PLUGIN_DIR/docker-buildx.tmp"
    mv "$PLUGIN_DIR/docker-buildx.tmp" "$PLUGIN_DIR/docker-buildx"
  fi
}

start_docker_service() {
  if has_systemd; then
    systemctl enable --now docker
  elif has_openrc; then
    rc-update add docker default >/dev/null
    rc-service docker start || rc-service docker status >/dev/null
  else
    warn "Neither systemd nor OpenRC is running here, so the Docker service was not started. Start dockerd yourself."
  fi
}

if [ "$INSTALL_DOCKER" -eq 1 ]; then
  if real_docker && docker compose version >/dev/null 2>&1 && buildx_ok; then
    say "Docker with the Compose plugin is already installed: $(docker --version)"
  else
    if have docker && ! real_docker; then
      die "\"docker\" here is Podman. Remove the podman-docker package (or its equivalent) and run this script again."
    fi
    if real_docker; then
      say "Docker is installed; adding what is missing of Compose and Buildx"
    else
      say "Installing Docker Engine"
      install_docker
    fi
    ensure_plugins
  fi
  start_docker_service
fi
docker compose version >/dev/null 2>&1 || die "\"docker compose\" does not work. Install the Docker Compose plugin."

# --- Configuration -------------------------------------------------------------
# scripts/setup.sh needs awk, which some minimal images leave out.
if ! have awk; then
  say "Installing awk"
  case "$FAMILY" in
    apt) apt-get update -q && pkg_install mawk ;;
    *) pkg_install gawk ;;
  esac || die "awk is missing. Install it and run this script again."
fi

say "Configuration (.env)"
set --
[ -z "$STREAM_DOMAIN_ARG" ] || set -- "$@" --stream-domain "$STREAM_DOMAIN_ARG"
[ -z "$ADMIN_DOMAIN_ARG" ] || set -- "$@" --admin-domain "$ADMIN_DOMAIN_ARG"
[ -z "$EMAIL_ARG" ] || set -- "$@" --email "$EMAIL_ARG"
[ -z "$TLS_ARG" ] || set -- "$@" --tls "$TLS_ARG"
sh scripts/setup.sh "$@" --registry "$REGISTRY" --version "$VERSION"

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
  DASHBOARD_PORT="$ADMIN_PORT"
  CHECK_NAMES="$STREAM_DOMAIN"
else
  DASHBOARD_URL="https://${ADMIN_DOMAIN}"
  DASHBOARD_PORT=""
  CHECK_NAMES="$STREAM_DOMAIN $ADMIN_DOMAIN"
fi
PORT_LIST="${HTTP_PORT}/tcp, ${HTTPS_PORT}/tcp+udp, ${DASHBOARD_PORT:+${DASHBOARD_PORT}/tcp, }${SRT_MIN}-${SRT_MAX}/udp"

# --- Firewall --------------------------------------------------------------------
if [ "$CONFIGURE_FIREWALL" -eq 1 ]; then
  if have firewall-cmd && firewall-cmd --state >/dev/null 2>&1; then
    say "Opening ports in firewalld: $PORT_LIST"
    firewall-cmd --quiet --permanent --add-port="${HTTP_PORT}/tcp"
    firewall-cmd --quiet --permanent --add-port="${HTTPS_PORT}/tcp"
    firewall-cmd --quiet --permanent --add-port="${HTTPS_PORT}/udp"
    [ -z "$DASHBOARD_PORT" ] || firewall-cmd --quiet --permanent --add-port="${DASHBOARD_PORT}/tcp"
    firewall-cmd --quiet --permanent --add-port="${SRT_MIN}-${SRT_MAX}/udp"
    firewall-cmd --quiet --reload
  elif have ufw && ufw status 2>/dev/null | grep -q '^Status: active'; then
    say "Opening ports in ufw: $PORT_LIST"
    ufw allow "${HTTP_PORT}/tcp" >/dev/null
    ufw allow "${HTTPS_PORT}/tcp" >/dev/null
    ufw allow "${HTTPS_PORT}/udp" >/dev/null
    [ -z "$DASHBOARD_PORT" ] || ufw allow "${DASHBOARD_PORT}/tcp" >/dev/null
    ufw allow "${SRT_MIN}:${SRT_MAX}/udp" >/dev/null
  else
    say "Neither firewalld nor ufw is active: nothing to open here"
    echo "If this server or your provider has another firewall, allow ${PORT_LIST} there."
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
# "sysctl -p FILE" works with both procps and BusyBox.
if ! { have sysctl && sysctl -p /etc/sysctl.d/90-audiostack.conf >/dev/null 2>&1; }; then
  { echo 26214400 > /proc/sys/net/core/rmem_max && echo 26214400 > /proc/sys/net/core/wmem_max; } 2>/dev/null \
    || warn "Could not apply the sysctl settings now; they apply after a reboot."
fi

# --- DNS check ---------------------------------------------------------------------
own_addresses() {
  hostname -I 2>/dev/null && return 0
  have ip && ip -o addr show 2>/dev/null | awk '{ sub(/\/.*/, "", $4); printf "%s ", $4 }'
}
resolve() {
  { getent ahosts "$1" 2>/dev/null || getent hosts "$1" 2>/dev/null; } | awk '{print $1}' | sort -u | tr '\n' ' '
}
if [ "$TLS_MODE" = "letsencrypt" ] && have getent; then
  own_ips=$(own_addresses || true)
  for name in $CHECK_NAMES; do
    resolved=$(resolve "$name")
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
  if [ "$BUILD" -eq 1 ]; then
    say "Building the images (this takes a few minutes the first time)"
    docker compose build
  else
    say "Pulling the images of version $VERSION from $REGISTRY"
    docker compose pull || die "The images could not be pulled. Try again later, or run this script with --build to build them on this server."
  fi
  say "Starting AudioStack"
  docker compose up -d --no-build
  docker compose ps
fi

if [ "$BUILD" -eq 1 ]; then
  UPDATE="git pull && docker compose up -d --build"
else
  UPDATE="git pull && docker compose pull && docker compose up -d"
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
  Update:     in the dashboard (Settings, Updates), or: ${UPDATE}
  Stop:       docker compose down        (this takes every station off air)
EOF
