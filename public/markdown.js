/**
 * Lightweight Markdown renderer — no dependencies.
 * Handles: headings, bold, italic, inline code, code blocks with language,
 * links, unordered/ordered lists, blockquotes, horizontal rules, tables,
 * task lists, images, paragraphs.
 */
import { t } from './i18n.js';
import { parseFileRef, replaceFileRefsInText } from './file-refs.js';

export function renderMarkdown(text) {
  if (!text) return '';

  // Normalize line endings
  text = text.replace(/\r\n/g, '\n');

  // Extract fenced code blocks first to protect their contents from the inline
  // formatter. Accept both backtick and tilde fences, optional indentation,
  // language attributes, CRLF, and a closing fence at end-of-input. The old
  // `\n...``` regex missed valid fences emitted in incremental/final frames.
  const codeBlocks = [];
  text = text.replace(/^ {0,3}(`{3,}|~{3,})[ \t]*([^\r\n]*)\r?\n([\s\S]*?)^[ \t]*\1[ \t]*(?:\r?\n|$)/gm, (_, fence, info, code) => {
    const idx = codeBlocks.length;
    const language = String(info || '').trim().split(/[ \t]+/, 1)[0] || '';
    codeBlocks.push({ lang: language, code: code.replace(/\r\n/g, '\n').replace(/\n$/, '') });
    // The regex consumes the closing fence's newline. Restore a block boundary
    // so following prose cannot stick to the placeholder and disappear.
    return `%%CODEBLOCK_${idx}%%\n`;
  });

  // A provider may finish on an incomplete fence (or the browser may receive
  // the final frame before the synthetic streaming close is painted). Do not
  // discard that text: treat the remainder as a code block too.
  text = text.replace(/^ {0,3}(`{3,}|~{3,})[ \t]*([^\r\n]*)\r?\n([\s\S]*)$/m, (_, fence, info, code) => {
    const idx = codeBlocks.length;
    const language = String(info || '').trim().split(/[ \t]+/, 1)[0] || '';
    codeBlocks.push({ lang: language, code: String(code || '').replace(/\r\n/g, '\n').replace(/\n$/, '') });
    return `%%CODEBLOCK_${idx}%%`;
  });


  // Extract standalone display math blocks ($$...$$ on their own lines).
  // Multiline ^/$ match only when $$ is alone on a line (with optional whitespace).
  // Inline/same-line $$...$$ is left for renderInline() to protect.
  const displayMath = [];
  text = text.replace(/^[ \t]*\$\$[ \t]*\n([\s\S]*?)\n[ \t]*\$\$[ \t]*$/gm, (fullMatch, math) => {
    const idx = displayMath.length;
    displayMath.push(math.trim());
    return `%%DMATH_${idx}%%`;
  });

  // Split into lines and process block-level elements
  const lines = text.split('\n');
  let html = '';
  // Open lists, outermost first. Each entry keeps its <li> open so a more
  // indented item can nest inside it.
  const listStack = [];
  let inBlockquote = false;
  let blockquoteLines = [];

  function flushBlockquote() {
    if (inBlockquote) {
      html += '<blockquote>' + blockquoteLines.map(l => renderInline(l)).join('<br>') + '</blockquote>';
      inBlockquote = false;
      blockquoteLines = [];
    }
  }

  function closeList() {
    html += `</li></${listStack.pop().type}>`;
  }

  function flushList() {
    while (listStack.length) closeList();
  }

  function openList(type, indent, { start = 1, task = false } = {}) {
    if (type === 'ol') html += start !== 1 ? `<ol start="${start}">` : '<ol>';
    else html += task ? '<ul class="task-list">' : '<ul>';
    listStack.push({ type, indent });
  }

  // One list item of any kind. Nesting follows indentation: two or more
  // spaces deeper than the current item starts a list inside it.
  function listItem(type, indentText, body, options = {}) {
    const indent = indentText.replace(/\t/g, '    ').length;
    if (listStack.length === 0) {
      openList(type, indent, options);
    } else if (indent >= listStack[listStack.length - 1].indent + 2) {
      openList(type, indent, options);
    } else {
      while (listStack.length > 1 && indent < listStack[listStack.length - 1].indent) closeList();
      const top = listStack[listStack.length - 1];
      if (top.type !== type) {
        closeList();
        openList(type, indent, options);
      } else {
        html += '</li>';
      }
    }
    html += body;
  }

  // Check if a line is a table separator (e.g. |---|---|)
  function isTableSeparator(line) {
    return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
  }

  // Check if a line looks like a table row
  function isTableRow(line) {
    return line.trim().startsWith('|') && line.trim().endsWith('|');
  }

  // Parse alignment from separator row
  function parseAlignments(line) {
    return line.split('|').filter(c => c.trim()).map(cell => {
      const trimmed = cell.trim();
      if (trimmed.startsWith(':') && trimmed.endsWith(':')) return 'center';
      if (trimmed.endsWith(':')) return 'right';
      return 'left';
    });
  }

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];

    // Display math placeholder
    const dmathMatch = line.match(/^%%DMATH_(\d+)%%$/);
    if (dmathMatch) {
      flushList();
      flushBlockquote();
      const math = displayMath[parseInt(dmathMatch[1])];
      html += `<div class="math math-display">$$${escapeHtml(math)}$$</div>`;
      continue;
    }

    // Code block placeholder
    const codeMatch = line.match(/^%%CODEBLOCK_(\d+)%%$/);
    if (codeMatch) {
      flushList();
      flushBlockquote();
      const block = codeBlocks[parseInt(codeMatch[1])];
      const langLabel = block.lang || 'code';
      html += `<div class="code-block-wrapper">`;
      html += `<div class="code-block-header"><span>${escapeHtml(langLabel)}</span><button class="copy-btn" data-i18n="copyCode" onclick="copyCode(this)">${escapeHtml(t('copyCode'))}</button></div>`;
      html += `<pre><code${block.lang ? ` data-lang="${escapeHtml(block.lang)}"` : ''}>${escapeHtml(block.code)}</code></pre></div>`;
      continue;
    }

    // Table detection: look ahead for header + separator pattern
    if (isTableRow(line) && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flushList();
      flushBlockquote();

      const alignments = parseAlignments(lines[i + 1]);

      // Parse header
      const headerCells = line.split('|').filter(c => c.trim() !== '' || line.trim() === '|');
      // More robust: split between first and last pipe
      const headerRow = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|');

      html += '<div class="table-wrapper"><table><thead><tr>';
      headerRow.forEach((cell, idx) => {
        const align = alignments[idx] || 'left';
        html += `<th style="text-align:${align}">${renderInline(cell.trim())}</th>`;
      });
      html += '</tr></thead><tbody>';

      // Skip separator
      i += 2;

      // Parse body rows
      while (i < lines.length && isTableRow(lines[i])) {
        const rowCells = lines[i].trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
        html += '<tr>';
        rowCells.forEach((cell, idx) => {
          const align = alignments[idx] || 'left';
          html += `<td style="text-align:${align}">${renderInline(cell.trim())}</td>`;
        });
        html += '</tr>';
        i++;
      }

      html += '</tbody></table></div>';
      i--; // back up since the for loop will increment
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushList();
      flushBlockquote();
      html += '<hr>';
      continue;
    }

    // Headings
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      flushList();
      flushBlockquote();
      const level = headingMatch[1].length;
      html += `<h${level}>${renderInline(headingMatch[2])}</h${level}>`;
      continue;
    }

    // Blockquote — handle `>` with or without trailing space, and empty `>` lines
    if (/^>\s?/.test(line)) {
      flushList();
      if (!inBlockquote) { inBlockquote = true; blockquoteLines = []; }
      const content = line.replace(/^>\s?/, '');
      if (content === '') {
        // Empty blockquote line acts as paragraph break within quote
        blockquoteLines.push('');
      } else {
        blockquoteLines.push(content);
      }
      continue;
    } else if (inBlockquote) {
      flushBlockquote();
    }

    // Task list (must check before regular list)
    const taskMatch = line.match(/^(\s*)[*\-+]\s+\[([ xX])\]\s+(.+)$/);
    if (taskMatch) {
      flushBlockquote();
      const checked = taskMatch[2] !== ' ';
      listItem('ul', taskMatch[1], `<li class="task-list-item"><input type="checkbox" disabled ${checked ? 'checked' : ''}> ${renderInline(taskMatch[3])}`, { task: true });
      continue;
    }

    // Unordered list
    const ulMatch = line.match(/^(\s*)[*\-+]\s+(.+)$/);
    if (ulMatch) {
      flushBlockquote();
      listItem('ul', ulMatch[1], `<li>${renderInline(ulMatch[2])}`);
      continue;
    }

    // Ordered list. The first number is kept, so a list that resumes after a
    // blank line or a code block continues counting instead of restarting at 1.
    const olMatch = line.match(/^(\s*)(\d{1,9})\.\s+(.+)$/);
    if (olMatch) {
      flushBlockquote();
      listItem('ol', olMatch[1], `<li>${renderInline(olMatch[3])}`, { start: Number(olMatch[2]) });
      continue;
    }

    // Close list if we're out of list items
    flushList();

    // Empty line
    if (line.trim() === '') {
      continue;
    }

    // Regular paragraph
    html += `<p>${renderInline(line)}</p>`;
  }

  // Close any open blocks
  flushList();
  flushBlockquote();

  return html;
}

