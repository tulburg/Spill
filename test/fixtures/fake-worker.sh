#!/bin/sh
# A fake agent for S-76: logs "name prompt-first-line", reads its own inbox, and does what the
# prompt says for it: build the spec it was given, or report its task.
printf '%s %s\n' "$SPILL_AGENT" "$(printf '%s' "$1" | head -1)" >> "$FAKE_LOG"
bun "$SPILL_CLI" call spill_inbox >/dev/null
T=$(printf '%s' "$1" | grep -o 'T-[0-9][0-9]*' | head -1)
[ -n "$T" ] && { bun "$SPILL_CLI" call spill_task_done --id "$T" --result "checked by $SPILL_AGENT" >/dev/null; exit 0; }
S=$(printf '%s' "$1" | grep -o 'S-[0-9][0-9]* \(queued\|assign\)' | head -1 | cut -d' ' -f1)
[ -n "$S" ] && { bun "$SPILL_CLI" call spill_set_status --id "$S" --status active >/dev/null; [ -n "$FAKE_SLEEP" ] && sleep "$FAKE_SLEEP"; bun "$SPILL_CLI" call spill_set_status --id "$S" --status done >/dev/null; }
exit 0
