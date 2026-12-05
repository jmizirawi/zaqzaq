import AnthropicBedrock from '@anthropic-ai/bedrock-sdk';
import type { ModelProvider, StreamChatInput } from './ModelProvider.js';

/** The default model: Claude Haiku 4.5 through the US cross-region inference profile. */
export const DEFAULT_BEDROCK_MODEL_ID = 'us.anthropic.claude-haiku-4-5-20251001-v1:0';

/**
 * Claude on Amazon Bedrock, via the official Anthropic Bedrock SDK.
 *
 * Uses the standard bedrock-runtime endpoint (InvokeModelWithResponseStream),
 * signed with the Lambda's IAM role: no API key. The model ID is an inference
 * profile ID (`us.`-prefixed), which routes requests across US regions only,
 * matching the privacy policy's "in the United States".
 */
export class BedrockProvider implements ModelProvider {
    private readonly client: AnthropicBedrock;

    constructor(
        awsRegion: string,
        private readonly model: string,
        private readonly maxOutputTokens: number,
    ) {
        this.client = new AnthropicBedrock({ awsRegion });
    }

    async *streamChat({ system, messages }: StreamChatInput): AsyncIterable<string> {
        const stream = this.client.messages.stream({
            model: this.model,
            max_tokens: this.maxOutputTokens,
            // The system prompt is resent on every turn, so mark it as a cache
            // breakpoint: cached reads bill at a fraction of the input price.
            system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
            messages: messages.map(m => ({ role: m.role, content: m.content })),
        });

        for await (const event of stream) {
            if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
                yield event.delta.text;
            }
        }
    }
}
