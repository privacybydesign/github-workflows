#!/usr/bin/env bash
# file-issues.sh: turn a checker's findings into issues in the calling repo.
#
# One open issue per finding. The filer finds its issue again by a hidden
# marker line in the body, not by the title, so retitling never duplicates.
# A finding whose text changed gets a comment; a finding that is gone gets its
# issue closed. See README.md, "Filing issues from CI".
#
# Environment (set by action.yml):
#   INPUT_FINDINGS       path to a JSON array of {"key", "title", "body"}
#   INPUT_LABEL          the label this filer owns
#   INPUT_CHECKER_EXIT   the checker's exit code: 0, 1 or 2
#   INPUT_CLOSE_CLEARED  true (default) or false
#   INPUT_BRANCH         the branch whose runs may write (default main)
#   RUN_URL              URL of this workflow run, for the close comment
#   GH_REPO, GH_TOKEN    read by gh
#   GITHUB_REF, GITHUB_EVENT_NAME   set by the runner, read by the write guard
#
# Exit code: 2 when the input is invalid, the checker exited 2 or a gh call
# failed. Otherwise the checker's exit code.

# No `set -e`: it aborts on a failing `x=$(gh ...)` before the status can be
# read. Every gh and jq status is checked by hand instead.
set -uo pipefail

findings=${INPUT_FINDINGS:-}
label=${INPUT_LABEL:-}
checker_exit=${INPUT_CHECKER_EXIT:-}
close_cleared=${INPUT_CLOSE_CLEARED:-true}
branch=${INPUT_BRANCH:-main}
run_url=${RUN_URL:-}
repo=${GH_REPO:-}
ref=${GITHUB_REF:-}
event=${GITHUB_EVENT_NAME:-}

readonly LABEL_COLOR=D93F0B
readonly LABEL_DESCRIPTION="Findings of a CI check, filed by the file-issues action"

failed=0
invalid=0

# Titles and keys end up in log lines. A newline in one would start a line the
# runner could read as a workflow command, so every log line is flattened.
say() {
  printf '%s' "$*" | tr '\r\n' '  '
  printf '\n'
}
fail() {
  say "::error::$*"
  failed=1
}
bad() {
  say "::error::$*"
  invalid=1
}

# jq helpers, prepended to the jq programs below.
#
# How bodies compare: a stored issue or comment body counts as identical to a
# finding's body when the two are equal after (a) removing the marker line,
# (b) reading CRLF as LF, and (c) dropping whitespace at the very start and
# end of the text. Everything in between is compared exactly.
# (c) removes the blank line the filer put before the marker and makes the
# result independent of how a body ends: "text" and "text\n" are one finding,
# whether or not GitHub stores outer whitespace as it was sent.
# (b) covers a body someone re-saved in the web editor, which sends CRLF.
#
# The trimming walks code points instead of using a regex: `$` in jq also
# matches before a final newline, and a `\s+$` backtracks badly on long runs.
# shellcheck disable=SC2016  # jq code, not shell: nothing here should expand
jq_defs='
def marker($key): "<!-- ci-filer key=\($key) -->";
def text_lines: gsub("\r\n"; "\n") | split("\n");
def is_space: . == 32 or . == 9 or . == 10 or . == 13;
def first_nonspace(indexes): first(indexes as $i | select(.[$i] | is_space | not) | $i);
def trimmed:
  gsub("\r\n"; "\n") | explode
  | (first_nonspace(range(0; length)) // length) as $from
  | (first_nonspace(range(length - 1; -1; -1)) // -1) as $to
  | .[$from:$to + 1] | implode;
def rtrimmed:
  explode
  | (first_nonspace(range(length - 1; -1; -1)) // -1) as $to
  | .[:$to + 1] | implode;
# The key of the last marker line in a text, or null. Only a whole line counts,
# so key "a" is never found in an issue whose key is "a/b" or "ab".
def marker_key:
  [ text_lines[]
    | select(startswith("<!-- ci-filer key=") and endswith(" -->"))
    | ltrimstr("<!-- ci-filer key=") | rtrimstr(" -->")
    | select(length > 0 and (test("[^A-Za-z0-9._:/-]") | not))
  ] | last;
def has_marker($key): text_lines | any(.[]; . == marker($key));
# A stored body without its last marker line for $key.
def without_marker($key):
  text_lines as $lines
  | ([range(0; $lines | length) | select($lines[.] == marker($key))] | last) as $at
  | if $at == null then $lines else $lines[:$at] + $lines[$at + 1:] end
  | join("\n");
'

# --- 1. Validate the input. On bad input gh is never called. ----------------

case "$checker_exit" in
  0 | 1 | 2) ;;
  *) bad "checker-exit must be 0, 1 or 2, got '$checker_exit'" ;;
esac
case "$close_cleared" in
  true | false) ;;
  *) bad "close-cleared must be true or false, got '$close_cleared'" ;;
esac
# An empty label would make `gh issue list` return every open issue.
if [ -z "$label" ]; then
  bad "label is empty"
fi
if [ -z "$repo" ]; then
  bad "GH_REPO is empty"
