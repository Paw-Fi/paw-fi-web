// Observes the requests the bot's database client sends while one tool call
// runs, so that a change whose request got no definite answer is reported
// as "outcome unknown" instead of "failed".
//
// A response below 500 is definite: the request was applied or refused. A
// server error, a timeout or a dropped connection on a request that can
// change data is not: the change may or may not have been stored.

export interface WriteTransport {
  /** Pass as the client's `global.fetch`. */
  fetch: typeof fetch;
  /** Call before running a tool call. */
  begin(): void;
  /** True when a data-changing request of this tool call got no definite answer. */
  uncertain(): boolean;
  /** Call when the tool call ended with an exception. */
  threw(): void;
}

export function createWriteTransport(): WriteTransport {
  let unanswered = false;
  let sent = false;
  return {
    async fetch(input, init) {
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const changesData = method !== "GET" && method !== "HEAD";
      if (changesData) sent = true;
      try {
        // Resolved at call time so a replaced global fetch is honoured.
        const response = await globalThis.fetch(input, init);
        if (changesData && response.status >= 500) unanswered = true;
        return response;
      } catch (error) {
        if (changesData) unanswered = true;
        throw error;
      }
    },
    begin() {
      unanswered = false;
      sent = false;
    },
    uncertain: () => unanswered,
    // Code that fails after sending a change may have stored it.
    threw() {
      if (sent) unanswered = true;
    },
  };
}
