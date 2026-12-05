# Plan: AI Chat Tab for zaqzaq

## Context

zaqzaq is a Palestinian Arabic learning app: **Tauri 2 + Vue 3 (Composition API) + Pinia + SQLite**, cross-platform (desktop, iOS, Android), and today **100% client-side with no backend**. We want a new **AI Chat tab** where users:

- Ask questions about Palestinian Arabic, and
- Translate words/phrases Arabic↔English,

talking to an assistant that gives **accurate, straightforward answers grounded in Colloquial Palestinian Arabic** — no persona, no humour.

This is the first feature that requires a server: we must keep model credentials off-device, authenticate users, and **meter free usage** (a client cannot be trusted to enforce its own limits). Decisions made with the user:

- **Backend:** AWS-native serverless (Cognito + Lambda + DynamoDB + API Gateway), defined with AWS CDK/SAM. (User is learning AWS.)
- **Model serving:** **Google Gemini Flash free tier now**, behind a **provider abstraction** so it's a one-config switch to **Amazon Bedrock** (Claude or Amazon Nova) later. The AWS backend is identical regardless of provider — the model is just an outbound call inside one Lambda.
- **Payments:** **Free metered tier only at launch.** Design the data model so paid entitlements can be added later (Apple/Google IAP, since stores require it for digital goods), but build none of it now.
- **Login:** **Apple + Google** via Cognito (Sign in with Apple is mandatory on iOS when Google is offered).

Outcome: a working, streaming chat tab with real auth and server-enforced free limits, at near-zero inference cost during validation.

---

## Architecture overview

```
 Tauri app (Vue 3)                         AWS                                   Model
 ┌─────────────────┐   OAuth (PKCE)   ┌──────────────────┐
 │  ChatView.vue   │◀───────────────▶ │ Cognito User Pool│  (Apple, Google)
 │  chatStore.ts   │                  └──────────────────┘
 │  ChatService.ts │   JWT + SSE      ┌──────────────────────────────┐   HTTPS/SSE   ┌──────────┐
 │                 │────────────────▶ │ Lambda: chat (RESPONSE_STREAM│──────────────▶│ Gemini   │
 │                 │◀──tokens (stream)│   Function URL)              │◀──────────────│ Flash    │
 └─────────────────┘                  │  - verify Cognito JWT        │   (swappable) └──────────┘
                                       │  - atomic quota check (Dynamo│                ▲ provider
                                       │  - ModelProvider.streamChat()│                │ abstraction
                                       └──────────────────────────────┘                ▼
                                       ┌──────────────────┐            (later) Amazon Bedrock
                                       │ DynamoDB: Users  │                    Claude / Nova
                                       │  quota counters  │
                                       └──────────────────┘
                                       ┌──────────────────────────────┐
                                       │ API Gateway HTTP API → Lambda│  GET /me (plan + remaining quota)
                                       │  (non-streaming endpoints)   │  (future: POST /iap-webhook)
                                       └──────────────────────────────┘
                                       Secrets Manager: GEMINI_API_KEY (not needed once on Bedrock/IAM)
```

---

## Part 1 — AWS backend (new repo/dir: `server/`)

Define everything as infrastructure-as-code so it's reproducible and a good AWS learning artifact. Recommended: **AWS CDK (TypeScript)** to match the app's language; AWS SAM is an acceptable alternative.

### 1.1 Auth — Amazon Cognito User Pool
- One **User Pool** with **Apple** and **Google** as federated identity providers; Cognito Hosted UI for the OAuth flow (PKCE, no client secret in the app).
- App client configured for the Authorization Code + PKCE flow with the Tauri app's custom-scheme redirect URI (see Part 2.4).
- Cognito issues JWTs; the user's stable ID is the `sub` claim — used as the DynamoDB partition key.

### 1.2 Chat proxy — Lambda with response streaming
- **Lambda Function URL** in `RESPONSE_STREAM` invoke mode (API Gateway buffers and cannot stream token-by-token; Function URLs can).
- Per request the handler:
  1. **Verifies the Cognito JWT** (validate signature against the User Pool JWKS, check `aud`/`iss`/expiry). Reject unauthenticated calls.
  2. **Enforces quota atomically** against DynamoDB (see 1.4) *before* calling the model. On limit exceeded, return a structured "quota exceeded" event and stop.
  3. Calls `ModelProvider.streamChat({ system, messages })` and pipes text chunks to the response stream (`awslambda.streamifyResponse` / `pipeline`).
