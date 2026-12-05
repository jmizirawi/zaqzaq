import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { AuthError, verifyAuthHeader } from '../lib/auth.js';
import { consumeQuota } from '../lib/quota.js';
import { getProvider } from '../providers/index.js';
import type { ChatTurn } from '../providers/ModelProvider.js';
import { systemPromptFor } from '../prompts/system.js';

/**
 * The streaming chat proxy.
 *
 * Exposed via a Lambda Function URL in RESPONSE_STREAM invoke mode — the only
 * serverless AWS primitive that can flush tokens to the client as they arrive
 * (API Gateway buffers the full response).
 *
 * Per request: verify Cognito JWT → atomically consume quota → stream model
 * output. Order matters: quota is charged before the model call so a capped
 * user never costs an inference call, and auth comes first so anonymous
 * traffic never touches DynamoDB.
 *
 * The request also carries a `mode` ("ask" | "translate") selecting which
 * system prompt to run. The client only names the mode — the prompts themselves
 * stay server-side.
 *
 * Wire protocol: NDJSON — one JSON object per line:
 *   {"type":"delta","text":"..."}      streamed text chunk
 *   {"type":"done","remaining":N}      successful end of turn
 *   {"type":"quota_exceeded","resetAt":ms}
 *   {"type":"error","message":"..."}
 */

const ddb = new DynamoDBClient({});
const TABLE_NAME = process.env.TABLE_NAME ?? '';
const FREE_DAILY_LIMIT = parseInt(process.env.FREE_DAILY_LIMIT ?? '20', 10);

const MAX_TURNS = 30; // cap history length so tokens (and cost) stay bounded
const MAX_MESSAGE_CHARS = 2000;

interface ChatRequestBody {
    messages: ChatTurn[];
    mode?: string;
}

interface ParsedRequest {
    messages: ChatTurn[];
    /** Raw, unvalidated — systemPromptFor() falls back to "ask" for anything odd. */
    mode: unknown;
}

function parseBody(event: any): ParsedRequest {
    const raw = event.isBase64Encoded
        ? Buffer.from(event.body ?? '', 'base64').toString('utf8')
        : (event.body ?? '');
    const body = JSON.parse(raw) as ChatRequestBody;

    if (!Array.isArray(body.messages) || body.messages.length === 0) {
        throw new Error('messages must be a non-empty array');
    }
    const messages = body.messages.slice(-MAX_TURNS).map(m => {
        if ((m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') {
            throw new Error('each message needs a role (user|assistant) and string content');
        }
        return { role: m.role, content: m.content.slice(0, MAX_MESSAGE_CHARS) };
    });
    if (messages[messages.length - 1].role !== 'user') {
        throw new Error('last message must be from the user');
    }
    return { messages, mode: body.mode };
}

export const handler = awslambda.streamifyResponse(async (event, responseStream) => {
    const ndjson = { 'Content-Type': 'application/x-ndjson' };

    const fail = (statusCode: number, message: string) => {
        const s = awslambda.HttpResponseStream.from(responseStream, {
            statusCode,
            headers: ndjson,
        });
        s.write(JSON.stringify({ type: 'error', message }) + '\n');
        s.end();
    };

    // 1. Authenticate
    let userId: string;
    try {
        const user = await verifyAuthHeader(
            event.headers?.authorization ?? event.headers?.Authorization,
        );
        userId = user.sub;
    } catch (err) {
        return fail(err instanceof AuthError ? 401 : 500, 'unauthorized');
    }

    // 2. Validate input
    let request: ParsedRequest;
    try {
        request = parseBody(event);
    } catch (err) {
        return fail(400, err instanceof Error ? err.message : 'bad request');
    }

    const stream = awslambda.HttpResponseStream.from(responseStream, {
        statusCode: 200,
        headers: ndjson,
    });
    const send = (obj: unknown) => stream.write(JSON.stringify(obj) + '\n');

    try {
        // 3. Enforce quota atomically, BEFORE paying for inference
        const quota = await consumeQuota(ddb, TABLE_NAME, userId, FREE_DAILY_LIMIT);
        if (!quota.allowed) {
            send({ type: 'quota_exceeded', resetAt: quota.resetAt });
            stream.end();
            return;
        }

        // 4. Stream from whichever provider MODEL_PROVIDER selects
        const provider = await getProvider();
        for await (const delta of provider.streamChat({
            system: systemPromptFor(request.mode),
            messages: request.messages,
        })) {
            send({ type: 'delta', text: delta });
        }

        send({ type: 'done', remaining: quota.remaining, resetAt: quota.resetAt });
    } catch (err) {
        console.error('chat handler error:', err);
        send({ type: 'error', message: 'Something went wrong. Try again in a moment.' });
    } finally {
        stream.end();
    }
});