/**
 * Lightweight user-message renderer — inline formatting + blockquotes only.
 * Preserves whitespace/newlines for everything else.
 */
export function renderUserMarkdown(text) {
  if (!text) return '';
  text = text.replace(/\r\n/g, '\n');

  const lines = text.split('\n');
  let html = '';
  let inBlockquote = false;
  let bqLines = [];

  function flushBq() {
    if (inBlockquote) {
      html += '<blockquote>' + bqLines.map(l => renderInline(l)).join('<br>') + '</blockquote>';
      inBlockquote = false;
      bqLines = [];
    }
  }

  for (const line of lines) {
    if (/^>\s?/.test(line)) {
      if (!inBlockquote) { inBlockquote = true; bqLines = []; }
      bqLines.push(line.replace(/^>\s?/, ''));
      continue;
    }
    flushBq();
    html += renderInline(line) + '\n';
  }
  flushBq();

  return html.replace(/\n$/, '');
}

function fileRefLink(ref, label) {
  const line = ref.line ? ` data-line="${ref.line}"` : '';
  const end = ref.endLine ? ` data-end-line="${ref.endLine}"` : '';
  return `<a class="file-ref" href="#" role="button" data-file-ref="${escapeAttribute(ref.path)}"${line}${end}>${escapeHtml(label)}</a>`;
}

