(() => {
  // ─── Elements ──────────────────────────────────────────────────────────────
  const btnPlayPause   = document.getElementById('btn-playpause');
  const btnStop        = document.getElementById('btn-stop');
  const btnPrev        = document.getElementById('btn-prev');
  const btnNext        = document.getElementById('btn-next');
  const playpauseIcon  = document.getElementById('playpause-icon');
  const playpauseLabel = document.getElementById('playpause-label');
  const statusBadge    = document.getElementById('status-badge');
  const statusText     = document.getElementById('status-text');
  const voiceSel       = document.getElementById('voice-select');
  const rateRange      = document.getElementById('rate-range');
  const pitchRange     = document.getElementById('pitch-range');
  const rateVal        = document.getElementById('rate-val');
  const pitchVal       = document.getElementById('pitch-val');

  // ─── State ─────────────────────────────────────────────────────────────────
  let uiState      = 'idle';
  let lastSettings = null;
  let activeTabId  = null;   // cached after first successful injection

  // ─── Voice population ──────────────────────────────────────────────────────
  // Debounced: onvoiceschanged can fire several times in rapid succession.
  let voiceTimer = null;
  function populateVoices() {
    clearTimeout(voiceTimer);
    voiceTimer = setTimeout(() => {
      const voices = speechSynthesis.getVoices();
      if (!voices.length) return;
      const saved = localStorage.getItem('tts-voice') || '';
      voiceSel.innerHTML = '<option value="">System Default</option>';
      for (const v of voices) {
        const opt = document.createElement('option');
        opt.value       = v.name;
        opt.textContent = `${v.name} (${v.lang})`;
        if (v.name === saved) opt.selected = true;
        voiceSel.appendChild(opt);
      }
    }, 50);
  }

  speechSynthesis.onvoiceschanged = populateVoices;
  populateVoices();

  // ─── Persist settings ──────────────────────────────────────────────────────
  rateRange.addEventListener('input', () => {
    rateVal.textContent = parseFloat(rateRange.value).toFixed(1) + '×';
    localStorage.setItem('tts-rate', rateRange.value);
  });

  pitchRange.addEventListener('input', () => {
    pitchVal.textContent = parseFloat(pitchRange.value).toFixed(1);
    localStorage.setItem('tts-pitch', pitchRange.value);
  });

  voiceSel.addEventListener('change', () => {
    localStorage.setItem('tts-voice', voiceSel.value);
  });

  (function restoreSettings() {
    const r = localStorage.getItem('tts-rate');
    const p = localStorage.getItem('tts-pitch');
    if (r) { rateRange.value  = r; rateVal.textContent  = parseFloat(r).toFixed(1) + '×'; }
    if (p) { pitchRange.value = p; pitchVal.textContent = parseFloat(p).toFixed(1); }
  })();

  // ─── UI state ──────────────────────────────────────────────────────────────
  function setUIState(state) {
    uiState = state;
    const isPlaying = state === 'playing';
    const isPaused  = state === 'paused';
    const active    = state !== 'idle';

    statusBadge.className      = 'status-badge' + (active ? ' ' + state : '');
    statusText.textContent     = isPlaying ? 'Speaking…' : isPaused ? 'Paused' : 'Ready';

    btnPlayPause.classList.toggle('is-playing', isPlaying);
    playpauseIcon.textContent  = isPlaying ? '⏸' : '▶';
    playpauseLabel.textContent = isPlaying ? 'Pause' : isPaused ? 'Resume' : 'Play';
    btnPlayPause.title         = isPlaying ? 'Pause' : isPaused ? 'Resume' : 'Play';
    btnPlayPause.disabled      = false;

    btnStop.disabled = !active;
    btnPrev.disabled = !active;
    btnNext.disabled = !active;
  }

  // ─── Communicate with content script ──────────────────────────────────────
  // Inject content.js only once per tab; subsequent calls skip re-injection.
  function sendToContent(message) {
    return new Promise((resolve, reject) => {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (!tabs?.length) { reject(new Error('No active tab')); return; }
        const tabId = tabs[0].id;

        const dispatch = () => {
          chrome.tabs.sendMessage(tabId, message, (response) => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
            } else {
              activeTabId = tabId;
              resolve(response);
            }
          });
        };

        // Skip re-injection if we already know the script is live in this tab
        if (activeTabId === tabId) {
          dispatch();
          return;
        }

        chrome.scripting.executeScript(
          { target: { tabId }, files: ['content.js'] },
          () => {
            chrome.runtime.lastError; // suppress duplicate-injection error
            dispatch();
          }
        );
      });
    });
  }

  function getSettings() {
    return {
      voiceName: voiceSel.value,
      rate:  parseFloat(rateRange.value),
      pitch: parseFloat(pitchRange.value),
    };
  }

  // ─── Button handlers ───────────────────────────────────────────────────────
  btnPlayPause.addEventListener('click', async () => {
    if (uiState === 'idle') {
      lastSettings = getSettings();
      try {
        await sendToContent({ action: 'play', settings: lastSettings });
        setUIState('playing');
      } catch (e) { console.error('TTS play:', e); }
    } else if (uiState === 'playing') {
      try {
        await sendToContent({ action: 'pause' });
        setUIState('paused');
      } catch (e) { console.error('TTS pause:', e); }
    } else {
      try {
        await sendToContent({ action: 'resume' });
        setUIState('playing');
      } catch (e) { console.error('TTS resume:', e); }
    }
  });

  btnStop.addEventListener('click', async () => {
    try { await sendToContent({ action: 'stop' }); } catch (e) { console.error('TTS stop:', e); }
    setUIState('idle');
  });

  btnPrev.addEventListener('click', async () => {
    try {
      await sendToContent({ action: 'prevBlock' });
      setUIState('playing');
    } catch (e) { console.error('TTS prev:', e); }
  });

  btnNext.addEventListener('click', async () => {
    try {
      const resp = await sendToContent({ action: 'nextBlock' });
      setUIState(resp?.status === 'stopped' ? 'idle' : 'playing');
    } catch (e) { console.error('TTS next:', e); }
  });

  // ─── Sync state on popup open ──────────────────────────────────────────────
  (async () => {
    try {
      const resp = await sendToContent({ action: 'getState' });
      if (resp?.isSpeaking && !resp.isPaused) setUIState('playing');
      else if (resp?.isSpeaking)              setUIState('paused');
      else                                    setUIState('idle');
    } catch { setUIState('idle'); }
  })();
})();
