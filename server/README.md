# zaqzaq chat backend — AWS walkthrough

The serverless backend for the AI chat tab. This README doubles as a
learning guide: it walks through every AWS step from a fresh account to a
working, streaming, quota-enforced chat endpoint — and explains *why* each
piece exists.

## The architecture, and why each piece exists

```
 Tauri app                            AWS                                Model
 ┌───────────────┐  OAuth (PKCE)  ┌──────────────────┐
 │ ChatView.vue  │◀──────────────▶│ Cognito User Pool│ (Apple, Google)
 │ chatStore.ts  │                └──────────────────┘
 │ ChatService   │  JWT + stream  ┌──────────────────────────────┐        ┌─────────┐
 │               │───────────────▶│ Lambda: zaqzaq-chat          │───────▶│ Bedrock │
 │               │◀── NDJSON ─────│ (Function URL, RESPONSE_STREAM)◀──────│ Ergo 1.0│
 └───────────────┘                │  1. verify JWT (JWKS, local) │        └─────────┘
                                  │  2. atomic quota (DynamoDB)  │     (Amazon)
                                  │  3. provider.streamChat()    │     (Gemini: fallback
                                  └──────────────────────────────┘      via MODEL_PROVIDER)
                                  ┌──────────────┐  ┌──────────────────────┐
                                  │ DynamoDB     │  │ API GW → zaqzaq-me   │
                                  │ zaqzaq-users │  │ GET /me (quota info) │
                                  │              │  │ DELETE /me (account) │
                                  └──────────────┘  └──────────────────────┘
                                  Secrets Manager: zaqzaq/gemini-api-key (fallback only)
```

- **Why a backend at all?** The model API key must never ship inside the app
  binary (anyone can extract it), and a client can't be trusted to enforce its
  own free-message limit. Identity + metering + the key all have to live
  server-side.
- **Cognito** — managed sign-in. It runs the OAuth dance with Apple/Google and
  issues **JWTs**: signed tokens our Lambda can verify *locally* against
  Cognito's published public keys (JWKS). Authenticating a request costs zero
  network calls and zero database reads.
- **Lambda Function URL, `RESPONSE_STREAM` mode** — the one serverless AWS
  primitive that can flush model tokens to the client as they arrive. (API
  Gateway buffers whole responses, which is why `/chat` does *not* go through
  it.)
- **DynamoDB** — one item per user, atomically incremented with a *conditional
  write*. Two simultaneous requests can't both sneak past the cap, because the
  check-and-increment happens as a single operation inside DynamoDB.
- **API Gateway (HTTP API) + JWT authorizer** — for boring non-streaming
  endpoints (`GET /me`). The authorizer validates the Cognito token *before*
  our code runs; compare `src/handlers/me.ts` (no auth code) with
  `src/handlers/chat.ts` (manual verify — Function URLs have no managed
  authorizer).
- **Amazon Bedrock** — runs the model (Amazon Ergo 1.0) through the model-neutral
  Converse API. The Lambda calls it with its IAM role, so there's no model API key, and the role may invoke only
  that one model. Bedrock doesn't use prompts or replies to train models.
- **Secrets Manager** — holds a Gemini key, used only if you redeploy with
  `MODEL_PROVIDER=gemini` as a fallback. Delete it once Bedrock has settled in.
- **CDK** — all of the above is defined in `infra/ZaqzaqChatStack.ts` as
  TypeScript. `cdk deploy` creates it; `cdk destroy` removes every trace.

---

## Part 0 — One-time AWS account setup

Skip whatever you've already done.

### 0.1 Create an AWS account

