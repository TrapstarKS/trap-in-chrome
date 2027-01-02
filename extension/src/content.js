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
  // Element refs: ids for elements while the document lives. Every ref carries a random tag
  // for this document ("k3fz.e12"), so a ref from an earlier load of the page or from another
  // tab fails clearly instead of pointing at an unrelated element.

  const TAG_ALPHABET = 'bcdfghjkmnpqrstvwxz23456789';
  const DOC_TAG = (() => {
    const bytes = new Uint8Array(4);
    if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.from(bytes, (b) => TAG_ALPHABET[b % TAG_ALPHABET.length]).join('');
  })();
  const REF_PATTERN = /^([a-z0-9]{4})\.e(\d{1,9})$/;
  const refToEl = new Map();
  const elToRef = new WeakMap();
  let refCounter = 0;

  function refFor(el) {
    let ref = elToRef.get(el);
    if (!ref) {
      ref = `${DOC_TAG}.e${++refCounter}`;
      elToRef.set(el, ref);
      refToEl.set(ref, new WeakRef(el));
      if (refCounter % 500 === 0) pruneRefs();
    } else if (!refToEl.has(ref)) {
      // The page may reattach a node that was detached when pruneRefs ran.
      refToEl.set(ref, new WeakRef(el));
    }
    return ref;
  }

  function pruneRefs() {
    for (const [ref, weak] of refToEl) {
      const el = weak.deref();
      if (!el || !el.isConnected) refToEl.delete(ref);
    }
  }

  function cleanRef(ref) {
    return String(ref ?? '').trim().replace(/^\[?ref=/, '').replace(/\]$/, '');
  }

  function resolveRef(ref) {
    const key = cleanRef(ref);
    if (!key) throw new AgentError(`The ref is empty. Use a ref from read_page or find, such as ${DOC_TAG}.e12.`);
    const m = REF_PATTERN.exec(key);
    if (!m) {
      if (/^e\d+$/.test(key)) {
        throw new AgentError(`Ref ${key} has no page id. Refs now look like ${DOC_TAG}.e12 and belong to one page load; call read_page or find for current refs.`);
      }
      throw new AgentError(`${quote(truncate(key, 40))} is not a ref. Refs look like ${DOC_TAG}.e12; call read_page or find.`);
    }
    if (m[1] !== DOC_TAG) {
      throw new AgentError(`Ref ${key} comes from another page or an earlier load of this page (refs here start with ${DOC_TAG}.). Call read_page or find again.`);
    }
    const el = refToEl.get(key)?.deref();
    if (!el || !el.isConnected) {
      throw new AgentError(`Element ${key} is no longer on the page. Call read_page or find again.`);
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

  const STOP_WALK = Symbol('stop');

  /** Visit rendered elements in order. Return false to skip children, STOP_WALK to finish. */
  function walk(root, visit) {
    const stack = [[root, 0]];
    while (stack.length) {
      const [node, depth] = stack.pop();
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      if (isHidden(node)) continue;
      const result = visit(node, depth);
      if (result === STOP_WALK) return;
      if (result === false) continue;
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
      // Only the initial scope can itself be a shadow host or a frame.
      if (r === root && root !== document) visitEmbedded(r);
      for (const el of r.querySelectorAll('*')) visitEmbedded(el);
    };
    const visitEmbedded = (el) => {
      if (isOurs(el)) return;
      const sr = shadowOf(el);
      if (sr) visitRoot(sr);
      if (el.localName === 'iframe' || el.localName === 'frame') {
        try {
          if (el.contentDocument) visitRoot(el.contentDocument);
        } catch { /* cross-origin */ }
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
  function contentText(el, budget = 200, requireComplete = false) {
    let out = '';
    const alts = [];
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
          out += ` \u0002${alts.length}\u0002 `;
          alts.push(collapse(node.alt));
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
    // An exact search must never accept a prefix that happens to end at the budget.
    if (requireComplete && stack.length) return null;
    if (!alts.length) return collapse(out);
    // A thumbnail next to its own name ("Bitcoin" image + "Bitcoin") is said once.
    const plain = collapse(out.replace(/\u0002\d+\u0002/g, ' ')).toLowerCase();
    return collapse(
      out.replace(/\u0002(\d+)\u0002/g, (_, i) => {
        const alt = alts[Number(i)];
        return alt && plain.includes(alt.toLowerCase()) ? '' : alt;
      }),
    );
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

  function nameOf(el, role, exact = false) {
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
      const t = contentText(el, exact ? 8192 : 200, exact);
      if (t === null) return '';
      if (t) return t;
    }
    if (role === 'textbox' && el.isContentEditable) {
      return collapse(el.getAttribute('aria-placeholder') || el.getAttribute('data-placeholder') || el.title);
    }
    return collapse(el.title);
  }

  function isSensitive(el) {
    if (el.localName !== 'input' && el.localName !== 'textarea' && el.localName !== 'select') return false;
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
    if (el.localName === 'select' && !isSensitive(el)) {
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

  const SIDE_ROLES = new Set(['navigation', 'complementary', 'tree']);
  const ALERT_ROLES = new Set(['alert', 'alertdialog']);
  const COLLAPSE_MIN_CONTROLS = 12;
  const COLLAPSE_MIN_TEXT = 600;

  /** The page's main content: the largest visible main landmark with text, or null. */
  function mainRegion() {
    let best = null;
    let bestSize = 0;
    for (const el of document.querySelectorAll('main, [role=main]')) {
      if (isHidden(el) || el.closest(`[aria-hidden="true"]`)) continue;
      const size = collapse(el.innerText ?? el.textContent).length;
      if (size > bestSize) {
        best = el;
        bestSize = size;
      }
    }
    return best;
  }

  /** Read current notices before a long main region, even inside a collapsed sidebar. */
  function noticesOutside(main) {
    const selector = 'dialog[open], [role=dialog], [role=alert i], [role=alertdialog i], [aria-modal="true"]';
    const out = [];
    for (const el of document.querySelectorAll(selector)) {
      if (main && (main.contains(el) || el.contains(main))) continue;
      if (isHidden(el) || el.closest('[aria-hidden="true"]')) continue;
      // A dialog can itself contain alerts. Read the outermost notice once.
      if (el.parentElement?.closest(selector)) continue;
      out.push(el);
    }
    return out;
  }

  function isSideRegion(el, role = roleOf(el)) {
    return SIDE_ROLES.has(role);
  }

  /** Counts controls in a region for a collapsed summary line. */
  function regionSummary(el) {
    const count = (sel) => el.querySelectorAll(sel).length;
    const parts = [];
    const links = count('a[href], [role=link]');
    const buttons = count('button, [role=button], input[type=button], input[type=submit]');
    const items = count('[role=treeitem], [role=menuitem]');
    const fields = count('input:not([type=hidden]):not([type=button]):not([type=submit]), select, textarea');
    if (links) parts.push(`${links} link${links === 1 ? '' : 's'}`);
    if (buttons) parts.push(`${buttons} button${buttons === 1 ? '' : 's'}`);
    if (items) parts.push(`${items} item${items === 1 ? '' : 's'}`);
    if (fields) parts.push(`${fields} field${fields === 1 ? '' : 's'}`);
    return { text: parts.join(', ') || 'text only', controls: links + buttons + items + fields };
  }

  function snapshot({ ref, filter = 'all', maxChars = 20000, region = 'main' }) {
    const body = document.body || document.documentElement;
    const root = ref ? resolveRef(ref) : body;
    const interactiveOnly = filter === 'interactive';
    const focused = !ref && region !== 'all';
    const main = focused ? mainRegion() : null;
    const notices = focused ? noticesOutside(main) : [];
    const lines = [];
    const refs = [];
    const sections = [];
    let size = 0;
    let truncated = false;
    let omitted = 0;
    let collapsed = 0;

    const push = (depth, text, el) => {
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
      if (el && refs.length < 500) refs.push(refFor(el));
    };
    const flush = (acc, depth) => {
      if (!acc || acc.mute) return;
      const t = collapse(acc.text);
      acc.text = '';
      if (t) push(depth, `text: ${truncate(t, 300)}`);
    };

    const visit = (node, depth, acc, guard, skip) => {
      if (guard > 600 || (truncated && omitted > 3000)) return;
      if (node.nodeType === Node.TEXT_NODE) {
        if (acc && (!interactiveOnly || acc.notice) && !acc.mute && node.nodeValue) acc.text += ` ${node.nodeValue}`;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      if (el !== root && isHidden(el)) return;
      const role = roleOf(el);
      if (skip?.has(el)) {
        if (el !== main) return;
        flush(acc, depth);
        push(interactiveOnly ? 0 : depth, `${role ?? 'region'} [ref=${refFor(el)}] (shown above)`, el);
        return;
      }
      if (['main', 'form', 'navigation', 'complementary', 'region', 'search', 'dialog'].includes(role) && sections.length < 8) {
        sections.push(`${role}${nameOf(el, role) ? ` ${quote(truncate(nameOf(el, role), 30))}` : ''} [ref=${refFor(el)}]`);
      }
      if (focused && el !== root && isSideRegion(el, role) && !(main && el.contains(main))) {
        const summary = regionSummary(el);
        const textSize = summary.controls < COLLAPSE_MIN_CONTROLS ? collapse(el.innerText ?? '').length : Infinity;
        if (summary.controls >= COLLAPSE_MIN_CONTROLS || textSize >= COLLAPSE_MIN_TEXT) {
          flush(acc, depth);
          const name = nameOf(el, role);
          push(interactiveOnly ? 0 : depth, `${role}${name ? ` ${quote(truncate(name, 60))}` : ''} [ref=${refFor(el)}] (collapsed: ${summary.text}; pass this ref to read it)`, el);
          collapsed++;
          return;
        }
      }
      const interactive = (role && INTERACTIVE_ROLES.has(role)) || (!role && el !== document.body && isFocusable(el));
      let emit;
      if (interactiveOnly) emit = interactive || role === 'heading' || role === 'dialog' || role === 'iframe' || ALERT_ROLES.has(role);
      else emit = interactive || (role && STRUCTURE_ROLES.has(role) && (role !== 'group' && role !== 'figure' ? true : !!nameOf(el, role)));
      if (el === root && ref) emit = true;
      const kids = childNodesOf(el);
      // Empty live regions are often mounted before there is anything to announce.
      if (role === 'alert' && el !== root && !kids.length && !nameOf(el, role)) return;
      if (!emit) {
        for (const kid of kids) visit(kid, depth, acc, guard + 1, skip);
        return;
      }
      flush(acc, depth);
      const lineDepth = interactiveOnly ? 0 : depth;
      if (!interactiveOnly && (role === 'paragraph' || role === 'code' || role === 'blockquote') && !el.querySelector(INTERACTIVE_SELECTOR)) {
        const t = role === 'code' ? collapse(el.textContent) : contentText(el, 500);
        if (t) push(lineDepth, `${role} [ref=${refFor(el)}]: ${truncate(t, role === 'code' ? 600 : 400)}`, el);
        return;
      }
      push(lineDepth, GROUPING_ROLES.has(role) && !nameOf(el, role) ? `${role} [ref=${refFor(el)}]` : describe(el, { role: role ?? (el.isContentEditable ? 'textbox' : 'generic') }), el);
      const summarized = (role && NAME_FROM_CONTENT.has(role) && !GROUPING_ROLES.has(role)) || role === 'textbox' || role === 'img' || role === 'combobox' || role === 'listbox' || el.localName === 'select';
      if (summarized && !el.querySelector(INTERACTIVE_SELECTOR) && !shadowOf(el)) return;
      const childAcc = { text: '', mute: summarized, notice: ALERT_ROLES.has(role) };
      for (const kid of kids) visit(kid, depth + 1, childAcc, guard + 1, skip);
      flush(childAcc, depth + 1);
    };

    const header = [`Page: ${quote(document.title || '')} ${location.href}`];
    for (const notice of notices) {
      const acc = { text: '', mute: false };
      visit(notice, 0, acc, 0, null);
      flush(acc, 0);
    }
    if (main) {
      // Main content first, so a budget-limited outline shows what matters; the rest follows.
      const mainAcc = { text: '', mute: false };
      visit(main, 0, mainAcc, 0, null);
      flush(mainAcc, 0);
      if (!truncated) lines.push('Outside main:');
      const restAcc = { text: '', mute: false };
      visit(root, 0, restAcc, 0, new Set([main, ...notices]));
      flush(restAcc, 0);
      header.push(`Main content first${collapsed ? '; large navigation and sidebars are collapsed' : ''}. Pass region "all" for document order${collapsed ? ' with nothing collapsed' : ''}.`);
    } else {
      const rootAcc = { text: '', mute: false };
      visit(root, 0, rootAcc, 0, notices.length ? new Set(notices) : null);
      flush(rootAcc, 0);
      if (collapsed) header.push('Large navigation and sidebars are collapsed; pass their ref to read them, or region "all".');
    }

    const out = header.concat(lines);
    if (truncated) {
      const where = sections.filter((s) => !s.startsWith('navigation') || sections.length < 4).slice(0, 5).join(', ');
      if (interactiveOnly) {
        out.push(
          `… ${omitted}+ more interactive elements not shown. Pass the ref of a section to read only it${where ? ` (${where})` : ''}, raise maxChars (up to 100000), or use find with words from the control's label.`,
        );
      } else {
        out.push(
          `… output truncated (${omitted}+ more items). Use filter "interactive" for controls only, pass the ref of a section${where ? ` (${where})` : ''}, or use find or get_text.`,
        );
      }
    }
    if (!lines.length) out.push(interactiveOnly ? '(no interactive elements found)' : '(page has no readable content yet)');
    return { text: out.join('\n'), refs };
  }

  // ---------------------------------------------------------------------------
  // find: rank elements by query words, or match a CSS selector.

  const ROLE_WORDS = {
    button: ['button', 'btn'],
    link: ['link', 'anchor'],
    textbox: ['input', 'field', 'textbox', 'box', 'text'],
    searchbox: ['search', 'input', 'field', 'box', 'searchbox'],
    checkbox: ['checkbox', 'check', 'tick'],
    radio: ['radio', 'option'],
    combobox: ['dropdown', 'select', 'combobox', 'menu'],
    listbox: ['list', 'select', 'listbox'],
    option: ['option', 'choice', 'item'],
    heading: ['heading', 'title', 'header'],
    img: ['image', 'img', 'picture', 'icon', 'logo'],
    tab: ['tab'],
    menuitem: ['menu', 'item', 'menuitem'],
    menuitemcheckbox: ['menu', 'item', 'menuitem', 'checkbox', 'check'],
    menuitemradio: ['menu', 'item', 'menuitem', 'radio', 'option'],
    treeitem: ['tree', 'item', 'treeitem', 'node'],
    switch: ['switch', 'toggle'],
    slider: ['slider', 'range'],
    spinbutton: ['number', 'spinner', 'field', 'input'],
    dialog: ['dialog', 'modal', 'popup'],
    alertdialog: ['alertdialog', 'dialog', 'modal', 'popup'],
    gridcell: ['cell'],
  };
  /** Words that only ever name a kind of control. Other words must match a name or label. */
  const PURE_ROLE_WORDS = new Set([
    'button', 'btn', 'link', 'anchor', 'input', 'field', 'textbox', 'searchbox', 'box', 'checkbox', 'radio', 'dropdown',
    'combobox', 'listbox', 'option', 'choice', 'heading', 'image', 'img', 'picture', 'icon', 'menu', 'menuitem', 'item',
    'treeitem', 'switch', 'toggle', 'slider', 'spinner', 'dialog', 'alert', 'alertdialog', 'modal', 'control', 'element', 'cell', 'tab',
  ]);

  /** "options" → "option", "buttons" → "button", for role words only. */
  function roleWord(w) {
    if (PURE_ROLE_WORDS.has(w)) return w;
    const singular = w.replace(/(es|s)$/, '');
    if (PURE_ROLE_WORDS.has(singular)) return singular;
    if (PURE_ROLE_WORDS.has(w.replace(/s$/, ''))) return w.replace(/s$/, '');
    return w;
  }

  /** In the viewport and not cut off by a scroll panel, an overflow clip or a frame. */
  function inViewport(el) {
    const r = clippedRect(el);
    return r.width > 0 && r.height > 0;
  }

  const parentOf = (n) => n.parentElement || n.getRootNode?.()?.host || null;

  /**
   * The part of el's box that can be seen, in top-window coordinates: cut by ancestors whose
   * overflow clips (scroll panels, overflow hidden or clip), by frames and by the window. An
   * absolutely positioned box skips ancestors below its containing block; a fixed box skips all.
   */
  function clippedRect(el) {
    const r = el.getBoundingClientRect();
    let left = r.left;
    let top = r.top;
    let right = r.right;
    let bottom = r.bottom;
    const doc = el.ownerDocument;
    const win = doc.defaultView || window;
    const styleOf = (n) => win.getComputedStyle(n);
    const own = styleOf(el);
    let skip = own.position === 'absolute';
    if (own.position !== 'fixed') {
      for (let a = parentOf(el), depth = 0; a && a.nodeType === Node.ELEMENT_NODE && depth < 200; a = parentOf(a), depth++) {
        if (a === doc.body || a === doc.documentElement) break;
        const cs = styleOf(a);
        const positioned = cs.position !== 'static' || (cs.transform && cs.transform !== 'none');
        if (positioned) skip = false;
        if (!skip && cs.display !== 'inline' && cs.display !== 'contents') {
          const b = a.getBoundingClientRect();
          const x = b.left + a.clientLeft;
          const y = b.top + a.clientTop;
          if (cs.overflowX !== 'visible') {
            left = Math.max(left, x);
            right = Math.min(right, x + a.clientWidth);
          }
          if (cs.overflowY !== 'visible') {
            top = Math.max(top, y);
            bottom = Math.min(bottom, y + a.clientHeight);
          }
        }
        if (cs.position === 'fixed') break;
        if (cs.position === 'absolute') skip = true;
        if (right <= left || bottom <= top) break;
      }
    }
    left = Math.max(left, 0);
    top = Math.max(top, 0);
    right = Math.min(right, win.innerWidth);
    bottom = Math.min(bottom, win.innerHeight);
    let box = { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
    const frame = win !== window ? win.frameElement : null;
    if (frame && box.width > 0 && box.height > 0) {
      const fr = frame.getBoundingClientRect();
      const fx = box.x + fr.left + frame.clientLeft;
      const fy = box.y + fr.top + frame.clientTop;
      const outer = clippedRect(frame);
      const l = Math.max(fx, outer.x);
      const t = Math.max(fy, outer.y);
      const rr = Math.min(fx + box.width, outer.x + outer.width);
      const bb = Math.min(fy + box.height, outer.y + outer.height);
      box = { x: l, y: t, width: Math.max(0, rr - l), height: Math.max(0, bb - t) };
    }
    return box;
  }

  /** Short list of unnamed controls in view, for "nothing matches" hints. */
  function unnamedControlsInView(root, limit = 8) {
    const out = [];
    walk(root, (el) => {
      if (out.length >= limit) return false;
      const role = roleOf(el);
      const interactive = (role && INTERACTIVE_ROLES.has(role)) || (!role && isFocusable(el));
      if (interactive && inViewport(el) && !nameOf(el, role) && !el.getAttribute('placeholder')) {
        const { x, y } = centerOf(el);
        out.push(`${role ?? el.localName} [ref=${refFor(el)}] at (${x}, ${y})`);
        return false;
      }
      return true;
    });
    return out;
  }

  function describeMatch(el) {
    const role = roleOf(el);
    const name = ALERT_ROLES.has(role) ? nameOf(el, role) || collapse(el.innerText ?? el.textContent) : undefined;
    return describe(el, { role, name });
  }

  function find({ query, selector, ref, exact = false, limit = 10 }) {
    const q = norm(query);
    if (!q && !selector?.trim()) throw new AgentError('Pass query or selector.');
    if (exact && selector) throw new AgentError('Use exact with query only. Omit selector to match a name.');
    if (q && selector) throw new AgentError('Pass only one of query or selector.');
    const scope = ref != null ? resolveRef(ref) : null;
    const root = scope ?? document.body ?? document.documentElement;
    const where = scope ? ` within ${cleanRef(ref)}` : '';
    if (scope && isHidden(scope)) throw new AgentError(`Element ${cleanRef(ref)} is hidden. Use a visible ref from read_page or find.`);
    if (selector || exact) {
      let matches;
      if (selector) {
        matches = deepQueryAll(selector, scope ?? document).filter((el) => !isHidden(el));
        // querySelectorAll only returns descendants. Include the scope itself, like walk.
        if (scope?.matches(selector)) matches.unshift(scope);
      } else {
        matches = [];
        walk(root, (el) => {
          if (norm(nameOf(el, roleOf(el), true)) === q) matches.push(el);
        });
      }
      if (!matches.length) {
        const text = selector ? `No visible element matches ${quote(selector)}${where}.` : `Nothing matches ${quote(query)} exactly${where}. Try without exact.`;
        return { text, refs: [] };
      }
      const shown = matches.slice(0, limit);
      const lines = shown.map((el) => `- ${describeMatch(el)}${inViewport(el) ? '' : ' (offscreen)'}`);
      const more = matches.length > limit ? `\n… ${matches.length - limit} more` : '';
      const count = matches.length === 1 ? '1 match' : `${matches.length} matches`;
      return { text: `${count} for ${quote(selector || query)}${where}:\n${lines.join('\n')}${more}`, refs: shown.map(refFor) };
    }
    const words = q.replace(/\balert dialogs?\b/g, 'alertdialog').split(/\s+/).filter(Boolean).map(roleWord);
    const candidates = new Map();
    walk(root, (el) => {
      const role = roleOf(el);
      const interactive = (role && INTERACTIVE_ROLES.has(role)) || isFocusable(el);
      if (interactive || role === 'heading' || role === 'img' || role === 'dialog' || role === 'tab' || ALERT_ROLES.has(role)) {
        candidates.set(el, role ?? 'generic');
      }
      return true;
    });
    // Text matches: smallest element whose own text contains the query.
    const tw = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    let scanned = 0;
    while ((n = tw.nextNode()) && scanned < 20000) {
      scanned++;
      const v = n.nodeValue;
      if (!v || v.length < 2) continue;
      const lower = v.toLowerCase();
      if (!words.some((w) => w.length > 2 && lower.includes(w)) && !lower.includes(q)) continue;
      const parent = n.parentElement;
      if (!parent || isHidden(parent) || parent.closest('[aria-hidden="true"]')) continue;
      const closest = parent.closest('a[href], button, label, [role=button], [role=link], li, td, th, h1, h2, h3, h4, h5, h6, p, span, div');
      const target = closest && root.contains(closest) ? closest : parent;
      if (!candidates.has(target)) candidates.set(target, roleOf(target) ?? 'text');
    }
    const scored = [];
    const roleCounts = new Map();
    for (const [el, role] of candidates) {
      if (isOurs(el)) continue;
      const message = ALERT_ROLES.has(role) ? collapse(el.innerText ?? el.textContent).toLowerCase() : null;
      const name = nameOf(el, role === 'generic' || role === 'text' ? null : role).toLowerCase() || (message ?? contentText(el, 200).toLowerCase());
      if (role === 'alert' && !name) continue;
      const extra = [el.getAttribute('placeholder'), el.getAttribute('title'), el.getAttribute('aria-describedby') ? byIdText(el, el.getAttribute('aria-describedby')) : '', el.id, el.getAttribute('name')]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      const hay = message && name !== message ? `${name} ${extra} ${message}` : `${name} ${extra}`;
      const roleWords = ROLE_WORDS[role] ?? [];
      const isRoleWord = (w) => w === role || roleWords.includes(w);
      const roleMatched = words.some(isRoleWord);
      // A notice includes its controls' text. A button query should return the button alone.
      if (ALERT_ROLES.has(role) && !roleMatched && words.some((w) => PURE_ROLE_WORDS.has(w))) continue;
      // Words that are not about the kind of control must match its name or label, so
      // "Apply button" never lists every other button.
      const nameWords = words.filter((w) => !PURE_ROLE_WORDS.has(w) && !isRoleWord(w));
      const significant = nameWords.filter((w) => w.length > 2);
      const required = significant.length ? significant : nameWords;
      if (required.length && !required.some((w) => hay.includes(w))) continue;
      let score = 0;
      if (name === q) score += 100;
      else if (name.startsWith(q)) score += 70;
      else if (name.includes(q)) score += 55;
      else if (extra.includes(q)) score += 40;
      let matchedWords = 0;
      for (const w of words) {
        if (hay.includes(w)) {
          matchedWords++;
          score += 12;
        } else if (isRoleWord(w)) {
          matchedWords++;
          score += 10;
        }
      }
      if (matchedWords === 0) continue;
      // A query made only of role words ("options", "menu items") lists controls of that role.
      if (!required.length && !roleMatched) continue;
      if (matchedWords < words.length) score -= 8 * (words.length - matchedWords);
      if (INTERACTIVE_ROLES.has(role)) score += 6;
      if (inViewport(el)) score += 4;
      if (name.length > 120) score -= 10;
      scored.push({ el, score, role });
    }
    for (const role of candidates.values()) roleCounts.set(role, (roleCounts.get(role) ?? 0) + 1);
    scored.sort((a, b) => b.score - a.score);
    const top = scored.filter((s) => s.score > 0).slice(0, limit);
    if (!top.length) {
      const lines = [`Nothing matches ${quote(query)}${where}.`];
      const roles = words.filter((w) => PURE_ROLE_WORDS.has(w));
      const kinds = [...roleCounts].filter(([role]) => roles.some((w) => w === role || (ROLE_WORDS[role] ?? []).includes(w)));
      if (kinds.length) lines.push(`${scope ? 'The element' : 'The page'} has ${kinds.map(([role, n]) => `${n} ${role}${n === 1 ? '' : 's'}`).join(', ')}, but none is named or labeled with the other words.`);
      const unnamed = unnamedControlsInView(root);
      if (unnamed.length) lines.push(`Unnamed controls in view (no text or label; CSS pixel centers): ${unnamed.join('; ')}. A screenshot shows what they are; click them by ref.`);
      lines.push('Try other words, read_page, or a CSS selector.');
      return { text: lines.join('\n'), refs: [] };
    }
    const lines = top.map(({ el, role }) => {
      const desc = role === 'text' || role === 'generic' ? `${el.localName} ${quote(truncate(contentText(el, 160), 120))} [ref=${refFor(el)}]` : describeMatch(el);
      return `- ${desc}${inViewport(el) ? '' : ' (offscreen)'}`;
    });
    return { text: `Matches for ${quote(query)}${where}:\n${lines.join('\n')}`, refs: top.map(({ el }) => refFor(el)) };
  }

  // ---------------------------------------------------------------------------
  // Text helpers.

  const BLOCK_TAGS = new Set([
    'address', 'article', 'aside', 'blockquote', 'dd', 'details', 'dialog', 'div', 'dl', 'dt', 'fieldset', 'figcaption',
    'figure', 'footer', 'form', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'summary', 'table',
    'tbody', 'thead', 'tfoot', 'tr', 'ul', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'br', 'caption', 'search',
  ]);

  // ---------------------------------------------------------------------------
  // Table cells, shared by get_text and extract_table: visible text only, image alt text
  // without repeating the name beside it, and trend arrows only from unambiguous icon cues.

  const TABLE_SELECTOR = 'table, [role=table], [role=grid], [role=treegrid]';
  const ARIA_CELL_SELECTOR = '[role=cell], [role=gridcell], [role=columnheader], [role=rowheader]';
  const ICON_CLASS = /(^|[\s_-])(icon|icons|caret|arrow|chevron|triangle|glyph|fa|bi|mdi|material-icons|material-symbols[\w-]*)([\s_-]|$)/i;
  const UNKNOWN_ICON = '\u0001';

  /** ↑ or ↓ when a cue (title, label, test id, icon class, file name) names one direction only. */
  function directionCue(text) {
    const t = String(text ?? '')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .replace(/[_\-./#:]+/g, ' ');
    const up = /\b(arrow up|caret up|chevron up|triangle up|trending up|trend up|up arrow|up trend|increase[sd]?|increasing|rise|rising|gain|positive|upward|up)\b/.test(t);
    const down = /\b(arrow down|caret down|chevron down|triangle down|trending down|trend down|down arrow|down trend|decrease[sd]?|decreasing|fall|falling|drop|loss|negative|downward|down)\b/.test(t);
    if (up === down) return null;
    return up ? '↑' : '↓';
  }

  function classText(el) {
    const c = el.className;
    return String(typeof c === 'string' ? c : c?.baseVal ?? '');
  }

  /** Describes an icon element: { arrow, label }, or null when `el` is not an icon. */
  function iconCue(el) {
    const tag = el.localName;
    const cls = classText(el);
    const ligature = /material-(icons|symbols)/i.test(cls);
    const textless = !collapse(el.textContent);
    const iconLike =
      tag === 'svg' ||
      ligature ||
      (tag === 'i' && (textless || ICON_CLASS.test(cls))) ||
      (el.getAttribute('role') === 'img' && textless) ||
      (['span', 'em', 'div'].includes(tag) && textless && ICON_CLASS.test(cls));
    if (!iconLike) return null;
    const title = tag === 'svg' ? el.querySelector('title')?.textContent ?? '' : '';
    const use = tag === 'svg' ? el.querySelector('use') : null;
    const cues = [
      el.getAttribute('aria-label'),
      el.getAttribute('title'),
      el.getAttribute('data-testid'),
      el.getAttribute('data-test'),
      el.getAttribute('data-icon'),
      title,
      cls,
      ligature ? el.textContent : '',
      use ? use.getAttribute('href') || use.getAttribute('xlink:href') : '',
    ].filter(Boolean).join(' ');
    const label = collapse(el.getAttribute('aria-label') || el.getAttribute('title') || title);
    return { arrow: directionCue(cues), label: el.getAttribute('aria-hidden') === 'true' ? '' : label };
  }

  /** Visible text of a table cell. Header cells keep their plain text (no icons). */
  function cellText(cell, { header = false } = {}) {
    let out = '';
    const alts = [];
    let boundary = false; // crossed an element edge since the last text
    const visit = (node, ariaHidden) => {
      if (node.nodeType === Node.TEXT_NODE) {
        if (ariaHidden) return;
        const v = node.nodeValue;
        // "40.3%" in a badge and "89" right after it must not merge into "40.3%89".
        if (boundary && /[\d%]$/.test(out) && /^[\d+\-−(]/.test(v)) out += ' ';
        out += v;
        if (v) boundary = false;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      if (el !== cell && (SKIP_TAGS.has(el.localName) || isOurs(el) || !isRendered(el))) return;
      boundary = true;
      const hidden = ariaHidden || (el !== cell && el.getAttribute('aria-hidden') === 'true');
      if (el !== cell) {
        const icon = iconCue(el);
        if (icon) {
          if (header) return;
          if (icon.arrow) out += ` ${icon.arrow} `;
          else if (icon.label && !hidden) out += ` ${icon.label} `;
          else out += ` ${UNKNOWN_ICON} `;
          return;
        }
      }
      const tag = el.localName;
      if (tag === 'img') {
        const alt = collapse(el.getAttribute('alt'));
        const src = el.getAttribute('src') || '';
        const arrow = header ? null : directionCue(`${alt} ${src.split(/[?#]/)[0].split('/').pop()}`);
        if (arrow) out += ` ${arrow} `;
        else if (alt && !hidden) {
          out += ` \u0002${alts.length}\u0002 `;
          alts.push(alt);
        }
        return;
      }
      if (tag === 'input' || tag === 'select' || tag === 'textarea') {
        const v = valueOf(el);
        if (v) out += ` ${v} `;
        return;
      }
      if (tag === 'br') {
        out += ' ';
        return;
      }
      let previousElement = false;
      for (const kid of childNodesOf(el)) {
        const isElement = kid.nodeType === Node.ELEMENT_NODE;
        // Keep sibling elements apart: "89" and a "-40.3%" badge must not merge into "89-40.3%".
        if (isElement && previousElement && !/\s$/.test(out)) out += ' ';
        visit(kid, hidden);
        previousElement = isElement;
      }
      if (el !== cell && BLOCK_TAGS.has(tag)) out += ' ';
      boundary = true;
    };
    visit(cell, false);
    let text = collapse(out);
    const plain = collapse(text.replace(/\u0002\d+\u0002/g, ' ').replaceAll(UNKNOWN_ICON, ' ')).toLowerCase();
    text = text.replace(/\u0002(\d+)\u0002/g, (_, i) => {
      const alt = alts[Number(i)];
      const a = alt.toLowerCase();
      // A logo next to its own name ("Bitcoin" image + "Bitcoin") is said once.
      if (plain && (plain.includes(a) || a.includes(plain))) return '';
      return alt;
    });
    const numeric = /\d/.test(text.replaceAll(UNKNOWN_ICON, ''));
    text = text.replaceAll(UNKNOWN_ICON, numeric ? '[icon]' : '');
    text = collapse(text.replace(/(\[icon\]\s*){2,}/g, '[icon] '));
    return header ? text : separateChange(text);
  }

  // A value next to a percent-change badge, in either order: "89 ↓ 40.3%" or "↓ 40.3% 89".
  const CHANGE_PART = String.raw`(?:\[icon\]\s*)?[↑↓▲▼△▽⬆⬇]?\s*[+\-−]?\s*[<>≤≥~≈]?\s*[+\-−]?\s*\d(?:[\d.,']*\d)?\s*%`;
  const VALUE_PART = String.raw`\(?[+\-−]?[$€£¥₹]?\d(?:[\d.,']*\d)?\)?(?:\s?[KMBkmb])?`;
  const VALUE_THEN_CHANGE = new RegExp(`^(${VALUE_PART})\\s+(${CHANGE_PART})$`);
  const CHANGE_THEN_VALUE = new RegExp(`^(${CHANGE_PART})\\s*(${VALUE_PART})$`);
  const CHANGE_CUE = /[↑↓▲▼△▽⬆⬇+\-−<>≤≥~≈]|\[icon\]/;

  /** Writes a value and its change badge apart: "89 · ↓40.3%", "↓40.3% · 89". */
  function separateChange(text) {
    if (text.length > 80) return text;
    // The space can be a thousands separator in a single percentage.
    if (/^[+\-−]?\d{1,3}(?:\s\d{3})+(?:[.,]\d+)?\s*%$/.test(text)) return text;
    const tight = (c) => c.replace(/([↑↓▲▼△▽⬆⬇])\s+/, '$1').replace(/([<>≤≥~≈+\-−])\s+(?=[\d<>≤≥~≈+\-−])/g, '$1');
    let m = VALUE_THEN_CHANGE.exec(text);
    if (m) return `${m[1]} · ${tight(m[2])}`;
    m = CHANGE_THEN_VALUE.exec(text);
    if (m && CHANGE_CUE.test(m[1])) return `${tight(m[1])} · ${m[2]}`;
    return text;
  }

  function tableOf(row) {
    return row.closest(TABLE_SELECTOR);
  }

  function isHeaderCell(cell) {
    return cell.localName === 'th' || cell.getAttribute('role') === 'columnheader';
  }

  /** Visible cells of a row (td/th, or ARIA cells whose row is this one). */
  function rowCells(row) {
    if (row.localName === 'tr' && row.cells?.length) return [...row.cells].filter((c) => !isHidden(c));
    return [...row.querySelectorAll(ARIA_CELL_SELECTOR)].filter((c) => c.closest('tr, [role=row]') === row && !isHidden(c));
  }

  /** Rows of a table or ARIA grid, without nested tables' rows. */
  function tableRows(table) {
    if (table.localName === 'table' && table.rows) return [...table.rows];
    return [...table.querySelectorAll('tr, [role=row]')].filter((r) => tableOf(r) === table);
  }

  function isHeaderRow(row, cells = rowCells(row)) {
    if (row.parentElement?.localName === 'thead') return true;
    return cells.length > 0 && cells.every(isHeaderCell);
  }

  function rowEmpty(row) {
    const cells = rowCells(row);
    if (!cells.length) return !collapse(row.innerText ?? row.textContent);
    return cells.every((c) => !cellText(c));
  }

  // ---------------------------------------------------------------------------
  // get_text: readable text as light Markdown, from the main content by default.

  const GREP_BUDGET_MS = 1200;
  const GREP_MAX_LINES = 400;
  const GREP_MAX_PATTERN = 200;
  const GREP_MAX_STATES = 2000;
  const GREP_MAX_REPEAT = 1000;

  /*
   * grep patterns come from agents, so they never reach the browser's regular-expression engine
   * (one native match can backtrack for minutes and cannot be interrupted). A small parser turns
   * the pattern into a state machine that runs over each line in time proportional to the line
   * length times the pattern size, and the time limit is checked while it runs. Matching is
   * always case-insensitive. Supported: literal text; . ; \d \D \w \W \s \S \b \B; \t \n \r \f \v
   * \0 \xHH \uHHHH \u{H…}; \p{…} \P{…}; other escaped punctuation; classes such as [a-z0-9_] and
   * [^…]; ^ and $; groups ( ), (?: ) and (?<name> ); alternatives |; repeats * + ? {n} {n,} {n,m}
   * (lazy forms such as *? find the same lines). Not supported: back-references, lookahead and
   * lookbehind. Patterns are limited to 200 characters and 2000 states after {n,m} copies.
   */
  const PLAIN_PATTERN = /^[^\\^$.|?*+()[\]{}]+$/;
  const isDigit = (c) => c.length === 1 && c >= '0' && c <= '9';
  const isWordChar = (c) => c.length === 1 && ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_');
  const isSpaceChar = (c) => c.length === 1 && /\s/.test(c);
  const notLineEnd = (c) => c !== '\n' && c !== '\r' && c !== ' ' && c !== ' ';
  const negated = (p) => (c) => !p(c);

  function grepSyntax(detail) {
    return new AgentError(`Invalid grep pattern: ${detail}. Escape special characters such as ( [ . * + ? with a backslash, or use plain words.`);
  }

  function grepUnsupported(what) {
    return new AgentError(`grep does not support ${what}. Use words, classes such as [0-9], groups, | and repeats such as + or {2,4}.`);
  }

  /** Parses a grep pattern into a small syntax tree. Throws AgentError with a clear message. */
  function parseGrep(src) {
    let i = 0;
    const takeChar = () => {
      const ch = String.fromCodePoint(src.codePointAt(i));
      i += ch.length;
      return ch;
    };
    // An escape at src[i] === '\\': { pred } (a set), { ch } (one character) or { assert }.
    const readEscape = (inClass) => {
      const n = src[i + 1];
      if (n === undefined) throw grepSyntax('\\ at the end');
      i += 2;
      switch (n) {
        case 'd':
          return { pred: isDigit };
        case 'D':
          return { pred: negated(isDigit) };
        case 'w':
          return { pred: isWordChar };
        case 'W':
          return { pred: negated(isWordChar) };
        case 's':
          return { pred: isSpaceChar };
        case 'S':
          return { pred: negated(isSpaceChar) };
        case 't':
          return { ch: '\t' };
        case 'n':
          return { ch: '\n' };
        case 'r':
          return { ch: '\r' };
        case 'f':
          return { ch: '\f' };
        case 'v':
          return { ch: '\v' };
        case '0':
          if (isDigit(src[i] ?? '')) throw grepUnsupported('octal escapes');
          return { ch: '\0' };
        case 'b':
          return inClass ? { ch: '\b' } : { assert: 'b' };
        case 'B':
          if (inClass) throw grepSyntax('\\B inside [ ]');
          return { assert: 'B' };
        case 'x': {
          const hex = src.slice(i, i + 2);
          if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw grepSyntax('\\x needs two hex digits');
          i += 2;
          return { ch: String.fromCharCode(parseInt(hex, 16)) };
        }
        case 'u': {
          if (src[i] === '{') {
            const m = /^\{([0-9a-fA-F]{1,6})\}/.exec(src.slice(i, i + 8));
            if (!m || parseInt(m[1], 16) > 0x10ffff) throw grepSyntax('bad \\u{…} escape');
            i += m[0].length;
            return { ch: String.fromCodePoint(parseInt(m[1], 16)) };
          }
          const hex = src.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw grepSyntax('\\u needs four hex digits');
          i += 4;
          return { ch: String.fromCharCode(parseInt(hex, 16)) };
        }
        case 'p':
        case 'P': {
          const m = /^\{([A-Za-z_]{1,40}(?:=[A-Za-z_]{1,40})?)\}/.exec(src.slice(i, i + 84));
          if (!m) throw grepSyntax(`\\${n} needs a Unicode property such as \\${n}{L}`);
          let re;
          try {
            // A fixed one-character test built from a checked property name.
            re = new RegExp(`^\\p{${m[1]}}$`, 'u');
          } catch {
            throw grepSyntax(`unknown Unicode property ${m[1]}`);
          }
          i += m[0].length;
          const pred = (c) => re.test(c);
          return { pred: n === 'p' ? pred : negated(pred) };
        }
        case 'k':
          throw grepUnsupported('back-references such as \\k<name>');
        default:
          if (n >= '1' && n <= '9') throw grepUnsupported('back-references such as \\1');
          if (/[A-Za-z0-9]/.test(n)) throw grepSyntax(`unknown escape \\${n}`);
          i -= 1; // escaped punctuation stands for itself
          return { ch: takeChar() };
      }
    };
    const anyCase = (pred) => (c, lo, up) => pred(c) || pred(lo) || pred(up);
    const literal = (ch) => {
      const lo = ch.toLowerCase();
      const up = ch.toUpperCase();
      return (c, cl, cu) => c === ch || cl === lo || cu === up;
    };
    const charClass = () => {
      i++; // [
      let negate = false;
      if (src[i] === '^') {
        negate = true;
        i++;
      }
      const ranges = [];
      const preds = [];
      const item = () => (src[i] === '\\' ? readEscape(true) : { ch: takeChar() });
      if (src[i] === ']') throw grepSyntax('empty [ ]');
      while (true) {
        if (i >= src.length) throw grepSyntax('missing ]');
        if (src[i] === ']') {
          i++;
          break;
        }
        const a = item();
        if (src[i] === '-' && i + 1 < src.length && src[i + 1] !== ']') {
          i++;
          const b = item();
          if (a.ch !== undefined && b.ch !== undefined) {
            const lo = a.ch.codePointAt(0);
            const hi = b.ch.codePointAt(0);
            if (lo > hi) throw grepSyntax(`range out of order in [${a.ch}-${b.ch}]`);
            ranges.push([lo, hi]);
            continue;
          }
          ranges.push([45, 45]); // a set next to "-": the dash is a character, as in [\w-]
          for (const x of [a, b]) {
            if (x.ch !== undefined) ranges.push([x.ch.codePointAt(0), x.ch.codePointAt(0)]);
            else preds.push(x.pred);
          }
          continue;
        }
        if (a.ch !== undefined) ranges.push([a.ch.codePointAt(0), a.ch.codePointAt(0)]);
        else preds.push(a.pred);
      }
      const one = (s) => {
        if (!s) return false;
        const cp = s.codePointAt(0);
        if (s.length !== (cp > 0xffff ? 2 : 1)) return false;
        for (const [lo, hi] of ranges) if (cp >= lo && cp <= hi) return true;
        return preds.some((p) => p(s));
      };
      return { t: 'char', test: (c, lo, up) => (one(c) || one(lo) || one(up)) !== negate };
    };
    const quantifier = () => {
      const c = src[i];
      let min;
      let max;
      if (c === '*') [min, max] = [0, Infinity];
      else if (c === '+') [min, max] = [1, Infinity];
      else if (c === '?') [min, max] = [0, 1];
      else if (c === '{') {
        const m = /^\{(\d{1,6})(,(\d{0,6}))?\}/.exec(src.slice(i, i + 16));
        if (!m) return null; // a plain brace
        min = Number(m[1]);
        max = m[2] ? (m[3] === '' ? Infinity : Number(m[3])) : min;
        if (max < min) throw grepSyntax(`numbers out of order in ${m[0]}`);
        if (min > GREP_MAX_REPEAT || (max !== Infinity && max > GREP_MAX_REPEAT)) throw new AgentError(`grep repeats are limited to {${GREP_MAX_REPEAT}}.`);
        i += m[0].length - 1;
      } else return null;
      i++;
      if (src[i] === '?') i++; // lazy: finds the same lines
      return { min, max };
    };
    const atom = (depth) => {
      const c = src[i];
      if (c === '(') {
        i++;
        if (src[i] === '?') {
          if (src[i + 1] === ':') i += 2;
          else if (src[i + 1] === '=' || src[i + 1] === '!' || (src[i + 1] === '<' && (src[i + 2] === '=' || src[i + 2] === '!'))) {
            throw grepUnsupported('lookahead or lookbehind, such as (?=…) or (?<!…)');
          } else if (src[i + 1] === '<') {
            const m = /^<([A-Za-z_$][\w$]{0,40})>/.exec(src.slice(i + 1, i + 45));
            if (!m) throw grepSyntax('bad group name');
            i += 1 + m[0].length;
          } else throw grepSyntax('unknown group (?');
        }
        if (depth >= 20) throw new AgentError('grep pattern nests groups too deeply.');
        const inner = alternatives(depth + 1);
        if (src[i] !== ')') throw grepSyntax('missing )');
        i++;
        return inner;
      }
      if (c === '*' || c === '+' || c === '?' || (c === '{' && /^\{\d{1,6}(,\d{0,6})?\}/.test(src.slice(i, i + 16)))) throw grepSyntax(`nothing to repeat before ${c}`);
      if (c === '[') return charClass();
      if (c === '.') {
        i++;
        return { t: 'char', test: notLineEnd };
      }
      if (c === '^' || c === '$') {
        i++;
        return { t: 'assert', kind: c };
      }
      if (c === '\\') {
        const e = readEscape(false);
        if (e.assert) return { t: 'assert', kind: e.assert };
        return { t: 'char', test: e.pred ? anyCase(e.pred) : literal(e.ch) };
      }
      return { t: 'char', test: literal(takeChar()) };
    };
    const sequence = (depth) => {
      const items = [];
      while (i < src.length && src[i] !== '|' && src[i] !== ')') {
        let node = atom(depth);
        const q = quantifier();
        if (q) {
          if (node.t === 'assert') throw grepSyntax('nothing to repeat after ^, $, \\b or \\B');
          node = { t: 'rep', node, min: q.min, max: q.max };
        }
        items.push(node);
      }
      return items.length === 1 ? items[0] : { t: 'cat', items };
    };
    const alternatives = (depth) => {
      const items = [sequence(depth)];
      while (src[i] === '|') {
        i++;
        items.push(sequence(depth));
      }
      return items.length === 1 ? items[0] : { t: 'alt', items };
    };
    const tree = alternatives(0);
    if (i < src.length) throw grepSyntax('unmatched )');
    return tree;
  }

  /** Turns the syntax tree into states: char (test, out), split (out, out1), assert, match. */
  function grepStates(tree) {
    const states = [{ op: 'match' }];
    const push = (s) => {
      if (states.length >= GREP_MAX_STATES) {
        throw new AgentError('grep pattern is too large once its repeats are counted ({n,m} copies what it repeats). Shorten it or use smaller counts.');
      }
      states.push(s);
      return states.length - 1;
    };
    // Builds `node` so that it continues at state `next`; returns its first state.
    const emit = (node, next) => {
      switch (node.t) {
        case 'char':
          return push({ op: 'char', test: node.test, out: next });
        case 'assert':
          return push({ op: 'assert', kind: node.kind, out: next });
        case 'cat': {
          let at = next;
          for (let k = node.items.length - 1; k >= 0; k--) at = emit(node.items[k], at);
          return at;
        }
        case 'alt': {
          const starts = node.items.map((item) => emit(item, next));
          let at = starts.at(-1);
          for (let k = starts.length - 2; k >= 0; k--) at = push({ op: 'split', out: starts[k], out1: at });
          return at;
        }
        case 'rep': {
          const { min, max } = node;
          let at = next;
          if (max === Infinity) {
            const loop = push({ op: 'split', out: -1, out1: next });
            states[loop].out = emit(node.node, loop);
            at = min > 0 ? states[loop].out : loop; // x+ enters the body first, x* may skip it
            for (let k = 1; k < min; k++) at = emit(node.node, at);
            return at;
          }
          for (let k = 0; k < max - min; k++) at = push({ op: 'split', out: emit(node.node, at), out1: next });
          for (let k = 0; k < min; k++) at = emit(node.node, at);
          return at;
        }
        default:
          return next;
      }
    };
    const start = emit(tree, 0);
    return { states, start };
  }

  /**
   * Finds the first match of a compiled pattern in a line: its UTF-16 index, -1 for none, or -2
   * when the deadline passed. Every thread advances one character at a time (no backtracking).
   */
  function grepRun({ states, start }, line, deadline) {
    const len = line.length;
    const mark = new Uint32Array(states.length);
    let gen = 0;
    let work = 0;
    let checkAt = 4096;
    let list = [];
    let origins = [];
    const charAt = (pos) => (pos < len ? String.fromCodePoint(line.codePointAt(pos)) : '');
    const holds = (kind, pos, prev, cur) =>
      kind === '^' ? pos === 0 : kind === '$' ? pos === len : (isWordChar(prev) !== isWordChar(cur)) === (kind === 'b');
    // Adds the char states reachable from `s` without consuming; true when it reaches the match.
    const add = (into, from, s, origin, pos, prev, cur) => {
      const stack = [s];
      while (stack.length) {
        const k = stack.pop();
        if (mark[k] === gen) continue;
        mark[k] = gen;
        work++;
        const st = states[k];
        if (st.op === 'match') return true;
        if (st.op === 'split') stack.push(st.out1, st.out);
        else if (st.op === 'assert') {
          if (holds(st.kind, pos, prev, cur)) stack.push(st.out);
        } else {
          into.push(k);
          from.push(origin);
        }
      }
      return false;
    };
    let pos = 0;
    let prev = '';
    let cur = charAt(0);
    gen++;
    if (add(list, origins, start, 0, 0, prev, cur)) return 0;
    while (pos < len) {
      const lo = cur.toLowerCase();
      const up = cur.toUpperCase();
      const nextPos = pos + cur.length;
      const nextCur = charAt(nextPos);
      const nextList = [];
      const nextOrigins = [];
      gen++;
      for (let t = 0; t < list.length; t++) {
        const st = states[list[t]];
        work++;
        if (st.test(cur, lo, up) && add(nextList, nextOrigins, st.out, origins[t], nextPos, cur, nextCur)) return origins[t];
      }
      if (add(nextList, nextOrigins, start, nextPos, nextPos, cur, nextCur)) return nextPos;
      list = nextList;
      origins = nextOrigins;
      pos = nextPos;
      prev = cur;
      cur = nextCur;
      if (work >= checkAt) {
        checkAt = work + 4096;
        if (Date.now() > deadline) return -2;
      }
    }
    return -1;
  }

  /**
   * Compiles a grep pattern (case-insensitive, the subset described above). Returns
   * { find(line, deadline) } where find gives a match index, -1, or -2 when out of time.
   */
  function compileGrep(src) {
    const pattern = String(src ?? '');
    if (!pattern.trim()) throw new AgentError('grep is empty.');
    if (pattern.length > GREP_MAX_PATTERN) throw new AgentError(`grep patterns are limited to ${GREP_MAX_PATTERN} characters.`);
    if (PLAIN_PATTERN.test(pattern)) {
      const needle = pattern.toLowerCase();
      return { size: pattern.length, find: (line) => line.toLowerCase().indexOf(needle) };
    }
    const program = grepStates(parseGrep(pattern));
    return { size: program.states.length, find: (line, deadline = Infinity) => grepRun(program, line, deadline) };
  }

  function clip(line, at, width = 360) {
    if (line.length <= width) return line;
    const start = Math.max(0, Math.min(at - Math.floor(width / 3), line.length - width));
    return `${start > 0 ? '…' : ''}${line.slice(start, start + width)}${start + width < line.length ? '…' : ''}`;
  }

  function grepText(text, { grep, context = 0, maxChars, scope }) {
    const matcher = compileGrep(grep);
    const lines = text.split('\n');
    const offsets = [];
    let pos = 0;
    for (const l of lines) {
      offsets.push(pos);
      pos += l.length + 1;
    }
    const started = Date.now();
    const deadline = started + GREP_BUDGET_MS;
    const hits = new Map();
    let scanned = 0;
    let stopped = '';
    for (let i = 0; i < lines.length; i++) {
      if (Date.now() > deadline) {
        stopped = `Stopped after ${scanned} of ${lines.length} lines (time limit); narrow the pattern, region or ref.`;
        break;
      }
      const at = matcher.find(lines[i], deadline);
      if (at === -2) {
        stopped = `Stopped after ${scanned} of ${lines.length} lines (time limit); narrow the pattern, region or ref.`;
        break;
      }
      scanned++;
      if (at >= 0) hits.set(i, at);
      if (hits.size >= GREP_MAX_LINES) {
        stopped = `Showing the first ${GREP_MAX_LINES} matching lines.`;
        break;
      }
    }
    const ctx = Math.min(Math.max(0, Math.floor(context)), 10);
    const scopeText = scope === 'main' ? ' in the main content' : scope === 'element' ? ' in the element' : '';
    if (!hits.size) {
      return { text: `No line matches /${grep}/i${scopeText} (${scanned} lines searched).${stopped ? ` ${stopped}` : ''}${scope === 'main' ? ' Pass region "all" to search the whole page.' : ''}` };
    }
    const groups = [];
    for (const i of hits.keys()) {
      const from = Math.max(0, i - ctx);
      const to = Math.min(lines.length - 1, i + ctx);
      const last = groups.at(-1);
      if (last && from <= last.to + 1) last.to = Math.max(last.to, to);
      else groups.push({ from, to });
    }
    const out = [`${hits.size} matching line${hits.size === 1 ? '' : 's'} for /${grep}/i${scopeText}:`];
    let size = out[0].length;
    let shown = 0;
    for (const g of groups) {
      const block = [`--- line ${g.from + 1} (offset ${offsets[g.from]})`];
      for (let i = g.from; i <= g.to; i++) {
        const at = hits.get(i);
        block.push(`${at !== undefined ? '>' : ' '} ${clip(lines[i], at ?? 0)}`);
      }
      const chunk = block.join('\n');
      if (size + chunk.length + 1 > maxChars && shown > 0) break;
      out.push(chunk);
      size += chunk.length + 1;
      shown++;
    }
    if (shown < groups.length) out.push(`… ${groups.length - shown} more group(s) not shown; raise maxChars or narrow the pattern.`);
    if (stopped) out.push(stopped);
    out.push('Pass offset with get_text (no grep) to read around a match.');
    return { text: out.join('\n') };
  }

  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /** Read anchors without following them. Only create refs for the page of results returned. */
  function extractLinks({ ref, query, scope = 'all', unique = true, offset = 0, limit = 25 }) {
    const root = ref != null ? resolveRef(ref) : document.body || document.documentElement;
    const needle = collapse(query).toLowerCase();
    const seen = new Set();
    const links = [];
    let matched = 0;
    let nextOffset = null;
    walk(root, (el) => {
      if (el.localName !== 'a') return;
      const href = el.getAttribute('href');
      if (!href?.trim() || href.length > 8192) return;
      let url;
      try {
        // baseURI accounts for <base> and links in same-origin frames.
        url = new URL(href, el.baseURI);
      } catch {
        return;
      }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 8192) return;
      const external = url.origin !== location.origin;
      if ((scope === 'same-origin' && external) || (scope === 'external' && !external)) return;
      if (unique && seen.has(url.href)) return;
      const name = nameOf(el, 'link');
      if (needle && !name.toLowerCase().includes(needle) && !url.href.toLowerCase().includes(needle)) return;
      if (unique) seen.add(url.href);
      if (matched++ < offset) return;
      // Look one match ahead so the last page never suggests an empty follow-up call.
      if (links.length === limit) {
        nextOffset = offset + links.length;
        return STOP_WALK;
      }
      links.push({ ref: refFor(el), name: truncate(name, 200), url: url.href });
    });
    return { text: JSON.stringify({ links, nextOffset }), refs: links.map((link) => link.ref) };
  }

  function extractText({ ref, region = 'main', links = false, offset = 0, maxChars = 15000, grep, context = 0, near }) {
    const body = document.body || document.documentElement;
    let roots;
    let scope = 'page';
    let skipSide = false;
    let notices;
    if (ref) {
      roots = [resolveRef(ref)];
      scope = 'element';
    } else if (region === 'all') {
      roots = [body];
    } else {
      const main = mainRegion();
      notices = new Set(noticesOutside(main));
      roots = [...notices, main ?? body];
      if (main) scope = 'main';
      else skipSide = true;
    }
    const out = [];
    const tables = new Map();
    let skippedSide = 0;
    let line = '';
    let root = null;
    const newline = (blank = false) => {
      const t = line.replace(/[ \t]+/g, ' ').trim();
      if (t) out.push(t);
      if (blank && out.length && out[out.length - 1] !== '') out.push('');
      line = '';
    };
    const tableStats = (table) => {
      let s = tables.get(table);
      if (!s) {
        s = { rows: 0, empty: 0, firstEmpty: null, firstEmptyIndex: 0, headerDone: false };
        tables.set(table, s);
      }
      return s;
    };
    const renderRow = (el) => {
      const table = tableOf(el);
      const cells = rowCells(el);
      const stats = table ? tableStats(table) : null;
      const header = cells.length > 0 && isHeaderRow(el, cells);
      if (stats && !header) stats.rows++; // data rows only, so "row 9" is the ninth data row
      const texts = cells.map((c) => cellText(c, { header: isHeaderCell(c) }).replace(/\|/g, '\\|'));
      const empty = cells.length ? texts.every((t) => !t) : !collapse(el.innerText ?? el.textContent);
      if (empty) {
        if (stats) {
          stats.empty++;
          if (!stats.firstEmpty) {
            stats.firstEmpty = el;
            stats.firstEmptyIndex = stats.rows;
          }
        }
        return;
      }
      newline();
      if (!cells.length) {
        line += collapse(el.innerText ?? el.textContent);
        newline();
        return;
      }
      out.push(`| ${texts.join(' | ')} |`);
      if (header && stats && !stats.headerDone) out.push(`| ${texts.map(() => '---').join(' | ')} |`);
      if (stats) stats.headerDone = true;
    };
    const visit = (node, ctx) => {
      if (node.nodeType === Node.TEXT_NODE) {
        line += ctx.pre ? node.nodeValue : node.nodeValue.replace(/\s+/g, ' ');
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      if (el !== root && (notices?.has(el) || isHidden(el))) return;
      const tag = el.localName;
      const role = el.getAttribute('role') ? roleOf(el) : null;
      if (skipSide && root === body && el !== root && isSideRegion(el, roleOf(el))) {
        skippedSide++;
        return;
      }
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
      if (tag === 'tr' || (role === 'row' && tableOf(el))) {
        renderRow(el);
        return;
      }
      const block = BLOCK_TAGS.has(tag) || ALERT_ROLES.has(role) || role === 'table' || role === 'grid' || role === 'treegrid' || role === 'rowgroup';
      if (block) newline(/^(p|h[1-6]|table|ul|ol|pre|blockquote|section|article)$/.test(tag) || role === 'grid' || role === 'table' || role === 'treegrid');
      if (ALERT_ROLES.has(role) && !collapse(el.innerText ?? el.textContent)) line += nameOf(el, role);
      if (/^h[1-6]$/.test(tag)) line += `${'#'.repeat(Number(tag[1]))} `;
      if (tag === 'li') line += el.parentElement?.localName === 'ol' ? `${[...el.parentElement.children].indexOf(el) + 1}. ` : '- ';
      if (tag === 'pre') line += '```\n';
      if (tag === 'blockquote') line += '> ';
      const kids = childNodesOf(el);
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
      if (block) newline(/^(p|h[1-6]|table|ul|ol|pre|blockquote)$/.test(tag) || role === 'grid' || role === 'table' || role === 'treegrid');
    };
    for (const r of roots) {
      root = r;
      visit(r, { pre: false });
      newline(true);
    }
    const text = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();

    const notes = [];
    if (scope === 'main') {
      const whole = collapse(body.innerText ?? '').length;
      if (whole > collapse(text).length + 200) notes.push('Showing the main content. Pass region "all" for navigation, sidebars and the footer.');
    }
    if (skippedSide) notes.push(`Skipped ${skippedSide} navigation or sidebar region${skippedSide === 1 ? '' : 's'}; pass region "all" to include them.`);
    for (const [table, s] of tables) {
      if (!s.empty || !(s.empty >= 3 || !inViewport(s.firstEmpty))) continue;
      const offscreen = inViewport(s.firstEmpty) ? '' : ', offscreen';
      notes.push(
        `Table [ref=${refFor(table)}] has ${s.empty} empty row${s.empty === 1 ? '' : 's'} (first: data row ${s.firstEmptyIndex} [ref=${refFor(s.firstEmpty)}]${offscreen}); they likely load when scrolled into view. Use extract_table, which scrolls them in, or scroll with ref ${refFor(s.firstEmpty)} and call get_text again.`,
      );
    }
    const noteText = notes.length ? `\n\n[${notes.join(' ')}]` : '';

    if (grep) {
      const r = grepText(text, { grep, context, maxChars, scope });
      return { text: r.text + noteText };
    }
    let begin = offset;
    let nearNote = '';
    if (near) {
      const words = collapse(near).split(' ').filter(Boolean).slice(0, 12).map(escapeRegExp);
      const m = words.length ? new RegExp(words.join('\\s+'), 'i').exec(text) : null;
      if (m) {
        const lineStart = text.lastIndexOf('\n', m.index - 1) + 1;
        const before = text.lastIndexOf('\n', Math.max(0, lineStart - 2));
        begin = before > 0 && lineStart - before < 300 ? before + 1 : lineStart;
      } else {
        nearNote = `\n\n[${quote(truncate(near, 60))} was not found; showing from offset ${offset}.]`;
      }
    }
    const total = text.length;
    const start = Math.min(Math.max(0, begin), total);
    const slice = text.slice(start, start + maxChars);
    const end = start + slice.length;
    let note = '';
    if (end < total) note = `\n\n[Showing characters ${start}-${end} of ${total}. Call get_text with offset=${end} for more.]`;
    else if (start > 0) note = `\n\n[End of text. Showed characters ${start}-${end} of ${total}.]`;
    return { text: (slice || '(no text)') + note + nearNote + noteText };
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

  const direct = (fn) => fn();

  async function click({ ref, x, y, button = 'left', clickCount = 1, modifiers = [] }, send = direct) {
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
    // Remember what was clicked before any event runs: the page may rename, disable or remove it.
    const before = controlState(el);
    const flags = modifierFlags(modifiers);
    const btn = button === 'right' ? 2 : button === 'middle' ? 1 : 0;
    const buttons = btn === 2 ? 2 : btn === 1 ? 4 : 1;
    const anchor = anchorOf(el);
    let openUrl = null;
    const wantsNewTab = anchor && /^https?:/i.test(anchor.href) && (anchor.target === '_blank' || flags.ctrlKey || flags.metaKey || btn === 1);

    send(() => hoverAt(el, cx, cy));
    for (let i = 1; i <= clickCount; i++) {
      send(() => {
        assertConnected(el);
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
          return;
        }
        if (btn === 1) {
          fire(el, MouseEvent, 'auxclick', mouseInit(cx, cy, { button: 1, buttons: 0, ...flags }));
          return;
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
        try {
          send(() => el.dispatchEvent(ev));
        } finally {
          if (intercept) window.removeEventListener('click', intercept);
        }
      });
    }
    if (clickCount === 2 && btn === 0) send(() => fire(el, MouseEvent, 'dblclick', mouseInit(cx, cy, { button: 0, detail: 2, ...flags })));
    await sleep(40);
    await frame();
    const changes = stateChanges(before, el);
    return { text: `Clicked ${before.label}${changes ? `; ${changes}` : ''}.${note}`, openUrl };
  }

  /** Role, name, ref and state of a control, captured before an action. */
  function controlState(el) {
    const role = roleOf(el) ?? (el.isContentEditable ? 'textbox' : el.localName);
    const name = nameOf(el, role);
    return {
      role,
      name,
      label: `${role}${name ? ` ${quote(truncate(name, 100))}` : ''} [ref=${refFor(el)}]`,
      checked: checkedState(el),
      expanded: el.getAttribute('aria-expanded') ?? (el.localName === 'details' ? String(el.open) : null),
      selected: el.getAttribute('aria-selected') ?? (el.localName === 'option' ? String(el.selected) : null),
      disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
      value: ['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider'].includes(role) || el.localName === 'select' ? valueOf(el) : null,
    };
  }

  /** "it is now checked, disabled" or "it was removed from the page", or '' when nothing changed. */
  function stateChanges(before, el) {
    if (!el.isConnected) return 'it was removed from the page';
    const after = controlState(el);
    const out = [];
    if (after.checked !== before.checked && after.checked) out.push(after.checked === 'mixed' ? 'partly checked' : after.checked);
    if (after.expanded !== before.expanded && after.expanded) out.push(after.expanded === 'true' ? 'expanded' : 'collapsed');
    if (after.selected !== before.selected && after.selected) out.push(after.selected === 'true' ? 'selected' : 'not selected');
    if (after.disabled !== before.disabled) out.push(after.disabled ? 'disabled' : 'enabled');
    if (after.value !== before.value && after.value !== null && !isSensitive(el)) out.push(`value ${quote(truncate(after.value, 80))}`);
    if (after.name !== before.name && after.name) out.push(`named ${quote(truncate(after.name, 80))}`);
    return out.length ? `it is now ${out.join(', ')}` : '';
  }

  function describeSafe(el) {
    try {
      return el.isConnected ? describe(el) : `${el.localName} (removed from the page after the click)`;
    } catch {
      return el.localName;
    }
  }

  async function hover({ ref, x, y }, send) {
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
    send(() => hoverAt(el, cx, cy));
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
    const selector = 'input:not([type=hidden]), textarea, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
    const inner = el.querySelector?.(selector) || shadowOf(el)?.querySelector(selector);
    return inner ? editableTarget(inner) : null;
  }

  // :disabled also covers controls inside disabled fieldsets and options in disabled groups.
  function isDisabled(el) {
    const group = el.localName === 'option' ? el.parentElement : null;
    return el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true' ||
      (group?.localName === 'optgroup' && (group.disabled || group.getAttribute('aria-disabled') === 'true'));
  }

  function assertConnected(el) {
    if (!el.isConnected) throw new AgentError('The control was removed from the page. Read the page again to check it.');
  }

  function assertWritable(el) {
    assertConnected(el);
    if (isSensitive(el)) {
      throw new AgentError('This is a password, payment or one-time code field. Ask the user to fill it in.');
    }
    if (el.localName === 'input' && inputType(el) === 'file') throw new AgentError('File inputs are not supported.');
    if (isDisabled(el)) throw new AgentError('This control is disabled.');
    if (el.readOnly || el.getAttribute('aria-readonly') === 'true') throw new AgentError('This control is read-only.');
  }

  function assertFocusedWritable(el) {
    assertWritable(el);
    if (deepActiveElement() !== el) throw new AgentError('The field could not keep focus. Read the page and try again.');
  }

  // Focus handlers can redirect editing, disable a control or change its type.
  function focusWritable(el) {
    const type = inputType(el);
    el.focus({ preventScroll: true });
    assertFocusedWritable(el);
    if (inputType(el) !== type) throw new AgentError('The field type changed on focus. Read the page and try again.');
  }

  // Try the browser's number, date, range, etc. conversion away from the live field.
  // An invalid assignment can silently clear the value or clamp it to a different number.
  function checkInputFormat(el, value) {
    const probe = el.cloneNode(false);
    probe.value = value;
    if (probe.value !== value) throw new AgentError(`Invalid value for a ${inputType(el)} input. Check the format and range.`);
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

  async function commitValue(el, expected, synthetic = true) {
    // Native edits already produce change on commit (typically blur). A second
    // synthetic change would run validation or save handlers twice.
    if (synthetic) fireChange(el);
    // Let the page apply updates queued by input and change handlers before checking.
    await Promise.resolve();
    assertConnected(el);
    if (el.value !== expected) throw new AgentError('The field did not keep the requested value. Read the page to check it.');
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
    if (!isEditable(el)) throw new AgentError('This is not a text field. Use fill_form for other form controls.');
    focusWritable(el);
    const isField = el.localName === 'input' || el.localName === 'textarea';
    const before = isField ? el.value : el.innerText ?? el.textContent;
    if (mode === 'append' && text === '') return before;
    const expected = mode === 'replace' ? text : before + text;
    const normalized = el.localName === 'input' ? expected.replace(/[\r\n]+/g, '') : expected.replace(/\r\n?/g, '\n');
    if (isField && el.maxLength >= 0 && normalized.length > el.maxLength) {
      throw new AgentError(`This field accepts at most ${el.maxLength} characters.`);
    }
    if (el.localName === 'input' && inputType(el) === 'number') checkInputFormat(el, normalized);
    if (mode === 'replace') selectAllIn(el);
    else caretToEnd(el);
    // execCommand edits the document's current selection, even if a handler moved it.
    assertFocusedWritable(el);
    if (!isEditable(el)) throw new AgentError('The field stopped accepting text.');
    const ok = execInsert(el, text);
    // Inputs without a selection API can insert at the wrong offset. Otherwise
    // respect a successful edit even if the page subsequently rejected the value.
    const fallback = !ok || (isField && el.selectionStart === null && el.value !== normalized);
    if (fallback) {
      assertFocusedWritable(el);
      if (!isEditable(el)) throw new AgentError('The field stopped accepting text.');
      if (isField) nativeSetValue(el, normalized);
      else if (mode === 'replace') el.textContent = normalized;
      else el.append(el.ownerDocument.createTextNode(text));
      fireInput(el, text);
    }
    if (isField) {
      await commitValue(el, normalized, fallback);
      return el.value;
    }
    await Promise.resolve();
    assertConnected(el);
    // Rich editors may store line breaks as <br> or blocks instead of text nodes.
    if (el.textContent !== normalized && collapse(el.innerText ?? el.textContent) !== collapse(normalized)) {
      throw new AgentError('The editor did not keep the requested text. Read the page to check it.');
    }
    return el.innerText ?? el.textContent;
  }

  async function typeText({ ref, text, mode = 'replace', submit = false }, send) {
    const stopSeq = indicator.stopSeq;
    const start = ref ? resolveRef(ref) : deepActiveElement();
    if (!start || start === document.body) throw new AgentError('No element is focused. Pass the ref of the field to type into.');
    const el = editableTarget(start);
    if (!el) throw new AgentError(`${describe(start)} is not a text field. Use read_page to find an input or editable area.`);
    await ensureInView(el);
    if (indicator.stopSeq !== stopSeq) throw new AgentError('The user paused all agents.');
    const value = await send(() => setText(el, String(text), mode));
    let extra = '';
    if (submit) {
      if (indicator.stopSeq !== stopSeq) throw new AgentError('The user paused all agents.');
      assertWritable(el);
      if (deepActiveElement() !== el) throw new AgentError('The field lost focus after typing. Enter was not pressed.');
      const r = await pressKeys({ keys: 'Enter' }, send);
      extra = ` ${r.text}`;
    }
    const shown = isSensitive(el) ? '' : ` Value is now ${quote(truncate(value, 200))}.`;
    return { text: `Typed into ${describe(el)}.${shown}${extra}` };
  }

  function matchOption(options, wanted) {
    const w = collapse(wanted).toLowerCase();
    const label = (o) => collapse(o.label || o.text).toLowerCase();
    const unique = (matches) => {
      if (matches.length > 1) throw new AgentError('Several options match. Use a unique option value or full label.');
      return matches[0];
    };
    return unique(options.filter((o) => o.value === String(wanted))) ||
      unique(options.filter((o) => label(o) === w)) ||
      unique(options.filter((o) => o.value.toLowerCase() === w)) ||
      (w && unique(options.filter((o) => label(o).startsWith(w))));
  }

  function toBool(value) {
    if (typeof value === 'boolean') return value;
    const v = String(value).trim().toLowerCase();
    if (['true', 'yes', 'on', '1', 'checked'].includes(v)) return true;
    if (['false', 'no', 'off', '0', 'unchecked'].includes(v)) return false;
    throw new AgentError('Expected true or false.');
  }

  function synthClick(el) {
    const { x, y } = centerOf(el);
    fire(el, MouseEvent, 'mousedown', mouseInit(x, y, { button: 0, buttons: 1, detail: 1 }));
    fire(el, MouseEvent, 'mouseup', mouseInit(x, y, { button: 0, buttons: 0, detail: 1 }));
    el.dispatchEvent(new MouseEvent('click', mouseInit(x, y, { button: 0, buttons: 0, detail: 1 })));
  }

  async function setControl(el, value, stopSeq, send) {
    if (el.localName === 'label' && el.control) el = el.control;
    assertActionable(el);
    assertWritable(el);
    const role = roleOf(el);
    if (el.localName === 'select') {
      const wanted = Array.isArray(value) ? value : [value];
      // Resolve against the live options after focus, before mutating any selection.
      focusWritable(el);
      if (!el.multiple && wanted.length !== 1) throw new AgentError('This select accepts one option.');
      const options = [...el.options];
      const picked = new Map(wanted.map((w) => {
        const o = matchOption(options, w);
        if (!o) throw new AgentError(`No matching option in ${describe(el)}. Use an option value or label.`);
        assertWritable(o);
        return [o, o.value];
      }));
      if (el.multiple && options.some((o) => o.selected && !picked.has(o) && isDisabled(o))) {
        throw new AgentError('Cannot deselect a disabled option.');
      }
      for (const o of options) o.selected = picked.has(o);
      fireInput(el, null, 'insertReplacementText');
      fireChange(el);
      await Promise.resolve();
      assertConnected(el);
      if (el.selectedOptions.length !== picked.size || [...el.selectedOptions].some((o) => picked.get(o) !== o.value)) {
        throw new AgentError('The select did not keep the requested options. Read the page to check it.');
      }
      return describe(el);
    }
    if (Array.isArray(value)) throw new AgentError('Only a multi-select can accept a list of values.');
    const checkLike = (el.localName === 'input' && ['checkbox', 'radio'].includes(inputType(el))) || ['checkbox', 'radio', 'switch', 'menuitemcheckbox', 'menuitemradio'].includes(role);
    if (checkLike) {
      const want = toBool(value) ? 'checked' : 'unchecked';
      const current = checkedState(el);
      if (!current) throw new AgentError('Cannot determine whether this control is checked. Inspect it before using click.');
      if (want !== current) {
        if (want === 'unchecked' && (inputType(el) === 'radio' || role === 'radio' || role === 'menuitemradio')) {
          throw new AgentError('A radio button cannot be unchecked directly. Select another radio button instead.');
        }
        await ensureInView(el);
        if (indicator.stopSeq !== stopSeq) throw new AgentError('The user paused all agents.');
        assertWritable(el);
        if (checkedState(el) === current) {
          send(() => synthClick(el));
          await sleep(20);
          assertConnected(el);
        }
        if (checkedState(el) !== want) throw new AgentError(`The control did not become ${want}. Read the page to check it.`);
      }
      return describe(el);
    }
    if (el.localName === 'input' && VALUE_INPUT_TYPES.has(inputType(el))) {
      const text = String(value);
      focusWritable(el);
      checkInputFormat(el, text);
      nativeSetValue(el, text);
      fireInput(el, text, 'insertReplacementText');
      await commitValue(el, text);
      return describe(el);
    }
    const target = editableTarget(el);
    if (!target) throw new AgentError(`${describe(el)} is not a form control. Use click or type_text instead.`);
    await setText(target, String(value), 'replace');
    return describe(target);
  }

  async function fill({ fields }, send) {
    const done = [];
    const stopSeq = indicator.stopSeq;
    for (const field of fields) {
      try {
        if (indicator.stopSeq !== stopSeq) throw new AgentError('The user paused all agents.');
        const el = resolveRef(field.ref);
        done.push(`- ${await send(() => setControl(el, field.value, stopSeq, send))}`);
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

  /** Parses "Control+Shift+A Enter" into a list of { key, code, keyCode, mods, char, printable }. */
  function parseKeys(spec) {
    const presses = [];
    const tokens = String(spec).trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) throw new AgentError('keys is empty.');
    for (const token of tokens) {
      const parts = token === '+' ? ['+'] : token.split('+');
      // "Control++" means Control and the plus key.
      if (token.endsWith('++')) {
        parts.splice(parts.length - 2, 2, '+');
      }
      const mods = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
      let main = null;
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        const lower = p.toLowerCase();
        if (i < parts.length - 1) {
          if (!Object.hasOwn(MODS, lower)) throw new AgentError(`Unknown key modifier "${p}". Separate consecutive keys with spaces.`);
          mods[MODS[lower]] = true;
          continue;
        }
        if (parts.length === 1 && Object.hasOwn(MODS, lower)) {
          main = { key: p[0].toUpperCase() + p.slice(1).toLowerCase(), code: `${p[0].toUpperCase()}${p.slice(1).toLowerCase()}Left`, keyCode: { ctrlKey: 17, shiftKey: 16, altKey: 18, metaKey: 91 }[MODS[lower]], char: null };
          continue;
        }
        if (Object.hasOwn(KEYS, lower)) {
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
      const printable = main.char !== null && !mods.ctrlKey && !mods.metaKey && !mods.altKey;
      presses.push({ ...main, mods, printable });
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
      if (el.inert) return false;
      if (isFocusable(el) && Number(el.getAttribute('tabindex')) >= 0 && !el.matches(':disabled')) list.push(el);
      return true;
    });
    // Positive tab indices come first. Preserve document order within the same rank.
    const rank = (el) => el.tabIndex > 0 ? el.tabIndex : Infinity;
    return list.sort((a, b) => rank(a) - rank(b));
  }

  function defaultButtonOf(form) {
    return [...form.elements].find((e) => (e.localName === 'button' && (e.type === 'submit')) || (e.localName === 'input' && ['submit', 'image'].includes(e.type))) || null;
  }

  function scrollStep(target, dy) {
    // Keys scroll the window, or the main scroll container when the window does not scroll.
    const t = target || (pageCanScroll('y') ? pageScroller() : dominantScroller() || pageScroller());
    t.scrollBy({ top: dy, behavior: 'instant' });
  }

  const SELECT_KEYS = new Set(['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);

  async function selectByKey(select, key) {
    const { options, selectedIndex } = select;
    const step = ['ArrowUp', 'ArrowLeft', 'End'].includes(key) ? -1 : 1;
    const fromEdge = key === 'Home' || key === 'End' || selectedIndex < 0;
    const start = fromEdge ? (step > 0 ? 0 : options.length - 1) : selectedIndex + step;
    for (let i = start; i >= 0 && i < options.length; i += step) {
      const option = options[i];
      if (isDisabled(option) || option.hidden || option.parentElement?.hidden) continue;
      if (i === selectedIndex) break;
      const label = truncate(option.label || option.text, 100);
      select.selectedIndex = i;
      fireInput(select, null, 'insertReplacementText');
      fireChange(select);
      await Promise.resolve();
      assertConnected(select);
      if (select.options[select.selectedIndex] !== option) {
        throw new AgentError('The select did not keep the requested option. Read the page to check it.');
      }
      return isSensitive(select) ? 'selection changed' : `selected ${quote(label)}`;
    }
    return 'selection unchanged';
  }

  function checkKeyTarget(target, { key, printable }) {
    if (key === 'Enter' || key === ' ') {
      assertActionable(target);
      if (isDisabled(target)) throw new AgentError('This control is disabled.');
    }
    const edit = printable || key === 'Backspace' || key === 'Delete';
    const lineBreak = key === 'Enter' && (target.localName === 'textarea' || target.isContentEditable);
    const choose = target.localName === 'select' && (printable || SELECT_KEYS.has(key));
    if (lineBreak || choose || (edit && isEditable(target)) || ((edit || key === 'Enter') && isSensitive(target))) {
      assertWritable(target);
    }
  }

  function dialogForEscape(target) {
    for (let el = target; el; el = el.assignedSlot || parentOf(el)) {
      if (el.localName === 'dialog' && el.open) return el;
    }
    // DOM order does not tell us which modal is on top.
    const modals = target.ownerDocument.querySelectorAll('dialog[open]:modal');
    return modals.length === 1 ? modals[0] : null;
  }

  function requestEscapeClose(dialog) {
    // requestClose() ignores closedby. Only modals accept Escape by default.
    const mode = dialog.closedBy ?? dialog.getAttribute('closedby')?.toLowerCase();
    if (mode === 'none' || (mode !== 'any' && mode !== 'closerequest' && !dialog.matches(':modal'))) return;
    if (typeof dialog.requestClose === 'function') {
      dialog.requestClose();
    } else {
      const cancel = new Event('cancel', { cancelable: true });
      dialog.dispatchEvent(cancel);
      if (!cancel.defaultPrevented && dialog.isConnected && dialog.open) dialog.close();
    }
  }

  async function pressOne(press, target, send) {
    const { mods, printable } = press;
    checkKeyTarget(target, press);
    // A keydown handler may close one dialog and open another. Only act on the original.
    const dialog = press.key === 'Escape' && !mods.ctrlKey && !mods.metaKey && !mods.altKey && dialogForEscape(target);
    const init = { key: press.key, code: press.code, keyCode: press.keyCode, which: press.keyCode, bubbles: true, cancelable: true, composed: true, ...mods };
    const down = new KeyboardEvent('keydown', init);
    target.dispatchEvent(down);
    let prevented = down.defaultPrevented;
    // Page handlers can move focus or change the field type. execCommand edits the
    // document's current selection, so never run the old target's default on a new one.
    const focused = () => deepActiveElement() || document.body;
    if (printable && !prevented && focused() === target) {
      checkKeyTarget(target, press);
      const kp = new KeyboardEvent('keypress', { ...init, charCode: press.char.charCodeAt(0) });
      send(() => target.dispatchEvent(kp));
      prevented = kp.defaultPrevented;
    }
    let effect = '';
    if (!prevented && focused() === target) {
      checkKeyTarget(target, press);
      if (dialog) {
        if (dialog.isConnected && dialog.open && dialogForEscape(target) === dialog) send(() => requestEscapeClose(dialog));
      } else {
        effect = await send(() => defaultAction(press, target));
      }
    }
    send(() => focused()?.dispatchEvent(new KeyboardEvent('keyup', init)));
    if (dialog) {
      await Promise.resolve();
      if (!dialog.isConnected) return 'the page removed the dialog';
      return dialog.open ? 'the dialog stayed open' : 'closed a dialog';
    }
    return effect;
  }

  // A failed execCommand can still run page handlers. Recheck focus before
  // replacing the selection directly on a text field.
  function fallbackKeyEdit(target, { key, char }) {
    if (target.localName !== 'input' && target.localName !== 'textarea') return;
    assertFocusedWritable(target);
    if (!isEditable(target)) throw new AgentError('The field type changed. Read the page and try again.');
    const value = target.value;
    let start = target.selectionStart ?? value.length;
    let end = target.selectionEnd ?? value.length;
    if (start === end && !char) {
      if (key === 'Backspace') start = Math.max(0, start - 1);
      else end = Math.min(value.length, end + 1);
      if (start === end) return;
    }
    const next = value.slice(0, start) + (char ?? '') + value.slice(end);
    if (char && target.maxLength >= 0 && next.length > target.maxLength) {
      throw new AgentError(`This field accepts at most ${target.maxLength} characters.`);
    }
    if (target.localName === 'input' && inputType(target) === 'number') checkInputFormat(target, next);
    nativeSetValue(target, next);
    const caret = start + (char?.length ?? 0);
    if (target.selectionStart != null) target.setSelectionRange(caret, caret);
    fireInput(target, char, char ? 'insertText' : key === 'Backspace' ? 'deleteContentBackward' : 'deleteContentForward');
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
    if (accel || mods.altKey) return '';
    if (target.localName === 'select' && !target.multiple && SELECT_KEYS.has(key)) return selectByKey(target, key);
    if (press.printable && editable) {
      if (!execInsert(target, press.char)) fallbackKeyEdit(target, press);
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
            if (isDisabled(btn)) return 'the submit button is disabled';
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
        const focused = deepActiveElement();
        return focused && focused !== target ? `focus moved to ${describe(focused)}` : 'focus unchanged';
      }
      case 'Backspace':
      case 'Delete':
        if (editable && !target.ownerDocument.execCommand(key === 'Backspace' ? 'delete' : 'forwardDelete')) fallbackKeyEdit(target, press);
        return '';
      case 'ArrowDown':
      case 'ArrowUp':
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
      default:
        return '';
    }
  }

  async function pressKeys({ keys, ref, repeat = 1 }, send) {
    const stopSeq = indicator.stopSeq;
    const presses = parseKeys(keys);
    if (ref) {
      const el = resolveRef(ref);
      await ensureInView(el);
      if (indicator.stopSeq !== stopSeq) throw new AgentError('The user paused all agents.');
      const focusTarget = isFocusable(el) || el.hasAttribute('tabindex') ? el : editableTarget(el) || el;
      checkKeyTarget(focusTarget, presses[0]);
      send(() => focusTarget.focus?.({ preventScroll: true }));
      if (deepActiveElement() !== focusTarget) {
        throw new AgentError('Could not focus the requested element. Use find or read_page to choose a focusable control.');
      }
    }
    const effects = [];
    for (let r = 0; r < repeat; r++) {
      for (const press of presses) {
        if (indicator.stopSeq !== stopSeq) throw new AgentError('The user paused all agents.');
        const target = deepActiveElement() || document.body;
        const effect = await send(() => pressOne(press, target, send));
        if (effect) effects.push(effect);
      }
    }
    await sleep(30);
    const unique = [...new Set(effects)];
    return { text: `Pressed ${keys}${repeat > 1 ? ` ×${repeat}` : ''}.${unique.length ? ` Effect: ${unique.join('; ')}.` : ''}` };
  }

  // ---------------------------------------------------------------------------
  // Scrolling and waiting.

  function pageScroller() {
    return document.scrollingElement || document.documentElement;
  }

  function pageCanScroll(axis) {
    const se = pageScroller();
    const range = axis === 'y' ? se.scrollHeight - innerHeight : se.scrollWidth - innerWidth;
    if (range <= 1) return false;
    const key = axis === 'y' ? 'overflowY' : 'overflowX';
    const html = getComputedStyle(document.documentElement)[key];
    const body = document.body ? getComputedStyle(document.body)[key] : 'visible';
    if (html === 'hidden' || html === 'clip') return false;
    // A body with overflow hidden applies to the viewport when the root does not set one.
    if (html === 'visible' && (body === 'hidden' || body === 'clip')) return false;
    return true;
  }

  function scrollRange(el, axis) {
    const page = el === pageScroller();
    if (axis === 'y') return Math.max(0, el.scrollHeight - (page ? innerHeight : el.clientHeight));
    return Math.max(0, el.scrollWidth - (page ? innerWidth : el.clientWidth));
  }

  /** True when `el` really scrolls on that axis: it overflows and its style lets it scroll. */
  function canScroll(el, axis) {
    if (el === pageScroller()) return pageCanScroll(axis);
    if (scrollRange(el, axis) <= 1) return false;
    const cs = getComputedStyle(el);
    return /(auto|scroll|overlay)/.test(axis === 'y' ? cs.overflowY : cs.overflowX);
  }

  function visibleArea(el) {
    const r = el.getBoundingClientRect();
    const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
    const h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
    return w > 0 && h > 0 ? w * h : 0;
  }

  /** The scroll container (not the window) with the largest visible area, when it is substantial. */
  function dominantScroller() {
    const all = document.body ? document.body.getElementsByTagName('*') : [];
    const limit = Math.min(all.length, 8000);
    let best = null;
    let bestArea = 0;
    for (let i = 0; i < limit; i++) {
      const el = all[i];
      if (el.clientHeight < 40 || (el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1)) continue;
      if (isOurs(el) || (!canScroll(el, 'y') && !canScroll(el, 'x'))) continue;
      const area = visibleArea(el);
      if (area > bestArea) {
        best = el;
        bestArea = area;
      }
    }
    return best && bestArea >= innerWidth * innerHeight * 0.15 ? best : null;
  }

  function scrollAncestor(el, axis = 'y') {
    for (let n = el; n; n = n.parentElement || n.getRootNode()?.host || null) {
      if (n === document.body || n === document.documentElement) break;
      if (n.nodeType === Node.ELEMENT_NODE && canScroll(n, axis)) return n;
    }
    return null;
  }

  function scrollPosition(el) {
    const page = el === pageScroller();
    const label = page ? 'Window' : `Scroll container ${describe(el)}`;
    const top = page ? scrollY : el.scrollTop;
    const left = page ? scrollX : el.scrollLeft;
    const maxY = page && !pageCanScroll('y') ? 0 : scrollRange(el, 'y');
    const maxX = page && !pageCanScroll('x') ? 0 : scrollRange(el, 'x');
    if (maxY <= 1 && maxX <= 1) return `${label}: does not scroll`;
    const edges = [];
    if (maxY > 1 && top <= 1) edges.push('at top');
    if (maxY > 1 && top >= maxY - 2) edges.push('at bottom');
    const pct = maxY > 1 ? Math.round((top / maxY) * 100) : 100;
    const x = maxX > 1 ? `, x ${Math.round(left)} of ${maxX}` : '';
    return `${label}: ${Math.round(top)} of ${maxY} px (${pct}%)${x}${edges.length ? `, ${edges.join(', ')}` : ''}`;
  }

  /** Where the window and the main scroll container are, so agents scroll the right one. */
  function scrollSummary(primary = null) {
    const list = [primary, pageScroller(), dominantScroller()].filter((el, i, a) => el && a.indexOf(el) === i);
    return `${list.map(scrollPosition).join('. ')}.`;
  }

  async function scroll({ ref, direction, amount }) {
    if (ref && !direction) {
      const el = resolveRef(ref);
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      await frame();
      return { text: `Scrolled ${describe(el)} into view. ${scrollSummary(scrollAncestor(el))}` };
    }
    const dir = direction || 'down';
    const axis = dir === 'up' || dir === 'down' ? 'y' : 'x';
    const sign = dir === 'up' || dir === 'left' ? -1 : 1;
    const page = pageScroller();
    const candidates = [];
    if (ref) {
      const el = resolveRef(ref);
      if (el !== document.body && el !== document.documentElement && canScroll(el, axis)) candidates.push(el);
      const outer = scrollAncestor(el.parentElement || el.getRootNode()?.host || null, axis);
      if (outer) candidates.push(outer);
    } else {
      const dominant = dominantScroller();
      const pageRange = pageCanScroll(axis) ? scrollRange(page, axis) : 0;
      if (dominant && canScroll(dominant, axis)) {
        const covers = visibleArea(dominant) >= innerWidth * innerHeight * 0.5;
        if (pageRange < 50 || covers) candidates.push(dominant);
      }
      if (pageRange > 0) candidates.push(page);
      const center = elementFromPointDeep(Math.round(innerWidth / 2), Math.round(innerHeight / 2));
      const under = center ? scrollAncestor(center, axis) : null;
      if (under) candidates.push(under);
      if (dominant && canScroll(dominant, axis)) candidates.push(dominant);
    }
    candidates.push(page);
    const tried = new Set();
    for (const target of candidates) {
      if (tried.has(target)) continue;
      tried.add(target);
      const isPage = target === page;
      const pos = () => (isPage ? (axis === 'y' ? scrollY : scrollX) : axis === 'y' ? target.scrollTop : target.scrollLeft);
      const view = axis === 'y' ? (isPage ? innerHeight : target.clientHeight) : isPage ? innerWidth : target.clientWidth;
      const px = amount ?? Math.round(view * 0.8);
      const before = pos();
      target.scrollBy({ top: axis === 'y' ? sign * px : 0, left: axis === 'x' ? sign * px : 0, behavior: 'instant' });
      await frame();
      const moved = Math.round(pos() - before);
      if (moved !== 0) {
        return { text: `Scrolled ${dir} ${Math.abs(moved)}px in ${isPage ? 'the window' : describe(target)}. ${scrollSummary(target)}` };
      }
    }
    return { text: `Nothing scrolled ${dir}: every scrollable area is already at its end, or nothing here scrolls. ${scrollSummary(candidates[0])}` };
  }

  function norm(text) {
    return collapse(text).toLowerCase();
  }

  function visibleText(el) {
    return norm(el.innerText ?? el.textContent);
  }

  function bodyText() {
    return visibleText(document.body || document.documentElement);
  }

  function visibleNow(el) {
    if (!el || !el.isConnected) return false;
    if (!isRendered(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  }

  /**
   * Waits for a condition. text and textGone apply inside ref or selector when given, never to
   * the same text elsewhere. state: visible (rendered, may be offscreen), inViewport or hidden.
   * minCount needs that many matches; stableMs needs the match to hold with no DOM changes under
   * it for that long.
   */
  async function waitFor({ text, textGone, selector, ref, state, minCount, stableMs = 0, timeout = 10 }) {
    const limit = Math.min(Math.max(Number(timeout) || 10, 0.5), 60) * 1000;
    const quiet = Math.min(Math.max(Number(stableMs) || 0, 0), 10000);
    const need = Math.max(1, Math.min(1000, Math.floor(Number(minCount) || 1)));
    const stateGiven = state != null;
    const mode = state ?? 'visible';
    if (minCount != null && !selector) throw new AgentError('minCount needs a selector.');
    const want = text ? norm(text) : '';
    const gone = textGone ? norm(textGone) : '';
    const start = Date.now();
    const stopSeq = indicator.stopSeq;
    let refEl = null;
    if (ref) {
      try {
        refEl = resolveRef(ref);
      } catch (err) {
        // A removed element counts as hidden and as holding no text.
        if (!(mode === 'hidden' || (gone && !want)) || /another page|no page id|not a ref|empty/.test(err.message)) throw err;
      }
    }
    // A live scope validates the selector on the first poll. Avoid scanning the page twice.
    if (selector && ref && !refEl) deepQueryAll(selector);
    const stateWord = mode === 'inViewport' ? 'in the viewport' : mode;
    const scopeName = selector && ref ? `${quote(selector)} inside ${cleanRef(ref)}` : selector ? quote(selector) : ref ? cleanRef(ref) : 'the page';

    const evaluate = () => {
      if (selector) {
        const alive = !ref || Boolean(refEl?.isConnected);
        const matches = alive ? deepQueryAll(selector, refEl ?? document) : [];
        const visible = matches.filter(visibleNow);
        const offscreen = [];
        let foundGone = false;
        const els = visible.filter((el) => {
          const eligible = mode !== 'inViewport' || inViewport(el);
          if (!eligible) offscreen.push(el);
          // textGone applies to every rendered match, even outside the viewport.
          const t = (gone && !foundGone) || (eligible && want) ? visibleText(el) : '';
          if (gone && t.includes(gone)) foundGone = true;
          return eligible && (!want || t.includes(want));
        });
        const ok = !foundGone && (mode === 'hidden' ? !els.length : els.length >= need);
        return { ok, els, matches, visible, offscreen, foundGone, roots: mode === 'hidden' ? matches : els };
      }
      if (ref) {
        const alive = Boolean(refEl?.isConnected);
        const vis = visibleNow(refEl);
        const inView = mode === 'inViewport' && vis && inViewport(refEl);
        const t = vis && (want || gone) ? visibleText(refEl) : '';
        let ok = true;
        if (want) ok = ok && t.includes(want);
        if (gone) ok = ok && !t.includes(gone);
        if (stateGiven || (!want && !gone)) ok = ok && (mode === 'hidden' ? !vis : mode === 'inViewport' ? inView : vis);
        return { ok, els: alive && mode !== 'hidden' ? [refEl] : [], alive, vis, inView, t, roots: alive ? [refEl] : [], sig: `${vis}|${t.length}` };
      }
      const t = bodyText();
      return { ok: (!want || t.includes(want)) && (!gone || !t.includes(gone)), els: [], t, roots: [document.body || document.documentElement], sig: String(t.length) };
    };

    let lastChange = Date.now();
    let roots = new Set();
    const watchOptions = { subtree: true, childList: true, characterData: true, attributes: true };
    const observed = new WeakSet();
    // Ignore mutations next to a match, except when the match itself was removed.
    const touchesMatch = ({ target, removedNodes }) => {
      const el = target.nodeType === Node.ELEMENT_NODE ? target : target.parentElement;
      if (el && (isOurs(el) || el.closest?.(HOST_TAG))) return false;
      for (let n = target, depth = 0; n && depth < 400; n = parentOf(n), depth++) if (roots.has(n)) return true;
      for (const node of removedNodes ?? []) if (roots.has(node)) return true;
      return false;
    };
    const observer =
      quiet > 0 && typeof MutationObserver === 'function'
        ? new MutationObserver((records) => {
            if (roots.size && records.some(touchesMatch)) lastChange = Date.now();
          })
        : null;
    // Observe each document or shadow tree once, even for large lists of matches.
    const watchRoots = (list) => {
      roots = new Set(list);
      if (!observer) return;
      for (const root of list) {
        const tree = root.getRootNode?.() ?? root;
        if (observed.has(tree)) continue;
        observed.add(tree);
        observer.observe(tree, watchOptions);
      }
    };
    let previous;
    const poll = quiet ? Math.min(120, Math.max(40, quiet / 3)) : 120;
    try {
      while (true) {
        if (indicator.stopSeq !== stopSeq) throw new AgentError('The user paused all agents.');
        const r = evaluate();
        // A replacement mutates the parent, outside the watched elements. Compare every
        // match by identity so even a late row with unchanged text resets the quiet period.
        if (quiet && r.ok) {
          const { sig, roots: list } = r;
          if (!previous || previous.sig !== sig || previous.list.length !== list.length ||
              list.some((el, i) => el !== previous.list[i])) {
            watchRoots(list);
            previous = { sig, list };
            lastChange = Date.now();
          }
        } else if (previous) {
          previous = undefined;
          roots.clear();
        }
        const now = Date.now();
        const remaining = limit - (now - start);
        const quietFor = now - lastChange;
        if (r.ok && quietFor >= quiet && remaining >= 0) {
          const parts = [];
          if (selector) {
            if (mode === 'hidden') parts.push(`${scopeName} has no visible match${want ? ` with text ${quote(text)}` : ''}`);
            else parts.push(`${scopeName} matches ${r.els.length} element${r.els.length === 1 ? '' : 's'} ${stateWord}${want ? ` with text ${quote(text)}` : ''}${need > 1 ? ` (needed ${need})` : ''}`);
          } else if (want) {
            parts.push(`text ${quote(text)} is present${ref ? ` inside ${scopeName}` : ''}`);
          }
          if (gone) parts.push(`text ${quote(textGone)} is gone${selector || ref ? ` from ${scopeName}` : ''}`);
          if (ref && !selector && (stateGiven || (!want && !gone))) parts.push(`${scopeName} is ${stateWord}`);
          const first = r.els[0] ? ` First match: ${describe(r.els[0])}.` : '';
          return {
            text: `Condition met after ${((Date.now() - start) / 1000).toFixed(1)} s: ${parts.join(', ')}${quiet ? `; no changes for ${quiet} ms` : ''}.${first}`,
            refs: r.els.slice(0, 20).map(refFor),
          };
        }
        if (remaining <= 0) throw new AgentError(waitTimeout(r, quietFor));
        await sleep(Math.min(poll, remaining, r.ok ? quiet - quietFor : Infinity));
      }
    } finally {
      observer?.disconnect();
    }

    function waitTimeout(r, quietFor) {
      const diag = [];
      const textOffscreen = selector && want && r.els.length < need && r.offscreen.some((el) => visibleText(el).includes(want));
      if (r.ok && quiet > limit) {
        diag.push(`stableMs needs ${quiet} ms without changes, longer than the timeout. Increase timeout or lower stableMs.`);
      } else if (r.ok && quietFor >= quiet) {
        diag.push('The condition was first confirmed after the deadline.');
      } else if (r.ok) {
        diag.push(`The condition held, but the content under it changed ${(quietFor / 1000).toFixed(1)} s before the deadline and stableMs needs ${quiet} ms without changes. Narrow the selector or ref, or lower stableMs.`);
      } else if (selector) {
        if (!r.matches.length) {
          diag.push(`${scopeName} matches nothing${ref && !refEl?.isConnected ? ' (the ref element is gone)' : ''}.`);
        } else {
          const inView = mode === 'inViewport' ? `, ${r.visible.length - r.offscreen.length} in the viewport` : '';
          diag.push(`${scopeName} matches ${r.matches.length} element${r.matches.length === 1 ? '' : 's'} (${r.visible.length} visible${inView}).`);
          if (want && r.els.length) diag.push(`${r.els.length}${inView ? ' in the viewport' : ''} contain${r.els.length === 1 ? 's' : ''} ${quote(text)}.`);
          if (textOffscreen) diag.push(`A match contains ${quote(text)} outside the viewport. Scroll to it.`);
          else if (want && !r.els.length) diag.push(`None contains ${quote(text)}.`);
          if (need > 1 && mode !== 'hidden') diag.push(`${need} are needed.`);
          if (r.foundGone) {
            const still = r.visible.filter((el) => visibleText(el).includes(gone)).length;
            diag.push(`${still} still contain${still === 1 ? 's' : ''} ${quote(textGone)}.`);
          }
          if (mode === 'hidden' && r.els.length) diag.push(`${r.els.length} ${r.els.length === 1 ? 'is' : 'are'} still visible.`);
        }
      } else if (ref) {
        if (!r.alive) diag.push(`${scopeName} is no longer on the page.`);
        else if (!r.vis && mode !== 'hidden') diag.push(`${scopeName} is not visible.`);
        else if (mode === 'inViewport' && !r.inView) diag.push(`${scopeName} is outside the viewport. Scroll to it.`);
        else if (mode === 'hidden' && r.vis) diag.push(`${scopeName} is still visible.`);
        if (want && r.alive && !r.t.includes(want)) diag.push(`Its text does not contain ${quote(text)}.`);
        if (gone && r.t.includes(gone)) diag.push(`Its text still contains ${quote(textGone)}.`);
      } else {
        if (want && !r.t.includes(want)) {
          const hidden = norm((document.body || document.documentElement).textContent).includes(want);
          diag.push(`${quote(text)} is not visible on the page${hidden ? ' (it is in hidden elements)' : ''}.`);
        }
        if (gone && r.t.includes(gone)) diag.push(`${quote(textGone)} is still on the page.`);
      }
      const inside = selector ? r.els.length > 0 : ref ? r.t.includes(want) : true;
      if ((selector || ref) && want && !inside && !textOffscreen && bodyText().includes(want)) {
        diag.push(`${quote(text)} does appear elsewhere on the page, outside ${scopeName}; the wait only counts text inside it.`);
      }
      return `Timed out after ${Math.round(limit / 100) / 10} s waiting for ${scopeName === 'the page' ? 'the condition' : scopeName}. ${diag.join(' ')}`.trim();
    }
  }

  // ---------------------------------------------------------------------------
  // extract_table: rows of an HTML table or ARIA grid, with lazy rows scrolled into view.

  function hashText(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
  }

  function findTables({ selector, ref }) {
    if (ref) {
      const el = resolveRef(ref);
      const table = el.matches(TABLE_SELECTOR) ? el : el.querySelector(TABLE_SELECTOR) ?? el.closest(TABLE_SELECTOR);
      if (!table) throw new AgentError(`${describe(el)} is not a table and contains none.`);
      return [table];
    }
    const list = [];
    for (const m of deepQueryAll(selector || TABLE_SELECTOR)) {
      const table = m.matches(TABLE_SELECTOR) ? m : m.querySelector(TABLE_SELECTOR);
      if (table && !isHidden(table) && !list.includes(table)) list.push(table);
    }
    return list;
  }

  function headerNames(cells) {
    const names = [];
    cells.forEach((c, i) => {
      const name = cellText(c, { header: true }) || `Column ${names.length + 1}`;
      const span = Math.min(Number(c.colSpan || c.getAttribute('aria-colspan')) || 1, 50);
      for (let k = 0; k < span; k++) names.push(k ? `${name} ${k + 1}` : name);
      void i;
    });
    const seen = new Map();
    return names.map((n) => {
      const count = (seen.get(n) ?? 0) + 1;
      seen.set(n, count);
      return count > 1 ? `${n} (${count})` : n;
    });
  }

  const TABLE_MAX_COLUMNS = 200;
  const TABLE_MAX_CELL = 2000;
  const TABLE_MAX_CHARS = 1_500_000;

  /**
   * Reads up to `limit` non-empty data rows (and at most TABLE_MAX_CHARS of text). Counts what
   * it skipped, and reports what the grid itself says about rows that are not in the page
   * (aria-rowcount, gaps in aria-rowindex): those grids render rows only near the viewport.
   */
  function readTable(table, { limit = Infinity } = {}) {
    const scanLimit = Number.isFinite(limit) ? limit * 2 + 1000 : Infinity; // empty rows count too
    const rows = tableRows(table).filter((r) => !isHidden(r));
    let header = null;
    let headerRows = 0;
    const data = [];
    for (const row of rows) {
      const cells = rowCells(row);
      if (!data.length && isHeaderRow(row, cells)) {
        header = cells; // the header row nearest the data names the columns
        headerRows++;
        continue;
      }
      data.push({ row, cells });
    }
    const columns = header ? headerNames(header) : [];
    const out = [];
    let empty = 0;
    let firstEmpty = null;
    let chars = 0;
    let more = false;
    let wide = false;
    let scanned = 0;
    for (const { row, cells } of data) {
      if (out.length >= limit || chars > TABLE_MAX_CHARS || scanned >= scanLimit) {
        more = true;
        break;
      }
      scanned++;
      const texts = [];
      for (const c of cells) {
        let t = cellText(c);
        if (t.length > TABLE_MAX_CELL) t = `${t.slice(0, TABLE_MAX_CELL)}…`;
        texts.push(t);
        chars += t.length + 1;
        const span = Math.min(Number(c.colSpan || c.getAttribute('aria-colspan')) || 1, 50);
        for (let k = 1; k < span; k++) texts.push('');
      }
      if (texts.length > TABLE_MAX_COLUMNS) {
        wide = true;
        texts.length = TABLE_MAX_COLUMNS;
      }
      if (!texts.some(Boolean)) {
        empty++;
        firstEmpty ??= row;
        continue;
      }
      out.push(texts);
    }
    if (columns.length > TABLE_MAX_COLUMNS) {
      wide = true;
      columns.length = TABLE_MAX_COLUMNS;
    }
    const width = Math.max(columns.length, 0, ...out.map((r) => r.length));
    while (columns.length < width) columns.push(`Column ${columns.length + 1}`);
    // What the grid says about rows that are not in the page.
    const advertised = Number.parseInt(table.getAttribute('aria-rowcount') ?? '', 10);
    const indexes = data.map(({ row }) => Number.parseInt(row.getAttribute('aria-rowindex') ?? '', 10)).filter((n) => Number.isFinite(n) && n > 0);
    let gaps = 0;
    for (let i = 1; i < indexes.length; i++) if (indexes[i] > indexes[i - 1] + 1) gaps++;
    const firstIndex = indexes.length ? indexes[0] : null;
    const virtual = {
      advertised: Number.isFinite(advertised) && advertised > 0 ? advertised : null,
      present: headerRows + data.length,
      gaps,
      firstIndex,
      skippedBefore: firstIndex && firstIndex > headerRows + 1 ? firstIndex - headerRows - 1 : 0,
    };
    const signature = `${hashText(out.map((r) => r.join('\u001f')).join('\u001e'))}:${out.length}:${data.length}`;
    return { columns, rows: out, empty, firstEmpty, signature, total: data.length, scanned, more, wide, virtual };
  }

  async function loadLazyRows(table, deadline, check, limit = Infinity) {
    const tried = new Set();
    for (let guard = 0; guard < 2000 && Date.now() < deadline; guard++) {
      check();
      // Only rows within what will be read; a huge table is not scrolled to the end.
      const next = tableRows(table)
        .slice(0, Number.isFinite(limit) ? limit + 50 : undefined)
        .find((r) => !tried.has(r) && !isHidden(r) && rowEmpty(r));
      if (!next) return;
      tried.add(next);
      next.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      await frame();
      const until = Math.min(deadline, Date.now() + 1000);
      while (Date.now() < until && next.isConnected && rowEmpty(next)) {
        check();
        await sleep(80);
      }
    }
  }

  function noTableMessage(selector, ref, index, count) {
    const what = ref ? cleanRef(ref) : selector ? quote(selector) : 'a table or grid';
    if (count > 0) return `Only ${count} table${count === 1 ? '' : 's'} match${count === 1 ? 'es' : ''} ${what}; index ${index} is out of range (it counts from 0).`;
    const all = findTables({}).length;
    return `No visible table matches ${what}.${all && (selector || ref) ? ` The page has ${all} other visible table${all === 1 ? '' : 's'} or grid${all === 1 ? '' : 's'}; call extract_table without selector, or find them with read_page.` : ''}`;
  }

  async function tableCmd({ selector, ref, index = 0, scrollIntoView = true, waitRows = 1, timeout = 10, changedFrom = null, limit = 500 }) {
    const rowLimit = Math.max(1, Math.min(Math.floor(Number(limit) || 500), 5001));
    const deadline = Date.now() + Math.min(Math.max(Number(timeout) || 10, 0.5), 60) * 1000;
    const need = Math.max(0, Math.floor(Number(waitRows) || 0));
    const stopSeq = indicator.stopSeq;
    const check = () => {
      if (indicator.stopSeq !== stopSeq) throw new AgentError('The user paused all agents.');
    };
    let table = null;
    let count = 0;
    let data = null;
    let scrolled = false;
    let lazyDone = false;
    while (true) {
      check();
      const list = findTables({ selector, ref });
      count = list.length;
      table = list[index] ?? null;
      if (table) {
        if (scrollIntoView && !scrolled) {
          table.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'instant' });
          scrolled = true;
          await frame();
        }
        data = readTable(table, { limit: rowLimit });
        const changed = !changedFrom || data.signature !== changedFrom;
        if (changed) {
          if (data.empty && scrollIntoView && !lazyDone) {
            await loadLazyRows(table, deadline, check, rowLimit);
            lazyDone = true;
            continue;
          }
          if (data.rows.length >= need) break;
        }
      }
      if (Date.now() > deadline) break;
      await sleep(150);
    }
    if (!table) throw new AgentError(noTableMessage(selector, ref, index, count));
    const name = nameOf(table, roleOf(table));
    return {
      table: {
        ref: refFor(table),
        label: `${roleOf(table) ?? 'table'}${name ? ` ${quote(truncate(name, 60))}` : ''} [ref=${refFor(table)}]`,
        columns: data.columns,
        rows: data.rows,
        empty: data.empty,
        emptyRef: data.firstEmpty ? refFor(data.firstEmpty) : null,
        signature: data.signature,
        unchanged: Boolean(changedFrom) && data.signature === changedFrom,
        short: data.rows.length < need,
        total: data.total,
        more: data.more,
        wide: data.wide,
        virtual: data.virtual,
        lang: document.documentElement.lang || navigator.language || '',
      },
      refs: [refFor(table)],
    };
  }

  function depthOf(el) {
    let d = 0;
    for (let n = el; n; n = n.parentElement) d++;
    return d;
  }

  /** Clicks the pagination control whose name is exactly `next`, nearest to the table. */
  async function tableNext({ selector, ref, index = 0, next, probe = false }, send) {
    const want = norm(next);
    if (!want) throw new AgentError('pages.next is empty.');
    const table = findTables({ selector, ref })[index] ?? null;
    // Without the table there is no way to tell its pagination from any other control.
    if (!table) return { noTable: true };
    const controls = [];
    walk(document.body || document.documentElement, (el) => {
      const role = roleOf(el);
      if (role === 'button' || role === 'link') {
        if (norm(nameOf(el, role) || el.getAttribute('title')) === want) controls.push(el);
        return false;
      }
      return true;
    });
    if (!controls.length) return probe ? { enabled: false, missing: true } : { missing: true };
    const closeness = (el) => depthOf(commonAncestor([table, el]) ?? document.documentElement);
    controls.sort((a, b) => closeness(b) - closeness(a));
    const target = controls[0];
    const state = controlState(target);
    const disabled = state.disabled || target.classList?.contains('disabled') || Boolean(target.closest('[inert]'));
    if (probe) return { enabled: !disabled, label: state.label };
    if (disabled) return { disabled: true, label: state.label };
    const r = await click({ ref: refFor(target) }, send);
    return { clicked: true, label: state.label, text: r.text, openUrl: r.openUrl ?? null };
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
      table: `Reading the table “${name}”`,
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
  // File inputs. The server sends the bytes in pieces; the page sees nothing until all have arrived.

  const UPLOAD_IDLE_MS = 60_000;
  const uploads = new Map();
  let uploadCount = 0;

  /** The file input at `ref`, or the only one in the smallest part of the page around it. */
  function fileInputFor(ref) {
    const isFile = (el) => el?.localName === 'input' && el.type === 'file';
    const start = ref ? resolveRef(ref) : document.documentElement;
    if (isFile(start)) return start;
    if (isFile(start.control)) return start.control; // a label
    for (let n = start; n; n = n.parentElement || n.getRootNode()?.host || null) {
      const inputs = deepQueryAll('input', n).filter(isFile);
      if (inputs.length === 1) return inputs[0];
      if (inputs.length > 1) {
        const list = inputs.slice(0, 10).map((el) => `- ${describe(el)}${el.accept ? ` accepts ${truncate(el.accept, 80)}` : ''}`).join('\n');
        throw new AgentError(`${inputs.length} file inputs match. Pass the ref of one:\n${list}`);
      }
    }
    throw new AgentError('This page has no file input. Some pages add it only after a button or menu is opened; if that does not help, ask the user to add the file.');
  }

  function checkFileInput(input, count) {
    if (!input.isConnected) throw new AgentError('The file input is no longer on the page, so nothing was added. Read the page and try again.');
    if (input.matches(':disabled')) throw new AgentError(`${describe(input)} is disabled, so nothing was added.`);
    if (input.webkitdirectory) throw new AgentError(`${describe(input)} takes a folder. Ask the user to choose it.`);
    if (count > 1 && !input.multiple) throw new AgentError(`${describe(input)} takes one file, not ${count}. Nothing was added.`);
  }

  function uploadFor(id) {
    const up = uploads.get(id);
    if (!up) throw new AgentError('The upload expired or the page was reloaded, so nothing was added. Try again.');
    clearTimeout(up.timer);
    up.timer = setTimeout(() => uploads.delete(id), UPLOAD_IDLE_MS);
    return up;
  }

  function uploadStart({ ref, files }) {
    const input = fileInputFor(ref);
    checkFileInput(input, files.length);
    const id = `${DOC_TAG}.u${++uploadCount}`;
    uploads.set(id, { input, files: files.map((f) => ({ ...f, parts: [], got: 0 })) });
    uploadFor(id);
    return { id };
  }

  function uploadPiece({ id, file, offset, data }) {
    const f = uploadFor(id).files[file];
    if (f?.got !== offset) throw new AgentError('The file arrived out of order, so nothing was added. Try again.');
    const raw = atob(data);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    f.parts.push(new Blob([bytes])); // the browser can keep blobs out of the page's memory
    f.got += bytes.length;
    return {};
  }

  function uploadFinish({ id }) {
    const { input, files, timer } = uploadFor(id);
    clearTimeout(timer);
    uploads.delete(id);
    checkFileInput(input, files.length);
    const transfer = new DataTransfer();
    for (const f of files) {
      if (f.got !== f.size) throw new AgentError(`${quote(f.name)} arrived incomplete, so nothing was added. Try again.`);
      transfer.items.add(new File(f.parts, f.name, { type: f.type, lastModified: f.lastModified }));
    }
    input.files = transfer.files;
    if (input.files.length !== files.length) throw new AgentError(`${describe(input)} did not accept the files.`);
    const target = describe(input); // before the events: pages often replace the input
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    fireChange(input);
    const size = (n) => (n < 1e6 ? `${Math.ceil(n / 1000)} KB` : `${(n / 1e6).toFixed(1)} MB`);
    return { text: `Added ${files.map((f) => `${quote(f.name)} (${size(f.size)})`).join(', ')} to ${target}. The page may still be uploading.` };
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
    let scrollText = '';
    try {
      scrollText = scrollSummary();
    } catch {
      /* layout not ready */
    }
    return {
      width: innerWidth,
      height: innerHeight,
      dpr: devicePixelRatio || 1,
      scrollX: Math.round(scrollX),
      scrollY: Math.round(scrollY),
      scroll: scrollText,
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
    links: extractLinks,
    click,
    hover,
    type: typeText,
    fill,
    keys: pressKeys,
    scroll,
    wait: waitFor,
    table: tableCmd,
    tableNext,
    uploadStart,
    uploadPiece,
    uploadFinish,
    viewport,
    rect: rectOf,
    indicator: (update) => (setIndicator(update), {}),
    indicatorState,
    ping: () => ({ ok: true }),
  };

  function inputScope(channel, deadline, dialogs) {
    const seq = indicator.stopSeq;
    const messages = [];
    const decisions = [];
    let count = 0;
    let next = 0;
    let failure = '';
    let active = false;
    let replying = false;

    function receive(event) {
      if (typeof event.detail !== 'string') return;
      if (++count <= 3) messages.push(JSON.stringify(truncate(event.detail.slice(0, 512), 300)));
    }

    function interrupted() {
      if (indicator.stopSeq !== seq) return 'The user paused all agents.';
      if (Date.now() >= deadline) return 'The action expired. Check the page before retrying.';
      return failure;
    }

    function respond(event) {
      if (!active || replying || failure) return;
      const type = event.type === channel + ':confirm' ? 'confirm' : 'prompt';
      const message = event.detail;
      const label = type + ' ' + (typeof message === 'string'
        ? JSON.stringify(message.length > 512 ? message.slice(0, 512) + '…' : message)
        : '(non-text message)');
      const rule = dialogs[next];
      failure = interrupted();
      if (failure) return;
      if (!rule || rule.type !== type || typeof message !== 'string' ||
          (rule.message !== undefined && rule.message !== message)) {
        failure = 'Unexpected ' + label + ' canceled. Remaining dialog responses were discarded. Check the page before repeating the action.';
        return;
      }
      next++;
      const accept = rule.action === 'accept';
      decisions.push(label + (accept ? ' accepted' : ' canceled'));
      if (!accept) return;
      const detail = type === 'prompt' && rule.text !== undefined ? 'text:' + rule.text : 'accept';
      replying = true;
      try {
        window.dispatchEvent(new CustomEvent(channel + ':answer', { detail }));
      } finally {
        replying = false;
      }
    }

    function send(fn) {
      const problem = interrupted();
      if (problem) throw new AgentError(problem);
      if (active) return fn(); // A synchronous event may send another, such as keyup.
      if (!channel) {
        if (dialogs) throw new AgentError('Dialog handling is unavailable. No input was sent.');
        return fn();
      }
      let ready = false;
      const armed = () => { ready = true; };
      window.addEventListener(channel, receive);
      if (dialogs) window.addEventListener(channel + ':ready', armed);
      try {
        window.dispatchEvent(new Event(channel + ':start'));
        if (dialogs) {
          if (!ready) throw new AgentError('Dialog handling became unavailable. Input stopped. Check the page before retrying.');
          window.addEventListener(channel + ':confirm', respond);
          window.addEventListener(channel + ':prompt', respond);
        }
        active = true;
        return fn();
      } finally {
        active = false;
        window.removeEventListener(channel, receive);
        if (dialogs) {
          window.removeEventListener(channel + ':ready', armed);
          window.removeEventListener(channel + ':confirm', respond);
          window.removeEventListener(channel + ':prompt', respond);
        }
        window.dispatchEvent(new Event(channel + ':end'));
      }
    }

    function note() {
      const lines = [];
      if (count) {
        const more = count > messages.length ? ' (+' + (count - messages.length) + ' more)' : '';
        lines.push('Page alert' + (count === 1 ? '' : 's') + ' acknowledged: ' + messages.join(', ') + more);
      }
      if (decisions.length) lines.push('Page dialogs: ' + decisions.join(', ') + '.');
      return lines.length ? '\n' + lines.join('\n') : '';
    }

    function verify() {
      const problem = dialogs && interrupted();
      if (problem) throw new AgentError(problem);
      if (dialogs && next < dialogs.length) {
        throw new AgentError('The action ran, but expected ' + dialogs[next].type + ' dialog #' + (next + 1) + ' did not appear. Check the page before repeating the action.');
      }
    }
    return { send, note, verify };
  }

  async function run(cmd, args = {}, { channel = null, deadline = Infinity } = {}) {
    const fn = COMMANDS[cmd];
    if (!fn) return { error: `Unknown page command ${cmd}` };
    const input = inputScope(channel, deadline, args.dialogs);
    const show = Boolean(args.indicator) && cmd !== 'indicator' && cmd !== 'indicatorState';
    try {
      if (show) {
        indicator.busy++;
        setIndicator({ state: 'busy', client: args.indicator.client, action: describeAction(cmd, args, args.indicator.action || 'Working') });
      }
      const result = (await fn(args, input.send)) ?? {};
      input.verify();
      if (channel && typeof result.text === 'string') result.text += input.note();
      // The document tag lets the background tell refs of this page load from others.
      if (typeof result === 'object' && cmd !== 'indicator' && cmd !== 'indicatorState') result.doc = DOC_TAG;
      return result;
    } catch (err) {
      const message = err instanceof AgentError ? err.message : `Page error: ${err?.message || err}`;
      return { error: message + input.note() };
    } finally {
      if (channel) window.dispatchEvent(new Event(channel + ':done'));
      if (show) indicator.busy = Math.max(0, indicator.busy - 1);
    }
  }

  Object.defineProperty(globalThis, '__trapInChrome', {
    value: Object.freeze({ run, version: '0.6.0', supportsDialogs: true, _test: { parseKeys, roleOf, nameOf, describeAction, setIndicator, indicatorState, compileGrep, directionCue, separateChange, docTag: DOC_TAG } }),
    configurable: false,
    enumerable: false,
    writable: false,
  });
})();
