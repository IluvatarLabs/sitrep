#!/bin/sh
# SITREP's one-line install for macOS and Linux, run the way Claude Code, Codex, OpenCode and Pi install themselves:
#
#   curl -fsSL <url>/get.sh | sh -s -- --claude --codex --url http://192.0.2.10:7487
#
# It clones SITREP into ~/sitrep, or brings the clone there up to date (fast-forward only, never forced), builds every
# workspace, and runs scripts/install.ts with every argument it does not read itself: first the dry run, which prints the
# whole plan, then, on a typed yes, the same command with --apply. With --uninstall it does the same with
# scripts/uninstall.ts, in the clone as it is. The admin secret is asked for on the terminal without echo, or read from
# standard input with --token-stdin, and reaches install.ts on its standard input only: never in an argument, a URL or a log.
# The server serves this file at /get.sh, so a machine can fetch it from the server it joins.
#
# Its own arguments are --version <tag>, --uninstall, --token-stdin and -h/--help; it also reads --server, which sets the
# Node it needs and asks for no secret, and passes it on. SITREP_REPO sets where a first clone comes from.
#
# The body is one function called on the last line, as nvm's and Pi's installers are (nvm-sh/nvm install.sh:3,627;
# pi.dev install.sh's pi_installer_main), so a cut download runs nothing and no command reads the rest of the script as input.

sitrep_get() {
  dir=$HOME/sitrep
  repo=${SITREP_REPO:-https://github.com/IluvatarLabs/sitrep}
  version= uninstall= token_stdin= server= want_tag= secret= applied=

  # Every argument but its own goes on, unchanged and in order, to install.ts or uninstall.ts, whose parsers check them.
  for arg do
    shift
    if [ -n "$want_tag" ]; then
      version=$arg want_tag=
      continue
    fi
    case $arg in
      -h | --help) usage; return 0 ;;
      --version) want_tag=1 ;;
      --version=*) version=${arg#--version=} ;;
      --uninstall) uninstall=1 ;;
      --token-stdin) token_stdin=1 ;;
      --apply) err 'get.sh asks before it applies; leave out --apply'; return 2 ;;
      --server) server=1; set -- "$@" "$arg" ;;
      *) set -- "$@" "$arg" ;;
    esac
  done
  if [ -n "$uninstall" ] && [ -n "$version$want_tag" ]; then
    err '--uninstall runs the clone as it is; leave out --version'
    return 2
  elif [ -n "$want_tag" ]; then
    err '--version needs a release tag, such as --version v0.5.0'
    return 2
  fi

  # Before anything changes: git and Node. The two minimums are SERVER.minNode and CODEX_REPORTER.minNode in scripts/install.ts.
  if ! command -v git >/dev/null 2>&1; then
    err 'SITREP needs git. Install it, then run this line again:' '  macOS: xcode-select --install' \
      '  Debian or Ubuntu: sudo apt install git' '  Fedora: sudo dnf install git'
    return 1
  fi
  need=22.15
  [ -z "$server" ] || need=24
  node=$(node --version 2>/dev/null) || node=
  node=${node#v}
  if ! version_at_least "$node" "$need"; then
    err "SITREP needs Node $need or later (this machine has ${node:-none}). Install it for your user, for example with nvm (https://github.com/nvm-sh/nvm#installing-and-updating): nvm install 24. Then run this line again."
    return 1
  fi

  if [ -n "$uninstall" ]; then
    # No fetch and no build, so the uninstaller that matches what was installed runs.
    if [ ! -d "$dir/node_modules" ]; then
      err "No SITREP install at $dir. If you installed elsewhere, run scripts/uninstall.ts in that clone."
      return 1
    fi
    cd "$dir" || return 1
    plan_then_apply uninstall.ts "$@"
    rc=$?
    # Neither Codex nor Claude Code deletes its own folder on uninstall.
    [ -z "$applied" ] || printf "%s stays: delete it to remove SITREP's files.\n" "$dir"
    return "$rc"
  fi

  if [ -n "$token_stdin" ]; then
    read -r secret
    if [ -z "$secret" ]; then
      err "--token-stdin read no secret from standard input. Pipe it into this form, whose standard input is free: sh -c \"\$(curl -fsSL <url>/get.sh)\" -- ... --token-stdin"
      return 2
    fi
  fi

  # A new machine's clone, or this one brought up to date. Git refuses to overwrite local changes or to merge a diverged
  # clone; there is never a -f.
  if [ ! -e "$dir" ]; then
    echo "get.sh: cloning $repo into $dir"
    git clone --quiet "$repo" "$dir" || { err 'Nothing else was changed.'; return 1; }
  elif [ ! -f "$dir/scripts/install.ts" ]; then
    err "$dir exists and is not a SITREP clone. Move it away, then run this line again."
    return 1
  else
    echo "get.sh: updating $dir"
    git -C "$dir" fetch --quiet --tags origin || { err 'Nothing else was changed.'; return 1; }
  fi
  if [ -n "$version" ]; then
    # A fetched tag, checked out as nvm checks one out (nvm-sh/nvm install.sh:229-240), without its -f.
    git -C "$dir" -c advice.detachedHead=false checkout --quiet "refs/tags/$version"
  else
    git -C "$dir" checkout --quiet main && git -C "$dir" merge --ff-only --quiet origin/main
  fi || { err 'Nothing else was changed.'; return 1; }

  # The root build covers every workspace, so no table of which harness needs which.
  cd "$dir" || return 1
  echo 'get.sh: building (npm ci && npm run build)'
  npm ci && npm run build || { err 'The build failed, so nothing was installed.'; return 1; }

  # With --server, install.ts takes the secret from the server's own config. An empty answer leaves it out: install.ts
  # keeps the one this machine has, or says what is missing.
  if [ -z "$server" ] && [ -z "$token_stdin" ] && has_tty; then read_secret; fi
  plan_then_apply install.ts "$@"
}

