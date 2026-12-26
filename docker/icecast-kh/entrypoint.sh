#!/bin/sh
# Runs Icecast-KH and reloads it whenever the controller writes a new config.
#
# The controller owns /config/icecast.xml. Icecast itself runs from a private
# copy, so a half-written or broken file can never take the server down. On a
# fresh install the controller has not written anything yet; a minimal config
# built from the environment keeps Icecast reachable until it does.
set -eu

SOURCE_CONFIG=/config/icecast.xml
RUN_CONFIG=/run/icecast/icecast.xml

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g'
}

write_bootstrap() {
  : "${ICECAST_SOURCE_PASSWORD:?ICECAST_SOURCE_PASSWORD is required}"
  : "${ICECAST_ADMIN_PASSWORD:?ICECAST_ADMIN_PASSWORD is required}"
  cat > "$RUN_CONFIG" <<XML
<icecast>
    <location>AudioStack</location>
    <admin>admin@localhost</admin>
    <hostname>$(xml_escape "${ICECAST_HOSTNAME:-localhost}")</hostname>
    <limits>
        <clients>${ICECAST_MAX_CLIENTS:-5000}</clients>
        <sources>32</sources>
        <workers>2</workers>
        <queue-size>524288</queue-size>
        <client-timeout>30</client-timeout>
        <header-timeout>15</header-timeout>
        <source-timeout>10</source-timeout>
        <burst-size>65535</burst-size>
    </limits>
    <authentication>
        <source-password>$(xml_escape "$ICECAST_SOURCE_PASSWORD")</source-password>
        <relay-password>$(xml_escape "${ICECAST_RELAY_PASSWORD:-$ICECAST_SOURCE_PASSWORD}")</relay-password>
        <admin-user>admin</admin-user>
        <admin-password>$(xml_escape "$ICECAST_ADMIN_PASSWORD")</admin-password>
    </authentication>
    <listen-socket>
        <port>8000</port>
    </listen-socket>
    <fileserve>1</fileserve>
    <paths>
        <basedir>/usr/local/share/icecast-kh</basedir>
        <logdir>/var/log/icecast</logdir>
        <webroot>/usr/local/share/icecast-kh/web</webroot>
        <adminroot>/usr/local/share/icecast-kh/admin</adminroot>
        <alias source="/" dest="/status.xsl"/>
    </paths>
    <logging>
        <accesslog>access.log</accesslog>
        <errorlog>-</errorlog>
        <loglevel>3</loglevel>
        <logsize>10000</logsize>
    </logging>
    <security>
        <chroot>0</chroot>
    </security>
</icecast>
XML
}

# A config is only taken over when it is complete.
usable() {
  [ -s "$1" ] && grep -q '</icecast>' "$1"
}

checksum() {
  cksum < "$1" 2>/dev/null || echo none
}

install_config() {
  cp "$SOURCE_CONFIG" "$RUN_CONFIG.new" && mv "$RUN_CONFIG.new" "$RUN_CONFIG"
}

last=none
if usable "$SOURCE_CONFIG"; then
  install_config
  last=$(checksum "$SOURCE_CONFIG")
  echo "entrypoint: using $SOURCE_CONFIG"
else
  write_bootstrap
  echo "entrypoint: no controller config yet, starting with a bootstrap config"
fi

# Icecast writes its whole log to stderr, which log collectors take for errors.
icecast -c "$RUN_CONFIG" 2>&1 &
pid=$!
trap 'kill -TERM "$pid" 2>/dev/null' TERM INT

# A reload makes Icecast reopen its port, which refuses new listeners for an
# instant. So a changed file is only taken over once it has stopped changing.
pending=none
while kill -0 "$pid" 2>/dev/null; do
  sleep 2
  if usable "$SOURCE_CONFIG"; then
    now=$(checksum "$SOURCE_CONFIG")
    if [ "$now" = "$last" ]; then
      pending=none
    elif [ "$now" != "$pending" ]; then
      pending=$now
    elif install_config; then
      last=$now
      pending=none
      kill -HUP "$pid" 2>/dev/null || true
      echo "entrypoint: configuration changed, Icecast reloaded"
    fi
  fi
done

wait "$pid"
