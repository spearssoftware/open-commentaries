# open-commentaries

Open, faithful modern-English versions of public-domain Bible commentaries, published with the
originals as a CC0 dataset. The pilot modernizes Matthew Henry's Concise Commentary on the Gospel
of John.

## Status

The Gospel of John has been through the pipeline. Nothing is published yet: some sections still wait
for their GPT check, and the go/no-go decision comes after that. The
[pilot report](docs/pilot-report.md) has the current numbers, including how many sections GPT has
verified, and [dated views](docs/dated-views.md) lists the passages that may read as harsh today. See
[the spec](docs/specs/modernization.md) for the full plan.

## AI-modernized text

The modern text in this dataset is produced by AI models. Claude agents modernize each
section idea for idea and an independent Claude checker compares it with the original until they
agree. GPT, a different model family, then verifies every section. Only sections that both Claude
and GPT pass ship modern text; every other section ships with the original only.

The Claude checker shares training and blind spots with the Claude modernizer, so on its own its
agreement proves less than it sounds. That is why GPT's check is required before anything ships.
No person reviews every section; readers who spot a problem are the human check.

Every modernized section carries `ai_modernized: true`. The original text always ships alongside
it. The originals come from the sources listed in [SOURCES.md](SOURCES.md), are kept in each section's
file under `data/`, and ship in every release.

## Licenses

- Code: [MIT](LICENSE).
- Modernized text and verification data: [CC0 1.0](LICENSE-DATA).
- Original commentary, KJV, and BSB text: public domain. See [SOURCES.md](SOURCES.md).

## Development

Requires [Bun](https://bun.com) and [just](https://just.systems).

```sh
just setup   # install dependencies
just check   # lint, type-check, and test (the CI gate)
just report  # regenerate the pilot report and dated views
just build   # write dist/: SQLite and JSON
```