- IAM role: least-privilege — `dynamodb:UpdateItem`/`GetItem` on the Users table, `secretsmanager:GetSecretValue` for the Gemini key (and later `bedrock:InvokeModelWithResponseStream` when swapping providers).

### 1.3 Provider abstraction (the swappable core)
Define a single interface so the provider is a config flip, never a rewrite:

```ts
// server/src/providers/ModelProvider.ts
export interface ChatTurn { role: 'user' | 'assistant'; content: string }
export interface ModelProvider {
  streamChat(input: { system: string; messages: ChatTurn[] }):
    AsyncIterable<string>; // yields text deltas
}
```

- `GeminiProvider` — calls Gemini Flash `streamGenerateContent` (SSE), maps deltas to strings. Maps our `system`/`messages` to Gemini's `systemInstruction` + `contents`. **Verify the current Gemini Flash model ID and free-tier limits at build time** (model names and quotas change; e.g. a Flash/Flash-Lite tier).
- `BedrockProvider` (future) — `InvokeModelWithResponseStream` with the Messages API shape. On Bedrock, Claude model IDs are `anthropic.`-prefixed (e.g. `anthropic.claude-sonnet-4-6`, `anthropic.claude-haiku-4-5`) and require enabling model access in the Bedrock console (region-gated); Amazon Nova IDs are `amazon.nova-lite-*`. Manual system-prompt prompt-caching is available on Bedrock (auto caching is not) — worth using since the system prompt is resent every turn.
- Selection via `MODEL_PROVIDER` env var (`gemini` | `bedrock`).

### 1.4 Usage metering — DynamoDB `Users` table
- Partition key: `userId` (Cognito `sub`).
- Attributes: `plan` (`free`), `freeUsed` (int), `periodResetAt` (epoch), reserved-for-future `entitlement`/`expiresAt`.
- **Atomic enforcement:** single `UpdateItem` with a `ConditionExpression` that increments `freeUsed` only if below the cap (e.g. **20 messages/day** — tune later); a `ConditionalCheckFailedException` means "limit hit" → return quota-exceeded. This avoids race conditions across concurrent requests.
- Daily reset: lazily reset `freeUsed` when `now > periodResetAt`, setting the next `periodResetAt`.

### 1.5 Account/usage endpoint — API Gateway HTTP API → Lambda
- `GET /me` → `{ plan, remaining, resetAt }` so the client can show "X free messages left today" without a chat call.
- Reserved (not built now): `POST /iap-webhook` for RevenueCat/StoreKit/Play entitlement updates → flip `plan`/`entitlement` in DynamoDB.

### 1.6 Secrets & config
- `GEMINI_API_KEY` in **AWS Secrets Manager** (read by the chat Lambda). Eliminated once on Bedrock (IAM role replaces the key).

### 1.7 The system prompts (one per mode)
Stored server-side (never shipped to the client) so they're tunable without an app release. The chat tab is conversational (`ask`) unless its Translate toggle is on (`translate`); the request body carries `mode` and the handler resolves it to a prompt, defaulting to `ask` for anything unrecognised so older clients keep working.

Both share a preamble: **Colloquial Palestinian Arabic** (the spoken dialect, not MSA), a fixed transliteration scheme, accuracy over guessing, and the on-topic guardrail (language/translation/culture; decline unrelated requests briefly).

- **`ask`** — open-ended and conversational. Differences between words, why a phrase is used the way it is, what to say in a situation, cultural and food questions. Leads with the answer, no preamble or sign-off, gives Arabic script + transliteration for every word it names, and brings in gender/number/conjugation only where it answers the question.
- **`translate`** — a strict, single-purpose formatter with a fixed output shape that translates exactly what was typed, even when it is phrased as a question or instruction; it never answers. Arabic in (Arabic script or Arabizi) → the natural English meaning, then up to four short bullets. Any other language in → Arabic script on its own line, transliteration on its own line, then up to four short bullets (register, feminine/plural forms, alternates, regional variation). No preamble, no sign-off, no follow-up questions. The client sends only the message being translated, with no history, and the on-topic guardrail does not apply.

