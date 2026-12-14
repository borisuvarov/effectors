#!/usr/bin/env bash
# Puts this build of the effectors server on a machine you rent, from your own
# computer, over SSH:
#
#   npm run deploy -- <user@host> [--domain <domain>] [--env <file>] [--restore <backup folder>]
#
#   --domain   serve the site and the API over HTTPS at this domain, with Caddy.
#              Point the domain's A record (and AAAA, if the machine has IPv6)
#              at the machine and open ports 80 and 443 first. Without it the
#              server listens on the machine's 127.0.0.1:3001 only.
#   --env      the server's settings; server.env by default.
#   --restore  a folder made by `npm run backup`, loaded into the data volume
#              of a machine whose server has none yet: how a server moves from
#              one machine to another.
#
# It can be run again: each run sends this build and restarts the server on it.
# What it does:
#
#   1. installs Docker on the machine if it has none, with Docker's install script;
#   2. sends the tree of the last commit (git archive HEAD), not the working
#      folder: .effectors/ (upgrade and agent keys), backups/ and server.env stay here;
#   3. sends the settings, readable by root only, with EFFECTORS_TRUST_PROXY set
#      to match: 1 behind Caddy, 0 without it;
#   4. builds the image on the machine, loads the backup if one is given, starts
#      the server (and Caddy with --domain), and waits until it says it is healthy;
#   5. with --domain, asks the server from here where it sees this computer's
#      request coming from, to see that it tells visitors apart.
#
# One wallet key runs in one server at a time: two would send calls with the
# same nonces. The script refuses while a container on this computer runs the
# key it is about to send; stop that server first. A server also refuses to
# start while another with its wallet answers at its announced address. A server whose
# EFFECTORS_PUBLIC_URL is set writes it into the market's registry when it starts.
#
# The machine needs root or sudo without a password. EFFECTORS_DEPLOY_SSH, if
# set, is the ssh command to use, for example "ssh -F /path/to/config".
# Written for the bash of macOS (3.2) as much as for Linux.

set -euo pipefail

usage() {
  echo 'Usage: npm run deploy -- <user@host> [--domain <domain>] [--env <file>] [--restore <backup folder>]' >&2
  echo 'What it does and needs: the comment at the top of scripts/deploy.sh.' >&2
  exit 2
}
say() { printf '\n== %s\n' "$*"; }
fail() { printf 'deploy: %s\n' "$*" >&2; exit 1; }

