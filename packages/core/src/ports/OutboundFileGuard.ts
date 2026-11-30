/**
 * The check every file passes before it leaves core for a channel (F06, #45). A tool result's
 * `files` is outside input — a plugin, an MCP server or a tool Shitsuji wrote itself names the path —
 * so delivery never trusts it: only a file inside the workspace or the handoff folder may be
 * attached to a reply, and anything else is dropped and logged.
 */
export interface OutboundFileGuard {
  /**
   * Returns the path to read the file from, once it is known to be inside an allowed root (its real
   * path, after symlinks); throws `OutboundFileRefused` naming the path and why it may not leave core.
   */
  confine(path: string): Promise<string>;
}
