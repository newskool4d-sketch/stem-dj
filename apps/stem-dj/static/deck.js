// Deck — 덱 하나의 오디오 그래프·재생 상태·플래터/파형 뷰
import { $, log, fmtTime, playbackSupportHint, setBpmCache } from "./util.js";
import { estimateBpm, makePeaks, sliceFrames } from "./analysis.js";
import {
  computeStemGains, loopWrapPosition, computeLoopBounds, clampSeek, leavesLoop, filterSettings, driftedIndexes,
} from "./deck-logic.js";
import { applyAudioParamTarget, audioParamTarget, percentToUnitTarget } from "./audio-params.js";
import {
  loopAwareSeekTarget,
  scratchGrainMetadata,
  scratchSliceMetadata,
} from "./platter-logic.js";
import { formatStemJobStatus, stemReadinessLabel, stemActionLabel } from "./ui-state.js";
import { audioCtx, masterGain, ensureAudio } from "./audio-engine.js";
import { createImpulse, FlangerNode, PhaserNode } from "./fx.js";
import { drawWaveCanvas } from "./waveform.js";
import { refreshLibrary } from "./library.js";

export const STEMS = ["vocals", "drums", "bass", "other"];
const STEM_LABELS = { vocals: "Vocal", drums: "Drums", bass: "Bass", other: "Other" };

const STEM_POLL_INTERVAL_MS = 2500;
const STEM_POLL_MAX_FAILURES = 5;
const MAX_ANALYZE_SECONDS = 15 * 60;

let bitcrusherModuleLoaded = false;

export class Deck {
  constructor(id, { onGraphReady } = {}) {
    this.id = id;
    this.onGraphReady = onGraphReady;
    this.track = null;
    this.mode = "mix";
    this.elements = {};
    this.sources = {};
    this.stemGains = {};
    this.cues = [null, null, null, null];
    this.mainCue = null;
    this.stemState = {
      volumes: Object.fromEntries(STEMS.map((name) => [name, 1])),
      mutes: {},
      solos: {},
    };
    this.vinylMode = false;
    this.zoomPeaks = [];
    this.loopBeats = 0;
    this.loopStart = 0;
    this.loopEnd = 0;
    this.bpm = null;
    this.wavePeaks = [];
    this.zoomWindow = 24;
    this.rotation = 0;
    this.dragging = false;
    this.wasPlaying = false;
    this.audioBuffer = null;
    this.lastScratchAt = 0;
    this.lastWaveDrawAt = 0;
    this.lastPlatterDrawAt = 0;
    this.stemJobRunning = false;
    this.stemPollTimer = null;
    this.stemPollGen = 0;
    this.loadGen = 0;
    this.buildStemControls();
    this.bindControls();
    this.drawPlatter();
    this.drawWave();
    this.drawZoomWave();
  }

  // 분리 진행 여부에 따라 버튼 문구를 바꾼다(진행 중에 누르면 취소).
  get stemJobRunning() {
    return this._stemJobRunning;
  }

  set stemJobRunning(running) {
    this._stemJobRunning = running;
    if (!running) this.stemJobId = null;
    this.updateStemUi();
  }