function renderInline(source) {
  // Escape untrusted model/user text before adding the small HTML subset Tau
  // owns. Placeholders keep code, math, links, and images out of later regexes.
  const protectedHtml = [];
  const protect = (html) => {
    const idx = protectedHtml.length;
    protectedHtml.push(html);
    return `\u0002TAU${idx}\u0003`;
  };

  let text = String(source ?? '');
  text = text.replace(/`([^`]+)`/g, (_, code) => {
    // A code span that names a file opens it in the viewer.
    const ref = parseFileRef(code);
    return protect(ref ? `<code>${fileRefLink(ref, code)}</code>` : `<code>${escapeHtml(code)}</code>`);
  });
  text = text.replace(/\$\$([\s\S]*?)\$\$/g, (match) => protect(escapeHtml(match)));
  text = text.replace(/\$(?=[^\d\s])[^$\n]+?(?<=\S)\$/g, (match) => protect(escapeHtml(match)));

  text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (match, alt, rawUrl) => {
    const url = safeMarkdownUrl(rawUrl, true);
    if (!url) return escapeHtml(match);
    return protect(`<img src="${escapeAttribute(url)}" alt="${escapeAttribute(alt)}" class="inline-image" loading="lazy">`);
  });
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (match, label, rawUrl) => {
    const url = safeMarkdownUrl(rawUrl, false);
    if (!url) return escapeHtml(match);
    return protect(`<a href="${escapeAttribute(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(label)}</a>`);
  });
  text = text.replace(/(^|[\s(])(https?:\/\/[^\s<>"']+)/g, (match, prefix, rawUrl) => {
    const url = safeMarkdownUrl(rawUrl, false);
    if (!url) return escapeHtml(match);
    return `${prefix}${protect(`<a href="${escapeAttribute(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(rawUrl)}</a>`)}`;
  });
  // "src/app.ts:42" in running text.
  text = replaceFileRefsInText(text, (ref, label) => protect(fileRefLink(ref, label)));

  text = escapeHtml(text);
  text = text.replace(/\*\*\*(.+?)\*\*\*/g, '<strong><em>$1</em></strong>');
  text = text.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__(.+?)__/g, '<strong>$1</strong>');
  text = text.replace(/\*(.+?)\*/g, '<em>$1</em>');
  text = text.replace(/_(.+?)_/g, '<em>$1</em>');
  text = text.replace(/~~(.+?)~~/g, '<del>$1</del>');

  return text.replace(/\u0002TAU(\d+)\u0003/g, (_, idx) => protectedHtml[Number(idx)] || '');
}

function safeMarkdownUrl(raw, image) {
  const value = String(raw || '').trim();
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (image && /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(value)) return value;
  try {
    const url = new URL(value, window.location.href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    // Markdown images trigger requests without a click. Keep them same-origin
    // to prevent model/user text from probing LAN services or tracking readers.
    if (image && url.origin !== window.location.origin) return null;
    return url.href;
  } catch {
    return null;
  }
}

function escapeAttribute(text) {
  return escapeHtml(text).replace(/'/g, '&#39;');
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Global copy function for code blocks
window.copyCode = function(btn) {
  const codeBlock = btn.closest('.code-block-wrapper').querySelector('code');
  const text = codeBlock.textContent;
  navigator.clipboard.writeText(text).then(() => {
    btn.textContent = t('copiedCode');
    btn.classList.add('copied');
    setTimeout(() => {
      btn.textContent = t('copyCode');
      btn.classList.remove('copied');
    }, 2000);
  });
};
