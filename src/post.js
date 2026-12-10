import { post } from "./run.js";
import { runnerIo } from "./io.js";

process.exitCode = await post(runnerIo()).catch(() => 0);
