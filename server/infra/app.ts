import * as cdk from 'aws-cdk-lib';
import { ZaqzaqChatStack } from './ZaqzaqChatStack.js';

const app = new cdk.App();

new ZaqzaqChatStack(app, 'ZaqzaqChatStack', {
    // Uses whatever account/region your AWS CLI credentials point at.
    env: {
        account: process.env.CDK_DEFAULT_ACCOUNT,
        region: process.env.CDK_DEFAULT_REGION,
    },
    description: 'zaqzaq AI chat backend: Cognito + DynamoDB + streaming chat Lambda + /me API',
});
