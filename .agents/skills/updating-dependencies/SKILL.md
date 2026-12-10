---

name: updating-dependencies
description: Updates pi-hyper-provider's npm dependencies and reviews Pi updates for breakages and for custom code Pi can now replace. Use when updating Pi, Biome, TypeBox, TypeScript, or any other dependency of this package.
---

# Updating dependencies

Prefer updating dependencies before starting feature work. When feature work is already pending, insert the updates below it. Either way, the result is a jj stack with one change per dependency, below any feature work and the version bump:

```
deps: update Pi to 1.9.0
deps: update Biome to 2.6.10
deps: update TypeBox to 1.4.8
prism: some feature
release: bump to 0.5.2
```

Only Pi gets the in-depth review below. Other dependencies get the update, any migration their own tooling provides, then `mise run check` and `mise run test`.

## Choose versions

- `mise exec -- npm outdated` lists what can move. `mise exec -- npm view <pkg> time --json` gives publish dates.
- Update `@earendil-works/pi-ai`, `pi-coding-agent` and `pi-tui` together, to the same version. `pi-agent-core` follows transitively.
- Note each release's age. A release only hours old has had no time for problems to surface, so prefer the one before it and say so, unless the maintainer asked for the latest.

## Record each update

1. Start the first update from trunk with `jj new 'trunk()' -m "deps: update <Name> to <version>"`. If feature work is already pending, insert it before the earliest pending change instead, with `jj new -B <earliest> -m "..."`, so jj rebases the features and the version bump on top. Start each later update after the previous one, with `jj new -A <previous update> -m "..."`.
2. Install with npm's CLI through mise, never by editing `package.json`: `mise exec -- npm install -D <pkg>@<version>`.
3. For Biome, run `mise exec -- npx biome migrate --write` so `biome.json`'s `$schema` follows.
4. Run `mise run check` and `mise run test`.

Inserting updates rewrites every change above them, and jj's `signing.behavior` is `drop` here, so rewritten changes lose their signatures. `jj git push` signs them again, but signing rewrites them too, so a tag placed before signing ends up on a stale commit. Tag the version bump only once its commit is signed, either after the push or after `jj sign`. Git's `tag.gpgsign` signs every annotated tag. `jj signed-tag v<version> -r <change>` opens an editor for the message, so agents run `git tag -s -m v<version> <commit id>` instead; earlier tags use the bare version as their message. A tag that a rewrite left on an old commit must be deleted and re-created.

## Review a Pi update

1. **Snapshot before installing.** Copy the old `docs`, `dist` and `CHANGELOG.md` of each `node_modules/@earendil-works/pi-*` package into a scratch directory. The diff against it is the cheapest way to spot API and semantic changes.
2. **Install, then typecheck and test** to catch hard breaks first.
3. **Read the changelog and docs yourself.** `pi-coding-agent/CHANGELOG.md` covers the whole monorepo; the other packages ship none. Read every section since the old version, then `diff -u` the docs that shape this extension: `extensions.md`, `custom-provider.md`, `models.md`, `providers.md`, `virtual-models.md` and `session-format.md`. Note changed semantics of hooks the extension uses, such as when `after_provider_response` fires, and new APIs.
4. **Send mid-tier subagents through the code**, such as Claude Sonnet or Gemini Hydrogen or GPT Terra/Sol, read-only and in parallel, one per area:
   - provider and models: provider registration and thinking wiring in `src/index.ts`, plus `models.ts`, `thinking-default.ts`, `hyper.ts` and `schema.ts`
   - HTTP and account: `compression.ts`, `http.ts`, `credits.ts`, `notify.ts`, `oauth.ts`, `settings.ts`
   - Prism routes: the route code in `src/index.ts` and its tests

   Give each the current and snapshot Pi paths, the changelog findings for its area, and the known workarounds below. The best finding is custom code Pi now handles, or already did, so they compare against Pi's whole public API rather than only the diff. Ask for a category (breakage, drop-custom-code, simplify, enhancement), our `file:line`, Pi's evidence as `path:line`, the proposed change and a confidence. Any proposal must work without `any`, casts or non-null assertions.

5. **Verify before acting.** Subagents report mistakes as confidently as facts, so check each finding you'd act on against Pi's source.
6. **Place the changes.** Adaptations to the new Pi belong in its `deps:` change. Unrelated cleanups the review turns up get their own changes.
7. **Smoke-test the TUI**, as below.

### Known workarounds to recheck

Each one exists because Pi lacked something. Delete it once Pi provides it.

- `src/oauth.ts` copies Pi's `pollOAuthDeviceCodeFlow`, because pi-ai doesn't export it.
- `src/thinking-default.ts` exists because Pi's `Model` has no default thinking level.
- `src/index.ts` imports `openAICompletionsApi` from `@earendil-works/pi-ai/compat`, because no other path offers it to extensions yet. `createProvider` needs the API object itself so `compressRequests` can wrap it, and the lazy factory loads the Chat Completions code on the first request, keeping startup cheap. pi-ai's root types don't export the lazy factories. Pi's extension loader maps `/compat` onto the host's pi-ai but not `./api/*`, where the factories also live, so an `./api/*` import would load the extension's own copy instead. Upstream labels `/compat` temporary, so check each release that it still exists, and switch once a public path to the lazy factories lands. The loader's mappings are in `pi-coding-agent/dist/core/extensions/loader.js`, and pi-ai's entry points are under `exports` in its `package.json`.
- The Prism route is a custom session entry, because Pi's routed-model display works only for client-side virtual models.

## Smoke-test the TUI

Test against real Hyper. Run Pi from `node_modules` in a detached tmux session, with a scratch agent directory so real config and sessions stay untouched:

```sh
T=<scratch dir>; mkdir -p "$T/agent" "$T/work" "$T/sessions"
PI=$PWD/node_modules/@earendil-works/pi-coding-agent
tmux -L pi-smoke new-session -d -x 110 -y 45 "cd $T/work && PI_CODING_AGENT_DIR=$T/agent \
  node $PI/dist/cli.js -e $PWD/src/index.ts --session-dir $T/sessions \
  --no-context-files --no-skills --no-prompt-templates -nt"
```

`-L pi-smoke` starts a separate tmux server from this shell, so the pane inherits `HYPER_API_KEY`. A session on an already running server would get that server's environment instead. If the key isn't set, the scratch agent directory has no Hyper credentials, so ask the maintainer to run `/login` in the pane.

Drive it with `tmux -L pi-smoke send-keys`, read it with `tmux -L pi-smoke capture-pane -p -S -200`, and finish with `tmux -L pi-smoke kill-server`. A fresh agent directory has no cached catalog, so pick models with `/model`, not `--model`.

| Step                                                                  | Expect                                                                                                                                             |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/model prism`, then Enter in the picker                              | the picker lists `prism`, `prism-core` and `prism-flash`; the footer shows `prism` with no thinking level, and a credit balance such as `◆ 341 HC` |
| a short prompt                                                        | a reply, then `Prism → <routed model>`, with ` (<effort>)` only when the router picked an effort                                                   |
| `/model` to a non-Prism Hyper model with effort levels, then a prompt | the footer shows the model's default effort from the catalog, and no Prism line appears                                                            |
| quit, then relaunch with `-c`                                         | every Prism line renders again from the saved session                                                                                              |

Real traffic carries only the headers Hyper chooses to send. `grep '"hyper-prism-route"' "$T"/sessions/*.jsonl | jq -c .data` shows each saved route, including an effort ID that the display hides. The route tests in `tests/provider.test.ts` cover every header combination.
