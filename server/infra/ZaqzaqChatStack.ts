import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { fileURLToPath } from 'node:url';

/**
 * How long Lambda logs are kept. They never contain emails or chat text, only
 * random account IDs and errors, but the account-deletion page promises they
 * expire, so this is a commitment: keep site/account-deletion in sync.
 * `logRetention` (rather than an explicit LogGroup) because the log groups
 * already exist from earlier deploys; it sets retention on them in place.
 */
const LOG_RETENTION = logs.RetentionDays.ONE_MONTH;

/**
 * The chat model: a Bedrock inference profile ID. Defaults to Claude Haiku 4.5
 * routed within the US (keep in step with DEFAULT_BEDROCK_MODEL_ID in
 * src/providers/BedrockProvider.ts). Override with BEDROCK_MODEL_ID at deploy.
 */
const BEDROCK_MODEL_ID = process.env.BEDROCK_MODEL_ID || 'us.anthropic.claude-haiku-4-5-20251001-v1:0';

const src = (rel: string) => fileURLToPath(new URL(`../src/${rel}`, import.meta.url));

/**
 * The whole chat backend in one stack:
 *
 *   Cognito User Pool (+ Hosted UI, Apple/Google federation)  → who is the user
 *   DynamoDB Users table                                      → how much have they used
 *   Chat Lambda + Function URL (RESPONSE_STREAM)              → streaming model proxy
 *   HTTP API + JWT authorizer → /me Lambdas                   → quota display + account deletion
 *   Secrets Manager                                           → Gemini API key (dropped once on Bedrock)
 *
 * Apple/Google IdPs are attached only when their credentials are present in
 * the environment at deploy time, so the stack deploys cleanly before you've
 * completed the OAuth console setup (see server/README.md).
 */
