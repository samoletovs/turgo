import type { Session } from 'next-auth';
import { GET, POST } from '@/app/api/trpc/[trpc]/route';

/** A signed-in session as `auth()` returns it. */
export function sessionFor(userId: string, role: 'USER' | 'MODERATOR' | 'ADMIN' = 'USER'): Session {
  return {
    user: { id: userId, email: `${userId}@example.test`, role, locale: 'en' },
    expires: '',
  };
}

async function readResponse(response: Response) {
  const body = await response.text();
  return { status: response.status, body, data: JSON.parse(body).result?.data?.json };
}

/** Call a tRPC query through the real `/api/trpc` route handler. */
export function queryOverHttp(path: string, input?: unknown) {
  const query =
    input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify({ json: input }))}`;
  const request = new Request(`http://localhost/api/trpc/${path}${query}`);
  return GET(request as Parameters<typeof GET>[0]).then(readResponse);
}

/** Call a tRPC mutation through the real `/api/trpc` route handler. */
export function mutateOverHttp(path: string, input?: unknown) {
  const request = new Request(`http://localhost/api/trpc/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input === undefined ? {} : { json: input }),
  });
  return POST(request as Parameters<typeof POST>[0]).then(readResponse);
}
