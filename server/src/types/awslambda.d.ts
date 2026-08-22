import type { Writable } from 'node:stream';

/**
 * The `awslambda` global is injected by the AWS Lambda managed Node.js
 * runtime — it is not an npm package, so we declare its shape here.
 * streamifyResponse is what enables token-by-token response streaming over a
 * Lambda Function URL (API Gateway would buffer the whole response instead).
 */
declare global {
    namespace awslambda {
        interface ResponseStream extends Writable {
            setContentType(contentType: string): void;
        }

        function streamifyResponse(
            handler: (
                event: any,
                responseStream: ResponseStream,
                context: any,
            ) => Promise<void>,
        ): unknown;

        namespace HttpResponseStream {
            function from(
                stream: ResponseStream,
                metadata: {
                    statusCode?: number;
                    headers?: Record<string, string>;
                },
            ): ResponseStream;
        }
    }
}

export {};