fi
if [ -z "$run_url" ]; then
  bad "RUN_URL is empty"
fi

if [ ! -f "$findings" ]; then
  bad "findings file '$findings' does not exist"
else
  # One line per problem. The key is tested for a character outside the allowed
  # set rather than against ^...$, which would accept "ok\n".
  problems=$(jq -rs '
    if length != 1 then "findings must hold exactly one JSON value, found \(length)"
    elif (.[0] | type) != "array" then "findings must be a JSON array, found \(.[0] | type)"
    else .[0]
      | ( to_entries[]
          | "findings[\(.key)]" as $at | .value as $f
          | if ($f | type) != "object" then "\($at) must be an object"
            else
              ( ("key", "title", "body") as $name
                | select(($f[$name] | type) != "string" or ($f[$name] | length) == 0)
                | "\($at).\($name) must be a non-empty string" ),
              ( select(($f.key | type) == "string" and ($f.key | test("[^A-Za-z0-9._:/-]")))
                | "\($at).key \($f.key | tojson) must match ^[A-Za-z0-9._:/-]+$" )
            end ),
        ( [.[] | objects | .key | strings] | group_by(.) | .[] | select(length > 1)
          | "key \(.[0] | tojson) is used by \(length) findings" )
    end' "$findings")
  status=$?
  if [ "$status" -ne 0 ]; then
    bad "findings file '$findings' is not valid JSON (jq exit $status)"
  elif [ -n "$problems" ]; then
    while IFS= read -r problem; do
      bad "$problem"
    done <<EOF
$problems
EOF
  fi
fi

if [ "$invalid" -ne 0 ]; then
  exit 2
fi

# --- 2. Write guard. Anywhere but a trusted run on the branch, only report. -

write=0
if [ "$ref" = "refs/heads/$branch" ]; then
  case "$event" in
    push | schedule | workflow_dispatch) write=1 ;;
  esac
fi

if [ "$write" -eq 0 ]; then
  say "Not a push, schedule or workflow_dispatch on refs/heads/$branch (ref '$ref', event '$event'): nothing is written to the tracker."
  jq -r '.[] | "would file: " + (.title | gsub("[\r\n]+"; " "))' "$findings"
  status=$?
  if [ "$status" -ne 0 ]; then
    say "::error::jq failed (exit $status) while listing the findings"
    exit 2
  fi
  exit "$checker_exit"
fi

tmp=$(mktemp -d)
status=$?
if [ "$status" -ne 0 ]; then
  say "::error::mktemp failed (exit $status): no place to keep the gh output"
  exit 2
fi
trap 'rm -rf "$tmp"' EXIT

# write_body <index>: the finding's body, a blank line, the marker line.
# Trailing whitespace of the body goes, so exactly one blank line separates.
write_body() {
  jq -rj --argjson i "$1" "$jq_defs"'
    .[$i] | (.body | rtrimmed) + "\n\n" + marker(.key)' "$findings" > "$tmp/body.md"
}

# --- 3. The label has to exist before an issue can carry it. ----------------
# With a fixed colour and description: gh picks a random colour when none is
# given, and --force applies it to a label that exists, so without them the
# label would change colour on every run.

gh label create "$label" --force --color "$LABEL_COLOR" --description "$LABEL_DESCRIPTION"
status=$?
if [ "$status" -ne 0 ]; then
  fail "gh label create failed (exit $status): could not make sure the label '$label' exists"
fi

# --- 4. Open issues under the label. ----------------------------------------
# `gh issue list`, not `gh search` or --search: the search index lags writes.

gh issue list --label "$label" --state open --limit 1000 --json number,body > "$tmp/issues.json"
status=$?
if [ "$status" -ne 0 ]; then
  # Without the list there is nothing to dedupe against: filing now would
  # duplicate every issue that is already open.
  fail "gh issue list failed (exit $status): could not read the open '$label' issues, so nothing was filed, commented on or closed (filing without that list would duplicate open issues)"
  exit 2
fi

