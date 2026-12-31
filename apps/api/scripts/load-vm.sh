#!/bin/bash
# Runs the PostgreSQL and replica tests and the load test on a throw-away Ubuntu VM, as its startup script. BRANCH in the
# instance metadata chooses what to test. Everything it reports goes to
# the serial console between BOSUN-BEGIN and BOSUN-END. The VM switches itself off half an hour later.
exec > >(tee /var/log/bosun-test.log > /dev/console) 2>&1
[ -e /var/bosun-done ] && exit 0
touch /var/bosun-done
export HOME=/root DEBIAN_FRONTEND=noninteractive
say() { echo "BOSUN $(date +%T) $*"; }
echo BOSUN-BEGIN
apt-get update -q >/dev/null 2>&1 && apt-get install -yq postgresql pgbouncer redis-server unzip git curl >/dev/null 2>&1 || say "apt failed"
ulimit -n 200000
sysctl -qw net.ipv4.ip_local_port_range="1024 65000" net.core.somaxconn=8192
V=$(ls /usr/lib/postgresql); H=/etc/postgresql/$V/main
sed -i 's/^\(host.*\)scram-sha-256/\1trust/' $H/pg_hba.conf
printf "max_connections=400\nshared_buffers=2GB\n" >> $H/postgresql.conf; systemctl restart postgresql
echo '"postgres" ""' > /etc/pgbouncer/users.txt
cat > /etc/pgbouncer/pgbouncer.ini <<INI
[databases]
* = host=127.0.0.1 port=5432
[pgbouncer]
listen_addr=127.0.0.1
listen_port=6432
auth_type=trust
auth_file=/etc/pgbouncer/users.txt
pool_mode=transaction
default_pool_size=20
max_client_conn=1000
admin_users=postgres
server_login_retry=1
INI
systemctl restart pgbouncer redis-server
curl -fsSL -o /tmp/bun.zip https://github.com/oven-sh/bun/releases/download/bun-v1.4.3/bun-linux-x64.zip && unzip -qo /tmp/bun.zip -d /tmp && install /tmp/bun-linux-x64/bun /usr/local/bin/bun
git clone -q https://github.com/bosun-hq/bosun /root/bosun && cd /root/bosun && git checkout -q "$(curl -fsS -H "Metadata-Flavor: Google" http://metadata.google.internal/computeMetadata/v1/instance/attributes/BRANCH || echo main)"
git worktree add -q /root/previous 5bb30a4
(bun install --frozen-lockfile; cd /root/previous; bun install --frozen-lockfile) >/dev/null 2>&1
export BOSUN_TEST_POSTGRES_URL=postgres://postgres@127.0.0.1:5432/postgres BOSUN_TEST_POSTGRES_POOLER_URL=postgres://postgres@127.0.0.1:6432/postgres
export BOSUN_TEST_PGBOUNCER_ADMIN_URL=postgres://postgres@127.0.0.1:6432/pgbouncer BOSUN_TEST_REDIS_URL=redis://127.0.0.1:6379/0 BOSUN_TEST_PREVIOUS_SOURCE=/root/previous
say "commit $(git rev-parse --short HEAD) bun $(bun --version) postgres $V cpus $(nproc) $(lscpu | grep 'Model name' | sed 's/.*: *//')"
suite() { local name=$1; shift; timeout 900 bun test "$@" --timeout 120000 > /tmp/$name.log 2>&1; say "tests $name exit $? $(grep -E '^ *[0-9]+ (pass|fail|skip)' /tmp/$name.log | tr -s ' \n' ' ')"; grep -E '^\(fail\)|^\{' /tmp/$name.log; }
suite api apps/api/src
suite cluster packages/cluster apps/relay/src/cluster.test.ts
suite replicas tests/integration/replicas
load() { say "load $*"; env "$@" timeout 240 bun apps/api/scripts/load.ts 2>&1 | tail -c 3000; }
load USERS=300 SECONDS=30 WORKERS=4
export MESSAGES=20000
load USERS=1000 SECONDS=30 WORKERS=4
load USERS=2000 SECONDS=30 WORKERS=5
load USERS=3500 SECONDS=30 WORKERS=5
load USERS=3500 SECONDS=30 WORKERS=5 RECORDS=0.1 FRAMES=0.2 COMMANDS=0.02
load USERS=1000 SECONDS=30 WORKERS=5 RECORDS=2 FRAMES=4 COMMANDS=0.2
load USERS=1000 SECONDS=30 WORKERS=5 RECORDS=2 FRAMES=4 COMMANDS=0.2 POOL=20
echo BOSUN-END
# Time to read the serial console.
sleep 1800
poweroff
