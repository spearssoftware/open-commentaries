# Milestone session (Kevin's laptop)

This is the whole job of the Claude Code session that runs on Kevin's laptop at a milestone. It
runs commands and commits their results. It does not judge fidelity, edit section text, or
change any other file.

## One-time setup (Kevin)

1. Clone the repo and install: `git clone https://github.com/spearssoftware/open-commentaries && cd open-commentaries && just setup`.
2. Sign in to Codex: `codex login`, then `just probe-models` to confirm the isolated call works.
3. Start Remote Control in that folder: `claude remote-control`, and leave it running.

## Each milestone `<n>`

```sh
git checkout main && git pull
git checkout -b milestone/<n>
just gpt-verify <n>
# Final milestone only:
just mutation-test heldout --verifier gpt
just check
git add data milestones mutation-results
git commit -m "Milestone <n>: GPT verification"
git push -u origin milestone/<n>
```

Then open a PR for `milestone/<n>` and stop.

- `just gpt-verify` exits with code 2 when a usage limit stops it. Commit and push what is done,
  wait for the limit to reset, and run it again; it resumes where it stopped.
- Any other failure: commit nothing, and report the error.
