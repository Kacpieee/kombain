#!/usr/bin/env bash
# publish-scheduled-cron.sh — lekki wrapper crona publikujący zaplanowane artykuły co 5 min.
# Celowo niezależny od SCHEDULE_ENABLED w deploy/schedule.env:
# wstrzymanie generowania nowych artykułów nie zatrzymuje już zaplanowanych publikacji.
# Wpis crona:
#   */5 * * * * /home/ubuntu/kombain/deploy/scripts/publish-scheduled-cron.sh >> /home/ubuntu/kombain-publish-scheduled.log 2>&1 # KOMBAIN_PUBLISH_SCHEDULED_CRON
set -uo pipefail

ROOT="${KOMBAIN_DIR:-$HOME/kombain}"
cd "$ROOT" || exit 1

LOCK_FILE="${PUBLISH_SCHEDULED_LOCK_FILE:-/tmp/kombain-publish-scheduled.lock}"

exec flock -n "$LOCK_FILE" timeout 120 \
  docker compose -f deploy/worker.compose.yml run --rm worker bun src/cli.ts publish-scheduled
