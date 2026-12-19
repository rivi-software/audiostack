#!/bin/sh
# Kept so older instructions keep working: the installer now handles every
# supported distribution. See deploy/install.sh.
exec sh "$(dirname "$0")/install.sh" "$@"
