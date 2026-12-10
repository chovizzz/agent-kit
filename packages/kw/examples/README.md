# examples

`synthetic/` is the frozen synthetic corpus used by the end-to-end tests (CONTRACT section 13.4).
It is not a source tree for real use, and its files are read by `kw init --fixture`.

## Question set

- `synthetic/questions.json` is frozen; its SHA-256 lives in `synthetic/QUESTIONS.sha256`.
  Tests verify the digest first.
- Each question has `expect.kind` of `answer`, `refuse` or `conflict`.
- `fact_key` has the form `<entity_type>/<display key>/<attribute>`, for example `task/Alpha/status`.
  The deterministic answerer matches `k:` plus the normalized display key against the
  `entity.key` of the facts in `facts.json`, using the default scope; with several scopes it
  takes the smallest `fact_id`.