<https://aws.amazon.com> → *Create an AWS Account*. You'll need a credit card;
everything in this stack sits comfortably in (or near) the free tier at
validation scale — see [Costs](#costs) below.

### 0.2 Create credentials for your terminal

Best practice is short-lived SSO credentials rather than long-lived access keys:

1. Console → **IAM Identity Center** → enable it (pick your home region, e.g. `us-east-1`).
2. Create a user for yourself, and a permission set (start with
   `AdministratorAccess` on your personal account; tighten later).
3. Note your **AWS access portal URL** from the Identity Center dashboard.

### 0.3 Install and configure the AWS CLI

```sh
brew install awscli
aws configure sso        # paste the access portal URL, pick account/role/region
# name the profile e.g. "zaqzaq"
aws sso login --profile zaqzaq
export AWS_PROFILE=zaqzaq          # put this in your shell rc for convenience
aws sts get-caller-identity        # sanity check — should print your account id
```

> `aws sso login` expires after ~8h; re-run it when commands start failing
> with credential errors.

### 0.4 Bootstrap CDK (once per account+region)

CDK needs a small S3 bucket + IAM roles in your account to stage deployment
assets. This is what "bootstrapping" creates:

```sh
cd server
npm install
npx cdk bootstrap
```

---

## Part 1 — Deploy the backend skeleton (no social login yet)

The stack deliberately deploys **without** Apple/Google first, so you can
prove the whole pipeline with a plain email/password test user before doing
the OAuth console work.

### 1.1 Enable the model on Bedrock

One-time, in the AWS console (us-east-2):

1. **Amazon Bedrock → Model catalog → Amazon Ergo 1.0 → Open in playground**,
   and send one message.
2. If Bedrock asks for a use-case form (it does the first time an account uses
   an Anthropic model) or to accept the model's terms and pricing, do so.
   For this account that's already done.

A brand-new account may first need AWS's verification for Bedrock, which
usually clears within 2 hours. Check access from your machine:

```sh
aws bedrock-runtime converse --region us-east-2 \
  --model-id us.amazon.ergo-1.0 \
  --messages '[{"role":"user","content":[{"text":"Say ok"}]}]' \
  --inference-config maxTokens=5
```

To use a different Bedrock model, enable it the same way and deploy with
`BEDROCK_MODEL_ID=<inference profile ID>` (keep the `us.` prefix so requests
stay in the US). The IAM policy follows the ID automatically.

Ergo is a reasoning model: it thinks before answering, which is billed as
output and delays the first streamed text by a few seconds. That's why
`MAX_OUTPUT_TOKENS` defaults to 4096; at 1024 some replies come back empty.

Models compared for Palestinian dialect (Dec 2026, 6 prompts): Ergo 1.0 and
Claude Opus 4.6 made no mistakes; Sonnet 4.6 one; Haiku 4.5, Mistral Large 3,
DeepSeek V3.2 and Qwen3 slipped into Egyptian, Iraqi or MSA forms. The Claude
5.x and OpenAI models report "not available for this account".

### 1.2 Deploy

```sh
cd server
# The Hosted UI domain prefix must be globally unique per region — change it:
npx cdk deploy -c cognitoDomainPrefix=zaqzaq-chat-<something-unique>
```

> **`-c cognitoDomainPrefix` is a first-deploy-only flag.** Cognito cannot
> rename a Hosted UI domain in place, so passing a *different* prefix on any
> later deploy makes CloudFormation attempt an impossible update and roll the
> whole thing back with:
>
> ```
> UserPoolHostedUiDomain  UPDATE_FAILED
> "Invalid request provided: AWS::Cognito::UserPoolDomain"
> ```
>
> Nothing else in the changeset gets applied. After the first deploy, run
> `npx cdk deploy` with no `-c` flag — every command below assumes that. To
> actually change the prefix you have to destroy and recreate the domain.
>
> The deployed prefix for this project is **`zaqzaq-chat`**, which is also the
> default in `infra/ZaqzaqChatStack.ts`.

Approve the IAM changes when prompted. First deploy takes a few minutes.
**Copy the Outputs** — the client's `.env` needs them:

```
ZaqzaqChatStack.UserPoolId       = us-east-1_XXXXXXX
ZaqzaqChatStack.UserPoolClientId = xxxxxxxxxxxxxxxxxxxxxxxxxx
ZaqzaqChatStack.HostedUiDomain   = zaqzaq-chat-xxx.auth.us-east-1.amazoncognito.com
ZaqzaqChatStack.ChatFunctionUrl  = https://xxxx.lambda-url.us-east-1.on.aws/
ZaqzaqChatStack.ApiUrl           = https://xxxx.execute-api.us-east-1.amazonaws.com
```

## Part 2 — Test everything with curl (before touching the app)

### 2.1 Create a test user and mint tokens

```sh
POOL_ID=<UserPoolId output>
CLIENT_ID=<UserPoolClientId output>

aws cognito-idp admin-create-user \
  --user-pool-id "$POOL_ID" --username test@example.com \
  --user-attributes Name=email,Value=test@example.com Name=email_verified,Value=true \
  --message-action SUPPRESS

aws cognito-idp admin-set-user-password \
  --user-pool-id "$POOL_ID" --username test@example.com \
  --password 'TestPass123!' --permanent

ID_TOKEN=$(aws cognito-idp initiate-auth \
  --auth-flow USER_PASSWORD_AUTH --client-id "$CLIENT_ID" \
  --auth-parameters USERNAME=test@example.com,PASSWORD='TestPass123!' \
  --query 'AuthenticationResult.IdToken' --output text)
```

That `ID_TOKEN` is exactly what the app will send — a signed JWT. Paste it
into <https://jwt.io> to see the claims (`sub` is the DynamoDB partition key).

### 2.2 Stream a chat

```sh
CHAT_URL=<ChatFunctionUrl output>

curl -N "$CHAT_URL" \
  -H "Authorization: Bearer $ID_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"mode":"ask","messages":[{"role":"user","content":"How do I say hello in Palestinian Arabic?"}]}'
```

`-N` disables curl buffering — you should see `{"type":"delta",...}` lines
appear *incrementally*, ending with `{"type":"done","remaining":19,...}`.
That trickle is the whole point of the Function URL streaming setup.

`mode` picks the system prompt (`server/src/prompts/system.ts`) and mirrors the
Translate toggle in the app: `"ask"` (toggle off) is open-ended and
conversational, `"translate"` (toggle on) translates exactly what was typed —
Arabic into English, any other language into Palestinian Arabic. It's optional and
anything unrecognised falls back to `"ask"`, so old clients keep working. Swap
it in the call above to check the strict output shape:

```sh
curl -N "$CHAT_URL" \
  -H "Authorization: Bearer $ID_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"mode":"translate","messages":[{"role":"user","content":"I miss you"}]}'
```

### 2.3 Check quota, hit the cap, get rejected

```sh
API_URL=<ApiUrl output>
curl -s "$API_URL/me" -H "Authorization: Bearer $ID_TOKEN"
# → {"plan":"free","limit":20,"used":1,"remaining":19,"resetAt":...}

# Burn the remaining quota:
for i in $(seq 1 19); do
  curl -sN "$CHAT_URL" -H "Authorization: Bearer $ID_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"messages":[{"role":"user","content":"hi"}]}' > /dev/null
done

# The 21st message should be refused BEFORE any model call:
curl -N "$CHAT_URL" -H "Authorization: Bearer $ID_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"messages":[{"role":"user","content":"hi"}]}'
# → {"type":"quota_exceeded","resetAt":...}
```

Peek at the raw counter: DynamoDB console → `zaqzaq-users` → *Explore items*.

### 2.4 Negative tests

```sh
curl -si "$CHAT_URL" -d '{"messages":[{"role":"user","content":"hi"}]}' | head -1
# → HTTP/1.1 401 (no token)
curl -s "$API_URL/me" | head -c 200
# → {"message":"Unauthorized"} (rejected by API Gateway itself)
```

### 2.5 Delete an account

Both app stores require in-app account deletion. `DELETE /me` deletes the
caller's Cognito user (so it can no longer sign in or refresh tokens), then
their usage row in DynamoDB. Both identifiers come from the verified token, so
a user can only ever delete themselves. Chat messages are never stored, so
there is nothing else to remove. Deleting an account that is already gone
still returns 204, so the app can safely retry.

```sh
curl -si -X DELETE "$API_URL/me" -H "Authorization: Bearer $ID_TOKEN" | head -1
# → HTTP/1.1 204 No Content
```

The ID token stays cryptographically valid until it expires (1 hour), so the
same token keeps working for a retry. The app discards it immediately after a
successful deletion.

> **Sign in with Apple:** Apple also asks apps to revoke the user's Apple
> tokens on deletion. Here Cognito holds those tokens, not our code, and does
> not revoke them when a user is deleted. The user can remove the app from
> *Settings → Apple ID → Sign in with Apple* on their device.

---

## Part 3 — Google sign-in

You're registering *Cognito* (not the app) as the OAuth client with Google;
Cognito brokers the rest.

1. <https://console.cloud.google.com> → create a project (e.g. `zaqzaq`).
2. **APIs & Services → OAuth consent screen**: External, fill in app name +
   support email. Add yourself as a test user while in "Testing" status.
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Type: **Web application** (yes, web — Cognito is the client, and Cognito
     is a website).
   - Authorized JavaScript origins: `https://<HostedUiDomain>`
   - Authorized redirect URIs: `https://<HostedUiDomain>/oauth2/idpresponse`
4. Copy the client ID + secret and redeploy:

```sh
cd server
source .idp-secrets     # sets GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET
npx cdk diff            # expect: GoogleIdp added, AppClient updated, domain untouched
npx cdk deploy
```

> Credentials live in `server/.idp-secrets` (gitignored via
> `server/.idp-secrets*`) rather than inline env vars, which land in your shell
> history and are gone the moment that history rotates. Google stops showing a
> client secret in full after creation, so a lost one means minting a new secret
> in the console — harmless, since only Cognito ever holds it. The Apple/Google
> *client* credentials identify your app to the IdP; they're sensitive but not
> catastrophic like a model API key.

Verify it registered without opening a browser:

```sh
aws cognito-idp list-identity-providers --user-pool-id <UserPoolId> --max-results 10
aws cognito-idp describe-user-pool-client \
  --user-pool-id <UserPoolId> --client-id <UserPoolClientId> \
  --query 'UserPoolClient.SupportedIdentityProviders'
# → ["COGNITO", "Google"]
```

## Part 4 — Sign in with Apple

Requires an Apple Developer Program membership ($99/yr — you already need it
to ship the iOS app). Apple mandates offering Sign in with Apple on iOS when
any other social login (Google) is offered, which is why it's in scope.

1. <https://developer.apple.com/account> → **Certificates, Identifiers & Profiles**.
2. **Identifiers → App ID**: make sure your app's App ID
   (`com.zaqzaq-palestinian-dictionary.app`) has the *Sign in with Apple*
   capability checked.
3. **Identifiers → + → Services ID** (this is what Cognito calls "client ID"):
   e.g. `com.zaqzaq-palestinian-dictionary.auth`. Enable *Sign in with Apple*,
   click *Configure*:
   - Primary App ID: your App ID
   - Domains: `<HostedUiDomain>`
   - Return URLs: `https://<HostedUiDomain>/oauth2/idpresponse`
4. **Keys → +**: enable *Sign in with Apple*, choose your primary App ID.
   Download the `.p8` file (**one chance only**) and note the **Key ID**.
5. Your **Team ID** is in the top-right of the developer account page.
6. Redeploy:

```sh
cd server
# Fill in the APPLE_* lines in .idp-secrets, then:
source .idp-secrets
npx cdk deploy
```

Quick sanity check for both IdPs — open in a browser:

```
https://<HostedUiDomain>/login?client_id=<UserPoolClientId>&response_type=code&scope=openid+email+profile&redirect_uri=zaqzaq%3A%2F%2Fauth
```

You should see the Hosted UI with Google/Apple buttons. (The final redirect to
`zaqzaq://auth` only resolves on a machine where the app is installed.)

---

## Part 5 — Point the app at the backend

```sh
cd ..                 # repo root
cp .env.example .env  # fill in from the CDK outputs
npm run dev:desktop   # or dev:ios-sim / dev:android
```

Platform notes for the OAuth round-trip (`zaqzaq://auth` deep link):

- **iOS / Android**: the URL scheme is registered in
  `src-tauri/gen/apple/zaqzaq_iOS/Info.plist` and
  `src-tauri/gen/android/app/src/main/AndroidManifest.xml` (already done).
  Test the link alone with:
  `xcrun simctl openurl booted "zaqzaq://auth?code=x&state=y"` /
  `adb shell am start -a android.intent.action.VIEW -d "zaqzaq://auth"`.
- **macOS dev caveat**: custom-scheme handlers are registered by the *bundled*
  app. `tauri dev` on macOS won't receive the redirect — test the full OAuth
  loop on iOS sim/Android, or with `tauri build` output. (Windows/Linux dev
  builds register at runtime and work.)
- **Plain `npm run dev` in a browser**: no Tauri APIs, so auth is disabled by
  design — the chat tab still renders for UI iteration.

## Part 6 — Fallback: Gemini

The backend can still use Google's Gemini API instead of Bedrock:

```sh
MODEL_PROVIDER=gemini npx cdk deploy
```

Only for emergencies or comparison: on Gemini's **free tier**, Google may use
prompts to improve its products and have people review them, its terms don't
allow serving users in the EEA, Switzerland or the UK, and the privacy policy
(which names Bedrock) would no longer be accurate.

### Store the Gemini key

The stack created an *empty* secret; fill it:

```sh
aws secretsmanager put-secret-value \
  --secret-id zaqzaq/gemini-api-key \
  --secret-string "YOUR_GEMINI_API_KEY"
```

> The chat Lambda caches the secret per container, so after changing the key
> either wait for containers to recycle or redeploy.

### Gemini model ID

The default is `gemini-3.5-flash-lite` — the Flash-Lite tier, chosen because
chat turns here are short (`MAX_OUTPUT_TOKENS` is 1024) and no tool calling is
wired up, so the pricier Flash tier buys nothing this backend can reach.

Model names drift. Check <https://ai.google.dev/gemini-api/docs/models> and, if
that ID is no longer current, redeploy with:

```sh
GEMINI_MODEL=<current-model> npx cdk deploy
```

Bump to the full Flash tier (currently `gemini-3.6-flash`) the same way if
answer quality on Arabic/dialect replies needs it. Avoid any `-preview` ID for
a deployed backend — those move without notice.

---

## Costs

At validation scale (say, 50 users × 20 msgs/day):

| Service | Cost driver | Expectation |
|---|---|---|
| Bedrock (Amazon Ergo 1.0) | input + output tokens (incl. hidden reasoning) | ≈ $4 per 1,000 messages |
| Lambda | requests + GB-seconds | ~free (1M req/mo free tier) |
| DynamoDB | on-demand reads/writes | pennies |
| Cognito | MAUs | free ≤ 10k MAU (Lite tier) |
| API Gateway | requests | ~free at this volume |
| Secrets Manager | $0.40/secret/mo | the Gemini fallback key; $0 once deleted |

Set a **billing alarm**: Console → Billing → Budgets → create a $5/mo budget
with an email alert. Do this today; it's the single best AWS habit.

## Teardown

```sh
npx cdk destroy
```

Removes everything (the user pool and table are set to `DESTROY` for dev).
Delete the Google/Apple OAuth clients in their consoles separately.

## Local development

```sh
npm test            # quota + provider-mapping unit tests (vitest)
npm run typecheck   # tsc
npx cdk synth       # render CloudFormation without deploying
npx cdk diff        # preview what a deploy would change — always run before deploy
```
