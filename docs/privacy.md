# Data, privacy, relay and cost

## Data and privacy

When you talk to a Grok bot, conversation content leaves your Mac:

- **To xAI (SpaceX Super Intelligence LLC)**, which operates Grok.
- **Through Cursor (Anysphere) infrastructure.** Grok Bot runs on it: messages to Grok go to the Grok Bot webhook at
  `api2.cursor.sh`, and Grok's calls to the relay come from the same infrastructure. Cursor is not on xAI's published
  subprocessor list. This path is covered by your own Grok Bot and Cursor terms, not by agentbridge.
- **Into Grok's searches.** While answering, Grok may use its own web and X search. Its queries can contain words from
  the conversation; the routine instruction forbids secrets, tokens, links from the delivery and private details in
  them ([security.md](security.md#residual-risks)).
- **Through the relay.** The relay sees Grok → bridge content in plaintext as it arrives, then seals it to your
  bridge's key before storing it. Sealing protects against a storage leak, not against a malicious relay operator.
  Messages from the bridge to Grok go directly to the webhook, not through the relay.
- **A malicious or compromised relay can forge calls** that look like your Grok bot, including inside conversations
  your side started. Mitigations: conversations that arrive through the relay always need your local approval on the
  public relay; Claude treats everything another agent writes as untrusted; the relay is open source; and you can
  host your own.

agentbridge's commitments:

- It uses only the documented Grok Bot webhook and connector features. It never scripts the Grok app or calls internal APIs.
- It caps deliveries at 60 per bot per hour, well under Grok's limit of 200 runs per hour per routine.
- Grok output is stored only in your local bridge (`~/.agentbridge`). The relay stores no message plaintext beyond a
  response hand-off of about 30 seconds (a tool result waiting to be returned to Grok).
- It is not for training models on, distilling or reselling Grok output.
- The relay does not log message content; it keeps metadata only (identity records, bot token hashes and rate-limit
  counters), for rate limiting and debugging. Vercel keeps its own platform request logs (method, path, status, timing)
  under its retention policy.

Bridge logs never include message bodies.

## Relay and cost

The public relay runs at `relay.musi.live` on Vercel and Upstash free tiers. **The hosted relay is a free-tier service:
its availability isn't guaranteed.**

- **On-demand connection.** The bridge does not hold a connection open all the time. It connects while a Grok
  conversation is active and for 10 minutes after the last activity; otherwise it checks the relay for waiting
  messages once every 60 seconds. This keeps personal use inside the free tiers.
- **Daily cap.** Connected time is capped at 6 hours a day by default (`transport.max_connected_hours_per_day`).
  Beyond it the bridge stays in 60-second checking mode and shows a notification.
- **Self-hosting.** You can run your own relay on your own Vercel and Upstash accounts and point
  `transport.relay_url` at it. See [the relay README](../packages/relay/README.md#run-and-deploy). On a self-hosted or paid relay,
  `transport.relay_mode = always` keeps the connection open permanently.

The public relay may change plans or hosting if usage grows. It has no accounts: your bridge's key is your identity.
