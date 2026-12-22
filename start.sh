#!/bin/sh
# Starts the app. Needs Node.js or Python 3 - there is nothing else to install.
cd "$(dirname "$0")" || exit 1
if command -v node >/dev/null 2>&1; then
  exec node server/server.mjs "$@"
elif command -v python3 >/dev/null 2>&1; then
  exec python3 server/serve.py "$@"
fi
echo "Please install Node.js (https://nodejs.org) or Python 3, then run ./start.sh again."
exit 1
