import { beforeEach, describe, expect, it, vi } from 'vitest';

const send = vi.fn();
vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
    BedrockRuntimeClient: vi.fn().mockImplementation(() => ({ send })),
    ConverseStreamCommand: vi.fn().mockImplementation(input => ({ input })),
}));

const { BedrockProvider } = await import('../src/providers/BedrockProvider.js');

async function* events(...items: unknown[]) {
    yield* items;
}

async function collect(stream: AsyncIterable<string>): Promise<string[]> {
    const chunks: string[] = [];
    for await (const text of stream) chunks.push(text);
    return chunks;
}

describe('BedrockProvider', () => {
    beforeEach(() => send.mockReset());

    it('sends the model, token limit, system prompt and messages in Converse shape', async () => {
        send.mockResolvedValue({ stream: events() });
        const provider = new BedrockProvider('us-east-2', 'us.amazon.ergo-1.0', 4096);

        await collect(
            provider.streamChat({
                system: 'You are a translator.',
                messages: [
                    { role: 'user', content: 'I miss you' },
                    { role: 'assistant', content: 'اشتقتلك' },
                    { role: 'user', content: 'And goodbye?' },
                ],
            }),
        );

        expect(send.mock.calls[0][0].input).toEqual({
            modelId: 'us.amazon.ergo-1.0',
            system: [{ text: 'You are a translator.' }],
            messages: [
                { role: 'user', content: [{ text: 'I miss you' }] },
                { role: 'assistant', content: [{ text: 'اشتقتلك' }] },
                { role: 'user', content: [{ text: 'And goodbye?' }] },
            ],
            inferenceConfig: { maxTokens: 4096 },
        });
    });

    it('yields only answer text, skipping reasoning and other events', async () => {
        send.mockResolvedValue({
            stream: events(
                { messageStart: { role: 'assistant' } },
                { contentBlockDelta: { delta: { reasoningContent: { text: 'thinking…' } } } },
                { contentBlockDelta: { delta: { text: 'اشتقت' } } },
                { contentBlockDelta: { delta: { text: 'لك' } } },
                { messageStop: { stopReason: 'end_turn' } },
                { metadata: { usage: { inputTokens: 10, outputTokens: 5 } } },
            ),
        });
        const provider = new BedrockProvider('us-east-2', 'm', 100);

        expect(await collect(provider.streamChat({ system: 's', messages: [] }))).toEqual(['اشتقت', 'لك']);
    });

    it('yields nothing when Bedrock returns no stream', async () => {
        send.mockResolvedValue({});
        const provider = new BedrockProvider('us-east-2', 'm', 100);

        expect(await collect(provider.streamChat({ system: 's', messages: [] }))).toEqual([]);
    });
});
