(() => {
  'use strict';

  const RATES = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0];
  const STORAGE_KEY = 'yomiage:v1';
  const MAX_CHUNK = 500;

  const $ = (id) => document.getElementById(id);
  const els = {
    text: $('text'),
    charCount: $('charCount'),
    clearBtn: $('clearBtn'),
    loadBtn: $('loadBtn'),
    toggleInput: $('toggleInput'),
    inputSection: $('inputSection'),
    reader: $('reader'),
    seek: $('seek'),
    posLabel: $('posLabel'),
    rateBtn: $('rateBtn'),
    prevBtn: $('prevBtn'),
    playBtn: $('playBtn'),
    nextBtn: $('nextBtn'),
    stopBtn: $('stopBtn'),
  };

  const state = {
    chunks: [],
    index: 0,
    rate: 1.0,
    playing: false,
    voice: null,
    seekDragging: false,
  };

  // -------- Markdown stripping & sentence chunking --------

  function stripMarkdown(src) {
    let s = src;
    s = s.replace(/```[\s\S]*?```/g, ' '); // fenced code
    s = s.replace(/~~~[\s\S]*?~~~/g, ' ');
    s = s.replace(/`([^`]*)`/g, '$1'); // inline code
    s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' '); // images
    s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1'); // links → text
    s = s.replace(/<[^>]+>/g, ' '); // html tags
    s = s.replace(/^\s{0,3}#{1,6}\s+/gm, ''); // headings
    s = s.replace(/^\s*>\s?/gm, ''); // blockquote
    s = s.replace(/^\s*[-*+]\s+/gm, ''); // bullet list
    s = s.replace(/^\s*\d+\.\s+/gm, ''); // ordered list
    s = s.replace(/^\s*[-*_]{3,}\s*$/gm, ''); // hr
    s = s.replace(/\*\*([^*]+)\*\*/g, '$1');
    s = s.replace(/__([^_]+)__/g, '$1');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2');
    s = s.replace(/(^|[^_])_([^_\n]+)_/g, '$1$2');
    s = s.replace(/~~([^~]+)~~/g, '$1');
    s = s.replace(/\u00A0/g, ' ');
    return s;
  }

  function splitSentences(text) {
    const out = [];
    // 段落単位で割って、その中をさらに句点系で分割
    const paragraphs = text.split(/\n{2,}/);
    for (const p of paragraphs) {
      const lines = p.split(/\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        // 句点ごとに区切り、句点を残す
        const parts = trimmed.match(/[^。！？!?]+[。！？!?]?/g) || [trimmed];
        for (let part of parts) {
          part = part.trim();
          if (!part) continue;
          // 長すぎる文はさらに読点で割る
          while (part.length > MAX_CHUNK) {
            let cut = part.lastIndexOf('、', MAX_CHUNK);
            if (cut < MAX_CHUNK * 0.5) cut = MAX_CHUNK;
            out.push(part.slice(0, cut).trim());
            part = part.slice(cut).trim();
          }
          if (part) out.push(part);
        }
      }
    }
    return out;
  }

  function parseToChunks(raw) {
    const cleaned = stripMarkdown(raw || '');
    return splitSentences(cleaned);
  }

  // -------- Voice selection --------

  function pickJaVoice() {
    const voices = speechSynthesis.getVoices();
    if (!voices || !voices.length) return null;
    const ja = voices.filter((v) => /^ja(-|_|$)/i.test(v.lang));
    if (ja.length === 0) return null;
    // iOS の優先順位: Kyoko (Enhanced) > Otoya > その他
    const preferred = ['Kyoko', 'Otoya', 'Hattori', 'O-ren'];
    for (const name of preferred) {
      const hit = ja.find((v) => v.name.includes(name));
      if (hit) return hit;
    }
    return ja[0];
  }

  function ensureVoice() {
    if (state.voice) return Promise.resolve(state.voice);
    return new Promise((resolve) => {
      const tryPick = () => {
        const v = pickJaVoice();
        if (v) {
          state.voice = v;
          resolve(v);
          return true;
        }
        return false;
      };
      if (tryPick()) return;
      const onChange = () => {
        if (tryPick()) {
          speechSynthesis.removeEventListener('voiceschanged', onChange);
        }
      };
      speechSynthesis.addEventListener('voiceschanged', onChange);
      // フォールバック: 1秒後に強制 resolve（voice は null のままでも喋らせる）
      setTimeout(() => {
        speechSynthesis.removeEventListener('voiceschanged', onChange);
        resolve(state.voice);
      }, 1000);
    });
  }

  // -------- Reader rendering --------

  function renderReader() {
    els.reader.innerHTML = '';
    const frag = document.createDocumentFragment();
    state.chunks.forEach((c, i) => {
      const span = document.createElement('span');
      span.className = 'sent';
      span.dataset.i = String(i);
      span.textContent = c;
      frag.appendChild(span);
      frag.appendChild(document.createTextNode(' '));
    });
    els.reader.appendChild(frag);
    els.seek.max = String(Math.max(0, state.chunks.length - 1));
    updatePosUI();
  }

  function highlightCurrent() {
    const prev = els.reader.querySelector('.sent.active');
    if (prev) prev.classList.remove('active');
    const cur = els.reader.querySelector(`.sent[data-i="${state.index}"]`);
    if (cur) {
      cur.classList.add('active');
      cur.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  function updatePosUI() {
    const total = state.chunks.length;
    els.posLabel.textContent = `${total ? state.index + 1 : 0} / ${total}`;
    if (!state.seekDragging) els.seek.value = String(state.index);
  }

  function setPlayingUI(playing) {
    state.playing = playing;
    els.playBtn.textContent = playing ? '❚❚' : '▶';
    els.playBtn.setAttribute('aria-label', playing ? '一時停止' : '再生');
  }

  // -------- TTS control --------

  function speakCurrent() {
    if (state.index >= state.chunks.length) {
      setPlayingUI(false);
      return;
    }
    const u = new SpeechSynthesisUtterance(state.chunks[state.index]);
    u.lang = 'ja-JP';
    if (state.voice) u.voice = state.voice;
    u.rate = state.rate;
    u.pitch = 1.0;
    u.onend = () => {
      // cancel() による中断時は次へ進めない（playing が false）
      if (!state.playing) return;
      state.index += 1;
      saveState();
      updatePosUI();
      highlightCurrent();
      if (state.index < state.chunks.length) {
        speakCurrent();
      } else {
        setPlayingUI(false);
      }
    };
    u.onerror = (e) => {
      // canceled は中断、それ以外は次へ
      if (e.error === 'canceled' || e.error === 'interrupted') return;
      console.warn('TTS error', e);
      if (!state.playing) return;
      state.index += 1;
      if (state.index < state.chunks.length) speakCurrent();
      else setPlayingUI(false);
    };
    speechSynthesis.speak(u);
  }

  async function play() {
    if (!state.chunks.length) {
      // テキスト未読み込みなら自動で読み込んでから再生
      loadFromTextarea();
      if (!state.chunks.length) return;
    }
    await ensureVoice();
    if (state.index >= state.chunks.length) state.index = 0;
    setPlayingUI(true);
    highlightCurrent();
    updatePosUI();
    speechSynthesis.cancel();
    speakCurrent();
  }

  function pause() {
    setPlayingUI(false);
    speechSynthesis.cancel();
  }

  function togglePlay() {
    if (state.playing) pause();
    else play();
  }

  function stop() {
    setPlayingUI(false);
    speechSynthesis.cancel();
    state.index = 0;
    updatePosUI();
    highlightCurrent();
    saveState();
  }

  function jumpTo(i) {
    if (!state.chunks.length) return;
    state.index = Math.max(0, Math.min(state.chunks.length - 1, i));
    updatePosUI();
    highlightCurrent();
    saveState();
    if (state.playing) {
      speechSynthesis.cancel();
      // cancel直後の speak が無視される端末対策
      setTimeout(() => {
        if (state.playing) speakCurrent();
      }, 50);
    }
  }

  // -------- Text loading --------

  function loadFromTextarea() {
    const raw = els.text.value;
    state.chunks = parseToChunks(raw);
    state.index = 0;
    renderReader();
    saveState();
  }

  function setRate(r) {
    state.rate = r;
    els.rateBtn.textContent = `${r.toFixed(2).replace(/\.?0+$/, '')}x`;
    saveState();
    if (state.playing) {
      // 現在の文を新しいレートで読み直し
      speechSynthesis.cancel();
      setTimeout(() => {
        if (state.playing) speakCurrent();
      }, 50);
    }
  }

  function cycleRate() {
    const idx = RATES.indexOf(state.rate);
    const next = RATES[(idx + 1) % RATES.length];
    setRate(next);
  }

  // -------- Persistence --------

  function saveState() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({
          text: els.text.value,
          index: state.index,
          rate: state.rate,
        })
      );
    } catch (_) {}
  }

  function restoreState() {
    try {
      const s = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (!s) return;
      if (typeof s.text === 'string') {
        els.text.value = s.text;
        updateCharCount();
      }
      if (typeof s.rate === 'number' && RATES.includes(s.rate)) {
        setRate(s.rate);
      }
      if (els.text.value.trim()) {
        loadFromTextarea();
        if (typeof s.index === 'number') {
          state.index = Math.max(0, Math.min(state.chunks.length - 1, s.index));
          updatePosUI();
          highlightCurrent();
        }
      }
    } catch (_) {}
  }

  function updateCharCount() {
    const n = els.text.value.length;
    els.charCount.textContent = `${n.toLocaleString()} 字`;
  }

  // -------- Wire up --------

  function init() {
    // events
    els.text.addEventListener('input', () => {
      updateCharCount();
      saveState();
    });
    els.clearBtn.addEventListener('click', () => {
      els.text.value = '';
      updateCharCount();
      stop();
      state.chunks = [];
      renderReader();
      saveState();
    });
    els.loadBtn.addEventListener('click', () => {
      stop();
      loadFromTextarea();
    });
    els.toggleInput.addEventListener('click', () => {
      const hidden = els.inputSection.classList.toggle('collapsed');
      els.toggleInput.textContent = hidden ? '入力を表示' : '入力を隠す';
      els.toggleInput.setAttribute('aria-expanded', String(!hidden));
    });
    els.playBtn.addEventListener('click', togglePlay);
    els.stopBtn.addEventListener('click', stop);
    els.prevBtn.addEventListener('click', () => jumpTo(state.index - 1));
    els.nextBtn.addEventListener('click', () => jumpTo(state.index + 1));
    els.rateBtn.addEventListener('click', cycleRate);

    // seek bar
    els.seek.addEventListener('pointerdown', () => { state.seekDragging = true; });
    els.seek.addEventListener('input', () => {
      const i = parseInt(els.seek.value, 10) || 0;
      els.posLabel.textContent = `${i + 1} / ${state.chunks.length}`;
    });
    els.seek.addEventListener('change', () => {
      state.seekDragging = false;
      jumpTo(parseInt(els.seek.value, 10) || 0);
    });
    els.seek.addEventListener('pointerup', () => { state.seekDragging = false; });
    els.seek.addEventListener('pointercancel', () => { state.seekDragging = false; });

    // reader: 文タップでジャンプ
    els.reader.addEventListener('click', (e) => {
      const t = e.target;
      if (t && t.classList && t.classList.contains('sent')) {
        const i = parseInt(t.dataset.i, 10);
        if (!Number.isNaN(i)) jumpTo(i);
      }
    });

    // 初期化
    updateCharCount();
    setRate(1.0);
    restoreState();

    // voice 早期取得（iOS は遅延ロードあり）
    ensureVoice();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
