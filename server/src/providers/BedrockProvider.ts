import { AnthropicBedrockMantle } from '@anthropic-ai/bedrock-sdk';
import type { ModelProvider, StreamChatInput } from './ModelProvider.js';

/**
 * Claude on Amazon Bedrock, via the official Anthropic Bedrock SDK
 * (Mantle client — the Messages-API Bedrock endpoint).
 *
 * Not wired up by default; flip MODEL_PROVIDER=bedrock to use it. Auth is the
 * Lambda's IAM role (no API key), so once you're here the Gemini secret can be
 * deleted. Requires enabling model access in the Bedrock console first
 * (region-gated), and the Lambda role needs bedrock:InvokeModel* permissions —
 * see the CDK stack, where the policy statement is included.
 *
 * Bedrock model IDs are `anthropic.`-prefixed, e.g. anthropic.claude-sonnet-4-6
 * or anthropic.claude-haiku-4-5 (set via BEDROCK_MODEL_ID).
 */
export class BedrockProvider implements ModelProvider {
    private readonly client: AnthropicBedrockMantle;

    constructor(
        awsRegion: string,
        private readonly model: string,
        private readonly maxOutputTokens: number,
    ) {
        this.client = new AnthropicBedrockMantle({ awsRegion });
    }

    async *streamChat({ system, messages }: StreamChatInput): AsyncIterable<string> {
        const stream = this.client.messages.stream({
            model: this.model,
            max_tokens: this.maxOutputTokens,
            // The system prompt is resent on every turn, so mark it as a cache
            // breakpoint: Bedrock supports manual prompt caching, which bills
            // cached reads at ~10% of the normal input price.
            system: [
                { type: 'text', text: system, cache_control: { type: 'ephemeral' } },
            ],
            messages: messages.map(m => ({ role: m.role, content: m.content })),
        });

        for await (const event of stream) {
            if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
                yield event.delta.text;
            }
        }
    }
}
