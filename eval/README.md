# Evals

Two sets, one harness (`scripts/eval-rca.ts`):

| Set | Where | What it's for |
|---|---|---|
| Synthetic | `eval/scenarios.ts` | Fast regression checks of the pipeline; each scenario is a generated git repo with a planted bug. |
| Real | `eval/cases/*.json` | The launch gate. Errors people actually reported on public repos, the code version they ran, and what fixed it. |

```bash
npm run eval -- --dry                      # synthetic, deterministic stages only (free)
npm run eval                               # synthetic, full agent + grading (uses ANTHROPIC_API_KEY)
npm run eval -- --real --dry               # real verified cases, deterministic stages (free)
npm run eval -- --real                     # real verified cases, full agent (the gate)
npm run eval -- --real --candidates        # include unreviewed candidates (indicative only)
npm run eval -- --real --case eslint-eslint-11471
```

Results are appended to `eval/RESULTS.md`.

## What gets scored

| Column | Meaning |
|---|---|
| crash | The crash frame resolved to the file the error really came from. |
| prefetch@1 / @3 | The culprit commit was the top (or in the top 3) deterministic suspects. **Scored on regressions only**: when the bug is older than the deploy range, no ranking of that range can contain it. |
| suspect | The agent's final `suspect_commit_sha` is a culprit, or it named none where that's acceptable (latent bugs). Naming an innocent commit counts as wrong. |
| fix file | The agent's evidence or fix points at a file the real fix changed (real cases only). |
| root cause | Graded by the model against the maintainers' actual fix diff (and the reviewer's root-cause text once written): correct / partial / wrong. |
| useful | Correct root cause **and** no false blame. This is the headline number. |

Gate before a public launch: **useful ≥ 70%** on at least 20 verified real cases, with **no false blame on latent bugs**, and **prefetch@3 ≥ 60%** on the synthetic regressions.

Real regressions are reported as a count ("prefetch@3: N of M real regressions"), not a percentage, and are not part of the gate. Harvesting showed regressions are rare in user-reported crashes (about 1 in 9 candidates across mocha, knex, eslint, mongoose and sequelize), too few for a percentage to mean anything.

## Getting real cases

### 1. Harvest

```bash
export GITHUB_TOKEN=...      # any token; without one GitHub allows 60 requests/hour
npm run harvest -- --repo Automattic/mongoose --package mongoose --limit 50
npm run harvest -- --repo eslint/eslint --extra "label:regression" --limit 50
```

For each closed issue the harvester:

1. Pulls the stack trace out of the issue text and keeps only frames inside the package (`node_modules/<package>/…` → repo path).
2. Finds the fix from the issue timeline: a closing commit, else a merged PR that referenced it, else a commit that referenced it.
3. Picks the code the reporter ran: the release named in the issue, else the newest release before the issue that doesn't contain the fix. The release before that becomes the deploy range.
4. Checks the crash line at that release mentions what the error names (`line_check`).
5. Proposes culprit commits with SZZ: `git blame` on the lines the fix changed, plus the crash line, kept only if they shipped in the reporter's release and predate the issue.
6. Labels the case a **regression** (a culprit shipped in the deploy range) or **latent** (all culprits are older, so "no suspect" is the right answer).

It writes `eval/cases/<owner>-<repo>-<issue>.json` with `status: "candidate"` and never overwrites an existing file.

### 2. Review (about 5 minutes per case)

Open the issue (`issue_url`) and the fix (`expected.fix_url`) side by side with the case file, then:

- [ ] **Stack trace is real and in this package.** The crash frame (`crash.file:line`) is in the repo's own code, not a dependency. If `line_check` is `unverified`, check `crash.text` against the error; if it's clearly a different line, reject.
- [ ] **The fix fixes this error**, not a neighbouring symptom. Tangled fixes (a big refactor that also fixes this) → reject.
- [ ] **Rewrite `expected.root_cause`** as the mechanism in 1–3 sentences, e.g. *"castUpdate passes a pathless `$pull` modifier to schema.path(); its key is undefined, so `path.split` throws."* Remove the `DRAFT` prefix. This is what grading compares against.
- [ ] **Confirm the culprits.** Open each SZZ candidate (`review_notes` lists them). Keep the commit that actually introduced the faulty logic. Remove refactors that only moved code. Leave the list empty if you can't tell.
- [ ] **Regression or latent.** Set `expected.regression` to `true` if a kept culprit is newer than `previous_deploy_sha`, otherwise `false`. Set `accept_no_suspect` to `true` for latent bugs.
- [ ] Set `status` to `"verified"`, or to `"rejected"` with the reason in `review_notes`.

Only `verified` cases count toward the gate.

### Where to look

Repos work when they ship their **source unbundled** in npm, so reporters' stack traces point at real repo files, and when crashes are reported with stack traces:

| Repo | `--package` | Notes |
|---|---|---|
| `Automattic/mongoose` | `mongoose` | Many runtime crashes; mostly latent bugs. |
| `eslint/eslint` | `eslint` | Use `--extra "label:regression"` for regressions. |
| `webpack/webpack` | `webpack` | `lib/` ships as source. Large clone. |
| `knex/knex` | `knex` | Query-builder crashes with traces. |
| `sequelize/sequelize` | `sequelize` | v6 only (`lib/`); v7 is compiled. |
| `hexojs/hexo` | `hexo` | Appears in the CrashJS benchmark. |
| `mochajs/mocha` | `mocha` | `lib/` source. |
| `Unitech/pm2` | `pm2` | Process-manager crashes. |
| `nodejs/undici` | `undici` | Runtime errors with good traces. |
| `socketio/socket.io` | `socket.io` | Older versions only (newer ship compiled `dist/`). |

Packages that ship bundled or compiled output (Next.js, Vite, Prettier, most TypeScript projects) need source maps to map frames and won't harvest well.

Published datasets worth mining for more cases: [BugsJS](https://bugsjs.github.io/) (453 bugs with bug reports and fixes from express, eslint, mongoose, hexo and six others) and [CrashJS](https://arxiv.org/abs/2405.05541) (453 Node.js crashes with stack traces, some from GitHub issues).

## Keep the set honest

- Aim for a mix: roughly half regressions, half latent bugs. Latent cases are what catch false accusations.
- Don't tune prompts against the same cases you report. Keep about a third of verified cases aside (e.g. every third id) and only look at their scores when deciding to ship.
- Real errors from your own apps beat everything here. When Buglens gets a case wrong in production and someone marks it 👎 with the real cause, turn it into a case.
