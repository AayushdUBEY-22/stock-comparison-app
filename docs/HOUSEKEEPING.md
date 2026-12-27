# Housekeeping notes

## /readyz UUID fix (2026-12-28)

The first GitHub Actions run passed `build-test` but failed `docker-smoke`
(curl exit 22). Root cause: `/readyz` probed the store with
`getComparison("__healthcheck__")`, but in PostgreSQL `comparison_items.user_id`
is a `uuid` column, so the query threw, the endpoint returned 503, and
`curl -f` failed. The in-memory store used in local tests accepted the string,
so only the real-Postgres CI smoke test caught it.

Fix: probe with the valid zero UUID `00000000-0000-0000-0000-000000000000`.
Second CI run: build-test and docker-smoke both green.

## Public-repo secret scan (2026-12-28)

After the repository was made public, the full local Git history (all commits,
patch level) was scanned for high-confidence secret patterns (AWS keys, GitHub
tokens, OpenAI-style keys, private keys, Slack/Google tokens) and for
Finnhub/Alpha Vantage key values. No real secrets found. The only credentials
present are disposable CI values in the workflow, test-account passwords in
`apps/api/test`, and documented dev-only defaults in `docker-compose.yml` /
`.env.example`. No `.env` file, database dump, or personal financial data was
ever committed; the file manifest contains only source, config, docs and tests.