  updateStemUi() {
    const button = $(`stem${this.id}`);
    if (button) {
      button.textContent = stemActionLabel({ running: this._stemJobRunning, mode: this.mode });
      button.classList.toggle("active", !this._stemJobRunning && this.mode === "stems");
    }
    const wrap = $(`stems${this.id}`);
    if (!wrap) return;
    const stemsActive = this.mode === "stems";
    wrap.dataset.mode = this.mode;
    wrap.querySelectorAll("input, button").forEach((ctrl) => {
      ctrl.disabled = !stemsActive;
    });
    wrap.querySelectorAll("[data-stem-mute]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(Boolean(this.stemState.mutes[btn.dataset.stemMute])));
    });
    wrap.querySelectorAll("[data-stem-solo]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(Boolean(this.stemState.solos[btn.dataset.stemSolo])));
    });
  }

  async initGraph() {
    await ensureAudio();
    if (this.deckInput) return;
    this.deckInput = audioCtx.createGain();
    this.low = audioCtx.createBiquadFilter();
    this.low.type = "lowshelf";
    this.low.frequency.value = 180;
    this.mid = audioCtx.createBiquadFilter();
    this.mid.type = "peaking";
    this.mid.frequency.value = 1000;
    this.mid.Q.value = 1;
    this.high = audioCtx.createBiquadFilter();
    this.high.type = "highshelf";
    this.high.frequency.value = 4200;
    this.filter = audioCtx.createBiquadFilter();
    this.filter.type = "allpass";
    this.filter.frequency.value = 1200;
    this.delay = audioCtx.createDelay(1.2);
    this.delay.delayTime.value = 0.28;
    this.feedback = audioCtx.createGain();
    this.feedback.gain.value = 0.28;
    this.echoWet = audioCtx.createGain();
    this.echoWet.gain.value = 0;
    this.reverb = audioCtx.createConvolver();
    this.reverb.buffer = createImpulse(audioCtx);
    this.reverbWet = audioCtx.createGain();
    this.reverbWet.gain.value = 0;
    this.deckGain = audioCtx.createGain();
    this.chanGain = audioCtx.createGain();
    this.chanGain.gain.value = 1;

    this.deckInput.connect(this.low);
    this.low.connect(this.mid);
    this.mid.connect(this.high);
    this.high.connect(this.filter);
    this.filter.connect(this.delay);
    this.delay.connect(this.feedback);
    this.feedback.connect(this.delay);
    this.delay.connect(this.echoWet);
    this.echoWet.connect(this.chanGain);  // 채널 볼륨을 내리면 에코·리버브도 함께 줄어든다
    this.filter.connect(this.reverb);
    this.reverb.connect(this.reverbWet);
    this.reverbWet.connect(this.chanGain);
    // 새 FX 체인: filter → flanger → phaser → bitcrusher → deckGain
    this.flanger = new FlangerNode(audioCtx);
    this.phaser = new PhaserNode(audioCtx);
    this.bitcrusherReady = false;
    try {
      if (!bitcrusherModuleLoaded) {
        await audioCtx.audioWorklet.addModule("/bitcrusher-processor.js");
        bitcrusherModuleLoaded = true;
      }
      this.bitcrusher = new AudioWorkletNode(audioCtx, "bitcrusher");
      this.bitcrusherReady = true;
    } catch {
      this.bitcrusher = audioCtx.createGain();
    }
    this.filter.connect(this.flanger.input);
    this.flanger.output.connect(this.phaser.input);
    this.phaser.output.connect(this.bitcrusher);
    this.bitcrusher.connect(this.chanGain);
    this.chanGain.connect(this.deckGain);
    this.deckGain.connect(masterGain);
    this.onGraphReady?.();
  }

  bindControls() {
    $(`play${this.id}`).addEventListener("click", () => this.togglePlay());
    $(`cue${this.id}`).addEventListener("click", () => {
      if (this.isPlaying()) {
        this.mainCue = this.currentTime();
        this.pause();
        $(`cue${this.id}`).classList.add("active");
      } else {
        this.seekByUser(this.mainCue ?? 0);
      }
    });
    $(`stem${this.id}`).addEventListener("click", () => splitStems(this));
    const now = () => audioCtx?.currentTime ?? 0;
    $(`chanVol${this.id}`)?.addEventListener("input", (e) => {
      applyAudioParamTarget(this.chanGain?.gain, percentToUnitTarget(e.target.value, { now: now() }));
    });
    $(`tempo${this.id}`).addEventListener("input", (e) => {
      const value = Number(e.target.value);
      $(`tempoRead${this.id}`).textContent = `${value.toFixed(1)}%`;
      this.playbackRate = 1 + value / 100;
      this.activeElements().forEach((el) => el.playbackRate = this.playbackRate);
    });
    ["low", "mid", "high"].forEach((name) => {
      const input = $(`${name}${this.id}`);
      const read = $(`${name}Read${this.id}`);
      const updateRead = (v) => { if (read) read.textContent = (v >= 0 ? "+" : "") + v; };
      updateRead(Number(input.value));
      input.addEventListener("input", (e) => {
        const v = Number(e.target.value);
        applyAudioParamTarget(this[name]?.gain, audioParamTarget(v, { min: -24, max: 12, now: now() }));
        updateRead(v);
      });
    });
    $(`filter${this.id}`).addEventListener("input", (e) => {
      if (!this.filter) return;
      const { type, frequency } = filterSettings(Number(e.target.value));
      this.filter.type = type;
      applyAudioParamTarget(this.filter.frequency, audioParamTarget(frequency, { min: 20, max: 20000, now: now() }));
    });
    $(`echo${this.id}`).addEventListener("input", (e) => {
      applyAudioParamTarget(this.echoWet?.gain, percentToUnitTarget(e.target.value, { now: now() }));
    });
    $(`reverb${this.id}`).addEventListener("input", (e) => {
      applyAudioParamTarget(this.reverbWet?.gain, percentToUnitTarget(e.target.value, { now: now() }));
    });
    const vinyl = $(`vinyl${this.id}`);
    if (vinyl) {
      this.vinylMode = vinyl.checked;
      vinyl.addEventListener("change", () => { this.vinylMode = vinyl.checked; });
    }
    this.bindPlatter();
    this.buildCues();
  }

  buildCues() {
    const wrap = $(`cues${this.id}`);
    wrap.innerHTML = "";
    for (let i = 0; i < 4; i++) {
      const btn = document.createElement("button");
      btn.addEventListener("click", (event) => {
        if (event.shiftKey) this.clearHotCue(i);
        else this.hotCue(i);
      });
      wrap.appendChild(btn);
    }
    this.refreshCueButtons();
  }

  refreshCueButtons() {
    const wrap = $(`cues${this.id}`);
    if (!wrap) return;
    wrap.querySelectorAll("button").forEach((btn, i) => {
      if (this.cues[i] != null) {
        btn.textContent = fmtTime(this.cues[i]);
        btn.title = `Hot Cue ${i + 1}: ${fmtTime(this.cues[i])} — Shift+클릭으로 삭제`;
        btn.classList.add("active");
      } else {
        btn.textContent = String(i + 1);
        btn.title = `Hot Cue ${i + 1}: 클릭하여 현재 위치 저장`;
        btn.classList.remove("active");
      }
    });
  }

  hotCue(i) {
    if (this.cues[i] == null) {
      this.cues[i] = this.currentTime();
      log(`Deck ${this.id} Hot Cue ${i + 1} set at ${fmtTime(this.cues[i])}`);
    } else {
      this.seekByUser(this.cues[i]);
    }
    this.refreshCueButtons();
  }

  clearHotCue(i) {
    this.cues[i] = null;
    this.refreshCueButtons();
  }

  triggerHotCue(i) {
    this.hotCue(i);
  }

  buildStemControls() {
    const wrap = $(`stems${this.id}`);
    wrap.innerHTML = "";
    STEMS.forEach((name) => {
      const card = document.createElement("div");
      card.className = "stem-card";
      card.innerHTML = `
        <strong>${STEM_LABELS[name]}</strong>
        <input type="range" min="0" max="100" value="100" data-stem-volume="${name}">
        <div class="stem-actions">
          <button data-stem-mute="${name}">Mute</button>
          <button data-stem-solo="${name}">Solo</button>
        </div>`;
      wrap.appendChild(card);
    });
    wrap.querySelectorAll("[data-stem-volume]").forEach((input) => {
      input.addEventListener("input", () => {
        this.stemState.volumes[input.dataset.stemVolume] = Number(input.value) / 100;
        this.applyStemGains();
      });
    });
    wrap.querySelectorAll("[data-stem-mute]").forEach((btn) => {
      btn.addEventListener("click", () => {
        btn.classList.toggle("active");
        this.stemState.mutes[btn.dataset.stemMute] = btn.classList.contains("active");
        this.updateStemUi();
        this.applyStemGains();
      });
    });
    wrap.querySelectorAll("[data-stem-solo]").forEach((btn) => {
      btn.addEventListener("click", () => {
        btn.classList.toggle("active");
        this.stemState.solos[btn.dataset.stemSolo] = btn.classList.contains("active");
        this.updateStemUi();
        this.applyStemGains();
      });
    });
    this.updateStemUi();
  }

  async loadMix(track) {
    // 로드 세대 토큰: 대기 중 더 최근 로드가 들어오면 이 로드와 그 분석 결과를 버린다.
    const gen = ++this.loadGen;
    await this.initGraph();
    if (gen !== this.loadGen) return;
    cancelStemPoll(this);
    this.stop();
    this.disconnectSources();
    this.track = track;
    this.mode = "mix";
    this.elements = { mix: this.createElement(track.url, track.filename || track.title || "") };
    this.connectElement("mix", this.elements.mix);
    this.updateStemUi();
    this.updateTitle(track.title || track.filename || "Untitled");
    this.audioBuffer = null;
    this.wavePeaks = [];
    this.zoomPeaks = [];
    this.bpm = null;
    $(`bpm${this.id}`).textContent = "BPM --";
    this.clearLoop(true);
    this.cues = [null, null, null, null];
    this.mainCue = null;
    $(`cue${this.id}`).classList.remove("active");
    this.refreshCueButtons();
    const mix = this.elements.mix;
    mix.addEventListener("loadedmetadata", () => {
      $(`duration${this.id}`).textContent = fmtTime(mix.duration);
      if (gen !== this.loadGen) return;
      if (this.loopBeats > 0 && this.loopEnd > mix.duration) {
        const clamped = computeLoopBounds(this.loopStart, this.loopBeats, this.bpm, mix.duration);
        this.loopStart = clamped.loopStart;
        this.loopEnd = clamped.loopEnd;
        this.updateLoopUi();
      }
      // 분석은 곡 전체를 메모리에 풀어 놓으므로(5분에 약 100MB) 아주 긴 파일은 생략한다.
      if (!(mix.duration <= MAX_ANALYZE_SECONDS)) {
        log(`Deck ${this.id}: ${MAX_ANALYZE_SECONDS / 60}분을 넘는 곡은 파형·BPM 분석을 생략합니다.`);
        return;
      }
      this.analyze(track, gen).catch((err) => log(`Deck ${this.id} waveform 분석 실패: ${err.message}`));
    }, { once: true });
    log(`Deck ${this.id} loaded: ${track.title || track.filename}`);
  }

  async loadStems(stems) {
    const trackGen = this.loadGen;
    await this.initGraph();
    if (this.loadGen !== trackGen) return;
    const at = this.currentTime();
    const wasPlaying = this.isPlaying();
    this.stop();
    this.disconnectSources();
    const nextElements = {};
    for (const name of STEMS) {
      nextElements[name] = this.createElement(stems[name], `${name}.wav`);
      this.connectElement(name, nextElements[name]);
    }
    this.mode = "stems";
    this.elements = nextElements;
    this.updateStemUi();
    this.applyStemGains();
    await Promise.all(STEMS.map((name) => applyInitialPosition(nextElements[name], at)));
    if (this.loadGen !== trackGen || this.elements !== nextElements) return;
    if (wasPlaying) await this.play(at);
    log(`Deck ${this.id} stem mode ready`);
  }

  async switchToMix() {
    if (!this.track || this.mode === "mix") return;
    const trackGen = this.loadGen;
    await this.initGraph();
    if (this.loadGen !== trackGen) return;
    const at = this.currentTime();
    const wasPlaying = this.isPlaying();
    this.stop();
    this.disconnectSources();
    const mix = this.createElement(this.track.url, this.track.filename || this.track.title || "");
    this.connectElement("mix", mix);
    this.mode = "mix";
    this.elements = { mix };
    this.updateStemUi();
    await applyInitialPosition(mix, at);
    if (this.loadGen !== trackGen || this.elements.mix !== mix) return;
    if (wasPlaying) await this.play(at);
    log(`Deck ${this.id} original mix ready`);
  }

  createElement(url, filename = "") {
    const el = new Audio(url);
    el.preload = "auto";
    el.playbackRate = this.playbackRate || 1;
    el.addEventListener("error", () => {
      const reason = el.error?.message || "unsupported file";
      log(`Deck ${this.id} 재생 불가: ${filename || "audio file"} | ${reason}. ${playbackSupportHint(filename)}`);
    });
    el.addEventListener("ended", () => {
      if (el !== this.primaryElement()) return;
      if (this.loopEnd > this.loopStart) {
        this.jumpTo(this.loopStart);
        this.play(this.loopStart);
        return;
      }
      $(`play${this.id}`).textContent = "Play";
    });
    return el;
  }

  connectElement(name, el) {
    const source = audioCtx.createMediaElementSource(el);
    const gain = audioCtx.createGain();
    gain.gain.value = 1;
    source.connect(gain);
    gain.connect(this.deckInput);
    this.sources[name] = source;
    this.stemGains[name] = gain;
  }

  disconnectSources() {
    Object.values(this.elements).forEach((el) => {
      // src를 비워야 브라우저가 버퍼와 서버 연결을 바로 놓는다.
      try { el.pause(); el.removeAttribute("src"); el.load(); } catch {}
    });
    Object.values(this.sources).forEach((node) => {
      try { node.disconnect(); } catch {}
    });
    Object.values(this.stemGains).forEach((node) => {
      try { node.disconnect(); } catch {}
    });
    this.sources = {};
    this.stemGains = {};
  }

  activeElements() {
    return Object.values(this.elements);
  }

  primaryElement() {
    return this.elements.mix || this.elements.vocals || this.activeElements()[0] || null;
  }

  async play(startAt = null) {
    if (!this.activeElements().length) {
      log(`Deck ${this.id}에 로드된 곡이 없습니다.`);
      return;
    }
    await ensureAudio();
    if (audioCtx.state === "suspended") await audioCtx.resume();
    const time = startAt !== null ? clampSeek(startAt, this.duration()) : this.currentTime();
    const results = await Promise.all(this.activeElements().map((el) => {
      try { el.currentTime = time; } catch {}
      el.playbackRate = this.playbackRate || 1;
      return el.play().then(() => true).catch((err) => {
        log(`Deck ${this.id} 재생 실패: ${err.message}`);
        return false;
      });
    }));
    if (results.some(Boolean)) $(`play${this.id}`).textContent = "Pause";
  }

  pause() {
    this.activeElements().forEach((el) => el.pause());
    $(`play${this.id}`).textContent = "Play";
  }

  stop() {
    this.pause();
    this.activeElements().forEach((el) => el.currentTime = 0);
  }

  togglePlay() {
    this.isPlaying() ? this.pause() : this.play();
  }

  isPlaying() {
    const el = this.primaryElement();
    return !!el && !el.paused && !el.ended;  // 끝까지 재생되면 paused는 false로 남는다
  }

  currentTime() {
    return this.primaryElement()?.currentTime || 0;
  }

  duration() {
    return this.primaryElement()?.duration || 0;
  }

  jumpTo(time) {
    const safe = clampSeek(time, this.duration());
    this.activeElements().forEach((el) => el.currentTime = safe);
  }

  // 사용자가 직접 이동할 때: 목적지가 루프 밖이면 루프를 푼다(루프 안으로 되감기지 않게).
  seekByUser(time) {
    if (leavesLoop(time, this.loopStart, this.loopEnd)) this.clearLoop();
    this.jumpTo(time);
  }

  updateTitle(title) {
    $(`title${this.id}`).textContent = title;
  }

  applyStemGains() {
    const gains = computeStemGains(STEMS, this.stemState);
    const now = audioCtx?.currentTime ?? 0;
    STEMS.forEach((name) => {
      const gain = this.stemGains[name];
      applyAudioParamTarget(gain?.gain, audioParamTarget(gains[name], { now }));
    });
  }

  async analyze(track, gen) {
    try {
      const response = await fetch(track.url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const buffer = await response.arrayBuffer();
      const audio = await audioCtx.decodeAudioData(buffer);
      if (gen !== this.loadGen) return;  // 분석 중 다른 곡이 로드됨
      this.audioBuffer = audio;
      const samples = audio.getChannelData(0);
      this.wavePeaks = makePeaks(samples, 1200);
      this.zoomPeaks = makePeaks(samples, 6000);
      this.bpm = estimateBpm(samples, audio.sampleRate);
      $(`bpm${this.id}`).textContent = this.bpm ? `BPM ${this.bpm}` : "BPM --";
      if (track.id && this.bpm) setBpmCache(track.id, this.bpm);
      this.drawWave();
      this.drawZoomWave();
    } catch (err) {
      if (gen !== this.loadGen) return;
      this.wavePeaks = [];
      this.zoomPeaks = [];
      this.bpm = null;
      this.drawWave();
      this.drawZoomWave();
      log(`Waveform 분석 실패: ${err.message}`);
    }
  }

  setLoop(beats) {
    this.loopBeats = Number(beats);
    if (!this.loopBeats) {
      this.clearLoop();
      return;
    }
    const { loopStart, loopEnd } = computeLoopBounds(
      this.currentTime(),
      this.loopBeats,
      this.bpm,
      this.duration(),
    );
    if (!loopEnd) {
      this.clearLoop();
      return;
    }
    this.loopStart = loopStart;
    this.loopEnd = loopEnd;
    this.updateLoopUi();
    this.drawWave();
    this.drawZoomWave();
    log(`Deck ${this.id} loop ${this.loopBeats} beat: ${fmtTime(this.loopStart)} - ${fmtTime(this.loopEnd)}${this.bpm ? "" : " (BPM 120 기준)"}`);
  }

  clearLoop(silent = false) {
    this.loopBeats = 0;
    this.loopStart = 0;
    this.loopEnd = 0;
    this.updateLoopUi();
    this.drawWave();
    this.drawZoomWave();
    if (!silent) log(`Deck ${this.id} loop off`);
  }

  updateLoopUi() {
    const readout = $(`loopRead${this.id}`);
    if (readout) {
      readout.textContent = this.loopEnd
        ? `${this.loopBeats} beat | ${fmtTime(this.loopStart)} - ${fmtTime(this.loopEnd)}${this.bpm ? "" : " | 120 BPM"}`
        : "Loop off";
    }
    document.querySelectorAll(`[data-deck="${this.id}"][data-loop]`).forEach((btn) => {
      btn.classList.toggle("active", this.loopBeats > 0 && Number(btn.dataset.loop) === this.loopBeats);
    });
  }

  // 루프 끝을 넘으면 되감는다. 백그라운드 탭에서도 돌도록 rAF가 아닌 타이머(app.js)에서 호출한다.
  checkLoop() {
    const el = this.primaryElement();
    if (!el) return;
    const wrapped = loopWrapPosition(el.currentTime, this.loopStart, this.loopEnd);
    if (wrapped !== null) this.jumpTo(wrapped);
  }

  // stem 4개는 각자 재생되므로 조금씩 어긋날 수 있다. 기준(첫 stem)에서 벗어난 것만 다시 맞춘다.
  resyncStems() {
    if (this.mode !== "stems" || !this.isPlaying() || this.dragging) return;
    const els = this.activeElements();
    driftedIndexes(els.map((el) => el.currentTime)).forEach((i) => {
      els[i].currentTime = els[0].currentTime;
    });
  }

  tick(now = performance.now()) {
    const el = this.primaryElement();
    if (!el) return;
    $(`time${this.id}`).textContent = fmtTime(el.currentTime);
    $(`duration${this.id}`).textContent = fmtTime(el.duration);
    // 화면 주사율과 무관하게 같은 속도로 돌도록 지난 시간(60Hz 기준 프레임 수)만큼 회전시킨다.
    const frames = Math.min(6, (now - (this.lastTickAt || now)) / (1000 / 60));
    this.lastTickAt = now;
    this.rotation += this.isPlaying() ? 0.03 * (this.playbackRate || 1) * frames : 0;
    if (this.isPlaying() || this.dragging || now - this.lastPlatterDrawAt > 500) {
      this.drawPlatter();
      this.lastPlatterDrawAt = now;
    }
    const waveInterval = this.dragging ? 24 : 80;
    if (this.dragging || now - this.lastWaveDrawAt > (this.isPlaying() ? waveInterval : 500)) {
      this.drawWave();
      this.drawZoomWave();
      this.lastWaveDrawAt = now;
    }
  }

  drawWave() {
    const canvas = $(`wave${this.id}`);
    drawWaveCanvas(canvas, {
      peaks: this.wavePeaks,
      duration: this.duration(),
      currentTime: this.currentTime(),
      loopStart: this.loopStart,
      loopEnd: this.loopEnd,
      color: this.id === "A" ? "#31c4a8" : "#55b8ff",
    });
  }

  drawZoomWave() {
    const canvas = $(`zoom${this.id}`);
    if (!canvas) return;
    const duration = this.duration();
    const current = this.currentTime();
    const half = this.zoomWindow / 2;
    let start = Math.max(0, current - half);
    let end = Math.min(duration || this.zoomWindow, start + this.zoomWindow);
    start = Math.max(0, end - this.zoomWindow);
    drawWaveCanvas(canvas, {
      peaks: this.zoomPeaks.length ? this.zoomPeaks : this.wavePeaks,
      duration,
      currentTime: current,
      loopStart: this.loopStart,
      loopEnd: this.loopEnd,
      startTime: start,
      endTime: end,
      color: this.id === "A" ? "#31c4a8" : "#55b8ff",
      gridSeconds: 2,
    });
    const label = $(`zoomLabel${this.id}`);
    if (label) {
      label.textContent = duration
        ? `${fmtTime(start)} - ${fmtTime(end)} | now ${fmtTime(current)}`
        : "No track loaded";
    }
  }

  drawPlatter() {
    const canvas = $(`platter${this.id}`);
    const ctx = canvas.getContext("2d");
    const cx = canvas.width / 2;
    const cy = canvas.height / 2;
    const s = cx / 90;  // 기준 반지름 90 대비 스케일
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#0a0b0e";
    ctx.beginPath();
    ctx.arc(cx, cy, 98 * s, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#343844";
    ctx.lineWidth = 10 * s;
    ctx.stroke();
    for (let i = 0; i < 36; i++) {
      const a = this.rotation + (i / 36) * Math.PI * 2;
      const inner = (i % 3 === 0 ? 70 : 82) * s;
      ctx.strokeStyle = i % 3 === 0 ? "#31c4a8" : "#59606e";
      ctx.lineWidth = i % 3 === 0 ? 3 * s : 1 * s;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * inner, cy + Math.sin(a) * inner);
      ctx.lineTo(cx + Math.cos(a) * 92 * s, cy + Math.sin(a) * 92 * s);
      ctx.stroke();
    }
    ctx.fillStyle = "#181a20";
    ctx.beginPath();
    ctx.arc(cx, cy, 28 * s, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#f1f4f8";
    ctx.font = `700 ${Math.round(18 * s)}px Segoe UI`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(this.id, cx, cy);
  }

  bindPlatter() {
    const canvas = $(`platter${this.id}`);
    let lastX = 0;
    let lastAt = 0;
    const move = (event) => {
      if (!this.dragging) return;
      const x = event.clientX ?? event.touches?.[0]?.clientX;
      const dx = x - lastX;
      const now = performance.now();
      const dt = Math.max(12, now - lastAt);
      lastX = x;
      lastAt = now;
      this.jumpTo(loopAwareSeekTarget({
        currentTime: this.currentTime(),
        pixelDelta: dx,
        duration: this.duration(),
        loopStart: this.loopStart,
        loopEnd: this.loopEnd,
      }));
      this.rotation += dx * 0.022;
      if (this.vinylMode) this.playScratchGrain(dx, dt);
    };
    const up = () => {
      if (!this.dragging) return;
      this.dragging = false;
      if (this.wasPlaying && this.vinylMode) this.play();
    };
    canvas.addEventListener("pointerdown", (event) => {
      this.dragging = true;
      this.wasPlaying = this.isPlaying();
      lastX = event.clientX;
      lastAt = performance.now();
      if (this.vinylMode) this.pause();
      canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerup", up);
    canvas.addEventListener("pointercancel", up);
    // 드래그 중 포인터 캡처를 잃거나 창 포커스가 빠지면 드래그 상태를 해제한다.
    canvas.addEventListener("lostpointercapture", up);
    window.addEventListener("blur", up);
  }

  playScratchGrain(dx, dt) {
    if (!this.audioBuffer || !this.deckInput || Math.abs(dx) < 1) return;
    const now = audioCtx.currentTime;
    if (now - this.lastScratchAt < 0.010) return;
    this.lastScratchAt = now;
    const grain = scratchGrainMetadata({
      pixelDelta: dx,
      elapsedMs: dt,
      currentTime: this.currentTime(),
      bufferDuration: this.audioBuffer.duration,
    });
    if (!grain) return;
    const slice = makeScratchSlice(this.audioBuffer, grain.start, grain.duration, grain.reverse);
    const source = audioCtx.createBufferSource();
    const env = audioCtx.createGain();
    source.buffer = slice;
    source.playbackRate.value = grain.playbackRate;
    // 재생 속도가 빠르면 조각이 일찍 끝나므로 페이드를 실제 재생 길이에 맞춘다(절단 클릭 방지).
    const playTime = grain.duration / grain.playbackRate;
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.85, now + Math.min(0.008, playTime * 0.3));
    env.gain.exponentialRampToValueAtTime(0.0001, now + playTime * 0.9);
    source.connect(env);
    env.connect(this.deckInput);
    source.addEventListener("ended", () => {
      source.disconnect();
      env.disconnect();
    }, { once: true });
    source.start(now);
    source.stop(now + playTime + 0.02);
  }
}

function makeScratchSlice(buffer, start, duration, reverse) {
  const { startFrame, frameCount, reverse: shouldReverse } = scratchSliceMetadata({
    start,
    duration,
    sampleRate: buffer.sampleRate,
    bufferLength: buffer.length,
    reverse,
  });
  const out = audioCtx.createBuffer(buffer.numberOfChannels, frameCount, buffer.sampleRate);
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    out.getChannelData(ch).set(sliceFrames(buffer.getChannelData(ch), startFrame, frameCount, shouldReverse));
  }
  return out;
}

function applyInitialPosition(el, time) {
  const target = Number.isFinite(time) && time > 0 ? time : 0;
  if (target <= 0) return Promise.resolve();
  if (el.readyState >= 1) {
    try { el.currentTime = clampSeek(target, el.duration); } catch {}
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { el.currentTime = clampSeek(target, el.duration); } catch {}
      resolve();
    };
    const timer = setTimeout(finish, 1500);
    el.addEventListener("loadedmetadata", finish, { once: true });
    el.addEventListener("error", finish, { once: true });
  });
}

