# open-commentaries

Open, faithful modern-English versions of public-domain Bible commentaries, published with the
originals as a CC0 dataset. The pilot modernizes Matthew Henry's Concise Commentary on the Gospel
of John.

## Status

Stage 0 (preparation) is done: sources, ingest, model runner, and approved glossaries. Stage 1a
retools the pipeline so agents run it end to end. No modernized text exists yet. See
[the spec](docs/specs/modernization.md) for the full plan.

## AI-modernized text

The modern text in this dataset will be produced by AI models. Claude agents modernize each
section idea for idea and an independent Claude checker compares it with the original until they
agree. GPT, a different model family, then verifies every section. Only sections that both Claude
and GPT pass ship modern text; every other section ships with the original only.

The Claude checker shares training and blind spots with the Claude modernizer, so on its own its
agreement proves less than it sounds. That is why GPT's check is required before anything ships.
No person reviews every section; readers who spot a problem are the human check.

Every modernized section carries `ai_modernized: true`. The original text always ships alongside
it.

## Licenses

- Code: [MIT](LICENSE).
- Modernized text and verification data: [CC0 1.0](LICENSE-DATA).
- Original commentary, KJV, and BSB text: public domain. See [SOURCES.md](SOURCES.md).

## Development

Requires [Bun](https://bun.com) and [just](https://just.systems).

```sh
just setup   # install dependencies
just check   # lint, type-check, and test (the CI gate)
```
