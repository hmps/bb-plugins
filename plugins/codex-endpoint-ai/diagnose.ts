// Sanitized live check on the primary machine, without installing the plugin:
//   pnpm diagnose                 # status only; does not run the auth helper
//   pnpm diagnose --complete      # also sends one short test prompt
//   pnpm diagnose --complete --model gpt-6-luna --effort low --instructions "Use Swedish."
// Prints readiness, timings, and the model's reply only. It never prints the
// Codex config, the endpoint URL, helper details, or tokens.
import { safeErrorMessage } from "./lib/errors.ts";
import { REASONING_EFFORTS, type ReasoningEffort } from "./lib/responses.ts";
import { checkStatus, completeText } from "./lib/service.ts";

function option(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : (process.argv[index + 1] ?? fallback);
}

const effort = option("--effort", "low");
if (!(REASONING_EFFORTS as readonly string[]).includes(effort)) {
  console.error(`--effort must be one of: ${REASONING_EFFORTS.join(", ")}`);
  process.exit(2);
}

let started = performance.now();
const status = await checkStatus({ env: process.env, timeoutMs: 2_500 });
console.log(`status: ${status.ready ? "ready" : `not ready: ${status.message}`} (${Math.round(performance.now() - started)}ms)`);

if (process.argv.includes("--complete")) {
  started = performance.now();
  try {
    const text = await completeText({
      env: process.env,
      timeoutMs: 5_500,
      prompt: "Write a short title for a thread about fixing a login redirect loop. Reply with the title only.",
      model: option("--model", "gpt-6-luna"),
      reasoningEffort: effort as ReasoningEffort,
      customInstructions: option("--instructions", ""),
    });
    console.log(`complete: ok (${Math.round(performance.now() - started)}ms): ${JSON.stringify(text.slice(0, 200))}`);
  } catch (error) {
    console.log(`complete: failed (${Math.round(performance.now() - started)}ms): ${safeErrorMessage(error)}`);
    process.exitCode = 1;
  }
}
