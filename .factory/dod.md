# Definition of Done: software-factory

An Increment of the software factory is done when every line below holds. The factory adds its own line on top: every scenario passes on main.

- [ ] Typecheck, unit tests and scenarios pass, and the AppHost compiles and lints. `run: npm run typecheck && npm test && npm run bdd -- --tags "not @local"` `ci: ci`
- [ ] Prose rules hold in every Markdown and HTML file. `run: node scripts/prose-lint.mjs $(git ls-files '*.md' '*.html')`
- [ ] The spec and the Phase 0 plan describe any behaviour this change adds or alters, in the same PR.
- [ ] The diff holds no real credential: any secret, token or connection string in it is a test placeholder.

No line asks the PR body to name its plan task or spec section. `dor.md` already requires that of every item before the factory takes it, and the PR links its item with `Refs #n`. The cell checks these lines in a container without `gh`, mostly before the PR opens, so such a line was usually left for the person who merges, and the factory then waited for a person to tick it before it merged.

The AppHost half of the first line runs only in the `ci` check, which stands in for the line once it reports. Its types come from `aspire restore`, which fetches the AppHost's integrations from NuGet, and a cell's egress allowlist doesn't reach NuGet.

The first line can only pass once PBI 1 has added the `typecheck`, `test` and `bdd` scripts. PBI 1's own Increment is done when those scripts exist and pass.
