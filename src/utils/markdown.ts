/**
 * Minimal, dependency-free Markdown renderer for chat messages.
 *
 * Only the subset the model actually produces is supported: bold, italic, inline
 * code, fenced code blocks, headings, bullet/numbered lists, blockquotes,
 * horizontal rules and links. Everything else is passed through as text.
 *
 * The input is escaped before any markup is emitted, so the result is safe to
 * hand to `v-html`. It is also tolerant of half-finished input, since replies
 * are rendered while they stream in — an unclosed `**` stays literal until its
 * partner arrives.
 */

const ESCAPES: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
};

function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, char => ESCAPES[char]);
}

/** Word characters, for the intra-word `_` rule below (Arabic script included). */
function isWordChar(char: string | undefined): boolean {
    return char !== undefined && /[\p{L}\p{N}_]/u.test(char);
}

/** Only navigable schemes get to be links; anything else renders as plain text. */
function safeUrl(url: string): string | null {
    const trimmed = url.trim();
    return /^(https?:\/\/|mailto:)/i.test(trimmed) ? trimmed : null;
}

/**
 * Renders the inline span of a single block: code, links, bold, italic.
 * Delimiters that never close are emitted literally.
 */
function renderInline(src: string): string {
    let out = '';
    let i = 0;

    while (i < src.length) {
        const char = src[i];

        // `code` — the innermost construct, so nothing inside it is parsed.
        if (char === '`') {
            const fence = /^`+/.exec(src.slice(i))![0];
            const close = src.indexOf(fence, i + fence.length);
            if (close !== -1) {
                const code = src.slice(i + fence.length, close);
                out += `<code>${escapeHtml(code)}</code>`;
                i = close + fence.length;
                continue;
            }
        }

        // [label](url)
        if (char === '[') {
            const link = /^\[([^\]\n]*)\]\(([^)\s]+)\)/.exec(src.slice(i));
            const href = link ? safeUrl(link[2]) : null;
            if (link && href) {
                out += `<a href="${escapeHtml(href)}">${renderInline(link[1])}</a>`;
                i += link[0].length;
                continue;
            }
        }

        // **bold** / __bold__ / *italic* / _italic_
        if (char === '*' || char === '_') {
            const run = src[i + 1] === char ? 2 : 1;
            const delimiter = char.repeat(run);
            const closed = findCloser(src, i + run, char, run);
            if (closed !== -1) {
                const tag = run === 2 ? 'strong' : 'em';
                out += `<${tag}>${renderInline(src.slice(i + run, closed))}</${tag}>`;
                i = closed + run;
                continue;
            }
            out += escapeHtml(delimiter);
            i += run;
            continue;
        }

        out += escapeHtml(char);
        i += 1;
    }

    return out;
}

/**
 * Finds the closing delimiter for an emphasis run opened at `start`, or -1.
 * The opener must not be followed by a space and the closer must not be
 * preceded by one, so `2 * 3 * 4` stays arithmetic. `_` additionally may not
 * sit inside a word, which keeps snake_case and transliterations intact.
 */
function findCloser(src: string, start: number, char: string, run: number): number {
    if (start >= src.length || /\s/.test(src[start])) return -1;
    if (char === '_' && isWordChar(src[start - run - 1])) return -1;

    const delimiter = char.repeat(run);
    for (let i = start + 1; i < src.length; i += 1) {
        if (!src.startsWith(delimiter, i)) continue;
        if (src[i + run] === char) continue; // part of a longer run
        if (/\s/.test(src[i - 1])) continue;
        if (char === '_' && isWordChar(src[i + run])) continue;
        return i;
    }
    return -1;
}

const HEADING = /^(#{1,6})\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*\d+[.)]\s+(.*)$/;
const QUOTE = /^\s*>\s?(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const FENCE = /^\s*(```|~~~)/;

/** Renders Markdown to HTML. The output is escaped and safe for `v-html`. */
export function renderMarkdown(src: string): string {
    if (!src) return '';

    const lines = src.replace(/\r\n?/g, '\n').split('\n');
    const blocks: string[] = [];
    let paragraph: string[] = [];

    // Paragraphs accumulate until something else interrupts them; single
    // newlines inside one become <br>, the way chat clients tend to behave.
    const flushParagraph = () => {
        if (paragraph.length) {
            blocks.push(`<p>${paragraph.map(renderInline).join('<br>')}</p>`);
            paragraph = [];
        }
    };

    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];

        if (FENCE.test(line)) {
            flushParagraph();
            const fence = FENCE.exec(line)![1];
            const code: string[] = [];
            i += 1;
            while (i < lines.length && !lines[i].trimStart().startsWith(fence)) {
                code.push(lines[i]);
                i += 1;
            }
            blocks.push(`<pre><code>${escapeHtml(code.join('\n'))}</code></pre>`);
            continue;
        }

        if (!line.trim()) {
            flushParagraph();
            continue;
        }

        if (RULE.test(line)) {
            flushParagraph();
            blocks.push('<hr>');
            continue;
        }

        const heading = HEADING.exec(line);
        if (heading) {
            flushParagraph();
            // Bubbles are small: flatten the scale so h1 doesn't tower over the chat.
            const level = Math.min(heading[1].length + 2, 6);
            blocks.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
            continue;
        }

        if (BULLET.test(line) || ORDERED.test(line)) {
            flushParagraph();
            const ordered = !BULLET.test(line);
            const pattern = ordered ? ORDERED : BULLET;
            const items: string[] = [];
            while (i < lines.length && pattern.test(lines[i])) {
                items.push(`<li>${renderInline(pattern.exec(lines[i])![1])}</li>`);
                i += 1;
            }
            i -= 1;
            const tag = ordered ? 'ol' : 'ul';
            blocks.push(`<${tag}>${items.join('')}</${tag}>`);
            continue;
        }

        if (QUOTE.test(line)) {
            flushParagraph();
            const quoted: string[] = [];
            while (i < lines.length && QUOTE.test(lines[i])) {
                quoted.push(QUOTE.exec(lines[i])![1]);
                i += 1;
            }
            i -= 1;
            blocks.push(`<blockquote>${renderMarkdown(quoted.join('\n'))}</blockquote>`);
            continue;
        }

        paragraph.push(line);
    }

    flushParagraph();
    return blocks.join('');
}
