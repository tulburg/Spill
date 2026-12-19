// A long-running fake agent: reads stream-json user messages on stdin, logs "pid prompt", and
// answers each with a result line, as Claude Code does with --input-format stream-json.
import { appendFileSync } from "node:fs";
const dec = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl: number;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const msg = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${process.pid} ${JSON.stringify(msg.message.content).slice(0, 60)}\n`);
    process.stdout.write(`${JSON.stringify({ type: "assistant", message: { content: "ok" } })}\n`);
    process.stdout.write(`${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done" })}\n`);
  }
}
