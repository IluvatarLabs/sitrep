#!/bin/sh
# Codex's http_headers_helper for SITREP's agent tools: prints the header the server's /api/fleet/mcp endpoint reads,
# {"X-Sitrep-Token":"<admin secret>"}, for an MCP server registered in Codex's ~/.codex/config.toml as
#
#   [mcp_servers.sitrep]
#   url = "<server URL>/api/fleet/mcp"
#   http_headers_helper = "/bin/sh ~/.sitrep/codex-mcp-headers.sh"
#
# Codex runs it with `sh -c`, for at most 10 s and 64 KiB of output (codex-rs/http-headers-helper/src/lib.rs:21-22,43-60),
# so the secret is never in Codex's config, an argv or a URL. scripts/install.ts --codex keeps this copy at
# ~/.sitrep/codex-mcp-headers.sh, beside the file it reads; POSIX sh, not Node, as claude-otel-headers.sh is, so a Node
# upgrade cannot stop it.
#
# The secret is CODEX_REPORTER_TOKEN in ~/.sitrep/codex-reporter.env (mode 0600, written by install.ts --codex), read by
# install.ts's envValue rule: the first KEY= line, after an optional `export `; the value trimmed, a quoted one unquoted,
# else a trailing ` # comment` dropped. An empty or absent value prints {}. A file it cannot read fails it (exit 1, the
# reason on stderr), which Codex shows as the server failing.

file=$HOME/.sitrep/codex-reporter.env
key=CODEX_REPORTER_TOKEN
[ -r "$file" ] || {
  printf 'sitrep agent tools: %s cannot be read\n' "$file" >&2
  exit 1
}

# $v without the whitespace around it.
trim() {
  v=${v#"${v%%[![:space:]]*}"}
  v=${v%"${v##*[![:space:]]}"}
}

# The first line that sets the key: its value, in $token.
token=
while IFS= read -r v || [ -n "$v" ]; do
  trim
  case $v in export[[:space:]]*) v=${v#export}; trim ;; esac
  case $v in "$key"*) v=${v#"$key"}; trim ;; *) continue ;; esac
  case $v in =*) v=${v#=}; trim ;; *) continue ;; esac
  quote=${v%"${v#?}"}
  case $quote in '"' | "'" | '`')
    case ${v#?} in *"$quote"*) v=${v#?}; token=${v%%"$quote"*}; break ;; esac ;;
  esac
  v=$(printf '%s' "$v" | sed 's/[[:space:]][[:space:]]*#.*$//')
  trim
  token=$v
  break
done <"$file"

if [ -n "$token" ]; then
  # A backslash and a double quote are escaped, as a JSON string needs (claude-otel-headers.sh does the same).
  token=$(printf '%s' "$token" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')
  printf '{"X-Sitrep-Token":"%s"}\n' "$token"
else
  printf '{}\n'
fi
