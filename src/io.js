// The runner's side of the step: inputs and files GitHub gives it, workflow commands it reads from stdout.
import { appendFileSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const escapeData = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

function appendKeyValue(file, name, value) {
  if (!file) return;
  const delim = `ghadelimiter_${randomBytes(12).toString("hex")}`;
  appendFileSync(file, `${name}<<${delim}\n${value}\n${delim}\n`);
}

function eventOf(env) {
  try {
    return env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) : {};
  } catch {
    return {};
  }
}

export function runnerIo(env = process.env) {
  return {
    env,
    fetch: globalThis.fetch,
    event: eventOf(env),
    write: (t) => void process.stdout.write(t),
    error: (m) => void process.stdout.write(`::error::${escapeData(m)}\n`),
    notice: (m) => void process.stdout.write(`::notice::${escapeData(m)}\n`),
    mask: (v) => void process.stdout.write(`::add-mask::${escapeData(v)}\n`),
    setOutput: (k, v) => appendKeyValue(env.GITHUB_OUTPUT, k, v),
    saveState: (k, v) => appendKeyValue(env.GITHUB_STATE, k, v),
    state: (k) => env[`STATE_${k}`] || undefined,
    summary: (md) => env.GITHUB_STEP_SUMMARY && appendFileSync(env.GITHUB_STEP_SUMMARY, `${md}\n`),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    random: () => randomBytes(16).toString("hex"),
    onCancel: (fn) => {
      process.on("SIGINT", fn);
      process.on("SIGTERM", fn);
    },
  };
}
