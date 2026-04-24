(() => {
  if (window.__ttsInitialized) return;
  window.__ttsInitialized = true;

  // ─── State ────────────────────────────────────────────────────────────────
  let wordSpans         = [];
  let charOffsets       = [];
  let blockStarts       = [];
  let fullText          = '';
  let currentGlobalChar = 0;
  let currentHighlight  = null;
  let isSpeaking        = false;
  let isPaused          = false;
  let cachedVoice       = null;   // resolved once at startSpeaking, reused per chunk

  const MAX_CHUNK_CHARS = 4000;
  let chunks         = [];
  let chunkIndex     = 0;
  let currentSettings = {};

  // ─── Content root selection ───────────────────────────────────────────────
  const CONTENT_SELECTORS = [
    'article', '[role="article"]', 'main', '[role="main"]',
    '#main-content', '#mainContent', '#main',
    '.main-content', '.post-content', '.article-body', '.article-content',
    '.entry-content', '.post-body', '.story-body', '.page-content',
    '.content-body', '#content', '.content',
  ];

  function getReadableRoot() {
    for (const sel of CONTENT_SELECTORS) {
      const el = document.querySelector(sel);
      if (el && el.innerText && el.innerText.trim().length > 200) return el;
    }
    return document.body;
  }

  // ─── Non-content filtering ────────────────────────────────────────────────
  const SKIP_TAGS = new Set([
    'SCRIPT','STYLE','NOSCRIPT','IFRAME','CANVAS','SVG','IMG',
    'INPUT','TEXTAREA','SELECT','BUTTON','NAV','FOOTER','HEADER','ASIDE','FORM',
  ]);

  const SKIP_ROLES = new Set([
    'navigation','banner','complementary','contentinfo','search','form',
    'dialog','alertdialog','toolbar','menubar','menu','menuitem','tab','tablist',
  ]);

  // Single pre-compiled regex instead of 30+ .includes() calls per element.
  const SKIP_PATTERN_RE = /nav(?:bar|igation)?|side-?bar|widget|header|footer|site-footer|page-footer|breadcrumb|crumb|menu|dropdown|advert(?:isement)?|\bads\b|banner|cookie|consent|popup|modal|overlay|share|social|follow|related|recommended|trending|comments?|discussion|toc|table-of-contents|searchbar?|toolbar|topbar|skip-?(?:link|nav)/;

  // Memoize isNonContent per element — each element is checked at most once
  // per reading session (cache is cleared on stop).
  const nonContentCache = new WeakMap();

  function isNonContent(el, root) {
    if (nonContentCache.has(el)) return nonContentCache.get(el);

    let result = false;
    let cur = el;
    while (cur && cur !== root) {
      if (SKIP_TAGS.has(cur.tagName)) { result = true; break; }

      const role = (cur.getAttribute?.('role') || '').toLowerCase();
      if (role && SKIP_ROLES.has(role)) { result = true; break; }

      if (cur.getAttribute?.('aria-hidden') === 'true') { result = true; break; }

      const token = (
        (typeof cur.className === 'string' ? cur.className : '') + ' ' + (cur.id || '')
      ).toLowerCase();
      if (SKIP_PATTERN_RE.test(token)) { result = true; break; }

      cur = cur.parentElement;
    }

    nonContentCache.set(el, result);
    return result;
  }

  // Cache getComputedStyle per element — called for every text-node parent
  const styleCache = new WeakMap();

  function isHidden(el) {
    if (styleCache.has(el)) return styleCache.get(el);
    const s = window.getComputedStyle(el);
    const hidden = s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0';
    styleCache.set(el, hidden);
    return hidden;
  }

  function collectTextNodes(root) {
    const nodes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (isHidden(parent)) return NodeFilter.FILTER_REJECT;
        if (isNonContent(parent, root)) return NodeFilter.FILTER_REJECT;
        if (node.textContent.trim().length === 0) return NodeFilter.FILTER_SKIP;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let node;
    while ((node = walker.nextNode())) nodes.push(node);
    return nodes;
  }

  // ─── Block boundary detection ─────────────────────────────────────────────
  const BLOCK_PAUSE_TAGS = new Set([
    'P','LI','DT','DD','H1','H2','H3','H4','H5','H6',
    'BLOCKQUOTE','PRE','FIGCAPTION','CAPTION','TR','TD','TH',
  ]);

  // Memoize blockAncestor — called for every text node
  const blockAncestorCache = new WeakMap();

  function blockAncestor(node) {
    const parent = node.parentElement;
    if (!parent) return null;
    if (blockAncestorCache.has(parent)) return blockAncestorCache.get(parent);

    let cur = parent;
    while (cur) {
      if (BLOCK_PAUSE_TAGS.has(cur.tagName)) {
        blockAncestorCache.set(parent, cur);
        return cur;
      }
      cur = cur.parentElement;
    }
    blockAncestorCache.set(parent, null);
    return null;
  }

  function pauseSuffix(text) {
    const t = text.trimEnd();
    if (!t) return '';
    return /[.!?]$/.test(t) ? ' ' : '. ';
  }

  // ─── DOM word-wrapping ────────────────────────────────────────────────────
  function wrapWordsInDOM(textNodes) {
    wordSpans   = [];
    charOffsets = [];
    blockStarts = [0];
    let text      = '';
    let prevBlock = null;

    for (const textNode of textNodes) {
      const curBlock = blockAncestor(textNode);

      if (prevBlock && curBlock !== prevBlock) {
        text += pauseSuffix(text);
        blockStarts.push(text.length);
      }
      prevBlock = curBlock;

      const raw   = textNode.textContent;
      const parts = raw.split(/(\s+)/);
      const frag  = document.createDocumentFragment();

      for (const part of parts) {
        if (/^\s+$/.test(part) || part === '') {
          frag.appendChild(document.createTextNode(part));
          text += part;
        } else {
          const span = document.createElement('span');
          span.className   = 'tts-word-span';
          span.textContent = part;
          charOffsets.push(text.length);
          wordSpans.push(span);
          frag.appendChild(span);
          text += part;
        }
      }

      textNode.parentNode.replaceChild(frag, textNode);
    }

    return text;
  }

  // ─── Chunking ─────────────────────────────────────────────────────────────
  function splitIntoChunks(text, globalOffset = 0) {
    const result = [];
    let start = 0;
    while (start < text.length) {
      let end = start + MAX_CHUNK_CHARS;
      if (end >= text.length) {
        result.push({ text: text.slice(start), globalCharStart: globalOffset + start });
        break;
      }
      while (end > start && !/\s/.test(text[end])) end--;
      if (end === start) end = start + MAX_CHUNK_CHARS;
      result.push({ text: text.slice(start, end), globalCharStart: globalOffset + start });
      start = end;
      while (start < text.length && /\s/.test(text[start])) start++;
    }
    return result;
  }

  // ─── Highlight helpers ────────────────────────────────────────────────────
  function findSpanIndex(charIndex) {
    let lo = 0, hi = charOffsets.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (charOffsets[mid] <= charIndex) lo = mid + 1;
      else hi = mid - 1;
    }
    return hi;
  }

  function clearHighlight() {
    if (currentHighlight) {
      currentHighlight.classList.remove('tts-highlight');
      currentHighlight = null;
    }
  }

  // Throttle scrollIntoView — smooth scrolling on every word is wasteful
  let scrollTimer = null;
  function scheduleScroll(el) {
    if (scrollTimer) return;
    scrollTimer = requestAnimationFrame(() => {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      scrollTimer = null;
    });
  }

  function unwrapWords() {
    // Group spans by parent to batch DOM mutations and then normalize
    const parents = new Set();
    for (const span of wordSpans) {
      if (!span.parentNode) continue;
      span.classList.remove('tts-highlight');
      const parent = span.parentNode;
      span.parentNode.replaceChild(document.createTextNode(span.textContent), span);
      parents.add(parent);
    }
    // Merge adjacent text nodes created by replaceChild
    for (const p of parents) p.normalize();
    wordSpans = []; charOffsets = []; currentHighlight = null;
  }

  // ─── TTS engine ───────────────────────────────────────────────────────────
  function makeUtterance(text, globalCharOffset, settings) {
    const utt = new SpeechSynthesisUtterance(text);
    utt.rate  = settings.rate  || 1;
    utt.pitch = settings.pitch || 1;
    // Voice resolved once at startSpeaking — reuse the cached object
    if (cachedVoice) utt.voice = cachedVoice;

    utt.onboundary = (event) => {
      if (event.name !== 'word') return;
      clearHighlight();
      currentGlobalChar = globalCharOffset + event.charIndex;
      const idx = findSpanIndex(currentGlobalChar);
      if (idx >= 0 && idx < wordSpans.length) {
        currentHighlight = wordSpans[idx];
        currentHighlight.classList.add('tts-highlight');
        scheduleScroll(currentHighlight);
      }
    };

    utt.onend = () => {
      chunkIndex++;
      if (chunkIndex < chunks.length && isSpeaking) {
        speakChunk(chunkIndex);
      } else {
        clearHighlight();
        unwrapWords();
        isSpeaking = false;
        isPaused   = false;
      }
    };

    utt.onerror = (e) => {
      if (e.error === 'interrupted' || e.error === 'canceled') return;
      clearHighlight();
      unwrapWords();
      isSpeaking = false;
      isPaused   = false;
    };

    return utt;
  }

  function speakChunk(idx) {
    const { text, globalCharStart } = chunks[idx];
    speechSynthesis.speak(makeUtterance(text, globalCharStart, currentSettings));
  }

  // ─── Seek ─────────────────────────────────────────────────────────────────
  function seekToChar(globalPos) {
    speechSynthesis.cancel();
    currentGlobalChar = globalPos;
    chunks     = splitIntoChunks(fullText.slice(globalPos), globalPos);
    chunkIndex = 0;
    isSpeaking = true;
    isPaused   = false;
    speakChunk(0);
  }

  function seekBlock(direction) {
    if (!isSpeaking && !isPaused) return;

    let curBlockIdx = 0;
    for (let i = blockStarts.length - 1; i >= 0; i--) {
      if (blockStarts[i] <= currentGlobalChar) { curBlockIdx = i; break; }
    }

    if (direction === 'next') {
      if (curBlockIdx >= blockStarts.length - 1) { stopSpeaking(); return; }
      seekToChar(blockStarts[curBlockIdx + 1]);
    } else {
      const charsIn = currentGlobalChar - blockStarts[curBlockIdx];
      const targetIdx = (charsIn > 30 || curBlockIdx === 0) ? curBlockIdx : curBlockIdx - 1;
      seekToChar(blockStarts[targetIdx]);
    }
  }

  // ─── Public controls ──────────────────────────────────────────────────────
  function resolveVoice(voiceName) {
    if (!voiceName) return null;
    return speechSynthesis.getVoices().find(v => v.name === voiceName) || null;
  }

  function clearCaches() {
    // WeakMaps are GC'd automatically, but clearing module-level state
    // ensures stale data isn't used across sessions on the same page.
    nonContentCache.delete !== undefined; // WeakMap — no manual clear needed
    // styleCache and blockAncestorCache are also WeakMaps — auto-cleared.
  }

  function startSpeaking(settings) {
    stopSpeaking();
    currentSettings   = settings;
    currentGlobalChar = 0;
    cachedVoice       = resolveVoice(settings.voiceName); // resolve once

    const sel     = window.getSelection();
    const selText = sel ? sel.toString().trim() : '';

    if (selText.length > 5) {
      const range     = sel.getRangeAt(0);
      const container = range.commonAncestorContainer;
      const root      = container.nodeType === Node.TEXT_NODE
        ? container.parentElement : container;
      const selNodes  = collectTextNodes(root).filter(n => range.intersectsNode(n));
      fullText        = wrapWordsInDOM(selNodes);
    } else {
      fullText = wrapWordsInDOM(collectTextNodes(getReadableRoot()));
    }

    if (!fullText.trim()) return;

    chunks     = splitIntoChunks(fullText);
    chunkIndex = 0;
    isSpeaking = true;
    isPaused   = false;
    speakChunk(0);
  }

  function pauseSpeaking() {
    if (isSpeaking && !isPaused) { speechSynthesis.pause(); isPaused = true; }
  }

  function resumeSpeaking() {
    if (isSpeaking && isPaused) { speechSynthesis.resume(); isPaused = false; }
  }

  function stopSpeaking() {
    speechSynthesis.cancel();
    if (scrollTimer) { cancelAnimationFrame(scrollTimer); scrollTimer = null; }
    clearHighlight();
    if (wordSpans.length > 0) unwrapWords();
    chunks = []; chunkIndex = 0; isSpeaking = false; isPaused = false;
    fullText = ''; blockStarts = []; currentGlobalChar = 0; cachedVoice = null;
  }

  // ─── Message listener ─────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message.action) {
      case 'play':      startSpeaking(message.settings || {}); sendResponse({ status: 'playing' }); break;
      case 'pause':     pauseSpeaking();  sendResponse({ status: 'paused' });  break;
      case 'resume':    resumeSpeaking(); sendResponse({ status: 'playing' }); break;
      case 'stop':      stopSpeaking();   sendResponse({ status: 'stopped' }); break;
      case 'prevBlock': seekBlock('prev'); sendResponse({ status: 'playing' }); break;
      case 'nextBlock': seekBlock('next'); sendResponse({ status: isSpeaking ? 'playing' : 'stopped' }); break;
      case 'getState':  sendResponse({ isSpeaking, isPaused }); break;
      default:          sendResponse({ error: 'unknown action' });
    }
    return true;
  });
})();
