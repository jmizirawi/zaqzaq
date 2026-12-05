import { beforeEach, describe, expect, it, vi } from 'vitest';

const stream = vi.fn();
vi.mock('@anthropic-ai/bedrock-sdk', () => ({
    default: vi.fn().mockImplementation(() => ({ messages: { stream } })),
}));

const { BedrockProvider } = await import('../src/providers/BedrockProvider.js');

async function* events(...items: unknown[]) {
    yield* items;
}

describe('BedrockProvider', () => {
    beforeEach(() => stream.mockReset());

    it('sends the model, token limit, cached system prompt and messages', async () => {
        stream.mockReturnValue(events());
        const provider = new BedrockProvider('us-east-2', 'us.anthropic.claude-haiku-5-5', 512);

        for await (const _ of provider.streamChat({
            system: 'You are a translator.',
            messages: [{ role: 'user', content: 'I miss you' }],
        })) {
            // drain
        }

        expect(stream).toHaveBeenCalledWith({
            model: 'us.anthropic.claude-haiku-5-5',
            max_tokens: 512,
            system: [
                { type: 'text', text: 'You are a translator.', cache_control: { type: 'ephemeral' } },
            ],
            messages: [{ role: 'user', content: 'I miss you' }],
        });
    });

    it('yields only the text deltas, in order', async () => {
        stream.mockReturnValue(
            events(
                { type: 'message_start' },
                { type: 'content_block_delta', delta: { type: 'text_delta', text: 'اشتقت' } },
                { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{}' } },
                { type: 'content_block_delta', delta: { type: 'text_delta', text: 'لك' } },
                { type: 'message_stop' },
            ),
        );
        const provider = new BedrockProvider('us-east-2', 'm', 100);

        const chunks: string[] = [];
        for await (const text of provider.streamChat({ system: 's', messages: [] })) chunks.push(text);

        expect(chunks).toEqual(['اشتقت', 'لك']);
    });
});
