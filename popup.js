(() => {
  // ─── Elements ──────────────────────────────────────────────────────────────
  const btnPlayPause    = document.getElementById('btn-playpause');
  const btnStop         = document.getElementById('btn-stop');
  const btnPrev         = document.getElementById('btn-prev');
  const btnNext         = document.getElementById('btn-next');
  const playpauseIcon   = document.getElementById('playpause-icon');
  const playpauseLabel  = document.getElementById('playpause-label');
  const statusBadge     = document.getElementById('status-badge');
  const statusText      = document.getElementById('status-text');
  const voiceSel        = document.getElementById('voice-select');
  const rateRange       = document.getElementById('rate-range');
  const pitchRange      = document.getElementById('pitch-range');
  const rateVal         = document.getElementById('rate-val');
  const pitchVal        = document.getElementById('pitch-val');

  // ─── State ─────────────────────────────────────────────────────────────────
  // 'idle' | 'playing' | 'paused'
  let uiState = 'idle';
  let lastSettings = null;

  // ─── Voice population ──────────────────────────────────────────────────────
  function populateVoices() {
    const voices = speechSynthesis.getVoices();
    if (voices.length === 0) return;

    const saved = localStorage.getItem('tts-voice') || '';
    voiceSel.innerHTML = '<option value="">System Default</option>';

    voices.forEach(voice => {
      const opt = document.createElement('option');
      opt.value = voice.name;
      opt.textContent = `${voice.name} (${voice.lang})`;
      if (voice.name === saved) opt.selected = true;
      voiceSel.appendChild(opt);
    });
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
    const savedRate  = localStorage.getItem('tts-rate');
    const savedPitch = localStorage.getItem('tts-pitch');
    if (savedRate)  { rateRange.value  = savedRate;  rateVal.textContent  = parseFloat(savedRate).toFixed(1)  + '×'; }
    if (savedPitch) { pitchRange.value = savedPitch; pitchVal.textContent = parseFloat(savedPitch).toFixed(1); }
  })();

  // ─── UI state ──────────────────────────────────────────────────────────────
  function setUIState(state) {
    uiState = state;

    // Status badge
    statusBadge.className = 'status-badge ' + (state === 'idle' ? '' : state);
    statusText.textContent = state === 'idle' ? 'Ready'
                           : state === 'playing' ? 'Speaking…'
                           : 'Paused';

    // Play/Pause toggle
    const isPlaying = state === 'playing';
    const isPaused  = state === 'paused';

    btnPlayPause.classList.toggle('is-playing', isPlaying);
    playpauseIcon.textContent  = isPlaying ? '⏸' : '▶';
    playpauseLabel.textContent = isPlaying ? 'Pause' : isPaused ? 'Resume' : 'Play';
    btnPlayPause.title         = isPlaying ? 'Pause' : isPaused ? 'Resume' : 'Play';
    btnPlayPause.disabled      = false;

    // Navigation / stop buttons active only when something is happening
    const active = state !== 'idle';
    btnStop.disabled = !active;
    btnPrev.disabled = !active;
    btnNext.disabled = !active;
  }

  // ─── Communicate with content script ──────────────────────────────────────
  function sendToContent(message) {
    return new Promise((resolve, reject) => {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (!tabs || !tabs.length) { reject(new Error('No active tab')); return; }
        const tabId = tabs[0].id;

        chrome.scripting.executeScript(
          { target: { tabId }, files: ['content.js'] },
          () => {
            chrome.runtime.lastError; // suppress "already injected" error
            chrome.tabs.sendMessage(tabId, message, (response) => {
              if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
              } else {
                resolve(response);
              }
            });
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

  // Single Play/Pause toggle
  btnPlayPause.addEventListener('click', async () => {
    if (uiState === 'idle') {
      lastSettings = getSettings();
      try {
        await sendToContent({ action: 'play', settings: lastSettings });
        setUIState('playing');
      } catch (e) {
        console.error('TTS play error:', e);
      }
    } else if (uiState === 'playing') {
      try {
        await sendToContent({ action: 'pause' });
        setUIState('paused');
      } catch (e) {
        console.error('TTS pause error:', e);
      }
    } else if (uiState === 'paused') {
      try {
        await sendToContent({ action: 'resume' });
        setUIState('playing');
      } catch (e) {
        console.error('TTS resume error:', e);
      }
    }
  });

  // Stop
  btnStop.addEventListener('click', async () => {
    try {
      await sendToContent({ action: 'stop' });
    } catch (e) {
      console.error('TTS stop error:', e);
    } finally {
      setUIState('idle');
    }
  });

  // Previous block
  btnPrev.addEventListener('click', async () => {
    try {
      await sendToContent({ action: 'prevBlock' });
      setUIState('playing');
    } catch (e) {
      console.error('TTS prev error:', e);
    }
  });

  // Next block
  btnNext.addEventListener('click', async () => {
    try {
      const resp = await sendToContent({ action: 'nextBlock' });
      setUIState(resp?.status === 'stopped' ? 'idle' : 'playing');
    } catch (e) {
      console.error('TTS next error:', e);
    }
  });

  // ─── Sync on popup open ────────────────────────────────────────────────────
  (async function syncState() {
    try {
      const resp = await sendToContent({ action: 'getState' });
      if (resp) {
        if (resp.isSpeaking && !resp.isPaused) setUIState('playing');
        else if (resp.isSpeaking && resp.isPaused) setUIState('paused');
        else setUIState('idle');
      }
    } catch {
      setUIState('idle');
    }
  })();
})();