Keeping output concise in both modes is also what controls token cost.

---

## Part 2 — Client (Tauri / Vue 3) changes

Follow existing patterns exactly: a `View` per tab, a Pinia store, a service layer (mirrors `src/services/DatabaseService.ts`), scoped SCSS importing `src/styles/_variables.scss`, icons from `lucide-vue-next`.

### 2.1 New tab wiring (mirror the existing 2-tab setup)
- `src/router/index.ts` — add `{ path: '/chat', name: 'chat', component: ChatView }`.
- `src/components/BottomNav.vue` — add a third `<router-link to="/chat">` with a `MessageCircle` icon and label "Chat"; follow the existing `nav-tab`/`active-class` markup.
- `src/App.vue` — extend `TAB_ORDER` to `{ '/': 0, '/library': 1, '/chat': 2 }` so the existing slide transition/scroll-reset logic includes the new tab.

### 2.2 New view — `src/views/ChatView.vue`
- Scrollable message list above a sticky input row (model the input on `src/components/SearchBar.vue`; reuse its `dir="auto"` bidirectional handling so Arabic and English both render correctly — RTL bubbles for Arabic, LTR for English).
- Message bubbles: new `src/components/ChatBubble.vue` styled from `_variables.scss` tokens (accent bubble for user, secondary-bg bubble for the assistant), with streaming-in-progress indicator.
- Translate toggle: a single on/off switch above the message list (remembered across launches). Off sends `ask`, on sends `translate` (§1.7). Both share one transcript, so a follow-up question can refer back to a translation; translated messages are tagged in the transcript, and the starter prompts and input placeholder follow the toggle.
- Empty/auth states: if not signed in, show a sign-in prompt; show "X free messages left today" from `GET /me`.
- Honor mobile safe areas like `BottomNav.vue` (`--safe-inset-bottom` / `--android-inset-bottom`) and the keyboard/visual-viewport handling already in `App.vue`.

### 2.3 New store — `src/stores/chatStore.ts`
- State: `translateOn`, one transcript (`messages`), `isStreaming`, `quota` (`remaining`/`resetAt`), `authState`.
- Actions: `setMode()`, `sendMessage()` (appends user turn, opens stream in the current mode, appends the assistant turn incrementally), `loadQuota()`, `signIn()`/`signOut()`.
- Keep separate from `dictionaryStore.ts` (clean separation of concerns); reuse the parallel-init pattern already used at app start if chat state needs warming.

### 2.4 New service — `src/services/ChatService.ts`
- **Auth:** Cognito Hosted UI Authorization-Code-+-PKCE flow. Open the system browser to the Hosted UI; capture the redirect via **`@tauri-apps/plugin-deep-link`** (custom scheme, e.g. `zaqzaq://auth`); exchange the code for tokens. Persist tokens securely (Tauri store/OS keychain), refresh on expiry. Add the deep-link plugin to `package.json` + `src-tauri` config and register the scheme per-platform.
- **Streaming chat:** `fetch` the Lambda Function URL with `Authorization: Bearer <id/access token>` and read the response via `ReadableStream` (`response.body.getReader()`), decoding text deltas and feeding them to the store. Streaming `fetch` works in the modern iOS WKWebView / Android WebView Tauri uses.
- **Quota:** `GET /me` for plan + remaining.
- Centralize the API base URL/Function URL in config/env.

### 2.5 Persistence (optional, follows existing SQLite pattern)
- If chat history should survive restarts, add a `chat_messages` table via `DatabaseService.ts` (id, role, content, ts) and load/save through the store — mirroring how saved words/collections are handled. Otherwise keep history in-memory for the MVP.

---

## Files to create / modify

**Create (client):**
- `src/views/ChatView.vue`
- `src/components/ChatBubble.vue`
- `src/stores/chatStore.ts`
- `src/services/ChatService.ts`

