#!/bin/sh
# Development helper: print the IP address of a running Apple `container` container.
container ls 2>/dev/null | awk -v n="$1" '$1==n { for (i=1;i<=NF;i++) if ($i ~ /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+\//) { sub(/\/.*/, "", $i); print $i } }'
