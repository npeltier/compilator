// Compilation description: a small rich-text editor (contenteditable + toolbar)
// and the sanitizer used both when saving and when rendering. The stored value
// is HTML restricted to the allowlist below; it's sanitized again on display
// since any allowlisted author can write it.

import { icon } from './icons.js';
import DOMPurify from 'https://cdn.jsdelivr.net/npm/dompurify@3/+esm';

// Must stay ≤ the `description` size cap in firestore.rules.
export const DESCRIPTION_MAX = 20000;

const ALLOWED_TAGS = ['p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'a', 'ul', 'ol', 'li', 'h3', 'blockquote'];
const ALLOWED_ATTR = ['href'];

const purify = DOMPurify();
purify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    node.setAttribute('target', '_blank');
    node.setAttribute('rel', 'noopener noreferrer');
  }
});

export function sanitizeRichText(html) {
  const clean = purify.sanitize(String(html || ''), {
    ALLOWED_TAGS,
    ALLOWED_ATTR: [...ALLOWED_ATTR, 'target', 'rel'],
    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:)/i,
  });
  // An editor left "empty" still holds markup like <p><br></p>.
  const probe = document.createElement('div');
  probe.innerHTML = clean;
  return probe.textContent.trim() ? clean.trim() : '';
}

/**
 * Flatten already-sanitized description HTML to a single line of plain text,
 * for the clamped blurb under the compilation hero. Block tags become spaces
 * so "…fin.</p><p>Suite…" doesn't read as "fin.Suite".
 */
export function richTextToPlain(html) {
  const probe = document.createElement('div');
  probe.innerHTML = String(html || '').replace(/<(br|\/p|\/li|\/h3|\/blockquote)\b[^>]*>/gi, ' $& ');
  return (probe.textContent || '').replace(/\s+/g, ' ').trim();
}

const TOOLS = [
  { cmd: 'bold', label: '<b>B</b>', title: 'Gras' },
  { cmd: 'italic', label: '<i>I</i>', title: 'Italique' },
  { cmd: 'underline', label: '<u>U</u>', title: 'Souligné' },
  { cmd: 'formatBlock', arg: 'h3', label: 'T', title: 'Intertitre' },
  { cmd: 'insertUnorderedList', label: '•', title: 'Liste à puces' },
  { cmd: 'insertOrderedList', label: '1.', title: 'Liste numérotée' },
  { cmd: 'formatBlock', arg: 'blockquote', label: icon('quote'), title: 'Citation' },
  { cmd: 'createLink', label: '🔗', title: 'Lien' },
  { cmd: 'removeFormat', label: icon('eraser'), title: 'Effacer la mise en forme' },
];

/**
 * Build an editor element. `getHTML()` returns the sanitized value ('' when
 * empty); `onChange` fires on every edit.
 */
export function createRichTextEditor(initialHTML = '', { placeholder = '', onChange = null } = {}) {
  const el = document.createElement('div');
  el.className = 'rte';
  el.innerHTML = `
    <div class="rte-toolbar" role="toolbar">
      ${TOOLS.map((t, i) => `<button type="button" data-i="${i}" title="${t.title}" aria-label="${t.title}">${t.label}</button>`).join('')}
    </div>
    <div class="rte-body rich" contenteditable="true" role="textbox" aria-multiline="true"></div>
  `;
  const body = el.querySelector('.rte-body');
  body.innerHTML = sanitizeRichText(initialHTML);
  body.dataset.placeholder = placeholder;
  document.execCommand('defaultParagraphSeparator', false, 'p');

  const changed = () => onChange?.();
  el.querySelector('.rte-toolbar').addEventListener('mousedown', (e) => e.preventDefault()); // keep the selection
  el.querySelector('.rte-toolbar').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const tool = TOOLS[+btn.dataset.i];
    body.focus();
    if (tool.cmd === 'createLink') {
      const url = prompt('Adresse du lien (https://…)');
      if (!url) return;
      document.execCommand('createLink', false, /^(https?:|mailto:)/i.test(url) ? url : `https://${url}`);
    } else if (tool.cmd === 'formatBlock') {
      // Toggle back to a paragraph when the block already has this format.
      const current = String(document.queryCommandValue('formatBlock') || '').toLowerCase();
      document.execCommand('formatBlock', false, current === tool.arg ? 'p' : tool.arg);
    } else {
      document.execCommand(tool.cmd, false, null);
    }
    changed();
  });
  // Paste: keep basic formatting, drop everything else (styles, scripts, images).
  body.addEventListener('paste', (e) => {
    e.preventDefault();
    const html = e.clipboardData.getData('text/html');
    if (html) document.execCommand('insertHTML', false, sanitizeRichText(html));
    else document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
    changed();
  });
  body.addEventListener('input', changed);

  return {
    el,
    getHTML: () => sanitizeRichText(body.innerHTML),
  };
}
