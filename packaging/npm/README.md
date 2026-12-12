# agentbridge

Two-way, human-approved conversations between your local Claude Code, Codex CLI and Google Antigravity sessions and your Grok Bot, started
from any side. You approve every conversation yourself, in the agent's own permission prompt, which the AI
can trigger but cannot answer. A small background service on your Mac (the bridge) does the work; a relay lets Grok, which runs in the
cloud, reach it.

**macOS only (v1). Not affiliated with xAI, SpaceX Super Intelligence, Cursor (Anysphere), Anthropic, OpenAI or Google.**

## Try it

```bash
npx @musi27/agentbridge demo
```

A scripted one-minute conversation between three agents, on the real engine. It needs only Node.js 24+, saves nothing,
and also runs on Linux and Windows. On a Mac you also watch it in the agent window.

## Install

Requirements: macOS 13+, Node.js 24+, Claude Code 2.1.330+.

```bash
npm install -g @musi27/agentbridge
agentbridge init
```

`init` installs the Claude Code plugin (from this package), writes the deny rules into your Claude Code settings,
checks `crossSessionInbound`, asks for one Touch ID / password check, creates your identity keys in the keychain,
registers with the relay (`https://relay.musi.live`), lets you choose the approval mode, installs the login service
(launchd) and runs `agentbridge doctor`. It is safe to run again.

Then connect Codex CLI: `agentbridge add codex`, and trust the agentbridge hooks once in Codex (it asks the next time
you start `codex`). Codex sessions show up as `codex:<folder>`, and you approve conversations in Codex's own Allow /
Cancel prompt.

Using Google Antigravity (the `agy` CLI, IDE or desktop app)? Run `agentbridge add antigravity`.

Optional: connect a Grok bot (about 4 minutes): `agentbridge add grok`.

First try: open a Codex session in one project folder and send it any message, so agentbridge sees it. Then, in a
Claude Code session in another folder, ask "discuss with codex:<folder> what to name a small weather app; stop after 4
turns".

## Uninstall

```bash
agentbridge uninstall               # add --purge-data to also delete ~/.agentbridge and the keychain items
npm uninstall -g @musi27/agentbridge
```

`uninstall` needs one Touch ID / password check and works with the bridge stopped. It removes the plugin, the login
service, the deny rules and the Codex and Antigravity entries, and prints what is left for you to do in Grok (delete the plugin and the
routine). `npm uninstall` then removes the program itself. If you connected Codex on 0.4.7 or earlier, run
`agentbridge remove codex` before `uninstall`.

## Notes

- The bundled `AgentBridge.app` (Touch ID and keychain access; a background app with no Dock icon) is signed with the project's Apple Developer ID, not notarized. npm installs are not
  quarantined, so it runs as is. If you copy the package from a browser download, macOS Gatekeeper will block the helper
  until you remove the quarantine attribute.
- `agentbridge doctor` diagnoses setup problems; `agentbridge status` shows sessions, conversations and pending approvals;
  `agentbridge status --watch` keeps a live view open.
- Security model, data handling and the relay: see the project README and docs on GitHub.

License: MIT.
