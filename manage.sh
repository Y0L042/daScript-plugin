#!/bin/bash

case "${1:-}" in
  start)
    cd "$(dirname "$0")" || exit 1
    node ./server/out/server.js --stdio --listen 5000
    ;;
  *)
    echo "Usage: ./manage.sh start"
    exit 1
    ;;
esac
