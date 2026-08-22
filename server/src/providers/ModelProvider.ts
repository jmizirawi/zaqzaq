/**
 * The provider abstraction — the swappable core of the chat backend.
 *
 * Everything upstream (auth, quota, streaming plumbing) speaks only this
 * interface. Swapping Gemini for Bedrock/Claude is a config change
 * (MODEL_PROVIDER env var), never a rewrite.
 */

export interface ChatTurn {
    role: 'user' | 'assistant';
    content: string;
}

export interface StreamChatInput {
    system: string;
    messages: ChatTurn[];
}

export interface ModelProvider {
    /** Yields plain-text deltas as the model produces them. */
    streamChat(input: StreamChatInput): AsyncIterable<string>;
}
