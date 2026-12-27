#!/usr/bin/env bash
# Starts an image in a throw-away container and checks that it works: bash deploy/docker/smoke.sh [image]
# Used by CI and before a release. Needs docker, curl and jq; picks a free port and removes the container.
set -euo pipefail
image=${1:-harness-contents}
cd "$(dirname "$0")/../.."

fail() {
  echo "smoke test failed: $1" >&2
  docker logs "$id" >&2
  exit 1
}

# Hardened as in compose.yaml.
id=$(docker run -d -p 127.0.0.1::7878 -e HCS_ADMIN_PASSWORD=smoke-test-password \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges -v /var/lib/hcs "$image")
trap 'docker rm -fv "$id" > /dev/null' EXIT

for _ in {1..30}; do
  health=$(docker inspect -f '{{.State.Health.Status}}' "$id")
  [[ $health == healthy ]] && break
  sleep 1
done
[[ $health == healthy ]] || fail "container is $health"
base=http://$(docker port "$id" 7878/tcp)

version=$(curl -fsS "$base/health" | jq -r .version)
[[ $version == "$(jq -r .version package.json)" ]] || fail "/health reports version $version"
curl -fsS -o /dev/null "$base/ui/" || fail "the web UI page is missing"
curl -fsS -o /dev/null "$base/ui/vendor/diff2html/bundles/js/diff2html.min.js" || fail "a web UI library is missing"
token=$(curl -fsS "$base/ui/api/admin/login" -H 'content-type: application/json' \
  -d '{"password":"smoke-test-password"}' | jq -r .token)
curl -fsS -o /dev/null -H "Authorization: Bearer $token" -H 'content-type: application/json' \
  "$base/ui/api/admin/projects" -d '{"description":"smoke","aliases":[]}' || fail "cannot write to the database"
docker exec "$id" node src/backup.ts /tmp/backup.db || fail "backup"

docker stop "$id" > /dev/null
code=$(docker inspect -f '{{.State.ExitCode}}' "$id")
[[ $code == 0 ]] || fail "exit code $code on SIGTERM"
echo "smoke test passed: $image ($version)"
