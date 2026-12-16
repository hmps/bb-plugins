// Fake `codex app-server`. Mode comes from FAKE_CODEX_MODE.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import readline from "node:readline";

const mode = process.env.FAKE_CODEX_MODE ?? "ok";
// A grandchild in the same process group, like the native binary under the
// npm shim. Only a group kill reaches it.
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
if (process.env.FAKE_CODEX_RECORD) {
  writeFileSync(
    process.env.FAKE_CODEX_RECORD,
    JSON.stringify({
      pid: process.pid,
      grandchildPid: grandchild.pid,
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      codexHome: process.env.CODEX_HOME ?? null,
    }),
  );
}
// Every process a fake starts, so tests can check that none outlives them.
appendFileSync(process.env.FAKE_PID_LOG, `${process.pid}\n${grandchild.pid}\n`);
if (mode === "exit") process.exit(3);

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
let stdinClosed = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ id: message.id, result: { userAgent: "fake" } });
    send({ method: "remoteControl/status/changed", params: { status: "disabled" } });
    return;
  }
  if (message.method !== "config/read" || mode === "hang") return;
  // Like Codex: a reply queued after stdin ends is dropped.
  setTimeout(() => {
    if (stdinClosed) return;
    if (mode === "rpc-error") send({ id: message.id, error: { code: -32600, message: "nope" } });
    else if (mode === "malformed") send({ id: message.id, result: { unexpected: true } });
    else send({ id: message.id, result: JSON.parse(readFileSync(process.env.FAKE_CODEX_CONFIG, "utf8")) });
  }, 10);
});
rl.on("close", () => {
  stdinClosed = true;
  // Exit without stopping the grandchild: the plugin must clean the group up.
  process.exit(0);
});
