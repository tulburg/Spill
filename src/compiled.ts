// S-72: the entry for the installed `spill` binary (scripts/build-app.sh). It carries the board
// page's script, built ahead into dist/app.js, then runs the CLI.
import APP_JS from "../dist/app.js" with { type: "text" };

(globalThis as { SPILL_APP_JS?: string }).SPILL_APP_JS = APP_JS;
await import("./cli");
