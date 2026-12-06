export const STATUS_LABELS = {
  pending: 'Pending',
  processing: 'Processing',
  retry_wait: 'Retry wait',
  completed: 'Completed',
  failed: 'Failed',
} as const;

export type EventStatus = keyof typeof STATUS_LABELS;
export type AttemptResult = 'running' | 'succeeded' | 'failed' | 'abandoned';

export interface EventSummary {
  eventId: string;
  type: string;
  status: EventStatus;
  attemptCount: number;
  attemptsInCycle: number;
  maxAttempts: number;
  nextAttemptAt: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  lastError: string | null;
}

export interface EventPage {
  events: EventSummary[];
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface Attempt {
  attemptNumber: number;
  workerId: string;
  startedAt: string;
  finishedAt: string | null;
  result: AttemptResult;
  error: string | null;
}

export interface EventDetail extends EventSummary {
  payloadJson: string;
  attempts: Attempt[];
  processedOrder: { eventId: string; orderId: string; processedAt: string } | null;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// The API sends JSONB verbatim. Extract the top-level payload without rounding large numbers
// or reserializing deeply nested data. JSON.parse validates the response before this runs.
function readPayload(text: string): string {
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}:,]|\[|\]/g;
  let depth = 0;
  let previous = '';
  let awaitingPayload = false;
  let start = -1;
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    if (awaitingPayload && token === '{') {
      start = match.index;
      awaitingPayload = false;
    }
    if (token === '{' || token === '[') depth += 1;
    if (token === '}' || token === ']') depth -= 1;
    if (start >= 0 && depth === 1) return text.slice(start, match.index + 1);
    if (depth === 1 && (previous === '{' || previous === ',') && token === '"payload"') {
      awaitingPayload = true;
    }
    previous = token;
  }
  throw new Error('The webhook API omitted the original payload.');
}

export function decodeDetail(text: string): EventDetail {
  const { payload, ...detail } = JSON.parse(text) as Omit<EventDetail, 'payloadJson'> & {
    payload: unknown;
  };
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('The webhook API returned an invalid payload.');
  }
  return { ...detail, payloadJson: readPayload(text) };
}

async function request(path: string, init: RequestInit): Promise<string> {
  let response: Response;
  try {
    response = await fetch('/api/webhooks' + path, { ...init, cache: 'no-store' });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new ApiError(0, 'Could not connect to the webhook API.');
  }
  if (!response.ok) {
    let message = 'The webhook API could not complete the request.';
    if (response.status === 404) message = 'This event could not be found.';
    if (response.status === 409) message = 'This event changed before the retry was accepted.';
    if (response.status >= 500) message = 'The webhook API is unavailable.';
    throw new ApiError(response.status, message);
  }
  return response.text();
}

export async function listEvents(query: string, signal: AbortSignal): Promise<EventPage> {
  return JSON.parse(await request('?' + query, { signal })) as EventPage;
}

export async function getEvent(id: string, signal: AbortSignal): Promise<EventDetail> {
  return decodeDetail(await request('/' + encodeURIComponent(id), { signal }));
}

export async function retryEvent(id: string, expectedAttemptCount: number): Promise<void> {
  await request('/' + encodeURIComponent(id) + '/retry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedAttemptCount }),
  });
}
