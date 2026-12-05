import { BedrockRuntimeClient, ConverseStreamCommand } from '@aws-sdk/client-bedrock-runtime';
import type { ModelProvider, StreamChatInput } from './ModelProvider.js';

/** The default model: Amazon Ergo 1.0 through the US cross-region inference profile. */
export const DEFAULT_BEDROCK_MODEL_ID = 'us.amazon.ergo-1.0';

/**
 * Any chat model on Amazon Bedrock, through the Converse API.
 *
 * Converse is Bedrock's model-neutral API, so switching models (Ergo, Claude,
 * Nova…) is only a change of BEDROCK_MODEL_ID. Requests are signed with the
 * Lambda's IAM role: no API key. The model ID is an inference profile ID
 * (`us.`-prefixed), which routes requests across US regions only, matching the
 * privacy policy's "in the United States".
 *
 * Reasoning models such as Ergo think before answering and stream that as
 * reasoning blocks. Those are skipped: only the answer text is yielded, so the
 * first text arrives once the model has finished thinking. Reasoning counts
 * against maxTokens, so keep MAX_OUTPUT_TOKENS generous.
 */
export class BedrockProvider implements ModelProvider {
    private readonly client: BedrockRuntimeClient;

    constructor(
        awsRegion: string,
        private readonly model: string,
        private readonly maxOutputTokens: number,
    ) {
        this.client = new BedrockRuntimeClient({ region: awsRegion });
    }

    async *streamChat({ system, messages }: StreamChatInput): AsyncIterable<string> {
        const response = await this.client.send(
            new ConverseStreamCommand({
                modelId: this.model,
                system: [{ text: system }],
                messages: messages.map(m => ({ role: m.role, content: [{ text: m.content }] })),
                inferenceConfig: { maxTokens: this.maxOutputTokens },
            }),
        );
        if (!response.stream) return;

        for await (const event of response.stream) {
            const text = event.contentBlockDelta?.delta?.text;
            if (text) yield text;
        }
    }
}
