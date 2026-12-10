// Ensemble run: a GitHub Actions job's command on the branch's Ensemble Machine, its log streamed back into the job.
// No dependencies: the job's own Node runs this file as it is.

const MISSES_MAX = 30; // about a minute and a half of the API not answering, then give up on the log
const STATUSES_DONE = new Set(["passed", "failed", "superseded", "cancelled", "timed_out", "interrupted", "could_not_run"]);

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** The step's inputs (`INPUT_*`), trimmed; empty is unset. */
export function inputsOf(env) {
  const get = (name) => {
    const v = env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`];
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  };
  return {
    run: get("run"),
    apiUrl: (get("api-url") ?? "https://staging.ensmbl.dev").replace(/\/+$/, ""),
    apiKey: get("api-key"),
    repo: get("repo"),
    branch: get("branch"),
    ref: get("ref"),
    sha: get("sha"),
    change: get("change"),
    environment: get("environment"),
    project: get("project"),
    timeoutMinutes: get("timeout-minutes"),
    delete: get("delete"),
  };
}

/**
 * What the run is for, from the event when the inputs don't say:
 * - a pull request: its head branch at its head commit (never the merge commit GitHub tests by default);
 * - a merged pull request (`types: [closed]`): its branch's Machine, moved to the base branch's merge commit;
 * - a push or anything else on a branch: that branch at the job's commit.
 */
export function targetOf(inputs, env, event) {
  const pr = event?.pull_request;
  const merged = !!pr && event.action === "closed" && pr.merged === true;
  const branch = inputs.branch ?? (pr ? pr.head?.ref : env.GITHUB_REF_TYPE === "branch" || !env.GITHUB_REF_TYPE ? env.GITHUB_REF_NAME : undefined);
  const ref = inputs.ref ?? (merged ? pr.base?.ref : undefined);
  let sha = inputs.sha;
  if (!sha && !inputs.branch && !inputs.ref) sha = merged ? (pr.merge_commit_sha ?? undefined) : pr ? pr.head?.sha : env.GITHUB_SHA;
  return { repo: inputs.repo ?? env.GITHUB_REPOSITORY, branch, ref, sha };
}

export function bodyOf(inputs, target, env) {
  const server = env.GITHUB_SERVER_URL ?? "https://github.com";
  const timeout = inputs.timeoutMinutes ? Number(inputs.timeoutMinutes) : undefined;
  if (inputs.timeoutMinutes && (!Number.isInteger(timeout) || timeout < 1)) throw new Error("timeout-minutes: a whole number of minutes (at most 60)");
  if (inputs.delete && !["true", "false"].includes(inputs.delete)) throw new Error("delete: true or false");
  return {
    repo: target.repo,
    branch: target.branch,
    ...(target.ref ? { ref: target.ref } : {}),
    ...(target.sha ? { sha: target.sha } : {}),
    ...(inputs.change ? { change: inputs.change } : {}),
    ...(inputs.environment ? { environment: inputs.environment } : {}),
    ...(inputs.project ? { project: inputs.project } : {}),
    ...(timeout ? { timeoutMinutes: timeout } : {}),
    ...(inputs.delete === "true" ? { delete: true } : {}),
    job: {
      provider: "github",
      ...(env.GITHUB_WORKFLOW ? { workflow: env.GITHUB_WORKFLOW.slice(0, 200) } : {}),
      ...(env.GITHUB_JOB ? { job: env.GITHUB_JOB.slice(0, 200) } : {}),
      ...(env.GITHUB_RUN_ID ? { runId: env.GITHUB_RUN_ID, url: `${server}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` } : {}),
      ...(env.GITHUB_RUN_ATTEMPT ? { runAttempt: env.GITHUB_RUN_ATTEMPT } : {}),
    },
    command: inputs.run,
  };
}

export function exitCodeOf(run) {
  if (run.status === "passed") return 0;
  if (run.status === "failed" && run.exitCode > 0) return run.exitCode;
  return 1;
}

/** The API, either with a project key or as a GitHub job (its OIDC token, then the run's own token). */
export function apiOf({ apiUrl, apiKey }, fetchImpl) {
  const call = async (method, path, { body, headers = {} } = {}) => {
    const res = await fetchImpl(`${apiUrl}${path}`, {
      method,
      headers: { Accept: "application/json", "User-Agent": "ensembledotapp-run", ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let o = {};
    try {
      o = text ? JSON.parse(text) : {};
    } catch {
      o = {};
    }
    if (!res.ok) {
      const msg = (typeof o.error === "object" ? o.error?.message : o.error) ?? o.message ?? (text.slice(0, 500) || `HTTP ${res.status}`);
      const code = (typeof o.error === "object" ? o.error?.code : o.code) ?? undefined;
      throw new ApiError(res.status, code, String(msg));
    }
    return o;
  };
  if (apiKey) {
    const auth = { Authorization: `Bearer ${apiKey}` };
    return {
      start: async (body) => ({ run: await call("POST", "/api/ci/runs", { body, headers: auth }), token: null }),
      get: (id) => call("GET", `/api/ci/runs/${id}`, { headers: auth }),
      log: (id, after) => call("GET", `/api/ci/runs/${id}/log?after=${after}`, { headers: auth }),
      cancel: (id) => call("POST", `/api/ci/runs/${id}/cancel`, { headers: auth }),
    };
  }
  let runToken = null;
  const reads = () => ({ "X-Ensemble-Run-Token": runToken ?? "" });
  return {
    start: async (body, oidc) => {
      const { run, token } = await call("POST", "/api/ci/github/runs", { body, headers: { Authorization: `Bearer ${oidc}` } });
      runToken = token;
      return { run, token };
    },
    useToken: (t) => void (runToken = t),
    get: (id) => call("GET", `/api/ci/github/runs/${id}`, { headers: reads() }),
    log: (id, after) => call("GET", `/api/ci/github/runs/${id}/log?after=${after}`, { headers: reads() }),
    cancel: (id) => call("POST", `/api/ci/github/runs/${id}/cancel`, { headers: reads() }),
  };
}

/** The job's OIDC token for audience `ensemble`: GitHub gives one only with `permissions: id-token: write`. */
export async function oidcToken(env, fetchImpl, audience = "ensemble") {
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) {
    throw new Error(
      "GitHub gave this job no sign-in token. Add `permissions: id-token: write` to the job (or the workflow), or pass `api-key` with a project key. A pull request from a fork gets neither.",
    );
  }
  const res = await fetchImpl(`${url}${url.includes("?") ? "&" : "?"}audience=${encodeURIComponent(audience)}`, { headers: { Authorization: `bearer ${bearer}`, Accept: "application/json" } });
  if (!res.ok) throw new Error(`GitHub refused this job a sign-in token (HTTP ${res.status})`);
  const { value } = await res.json();
  if (!value) throw new Error("GitHub answered no sign-in token");
  return value;
}

/** Workflow commands in the run's log are printed, not obeyed. */
export function stopCommands(token) {
  return { stop: `::stop-commands::${token}\n`, resume: `::${token}::\n` };
}

/**
 * The step: start the run, stream its log, set the outputs, exit as the command did.
 * `io`: { env, fetch, event, write, error, notice, mask, setOutput, saveState, summary, sleep, random, onCancel }.
 */
export async function main(io) {
  const inputs = inputsOf(io.env);
  if (!inputs.run) {
    io.error("`run` is required: the command to run on the Machine");
    return 2;
  }
  const target = targetOf(inputs, io.env, io.event);
  if (!target.repo || !target.branch) {
    io.error(`Say which ${!target.repo ? "repository (`repo`)" : "branch (`branch`)"} the run is for: this event names none`);
    return 2;
  }
  let body;
  try {
    body = bodyOf(inputs, target, io.env);
  } catch (e) {
    io.error(e.message);
    return 2;
  }
  if (inputs.apiKey) io.mask(inputs.apiKey);
  const api = apiOf(inputs, io.fetch);

  let run;
  try {
    const oidc = inputs.apiKey ? null : await oidcToken(io.env, io.fetch);
    if (oidc) io.mask(oidc);
    const started = await api.start(body, oidc);
    run = started.run;
    if (started.token) {
      io.mask(started.token);
      io.saveState("run-token", started.token);
    }
    io.saveState("run-id", run.id);
  } catch (e) {
    io.error(e instanceof ApiError ? `${e.code ? `${e.code}: ` : ""}${e.message}` : e.message);
    return 1;
  }
  io.setOutput("run-id", run.id);
  if (run.deploymentId) io.setOutput("machine-id", run.deploymentId);
  io.notice(`Ensemble run ${run.id} on ${target.branch}${target.ref && target.ref !== target.branch ? ` at ${target.ref}` : ""}${target.sha ? ` (${target.sha.slice(0, 7)})` : ""}`);

  let cancelling = false;
  io.onCancel?.(() => {
    if (cancelling) return;
    cancelling = true;
    io.write("\nCancelling the run on the Machine…\n");
    void api.cancel(run.id).catch(() => undefined);
  });

  const { stop, resume } = stopCommands(io.random());
  let after = 0;
  let misses = 0;
  let atLineStart = true;
  io.write(stop);
  try {
    for (;;) {
      let page;
      try {
        page = await api.log(run.id, after);
        misses = 0;
      } catch (e) {
        if (e instanceof ApiError && e.status < 500) throw e;
        if (++misses > MISSES_MAX) throw e;
        await io.sleep(3_000);
        continue;
      }
      if (page.text) {
        io.write(page.text);
        atLineStart = page.text.endsWith("\n");
      }
      after = page.nextOffset;
      if (page.done || STATUSES_DONE.has(page.status)) break;
      if (!page.text) await io.sleep(1_000);
    }
  } catch (e) {
    io.write(`${atLineStart ? "" : "\n"}${resume}`);
    io.error(`Lost the run's log: ${e instanceof ApiError ? `${e.code ? `${e.code}: ` : ""}${e.message}` : e.message}. It may still be running: run ${run.id}`);
    return 1;
  }
  io.write(`${atLineStart ? "" : "\n"}${resume}`);

  const final = await api.get(run.id);
  io.saveState("done", "true");
  io.setOutput("status", final.status);
  io.setOutput("exit-code", final.exitCode == null ? "" : String(final.exitCode));
  if (final.deploymentId) io.setOutput("machine-id", final.deploymentId);
  io.summary(summaryOf(final));
  const code = exitCodeOf(final);
  if (final.status === "passed") io.notice(`Passed on the Machine${final.ranAt ? ` at ${final.ranAt.slice(0, 7)}` : ""}`);
  else io.error(`${statusWords(final)}${final.reason ? `: ${final.reason}` : ""}`);
  return code;
}

