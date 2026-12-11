# Releasing agentbridge

agentbridge ships to npm as one package, `@musi27/agentbridge`, built from [`packaging/npm`](../packaging/npm).
CI builds and verifies the tarball and drafts a GitHub release. **CI never publishes to npm.** The owner does.

## Cut a release

1. Re-sign the helper if its sources changed (see below).
2. Bump the version in all places. `npm run check` fails if they disagree:
   - `version` in `packaging/npm/package.json`
   - `BRIDGE_VERSION` in `packages/bridge/src/version.ts`
   - `PLUGIN_VERSION` in `adapters/claude-code/src/version.ts` and `version` in
     `adapters/claude-code/plugin/.claude-plugin/plugin.json`, then run
     `npm run build:plugin -w @agentbridge/adapter-claude-code`
   - the README status line (`Status: vX.Y.Z`)
3. Write `docs/release-notes/vX.Y.Z.md` for users ([format](release-notes/README.md)). It becomes the release body.
4. Check locally: `npm ci`, `npm run check`, `npm run pack:release`. The last one checks the signed helper, builds
   the package, packs it into `packaging/npm/out/` and runs `packaging/npm/scripts/verify.ts` on the tarball.
5. Tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`. The [release workflow](../.github/workflows/release.yml)
   stops at once if the notes file is missing or empty. Then it runs `npm ci`, `npm run check`,
   `npm run check:signed-helper -w @agentbridge/presence` and `npm run pack:release`, checks the tag matches the
   package version, and creates a **draft** release with `musi27-agentbridge-X.Y.Z.tgz` attached.
6. Download the tarball from the draft. Optionally verify it again:
   `node packaging/npm/scripts/verify.ts musi27-agentbridge-X.Y.Z.tgz`.

## Re-signing the helper

Re-sign when a helper source in `packages/presence/native/` changed since the last signing (the list is
`SOURCE_FILES` in `packages/presence/scripts/signed-helper.ts`), or the certificate was revoked or replaced.
Otherwise `npm run pack:release` and the release workflow refuse to pack: "re-sign on your Mac". The steps are in
[release-signing.md](release-signing.md).

## Publish (owner only)

```bash
npm login
npm publish musi27-agentbridge-X.Y.Z.tgz --access public
```

Then publish the GitHub release draft. Its body is already the release notes.
Publish the tarball CI verified, not a fresh `npm publish` from a checkout.
