/**
 * Chat backend configuration.
 *
 * Values come from Vite env vars (baked in at build time). Copy .env.example
 * to .env and fill it from the `cdk deploy` outputs (see server/README.md).
 * When unset, the chat tab shows a "not configured" state instead of crashing.
 */
export const chatConfig = {
    /** Lambda Function URL (streaming chat). */
    chatFunctionUrl: (import.meta.env.VITE_CHAT_FUNCTION_URL as string | undefined) ?? '',
    /** API Gateway base URL (GET /me). */
    apiBaseUrl: (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '',
    /** Cognito Hosted UI domain, e.g. zaqzaq-chat.auth.us-east-1.amazoncognito.com */
    cognitoDomain: (import.meta.env.VITE_COGNITO_DOMAIN as string | undefined) ?? '',
    cognitoClientId: (import.meta.env.VITE_COGNITO_CLIENT_ID as string | undefined) ?? '',
    /** Must be registered as a callback URL on the Cognito app client. */
    redirectUri:
        (import.meta.env.VITE_OAUTH_REDIRECT_URI as string | undefined) ?? 'zaqzaq://auth',
    /**
     * Swap the real backend for MockChatService: instant sign-in and canned
     * replies, so the chat tab is testable without deploying the AWS stack.
     *
     * Deliberately ANDed with DEV — a release build ignores the flag even if
     * VITE_CHAT_MOCK=true is left in .env, so the auth bypass can't ship.
     */
    useMock: import.meta.env.DEV && import.meta.env.VITE_CHAT_MOCK === 'true',
};

export const isChatConfigured = () =>
    chatConfig.useMock ||
    Boolean(
        chatConfig.chatFunctionUrl &&
        chatConfig.apiBaseUrl &&
        chatConfig.cognitoDomain &&
        chatConfig.cognitoClientId,
    );
