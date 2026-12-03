export interface GuardedRequestInit {
  readonly method?: 'GET' | 'POST';
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

/**
 * Sole permitted network entry point in the client application.
 * Full classifier + remoteNeeds allow-list enforcement is implemented in Step 5.
 */
export async function guardedFetch(
  input: string,
  init?: GuardedRequestInit
): Promise<Response> {
  if (!input.startsWith('/api/v1/')) {
    throw new Error(`Payload guard blocked disallowed origin/path: ${input}`);
  }
  return globalThis.fetch(input, init);
}
