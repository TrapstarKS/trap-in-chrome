/*
 * Trap in Chrome page agent. Injected on demand into tabs the agent may use.
 * Runs in the extension's isolated world: page scripts cannot see or call it.
 * It never evaluates code supplied by the agent.
 */
(() => {
  if (globalThis.__trapInChrome) return;

  const ext = globalThis.browser ?? globalThis.chrome;
  const HOST_TAG = 'trap-in-chrome-indicator';
  const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'title', HOST_TAG]);
  const TEXT_INPUT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'number', '']);
  const VALUE_INPUT_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range']);
  const SENSITIVE_AUTOCOMPLETE = /\b(cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|one-time-code|current-password|new-password)\b/i;

  class AgentError extends Error {}

  // ---------------------------------------------------------------------------
  // Element refs: stable ids for elements while the document lives.

  const refToEl = new Map();
  const elToRef = new WeakMap();
  let refCounter = 0;

  function refFor(el) {
    let ref = elToRef.get(el);
    if (!ref) {
      ref = `e${++refCounter}`;
      elToRef.set(el, ref);
      refToEl.set(ref, new WeakRef(el));
      if (refCounter % 500 === 0) pruneRefs();
    }
    return ref;
  }

  function pruneRefs() {
    for (const [ref, weak] of refToEl) {
      const el = weak.deref();
      if (!el || !el.isConnected) refToEl.delete(ref);
    }
  }

  function resolveRef(ref) {
    const key = String(ref ?? '').trim().replace(/^\[?ref=/, '').replace(/\]$/, '');
    const el = refToEl.get(key)?.deref();
    if (!el || !el.isConnected) {
      throw new AgentError(`Element ${key || '(empty ref)'} is no longer on the page. Call read_page or find again.`);
    }
    return el;
  }

  // ---------------------------------------------------------------------------
  // DOM traversal over the flat tree: open/closed shadow roots, slots and same-origin frames.

  function shadowOf(el) {
    try {
      if (ext?.dom?.openOrClosedShadowRoot) return ext.dom.openOrClosedShadowRoot(el);
      if (el.openOrClosedShadowRoot) return el.openOrClosedShadowRoot;
    } catch { /* not a shadow host */ }
    return el.shadowRoot;
  }

  function childNodesOf(node) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node;
      if (el.localName === 'slot') {
        const assigned = el.assignedNodes({ flatten: true });
        return assigned.length ? assigned : [...el.childNodes];
      }
      if (el.localName === 'iframe' || el.localName === 'frame') {
        try {
          const body = el.contentDocument?.body;
          return body ? [body] : [];
        } catch {
          return [];
        }
      }
      const root = shadowOf(el);
      if (root) return [...root.childNodes];
    }
    return [...node.childNodes];
  }

  function isOurs(el) {
    return el.localName === HOST_TAG;
  }

  function isRendered(el) {
    if (el.checkVisibility) {
      if (el.checkVisibility({ visibilityProperty: true })) return true;
      const cs = getComputedStyle(el);
      return cs.display === 'contents';
    }
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    return true;
  }

  function isHidden(el) {
    if (SKIP_TAGS.has(el.localName) || isOurs(el)) return true;
    if (el.getAttribute('aria-hidden') === 'true' && !el.contains(deepActiveElement())) return true;
    return !isRendered(el);
  }

  function deepActiveElement() {
    let a = document.activeElement;
    while (a) {
      const root = shadowOf(a);
      if (root?.activeElement) {
        a = root.activeElement;
        continue;
      }
      if ((a.localName === 'iframe' || a.localName === 'frame')) {
        try {
          const inner = a.contentDocument?.activeElement;
          if (inner && inner !== a.contentDocument.body) {
            a = inner;
            continue;
          }
        } catch { /* cross-origin */ }
      }
      break;
    }
    return a;
  }

  /** Walks rendered elements in document order. visit(el, depth) returns false to skip children. */
  function walk(root, visit) {
    const stack = [[root, 0]];
    while (stack.length) {
      const [node, depth] = stack.pop();
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      if (isHidden(node)) continue;
      if (visit(node, depth) === false) continue;
      const kids = childNodesOf(node);
      for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i], depth + 1]);
    }
  }

  function deepQueryAll(selector, root = document) {
    const out = [];
    const seen = new Set();
    const visitRoot = (r) => {
      let matches;
      try {
        matches = r.querySelectorAll(selector);
      } catch {
        throw new AgentError(`Invalid CSS selector: ${selector}`);
      }
      for (const m of matches) {
        if (!seen.has(m)) {
          seen.add(m);
          out.push(m);
        }
      }
      for (const el of r.querySelectorAll('*')) {
        const sr = shadowOf(el);
        if (sr) visitRoot(sr);
        if (el.localName === 'iframe' || el.localName === 'frame') {
          try {
            if (el.contentDocument) visitRoot(el.contentDocument);
          } catch { /* cross-origin */ }
        }
      }
    };
    visitRoot(root);
    return out;
  }

  // ---------------------------------------------------------------------------
  // Roles and accessible names (a practical subset of WAI-ARIA rules).

  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'slider',
    'spinbutton', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'gridcell', 'file',
  ]);
  const STRUCTURE_ROLES = new Set([
    'heading', 'img', 'dialog', 'alertdialog', 'alert', 'navigation', 'main', 'banner', 'contentinfo',
    'complementary', 'form', 'search', 'region', 'list', 'listitem', 'table', 'row', 'cell', 'columnheader',
    'rowheader', 'iframe', 'progressbar', 'meter', 'status', 'tablist', 'tabpanel', 'menu', 'menubar', 'tree',
    'grid', 'group', 'article', 'figure', 'paragraph', 'blockquote', 'code', 'toolbar', 'separator', 'video', 'audio',
  ]);
  const NAME_FROM_CONTENT = new Set([
    'button', 'link', 'heading', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem',
    'cell', 'gridcell', 'columnheader', 'rowheader', 'checkbox', 'radio', 'switch', 'tooltip', 'listitem', 'row',
  ]);

  function inputType(el) {
    return (el.getAttribute('type') || 'text').toLowerCase();
  }

  function roleOf(el) {
    const explicit = el.getAttribute('role');
    if (explicit) {
      const r = explicit.trim().split(/\s+/)[0].toLowerCase();
      if (r && r !== 'none' && r !== 'presentation' && r !== 'generic') return r;
      if (r === 'none' || r === 'presentation') return null;
    }
    const tag = el.localName;
    switch (tag) {
      case 'a':
      case 'area':
        return el.hasAttribute('href') ? 'link' : null;
      case 'button':
        return 'button';
      case 'summary':
        return 'button';
      case 'input': {
        const t = inputType(el);
        if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
        if (t === 'checkbox') return el.getAttribute('switch') !== null ? 'switch' : 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'range') return 'slider';
        if (t === 'number') return 'spinbutton';
        if (t === 'search') return el.hasAttribute('list') ? 'combobox' : 'searchbox';
        if (t === 'hidden') return null;
        if (t === 'file') return 'file';
        return el.hasAttribute('list') ? 'combobox' : 'textbox';
      }
      case 'select':
        return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
      case 'textarea':
        return 'textbox';
      case 'option':
        return 'option';
      case 'img':
        return el.getAttribute('alt') === '' ? null : 'img';
      case 'svg':
        return el.getAttribute('aria-label') || el.querySelector(':scope > title') ? 'img' : null;
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6':
        return 'heading';
      case 'nav':
        return 'navigation';
      case 'main':
        return 'main';
      case 'header':
        return el.closest('article, aside, main, nav, section') ? null : 'banner';
      case 'footer':
        return el.closest('article, aside, main, nav, section') ? null : 'contentinfo';
      case 'aside':
        return 'complementary';
      case 'form':
        return 'form';
      case 'search':
        return 'search';
      case 'dialog':
        return 'dialog';
      case 'section':
        return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') ? 'region' : null;
      case 'ul': case 'ol': case 'menu':
        return 'list';
      case 'li':
        return 'listitem';
      case 'table':
        return 'table';
      case 'tr':
        return 'row';
      case 'td':
        return 'cell';
      case 'th':
        return el.getAttribute('scope') === 'row' ? 'rowheader' : 'columnheader';
      case 'iframe': case 'frame':
        return 'iframe';
      case 'progress':
        return 'progressbar';
      case 'meter':
        return 'meter';
      case 'article':
        return 'article';
      case 'figure':
        return 'figure';
      case 'p':
        return 'paragraph';
      case 'blockquote':
        return 'blockquote';
      case 'pre':
        return 'code';
      case 'hr':
        return 'separator';
      case 'video':
        return 'video';
      case 'audio':
        return 'audio';
      case 'details':
        return 'group';
      case 'fieldset':
        return 'group';
      default:
        break;
    }
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return 'textbox';
    return null;
  }

  function collapse(text) {
    return String(text ?? '').replace(/\s+/g, ' ').trim();
  }

  function truncate(text, max) {
    const t = collapse(text);
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
  }

  function byIdText(el, ids) {
    const root = el.getRootNode();
    return ids
      .split(/\s+/)
      .map((id) => (root.getElementById ? root.getElementById(id) : document.getElementById(id)))
      .filter(Boolean)
      .map((n) => n.textContent)
      .join(' ');
  }

  /** Visible-ish text content for names, including alt text and aria-labels of descendants. */
  function contentText(el, budget = 200) {
    let out = '';
    const stack = [el];
    while (stack.length && out.length < budget) {
      const node = stack.pop();
      if (node.nodeType === Node.TEXT_NODE) {
        out += ` ${node.nodeValue}`;
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      if (node !== el) {
        if (SKIP_TAGS.has(node.localName) || isOurs(node)) continue;
        if (node.getAttribute('aria-hidden') === 'true') continue;
        const label = node.getAttribute('aria-label');
        if (label) {
          out += ` ${label}`;
          continue;
        }
        if (node.localName === 'img' && node.alt) {
          out += ` ${node.alt}`;
          continue;
        }
        if (node.localName === 'svg') {
          const title = node.querySelector('title');
          if (title) out += ` ${title.textContent}`;
          continue;
        }
      }
      const kids = childNodesOf(node);
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
    return collapse(out);
  }

  function labelText(el) {
    const parts = [];
    if (el.labels) for (const l of el.labels) parts.push(contentTextExcluding(l, el));
    return collapse(parts.join(' '));
  }

  function contentTextExcluding(label, control) {
    const clone = label.cloneNode(true);
    for (const c of clone.querySelectorAll('input, select, textarea')) c.remove();
    return clone.textContent || (label.contains(control) ? '' : label.textContent);
  }

  function nameOf(el, role) {
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const t = collapse(byIdText(el, labelledby));
      if (t) return t;
    }
    const aria = collapse(el.getAttribute('aria-label'));
    if (aria) return aria;
    const tag = el.localName;
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      const t = inputType(el);
      if (tag === 'input' && ['button', 'submit', 'reset'].includes(t)) {
        return collapse(el.value) || (t === 'submit' ? 'Submit' : t === 'reset' ? 'Reset' : '');
      }
      if (tag === 'input' && t === 'image') return collapse(el.alt || el.title) || 'Submit';
      const label = labelText(el);
      if (label) return label;
      const title = collapse(el.title);
      if (title) return title;
      const ph = collapse(el.getAttribute('placeholder'));
      if (ph) return ph;
      return '';
    }
    if (tag === 'img' || tag === 'area') return collapse(el.getAttribute('alt') || el.title);
    if (tag === 'svg') return collapse(el.querySelector(':scope > title')?.textContent);
    if (tag === 'fieldset') return collapse(el.querySelector(':scope > legend')?.textContent);
    if (tag === 'table') return collapse(el.querySelector(':scope > caption')?.textContent);
    if (tag === 'figure') return collapse(el.querySelector(':scope > figcaption')?.textContent);
    if (tag === 'iframe' || tag === 'frame') return collapse(el.title || el.name);
    if (tag === 'details') return collapse(el.querySelector(':scope > summary')?.textContent);
    if (role && NAME_FROM_CONTENT.has(role)) {
      const t = contentText(el, 200);
      if (t) return t;
    }
    if (role === 'textbox' && el.isContentEditable) {
      return collapse(el.getAttribute('aria-placeholder') || el.getAttribute('data-placeholder') || el.title);
    }
    return collapse(el.title);
  }

  function isSensitive(el) {
    if (el.localName !== 'input' && el.localName !== 'textarea') return false;
    if (el.localName === 'input' && inputType(el) === 'password') return true;
    return SENSITIVE_AUTOCOMPLETE.test(el.getAttribute('autocomplete') || '');
  }

  function isFocusable(el) {
    if (el.disabled) return false;
    const ti = el.getAttribute('tabindex');
    if (ti !== null && Number(ti) >= 0) return true;
    return el.matches('a[href], button, input:not([type=hidden]), select, textarea, summary, [contenteditable=""], [contenteditable="true"]');
  }

  function shortUrl(href) {
    try {
      const u = new URL(href, location.href);
      if (u.protocol === 'javascript:') return 'javascript:';
      const s = u.origin === location.origin ? `${u.pathname}${u.search}${u.hash}` : u.href;
      return s.length > 120 ? `${s.slice(0, 119)}…` : s;
    } catch {
      return '';
    }
  }

  function quote(text) {
    return JSON.stringify(text);
  }

  function checkedState(el) {
    if (el.localName === 'input' && (inputType(el) === 'checkbox' || inputType(el) === 'radio')) {
      if (el.indeterminate) return 'mixed';
      return el.checked ? 'checked' : 'unchecked';
    }
    const aria = el.getAttribute('aria-checked') ?? el.getAttribute('aria-pressed');
    if (aria === 'true') return 'checked';
    if (aria === 'mixed') return 'mixed';
    if (aria === 'false') return 'unchecked';
    return null;
  }

  function valueOf(el) {
    if (isSensitive(el)) return el.value ? '••••••' : '';
    if (el.localName === 'select') {
      return [...el.selectedOptions].map((o) => collapse(o.label || o.text)).join(', ');
    }
    if ('value' in el && typeof el.value === 'string' && el.localName !== 'button' && el.localName !== 'option' && el.localName !== 'li') {
      return el.value;
    }
    if (el.isContentEditable) return contentText(el, 300);
    const now = el.getAttribute('aria-valuenow');
    if (now !== null) return el.getAttribute('aria-valuetext') || now;
    return null;
  }

  /** One-line description: role "name" [ref] plus useful state. */
  function describe(el, opts = {}) {
    const role = opts.role ?? roleOf(el) ?? el.localName;
    const name = opts.name ?? nameOf(el, role);
    const parts = [role];
    if (name) parts.push(quote(truncate(name, 100)));
    parts.push(`[ref=${refFor(el)}]`);
    if (role === 'heading') {
      const level = el.getAttribute('aria-level') || (/^h([1-6])$/.exec(el.localName) || [])[1];
      if (level) parts.push(`[level=${level}]`);
    }
    const checked = checkedState(el);
    if (checked && checked !== 'unchecked') parts.push(checked);
    else if (checked === 'unchecked' && ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(role)) parts.push('unchecked');
    if (el.getAttribute('aria-selected') === 'true' || (el.localName === 'option' && el.selected)) parts.push('selected');
    const expanded = el.getAttribute('aria-expanded');
    if (expanded) parts.push(`expanded=${expanded}`);
    if (el.localName === 'details') parts.push(el.open ? 'expanded=true' : 'expanded=false');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') parts.push('disabled');
    if (el.required || el.getAttribute('aria-required') === 'true') parts.push('required');
    if (el.readOnly) parts.push('readonly');
    if (el.localName === 'input') {
      const t = inputType(el);
      if (!['text', 'checkbox', 'radio', 'submit', 'button', 'search'].includes(t)) parts.push(`type=${t}`);
    }
    if (['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider'].includes(role) || el.localName === 'select') {
      const v = valueOf(el);
      if (v !== null && v !== undefined) parts.push(`value=${quote(truncate(v, 200))}`);
      const ph = el.getAttribute('placeholder');
      if (ph && collapse(ph) !== name) parts.push(`placeholder=${quote(truncate(ph, 80))}`);
    }
    if (el.localName === 'select') {
      const opts2 = [...el.options].map((o) => collapse(o.label || o.text));
      const shown = opts2.slice(0, 25).map(quote).join(', ');
      parts.push(`options=[${shown}${opts2.length > 25 ? `, …+${opts2.length - 25}` : ''}]`);
    }
    if (role === 'link') {
      const href = el.getAttribute('href');
      if (href) parts.push(`-> ${shortUrl(href)}`);
    }
    if (role === 'img' && el.localName === 'img' && !name) parts.push('(no alt text)');
    if (el === deepActiveElement()) parts.push('focused');
    if (role === 'iframe') {
      try {
        if (!el.contentDocument) parts.push('(cross-origin, not readable)');
      } catch {
        parts.push('(cross-origin, not readable)');
      }
    }
    return parts.join(' ');
  }

  // ---------------------------------------------------------------------------
  // read_page: compact accessibility outline.

  const GROUPING_ROLES = new Set(['listitem', 'row', 'cell', 'list', 'paragraph', 'code', 'blockquote']);
  const INTERACTIVE_SELECTOR = 'a[href], button, input, select, textarea, [role=button], [role=link], [role=checkbox], [role=tab], [role=menuitem], [contenteditable=""], [contenteditable="true"]';

  function snapshot({ ref, filter = 'all', maxChars = 20000 }) {
    const root = ref ? resolveRef(ref) : document.body || document.documentElement;
    const interactiveOnly = filter === 'interactive';
    const lines = [];
    let size = 0;
    let truncated = false;
    let omitted = 0;

    const push = (depth, text) => {
      if (truncated) {
        omitted++;
        return;
      }
      const line = `${'  '.repeat(Math.min(depth, 24))}- ${text}`;
      if (size + line.length + 1 > maxChars) {
        truncated = true;
        omitted++;
        return;
      }
      lines.push(line);
      size += line.length + 1;
    };
    const flush = (acc, depth) => {
      if (!acc || acc.mute) return;
      const t = collapse(acc.text);
      acc.text = '';
      if (t) push(depth, `text: ${truncate(t, 300)}`);
    };

    const visit = (node, depth, acc, guard) => {
      if (guard > 600 || (truncated && omitted > 3000)) return;
      if (node.nodeType === Node.TEXT_NODE) {
        if (!interactiveOnly && acc && !acc.mute && node.nodeValue) acc.text += ` ${node.nodeValue}`;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      if (el !== root && isHidden(el)) return;
      const role = roleOf(el);
      const interactive = (role && INTERACTIVE_ROLES.has(role)) || (!role && el !== document.body && isFocusable(el));
      let emit;
      if (interactiveOnly) emit = interactive || role === 'heading' || role === 'dialog' || role === 'iframe';
      else emit = interactive || (role && STRUCTURE_ROLES.has(role) && (role !== 'group' && role !== 'figure' ? true : !!nameOf(el, role)));
      if (el === root && ref) emit = true;
      const kids = childNodesOf(el);
      if (!emit) {
        for (const kid of kids) visit(kid, depth, acc, guard + 1);
        return;
      }
      flush(acc, depth);
      const lineDepth = interactiveOnly ? 0 : depth;
      if (!interactiveOnly && (role === 'paragraph' || role === 'code' || role === 'blockquote') && !el.querySelector(INTERACTIVE_SELECTOR)) {
        const t = role === 'code' ? collapse(el.textContent) : contentText(el, 500);
        if (t) push(lineDepth, `${role} [ref=${refFor(el)}]: ${truncate(t, role === 'code' ? 600 : 400)}`);
        return;
      }
      push(lineDepth, GROUPING_ROLES.has(role) && !nameOf(el, role) ? `${role} [ref=${refFor(el)}]` : describe(el, { role: role ?? (el.isContentEditable ? 'textbox' : 'generic') }));
      const summarized = (role && NAME_FROM_CONTENT.has(role) && !GROUPING_ROLES.has(role)) || role === 'textbox' || role === 'img' || role === 'combobox' || role === 'listbox' || el.localName === 'select';
      if (summarized && !el.querySelector(INTERACTIVE_SELECTOR) && !shadowOf(el)) return;
      const childAcc = { text: '', mute: summarized };
      for (const kid of kids) visit(kid, depth + 1, childAcc, guard + 1);
      flush(childAcc, depth + 1);
    };

    const rootAcc = { text: '', mute: false };
    visit(root, 0, rootAcc, 0);
    flush(rootAcc, 0);

    const header = [`Page: ${quote(document.title || '')} ${location.href}`];
    const out = header.concat(lines);
    if (truncated) out.push(`… output truncated (${omitted}+ more items). Use filter "interactive", a ref, or find to narrow.`);
    if (!lines.length) out.push(interactiveOnly ? '(no interactive elements found)' : '(page has no readable content yet)');
    return { text: out.join('\n') };
  }

  // ---------------------------------------------------------------------------
  // find: rank elements by query words, or match a CSS selector.

  const ROLE_WORDS = {
    button: ['button', 'btn'],
    link: ['link', 'anchor'],
    textbox: ['input', 'field', 'textbox', 'box', 'text'],
    searchbox: ['search', 'input', 'field', 'box'],
    checkbox: ['checkbox', 'check', 'tick'],
    radio: ['radio', 'option'],
    combobox: ['dropdown', 'select', 'combobox', 'menu'],
    listbox: ['list', 'select'],
    heading: ['heading', 'title', 'header'],
    img: ['image', 'img', 'picture', 'icon', 'logo'],
    tab: ['tab'],
    menuitem: ['menu', 'item'],
    switch: ['switch', 'toggle'],
    slider: ['slider', 'range'],
  };

  function inViewport(el) {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth && r.width > 0 && r.height > 0;
  }

  function find({ query, selector, limit = 10 }) {
    if (!query && !selector) throw new AgentError('Pass query or selector.');
    if (selector) {
      const matches = deepQueryAll(selector).filter((el) => !isHidden(el));
      const lines = matches.slice(0, limit).map((el) => `- ${describe(el)}${inViewport(el) ? '' : ' (offscreen)'}`);
      if (!lines.length) return { text: `No visible element matches ${quote(selector)}.` };
      const more = matches.length > limit ? `\n… ${matches.length - limit} more` : '';
      return { text: `${matches.length} match(es) for ${quote(selector)}:\n${lines.join('\n')}${more}` };
    }
    const q = collapse(query).toLowerCase();
    const words = q.split(/\s+/).filter(Boolean);
    const candidates = new Map();
    walk(document.body || document.documentElement, (el) => {
      const role = roleOf(el);
      const interactive = (role && INTERACTIVE_ROLES.has(role)) || isFocusable(el);
      if (interactive || role === 'heading' || role === 'img' || role === 'dialog' || role === 'tab') {
        candidates.set(el, role ?? 'generic');
      }
      return true;
    });
    // Text matches: smallest element whose own text contains the query.
    const tw = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    let n;
    let scanned = 0;
    while ((n = tw.nextNode()) && scanned < 20000) {
      scanned++;
      const v = n.nodeValue;
      if (!v || v.length < 2) continue;
      const lower = v.toLowerCase();
      if (!words.some((w) => w.length > 2 && lower.includes(w)) && !lower.includes(q)) continue;
      const parent = n.parentElement;
      if (!parent || isHidden(parent)) continue;
      const target = parent.closest('a[href], button, label, [role=button], [role=link], li, td, th, h1, h2, h3, h4, h5, h6, p, span, div') || parent;
      if (!candidates.has(target)) candidates.set(target, roleOf(target) ?? 'text');
    }
    const scored = [];
    for (const [el, role] of candidates) {
      if (isOurs(el)) continue;
      const name = nameOf(el, role === 'generic' || role === 'text' ? null : role).toLowerCase() || contentText(el, 200).toLowerCase();
      const extra = [el.getAttribute('placeholder'), el.getAttribute('title'), el.getAttribute('aria-describedby') ? byIdText(el, el.getAttribute('aria-describedby')) : '', el.id, el.getAttribute('name')]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      const hay = `${name} ${extra}`;
      let score = 0;
      if (name === q) score += 100;
      else if (name.startsWith(q)) score += 70;
      else if (name.includes(q)) score += 55;
      else if (extra.includes(q)) score += 40;
      const roleWords = ROLE_WORDS[role] ?? [];
      let matchedWords = 0;
      for (const w of words) {
        if (hay.includes(w)) {
          matchedWords++;
          score += 12;
        } else if (roleWords.includes(w) || w === role) {
          matchedWords++;
          score += 10;
        }
      }
      if (matchedWords === 0) continue;
      if (matchedWords < words.length) score -= 8 * (words.length - matchedWords);
      if (INTERACTIVE_ROLES.has(role)) score += 6;
      if (inViewport(el)) score += 4;
      if (name.length > 120) score -= 10;
      scored.push({ el, score, role });
    }
    scored.sort((a, b) => b.score - a.score);
    const top = scored.filter((s) => s.score > 0).slice(0, limit);
    if (!top.length) return { text: `Nothing matches ${quote(query)}. Try other words, read_page, or a CSS selector.` };
    const lines = top.map(({ el, role }) => {
      const desc = role === 'text' || role === 'generic' ? `${el.localName} ${quote(truncate(contentText(el, 160), 120))} [ref=${refFor(el)}]` : describe(el);
      return `- ${desc}${inViewport(el) ? '' : ' (offscreen)'}`;
    });
    return { text: `Matches for ${quote(query)}:\n${lines.join('\n')}` };
  }

  // ---------------------------------------------------------------------------
  // get_text: readable text as light Markdown.

  const BLOCK_TAGS = new Set([
    'address', 'article', 'aside', 'blockquote', 'dd', 'details', 'dialog', 'div', 'dl', 'dt', 'fieldset', 'figcaption',
    'figure', 'footer', 'form', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table',
    'tbody', 'thead', 'tfoot', 'tr', 'ul', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'br', 'caption', 'search',
  ]);

  function extractText({ ref, links = false, offset = 0, maxChars = 15000 }) {
    const root = ref ? resolveRef(ref) : document.body || document.documentElement;
    const out = [];
    let line = '';
    const newline = (blank = false) => {
      const t = line.replace(/[ \t]+/g, ' ').trim();
      if (t) out.push(t);
      if (blank && out.length && out[out.length - 1] !== '') out.push('');
      line = '';
    };
    const visit = (node, ctx) => {
      if (node.nodeType === Node.TEXT_NODE) {
        line += ctx.pre ? node.nodeValue : node.nodeValue.replace(/\s+/g, ' ');
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      if (el !== root && isHidden(el)) return;
      const tag = el.localName;
      if (tag === 'br') return newline();
      if (tag === 'img') {
        const alt = collapse(el.alt);
        if (alt) line += ` [image: ${alt}] `;
        return;
      }
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        const v = valueOf(el);
        if (v) line += ` [${truncate(v, 80)}] `;
        return;
      }
      const block = BLOCK_TAGS.has(tag);
      if (block) newline(/^(p|h[1-6]|table|ul|ol|pre|blockquote|section|article)$/.test(tag));
      if (/^h[1-6]$/.test(tag)) line += `${'#'.repeat(Number(tag[1]))} `;
      if (tag === 'li') line += el.parentElement?.localName === 'ol' ? `${[...el.parentElement.children].indexOf(el) + 1}. ` : '- ';
      if (tag === 'pre') line += '```\n';
      if (tag === 'blockquote') line += '> ';
      const kids = childNodesOf(el);
      if (tag === 'tr') {
        const cells = kids.filter((k) => k.nodeType === Node.ELEMENT_NODE && (k.localName === 'td' || k.localName === 'th') && !isHidden(k));
        line += `| ${cells.map((c) => collapse(contentText(c, 300)).replace(/\|/g, '\\|')).join(' | ')} |`;
        newline();
        return;
      }
      const start = line.length;
      for (let i = 0; i < kids.length; i++) {
        const kid = kids[i];
        visit(kid, { pre: ctx.pre || tag === 'pre' });
        // Keep adjacent links and buttons ("Learn React", "API Reference") apart.
        const next = kids[i + 1];
        if (next?.nodeType === Node.ELEMENT_NODE && kid.nodeType === Node.ELEMENT_NODE && /^(a|button|label|span)$/.test(kid.localName) && !/\s$/.test(line)) line += ' ';
      }
      if (tag === 'a' && links) {
        const href = el.getAttribute('href');
        const label = line.slice(start).trim();
        if (href && label && !href.startsWith('javascript:')) line = `${line.slice(0, start)} [${label}](${shortUrl(href)}) `;
      }
      if (tag === 'pre') line += '\n```';
      if (block) newline(/^(p|h[1-6]|table|ul|ol|pre|blockquote)$/.test(tag));
    };
    visit(root, { pre: false });
    newline();
    const text = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    const total = text.length;
    const start = Math.min(Math.max(0, offset), total);
    const slice = text.slice(start, start + maxChars);
    const end = start + slice.length;
    let note = '';
    if (end < total) note = `\n\n[Showing characters ${start}-${end} of ${total}. Call get_text with offset=${end} for more.]`;
    else if (start > 0) note = `\n\n[End of text. Showed characters ${start}-${end} of ${total}.]`;
    return { text: (slice || '(no text)') + note };
  }

  // ---------------------------------------------------------------------------
  // Geometry and synthetic input.

  /** Hit test that ignores the activity indicator, so it never blocks the agent's clicks. */
  function elementFromPointDeep(x, y) {
    const host = indicator.host?.isConnected ? indicator.host : null;
    if (host) host.style.setProperty('visibility', 'hidden', 'important');
    try {
      return elementFromPointPage(x, y);
    } finally {
      if (host) host.style.setProperty('visibility', 'visible', 'important');
    }
  }

  function elementFromPointPage(x, y) {
    let el = document.elementFromPoint(x, y);
    let ox = 0;
    let oy = 0;
    while (el) {
      const root = shadowOf(el);
      if (root?.elementFromPoint) {
        const inner = root.elementFromPoint(x - ox, y - oy);
        if (inner && inner !== el) {
          el = inner;
          continue;
        }
      }
      if (el.localName === 'iframe' || el.localName === 'frame') {
        try {
          const doc = el.contentDocument;
          if (doc) {
            const r = el.getBoundingClientRect();
            ox += r.left + el.clientLeft;
            oy += r.top + el.clientTop;
            const inner = doc.elementFromPoint(x - ox, y - oy);
            if (inner) {
              el = inner;
              continue;
            }
          }
        } catch { /* cross-origin */ }
      }
      break;
    }
    if (el && isOurs(el)) return null;
    return el;
  }

  /** Client rect in top-level viewport coordinates, accounting for same-origin frames. */
  function viewportRect(el) {
    const r = el.getBoundingClientRect();
    let x = r.left;
    let y = r.top;
    let win = el.ownerDocument.defaultView;
    while (win && win !== window) {
      const frame = win.frameElement;
      if (!frame) break;
      const fr = frame.getBoundingClientRect();
      x += fr.left + frame.clientLeft;
      y += fr.top + frame.clientTop;
      win = frame.ownerDocument.defaultView;
    }
    return { x, y, width: r.width, height: r.height };
  }

  async function ensureInView(el) {
    const r = viewportRect(el);
    const visible = r.width > 0 && r.height > 0 && r.y >= 0 && r.x >= 0 && r.y + Math.min(r.height, 40) <= innerHeight && r.x + Math.min(r.width, 40) <= innerWidth;
    if (!visible) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      await frame();
    }
  }

  function frame() {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          resolve();
        }
      };
      requestAnimationFrame(() => requestAnimationFrame(finish));
      setTimeout(finish, 60);
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function centerOf(el) {
    const r = viewportRect(el);
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }

  function modifierFlags(mods = []) {
    const set = new Set(mods.map((m) => String(m).toLowerCase()));
    return {
      altKey: set.has('alt'),
      ctrlKey: set.has('control') || set.has('ctrl'),
      metaKey: set.has('meta') || set.has('cmd') || set.has('command'),
      shiftKey: set.has('shift'),
    };
  }

  function mouseInit(x, y, extra) {
    return { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, screenX: x + (window.screenX || 0), screenY: y + (window.screenY || 0), ...extra };
  }

  function fire(el, Type, type, init) {
    let event;
    try {
      event = new Type(type, { view: window, ...init });
    } catch {
      event = new Type(type, init);
    }
    el.dispatchEvent(event);
    return event;
  }

  function pointer(el, type, x, y, extra) {
    if (typeof PointerEvent === 'function') {
      return fire(el, PointerEvent, type, mouseInit(x, y, { pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1, ...extra }));
    }
    return null;
  }

  function hoverAt(el, x, y) {
    pointer(el, 'pointerover', x, y);
    pointer(el, 'pointerenter', x, y, { bubbles: false });
    fire(el, MouseEvent, 'mouseover', mouseInit(x, y));
    fire(el, MouseEvent, 'mouseenter', mouseInit(x, y, { bubbles: false }));
    pointer(el, 'pointermove', x, y);
    fire(el, MouseEvent, 'mousemove', mouseInit(x, y));
  }

  function anchorOf(el) {
    let n = el;
    while (n) {
      if (n.localName === 'a' && n.hasAttribute('href')) return n;
      n = n.parentElement || n.getRootNode()?.host || null;
    }
    return null;
  }

  function assertActionable(el) {
    if (el.localName === 'input' && inputType(el) === 'file') {
      throw new AgentError('File pickers are not supported. Ask the user to choose the file.');
    }
  }

  async function click({ ref, x, y, button = 'left', clickCount = 1, modifiers = [] }) {
    let el;
    let cx;
    let cy;
    let note = '';
    if (ref) {
      el = resolveRef(ref);
      assertActionable(el);
      await ensureInView(el);
      ({ x: cx, y: cy } = centerOf(el));
      const hit = elementFromPointDeep(cx, cy);
      if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
        note = ` Note: another element (${describe(hit)}) covers it; the click was sent to the requested element.`;
      }
    } else {
      if (typeof x !== 'number' || typeof y !== 'number') throw new AgentError('Pass ref, or both x and y.');
      cx = Math.round(x);
      cy = Math.round(y);
      el = elementFromPointDeep(cx, cy);
      if (!el) throw new AgentError(`Nothing clickable at (${cx}, ${cy}).`);
      assertActionable(el);
    }
    const flags = modifierFlags(modifiers);
    const btn = button === 'right' ? 2 : button === 'middle' ? 1 : 0;
    const buttons = btn === 2 ? 2 : btn === 1 ? 4 : 1;
    const anchor = anchorOf(el);
    let openUrl = null;
    const wantsNewTab = anchor && /^https?:/i.test(anchor.href) && (anchor.target === '_blank' || flags.ctrlKey || flags.metaKey || btn === 1);

    hoverAt(el, cx, cy);
    for (let i = 1; i <= clickCount; i++) {
      const down = pointer(el, 'pointerdown', cx, cy, { button: btn, buttons, ...flags });
      const md = fire(el, MouseEvent, 'mousedown', mouseInit(cx, cy, { button: btn, buttons, detail: i, ...flags }));
      if (i === 1 && !md.defaultPrevented && !down?.defaultPrevented && isFocusable(el) && typeof el.focus === 'function') {
        el.focus({ preventScroll: true });
      } else if (i === 1 && !md.defaultPrevented) {
        const focusable = el.closest?.('a[href], button, input, select, textarea, [tabindex]');
        if (focusable && typeof focusable.focus === 'function') focusable.focus({ preventScroll: true });
      }
      pointer(el, 'pointerup', cx, cy, { button: btn, buttons: 0, ...flags });
      fire(el, MouseEvent, 'mouseup', mouseInit(cx, cy, { button: btn, buttons: 0, detail: i, ...flags }));
      if (btn === 2) {
        fire(el, MouseEvent, 'contextmenu', mouseInit(cx, cy, { button: 2, buttons: 0, ...flags }));
        continue;
      }
      if (btn === 1) {
        fire(el, MouseEvent, 'auxclick', mouseInit(cx, cy, { button: 1, buttons: 0, ...flags }));
        continue;
      }
      let intercept = null;
      if (wantsNewTab) {
        intercept = (event) => {
          if (event.__trapClick && !event.defaultPrevented) {
            event.preventDefault();
            openUrl = anchor.href;
          }
        };
        window.addEventListener('click', intercept);
      }
      const ev = new MouseEvent('click', mouseInit(cx, cy, { button: 0, buttons: 0, detail: i, ...flags }));
      Object.defineProperty(ev, '__trapClick', { value: true });
      el.dispatchEvent(ev);
      if (intercept) window.removeEventListener('click', intercept);
    }
    if (clickCount === 2 && btn === 0) fire(el, MouseEvent, 'dblclick', mouseInit(cx, cy, { button: 0, detail: 2, ...flags }));
    await sleep(40);
    const what = describeSafe(el);
    return { text: `Clicked ${what}.${note}`, openUrl };
  }

  function describeSafe(el) {
    try {
      return el.isConnected ? describe(el) : `${el.localName} (removed from the page after the click)`;
    } catch {
      return el.localName;
    }
  }

  async function hover({ ref, x, y }) {
    let el;
    let cx;
    let cy;
    if (ref) {
      el = resolveRef(ref);
      await ensureInView(el);
      ({ x: cx, y: cy } = centerOf(el));
    } else {
      if (typeof x !== 'number' || typeof y !== 'number') throw new AgentError('Pass ref, or both x and y.');
      cx = Math.round(x);
      cy = Math.round(y);
      el = elementFromPointDeep(cx, cy);
      if (!el) throw new AgentError(`No element at (${cx}, ${cy}).`);
    }
    hoverAt(el, cx, cy);
    await sleep(60);
    return { text: `Hovering over ${describeSafe(el)}. Note: CSS-only :hover styles do not react to synthetic events.` };
  }

  // ---------------------------------------------------------------------------
  // Text entry.

  function editableTarget(el) {
    if (el.localName === 'label' && el.control) return el.control;
    if (el.localName === 'input' || el.localName === 'textarea') return el;
    if (el.isContentEditable) {
      let root = el;
      while (root.parentElement?.isContentEditable) root = root.parentElement;
      return root;
    }
    const inner = el.querySelector?.('input:not([type=hidden]), textarea, [contenteditable=""], [contenteditable="true"]');
    if (inner) return editableTarget(inner);
    const sr = shadowOf(el);
    const deep = sr?.querySelector('input:not([type=hidden]), textarea, [contenteditable=""], [contenteditable="true"]');
    if (deep) return editableTarget(deep);
    return null;
  }

  function assertWritable(el) {
    if (isSensitive(el)) {
      throw new AgentError('This is a password or payment field. Trap in Chrome does not enter secrets; ask the user to fill it in.');
    }
    if (el.localName === 'input' && inputType(el) === 'file') throw new AgentError('File inputs are not supported.');
    if (el.disabled) throw new AgentError(`${describe(el)} is disabled.`);
    if (el.readOnly) throw new AgentError(`${describe(el)} is read-only.`);
  }

  function nativeSetValue(el, value) {
    const proto = el.localName === 'textarea' ? HTMLTextAreaElement.prototype : el.localName === 'select' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
  }

  function fireInput(el, data, inputType = 'insertText') {
    try {
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data, inputType }));
    } catch {
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    }
  }

  function fireChange(el) {
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function selectAllIn(el) {
    if (el.localName === 'input' || el.localName === 'textarea') {
      try {
        el.select();
      } catch {
        /* some input types have no selection */
      }
      return;
    }
    const sel = el.ownerDocument.getSelection();
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function caretToEnd(el) {
    if (el.localName === 'input' || el.localName === 'textarea') {
      try {
        const n = el.value.length;
        el.setSelectionRange(n, n);
      } catch { /* unsupported type */ }
      return;
    }
    const sel = el.ownerDocument.getSelection();
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function execInsert(el, text) {
    const doc = el.ownerDocument;
    try {
      if (text === '') return doc.execCommand('delete', false);
      return doc.execCommand('insertText', false, text);
    } catch {
      return false;
    }
  }

  async function setText(el, text, mode) {
    assertWritable(el);
    el.focus({ preventScroll: true });
    const isField = el.localName === 'input' || el.localName === 'textarea';
    const before = isField ? el.value : el.textContent;
    if (mode === 'replace') selectAllIn(el);
    else caretToEnd(el);
    const expected = mode === 'replace' ? text : before + text;
    let ok = execInsert(el, text);
    if (isField) {
      const normalizedExpected = el.localName === 'input' ? expected.replace(/[\r\n]+/g, '') : expected;
      if (!ok || el.value !== normalizedExpected) {
        nativeSetValue(el, normalizedExpected);
        fireInput(el, text);
        ok = true;
      }
      fireChange(el);
    } else if (!ok) {
      if (mode === 'replace') el.textContent = text;
      else el.append(document.createTextNode(text));
      fireInput(el, text);
    }
    return isField ? el.value : el.textContent;
  }

  async function typeText({ ref, text, mode = 'replace', submit = false }) {
    const start = ref ? resolveRef(ref) : deepActiveElement();
    if (!start || start === document.body) throw new AgentError('No element is focused. Pass the ref of the field to type into.');
    const el = editableTarget(start);
    if (!el) throw new AgentError(`${describe(start)} is not a text field. Use read_page to find an input or editable area.`);
    await ensureInView(el);
    const value = await setText(el, String(text), mode);
    let extra = '';
    if (submit) {
      const r = await pressKeys({ keys: 'Enter' });
      extra = ` ${r.text}`;
    }
    const shown = isSensitive(el) ? '' : ` Value is now ${quote(truncate(value, 200))}.`;
    return { text: `Typed into ${describe(el)}.${shown}${extra}` };
  }

  function matchOption(select, wanted) {
    const w = String(wanted).trim().toLowerCase();
    const options = [...select.options];
    return (
      options.find((o) => o.value === String(wanted)) ||
      options.find((o) => collapse(o.label || o.text).toLowerCase() === w) ||
      options.find((o) => o.value.toLowerCase() === w) ||
      options.find((o) => collapse(o.label || o.text).toLowerCase().startsWith(w)) ||
      null
    );
  }

  function toBool(value) {
    if (typeof value === 'boolean') return value;
    const v = String(value).trim().toLowerCase();
    if (['true', 'yes', 'on', '1', 'checked'].includes(v)) return true;
    if (['false', 'no', 'off', '0', 'unchecked'].includes(v)) return false;
    throw new AgentError(`Expected true or false, got ${quote(String(value))}.`);
  }

  function synthClick(el) {
    const { x, y } = centerOf(el);
    fire(el, MouseEvent, 'mousedown', mouseInit(x, y, { button: 0, buttons: 1, detail: 1 }));
    fire(el, MouseEvent, 'mouseup', mouseInit(x, y, { button: 0, buttons: 0, detail: 1 }));
    el.dispatchEvent(new MouseEvent('click', mouseInit(x, y, { button: 0, buttons: 0, detail: 1 })));
  }

  async function setControl(el, value) {
    assertActionable(el);
    const role = roleOf(el);
    if (el.localName === 'select') {
      if (el.disabled) throw new AgentError(`${describe(el)} is disabled.`);
      const wanted = Array.isArray(value) ? value : [value];
      if (!el.multiple && wanted.length > 1) throw new AgentError(`${describe(el)} accepts one option.`);
      const picked = wanted.map((w) => {
        const o = matchOption(el, w);
        if (!o) {
          const names = [...el.options].slice(0, 30).map((op) => quote(collapse(op.label || op.text))).join(', ');
          throw new AgentError(`No option ${quote(String(w))} in ${describe(el)}. Options: ${names}`);
        }
        return o;
      });
      el.focus({ preventScroll: true });
      for (const o of el.options) o.selected = picked.includes(o);
      fireInput(el, null, 'insertReplacementText');
      fireChange(el);
      return `${describe(el)}`;
    }
    const checkLike = (el.localName === 'input' && ['checkbox', 'radio'].includes(inputType(el))) || ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(role);
    if (checkLike) {
      const want = toBool(value);
      const current = checkedState(el) === 'checked';
      if (want !== current) {
        if (!want && (inputType(el) === 'radio' || role === 'radio')) throw new AgentError('A radio button cannot be unchecked directly; select another option instead.');
        await ensureInView(el);
        synthClick(el);
        await sleep(20);
      }
      return describe(el);
    }
    if (el.localName === 'input' && VALUE_INPUT_TYPES.has(inputType(el))) {
      assertWritable(el);
      el.focus({ preventScroll: true });
      nativeSetValue(el, String(value));
      fireInput(el, String(value), 'insertReplacementText');
      fireChange(el);
      if (el.value !== String(value)) throw new AgentError(`${describe(el)} rejected ${quote(String(value))}. Check the expected format.`);
      return describe(el);
    }
    const target = editableTarget(el);
    if (!target) throw new AgentError(`${describe(el)} is not a form control. Use click or type_text instead.`);
    await setText(target, String(value), 'replace');
    return describe(target);
  }

  async function fill({ fields }) {
    const done = [];
    for (const field of fields) {
      const el = resolveRef(field.ref);
      try {
        done.push(`- ${await setControl(el, field.value)}`);
      } catch (err) {
        const msg = err instanceof AgentError ? err.message : String(err);
        throw new AgentError(`${done.length ? `Filled ${done.length} field(s):\n${done.join('\n')}\nThen failed on ${field.ref}: ` : `Failed on ${field.ref}: `}${msg}`);
      }
    }
    return { text: `Filled ${done.length} field(s):\n${done.join('\n')}` };
  }

  // ---------------------------------------------------------------------------
  // Keyboard.

  const KEYS = {
    enter: ['Enter', 'Enter', 13], return: ['Enter', 'Enter', 13], tab: ['Tab', 'Tab', 9], escape: ['Escape', 'Escape', 27],
    esc: ['Escape', 'Escape', 27], backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46], del: ['Delete', 'Delete', 46],
    space: [' ', 'Space', 32], arrowup: ['ArrowUp', 'ArrowUp', 38], up: ['ArrowUp', 'ArrowUp', 38], arrowdown: ['ArrowDown', 'ArrowDown', 40],
    down: ['ArrowDown', 'ArrowDown', 40], arrowleft: ['ArrowLeft', 'ArrowLeft', 37], left: ['ArrowLeft', 'ArrowLeft', 37],
    arrowright: ['ArrowRight', 'ArrowRight', 39], right: ['ArrowRight', 'ArrowRight', 39], home: ['Home', 'Home', 36], end: ['End', 'End', 35],
    pageup: ['PageUp', 'PageUp', 33], pgup: ['PageUp', 'PageUp', 33], pagedown: ['PageDown', 'PageDown', 34], pgdn: ['PageDown', 'PageDown', 34],
    insert: ['Insert', 'Insert', 45],
  };
  for (let i = 1; i <= 12; i++) KEYS[`f${i}`] = [`F${i}`, `F${i}`, 111 + i];
  const MODS = { control: 'ctrlKey', ctrl: 'ctrlKey', shift: 'shiftKey', alt: 'altKey', option: 'altKey', meta: 'metaKey', cmd: 'metaKey', command: 'metaKey', super: 'metaKey' };

  /** Parses "Control+Shift+A Enter" into a list of { key, code, keyCode, mods, char }. */
  function parseKeys(spec) {
    const presses = [];
    const tokens = String(spec).trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) throw new AgentError('keys is empty.');
    for (const token of tokens) {
      const parts = token.split('+');
      // "Control++" means Control and the plus key.
      if (token.endsWith('++')) {
        parts.splice(parts.length - 2, 2, '+');
      }
      const mods = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
      let main = null;
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        const lower = p.toLowerCase();
        if (i < parts.length - 1 && MODS[lower]) {
          mods[MODS[lower]] = true;
          continue;
        }
        if (i === parts.length - 1 && MODS[lower] && parts.length === 1) {
          main = { key: p[0].toUpperCase() + p.slice(1).toLowerCase(), code: `${p[0].toUpperCase()}${p.slice(1).toLowerCase()}Left`, keyCode: { ctrlKey: 17, shiftKey: 16, altKey: 18, metaKey: 91 }[MODS[lower]], char: null };
          continue;
        }
        if (KEYS[lower]) {
          const [key, code, keyCode] = KEYS[lower];
          main = { key, code, keyCode, char: key === ' ' ? ' ' : null };
        } else if ([...p].length === 1) {
          const ch = p;
          const upper = ch.toUpperCase();
          const isLetter = /[a-z]/i.test(ch);
          const isDigit = /[0-9]/.test(ch);
          main = {
            key: isLetter ? (mods.shiftKey ? upper : ch.toLowerCase()) : ch,
            code: isLetter ? `Key${upper}` : isDigit ? `Digit${ch}` : '',
            keyCode: isLetter ? upper.charCodeAt(0) : isDigit ? ch.charCodeAt(0) : 0,
            char: isLetter ? (mods.shiftKey ? upper : ch.toLowerCase()) : ch,
          };
        } else {
          throw new AgentError(`Unknown key "${p}". Use names like Enter, Tab, Escape, ArrowDown, or single characters.`);
        }
      }
      if (!main) throw new AgentError(`No key in "${token}".`);
      presses.push({ ...main, mods });
    }
    return presses;
  }

  function isEditable(el) {
    if (!el) return false;
    if (el.localName === 'textarea') return true;
    if (el.localName === 'input') return TEXT_INPUT_TYPES.has(inputType(el)) || inputType(el) === 'password';
    return !!el.isContentEditable;
  }

  function tabbables(doc = document) {
    const list = [];
    walk(doc.body || doc.documentElement, (el) => {
      if (isFocusable(el) && el.getAttribute('tabindex') !== '-1' && !el.disabled) list.push(el);
      return true;
    });
    return list;
  }

  function defaultButtonOf(form) {
    return [...form.elements].find((e) => (e.localName === 'button' && (e.type === 'submit')) || (e.localName === 'input' && ['submit', 'image'].includes(e.type))) || null;
  }

  function scrollStep(target, dy) {
    (target || document.scrollingElement || document.documentElement).scrollBy({ top: dy, behavior: 'instant' });
  }

  async function pressOne(press, target) {
    const { mods } = press;
    const init = { key: press.key, code: press.code, keyCode: press.keyCode, which: press.keyCode, bubbles: true, cancelable: true, composed: true, ...mods };
    const down = new KeyboardEvent('keydown', init);
    target.dispatchEvent(down);
    let prevented = down.defaultPrevented;
    const printable = press.char && !mods.ctrlKey && !mods.metaKey && !mods.altKey;
    if (printable && !prevented) {
      const kp = new KeyboardEvent('keypress', { ...init, charCode: press.char.charCodeAt(0) });
      target.dispatchEvent(kp);
      prevented = kp.defaultPrevented;
    }
    let effect = '';
    if (!prevented) effect = await defaultAction(press, target);
    target.dispatchEvent(new KeyboardEvent('keyup', init));
    return effect;
  }

  async function defaultAction(press, target) {
    const { key, mods } = press;
    const editable = isEditable(target);
    const accel = mods.ctrlKey || mods.metaKey;
    if (accel && key.toLowerCase() === 'a') {
      if (editable) selectAllIn(target);
      else document.execCommand('selectAll');
      return 'selected all';
    }
    if (accel) return '';
    if (press.char && !mods.altKey && key !== ' ') {
      if (editable) {
        if (isSensitive(target)) throw new AgentError('Typing into password or payment fields is not allowed.');
        if (!execInsert(target, press.char)) {
          if (target.localName === 'input' || target.localName === 'textarea') {
            nativeSetValue(target, target.value + press.char);
            fireInput(target, press.char);
          }
        }
      }
      return '';
    }
    switch (key) {
      case 'Enter': {
        if (target.localName === 'textarea' || (target.isContentEditable && target.localName !== 'input')) {
          target.ownerDocument.execCommand(target.localName === 'textarea' ? 'insertLineBreak' : 'insertParagraph');
          return 'inserted a line break';
        }
        if (target.localName === 'input' && target.form && !['button', 'submit', 'reset', 'checkbox', 'radio'].includes(inputType(target))) {
          const form = target.form;
          const btn = defaultButtonOf(form);
          if (btn) {
            if (btn.disabled) return 'the submit button is disabled';
            synthClick(btn);
          } else if (typeof form.requestSubmit === 'function') {
            form.requestSubmit();
          } else {
            form.submit();
          }
          return 'submitted the form';
        }
        if (['a', 'button', 'summary'].includes(target.localName) || ['button', 'link', 'menuitem', 'tab', 'option'].includes(roleOf(target))) {
          synthClick(target);
          return `activated ${describe(target)}`;
        }
        return '';
      }
      case ' ': {
        if (editable) {
          execInsert(target, ' ');
          return '';
        }
        if (['button', 'summary'].includes(target.localName) || (target.localName === 'input' && ['checkbox', 'radio', 'button', 'submit'].includes(inputType(target))) || ['button', 'checkbox', 'switch', 'radio', 'menuitem', 'tab'].includes(roleOf(target))) {
          synthClick(target);
          return `activated ${describe(target)}`;
        }
        scrollStep(null, mods.shiftKey ? -innerHeight * 0.85 : innerHeight * 0.85);
        return 'scrolled';
      }
      case 'Tab': {
        const list = tabbables();
        if (!list.length) return '';
        const idx = list.indexOf(target);
        const next = mods.shiftKey ? list[(idx <= 0 ? list.length : idx) - 1] : list[(idx + 1) % list.length];
        next.focus();
        return `focus moved to ${describe(next)}`;
      }
      case 'Backspace':
      case 'Delete':
        if (editable) {
          if (isSensitive(target)) throw new AgentError('Editing password or payment fields is not allowed.');
          if (!target.ownerDocument.execCommand(key === 'Backspace' ? 'delete' : 'forwardDelete') && 'value' in target) {
            const v = target.value;
            const s = target.selectionStart ?? v.length;
            const e = target.selectionEnd ?? v.length;
            const [a, b] = s !== e ? [s, e] : key === 'Backspace' ? [Math.max(0, s - 1), s] : [s, Math.min(v.length, s + 1)];
            nativeSetValue(target, v.slice(0, a) + v.slice(b));
            target.setSelectionRange?.(a, a);
            fireInput(target, null, key === 'Backspace' ? 'deleteContentBackward' : 'deleteContentForward');
          }
        }
        return '';
      case 'ArrowDown':
      case 'ArrowUp':
        if (target.localName === 'select' && !target.multiple) {
          const delta = key === 'ArrowDown' ? 1 : -1;
          const i = Math.min(Math.max(0, target.selectedIndex + delta), target.options.length - 1);
          if (i !== target.selectedIndex) {
            target.selectedIndex = i;
            fireInput(target, null);
            fireChange(target);
          }
          return `selected ${quote(target.options[i]?.text ?? '')}`;
        }
        if (!editable) scrollStep(null, key === 'ArrowDown' ? 40 : -40);
        return '';
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'Home':
      case 'End':
        if (editable && 'value' in target && target.setSelectionRange) {
          const v = target.value.length;
          let p = target.selectionStart ?? v;
          if (key === 'Home') p = 0;
          else if (key === 'End') p = v;
          else p = Math.min(Math.max(0, p + (key === 'ArrowRight' ? 1 : -1)), v);
          try { target.setSelectionRange(p, p); } catch { /* unsupported */ }
          return '';
        }
        if (!editable && (key === 'Home' || key === 'End')) {
          const se = document.scrollingElement || document.documentElement;
          se.scrollTo({ top: key === 'Home' ? 0 : se.scrollHeight, behavior: 'instant' });
          return 'scrolled';
        }
        if (!editable) (document.scrollingElement || document.documentElement).scrollBy({ left: key === 'ArrowRight' ? 40 : -40, behavior: 'instant' });
        return '';
      case 'PageDown':
      case 'PageUp':
        if (!editable) {
          scrollStep(null, key === 'PageDown' ? innerHeight * 0.85 : -innerHeight * 0.85);
          return 'scrolled';
        }
        return '';
      case 'Escape': {
        const dialog = [...document.querySelectorAll('dialog[open]')].pop();
        if (dialog) {
          const cancel = new Event('cancel', { cancelable: true });
          dialog.dispatchEvent(cancel);
          if (!cancel.defaultPrevented) dialog.close();
          return 'closed a dialog';
        }
        return '';
      }
      default:
        return '';
    }
  }

  async function pressKeys({ keys, ref, repeat = 1 }) {
    const presses = parseKeys(keys);
    if (ref) {
      const el = resolveRef(ref);
      await ensureInView(el);
      const focusTarget = editableTarget(el) || el;
      if (typeof focusTarget.focus === 'function') focusTarget.focus({ preventScroll: true });
    }
    const effects = [];
    for (let r = 0; r < repeat; r++) {
      for (const press of presses) {
        const target = deepActiveElement() || document.body;
        const effect = await pressOne(press, target);
        if (effect) effects.push(effect);
      }
    }
    await sleep(30);
    const unique = [...new Set(effects)];
    return { text: `Pressed ${keys}${repeat > 1 ? ` ×${repeat}` : ''}.${unique.length ? ` Effect: ${unique.join('; ')}.` : ''}` };
  }

  // ---------------------------------------------------------------------------
  // Scrolling and waiting.

  function scrollableAncestor(el) {
    let n = el;
    while (n && n !== document.body && n !== document.documentElement) {
      if (n.nodeType === Node.ELEMENT_NODE) {
        const cs = getComputedStyle(n);
        const canY = /(auto|scroll|overlay)/.test(cs.overflowY) && n.scrollHeight > n.clientHeight + 1;
        const canX = /(auto|scroll|overlay)/.test(cs.overflowX) && n.scrollWidth > n.clientWidth + 1;
        if (canY || canX) return n;
      }
      n = n.parentElement || n.getRootNode()?.host || null;
    }
    return document.scrollingElement || document.documentElement;
  }

  function scrollInfo(target) {
    const se = document.scrollingElement || document.documentElement;
    const isPage = target === se;
    const top = isPage ? window.scrollY : target.scrollTop;
    const left = isPage ? window.scrollX : target.scrollLeft;
    const h = isPage ? innerHeight : target.clientHeight;
    const w = isPage ? innerWidth : target.clientWidth;
    const atTop = top <= 1;
    const atBottom = top + h >= target.scrollHeight - 2;
    const pct = target.scrollHeight > h ? Math.round((top / (target.scrollHeight - h)) * 100) : 100;
    return `${isPage ? 'Page' : describe(target)} scroll position: ${Math.round(left)},${Math.round(top)} of ${target.scrollWidth - w},${Math.max(0, target.scrollHeight - h)} (${pct}%)${atTop ? ', at top' : ''}${atBottom ? ', at bottom' : ''}.`;
  }

  async function scroll({ ref, direction, amount }) {
    if (ref && !direction) {
      const el = resolveRef(ref);
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      await frame();
      return { text: `Scrolled ${describe(el)} into view.` };
    }
    const dir = direction || 'down';
    let target;
    if (ref) {
      const el = resolveRef(ref);
      const cs = getComputedStyle(el);
      target = /(auto|scroll|overlay)/.test(cs.overflowY + cs.overflowX) ? el : scrollableAncestor(el);
    } else {
      const se = document.scrollingElement || document.documentElement;
      if (se.scrollHeight > innerHeight + 1 || se.scrollWidth > innerWidth + 1) target = se;
      else {
        const center = elementFromPointDeep(Math.round(innerWidth / 2), Math.round(innerHeight / 2));
        target = center ? scrollableAncestor(center) : se;
      }
    }
    const se = document.scrollingElement || document.documentElement;
    const viewH = target === se ? innerHeight : target.clientHeight;
    const viewW = target === se ? innerWidth : target.clientWidth;
    const vertical = dir === 'up' || dir === 'down';
    const px = amount ?? Math.round((vertical ? viewH : viewW) * 0.8);
    const sign = dir === 'up' || dir === 'left' ? -1 : 1;
    target.scrollBy({ top: vertical ? sign * px : 0, left: vertical ? 0 : sign * px, behavior: 'instant' });
    await frame();
    return { text: `Scrolled ${dir} ${px}px. ${scrollInfo(target)}` };
  }

  function bodyText() {
    return (document.body?.innerText || document.documentElement?.innerText || '').toLowerCase();
  }

  function visibleNow(el) {
    if (!el || !el.isConnected) return false;
    if (!isRendered(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  }

  async function waitFor({ text, textGone, selector, ref, state = 'visible', timeout = 10 }) {
    const limit = Math.min(Math.max(timeout, 0.5), 60) * 1000;
    const start = Date.now();
    const stopSeq = indicator.stopSeq;
    let refEl = null;
    if (ref) {
      try {
        refEl = resolveRef(ref);
      } catch (err) {
        if (state !== 'hidden') throw err;
      }
    }
    const check = () => {
      if (text && !bodyText().includes(String(text).toLowerCase())) return false;
      if (textGone && bodyText().includes(String(textGone).toLowerCase())) return false;
      if (selector) {
        const matches = deepQueryAll(selector);
        const anyVisible = matches.some(visibleNow);
        if (state === 'visible' ? !anyVisible : anyVisible) return false;
      }
      if (ref) {
        const vis = visibleNow(refEl);
        if (state === 'visible' ? !vis : vis) return false;
      }
      return true;
    };
    while (true) {
      if (check()) {
        const parts = [];
        if (text) parts.push(`text ${quote(text)} is present`);
        if (textGone) parts.push(`text ${quote(textGone)} is gone`);
        if (selector) parts.push(`${quote(selector)} is ${state}`);
        if (ref) parts.push(`${ref} is ${state}`);
        return { text: `Condition met after ${((Date.now() - start) / 1000).toFixed(1)} s: ${parts.join(', ')}.` };
      }
      if (Date.now() - start > limit) {
        throw new AgentError(`Timed out after ${Math.round(limit / 1000)} s waiting for the condition.`);
      }
      if (indicator.stopSeq !== stopSeq) throw new AgentError('The user paused all agents.');
      await sleep(120);
    }
  }

  // ---------------------------------------------------------------------------
  // Activity indicator: a soft glow around the page edge and a compact status pill
  // with the agent's name, its current action and a Stop button.

  const IDLE_TTL_MS = 30_000;
  const STOPPED_MS = 5_000; // how long the "Stopped" confirmation stays
  const STOP_GRACE_MS = 1_500; // updates already on their way when Stop was pressed are ignored
  const INDICATOR_CSS = `
    * { box-sizing: border-box; }
    .wrap { position: absolute; inset: 0; pointer-events: none; }
    .frame { position: absolute; inset: 0; pointer-events: none; transition: opacity .4s ease; }
    .glow {
      position: absolute; inset: 0;
      box-shadow: inset 0 0 0 1.5px rgba(255, 112, 72, .78), inset 0 0 16px 1px rgba(232, 51, 109, .42), inset 0 0 56px 6px rgba(255, 107, 61, .14);
      animation: breathe 3.4s ease-in-out infinite;
    }
    .edge { position: absolute; overflow: hidden; }
    .edge.t { top: 0; left: 0; right: 0; height: 3px; }
    .edge.b { bottom: 0; left: 0; right: 0; height: 3px; }
    .edge.l { top: 0; bottom: 0; left: 0; width: 3px; }
    .edge.r { top: 0; bottom: 0; right: 0; width: 3px; }
    .edge::before { content: ''; position: absolute; opacity: .95; filter: blur(.6px); }
    .edge.t::before, .edge.b::before { top: 0; bottom: 0; left: -30%; width: 30%; background: linear-gradient(90deg, transparent, #ffd6b8 35%, #ff6b3d 60%, #e8336d 85%, transparent); }
    .edge.l::before, .edge.r::before { left: 0; right: 0; top: -30%; height: 30%; background: linear-gradient(180deg, transparent, #ffd6b8 35%, #ff6b3d 60%, #e8336d 85%, transparent); }
    .edge.t::before { animation: run-x 6s linear infinite; }
    .edge.r::before { animation: run-y 6s linear infinite 1.5s; }
    .edge.b::before { animation: run-x-back 6s linear infinite 3s; }
    .edge.l::before { animation: run-y-back 6s linear infinite 4.5s; }
    @keyframes breathe { 0%, 100% { opacity: .72; } 50% { opacity: 1; } }
    @keyframes run-x { 0% { transform: translateX(0); } 25%, 100% { transform: translateX(434%); } }
    @keyframes run-x-back { 0% { transform: translateX(434%); } 25%, 100% { transform: translateX(0); } }
    @keyframes run-y { 0% { transform: translateY(0); } 25%, 100% { transform: translateY(434%); } }
    @keyframes run-y-back { 0% { transform: translateY(434%); } 25%, 100% { transform: translateY(0); } }
    .wrap[data-state="idle"] .glow { animation-duration: 5.5s; opacity: .6; }
    .wrap[data-state="idle"] .edge { display: none; }
    .wrap[data-state="stopped"] .frame { opacity: 0; }

    .pill {
      position: absolute; left: 50%; bottom: 18px; transform: translateX(-50%);
      display: flex; align-items: center; gap: 10px;
      min-width: 248px; max-width: min(520px, calc(100vw - 24px));
      padding: 7px 7px 7px 8px; border-radius: 14px;
      background: rgba(23, 23, 28, .9);
      -webkit-backdrop-filter: blur(18px) saturate(1.6); backdrop-filter: blur(18px) saturate(1.6);
      color: #f5f5f7; text-align: left; letter-spacing: 0;
      font: 500 13px/1.25 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, Roboto, "Helvetica Neue", Arial, sans-serif;
      -webkit-font-smoothing: antialiased;
      box-shadow: 0 12px 32px -8px rgba(0, 0, 0, .5), 0 2px 6px rgba(0, 0, 0, .18), 0 0 0 1px rgba(255, 255, 255, .1), inset 0 1px 0 rgba(255, 255, 255, .07);
      pointer-events: auto; user-select: none; -webkit-user-select: none; cursor: default;
      animation: enter .26s cubic-bezier(.2, .8, .2, 1) both;
    }
    @keyframes enter { from { opacity: 0; transform: translate(-50%, 10px) scale(.97); } to { opacity: 1; transform: translate(-50%, 0) scale(1); } }
    .mark {
      position: relative; flex: 0 0 auto; width: 28px; height: 28px; border-radius: 50%;
      display: grid; place-items: center;
      background: linear-gradient(135deg, #ff6b3d, #e8336d);
      box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .16), 0 2px 8px rgba(232, 51, 109, .35);
    }
    .mark svg { width: 17px; height: 17px; display: block; }
    .ring {
      position: absolute; inset: -4px; border-radius: 50%;
      border: 2px solid rgba(255, 255, 255, .1); border-top-color: rgba(255, 200, 168, .95); border-right-color: rgba(255, 140, 110, .6);
      animation: spin .9s linear infinite;
    }
    .wrap[data-state="idle"] .ring, .wrap[data-state="stopped"] .ring { display: none; }
    .wrap[data-state="stopped"] .mark { background: #4a4b55; box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .14); }
    @keyframes spin { to { transform: rotate(360deg); } }
    .text { display: flex; flex-direction: column; min-width: 0; flex: 1 1 auto; gap: 1px; }
    .who { font-weight: 650; font-size: 13px; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .what { font-size: 12px; font-weight: 450; color: rgba(245, 245, 247, .66); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .stop {
      all: unset; box-sizing: border-box; flex: 0 0 auto;
      display: inline-flex; align-items: center; gap: 7px; height: 30px; padding: 0 12px 0 11px; border-radius: 9px;
      font: 600 12.5px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, Roboto, "Helvetica Neue", Arial, sans-serif;
      color: #fff; background: rgba(255, 255, 255, .13); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, .16);
      cursor: pointer; transition: background-color .12s ease;
    }
    .stop:hover { background: rgba(255, 255, 255, .21); }
    .stop:active { background: rgba(255, 255, 255, .28); }
    .stop:focus-visible { outline: 2px solid #ffb48f; outline-offset: 2px; }
    .stop .sq { width: 8px; height: 8px; border-radius: 2px; background: currentColor; }
    .wrap[data-state="stopped"] .stop { display: none; }
    @media (max-width: 520px) {
      .pill { left: 10px; right: 10px; bottom: 10px; transform: none; min-width: 0; max-width: none; animation-name: enter-small; }
      @keyframes enter-small { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: none; } }
    }
    @media (max-height: 240px) { .what { display: none; } .pill { bottom: 8px; } }
    @media (prefers-reduced-motion: reduce) {
      .glow, .ring, .pill { animation: none; }
      .glow { opacity: .9; }
      .edge { display: none; }
      .frame, .stop { transition: none; }
    }
    @media (forced-colors: active) {
      .pill { background: Canvas; color: CanvasText; border: 1px solid CanvasText; }
      .who, .what { color: CanvasText; }
      .stop { border: 1px solid ButtonText; color: ButtonText; background: ButtonFace; }
      .glow { box-shadow: inset 0 0 0 3px Highlight; }
    }
    @media print { .wrap { display: none; } }
  `;

  const indicator = { host: null, els: null, timer: null, hiddenForCapture: false, state: 'hidden', busy: 0, stopSeq: 0, stoppedAt: 0, styles: '' };

  function hostStyle(host, overrides = {}) {
    const props = {
      position: 'fixed', inset: '0', margin: '0', padding: '0', border: '0', 'z-index': '2147483647',
      'pointer-events': 'none', display: 'block', visibility: 'visible', opacity: '1', contain: 'strict',
      transform: 'none', filter: 'none', 'clip-path': 'none', background: 'transparent', ...overrides,
    };
    for (const [k, v] of Object.entries(props)) host.style.setProperty(k, v, 'important');
  }

  function h(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function logoMark() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 128 128');
    svg.setAttribute('aria-hidden', 'true');
    const corners = document.createElementNS(NS, 'path');
    corners.setAttribute('d', 'M30 52V40A10 10 0 0 1 40 30H52M98 52V40A10 10 0 0 0 88 30H76M30 76V88A10 10 0 0 0 40 98H52M98 76V88A10 10 0 0 1 88 98H76');
    corners.setAttribute('fill', 'none');
    corners.setAttribute('stroke', '#fff');
    corners.setAttribute('stroke-width', '11');
    corners.setAttribute('stroke-linecap', 'round');
    const cursor = document.createElementNS(NS, 'path');
    cursor.setAttribute('d', 'M50 42L50 86L60.5 76L68 92.5L76.5 88.5L69 72.5L83 72.5Z');
    cursor.setAttribute('fill', '#fff');
    svg.append(corners, cursor);
    return svg;
  }

  /** Constructable style sheets are not affected by a page's style-src policy; <style> is the fallback. */
  function applyStyles(root) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(INDICATOR_CSS);
      root.adoptedStyleSheets = [sheet];
      if (root.adoptedStyleSheets.length === 1) return 'sheet';
    } catch {
      /* fall back below */
    }
    root.append(h('style', '', INDICATOR_CSS));
    return 'element';
  }

  function buildIndicator() {
    const host = document.createElement(HOST_TAG);
    hostStyle(host);
    const root = host.attachShadow({ mode: 'closed' });
    indicator.styles = applyStyles(root);
    const wrap = h('div', 'wrap');
    const frameEl = h('div', 'frame');
    frameEl.append(h('div', 'glow'), h('div', 'edge t'), h('div', 'edge r'), h('div', 'edge b'), h('div', 'edge l'));
    const pill = h('div', 'pill');
    pill.setAttribute('role', 'group');
    pill.setAttribute('aria-label', 'AI agent activity');
    const mark = h('div', 'mark');
    mark.append(logoMark(), h('div', 'ring'));
    const text = h('div', 'text');
    const who = h('div', 'who');
    const what = h('div', 'what');
    text.append(who, what);
    const stop = h('button', 'stop');
    stop.type = 'button';
    stop.append(h('span', 'sq'), document.createTextNode('Stop'));
    stop.addEventListener('click', (event) => {
      if (!event.isTrusted) return; // page scripts cannot press Stop
      event.stopPropagation();
      indicator.stopSeq++;
      indicator.stoppedAt = Date.now();
      setIndicator({ state: 'stopped', client: 'Stopped', action: 'All agents are paused. Resume from the Trap in Chrome button.', ttlMs: STOPPED_MS });
      try {
        Promise.resolve(ext.runtime.sendMessage({ type: 'user_stop' })).catch(() => {});
      } catch {
        /* extension reloaded */
      }
    });
    // Keep page handlers from seeing clicks and keys meant for the indicator.
    for (const type of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'keydown', 'keyup']) {
      pill.addEventListener(type, (event) => event.stopPropagation());
    }
    pill.append(mark, text, stop);
    wrap.append(frameEl, pill);
    root.append(wrap);
    indicator.host = host;
    indicator.els = { wrap, pill, who, what, stop };
  }

  /**
   * Shows or updates the indicator. state: 'busy' (an action is running), 'idle' (between
   * steps), 'stopped' (the user pressed Stop) or 'hidden'. The indicator hides itself after
   * ttlMs unless an action is still running.
   */
  function setIndicator({ state = 'busy', client, action, ttlMs, paused = false } = {}) {
    if (paused) indicator.stopSeq++; // agents were paused from the toolbar: end waits on this page
    if (indicator.state === 'stopped' && state !== 'stopped') {
      // Keep the "Stopped" confirmation in view. Pausing hides indicators everywhere; only a
      // new action, after the user resumed, replaces it early.
      const age = Date.now() - indicator.stoppedAt;
      if (age < STOPPED_MS && (state !== 'busy' || age < STOP_GRACE_MS)) return;
    }
    if (state === 'hidden') return hideIndicator();
    if (!document.documentElement) return;
    if (!indicator.host) buildIndicator();
    const { wrap, who, what, stop } = indicator.els;
    const name = truncate(client || 'AI agent', 48);
    who.textContent = name;
    what.textContent = truncate(action || (state === 'idle' ? 'Waiting for the next step' : 'Working'), 90);
    wrap.dataset.state = state;
    stop.setAttribute('aria-label', `Stop ${name} and pause all agents`);
    stop.title = 'Pause all agents in this browser';
    indicator.state = state;
    if (!indicator.host.isConnected) document.documentElement.append(indicator.host);
    hostStyle(indicator.host, { display: indicator.hiddenForCapture ? 'none' : 'block' });
    scheduleHide(ttlMs ?? IDLE_TTL_MS);
  }

  function scheduleHide(ms) {
    clearTimeout(indicator.timer);
    indicator.timer = setTimeout(() => {
      if (indicator.busy > 0) return scheduleHide(ms);
      hideIndicator();
    }, ms);
  }

  function hideIndicator() {
    clearTimeout(indicator.timer);
    indicator.state = 'hidden';
    if (indicator.host) indicator.host.remove();
  }

  /** Words for the action, naming the element when the command targets one. */
  function describeAction(cmd, args, base) {
    if (!args.ref) return base;
    let target;
    try {
      target = resolveRef(args.ref);
    } catch {
      return base;
    }
    const name = truncate(nameOf(target, roleOf(target)) || '', 40);
    if (!name) return base;
    const phrases = {
      click: `Clicking “${name}”`,
      type: `Typing in “${name}”`,
      hover: `Pointing at “${name}”`,
      keys: `${base} in “${name}”`,
      scroll: `Scrolling to “${name}”`,
      wait: `Waiting for “${name}”`,
      snapshot: `Reading “${name}”`,
      text: `Reading “${name}”`,
    };
    return phrases[cmd] ?? base;
  }

  function indicatorState() {
    const host = indicator.host;
    const shown = Boolean(host?.isConnected) && host.style.getPropertyValue('display') !== 'none';
    const box = (node) => {
      if (!shown || !node?.isConnected) return null;
      const r = node.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    };
    const pill = indicator.els?.pill;
    return {
      shown,
      state: indicator.state,
      client: indicator.els?.who.textContent ?? '',
      action: indicator.els?.what.textContent ?? '',
      pill: box(pill),
      stop: indicator.state === 'stopped' ? null : box(indicator.els?.stop),
      styled: shown ? getComputedStyle(pill).position === 'absolute' : false,
      styles: indicator.styles,
      stopSeq: indicator.stopSeq,
    };
  }

  // ---------------------------------------------------------------------------
  // Viewport info for screenshots and coordinate clicks.

  async function viewport({ hideIndicator: hide }) {
    if (indicator.host) {
      indicator.hiddenForCapture = !!hide;
      indicator.host.style.setProperty('display', hide ? 'none' : 'block', 'important');
      // Let the page repaint without the indicator before the browser captures it.
      if (hide && indicator.host.isConnected) await frame();
    }
    return {
      width: innerWidth,
      height: innerHeight,
      dpr: devicePixelRatio || 1,
      scrollX: Math.round(scrollX),
      scrollY: Math.round(scrollY),
      url: location.href,
      title: document.title,
    };
  }

  async function rectOf({ ref }) {
    const el = resolveRef(ref);
    await ensureInView(el);
    const r = viewportRect(el);
    const x = Math.max(0, r.x);
    const y = Math.max(0, r.y);
    const right = Math.min(innerWidth, r.x + r.width);
    const bottom = Math.min(innerHeight, r.y + r.height);
    if (right <= x || bottom <= y) throw new AgentError(`${describe(el)} has no visible area.`);
    return { x, y, width: right - x, height: bottom - y, description: describe(el) };
  }

  // ---------------------------------------------------------------------------

  const COMMANDS = {
    snapshot,
    find,
    text: extractText,
    click,
    hover,
    type: typeText,
    fill,
    keys: pressKeys,
    scroll,
    wait: waitFor,
    viewport,
    rect: rectOf,
    indicator: (update) => (setIndicator(update), {}),
    indicatorState,
    ping: () => ({ ok: true }),
  };

  async function run(cmd, args = {}) {
    const fn = COMMANDS[cmd];
    if (!fn) return { error: `Unknown page command ${cmd}` };
    const show = Boolean(args.indicator) && cmd !== 'indicator' && cmd !== 'indicatorState';
    try {
      if (show) {
        indicator.busy++;
        setIndicator({ state: 'busy', client: args.indicator.client, action: describeAction(cmd, args, args.indicator.action || 'Working') });
      }
      const result = await fn(args);
      return result ?? {};
    } catch (err) {
      return { error: err instanceof AgentError ? err.message : `Page error: ${err?.message || err}` };
    } finally {
      if (show) indicator.busy = Math.max(0, indicator.busy - 1);
    }
  }

  Object.defineProperty(globalThis, '__trapInChrome', {
    value: Object.freeze({ run, version: '0.2.0', _test: { parseKeys, roleOf, nameOf, describeAction, setIndicator, indicatorState } }),
    configurable: false,
    enumerable: false,
    writable: false,
  });
})();