export async function splitStems(deck) {
  if (deck.stemJobRunning) {
    if (deck.stemJobId) await cancelStemJob(deck);
    else log(`Deck ${deck.id}: stem split is already running.`);  // 아직 시작 요청 중
    return;
  }
  if (deck.mode === "stems") {
    await deck.switchToMix();
    return;
  }
  if (!deck.track?.id) {
    log("Stem Split은 라이브러리 폴더의 곡에서만 실행됩니다.");
    return;
  }
  deck.stemJobRunning = true;
  const gen = deck.stemPollGen;
  try {
    const check = await fetch(`/api/stems?id=${deck.track.id}`).then((r) => r.json());
    if (deck.stemPollGen !== gen) return;  // 대기 중 다른 곡이 로드됨
    log(`Deck ${deck.id}: ${stemReadinessLabel(check)}`);
    if (check.ready) {
      await deck.loadStems(check.stems);
      deck.stemJobRunning = false;
      return;
    }
    const started = await fetch("/api/stems/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: deck.track.id }),
    }).then((r) => r.json());
    if (deck.stemPollGen !== gen) return;
    if (started.status === "error") {
      log(started.message);
      deck.stemJobRunning = false;
      return;
    }
    if (started.status === "done") {
      deck.stemJobRunning = false;
      await deck.loadStems(started.stems);
      return;
    }
    log(`Deck ${deck.id} stem job ${started.status}`);  // 같은 곡의 기존 작업이면 running
    deck.stemJobId = started.job;
    pollStemJob(deck, started.job);
  } catch (err) {
    if (deck.stemPollGen !== gen) return;
    deck.stemJobRunning = false;
    log(`Deck ${deck.id} stem split failed: ${err.message}`);
  }
}