# npm runs scripts from the repository root; paths given on the command line
# are taken from where the command was typed.
from="${INIT_CWD:-$PWD}"
absolute() { case "$1" in /*) echo "$1" ;; *) echo "$from/$1" ;; esac; }

target='' domain='' envfile='' restore=''
while [ $# -gt 0 ]; do
  case "$1" in
    --domain) [ $# -ge 2 ] || usage; domain="$2"; shift 2 ;;
    --env) [ $# -ge 2 ] || usage; envfile="$(absolute "$2")"; shift 2 ;;
    --restore) [ $# -ge 2 ] || usage; restore="$(absolute "$2")"; shift 2 ;;
    -h | --help) usage ;;
    -*) echo "Unknown option: $1" >&2; usage ;;
    *) [ -z "$target" ] || usage; target="$1"; shift ;;
  esac
done
[ -n "$target" ] || usage

cd "$(dirname "$0")/.."
[ -n "$envfile" ] || envfile="$PWD/server.env"

# --- checks on this computer, before anything is sent

[ -f "$envfile" ] || fail "no settings at $envfile: copy server.env.example and fill it in"
setting() { { grep -E "^$1=" "$envfile" || true; } | tail -n 1 | cut -d= -f2- | sed -e "s/^[\"']//" -e "s/[\"']\$//"; }

network="$(setting EFFECTORS_NETWORK)"
case "$network" in
  base-sepolia | base) ;;
  *) fail "EFFECTORS_NETWORK in $envfile is '$network': a rented machine joins base-sepolia or base" ;;
esac
[ -n "$(setting EFFECTORS_REGISTRY)" ] || fail "EFFECTORS_REGISTRY in $envfile is empty: give the market's registry address"
key="$(setting EFFECTORS_WALLET_KEY | tr 'A-F' 'a-f')"
[ -n "$key" ] || fail "EFFECTORS_WALLET_KEY in $envfile is empty"

if command -v docker > /dev/null 2>&1 && docker info > /dev/null 2>&1; then
  for container in $(docker ps -q); do
    running="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$container" | { grep '^EFFECTORS_WALLET_KEY=' || true; } | cut -d= -f2- | tr 'A-F' 'a-f')"
    if [ -n "$running" ] && [ "$running" = "$key" ]; then
      fail "the container $(docker inspect -f '{{.Name}}' "$container" | tr -d /) on this computer runs the same wallet key. Stop it first (docker stop <it>), or the two servers will send calls with the same nonces"
    fi
  done
fi

if [ -n "$domain" ]; then
  case "$domain" in *[!A-Za-z0-9.-]* | '') fail "'$domain' is not a domain name" ;; esac
  trust=1
  public="$(setting EFFECTORS_PUBLIC_URL)"
  if [ -z "$public" ]; then
    echo "Note: EFFECTORS_PUBLIC_URL is empty, so the server stays out of the registry. Set it to https://$domain to announce it."
  elif [ "${public%/}" != "https://$domain" ]; then
    echo "Note: EFFECTORS_PUBLIC_URL is $public, not https://$domain."
  fi
else
  trust=0
fi

if [ -n "$restore" ]; then
  [ -f "$restore/server.sqlite" ] || fail "$restore holds no server.sqlite: give a folder made by npm run backup"
fi

commit="$(git rev-parse --short=12 HEAD)"
if [ -n "$(git status --porcelain)" ]; then
  echo "Note: only the last commit, $commit, is sent; changes not committed stay here."
fi

# --- the machine

read -r -a ssh_command <<< "${EFFECTORS_DEPLOY_SSH:-ssh}"
remote() { "${ssh_command[@]}" "$target" "$1" < /dev/null; }
remote_in() { "${ssh_command[@]}" "$target" "$1"; }

say "Reaching $target"
if [ "$(remote 'id -u')" = 0 ]; then as_root=''; else as_root='sudo -n'; fi
remote "$as_root true" || fail "$target needs root or sudo without a password"

home=/opt/effectors
release="$home/releases/$commit"
compose="$as_root docker compose -p effectors"

say 'Docker'
if ! remote "command -v docker > /dev/null && $as_root docker compose version > /dev/null 2>&1"; then
  echo 'Installing Docker with its install script, https://get.docker.com'
  remote "command -v curl > /dev/null" || fail "$target has no curl to fetch Docker with: install curl, or Docker with Compose, and run this again"
  remote "curl -fsSL https://get.docker.com | $as_root sh" > /dev/null
fi
remote "$as_root docker compose version"

say "Sending commit $commit"
git archive --format=tar HEAD | remote_in "$as_root rm -rf $release.new && $as_root mkdir -p $release.new && $as_root tar -x -C $release.new && $as_root rm -rf $release && $as_root mv $release.new $release"

say 'Sending the settings'
{
  grep -v -E '^EFFECTORS_TRUST_PROXY=' "$envfile" || true
  echo "EFFECTORS_TRUST_PROXY=$trust"
} | remote_in "$as_root sh -c 'umask 077 && cat > $home/server.env'"
remote "$as_root ln -sfn ../../server.env $release/server.env"
if [ -n "$domain" ]; then
  echo "EFFECTORS_DOMAIN=$domain" | remote_in "$as_root sh -c 'cat > $home/.env'"
  remote "$as_root ln -sfn ../../.env $release/.env"
else
  remote "$as_root rm -f $home/.env $release/.env"
fi
echo "In $home/server.env, readable by root only, with EFFECTORS_TRUST_PROXY=$trust."

say 'Building the image on the machine'
remote "cd $release && $compose build --quiet server"

if [ -n "$restore" ]; then
  say "Loading the backup from $restore"
  # Before touching the server: a backup goes only where there is no data yet.
  if remote "$as_root docker volume inspect effectors_server-data > /dev/null 2>&1"; then
    remote "$as_root docker run --rm -v effectors_server-data:/data effectors-server test ! -e /data/server.sqlite" ||
      fail "the server on $target has data already; nothing was loaded and the server was left as it was"
  fi
  remote "cd $release && $compose up --no-start server"
  # Into the volume as it is: refused if a server there has data already. The
  # tar of macOS would add Apple's metadata files (._*) and attributes; not those.
  if tar --version 2> /dev/null | grep -q bsdtar; then plain='--no-xattrs --no-mac-metadata'; else plain=''; fi
  # shellcheck disable=SC2086
  COPYFILE_DISABLE=1 tar $plain -C "$restore" -cf - . | remote_in "$as_root docker run --rm -i -u root -v effectors_server-data:/data effectors-server sh -c '
    if [ -e /data/server.sqlite ]; then echo \"The data volume on the machine holds a database already; nothing was loaded\" >&2; exit 3; fi
    tar -x -C /data && rm -f /data/server.sqlite-wal /data/server.sqlite-shm && chown -R node:node /data'"
  echo 'Loaded.'
fi

say 'Starting'
if [ -n "$domain" ]; then
  remote "cd $release && $compose --profile https up -d"
else
  remote "cd $release && $compose --profile https rm -sf https > /dev/null 2>&1; $compose up -d"
fi
remote "$as_root ln -sfn $release $home/current"
# The release running now and the two before it stay; older ones go.
remote "cd $home/releases && ls -1t | grep -v -x '$commit' | grep -v '[.]new\$' | tail -n +3 | xargs -r $as_root rm -rf; $as_root docker image prune -f > /dev/null"

say 'Waiting for the server to say it is healthy'
echo 'Its first start without a backup reads the whole market from the chain, which takes a while on a public endpoint.'
last=''
for _ in $(seq 1 120); do
  state="$(remote "$as_root docker inspect -f '{{.State.Health.Status}}' effectors-server-1" || echo gone)"
  health="$(remote 'curl -s --max-time 5 http://127.0.0.1:3001/api/health' || true)"
  if [ "$health" != "$last" ] && [ -n "$health" ]; then echo "$health"; last="$health"; fi
  case "$state" in
    healthy) break ;;
    unhealthy | gone) fail "the server is $state: see $as_root docker compose -p effectors logs server, in $home/current" ;;
  esac
  sleep 10
done
[ "$state" = healthy ] || fail "the server is not healthy after 20 minutes; it goes on starting: see $as_root docker compose -p effectors logs server, in $home/current"
echo "Healthy, running commit $commit."

if [ -n "$domain" ]; then
  say "Asking https://$domain where it sees this computer's request coming from"
  token="$(setting EFFECTORS_OPERATOR_TOKEN)"
  if [ -z "$token" ]; then
    echo "Skipped: EFFECTORS_OPERATOR_TOKEN is empty, so the operator requests are off."
  else
    asked=0
    for _ in $(seq 1 12); do
      if EFFECTORS_SERVER_URL="https://$domain" EFFECTORS_OPERATOR_TOKEN="$token" npx --no-install tsx packages/server/src/operator-cli.ts address; then
        asked=1
        break
      fi
      sleep 10
    done
    [ "$asked" = 1 ] || echo "No answer over HTTPS yet: check that $domain points at the machine and ports 80 and 443 are open."
  fi
fi