open_count=$(jq -s '
  if length == 1 and (.[0] | type == "array" and all(.[]; (.number | type) == "number"))
  then .[0] | length
  else error("not a JSON array of issues") end' "$tmp/issues.json")
status=$?
if [ "$status" -ne 0 ]; then
  fail "gh issue list printed something other than a JSON array of issues (jq exit $status), so nothing was filed, commented on or closed"
  exit 2
fi
if [ "$open_count" -ge 1000 ]; then
  say "::warning::gh issue list returned $open_count open '$label' issues, its limit: issues beyond it are not seen and their findings may be filed twice"
fi

# --- 5. Match findings to open issues by marker key. ------------------------
# One line per finding: "<index> <lowest issue number, 0 for none> <key>
# <every open issue number carrying the key>". Keys hold no whitespace.

jq -r --slurpfile issues "$tmp/issues.json" "$jq_defs"'
  ($issues[0] | map({number, key: ((.body // "") | marker_key)})) as $open
  | to_entries[]
  | .value.key as $key
  | ([$open[] | select(.key == $key) | .number] | sort) as $numbers
  | "\(.key) \($numbers[0] // 0) \($key) \($numbers | map("#\(.)") | join(" "))"
' "$findings" > "$tmp/plan"
status=$?
if [ "$status" -ne 0 ]; then
  fail "jq failed (exit $status) while matching findings to open issues, so nothing was filed, commented on or closed"
  exit 2
fi

# --- 6. File, comment on or leave each finding. -----------------------------
# A failure is recorded and the loop goes on: one failed call must not silence
# the findings after it. The plan is read on fd 3 so gh keeps its own stdin.

filed=0
commented=0
unchanged=0
closed=0

while read -r index number key others <&3; do
  title=$(jq -r --argjson i "$index" '.[$i].title' "$findings")
  status=$?
  if [ "$status" -ne 0 ]; then
    fail "jq failed (exit $status) reading the title of the finding with key $key; it was skipped"
    continue
  fi

  if [ "$number" -eq 0 ]; then
    write_body "$index"
    status=$?
    if [ "$status" -ne 0 ]; then
      fail "jq failed (exit $status) writing the issue body for '$title' (key $key); it was not filed"
      continue
    fi
    gh issue create --title "$title" --label "$label" --body-file "$tmp/body.md"
    status=$?
    if [ "$status" -ne 0 ]; then
      fail "gh issue create failed (exit $status): could not file '$title' (key $key)"
      continue
    fi
    say "filed: $title"
    filed=$((filed + 1))
    continue
  fi

  case "$others" in
    *" "*) say "::warning::open issues $others all carry key $key; using the lowest, #$number" ;;
  esac

  gh api "repos/$repo/issues/$number/comments" --paginate > "$tmp/comments.json"
  status=$?
  if [ "$status" -ne 0 ]; then
    fail "gh api failed (exit $status): could not read the comments of #$number to see whether '$title' (key $key) changed, so #$number was left as it is"
    continue
  fi

  # The text last reported is the newest comment carrying the marker, else the
  # issue body. --paginate may print one array per page, hence -s and add.
  verdict=$(jq -rs --argjson i "$index" --argjson n "$number" \
    --slurpfile findings "$findings" --slurpfile issues "$tmp/issues.json" "$jq_defs"'
    if length == 0 or any(.[]; type != "array") then error("not JSON arrays of comments") else add end
    | . as $comments
    | $findings[0][$i] as $f
    | ([$issues[0][] | select(.number == $n)][0].body // "") as $issue_body
    | ([$comments[] | select((.body // "") | has_marker($f.key))] | sort_by(.id) | last | .body) as $reported
    | if (($reported // $issue_body) | without_marker($f.key) | trimmed) == ($f.body | trimmed)
      then "same" else "changed" end
  ' "$tmp/comments.json")
  status=$?
  if [ "$status" -ne 0 ]; then
    fail "gh api printed comments of #$number that jq could not read (exit $status), so whether '$title' (key $key) changed is unknown and #$number was left as it is"
    continue
  fi

  if [ "$verdict" = same ]; then
    say "already reported, unchanged: #$number $title"
    unchanged=$((unchanged + 1))
    continue
  fi

  write_body "$index"
  status=$?
  if [ "$status" -ne 0 ]; then
    fail "jq failed (exit $status) writing the comment for '$title' (key $key); #$number was not updated"
    continue
  fi
  gh issue comment "$number" --body-file "$tmp/body.md"
  status=$?
  if [ "$status" -ne 0 ]; then
    fail "gh issue comment failed (exit $status): could not post the changed text of '$title' (key $key) on #$number"
    continue
  fi
  say "changed, commented on #$number: $title"
  commented=$((commented + 1))
done 3< "$tmp/plan"

# --- 7. Close on clear. -----------------------------------------------------
# Only issues that carry a marker: one without it was filed by a person. Not
# when the checker exited 2: an undetermined run says nothing about what
# cleared.

if [ "$close_cleared" = true ] && [ "$checker_exit" -ne 2 ]; then
  jq -r --slurpfile findings "$findings" "$jq_defs"'
    ($findings[0] | map(.key)) as $keys
    | [ .[] | {number, key: ((.body // "") | marker_key)}
        | select(.key != null and (.key as $key | any($keys[]; . == $key) | not))
        | .number ]
    | sort | .[]' "$tmp/issues.json" > "$tmp/cleared"
  status=$?
  if [ "$status" -ne 0 ]; then
    fail "jq failed (exit $status) while looking for issues whose finding cleared, so nothing was closed"
  else
    while read -r number <&3; do
      gh issue close "$number" --comment "No longer reported as of $run_url."
      status=$?
      if [ "$status" -ne 0 ]; then
        fail "gh issue close failed (exit $status): could not close #$number, whose finding is no longer reported"
        continue
      fi
      say "no longer reported, closed: #$number"
      closed=$((closed + 1))
    done 3< "$tmp/cleared"
  fi
fi

# --- 8. Exit code. ----------------------------------------------------------

say "file-issues: $filed filed, $commented commented on, $unchanged unchanged, $closed closed"
if [ "$failed" -ne 0 ] || [ "$checker_exit" -eq 2 ]; then
  exit 2
fi
exit "$checker_exit"
