// Ensures every handled 5xx from update-expense reaches the edge error alert
// exactly once. Call sites that report a richer cause themselves mark their
// response so the generic fallback skips it.

interface ServerErrorReport {
  functionName: string;
  error: unknown;
  context?: Record<string, unknown>;
  userId?: string | null;
}

interface ServerErrorDescription {
  message: string;
  code: string | null;
}

type Reporter = (input: ServerErrorReport) => Promise<unknown>;

const FUNCTION_NAME = "update-expense";
const reportedResponses = new WeakSet<Response>();
const describedResponses = new WeakMap<Response, ServerErrorDescription>();
const requestUsers = new WeakMap<Request, string>();

/** The authenticated user of a request, counted (hashed) as affected. */
export function recordServerErrorUser(request: Request, userId: string): void {
  requestUsers.set(request, userId);
}

export function recordServerErrorResponse(
  response: Response,
  description: ServerErrorDescription,
): Response {
  describedResponses.set(response, description);
  return response;
}

export function markServerErrorReported(response: Response): Response {
  reportedResponses.add(response);
  return response;
}

export function withServerErrorReporting(
  handler: (request: Request) => Response | Promise<Response>,
  report: Reporter,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const response = await handler(request);
    if (response.status < 500 || reportedResponses.has(response)) {
      return response;
    }
    const description = describedResponses.get(response);
    try {
      await report({
        functionName: FUNCTION_NAME,
        error: new Error(description?.message ?? `HTTP ${response.status}`),
        context: {
          phase: "handled_server_error",
          status: response.status,
          code: description?.code ?? null,
        },
        userId: requestUsers.get(request) ?? null,
      });
    } catch (reportError) {
      console.warn("[update-expense] server error report failed", reportError);
    }
    return response;
  };
}
