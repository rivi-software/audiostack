# Reverse proxy with automatic HTTPS. The Caddyfile is baked in, so nothing has
# to be bind-mounted from the host (which keeps SELinux hosts simple).
FROM caddy:2
COPY Caddyfile /etc/caddy/Caddyfile
COPY --chmod=0755 entrypoint.sh /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
