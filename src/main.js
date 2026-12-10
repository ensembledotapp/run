import { main } from "./run.js";
import { runnerIo } from "./io.js";

process.exitCode = await main(runnerIo()).catch((e) => {
  process.stdout.write(`::error::${String(e?.message ?? e).replace(/\n/g, " ")}\n`);
  return 1;
});
