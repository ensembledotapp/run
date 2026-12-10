# Ensemble run

Run a command from a GitHub Actions job on your branch's [Ensemble](https://ensmbl.dev) Machine: a full environment with your services and data, instead of the runner. The log streams into the job, and the step passes or fails with the command.

- **Which Machine:** the open Change's preview on the branch, else a Machine already following the branch, else a new one. Machines stay up between runs, so the next run starts warm.
- **One at a time:** runs on the same Machine queue. Each run starts clean (`git reset --hard && git clean -fd` at the commit), except on a Change's preview, which keeps its work.
- **Up to date:** the Machine moves to the job's commit first. If the branch has already moved past it, the run ends `superseded`.
- **Tidy:** Machines a run started hibernate when idle and are deleted after 7 days untouched (or at once, with `delete: true`).

## Pull requests

```yaml
on: pull_request

jobs:
  test:
    runs-on: ubuntu-latest
    permissions:
      id-token: write   # the job signs in to Ensemble with GitHub's token: no secret to add
      contents: read
    steps:
      - uses: ensembledotapp/run@v1
        with:
          run: pnpm install --frozen-lockfile && pnpm test
```

No checkout is needed: the code is on the Machine.

The job signs in as itself. Ensemble trusts it when its repository has Ensemble's GitHub App installed and an environment in an Ensemble project uses it. A pull request from a fork gets no sign-in token from GitHub, so it can't start a run.

## After a merge

The same Machine can do the finishing steps once the pull request merges. Here it moves to the base branch's merge commit:

```yaml
on:
  pull_request:
    types: [closed]

jobs:
  finish:
    if: github.event.pull_request.merged
    runs-on: ubuntu-latest
    permissions:
      id-token: write
    steps:
      - uses: ensembledotapp/run@v1
        with:
          run: pnpm docs:update
          delete: true   # then the Machine goes
```

## With a project key

Instead of `id-token: write`, pass an Ensemble project key, kept as a secret:

```yaml
      - uses: ensembledotapp/run@v1
        with:
          run: pnpm test
          api-key: ${{ secrets.ENSEMBLE_API_KEY }}
```

## Inputs

| Input | |
|---|---|
| `run` | **Required.** The command, run in the repository's checkout on the Machine. |
| `branch` | Which branch's Machine. Default: the pull request's head branch, or the pushed branch. |
| `ref` | What the Machine moves to first. Default: the branch; for a merged pull request, its base. |
| `sha` | The commit the job is for. Default: the pull request's head commit, or the pushed commit. |
| `change` | Run on this Ensemble Change's preview. |
| `environment` | The environment (id or name), when the project has several using the repository. |
| `project` | The project id, when several projects use the repository. |
| `timeout-minutes` | Stop the command after this many minutes. At most 60. |
| `delete` | `true`: delete the Machine when the run ends. Never a Change's preview. |
| `api-key` | An Ensemble project key, instead of signing in as the job. |
| `repo` | `owner/name`. Only with `api-key`; signed in as the job, it is the job's own. |
| `api-url` | The Ensemble API. |

## Outputs

| Output | |
|---|---|
| `run-id` | The run. |
| `status` | `passed`, `failed`, `superseded`, `cancelled`, `timed_out`, `interrupted` or `could_not_run`. |
| `exit-code` | The command's exit code, when it ran to an end. |
| `machine-id` | The Machine it ran on. |

The step exits with the command's exit code. Cancelling the job cancels the run on the Machine. Workflow commands (`::…::`) in the run's log are printed, not obeyed.
