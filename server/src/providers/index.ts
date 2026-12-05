import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import type { ModelProvider } from './ModelProvider.js';
import { GeminiProvider } from './GeminiProvider.js';
import { BedrockProvider, DEFAULT_BEDROCK_MODEL_ID } from './BedrockProvider.js';

// Generous because reasoning models (Ergo) spend output tokens thinking before
// they answer; a low cap can leave nothing for the reply itself.
const MAX_OUTPUT_TOKENS = parseInt(process.env.MAX_OUTPUT_TOKENS ?? '4096', 10);

// Cached across warm invocations of the same Lambda container — the secret is
// fetched once per cold start, not once per request.
let cached: ModelProvider | undefined;

async function fetchGeminiApiKey(): Promise<string> {
    const secretArn = process.env.GEMINI_SECRET_ARN;
    if (!secretArn) throw new Error('GEMINI_SECRET_ARN is not set');
    const sm = new SecretsManagerClient({});
    const res = await sm.send(new GetSecretValueCommand({ SecretId: secretArn }));
    const key = res.SecretString;
    if (!key) throw new Error('Gemini API key secret is empty');
    return key;
}

export async function getProvider(): Promise<ModelProvider> {
    if (cached) return cached;

    const which = process.env.MODEL_PROVIDER ?? 'bedrock';
    if (which === 'bedrock') {
        cached = new BedrockProvider(
            process.env.AWS_REGION ?? 'us-east-2',
            process.env.BEDROCK_MODEL_ID || DEFAULT_BEDROCK_MODEL_ID,
            MAX_OUTPUT_TOKENS,
        );
    } else {
        cached = new GeminiProvider(
            await fetchGeminiApiKey(),
            process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite',
            MAX_OUTPUT_TOKENS,
        );
    }
    return cached;
}