export class ZaqzaqChatStack extends cdk.Stack {
    constructor(scope: Construct, id: string, props?: cdk.StackProps) {
        super(scope, id, props);

        // ------------------------------------------------------------------
        // 1. Auth — Cognito User Pool
        // ------------------------------------------------------------------
        const userPool = new cognito.UserPool(this, 'UserPool', {
            userPoolName: 'zaqzaq-users',
            selfSignUpEnabled: true,
            signInAliases: { email: true },
            autoVerify: { email: true },
            standardAttributes: {
                email: { required: true, mutable: true },
            },
            passwordPolicy: {
                minLength: 8,
                requireDigits: false,
                requireSymbols: false,
                requireUppercase: false,
                requireLowercase: false,
            },
            // Dev-friendly: `cdk destroy` removes the pool. Switch to RETAIN
            // before real users exist.
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        // Hosted UI needs a globally-unique-per-region domain prefix.
        const domainPrefix =
            this.node.tryGetContext('cognitoDomainPrefix') ?? 'zaqzaq-chat';
        const domain = userPool.addDomain('HostedUiDomain', {
            cognitoDomain: { domainPrefix },
        });

        // --- Federated identity providers (attached only when configured) ---
        const supportedIdps: cognito.UserPoolClientIdentityProvider[] = [
            cognito.UserPoolClientIdentityProvider.COGNITO,
        ];
        const idpConstructs: Construct[] = [];

        if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
            const google = new cognito.UserPoolIdentityProviderGoogle(this, 'GoogleIdp', {
                userPool,
                clientId: process.env.GOOGLE_CLIENT_ID,
                clientSecretValue: cdk.SecretValue.unsafePlainText(
                    process.env.GOOGLE_CLIENT_SECRET,
                ),
                scopes: ['openid', 'email', 'profile'],
                attributeMapping: {
                    email: cognito.ProviderAttribute.GOOGLE_EMAIL,
                },
            });
            supportedIdps.push(cognito.UserPoolClientIdentityProvider.GOOGLE);
            idpConstructs.push(google);
        }

        if (
            process.env.APPLE_SERVICES_ID &&
            process.env.APPLE_TEAM_ID &&
            process.env.APPLE_KEY_ID &&
            process.env.APPLE_PRIVATE_KEY
        ) {
            const apple = new cognito.UserPoolIdentityProviderApple(this, 'AppleIdp', {
                userPool,
                clientId: process.env.APPLE_SERVICES_ID,
                teamId: process.env.APPLE_TEAM_ID,
                keyId: process.env.APPLE_KEY_ID,
                privateKey: process.env.APPLE_PRIVATE_KEY,
                scopes: ['email', 'name'],
                attributeMapping: {
                    email: cognito.ProviderAttribute.APPLE_EMAIL,
                },
            });
            supportedIdps.push(cognito.UserPoolClientIdentityProvider.APPLE);
            idpConstructs.push(apple);
        }

        // App client: public client (no secret — a mobile app can't keep one),
        // Authorization Code + PKCE, custom-scheme redirect into the Tauri app.
        const appClient = userPool.addClient('AppClient', {
            userPoolClientName: 'zaqzaq-app',
            generateSecret: false,
            // USER_PASSWORD_AUTH lets you mint tokens from the CLI for curl
            // testing before the OAuth flow is wired up.
            authFlows: { userPassword: true },
            oAuth: {
                flows: { authorizationCodeGrant: true },
                scopes: [
                    cognito.OAuthScope.OPENID,
                    cognito.OAuthScope.EMAIL,
                    cognito.OAuthScope.PROFILE,
                ],
                callbackUrls: ['zaqzaq://auth', 'http://localhost:1420/auth/callback'],
                logoutUrls: ['zaqzaq://auth', 'http://localhost:1420/auth/callback'],
            },
            supportedIdentityProviders: supportedIdps,
            accessTokenValidity: cdk.Duration.hours(1),
            idTokenValidity: cdk.Duration.hours(1),
            refreshTokenValidity: cdk.Duration.days(90),
        });
        // The client must be created after the IdPs it references.
        for (const idp of idpConstructs) appClient.node.addDependency(idp);

        // ------------------------------------------------------------------
        // 2. Usage metering — DynamoDB Users table
        // ------------------------------------------------------------------
        const usersTable = new dynamodb.Table(this, 'UsersTable', {
            tableName: 'zaqzaq-users',
            partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
            // On-demand: no capacity planning, pennies at validation scale.
            billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });

        // ------------------------------------------------------------------
        // 3. Secrets — Gemini API key (unneeded once on Bedrock: IAM replaces it)
        // ------------------------------------------------------------------
        // Kept as a fallback (MODEL_PROVIDER=gemini) while Bedrock settles in;
        // the chat Lambda only reads it when that provider is selected.
        const geminiSecret = new secretsmanager.Secret(this, 'GeminiApiKey', {
            secretName: 'zaqzaq/gemini-api-key',
            description:
                'Google AI Studio API key for Gemini. Set the value with: ' +
                'aws secretsmanager put-secret-value --secret-id zaqzaq/gemini-api-key --secret-string YOUR_KEY',
        });

        // ------------------------------------------------------------------
        // 4. Chat proxy — Lambda with a streaming Function URL
        // ------------------------------------------------------------------
        const chatFn = new NodejsFunction(this, 'ChatFn', {
            functionName: 'zaqzaq-chat',
            logRetention: LOG_RETENTION,
            entry: src('handlers/chat.ts'),
            runtime: lambda.Runtime.NODEJS_22_X,
            memorySize: 512,
            timeout: cdk.Duration.minutes(2),
            environment: {
                TABLE_NAME: usersTable.tableName,
                GEMINI_SECRET_ARN: geminiSecret.secretArn,
                USER_POOL_ID: userPool.userPoolId,
                USER_POOL_CLIENT_ID: appClient.userPoolClientId,
                MODEL_PROVIDER: process.env.MODEL_PROVIDER ?? 'bedrock',
                GEMINI_MODEL: process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite',
                BEDROCK_MODEL_ID: BEDROCK_MODEL_ID,
                FREE_DAILY_LIMIT: process.env.FREE_DAILY_LIMIT ?? '20',
                MAX_OUTPUT_TOKENS: process.env.MAX_OUTPUT_TOKENS ?? '1024',
            },
        });

        // Least-privilege IAM: exactly the table and the secret, nothing else.
        usersTable.grantReadWriteData(chatFn);
        geminiSecret.grantRead(chatFn);
        // Bedrock: only the one model. A `us.` inference profile routes each
        // request to the model in one of several US regions, so the role needs
        // the profile itself plus the underlying model in every region.
        const foundationModelId = BEDROCK_MODEL_ID.replace(/^(us|global)\./, '');
        chatFn.addToRolePolicy(
            new iam.PolicyStatement({
                actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
                resources: [
                    `arn:aws:bedrock:${this.region}:${this.account}:inference-profile/${BEDROCK_MODEL_ID}`,
                    `arn:aws:bedrock:*::foundation-model/${foundationModelId}`,
                ],
            }),
        );

        // RESPONSE_STREAM is the whole point: tokens flush to the client as
        // they arrive instead of buffering the full reply.
        const chatUrl = chatFn.addFunctionUrl({
            authType: lambda.FunctionUrlAuthType.NONE, // auth = JWT inside the handler
            invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
            cors: {
                allowedOrigins: ['*'],
                allowedMethods: [lambda.HttpMethod.POST],
                allowedHeaders: ['authorization', 'content-type'],
            },
        });

        // ------------------------------------------------------------------
        // 5. Non-streaming endpoints — HTTP API with a managed JWT authorizer
        // ------------------------------------------------------------------
        const meFn = new NodejsFunction(this, 'MeFn', {
            functionName: 'zaqzaq-me',
            logRetention: LOG_RETENTION,
            entry: src('handlers/me.ts'),
            runtime: lambda.Runtime.NODEJS_22_X,
            memorySize: 256,
            timeout: cdk.Duration.seconds(10),
            environment: {
                TABLE_NAME: usersTable.tableName,
                FREE_DAILY_LIMIT: process.env.FREE_DAILY_LIMIT ?? '20',
            },
        });
        usersTable.grantReadData(meFn);

        // Account deletion (required by both app stores). Kept apart from MeFn
        // so the read-only quota endpoint never holds delete permissions.
        const deleteMeFn = new NodejsFunction(this, 'DeleteMeFn', {
            functionName: 'zaqzaq-delete-me',
            logRetention: LOG_RETENTION,
            entry: src('handlers/deleteMe.ts'),
            runtime: lambda.Runtime.NODEJS_22_X,
            memorySize: 256,
            timeout: cdk.Duration.seconds(10),
            environment: {
                TABLE_NAME: usersTable.tableName,
                USER_POOL_ID: userPool.userPoolId,
            },
        });
        // Least privilege: delete one item from this table, one user from this pool.
        deleteMeFn.addToRolePolicy(
            new iam.PolicyStatement({
                actions: ['dynamodb:DeleteItem'],
                resources: [usersTable.tableArn],
            }),
        );
        deleteMeFn.addToRolePolicy(
            new iam.PolicyStatement({
                actions: ['cognito-idp:AdminDeleteUser'],
                resources: [userPool.userPoolArn],
            }),
        );

        const httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
            apiName: 'zaqzaq-api',
            corsPreflight: {
                allowOrigins: ['*'],
                allowMethods: [apigwv2.CorsHttpMethod.GET, apigwv2.CorsHttpMethod.DELETE],
                allowHeaders: ['authorization', 'content-type'],
            },
        });

