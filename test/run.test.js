import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { bodyOf, exitCodeOf, inputsOf, main, post, summaryOf, targetOf } from "../src/run.js";

const SHA_HEAD = "a".repeat(40);
const SHA_MERGE = "b".repeat(40);
const SHA_PUSH = "c".repeat(40);
const RUN = "44444444-4444-4444-8444-444444444444";

const GH = {
  GITHUB_REPOSITORY: "acme/app",
  GITHUB_WORKFLOW: "CI",
  GITHUB_JOB: "test",
  GITHUB_RUN_ID: "9001",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_SERVER_URL: "https://github.com",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/req?x=1",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-token",
};
const PR = { action: "synchronize", pull_request: { head: { ref: "feature/x", sha: SHA_HEAD }, base: { ref: "main" }, merged: false, merge_commit_sha: null } };

describe("what the run is for", () => {
  it("a pull request: its head branch at its head commit, not the merge commit", () => {
    const t = targetOf(inputsOf({}), { ...GH, GITHUB_REF_NAME: "12/merge", GITHUB_SHA: SHA_MERGE }, PR);
    assert.deepEqual(t, { repo: "acme/app", branch: "feature/x", ref: undefined, sha: SHA_HEAD });
  });

  it("a merged pull request: its branch's Machine, moved to the base at the merge commit", () => {
    const ev = { action: "closed", pull_request: { ...PR.pull_request, merged: true, merge_commit_sha: SHA_MERGE } };
    assert.deepEqual(targetOf(inputsOf({}), GH, ev), { repo: "acme/app", branch: "feature/x", ref: "main", sha: SHA_MERGE });
  });

  it("a push: the branch at the pushed commit; a tag names no branch", () => {
    assert.deepEqual(targetOf(inputsOf({}), { ...GH, GITHUB_REF_TYPE: "branch", GITHUB_REF_NAME: "main", GITHUB_SHA: SHA_PUSH }, {}), { repo: "acme/app", branch: "main", ref: undefined, sha: SHA_PUSH });
    assert.equal(targetOf(inputsOf({}), { ...GH, GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v1" }, {}).branch, undefined);
  });

  it("a branch or ref the inputs name: the ref's head, not the event's commit", () => {
    const t = targetOf(inputsOf({ INPUT_BRANCH: "release", INPUT_REF: "main" }), { ...GH, GITHUB_SHA: SHA_PUSH }, PR);
    assert.deepEqual(t, { repo: "acme/app", branch: "release", ref: "main", sha: undefined });
  });

  it("the body: inputs, the job, checked numbers", () => {
    const inputs = inputsOf({ INPUT_RUN: " pnpm test ", "INPUT_TIMEOUT-MINUTES": "20", INPUT_DELETE: "true", INPUT_ENVIRONMENT: "web" });
    const b = bodyOf(inputs, { repo: "acme/app", branch: "x", sha: SHA_HEAD }, GH);
    assert.deepEqual(b, {
      repo: "acme/app",
      branch: "x",
      sha: SHA_HEAD,
      environment: "web",
      timeoutMinutes: 20,
      delete: true,
      job: { provider: "github", workflow: "CI", job: "test", runId: "9001", url: "https://github.com/acme/app/actions/runs/9001", runAttempt: "1" },
      command: "pnpm test",
    });
    assert.throws(() => bodyOf(inputsOf({ "INPUT_TIMEOUT-MINUTES": "1.5" }), { repo: "r", branch: "b" }, GH), /timeout-minutes/);
    assert.throws(() => bodyOf(inputsOf({ INPUT_DELETE: "yes" }), { repo: "r", branch: "b" }, GH), /delete/);
    assert.equal(bodyOf(inputsOf({ INPUT_DELETE: "false" }), { repo: "r", branch: "b" }, GH).delete, undefined);
  });

  it("exit codes", () => {
    assert.equal(exitCodeOf({ status: "passed", exitCode: 0 }), 0);
    assert.equal(exitCodeOf({ status: "failed", exitCode: 3 }), 3);
    for (const status of ["failed", "superseded", "cancelled", "timed_out", "interrupted", "could_not_run"]) assert.equal(exitCodeOf({ status, exitCode: null }), 1);
  });

  it("the summary escapes table cells", () => {
    const md = summaryOf({ id: RUN, status: "failed", exitCode: 1, branch: "x", ref: "x", command: "a | b\nc", deploymentId: null, reason: null, ranAt: null });
    assert.match(md, /`a \\\| b c`/);
  });
});

/** A fake API and runner. `pages`: the log's pages in order. */
function rig({ env = {}, event = PR, pages, final = { status: "passed", exitCode: 0 }, startError, logErrors = 0 } = {}) {
  const calls = [];
  const out = { written: "", errors: [], notices: [], masks: [], outputs: {}, state: {}, summary: "", cancel: null };
  let logCalls = 0;
  const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body), json: async () => body });
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? "GET", headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined });
    if (url.startsWith("https://token.example/")) return reply(200, { value: "oidc-jwt" });
    const path = url.replace("https://api.test", "");
    if (init.method === "POST" && /\/runs$/.test(path)) {
      if (startError) return reply(startError.status, { error: startError });
      const run = { id: RUN, deploymentId: "m1", status: "queued" };
      return reply(200, path.includes("/github/") ? { run, token: "run-token-xyz" } : run);
    }
    if (path.includes("/log?after=")) {
      if (logCalls < logErrors) return (logCalls++, reply(502, { error: "bad gateway" }));
      const p = pages[Math.min(logCalls++ - logErrors, pages.length - 1)];
      return reply(200, p);
    }
    if (path.endsWith("/cancel")) return reply(200, { id: RUN, status: "cancelled" });
    return reply(200, { id: RUN, deploymentId: "m1", branch: "feature/x", ref: "feature/x", command: "pnpm test", reason: null, ranAt: SHA_HEAD, ...final });
  };
  const io = {
    env: { ...GH, INPUT_RUN: "pnpm test", "INPUT_API-URL": "https://api.test/", ...env },
    fetch,
    event,
    write: (t) => void (out.written += t),
    error: (m) => void out.errors.push(m),
    notice: (m) => void out.notices.push(m),
    mask: (v) => void out.masks.push(v),
    setOutput: (k, v) => void (out.outputs[k] = v),
    saveState: (k, v) => void (out.state[k] = v),
    state: (k) => out.state[k],
    summary: (md) => void (out.summary += md),
    sleep: async () => {},
    random: () => "R4ND",
    onCancel: (fn) => void (out.cancel = fn),
  };
  return { io, calls, out };
}

