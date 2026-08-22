import type { ChatTurn, ModelProvider, StreamChatInput } from './ModelProvider.js';

/**
 * Gemini request body shape (subset we use).
 * https://ai.google.dev/api/generate-content
 */
export interface GeminiRequest {
    systemInstruction: { parts: Array<{ text: string }> };
    contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }>;
    generationConfig: { maxOutputTokens: number };
}

/**
 * Pure mapping from our provider-neutral shape to Gemini's wire format.
 * Exported separately so it can be unit-tested without network access.
 * Gemini quirks: the assistant role is called "model", and the system
 * prompt travels in a dedicated systemInstruction field.
 */
export function toGeminiRequest(
    system: string,
    messages: ChatTurn[],
    maxOutputTokens: number,
): GeminiRequest {
    return {
        systemInstruction: { parts: [{ text: system }] },
        contents: messages.map(m => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
        })),
        generationConfig: { maxOutputTokens },
    };
}

/** Extracts the text delta from one parsed SSE chunk. Exported for tests. */
export function extractGeminiText(chunk: unknown): string {
    const parts = (chunk as any)?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return '';
    return parts.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('');
}

export class GeminiProvider implements ModelProvider {
    constructor(
        private readonly apiKey: string,
        private readonly model: string,
        private readonly maxOutputTokens: number,
    ) {}

    async *streamChat({ system, messages }: StreamChatInput): AsyncIterable<string> {
        // alt=sse makes Gemini stream Server-Sent Events instead of one big JSON array.
        const url =
            `https://generativelanguage.googleapis.com/v1beta/models/` +
            `${this.model}:streamGenerateContent?alt=sse`;

        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': this.apiKey,
            },
            body: JSON.stringify(toGeminiRequest(system, messages, this.maxOutputTokens)),
        });

        if (!res.ok || !res.body) {
            const detail = await res.text().catch(() => '');
            throw new Error(`Gemini request failed (${res.status}): ${detail.slice(0, 500)}`);
        }

        // Parse the SSE stream: lines of the form "data: {json}\n"
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            let newlineIdx: number;
            while ((newlineIdx = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, newlineIdx).trim();
                buffer = buffer.slice(newlineIdx + 1);

                if (!line.startsWith('data:')) continue;
                const data = line.slice(5).trim();
                if (!data || data === '[DONE]') continue;

                const text = extractGeminiText(JSON.parse(data));
                if (text) yield text;
            }
        }
    }
}