        // API Gateway validates the Cognito JWT before the Lambda ever runs.
        const jwtAuthorizer = new HttpJwtAuthorizer(
            'CognitoJwt',
            `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`,
            { jwtAudience: [appClient.userPoolClientId] },
        );

        httpApi.addRoutes({
            path: '/me',
            methods: [apigwv2.HttpMethod.GET],
            integration: new HttpLambdaIntegration('MeIntegration', meFn),
            authorizer: jwtAuthorizer,
        });

        httpApi.addRoutes({
            path: '/me',
            methods: [apigwv2.HttpMethod.DELETE],
            integration: new HttpLambdaIntegration('DeleteMeIntegration', deleteMeFn),
            authorizer: jwtAuthorizer,
        });

        // Reserved for the future paid tier:
        // POST /iap-webhook → verify store receipt → flip plan/entitlement in DynamoDB.

        // ------------------------------------------------------------------
        // Outputs — everything the client's .env needs
        // ------------------------------------------------------------------
        new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
        new cdk.CfnOutput(this, 'UserPoolClientId', { value: appClient.userPoolClientId });
        new cdk.CfnOutput(this, 'HostedUiDomain', {
            value: `${domainPrefix}.auth.${this.region}.amazoncognito.com`,
        });
        new cdk.CfnOutput(this, 'ChatFunctionUrl', { value: chatUrl.url });
        new cdk.CfnOutput(this, 'ApiUrl', { value: httpApi.apiEndpoint });
        new cdk.CfnOutput(this, 'GeminiSecretName', { value: 'zaqzaq/gemini-api-key' });

        // Silence the unused-variable lint for domain (kept for clarity above).
        void domain;
    }
}