**Modify (client):**
- `src/router/index.ts` (add `/chat` route)
- `src/components/BottomNav.vue` (third tab)
- `src/App.vue` (`TAB_ORDER`)
- `package.json` + `src-tauri/` config (add `@tauri-apps/plugin-deep-link`, register custom scheme)
- (optional) `src/services/DatabaseService.ts` (chat history table)

**Create (server, new `server/` dir — AWS CDK/SAM project):**
- `infra/` CDK stack: Cognito User Pool + IdPs, chat Lambda + Function URL, DynamoDB Users table, HTTP API + `/me` Lambda, Secrets Manager entry, IAM roles.
- `src/handlers/chat.ts` (streaming handler: JWT verify → quota → provider)
- `src/handlers/me.ts`
- `src/providers/ModelProvider.ts`, `src/providers/GeminiProvider.ts`, `src/providers/BedrockProvider.ts` (stub for later)
- `src/lib/auth.ts` (Cognito JWT verification), `src/lib/quota.ts` (DynamoDB atomic counter)
- `src/prompts/system.ts` (the `ask` and `translate` system prompts + mode resolution)

---

## Suggested build order (phased)

1. **Backend skeleton:** CDK stack with Cognito (Apple+Google), DynamoDB Users, chat Lambda (Function URL) + `GeminiProvider`, `/me`. Test with curl using a manually obtained Cognito token.
2. **Quota enforcement:** atomic DynamoDB counter + quota-exceeded path; verify with repeated curl calls.
3. **Client auth:** deep-link plugin + Cognito PKCE flow in `ChatService.ts`; sign in/out working on desktop, then iOS/Android.
4. **Chat UI + streaming:** `ChatView.vue` + `ChatBubble.vue` + `chatStore.ts`, streaming reader, tab wiring. Tune the system prompt.
5. **Polish:** quota display, RTL/transliteration formatting, empty/error states, optional history persistence.
6. **(Future) Payments:** custom Tauri IAP plugin + RevenueCat → `/iap-webhook` → DynamoDB entitlement; unlock higher quota / Bedrock-Claude quality for paying users.

---

## Verification

- **Backend (curl):** obtain a Cognito token via Hosted UI; `curl` the Function URL with `Authorization` header and confirm token-by-token streaming; call it past the daily cap and confirm the quota-exceeded response; `GET /me` returns correct `remaining`/`resetAt`. Negative test: no/invalid token → rejected.
- **Provider swap:** flip `MODEL_PROVIDER=bedrock` (after enabling Bedrock model access) and confirm the same handler streams from Claude/Nova with no other code change.
- **Answer quality:** run a fixed set of real Palestinian-dialect prompts and EN↔AR translation cases; check dialect-first output, transliteration accuracy, that the answer leads, and that the tone stays neutral and free of filler. This is the main signal for whether to graduate from Gemini free tier to Claude on Bedrock.
- **Client app:** `npm run dev` (web) for fast UI iteration; `npm run dev:desktop`, then `npm run dev:ios-sim` and `npm run dev:android` to verify the deep-link OAuth round-trip, streaming in the webview, RTL rendering, and safe-area/keyboard behavior on device.
- **Tests:** add `vitest` unit tests for the quota logic (limit/reset/atomic-fail) and the provider mapping (our message shape → Gemini/Bedrock request) following the existing `npm run test` setup.

---

## Open considerations / risks

- **Tauri OAuth & IAP have no first-class plugins.** Deep-link OAuth capture and (future) in-app purchase both require platform glue and device testing — the riskiest client pieces; budget time on real iOS/Android hardware.
- **Free-tier terms.** Gemini's free tier has rate limits and may use request data to improve their models — acceptable for an MVP, but plan to move to a paid tier (or Bedrock) before serious production traffic; surface this in any privacy disclosure.
- **Dialect quality is the core bet.** The cheap/free models are weakest exactly at Palestinian dialect accuracy. The provider abstraction exists precisely so quality findings can trigger a no-rewrite switch to Claude on Bedrock.
- **Model IDs/quotas drift.** Confirm the current Gemini Flash model ID + free limits, and Bedrock Claude/Nova IDs + regional availability, at implementation time rather than hardcoding from memory.