// 서버에 작업 취소를 요청한다. 결과(취소됨)는 폴링이 받아 처리한다.
async function cancelStemJob(deck) {
  try {
    await fetch("/api/stems/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ job: deck.stemJobId }),
    });
    log(`Deck ${deck.id}: stem 분리 취소를 요청했습니다.`);
  } catch (err) {
    log(`Deck ${deck.id} stem 취소 실패: ${err.message}`);
  }
}

function cancelStemPoll(deck) {
  clearTimeout(deck.stemPollTimer);
  deck.stemPollTimer = null;
  deck.stemPollGen += 1;
  deck.stemJobRunning = false;
}

// setTimeout 체인으로 요청이 겹치지 않게 폴링한다. 연속 실패 한도를 넘거나
// 덱에 곡이 새로 로드되면(stemPollGen 변경) 결과를 버리고 중단한다.
function pollStemJob(deck, job) {
  const gen = deck.stemPollGen;
  let failures = 0;
  let lastStatusText = "";
  const poll = async () => {
    deck.stemPollTimer = null;
    let state;
    try {
      const res = await fetch(`/api/stems/job?job=${encodeURIComponent(job)}`);
      state = await res.json();
      failures = 0;
    } catch (err) {
      failures += 1;
      if (deck.stemPollGen !== gen) return;
      if (failures >= STEM_POLL_MAX_FAILURES) {
        deck.stemJobRunning = false;
        log(`Deck ${deck.id} stem 상태 확인 실패(${failures}회 연속): ${err.message}`);
        return;
      }
      deck.stemPollTimer = setTimeout(poll, STEM_POLL_INTERVAL_MS * 2 ** failures);
      return;
    }
    if (deck.stemPollGen !== gen) return;
    const statusText = formatStemJobStatus(state);
    if (statusText !== lastStatusText) log(statusText);  // 폴링마다 같은 문구를 반복 기록하지 않는다
    lastStatusText = statusText;
    if (state.status === "done") {
      deck.stemJobRunning = false;
      try {
        await deck.loadStems(state.stems);
        await refreshLibrary();
      } catch (err) {
        log(`Deck ${deck.id} stem 로드 실패: ${err.message}`);
      }
      return;
    }
    if (state.status === "error" || state.status === "missing") {
      deck.stemJobRunning = false;
      return;
    }
    deck.stemPollTimer = setTimeout(poll, STEM_POLL_INTERVAL_MS);
  };
  deck.stemPollTimer = setTimeout(poll, STEM_POLL_INTERVAL_MS);
}
