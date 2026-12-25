// S-71: the board for one project, over a pipe instead of a port. The desktop app starts
// `spill board-pipe` for each open project and writes one line per request to its stdin, fields
// separated by tabs, the body in base64:
//   id  method  url  content-type  body
// Each response is one line on stdout:
//   id  status  content-type  body
// Board events are lines starting "event": "event ready" once it can answer, and "event change"
// whenever the board files change. It exits when stdin closes. (Tabs and base64 keep the app's side
// free of a JSON parser.)
import { Waker } from "./waker";
import { writeLog } from "./log";
import { Runner } from "./run";
import { boardHandler } from "./server";
import type { Store } from "./store";

const b64 = (b: Uint8Array | string) => Buffer.from(b).toString("base64");

export async function answer(handle: (req: Request) => Promise<Response>, line: string): Promise<string> {
  const [id, method = "GET", url = "", type = "", body = ""] = line.split("\t");
  if (!/^\d+$/.test(id ?? "") || !url) return `0\t400\ttext/plain\t${b64("Bad request line")}`;
  try {
    const m = method.toUpperCase();
    const res = await handle(
      new Request(url, { method: m, headers: type ? { "content-type": type } : {}, body: body && m !== "GET" && m !== "HEAD" ? Buffer.from(body, "base64") : undefined }),
    );
    // A file response's type can be on its body rather than its headers.
    const blob = await res.blob();
    const kind = res.headers.get("content-type") || blob.type;
    return `${id}\t${res.status}\t${kind.replace(/[\t\n]/g, " ")}\t${b64(new Uint8Array(await blob.arrayBuffer()))}`;
  } catch (e) {
    return `${id}\t500\ttext/plain\t${b64((e as Error).message)}`;
  }
}

export async function runPipe(store: Store): Promise<void> {
  const out = (line: string) => process.stdout.write(`${line}\n`);
  // S-75: the board runs the project's agent; a board change hands it the user's actions.
  const runner = new Runner(store, { onChange: () => out("event\tchange"), waker: new Waker(store, { onChange: () => out("event\tchange") }) });
  const board = boardHandler(
    store,
    () => {
      out("event\tchange");
      void runner.poke();
    },
    runner,
  );
  runner.start();
  out("event\tready");
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      // Requests run side by side; each answer carries its id.
      if (line) answer(board.handle, line).then(out, (e) => writeLog(store, { source: "server", level: "error", what: "board pipe", message: String(e) }));
    }
  }
  board.close();
  runner.close();
  process.exit(0);
}
