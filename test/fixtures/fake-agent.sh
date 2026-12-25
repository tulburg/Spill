#!/bin/sh
# One-run fake agent: records its prompt, reads the inbox through spill, exits.
printf '%s\n' "$1" >> "$FAKE_LOG"
[ -n "$FAKE_READ" ] && echo 'spill.inbox()' | bun "$SPILL_CLI" code >/dev/null
[ -n "$FAKE_SLEEP" ] && sleep "$FAKE_SLEEP"
[ -n "$FAKE_FAIL" ] && { echo "not logged in" >&2; exit 1; }
exit 0
