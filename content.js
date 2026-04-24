(() => {
  if (window.__ttsInitialized) return;
  window.__ttsInitialized = true;

  // ─── State ────────────────────────────────────────────────────────────────
  let wordSpans       = [];   // <span> elements injected into the DOM
  let charOffsets     = [];   // charOffsets[i] = global char pos where span i starts
  let blockStarts     = [];   // global char positions where each logical block begins
  let fullText        = '';   // complete utterance string (kept for seeking)
  let currentGlobalChar = 0; // updated by boundary event — tracks reading position
  let currentHighlight  = null;
  let isSpeaking      = false;
  let isPaused        = false;

  const MAX_CHUNK_CHARS = 4000;
  let chunks        = [];
  let chunkIndex    = 0;
  let currentSettings = {};

  // ─── Content selectors (priority order) ───────────────────────────────────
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

  // ─── Filtering ────────────────────────────────────────────────────────────
  const SKIP_TAGS = new Set([
    'SCRIPT','STYLE','NOSCRIPT','IFRAME','CANVAS','SVG','IMG',
    'INPUT','TEXTAREA','SELECT','BUTTON','NAV','FOOTER','HEADER','ASIDE','FORM',
  ]);
  const SKIP_ROLES = new Set([
    'navigation','banner','complementary','contentinfo','search','form',
    'dialog','alertdialog','toolbar','menubar','menu','menuitem','tab','tablist',
  ]);
  const SKIP_PATTERNS = [
    'nav','navbar','navigation','sidebar','side-bar','widget',
    'header','footer','site-footer','page-footer','breadcrumb','crumb',
    'menu','dropdown','advertisement','advert',' ads ','banner',
    'cookie','consent','popup','modal','overlay','share','social','follow',
    'related','recommended','trending','comment','comments','discussion',
    'toc','table-of-contents','search','searchbar','toolbar','topbar',
    'skip-link','skipnav',
  ];

  function isNonContent(el, root) {
    let cur = el;
    while (cur && cur !== root) {
      if (SKIP_TAGS.has(cur.tagName)) return true;
      const role = (cur.getAttribute?.('role') || '').toLowerCase();
      if (role && SKIP_ROLES.has(role)) return true;
      if (cur.getAttribute?.('aria-hidden') === 'true') return true;
      const token = (
        (typeof cur.className === 'string' ? cur.className : '') + ' ' + (cur.id || '')
      ).toLowerCase();
      if (SKIP_PATTERNS.some(p => token.includes(p))) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function collectTextNodes(root) {
    const nodes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        const style = window.getComputedStyle(parent);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')
          return NodeFilter.FILTER_REJECT;
        if (isNonContent(parent, root)) return NodeFilter.FILTER_REJECT;
        if (node.textContent.trim().length === 0) return NodeFilter.FILTER_SKIP;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let node;
    while ((node = walker.nextNode())) nodes.push(node);
    return nodes;
  }

  // ─── Block boundary helpers ───────────────────────────────────────────────
  const BLOCK_PAUSE_TAGS = new Set([
    'P','LI','DT','DD','H1','H2','H3','H4','H5','H6',
    'BLOCKQUOTE','PRE','FIGCAPTION','CAPTION','TR','TD','TH',
  ]);

  function blockAncestor(node) {
    let cur = node.parentElement;
    while (cur) {
      if (BLOCK_PAUSE_TAGS.has(cur.tagName)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  function pauseSuffix(text) {
    const t = text.trimEnd();
    if (!t) return '';
    return /[.!?]$/.test(t) ? ' ' : '. ';
  }

  // ─── DOM word-wrapping ────────────────────────────────────────────────────
  /**
   * Wraps each word in a <span>, records charOffsets and blockStarts.
   * Also injects pause punctuation between blocks in the utterance string
   * without modifying the visible DOM.
   */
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
        blockStarts.push(text.length); // new block starts here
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
          span.className  = 'tts-word-span';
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

  function unwrapWords() {
    for (const span of wordSpans) {
      if (!span.parentNode) continue;
      span.classList.remove('tts-highlight');
      span.parentNode.replaceChild(document.createTextNode(span.textContent), span);
    }
    wordSpans = []; charOffsets = []; currentHighlight = null;
  }

  // ─── TTS engine ───────────────────────────────────────────────────────────
  function makeUtterance(text, globalCharOffset, settings) {
    const utt = new SpeechSynthesisUtterance(text);
    utt.rate  = settings.rate  || 1;
    utt.pitch = settings.pitch || 1;

    if (settings.voiceName) {
      const voices = speechSynthesis.getVoices();
      const match  = voices.find(v => v.name === settings.voiceName);
      if (match) utt.voice = match;
    }

    utt.onboundary = (event) => {
      if (event.name !== 'word') return;
      clearHighlight();
      currentGlobalChar = globalCharOffset + event.charIndex;
      const idx = findSpanIndex(currentGlobalChar);
      if (idx >= 0 && idx < wordSpans.length) {
        currentHighlight = wordSpans[idx];
        currentHighlight.classList.add('tts-highlight');
        currentHighlight.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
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

  // ─── Seek to a global char position ───────────────────────────────────────
  function seekToChar(globalPos) {
    speechSynthesis.cancel();
    currentGlobalChar = globalPos;
    chunks     = splitIntoChunks(fullText.slice(globalPos), globalPos);
    chunkIndex = 0;
    isSpeaking = true;
    isPaused   = false;
    speakChunk(0);
  }

  // ─── Skip backward / forward by one block (paragraph / bullet point) ──────
  function seekBlock(direction) {
    if (!isSpeaking && !isPaused) return;

    // Find which block we are currently reading
    let curBlockIdx = 0;
    for (let i = blockStarts.length - 1; i >= 0; i--) {
      if (blockStarts[i] <= currentGlobalChar) { curBlockIdx = i; break; }
    }

    let targetIdx;
    if (direction === 'next') {
      // Already on the last block — finish cleanly instead of replaying it
      if (curBlockIdx >= blockStarts.length - 1) {
        stopSpeaking();
        return;
      }
      targetIdx = curBlockIdx + 1;
    } else {
      // If we're well into the current block, replay it; otherwise go to previous
      const charsIntoBlock = currentGlobalChar - blockStarts[curBlockIdx];
      targetIdx = (charsIntoBlock > 30 || curBlockIdx === 0)
        ? curBlockIdx
        : curBlockIdx - 1;
    }

    seekToChar(blockStarts[targetIdx]);
  }

  // ─── Public controls ──────────────────────────────────────────────────────
  function startSpeaking(settings) {
    stopSpeaking();
    currentSettings   = settings;
    currentGlobalChar = 0;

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
    clearHighlight();
    if (wordSpans.length > 0) unwrapWords();
    chunks = []; chunkIndex = 0; isSpeaking = false; isPaused = false;
    fullText = ''; blockStarts = []; currentGlobalChar = 0;
  }

  // ─── Message listener ─────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    switch (message.action) {
      case 'play':    startSpeaking(message.settings || {}); sendResponse({ status: 'playing' }); break;
      case 'pause':   pauseSpeaking();   sendResponse({ status: 'paused' });  break;
      case 'resume':  resumeSpeaking();  sendResponse({ status: 'playing' }); break;
      case 'stop':    stopSpeaking();    sendResponse({ status: 'stopped' }); break;
      case 'prevBlock': seekBlock('prev'); sendResponse({ status: 'playing' }); break;
      case 'nextBlock': seekBlock('next'); sendResponse({ status: isSpeaking ? 'playing' : 'stopped' }); break;
      case 'getState': sendResponse({ isSpeaking, isPaused }); break;
      default: sendResponse({ error: 'unknown action' });
    }
    return true;
  });
})();
