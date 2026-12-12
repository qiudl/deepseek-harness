#!/usr/bin/env bash
set -euo pipefail

# A developer machine or private CI job supplies the pinned Git fixtures and reviewed plugin archive.
# Checkout and database writes are confined to a fresh directory for each invocation.
: "${DSH_CI_JOINED_FIXTURE_ROOT:?set the directory containing slark, ds-bot and the DS Bot archive}"
inputs="$(cd "$DSH_CI_JOINED_FIXTURE_ROOT" && pwd -P)"
pg_bin="${DSH_CI_JOINED_PG_BIN:-/usr/lib/postgresql/16/bin}"
repo="$(cd "$(dirname "$0")/.." && pwd -P)"
cd "$repo"

readonly slark_sha=72c2dc8ad8dcb83f6c2786b67f99565b0776172e
readonly dsbot_sha=f989287c1e806884647d64c826359b3dce3d9a3c
readonly archive_name=ds-bot-0.3.8-slark.1.1.tgz
readonly archive_sha=4f1a89661ce4bd861b2e2199fc0ba2a0def302275f650ddf32f3a3f291a3bb71
readonly legacy_db=slark_req0006_operation_origin_test_ci
readonly native_db=slark_req0006_native_host_cloud_join_test

if [[ "$("$pg_bin/postgres" --version)" != 'postgres (PostgreSQL) 16.'* ]]; then
  echo 'Joined coverage requires PostgreSQL 16' >&2
  exit 1
fi

work="$(mktemp -d /tmp/dsh-joined-coverage.XXXXXXXX)"
forwarder_pid=
prior_background_pid=
forwarder_starting=0
cleanup() {
  local result=$?
  local listener_pid="$forwarder_pid"
  if [[ -z "$listener_pid" && "$forwarder_starting" == 1 ]]; then
    # A signal can arrive after the launch but before the PID assignment.
    set +u
    listener_pid=$!
    set -u
    if [[ "$listener_pid" == "$prior_background_pid" ]]; then listener_pid=; fi
  fi
  if [[ -n "$listener_pid" ]]; then
    # The forwarder holds no durable state. Stop it even before Node installs signal handling.
    kill -KILL "$listener_pid" 2>/dev/null || true
    wait "$listener_pid" 2>/dev/null || true
  fi
  if [[ -f "$work/pg/postmaster.pid" ]]; then
    "$pg_bin/pg_ctl" -D "$work/pg" -m fast -w stop || exit 1
  fi
  rm -rf -- "$work"
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

archive="$work/$archive_name"
cp "$inputs/$archive_name" "$archive"
node --input-type=module - "$archive" "$archive_sha" <<'NODE'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
const [archive, expected] = process.argv.slice(2)
const actual = createHash('sha256').update(readFileSync(archive)).digest('hex')
if (actual !== expected) throw Error('DS Bot joined coverage archive digest mismatch')
NODE

run_logged() {
  local phase="$1"
  shift
  if ! "$@" > "$work/$phase.log" 2>&1; then
    echo "Joined coverage setup failed during $phase" >&2
    tail -40 "$work/$phase.log" >&2
    return 1
  fi
}

checkout_fixture() {
  local name="$1" sha="$2"
  git clone --quiet --shared --no-checkout "$inputs/$name" "$work/$name"
  git -C "$work/$name" checkout --quiet --detach "$sha"
}

checkout_fixture slark "$slark_sha"
checkout_fixture ds-bot "$dsbot_sha"
run_logged slark-install env HUSKY=0 pnpm --dir "$work/slark" install --frozen-lockfile --prefer-offline
run_logged host-build pnpm run build:lib:host

mkdir -p "$work/addon/node_modules/@deepseek-ai"
tar -xzf "$archive" -C "$work/addon"
run_logged dsbot-install pnpm --dir "$work/addon/package" install --prod --ignore-scripts --no-lockfile \
  --config.auto-install-peers=false --prefer-offline
ln -s "$repo/vendor/cordis" "$work/addon/node_modules/@deepseek-ai/cordis"
ln -s "$repo/packages/core/scope" "$work/addon/node_modules/@deepseek-ai/dsh-scope"
ln -s "$repo/packages/typert/protocol" "$work/addon/node_modules/@deepseek-ai/dsh-typert-protocol"
ln -s "$repo/packages/web/web" "$work/addon/node_modules/@deepseek-ai/dsh-web"
for dependency in dsh-llm dsh-tools; do
  ln -s "$repo/packages/bundle/web-app/node_modules/@deepseek-ai/$dependency" "$work/addon/node_modules/@deepseek-ai/$dependency"
done

fixture_password() {
  node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))'
}
admin_password="$(fixture_password)"
migration_password="$(fixture_password)"
app_password="$(fixture_password)"
commit_password="$(fixture_password)"
inherited_umask="$(umask)"
umask 077
printf '%s\n' "$admin_password" > "$work/pg-password"
mkdir "$work/socket"
run_logged pg-init "$pg_bin/initdb" -D "$work/pg" --username=postgres \
  --auth-local=scram-sha-256 --auth-host=scram-sha-256 --pwfile="$work/pg-password"
