import { describe, expect, it } from 'vitest';
import { extractGeminiText, toGeminiRequest } from '../src/providers/GeminiProvider.js';
import type { ChatTurn } from '../src/providers/ModelProvider.js';

describe('toGeminiRequest', () => {
    const messages: ChatTurn[] = [
        { role: 'user', content: 'How do I say hello?' },
        { role: 'assistant', content: 'مرحبا — marhaba.' },
        { role: 'user', content: 'And goodbye?' },
    ];

    it('maps the system prompt into systemInstruction', () => {
        const req = toGeminiRequest('You are a translator.', messages, 1024);
        expect(req.systemInstruction).toEqual({ parts: [{ text: 'You are a translator.' }] });
    });

    it('renames the assistant role to "model" (Gemini convention)', () => {
        const req = toGeminiRequest('sys', messages, 1024);
        expect(req.contents.map(c => c.role)).toEqual(['user', 'model', 'user']);
    });

    it('preserves message content and order', () => {
        const req = toGeminiRequest('sys', messages, 1024);
        expect(req.contents.map(c => c.parts[0].text)).toEqual([
            'How do I say hello?',
            'مرحبا — marhaba.',
            'And goodbye?',
        ]);
    });

    it('threads maxOutputTokens into generationConfig', () => {
        const req = toGeminiRequest('sys', messages, 512);
        expect(req.generationConfig.maxOutputTokens).toBe(512);
    });
});

describe('extractGeminiText', () => {
    it('pulls text out of a streaming chunk', () => {
        const chunk = {
            candidates: [
                { content: { role: 'model', parts: [{ text: 'يلا' }, { text: ' يا حبيبي' }] } },
            ],
        };
        expect(extractGeminiText(chunk)).toBe('يلا يا حبيبي');
    });

    it('returns empty string for finish/metadata chunks without parts', () => {
        expect(extractGeminiText({ candidates: [{ finishReason: 'STOP' }] })).toBe('');
        expect(extractGeminiText({ usageMetadata: { totalTokenCount: 42 } })).toBe('');
        expect(extractGeminiText(undefined)).toBe('');
    });

    it('ignores non-text parts defensively', () => {
        const chunk = {
            candidates: [{ content: { parts: [{ text: 'ok' }, { inlineData: {} }] } }],
        };
        expect(extractGeminiText(chunk)).toBe('ok');
    });
});