# The dry run of scripts/$1 with the other arguments, a typed yes on the terminal, then the same command with --apply,
# whose exit code it returns. A dry run that exits 1 has a blocked step, which --apply leaves out; any other failure stops.
plan_then_apply() {
  script=$1
  shift
  run_script "$script" "$@"
  rc=$?
  [ "$rc" -le 1 ] || return "$rc"
  if ! has_tty; then
    set -- "$@" ${secret:+--token-stdin} --apply
    err "No terminal to confirm on, so nothing was applied. In $dir, run: npx tsx scripts/$script $*"
    return 1
  fi
  printf 'Apply this plan? [y/N] ' >/dev/tty
  read -r answer </dev/tty || answer=
  case $answer in
    [yY] | [yY][eE][sS]) applied=1; run_script "$script" "$@" --apply ;;
    *) echo 'Nothing was applied.' ;;
  esac
}

# scripts/$1 under tsx, the secret, when there is one, on its standard input from the shell's built-in printf.
run_script() {
  script=$1
  shift
  if [ -n "$secret" ]; then
    printf '%s\n' "$secret" | npx tsx "scripts/$script" "$@" --token-stdin
  else
    npx tsx "scripts/$script" "$@"
  fi
}

# The admin secret from the terminal, not echoed, the terminal's state restored on the way out, interrupted or not, as
# Pi's installer reads a key (pi.dev install.sh restore_tty_state and read_tty_key: stty -g, stty -echo, a trap).
read_secret() {
  tty_state=$(stty -g </dev/tty 2>/dev/null || true)
  trap 'restore_tty; trap - INT TERM; exit 130' INT TERM
  stty -echo </dev/tty 2>/dev/null || true
  printf 'Admin secret (Settings → About shows how to read it; Enter keeps the one on this machine): ' >/dev/tty
  read -r secret </dev/tty || secret=
  restore_tty
  trap - INT TERM
  printf '\n' >/dev/tty
}

restore_tty() {
  [ -z "$tty_state" ] || stty "$tty_state" </dev/tty 2>/dev/null || true
}

# Whether this process has a terminal to ask on, as Pi's installer tests it.
has_tty() {
  (: <>/dev/tty) 2>/dev/null
}

# Whether version $1 (24.1.0) is at least $2 (24, 22.15): its major, then its minor, as nodeAtLeast in scripts/install.ts.
version_at_least() {
  major=${1%%.*} minor=${1#*.}
  [ "$minor" != "$1" ] || minor=0
  minor=${minor%%.*}
  need_major=${2%%.*} need_minor=${2#*.}
  [ "$need_minor" != "$2" ] || need_minor=0
  case $major in '' | *[!0-9]*) return 1 ;; esac
  case $minor in '' | *[!0-9]*) return 1 ;; esac
  [ "$major" -gt "$need_major" ] || { [ "$major" -eq "$need_major" ] && [ "$minor" -ge "$need_minor" ]; }
}

err() {
  printf '%s\n' "$@" >&2
}

usage() {
  cat <<'EOF'
get.sh: install SITREP's server or this machine's reporters, or remove them.

  curl -fsSL <url>/get.sh | sh -s -- <component...> [--url URL] [--version TAG]
  curl -fsSL <url>/get.sh | sh -s -- --uninstall [component...]

It clones SITREP into ~/sitrep, or updates the clone there to the latest main or to --version's release tag, runs
npm ci && npm run build, shows scripts/install.ts's plan, and applies it when you type y. The admin secret is asked
for without echo; with --token-stdin it is read from standard input, in the form
sh -c "$(curl -fsSL <url>/get.sh)" -- <component...> --token-stdin. --uninstall shows and applies
scripts/uninstall.ts's plan in ~/sitrep as it is. Every other argument goes to those scripts: in the clone,
npx tsx scripts/install.ts --help lists the components and options. SITREP_REPO sets where a first clone comes from.
EOF
}

sitrep_get "$@"
