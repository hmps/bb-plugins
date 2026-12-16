// Fake credential helper: `fake-helper <mode> <record-file> [value]`.
import { spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";

const [mode, record, value] = process.argv.slice(2);
let grandchildPid = null;
if (mode === "hang") {
  grandchildPid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }).pid;
}
writeFileSync(
  record,
  JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), pid: process.pid, grandchildPid }),
);
// Every process a fake starts, so tests can check that none outlives them.
appendFileSync(process.env.FAKE_PID_LOG, `${process.pid}\n${grandchildPid ?? ""}\n`);
if (mode === "token") process.stdout.write(`  ${value}\n`);
else if (mode === "fail") {
  process.stderr.write(`secret-stderr ${value}\n`);
  process.exit(2);
} else if (mode === "flood") process.stdout.write("x".repeat(100_000));
else if (mode === "hang") setInterval(() => {}, 1000);
