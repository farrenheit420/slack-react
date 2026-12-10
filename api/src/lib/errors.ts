/**
 * Shown to plugin users when the database (Supabase) can't be reached —
 * e.g. the free-tier project is paused or unhealthy. The plugin displays
 * the API's `error` string verbatim, so this is user-facing copy.
 */
export const SERVICE_UNAVAILABLE_MESSAGE =
  "Emoji Stamper's server isn't responding right now. Please try again in a minute.";

/** A database failure that isn't the user's fault. Routes map it to HTTP 503. */
export class ServiceUnavailableError extends Error {
  constructor() {
    super(SERVICE_UNAVAILABLE_MESSAGE);
    this.name = "ServiceUnavailableError";
  }
}

/** Log the raw database error (visible in Vercel logs) and return a user-safe error. */
export function databaseError(context: string, cause: unknown): ServiceUnavailableError {
  console.error(`[db] ${context}:`, cause);
  return new ServiceUnavailableError();
}

/** Status + message for a caught error, for route catch blocks. */
export function describeError(err: unknown): { status: number; message: string } {
  if (err instanceof ServiceUnavailableError) {
    return { status: 503, message: err.message };
  }
  return {
    status: 500,
    message: err instanceof Error ? err.message : String(err),
  };
}
