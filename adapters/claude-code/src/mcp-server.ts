// The plugin's MCP server (§11.2, §11.4): exactly CLAUDE_TOOLS, standing instruction with this process's nonce.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { CLAUDE_TOOLS, CODEX_SESSION_TOOL, renderStandingInstruction } from '@agentbridge/protocol';
import type { ToolResult } from '@agentbridge/protocol';
import { codexCaller, codexConfirmDisplay, codexConfirmGuard, codexConfirmTool } from './codex.ts';
import { antigravityCaller } from './antigravity.ts';
import type { ConversationLinks } from './sessions.ts';
import type { Host } from './codex.ts';
import { renderToolResult } from './render.ts';
import { MCP_SERVER_NAME } from './version.ts';

export interface ToolCaller {
  callTool(name: string, args: unknown): Promise<ToolResult>;
  /** Codex: see BridgeClient.useSession. */
  useSession?(id: string, main: boolean): 'same' | 'bound' | 'other';
}

const TOOL_NAMES: ReadonlySet<string> = new Set(CLAUDE_TOOLS.map((t) => t.name));

export function createMcpServer(opts: { nonce: string; version: string; caller: ToolCaller; host?: Host;
  /** Antigravity: links for the conversations after the one `caller` serves (sessions.ts). */
  others?: ConversationLinks }): Server {
  const server = new Server(
    { name: MCP_SERVER_NAME, version: opts.version },
    // No other capabilities: in particular never `claude/channel/permission` (§11.3).
    // Codex doesn't show MCP instructions to the model (§11a); its SessionStart hook injects the Codex wording instead.
    { capabilities: { tools: {} }, instructions: renderStandingInstruction(opts.nonce, opts.host ?? 'claude') },
  );
  // Tool defs are passed through verbatim, including bridge_confirm's `_meta["anthropic/requiresUserInteraction"]`.
  // Under Codex, bridge_confirm also takes the display copies Codex's approval prompt shows (see codexConfirmTool).
  const codex = opts.host === 'codex';
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: CLAUDE_TOOLS.map((t) => (codex && t.name === 'bridge_confirm' ? codexConfirmTool(t) : { ...t })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name } = req.params;
    let args: unknown = req.params.arguments;
    let guard: ToolResult | null = null;
    let intro = '';
    let caller: ToolCaller = opts.caller;
    let nonce = opts.nonce;
    if (codex || opts.host === 'antigravity') {
      // which session calls: Codex's thread id, or Antigravity's conversation id (§11a, §11b). An Antigravity
      // subagent's call is its root conversation's, which may also pick the conversation this server serves.
      const from = codex ? codexCaller(req.params._meta) : antigravityCaller(req.params._meta);
      let use = from ? opts.caller.useSession?.(from.session, codex ? from.main : true) : undefined;
      if (codex && name === CODEX_SESSION_TOOL) return { content: [] };
      if (use === 'other' && from && opts.others) {
        // another conversation of the same `agy --hub` (desktop app, IDE): it gets a link of its own
        const routed = opts.others.get(from.session);
        if (routed) { caller = routed.link; nonce = routed.nonce; use = routed.fresh ? 'bound' : 'same'; }
      }
      if (use === 'other') guard = { status: 'failed', reason: 'host_refused', hint: `This agentbridge server belongs to another ${codex ? 'Codex session' : 'Antigravity conversation'}. Ask the user to start a new session.` };
      // the SessionStart hook didn't name the session, so it couldn't give the model the standing instruction either
      if (use === 'bound') intro = `${renderStandingInstruction(nonce, codex ? 'codex' : 'antigravity')}\n\n`;
    }
    if (codex && !guard && name === 'bridge_confirm') {
      guard = codexConfirmGuard(req.params._meta, (args as Record<string, unknown> | undefined)?.['approval_id']);
      if (!guard) {
        const shown = codexConfirmDisplay(args);
        if ('refused' in shown) guard = shown.refused; else args = shown.args;
      }
    }
    const result: ToolResult = guard ?? (TOOL_NAMES.has(name)
      ? await caller.callTool(name, args ?? {})
      : { status: 'failed', reason: 'invalid_message', hint: `Unknown tool ${name}.` });
    const { text, isError } = renderToolResult(result, nonce, opts.host);
    return { content: [{ type: 'text', text: intro + text }], isError };
  });
  return server;
}
