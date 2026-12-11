# Release signing for `AgentBridge.app` (the helper)

Releases ship `AgentBridge.app` (`live.musi.agentbridge`), the Touch ID and keychain helper, signed with the
project's **Developer ID Application** certificate (Team ID `67B9AY2VHJ`). Dev builds in `packages/presence/bin/`
stay ad hoc. For the release steps, see [releasing.md](releasing.md#re-signing-the-helper).

## How it is signed

- The certificate and key stay in the owner's login keychain. They never go to CI or into git.
- The signed bundle is committed at `packages/presence/signed/AgentBridge.app`, with `signed/manifest.json`
  (SHA-256 of each helper source, cdhash per architecture, Team ID, identifier, `swiftc` version, signing time).
  `.gitattributes` marks it `binary`.
- Release CI copies it as is into the package's `bin/`. It never signs.
- The signature uses the hardened runtime and a secure timestamp. No entitlements. The helper is not notarised:
  `npm install` sets no quarantine attribute.

## Re-sign

On the owner's Mac, with the certificate in the login keychain:

```bash
npm run sign:helper -w @agentbridge/presence
git add packages/presence/signed
```

The script ([`sign-helper.ts`](../packages/presence/scripts/sign-helper.ts)) finds the identity of team
`67B9AY2VHJ`, builds the universal bundle with `native/build.sh --out <tmp> --identity <sha1>`, checks the
signature, and replaces `signed/AgentBridge.app` and `signed/manifest.json`. macOS may ask to let `codesign` use
the key. Commit both in the PR that changed the sources, or in the release PR.

If the keychain holds several identities of the team, add `-- --identity <sha1>`.
`security find-identity -v -p codesigning` lists them.

Keep the same team and identifier. Then users' keychain access stays silent after updates.

## Verify

Run `npm run check:signed-helper -w @agentbridge/presence` (no key needed). It and `packaging/npm/scripts/build.ts`
refuse a bundle that fails these checks (`checkSignature` in
[`signed-helper.ts`](../packages/presence/scripts/signed-helper.ts)), or that doesn't match the manifest or the
current sources:

- `codesign --verify --strict` passes, and the signature is not ad hoc;
- `TeamIdentifier=67B9AY2VHJ` and `Identifier=live.musi.agentbridge`;
- hardened runtime flag and a secure timestamp;
- the designated requirement is `anchor apple generic` + that identifier + that team.

`packaging/npm/scripts/verify.ts` runs the same checks on the installed package, and checks the helper is
universal and not quarantined.