function statusWords(run) {
  switch (run.status) {
    case "failed":
      return `Failed on the Machine (exit ${run.exitCode ?? "?"})`;
    case "timed_out":
      return "Timed out on the Machine";
    case "superseded":
      return "Superseded: the branch moved on past this commit";
    case "cancelled":
      return "Cancelled";
    case "interrupted":
      return "Interrupted: the Machine stopped answering";
    case "could_not_run":
      return "Couldn't run";
    default:
      return `Ended ${run.status}`;
  }
}

const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");

export function summaryOf(run) {
  return [
    "### Ensemble run",
    "",
    "| | |",
    "|---|---|",
    `| Status | ${cell(run.status)}${run.exitCode != null ? ` (exit ${run.exitCode})` : ""} |`,
    `| Branch | \`${cell(run.branch)}\`${run.ref && run.ref !== run.branch ? ` at \`${cell(run.ref)}\`` : ""} |`,
    ...(run.ranAt ? [`| Commit | \`${cell(run.ranAt.slice(0, 12))}\` |`] : []),
    `| Command | \`${cell(run.command).slice(0, 200)}\` |`,
    ...(run.deploymentId ? [`| Machine | \`${cell(run.deploymentId)}\` |`] : []),
    ...(run.reason ? [`| Why | ${cell(run.reason)} |`] : []),
    `| Run | \`${cell(run.id)}\` |`,
    "",
  ].join("\n");
}

/** The post step: cancel a run the main step left running (the job was cancelled or timed out). */
export async function post(io) {
  const id = io.state("run-id");
  if (!id || io.state("done") === "true") return 0;
  const inputs = inputsOf(io.env);
  const api = apiOf(inputs, io.fetch);
  const token = io.state("run-token");
  if (token) {
    io.mask(token);
    api.useToken?.(token);
  }
  try {
    const run = await api.cancel(id);
    io.write(`Cancelled Ensemble run ${id} (${run.status})\n`);
  } catch (e) {
    io.write(`Couldn't cancel Ensemble run ${id}: ${e.message}\n`);
  }
  return 0;
}
