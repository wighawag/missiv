# missiv

Start from `CONTEXT.md` (the domain's terms), `docs/architecture.md` and the ADRs in `docs/adr/`. Work items follow the `work/` protocol (`work/protocol/WORK-CONTRACT.md`); the verify gate is `dorfl.json`'s `verify`: `pnpm check:packaging && pnpm format:check && pnpm build && pnpm test`, on every package and platform (the Bun platform's tests are skipped, with a warning, where `bun` is not installed).

## Shipping

1. **Changeset.** Every change to a published package carries one (`pnpm changeset`): `@missiv/common`, `@missiv/server`, `@missiv/client`, `@missiv/bun`, `missiv`. `@missiv/cf-worker` is private and never versioned.
2. **Gate and review.** The verify gate green in the work branch's worktree, and the diff reviewed.
3. **Commit and push.** Fast-forward `main` to the work branch (no merge commit) and push `origin main`; CI (`test`) runs on it.
4. **Release.** The `release` workflow opens or updates the "Version Packages" PR from the pending changesets. Merge it (`gh pr merge <n> --merge`): the workflow runs the gate again and publishes through npm Trusted Publishing, with provenance (`PUBLISHING.md`). The run log's `packages published successfully` is the proof; `npm view <package> version` can lag a minute behind it.
5. **Deploy.** Only when the change reaches what the Cloudflare deployment runs (`packages/server`, `packages/common`, `platforms/cf-worker`), and only after asking the human: `pnpm migrate:remote` when there is a new D1 migration, then `pnpm run deploy` in `platforms/cf-worker` (`platforms/cf-worker/README.md`). A Durable Object class deletion needs its own second deploy (ADR-0009, Consequences).
6. **Consumers.** Bump a consumer when it uses the surface that changed or should have the fix. A caret range on a 0.x version stops below the next minor (`^0.11.0` never reaches `0.12.0`), so a minor release always needs that bump. Each bump ships by the consumer's own Shipping rules.
   - **jolly-roger** (`with/messaging` variant, `web/package.json`): `@missiv/client` and `@missiv/common` in its web app, `missiv` as its local server. Its descendants in the template tree (those whose `stem` remote leads back to it, such as `conquest-spike-4`) get the bump through offshoot-fanout's cascade, not one by one.
   - **conquest-bootstrap-spikes** (`spikes/3-messages/package.json`): `@missiv/client`, `@missiv/common`, `@missiv/server` and `missiv`, for conquest's messaging spike.
