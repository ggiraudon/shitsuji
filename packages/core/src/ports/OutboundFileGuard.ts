/**
 * A file that passed the guard, as delivery hands it to a channel (F06, #45): the bytes read from the
 * file after it was opened, so a channel never reads the path again and a swap cannot redirect it.
 */
export interface ConfinedOutboundFile {
  /** The bytes read from the opened file; the only thing delivery sends. */
  readonly bytes: Uint8Array;
}

/**
 * The check every file passes before it leaves core for a channel (F06, #45). A tool result's
 * `files` is outside input — a plugin, an MCP server or a tool Shitsuji wrote itself names the path —
 * so delivery never trusts it: only a file inside the workspace or the handoff folder may be
 * attached to a reply, and anything else is dropped and logged.
 */
export interface OutboundFileGuard {
  /**
   * Opens the file, checks it is a regular file inside an allowed root (its real path, after
   * symlinks), and returns the bytes it read from that open file; throws `OutboundFileRefused`
   * naming the path and why it may not leave core. The path is never read again by the channel, so
   * swapping it after this call cannot redirect the delivery.
   */
  confine(path: string): Promise<ConfinedOutboundFile>;
}