const page = (offset, text, done = false, status = done ? "passed" : "running") => ({ offset, text, nextOffset: offset + text.length, done, status, exitCode: null });

describe("main, signed in as the job", () => {
  it("signs in with GitHub's token, streams the log with workflow commands off, sets the outputs, passes", async () => {
    const { io, calls, out } = rig({ pages: [page(0, "line 1\n::set-env name=X::y\n"), page(27, ""), page(27, "ok", true)] });
    assert.equal(await main(io), 0);
    const tok = calls[0];
    assert.equal(tok.url, "https://token.example/req?x=1&audience=ensemble");
    assert.equal(tok.headers.Authorization, "bearer req-token");
    const start = calls[1];
    assert.equal(start.url, "https://api.test/api/ci/github/runs");
    assert.equal(start.headers.Authorization, "Bearer oidc-jwt");
    assert.equal(start.body.branch, "feature/x");
    assert.equal(start.body.sha, SHA_HEAD);
    const reads = calls.slice(2);
    assert.ok(reads.every((c) => c.headers["X-Ensemble-Run-Token"] === "run-token-xyz" && !c.headers.Authorization));
    assert.deepEqual(reads.map((c) => c.url.replace("https://api.test", "")).slice(0, 3), [`/api/ci/github/runs/${RUN}/log?after=0`, `/api/ci/github/runs/${RUN}/log?after=27`, `/api/ci/github/runs/${RUN}/log?after=27`]);
    assert.equal(out.written, "::stop-commands::R4ND\nline 1\n::set-env name=X::y\nok\n::R4ND::\n");
    assert.deepEqual(out.masks, ["oidc-jwt", "run-token-xyz"]);
    assert.deepEqual(out.outputs, { "run-id": RUN, "machine-id": "m1", status: "passed", "exit-code": "0" });
    assert.equal(out.state.done, "true");
    assert.match(out.summary, /\| Status \| passed \(exit 0\) \|/);
    assert.deepEqual(out.errors, []);
  });

  it("a failed command fails the step with its exit code and why", async () => {
    const { io, out } = rig({ pages: [page(0, "boom\n", true, "failed")], final: { status: "failed", exitCode: 7 } });
    assert.equal(await main(io), 7);
    assert.match(out.errors[0], /Failed on the Machine \(exit 7\)/);
  });

  it("no id-token permission: says what to add, calls nothing", async () => {
    const { io, calls, out } = rig({ env: { ACTIONS_ID_TOKEN_REQUEST_URL: "" } });
    assert.equal(await main(io), 1);
    assert.match(out.errors[0], /id-token: write/);
    assert.equal(calls.length, 0);
  });

  it("the API's refusal, with its code", async () => {
    const { io, out } = rig({ startError: { status: 403, code: "ci/github-not-connected", message: "Ensemble's GitHub App isn't installed on acme/app" } });
    assert.equal(await main(io), 1);
    assert.equal(out.errors[0], "ci/github-not-connected: Ensemble's GitHub App isn't installed on acme/app");
  });

  it("rides out the API not answering for a while", async () => {
    const { io } = rig({ pages: [page(0, "ok\n", true)], logErrors: 5 });
    assert.equal(await main(io), 0);
  });

  it("cancelling the job cancels the run", async () => {
    const { io, calls, out } = rig({ pages: [page(0, "x\n"), page(2, "", true, "cancelled")], final: { status: "cancelled", exitCode: null } });
    const p = main(io);
    await new Promise((r) => setImmediate(r));
    out.cancel?.();
    assert.equal(await p, 1);
    assert.ok(calls.some((c) => c.url.endsWith(`/api/ci/github/runs/${RUN}/cancel`) && c.method === "POST"));
  });

  it("needs `run`, and a branch", async () => {
    assert.equal(await main(rig({ env: { INPUT_RUN: "" } }).io), 2);
    const { io, out } = rig({ event: {}, env: { GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v1" } });
    assert.equal(await main(io), 2);
    assert.match(out.errors[0], /branch/);
  });
});

describe("main, with a project key", () => {
  it("uses the key on the key's routes and masks it", async () => {
    const { io, calls, out } = rig({ env: { "INPUT_API-KEY": "ens_key", ACTIONS_ID_TOKEN_REQUEST_URL: "" }, pages: [page(0, "ok\n", true)] });
    assert.equal(await main(io), 0);
    assert.equal(calls[0].url, "https://api.test/api/ci/runs");
    assert.ok(calls.every((c) => c.headers.Authorization === "Bearer ens_key"));
    assert.deepEqual(out.masks, ["ens_key"]);
  });
});

describe("post", () => {
  it("cancels a run the main step left running, with the run token", async () => {
    const { io, calls, out } = rig();
    out.state["run-id"] = RUN;
    out.state["run-token"] = "run-token-xyz";
    await post(io);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `https://api.test/api/ci/github/runs/${RUN}/cancel`);
    assert.equal(calls[0].headers["X-Ensemble-Run-Token"], "run-token-xyz");
  });

  it("does nothing once the run ended, or when none started", async () => {
    const a = rig();
    a.out.state["run-id"] = RUN;
    a.out.state.done = "true";
    await post(a.io);
    const b = rig();
    await post(b.io);
    assert.equal(a.calls.length + b.calls.length, 0);
  });
});
