import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/utils/markdown';

describe('renderMarkdown', () => {
    it('renders bold and italic', () => {
        expect(renderMarkdown('**bold** and *italic*')).toBe(
            '<p><strong>bold</strong> and <em>italic</em></p>',
        );
        expect(renderMarkdown('__bold__ and _italic_')).toBe(
            '<p><strong>bold</strong> and <em>italic</em></p>',
        );
    });

    it('emphasises Arabic runs', () => {
        expect(renderMarkdown('Say **شو بتحب**')).toBe('<p>Say <strong>شو بتحب</strong></p>');
    });

    it('leaves unmatched and mid-word delimiters alone', () => {
        expect(renderMarkdown('**unclosed')).toBe('<p>**unclosed</p>');
        expect(renderMarkdown('2 * 3 * 4')).toBe('<p>2 * 3 * 4</p>');
        expect(renderMarkdown('bayt_il_ahel')).toBe('<p>bayt_il_ahel</p>');
    });

    it('escapes HTML', () => {
        expect(renderMarkdown('<script>alert(1)</script>')).toBe(
            '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>',
        );
        expect(renderMarkdown('**<b>**')).toBe('<p><strong>&lt;b&gt;</strong></p>');
    });

    it('renders inline code without parsing its contents', () => {
        expect(renderMarkdown('use `**not bold**`')).toBe(
            '<p>use <code>**not bold**</code></p>',
        );
    });

    it('renders fenced code blocks', () => {
        expect(renderMarkdown('```js\nconst a = 1;\n```')).toBe(
            '<pre><code>const a = 1;</code></pre>',
        );
    });

    it('renders headings, lists and quotes', () => {
        expect(renderMarkdown('# Title')).toBe('<h3>Title</h3>');
        expect(renderMarkdown('- one\n- two')).toBe('<ul><li>one</li><li>two</li></ul>');
        expect(renderMarkdown('1. one\n2. two')).toBe('<ol><li>one</li><li>two</li></ol>');
        expect(renderMarkdown('> quoted')).toBe('<blockquote><p>quoted</p></blockquote>');
        expect(renderMarkdown('---')).toBe('<hr>');
    });

    it('splits paragraphs on blank lines and keeps soft breaks', () => {
        expect(renderMarkdown('one\ntwo\n\nthree')).toBe('<p>one<br>two</p><p>three</p>');
    });

    it('only links navigable schemes', () => {
        expect(renderMarkdown('[docs](https://example.com)')).toBe(
            '<p><a href="https://example.com">docs</a></p>',
        );
        expect(renderMarkdown('[x](javascript:alert(1))')).toBe('<p>[x](javascript:alert(1))</p>');
    });

    it('handles partially streamed text', () => {
        expect(renderMarkdown('it says **hel')).toBe('<p>it says **hel</p>');
        expect(renderMarkdown('```js\nconst a')).toBe('<pre><code>const a</code></pre>');
    });

    it('returns nothing for empty input', () => {
        expect(renderMarkdown('')).toBe('');
    });
});
