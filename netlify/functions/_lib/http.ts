/**
 * JSON helpers matching the frontend's API contract (frontend/src/api.ts):
 * every response — including errors — is JSON with `application/json`, and
 * errors carry a string `detail` the UI surfaces directly.
 */

/** A handled API failure: rendered as `{"detail": message}` with `status`. */
export class ApiFail extends Error {
  readonly status: number;
  readonly headers: Record<string, string>;

  constructor(status: number, detail: string, headers: Record<string, string> = {}) {
    super(detail);
    this.status = status;
    this.headers = headers;
  }
}

export function jsonResponse(
  data: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function failResponse(
  status: number,
  detail: string,
  headers: Record<string, string> = {},
): Response {
  return jsonResponse({ detail }, status, headers);
}

export async function readJsonBody<T>(req: Request): Promise<T> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw new ApiFail(400, "request body must be JSON");
  }
  if (body === null || typeof body !== "object") {
    throw new ApiFail(400, "request body must be a JSON object");
  }
  return body as T;
}
