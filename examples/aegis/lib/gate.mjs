// Ask the gate one question: one JSON line there, one JSON line back, over a unix socket.
import { connect } from "node:net";

export function ask(socketPath, request, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    if (!socketPath) return reject(new Error("no gate: this worker was given no door"));
    const s = connect(socketPath);
    let buf = "";
    s.setTimeout(timeoutMs, () => s.destroy(new Error("the gate did not answer in time")));
    s.on("connect", () => s.write(JSON.stringify(request) + "\n"));
    s.on("data", (d) => (buf += d));
    s.on("error", reject);
    s.on("close", () => {
      try { resolve(JSON.parse(buf)); } catch { reject(new Error("the gate closed without an answer")); }
    });
  });
}
