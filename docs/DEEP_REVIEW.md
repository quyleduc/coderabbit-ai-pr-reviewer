# Deep review mode

`review_mode: 'deep'` replaces the hunk-only review with a small agent written in this
repository. It adds no dependency and works with any provider that supports tool
calling over **OpenAI Chat Completions**, **OpenAI Responses** or **Anthropic Messages**.

```yaml
with:
  review_mode: 'deep'
  llm_provider: 'openai-compatible' # or anthropic, openai, openrouter, freemodel, mistral, nvidia, gemini
  llm_base_url: 'https://your-gateway.example.com/v1'
  openai_heavy_model: 'your-model-id' # the only model deep mode uses
  deep_context_tokens: '128000' # context window of that model
```

### A second model as verifier

A model that checks its own findings tends to repeat its own mistakes. Another model can
judge them instead:

```yaml
  deep_verify_provider: 'gemini' # empty: same as llm_provider
  deep_verify_model: 'gemini-3-flash-preview' # empty: the heavy model checks
```

Add that provider's API key to the environment. It receives the findings, the cited code
and the PR text. When it is rate-limited, overloaded or does not finish, the heavy model
judges the findings instead. A missing key stops the run. How much this improves
precision has not been measured yet.

## How it works

1. The repository at the PR head is downloaded once and kept in memory.
2. Before any model call, a text search collects what a reviewer would look up first:
   the whole functions around each change, callers of changed symbols, and definitions
   of what the new code uses. Every agent turn resends the history, so this replaces
   many expensive turns. The model can still ask for more with `find_symbol`,
   `read_file`, `read_base_file`, `grep` and `list_files`, up to 8 turns; code it has
   already seen is not sent again. Files in one PR are reviewed together, up to 120,000
   characters of diff per session (less for a small context window) and 6 sessions.
   Near the context limit the model has to stop reading and submit.
   Static searches add questions the model must answer: failure results that are ignored,
   states and errors handled in one place only, plain objects read with a computed key, and
   functions that delete text by pattern. They are questions, not findings.
3. A second session gets the same code but only asks what happens when devices, files,
   parsers or other systems fail. The shared start of the prompt can be cached. Set
   `deep_passes: '1'` to ask for both in one session, which needs fewer requests
   and suits free tiers with a daily limit.
4. Each finding needs an added line with exact evidence, a trigger, an impact, and
   matching quotes for any other file it cites. Mismatches go back to the model
   twice, then only the bad findings are dropped.
5. When all files are done, a fresh session gets all findings with their cited code and
   tries to disprove each one, up to 6 turns. It also sees the PR title and description, so
   announced behavior is not reported as a defect. It has to trace the trigger first and quote
   real source lines as proof; without them the finding is dropped. Rejected, repeated and low-confidence ones
   are dropped. Minor ones, and ones nothing in the repository can set off, are only
   listed in the summary. Code without a caller cannot be rated high.
   The prompt also lists, from a text search, where each function named in a finding is
   really used, so an invented call can be refuted without another turn. If no model can
   finish this step, the findings are listed in the summary as unverified instead of being
   posted as comments, and the commit is not marked as reviewed.
6. With `deep_suggest_fixes: 'true'` (off by default), a finding may carry a fix for at most 10 added lines, shown as a GitHub suggestion that
   can be committed with one click. It is posted only if it passes static checks (range,
   balanced brackets, no hidden characters) and the second session confirms it. Otherwise
   only the finding is posted. Fixes are not compiled or tested, so read them first.
   In a trial with a free model, some of its approved fixes would have added bugs.
7. Up to 10 new findings are published, even when some files could not be reviewed.
   In that case the job fails and the comment lists the missing files.
8. Earlier deep-review comments are marked outdated, and their threads resolved, when the
   cited line is gone and this run reviewed the file without reporting the same rule in it.
   Threads with a reply are left alone. A token that may not resolve threads only marks them.

`REVIEW.md`, `AGENTS.md` or `CLAUDE.md` (first match, from the base branch) is given to
the reviewer as project guidelines.

## Safety

The agent has no shell, network or write tool. PR code is never executed or written to
disk. Search is literal, so no input can trigger a runaway regular expression. PRs can
still try to mislead the model, so keep the same-repository condition in the workflow.
Logs carry counts only, never source lines or model text.

## Cost

`PLAN=1 node --experimental-strip-types scripts/deep-review-dry-run.mjs owner/repo N`
prints the size of the first requests without calling a model. Each extra turn resends
at least that much, at a lower price where the provider caches prompts.

## Limits

- A defect caused only by deleted lines has no added line to attach to. The model is
  told to describe it in the summary.
- `system_message` and `disable_release_notes` have no effect. With
  `disable_review: true` the normal summary-only path runs instead of the agent.
- `openai_concurrency_limit` applies, with at most 3 sessions at once.
- A defect without a known rule is matched to earlier comments by its line alone, so that
  new wording does not post it again on every push.
- Long number tables (embedded fonts, images) are not sent to the model; the status lists them.
- Files the tools cannot search (binary, over 1 MiB, or `export-ignore`) are named in
  the tool output. Changed text files without a usable diff are listed as not reviewed
  and make the job fail.
- `path_filters` still applies. The defaults exclude YAML, JSON and TOML from review,
  although the agent can read those files.
- Accuracy depends on the model and is only known from a small trial with the free
  Nemotron 3 Ultra (December 2026, two runs each): it found all 4 bugs planted in a small
  change without a false comment, but posted 1 and 2 false comments on a real 14-file
  pull request. Gemini 3 Flash (`gemini-3-flash-preview`) also found all 4 in two
  runs and posted no false comment on the same pull request in its one run. Its free tier
  allowed 20 requests a day, enough for about two reviews. Gemini 3.5 Flash-Lite posted
  none of the 4 bugs.
- One pass instead of two, Nemotron, two runs each on the same 4 bugs: 4 and 4 found with
  6 and 10 requests, against 3 and 4 found with 10 and 14. These bugs are mostly plain
  logic; how much the separate failure pass adds on real code is not known.
