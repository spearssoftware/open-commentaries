## Driver's notes

Observations from the runs, for the go/no-go. `just report` copies this file into the report as is.

- **GPT is weak on two error types.** On the planted-error test it caught fewer than half of the
  removed conditionals and flipped negation scopes. A GPT pass is weaker evidence for those than for
  the rest.
- **At least one GPT flag looks like a false alarm by its own wording.** On John 5:10–16 GPT wrote
  that the modern text "faithfully preserves the original here" and blamed the idea ledger. The
  modernizer kept the text, and GPT will be asked again.
- **Two sections are withheld for real ambiguity,** in the John 3 outline and John 19:1–18. Any modern
  wording would have to choose a reading, which the fidelity rules forbid.
- **Two of our own glossary entries caused about a quarter of GPT's flags.** 12 of the 51 first-pass
  flags, in 11 of the 30 flagged sections, object to a replacement that `glossary/drift.json` itself
  offers: "desires" or "feelings" for "affections" (9 flags), and "is right for" for "behoves" (3 flags).
  Six sections had no other flag, so without these the rate would have been 17.5% (24 of 137) at best,
  still over the bar. Both entries are worth fixing before the next book. Changing them now would send
  every John section, including those GPT has passed, back through the loop.
- **The "affections" entry is also too broad.** It matches the singular "affection", which raised
  false warnings in John 17:11–16 and 18:1–12 and misled the modernizer once in 20:11–18.
- **The checker sometimes catches the right idea under the wrong label.** Both of its held-out misses
  were like this: a dropped idea in John 16:7–15 and a removed conditional in John 5:10–16. They count
  as misses.
- **Locked quotations read stiffly.** Henry's Scripture quotations are kept word for word, so King
  James phrases sit next to modern prose. The checker noted this in many sections as a `voice` note,
  which does not block.
- **Source typos.** The modernizer rendered several obvious slips in the source as the intended word
  and recorded each in the section's rounds: "mediate" (18:1–12), "it glory" and "preserve" (18:33–40),
  "they Christ must rise" (20:1–10), "preserving prayer" (21:15–19), "our of" (10:39–42), "the troubled
  of" (12:27–33), "such a suffer" (9:35–38), and "Christ give sight" (John 9 outline). They are not yet
  in `ERRATA.md`. The original text is unchanged.
