#!/bin/sh
# A fake agent for S-76: logs "name prompt-first-line", reads its own inbox, and does what the
# prompt says for it: build the spec it was given, or report its task.
printf '%s %s\n' "$SPILL_AGENT" "$(printf '%s' "$1" | head -1)" >> "$FAKE_LOG"
echo 'spill.inbox()' | bun "$SPILL_CLI" code >/dev/null
T=$(printf '%s' "$1" | grep -o 'T-[0-9][0-9]*' | head -1)
[ -n "$T" ] && { echo "spill.taskDone('$T', 'checked by $SPILL_AGENT')" | bun "$SPILL_CLI" code >/dev/null; exit 0; }
S=$(printf '%s' "$1" | grep -o 'S-[0-9][0-9]* \(queued\|assign\)' | head -1 | cut -d' ' -f1)
[ -n "$S" ] && { echo "spill.setStatus('$S', 'active')" | bun "$SPILL_CLI" code >/dev/null; [ -n "$FAKE_SLEEP" ] && sleep "$FAKE_SLEEP"; echo "spill.setStatus('$S', 'done')" | bun "$SPILL_CLI" code >/dev/null; }
exit 0
