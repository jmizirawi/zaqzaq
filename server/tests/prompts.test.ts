import { describe, expect, it } from 'vitest';
import {
    ASK_SYSTEM_PROMPT,
    TRANSLATE_SYSTEM_PROMPT,
    systemPromptFor,
} from '../src/prompts/system.js';

describe('systemPromptFor', () => {
    it('picks the prompt for each known mode', () => {
        expect(systemPromptFor('ask')).toBe(ASK_SYSTEM_PROMPT);
        expect(systemPromptFor('translate')).toBe(TRANSLATE_SYSTEM_PROMPT);
    });

    it('falls back to ask for anything else, so old clients keep working', () => {
        for (const mode of [undefined, null, '', 'Translate', 'chat', 42, {}]) {
            expect(systemPromptFor(mode)).toBe(ASK_SYSTEM_PROMPT);
        }
    });
});