socket_port=5432
run_logged pg-start "$pg_bin/pg_ctl" -D "$work/pg" -l "$work/pg.log" \
  -o "-h '' -k $work/socket -p $socket_port -c unix_socket_permissions=0700 -c max_locks_per_transaction=1024" -w start

# Pinned Slark fixtures require loopback URLs. Keep the selected listener open for the entire run.
set +u
prior_background_pid=$!
set -u
forwarder_starting=1
node --input-type=module - "$work/socket/.s.PGSQL.$socket_port" "$work/tcp-port" \
  > "$work/pg-forwarder.log" 2>&1 <<'NODE' &
import { writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'

const [socket, portFile] = process.argv.slice(2)
const server = createServer((frontend) => {
  const backend = createConnection(socket)
  frontend.on('error', () => backend.destroy())
  backend.on('error', () => frontend.destroy())
  frontend.on('close', () => backend.destroy())
  backend.on('close', () => frontend.destroy())
  frontend.pipe(backend).pipe(frontend)
})
server.listen(0, '127.0.0.1', () => {
  writeFileSync(portFile, String(server.address().port) + '\n', { flag: 'wx', mode: 0o600 })
})
NODE
forwarder_pid=$!
forwarder_starting=0
for ((attempt = 0; attempt < 100; attempt++)); do
  [[ ! -s "$work/tcp-port" ]] || break
  kill -0 "$forwarder_pid" 2>/dev/null || break
  sleep 0.05
done
if [[ ! -s "$work/tcp-port" ]]; then
  echo 'Joined coverage could not start its PostgreSQL forwarder' >&2
  tail -20 "$work/pg-forwarder.log" >&2
  exit 1
fi
read -r port < "$work/tcp-port"
[[ "$port" =~ ^[0-9]+$ ]]

pg=(-h "$work/socket" -p "$socket_port" -U postgres)
pg_admin() {
  local tool="$1"
  shift
  PGPASSWORD="$admin_password" "$pg_bin/$tool" "${pg[@]}" "$@"
}
psql=(pg_admin psql -X -v ON_ERROR_STOP=1)
cloud_sql="$work/slark/packages/server/src/db/pg"
run_logged pg-roles "${psql[@]}" -d postgres -f "$work/slark/scripts/internal-ci/lazycat/pg-init.sql"
run_logged pg-role-credentials "${psql[@]}" -d postgres \
  -c 'CREATE ROLE slark_resolver NOLOGIN NOSUPERUSER BYPASSRLS' \
  -c "ALTER ROLE \"slark-ci-owner\" PASSWORD '$migration_password'" \
  -c "ALTER ROLE slark_app PASSWORD '$app_password'"
pg_admin createdb -O slark-ci-owner "$legacy_db"
run_logged migrations env DATABASE_URL="postgresql://slark-ci-owner:$migration_password@127.0.0.1:$port/$legacy_db" \
  pnpm --dir "$work/slark" --filter @slark/server migrate up
run_logged pg-grants "${psql[@]}" -d "$legacy_db" \
  -c 'GRANT USAGE ON SCHEMA public TO slark_app,slark_resolver; GRANT SELECT ON ALL TABLES IN SCHEMA public TO slark_resolver; GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO slark_app; GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO slark_app;'
for bootstrap in directory-owner-authority-v2 resolve-project-fn reconcile-collaboration-group-privileges; do
  run_logged "$bootstrap" "${psql[@]}" -d "$legacy_db" -1 -f "$cloud_sql/$bootstrap.sql"
done
run_logged pg-commit-credential "${psql[@]}" -d postgres \
  -c "ALTER ROLE slark_operation_native_commit PASSWORD '$commit_password'"
pg_admin createdb -O slark-ci-owner -T "$legacy_db" "$native_db"

DSH_JOINED_ADMIN_PASSWORD="$admin_password" DSH_JOINED_APP_PASSWORD="$app_password" \
DSH_JOINED_COMMIT_PASSWORD="$commit_password" \
node --input-type=module - "$work" "$port" "$legacy_db" "$native_db" "$dsbot_sha" <<'NODE'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [work, port, legacyDb, nativeDb, dsBotCommit] = process.argv.slice(2)
const cloud = join(work, 'slark')
const cloudFixtures = join(cloud, 'packages/server/src/dsh')
const plugin = join(work, 'addon/package')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const pins = ['package.json', 'index.js', 'src/host/project-operation-native-entry.js', 'src/host/project-operation-journal.js']
const artifactPins = pins.map(relative => {
  const path = realpathSync(join(plugin, relative))
  return { path, sha256: hash(readFileSync(path)) }
})
const configuration = join(work, 'native-pins.json')
writeFileSync(configuration, JSON.stringify({
  schemaVersion: 1,
  implementationDigest: artifactPins[2].sha256,
  compositionDigest: hash(JSON.stringify(artifactPins.map(pin => pin.sha256))),
  artifactPins,
}))

function url(role, password, database) {
  return `postgresql://${role}:${password}@127.0.0.1:${port}/${database}`
}
function common(database, bridge, dsBotRoot) {
  return {
    DSH_TEST_OPERATION_ORIGIN_CLOUD_BRIDGE: join(cloudFixtures, bridge),
    DSH_TEST_OPERATION_ORIGIN_CLOUD_NODE: process.execPath,
    DSH_TEST_OPERATION_ORIGIN_CLOUD_ROOT: cloud,
    DSH_TEST_OPERATION_ORIGIN_DSBOT_ROOT: dsBotRoot,
    PROJECT_OPERATION_ORIGIN_OWNER_URL: url('postgres', process.env.DSH_JOINED_ADMIN_PASSWORD, database),
    PROJECT_OPERATION_ORIGIN_APP_URL: url('slark_app', process.env.DSH_JOINED_APP_PASSWORD, database),
  }
}
writeFileSync(join(work, 'environments.json'), JSON.stringify({
  legacy: {
    ...common(legacyDb, 'project-operation-origin.joined-bridge.test-support.ts', join(work, 'ds-bot')),
    DSH_TEST_OPERATION_ORIGIN_DSBOT_COMMIT: dsBotCommit,
    DSH_TEST_OPERATION_MEMORY_JOINED: '0',
    DSH_TEST_OPERATION_MEMORY_CONSUMER_JOINED: '0',
  },
  native: {
    ...common(nativeDb, 'project-operation-runtime-entry.joined-bridge.test-support.ts', plugin),
    PROJECT_OPERATION_NATIVE_COMMIT_URL: url('slark_operation_native_commit', process.env.DSH_JOINED_COMMIT_PASSWORD, nativeDb),
    DSH_TEST_RUNTIME_ENTRY_ARTIFACT_PINS: configuration,
    DSH_TEST_RUNTIME_ENTRY_NATIVE_CONSUMER: '1',
  },
}))
NODE
REQ0006_DSBOT_SOURCE_ROOT="$(cd "$work/addon/package" && pwd -P)"
export DSH_TEST_JOINED_COVERAGE_ENV="$work/environments.json" REQ0006_DSBOT_SOURCE_ROOT

umask "$inherited_umask"
if (( $# == 0 )); then set -- pnpm run check:ci:coverage; fi
"$@"
