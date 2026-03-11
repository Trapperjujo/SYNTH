/* ═══════════════════════════════════════════════════
   SynthWave — Web Audio Synthesizer Engine
   Features: Dual oscillators, ADSR, Filter, Reverb,
   Delay, 7-band Parametric EQ, Analyzer, MIDI Keyboard
   ═══════════════════════════════════════════════════ */

(function () {
  'use strict';

  // ──────────────────────────────────────────────
  // AUDIO CONTEXT
  // ──────────────────────────────────────────────
  let audioCtx;
  let masterGain;
  let analyserNode;
  let filterNode;
  let reverbNode, reverbGain, dryGain;
  let delayNode, delayFeedbackNode, delayGain, delayDryGain;
  let eqBands = [];
  const activeVoices = new Map();

  // Default synth parameters
  const synthParams = {
    oscillators: [
      { type: 'sawtooth', detune: 0, octave: 0, gain: 0.8 },
      { type: 'square', detune: 7, octave: 0, gain: 0.5 }
    ],
    envelope: { attack: 0.01, decay: 0.2, sustain: 0.6, release: 0.3 },
    filter: { type: 'lowpass', frequency: 8000, Q: 1, envAmount: 0 },
    reverb: { mix: 0.2, size: 2 },
    delay: { time: 0.3, feedback: 0.3, mix: 0.15 },
    masterVolume: 0.7,
    eq: [
      { type: 'lowshelf', frequency: 80, gain: 0, Q: 1 },
      { type: 'peaking', frequency: 200, gain: 0, Q: 1 },
      { type: 'peaking', frequency: 800, gain: 0, Q: 1 },
      { type: 'peaking', frequency: 2500, gain: 0, Q: 1 },
      { type: 'peaking', frequency: 5000, gain: 0, Q: 1 },
      { type: 'peaking', frequency: 10000, gain: 0, Q: 1 },
      { type: 'highshelf', frequency: 12000, gain: 0, Q: 1 }
    ]
  };

  let baseOctave = 4;

  // ──────────────────────────────────────────────
  // NOTE FREQUENCIES
  // ──────────────────────────────────────────────
  const noteNames = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  function midiToFreq(midi) {
    return 440 * Math.pow(2, (midi - 69) / 12);
  }

  function noteToMidi(note, octave) {
    return (octave + 1) * 12 + noteNames.indexOf(note);
  }

  // ──────────────────────────────────────────────
  // INIT AUDIO GRAPH
  // ──────────────────────────────────────────────
  function initAudio() {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();

    // Master gain
    masterGain = audioCtx.createGain();
    masterGain.gain.value = synthParams.masterVolume;

    // Analyser
    analyserNode = audioCtx.createAnalyser();
    analyserNode.fftSize = 2048;
    analyserNode.smoothingTimeConstant = 0.85;

    // Filter
    filterNode = audioCtx.createBiquadFilter();
    filterNode.type = synthParams.filter.type;
    filterNode.frequency.value = synthParams.filter.frequency;
    filterNode.Q.value = synthParams.filter.Q;

    // EQ Bands
    eqBands = synthParams.eq.map((band) => {
      const filter = audioCtx.createBiquadFilter();
      filter.type = band.type;
      filter.frequency.value = band.frequency;
      filter.gain.value = band.gain;
      if (band.type === 'peaking') filter.Q.value = band.Q;
      return filter;
    });

    // Reverb (convolution)
    reverbNode = audioCtx.createConvolver();
    reverbGain = audioCtx.createGain();
    reverbGain.gain.value = synthParams.reverb.mix;
    dryGain = audioCtx.createGain();
    dryGain.gain.value = 1;
    generateReverb(synthParams.reverb.size);

    // Delay
    delayNode = audioCtx.createDelay(2);
    delayNode.delayTime.value = synthParams.delay.time;
    delayFeedbackNode = audioCtx.createGain();
    delayFeedbackNode.gain.value = synthParams.delay.feedback;
    delayGain = audioCtx.createGain();
    delayGain.gain.value = synthParams.delay.mix;
    delayDryGain = audioCtx.createGain();
    delayDryGain.gain.value = 1;

    // Connect the audio graph:
    // Filter → EQ chain → [Dry + Reverb] → [Dry + Delay] → MasterGain → Analyser → Destination
    let lastNode = filterNode;
    for (const eq of eqBands) {
      lastNode.connect(eq);
      lastNode = eq;
    }

    // Split to dry + reverb
    lastNode.connect(dryGain);
    lastNode.connect(reverbNode);
    reverbNode.connect(reverbGain);

    // Mix dry + reverb → delay split
    const postReverbMerge = audioCtx.createGain();
    postReverbMerge.gain.value = 1;
    dryGain.connect(postReverbMerge);
    reverbGain.connect(postReverbMerge);

    // Split to dry + delay
    postReverbMerge.connect(delayDryGain);
    postReverbMerge.connect(delayNode);
    delayNode.connect(delayFeedbackNode);
    delayFeedbackNode.connect(delayNode);
    delayNode.connect(delayGain);

    // Mix to master
    delayDryGain.connect(masterGain);
    delayGain.connect(masterGain);

    masterGain.connect(analyserNode);
    analyserNode.connect(audioCtx.destination);
  }

  function generateReverb(duration) {
    const sampleRate = audioCtx.sampleRate;
    const length = sampleRate * duration;
    const buffer = audioCtx.createBuffer(2, length, sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const data = buffer.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, 2.5);
      }
    }
    reverbNode.buffer = buffer;
  }

  // ──────────────────────────────────────────────
  // VOICE MANAGEMENT
  // ──────────────────────────────────────────────
  function noteOn(midiNote, velocity) {
    if (!audioCtx) initAudio();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    if (activeVoices.has(midiNote)) noteOff(midiNote);

    const vel = velocity !== undefined ? velocity : 1;
    const freq = midiToFreq(midiNote);
    const now = audioCtx.currentTime;
    const env = synthParams.envelope;

    const voiceGain = audioCtx.createGain();
    voiceGain.gain.setValueAtTime(0, now);
    voiceGain.gain.linearRampToValueAtTime(vel, now + env.attack);
    voiceGain.gain.linearRampToValueAtTime(env.sustain * vel, now + env.attack + env.decay);

    // Filter envelope
    if (synthParams.filter.envAmount > 0) {
      const baseFreq = filterNode.frequency.value;
      filterNode.frequency.setValueAtTime(baseFreq, now);
      filterNode.frequency.linearRampToValueAtTime(
        Math.min(baseFreq + synthParams.filter.envAmount, 20000),
        now + env.attack
      );
      filterNode.frequency.linearRampToValueAtTime(
        baseFreq + synthParams.filter.envAmount * env.sustain,
        now + env.attack + env.decay
      );
    }

    const oscillators = [];
    for (const oscParam of synthParams.oscillators) {
      if (oscParam.gain <= 0) continue;
      const osc = audioCtx.createOscillator();
      osc.type = oscParam.type;
      osc.frequency.value = freq * Math.pow(2, oscParam.octave);
      osc.detune.value = oscParam.detune;

      const oscGain = audioCtx.createGain();
      oscGain.gain.value = oscParam.gain;

      osc.connect(oscGain);
      oscGain.connect(voiceGain);
      osc.start(now);
      oscillators.push({ osc, oscGain });
    }

    voiceGain.connect(filterNode);

    activeVoices.set(midiNote, { oscillators, voiceGain, startTime: now });

    // MIDI Output
    sendMIDINoteOn(midiNote, vel);

    // Highlight key
    const keyEl = document.querySelector(`.key[data-midi="${midiNote}"]`);
    if (keyEl) keyEl.classList.add('active');
  }

  function noteOff(midiNote) {
    const voice = activeVoices.get(midiNote);
    if (!voice) return;

    const now = audioCtx.currentTime;
    const rel = synthParams.envelope.release;

    voice.voiceGain.gain.cancelScheduledValues(now);
    voice.voiceGain.gain.setValueAtTime(voice.voiceGain.gain.value, now);
    voice.voiceGain.gain.linearRampToValueAtTime(0, now + rel);

    for (const { osc } of voice.oscillators) {
      osc.stop(now + rel + 0.05);
    }

    activeVoices.delete(midiNote);

    // MIDI Output
    sendMIDINoteOff(midiNote);

    // Un-highlight key
    const keyEl = document.querySelector(`.key[data-midi="${midiNote}"]`);
    if (keyEl) keyEl.classList.remove('active');
  }

  function panicAllNotes() {
    for (const [midi] of activeVoices) {
      noteOff(midi);
    }
  }

  // ──────────────────────────────────────────────
  // BUILD KEYBOARD
  // ──────────────────────────────────────────────
  const keyboardMap = {
    'a': 0, 'w': 1, 's': 2, 'e': 3, 'd': 4,
    'f': 5, 't': 6, 'g': 7, 'y': 8, 'h': 9,
    'u': 10, 'j': 11, 'k': 12, 'o': 13, 'l': 14, 'p': 15
  };

  function buildKeyboard() {
    const container = document.getElementById('keyboard');
    container.innerHTML = '';

    const startMidi = noteToMidi('C', baseOctave);
    const numKeys = 25; // 2 octaves + 1

    for (let i = 0; i < numKeys; i++) {
      const midi = startMidi + i;
      const noteIdx = midi % 12;
      const noteName = noteNames[noteIdx];
      const octave = Math.floor(midi / 12) - 1;
      const isBlack = [1, 3, 6, 8, 10].includes(noteIdx);

      const key = document.createElement('div');
      key.className = `key ${isBlack ? 'key-black' : 'key-white'}`;
      key.dataset.midi = midi;

      // Note label
      const label = document.createElement('span');
      label.className = 'note-label';
      label.textContent = `${noteName}${octave}`;
      key.appendChild(label);

      // Keyboard binding label
      const bindingKeys = Object.entries(keyboardMap);
      const binding = bindingKeys.find(([, offset]) => offset === i);
      if (binding) {
        const bindLabel = document.createElement('span');
        bindLabel.className = 'key-binding';
        bindLabel.textContent = binding[0].toUpperCase();
        key.appendChild(bindLabel);
      }

      // Mouse events
      key.addEventListener('mousedown', (e) => {
        e.preventDefault();
        noteOn(midi);
      });
      key.addEventListener('mouseup', () => noteOff(midi));
      key.addEventListener('mouseleave', () => {
        if (activeVoices.has(midi)) noteOff(midi);
      });

      // Touch events
      key.addEventListener('touchstart', (e) => {
        e.preventDefault();
        noteOn(midi);
      });
      key.addEventListener('touchend', (e) => {
        e.preventDefault();
        noteOff(midi);
      });

      container.appendChild(key);
    }

    document.getElementById('octaveDisplay').textContent = `C${baseOctave}`;
  }

  // ──────────────────────────────────────────────
  // KEYBOARD INPUT
  // ──────────────────────────────────────────────
  const heldKeys = new Set();

  document.addEventListener('keydown', (e) => {
    if (e.repeat) return;
    const key = e.key.toLowerCase();

    if (key === 'z') {
      baseOctave = Math.max(1, baseOctave - 1);
      buildKeyboard();
      return;
    }
    if (key === 'x') {
      baseOctave = Math.min(7, baseOctave + 1);
      buildKeyboard();
      return;
    }

    if (keyboardMap.hasOwnProperty(key) && !heldKeys.has(key)) {
      heldKeys.add(key);
      const midi = noteToMidi('C', baseOctave) + keyboardMap[key];
      noteOn(midi);
    }
  });

  document.addEventListener('keyup', (e) => {
    const key = e.key.toLowerCase();
    if (keyboardMap.hasOwnProperty(key)) {
      heldKeys.delete(key);
      const midi = noteToMidi('C', baseOctave) + keyboardMap[key];
      noteOff(midi);
    }
  });

  // ──────────────────────────────────────────────
  // UI CONTROLS
  // ──────────────────────────────────────────────
  function setupControls() {
    // Master Volume
    const masterVol = document.getElementById('masterVolume');
    masterVol.addEventListener('input', () => {
      synthParams.masterVolume = parseFloat(masterVol.value);
      if (masterGain) masterGain.gain.value = synthParams.masterVolume;
      document.getElementById('masterVolumeVal').textContent =
        Math.round(synthParams.masterVolume * 100) + '%';
    });

    // Panic
    document.getElementById('panicBtn').addEventListener('click', panicAllNotes);

    // Octave buttons
    document.getElementById('octaveDown').addEventListener('click', () => {
      baseOctave = Math.max(1, baseOctave - 1);
      buildKeyboard();
    });
    document.getElementById('octaveUp').addEventListener('click', () => {
      baseOctave = Math.min(7, baseOctave + 1);
      buildKeyboard();
    });

    // Oscillator controls
    document.querySelectorAll('.osc-unit').forEach((unit) => {
      const oscIdx = parseInt(unit.dataset.osc);

      // Waveform buttons
      unit.querySelectorAll('.wave-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          unit.querySelectorAll('.wave-btn').forEach((b) => b.classList.remove('active'));
          btn.classList.add('active');
          synthParams.oscillators[oscIdx].type = btn.dataset.wave;
        });
      });

      // Knobs
      unit.querySelectorAll('.knob').forEach((knob) => {
        knob.addEventListener('input', () => {
          const param = knob.dataset.param;
          const val = parseFloat(knob.value);
          synthParams.oscillators[oscIdx][param] = val;
          const display = knob.nextElementSibling;
          if (param === 'gain') display.textContent = Math.round(val * 100) + '%';
          else if (param === 'detune') display.textContent = val.toFixed(0);
          else display.textContent = val.toFixed(0);
        });
      });
    });

    // Envelope controls
    const envControls = {
      envAttack: 'attack',
      envDecay: 'decay',
      envSustain: 'sustain',
      envRelease: 'release'
    };

    for (const [id, param] of Object.entries(envControls)) {
      const el = document.getElementById(id);
      el.addEventListener('input', () => {
        const val = parseFloat(el.value);
        synthParams.envelope[param] = val;
        const display = el.nextElementSibling;
        if (param === 'sustain') display.textContent = Math.round(val * 100) + '%';
        else if (val < 1) display.textContent = Math.round(val * 1000) + 'ms';
        else display.textContent = val.toFixed(1) + 's';
        drawEnvelope();
      });
    }

    // Filter controls
    document.querySelectorAll('.filter-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.filter-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        synthParams.filter.type = btn.dataset.filter;
        if (filterNode) filterNode.type = btn.dataset.filter;
      });
    });

    document.getElementById('filterCutoff').addEventListener('input', function () {
      const val = parseFloat(this.value);
      synthParams.filter.frequency = val;
      if (filterNode) filterNode.frequency.value = val;
      this.nextElementSibling.textContent = val >= 1000 ? (val / 1000).toFixed(1) + 'k' : val.toFixed(0);
    });

    document.getElementById('filterResonance').addEventListener('input', function () {
      const val = parseFloat(this.value);
      synthParams.filter.Q = val;
      if (filterNode) filterNode.Q.value = val;
      this.nextElementSibling.textContent = val.toFixed(1);
    });

    document.getElementById('filterEnvAmount').addEventListener('input', function () {
      const val = parseFloat(this.value);
      synthParams.filter.envAmount = val;
      this.nextElementSibling.textContent = val.toFixed(0);
    });

    // Effects - Reverb
    document.getElementById('reverbMix').addEventListener('input', function () {
      const val = parseFloat(this.value);
      synthParams.reverb.mix = val;
      if (reverbGain) reverbGain.gain.value = val;
      this.nextElementSibling.textContent = Math.round(val * 100) + '%';
    });

    document.getElementById('reverbSize').addEventListener('input', function () {
      const val = parseFloat(this.value);
      synthParams.reverb.size = val;
      if (audioCtx) generateReverb(val);
      this.nextElementSibling.textContent = val.toFixed(1) + 's';
    });

    // Effects - Delay
    document.getElementById('delayTime').addEventListener('input', function () {
      const val = parseFloat(this.value);
      synthParams.delay.time = val;
      if (delayNode) delayNode.delayTime.value = val;
      this.nextElementSibling.textContent = Math.round(val * 1000) + 'ms';
    });

    document.getElementById('delayFeedback').addEventListener('input', function () {
      const val = parseFloat(this.value);
      synthParams.delay.feedback = val;
      if (delayFeedbackNode) delayFeedbackNode.gain.value = val;
      this.nextElementSibling.textContent = Math.round(val * 100) + '%';
    });

    document.getElementById('delayMix').addEventListener('input', function () {
      const val = parseFloat(this.value);
      synthParams.delay.mix = val;
      if (delayGain) delayGain.gain.value = val;
      this.nextElementSibling.textContent = Math.round(val * 100) + '%';
    });

    // EQ Band controls
    document.querySelectorAll('.eq-band').forEach((bandEl) => {
      const bandIdx = parseInt(bandEl.dataset.band);

      bandEl.querySelectorAll('.knob').forEach((knob) => {
        knob.addEventListener('input', () => {
          const param = knob.dataset.eq;
          const val = parseFloat(knob.value);
          synthParams.eq[bandIdx][param] = val;

          if (eqBands[bandIdx]) {
            if (param === 'frequency') eqBands[bandIdx].frequency.value = val;
            else if (param === 'gain') eqBands[bandIdx].gain.value = val;
            else if (param === 'Q') eqBands[bandIdx].Q.value = val;
          }

          const display = knob.nextElementSibling;
          if (param === 'frequency') {
            display.textContent = val >= 1000 ? (val / 1000).toFixed(1) + 'k' : val.toFixed(0);
          } else if (param === 'gain') {
            display.textContent = val.toFixed(1) + 'dB';
          } else {
            display.textContent = val.toFixed(1);
          }

          drawEQ();
        });
      });
    });
  }

  // ──────────────────────────────────────────────
  // ENVELOPE VISUALIZATION
  // ──────────────────────────────────────────────
  function drawEnvelope() {
    const canvas = document.getElementById('envelopeCanvas');
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    const p = 10;

    ctx.clearRect(0, 0, w, h);

    // Grid
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    for (let y = p; y < h - p; y += (h - 2 * p) / 4) {
      ctx.beginPath();
      ctx.moveTo(p, y);
      ctx.lineTo(w - p, y);
      ctx.stroke();
    }

    const env = synthParams.envelope;
    const totalTime = env.attack + env.decay + 0.3 + env.release;
    const xScale = (w - 2 * p) / totalTime;
    const yBase = h - p;
    const yTop = p;

    const points = [
      { x: p, y: yBase },
      { x: p + env.attack * xScale, y: yTop },
      { x: p + (env.attack + env.decay) * xScale, y: yBase - (yBase - yTop) * env.sustain },
      { x: p + (env.attack + env.decay + 0.3) * xScale, y: yBase - (yBase - yTop) * env.sustain },
      { x: p + totalTime * xScale, y: yBase }
    ];

    // Glow
    ctx.strokeStyle = 'rgba(48, 255, 160, 0.4)';
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
    ctx.stroke();

    // Fill
    ctx.fillStyle = 'rgba(48, 255, 160, 0.12)';
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
    ctx.lineTo(points[points.length - 1].x, yBase);
    ctx.closePath();
    ctx.fill();

    // Main line
    ctx.strokeStyle = '#30ffa0';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
    ctx.stroke();

    // Dots
    ctx.fillStyle = '#30ffa0';
    for (const pt of points) {
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 3, 0, Math.PI * 2);
      ctx.fill();
    }

    // Labels
    ctx.fillStyle = 'rgba(48,255,160,0.7)';
    ctx.font = '9px Orbitron, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('A', (points[0].x + points[1].x) / 2, yBase - 3);
    ctx.fillText('D', (points[1].x + points[2].x) / 2, yTop + 10);
    ctx.fillText('S', (points[2].x + points[3].x) / 2, points[2].y - 6);
    ctx.fillText('R', (points[3].x + points[4].x) / 2, points[3].y - 6);
  }

  // ──────────────────────────────────────────────
  // EQ VISUALIZATION
  // ──────────────────────────────────────────────
  function drawEQ() {
    const canvas = document.getElementById('eqCanvas');
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    const p = 30;

    ctx.clearRect(0, 0, w, h);

    // Frequency range: 20Hz to 20kHz (log scale)
    const fMin = 20;
    const fMax = 20000;
    const logMin = Math.log10(fMin);
    const logMax = Math.log10(fMax);

    // dB range: -20 to +20
    const dbMin = -20;
    const dbMax = 20;

    function freqToX(f) {
      return p + ((Math.log10(f) - logMin) / (logMax - logMin)) * (w - 2 * p);
    }

    function dbToY(db) {
      return p + ((dbMax - db) / (dbMax - dbMin)) * (h - 2 * p);
    }

    // Grid lines - frequency
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.font = '10px Inter, sans-serif';
    ctx.textAlign = 'center';

    const freqMarks = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
    for (const f of freqMarks) {
      const x = freqToX(f);
      ctx.beginPath();
      ctx.moveTo(x, p);
      ctx.lineTo(x, h - p);
      ctx.stroke();
      const label = f >= 1000 ? (f / 1000) + 'k' : f;
      ctx.fillText(label, x, h - p + 14);
    }

    // Grid lines - dB
    ctx.textAlign = 'right';
    const dbMarks = [-18, -12, -6, 0, 6, 12, 18];
    for (const db of dbMarks) {
      const y = dbToY(db);
      ctx.beginPath();
      ctx.moveTo(p, y);
      ctx.lineTo(w - p, y);
      ctx.stroke();
      ctx.fillText(db + 'dB', p - 4, y + 3);
    }

    // 0dB line
    ctx.strokeStyle = 'rgba(0,240,255,0.25)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(p, dbToY(0));
    ctx.lineTo(w - p, dbToY(0));
    ctx.stroke();

    // Calculate combined EQ response
    const numPoints = 400;
    const responseData = new Float32Array(numPoints);

    for (let i = 0; i < numPoints; i++) {
      const logF = logMin + (i / (numPoints - 1)) * (logMax - logMin);
      const f = Math.pow(10, logF);
      let totalGain = 0;

      for (const band of synthParams.eq) {
        const filterGain = calculateFilterResponse(f, band);
        totalGain += filterGain;
      }

      responseData[i] = totalGain;
    }

    // Draw glow
    ctx.strokeStyle = 'rgba(0, 240, 255, 0.35)';
    ctx.lineWidth = 8;
    ctx.beginPath();
    for (let i = 0; i < numPoints; i++) {
      const logF = logMin + (i / (numPoints - 1)) * (logMax - logMin);
      const f = Math.pow(10, logF);
      const x = freqToX(f);
      const y = dbToY(responseData[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Fill under curve
    ctx.fillStyle = 'rgba(0, 240, 255, 0.1)';
    ctx.beginPath();
    for (let i = 0; i < numPoints; i++) {
      const logF = logMin + (i / (numPoints - 1)) * (logMax - logMin);
      const f = Math.pow(10, logF);
      const x = freqToX(f);
      const y = dbToY(responseData[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.lineTo(freqToX(fMax), dbToY(0));
    ctx.lineTo(freqToX(fMin), dbToY(0));
    ctx.closePath();
    ctx.fill();

    // Draw main curve
    ctx.strokeStyle = '#00f0ff';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    for (let i = 0; i < numPoints; i++) {
      const logF = logMin + (i / (numPoints - 1)) * (logMax - logMin);
      const f = Math.pow(10, logF);
      const x = freqToX(f);
      const y = dbToY(responseData[i]);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();

    // Draw band markers
    const bandColors = ['#ff7b7b', '#ffaf55', '#ffe555', '#7bff7b', '#5eddd4', '#55c7e1', '#b570ff'];
    synthParams.eq.forEach((band, idx) => {
      const x = freqToX(band.frequency);
      const y = dbToY(band.gain);

      ctx.fillStyle = bandColors[idx];
      ctx.strokeStyle = bandColors[idx];
      ctx.lineWidth = 1;

      // Vertical line from 0dB to gain
      ctx.globalAlpha = 0.3;
      ctx.beginPath();
      ctx.moveTo(x, dbToY(0));
      ctx.lineTo(x, y);
      ctx.stroke();
      ctx.globalAlpha = 1;

      // Dot
      ctx.beginPath();
      ctx.arc(x, y, 5, 0, Math.PI * 2);
      ctx.fill();

      // Label
      ctx.fillStyle = bandColors[idx];
      ctx.font = '9px Orbitron, sans-serif';
      ctx.textAlign = 'center';
      const labels = ['LS', 'P1', 'P2', 'P3', 'P4', 'P5', 'HS'];
      ctx.fillText(labels[idx], x, y - 10);
    });
  }

  function calculateFilterResponse(freq, band) {
    // Simplified parametric EQ response calculation
    const f0 = band.frequency;
    const gain = band.gain;
    const Q = band.Q || 1;

    if (gain === 0) return 0;

    const ratio = freq / f0;
    const logRatio = Math.log2(ratio);

    if (band.type === 'lowshelf') {
      const transition = 1 / (1 + Math.pow(ratio, 2));
      return gain * transition;
    } else if (band.type === 'highshelf') {
      const transition = 1 / (1 + Math.pow(1 / ratio, 2));
      return gain * transition;
    } else {
      // Peaking
      const bandwidth = 1 / Q;
      return gain * Math.exp(-0.5 * Math.pow(logRatio / (bandwidth * 0.5), 2));
    }
  }

  // ──────────────────────────────────────────────
  // ANALYZER VISUALIZATION
  // ──────────────────────────────────────────────
  function drawAnalyzer() {
    if (!analyserNode) {
      requestAnimationFrame(drawAnalyzer);
      return;
    }

    const canvas = document.getElementById('analyzerCanvas');
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;

    const bufferLength = analyserNode.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLength);
    analyserNode.getByteFrequencyData(dataArray);

    ctx.clearRect(0, 0, w, h);

    // Draw bars
    const barCount = 96;
    const barWidth = (w - 20) / barCount;
    const gap = 1;

    for (let i = 0; i < barCount; i++) {
      // Map to log frequency scale
      const logIndex = Math.pow(i / barCount, 2) * bufferLength * 0.5;
      const index = Math.floor(logIndex);
      const value = dataArray[Math.min(index, bufferLength - 1)] || 0;
      const barHeight = (value / 255) * (h - 10);

      const x = 10 + i * barWidth;
      const y = h - barHeight;

      // Color gradient based on frequency
      const hue = 180 + (i / barCount) * 120; // cyan → purple
      const lightness = 45 + (value / 255) * 35;
      ctx.fillStyle = `hsla(${hue}, 100%, ${lightness}%, 0.9)`;

      ctx.fillRect(x, y, barWidth - gap, barHeight);

      // Top glow
      ctx.fillStyle = `hsla(${hue}, 100%, 75%, ${value / 255 * 0.6})`;
      ctx.fillRect(x, y - 2, barWidth - gap, 2);
    }

    // Waveform overlay
    const waveData = new Uint8Array(bufferLength);
    analyserNode.getByteTimeDomainData(waveData);

    ctx.strokeStyle = 'rgba(0, 229, 255, 0.4)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    const sliceWidth = w / waveData.length;
    let x = 0;
    for (let i = 0; i < waveData.length; i++) {
      const v = waveData[i] / 128.0;
      const y = (v * h) / 2;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      x += sliceWidth;
    }
    ctx.stroke();

    requestAnimationFrame(drawAnalyzer);
  }

  // ──────────────────────────────────────────────
  // MIDI I/O ENGINE
  // ──────────────────────────────────────────────
  let midiAccess = null;
  let selectedMidiInput = null;
  let selectedMidiOutput = null;
  let midiOutputEnabled = false;
  let velocitySensitive = true;
  let midiListenChannel = -1; // -1 = all
  let midiOutChannel = 0;
  let midiInActivityTimer = null;
  let midiOutActivityTimer = null;

  const noteNamesForMidi = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  function setupMIDI() {
    if (!navigator.requestMIDIAccess) {
      console.log('Web MIDI API not supported');
      return;
    }

    navigator.requestMIDIAccess({ sysex: false }).then((access) => {
      midiAccess = access;
      populateMIDIDevices();

      midiAccess.onstatechange = () => {
        populateMIDIDevices();
      };
    }).catch((err) => {
      console.warn('MIDI access denied:', err);
    });

    // UI bindings
    document.getElementById('midiInputSelect').addEventListener('change', (e) => {
      connectMIDIInput(e.target.value);
    });

    document.getElementById('midiOutputSelect').addEventListener('change', (e) => {
      connectMIDIOutput(e.target.value);
    });

    document.getElementById('midiChannel').addEventListener('change', (e) => {
      midiListenChannel = parseInt(e.target.value);
    });

    document.getElementById('midiOutChannel').addEventListener('change', (e) => {
      midiOutChannel = parseInt(e.target.value);
    });

    document.getElementById('velocityToggle').addEventListener('click', function () {
      velocitySensitive = !velocitySensitive;
      this.textContent = velocitySensitive ? 'ON' : 'OFF';
      this.classList.toggle('active', velocitySensitive);
    });

    document.getElementById('midiOutToggle').addEventListener('click', function () {
      midiOutputEnabled = !midiOutputEnabled;
      this.textContent = midiOutputEnabled ? 'ON' : 'OFF';
      this.classList.toggle('active', midiOutputEnabled);
    });
  }

  function populateMIDIDevices() {
    if (!midiAccess) return;

    const inputSelect = document.getElementById('midiInputSelect');
    const outputSelect = document.getElementById('midiOutputSelect');
    const currentIn = inputSelect.value;
    const currentOut = outputSelect.value;

    // Inputs
    inputSelect.innerHTML = '<option value="">— None —</option>';
    for (const [id, input] of midiAccess.inputs) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = input.name || `Input ${id}`;
      inputSelect.appendChild(opt);
    }

    // Outputs
    outputSelect.innerHTML = '<option value="">— None —</option>';
    for (const [id, output] of midiAccess.outputs) {
      const opt = document.createElement('option');
      opt.value = id;
      opt.textContent = output.name || `Output ${id}`;
      outputSelect.appendChild(opt);
    }

    // Restore selections if still available
    if (currentIn && midiAccess.inputs.has(currentIn)) {
      inputSelect.value = currentIn;
    } else if (midiAccess.inputs.size === 1) {
      // Auto-select if only one device
      const firstId = midiAccess.inputs.keys().next().value;
      inputSelect.value = firstId;
      connectMIDIInput(firstId);
    }

    if (currentOut && midiAccess.outputs.has(currentOut)) {
      outputSelect.value = currentOut;
    }
  }

  function connectMIDIInput(portId) {
    // Disconnect previous
    if (selectedMidiInput) {
      selectedMidiInput.onmidimessage = null;
    }
    selectedMidiInput = null;

    if (!portId || !midiAccess) return;

    const input = midiAccess.inputs.get(portId);
    if (input) {
      input.onmidimessage = handleMIDIMessage;
      selectedMidiInput = input;
      logMIDI('input', `Connected: ${input.name}`);
    }
  }

  function connectMIDIOutput(portId) {
    selectedMidiOutput = null;
    if (!portId || !midiAccess) return;

    const output = midiAccess.outputs.get(portId);
    if (output) {
      selectedMidiOutput = output;
      logMIDI('output', `Connected: ${output.name}`);
    }
  }

  function flashMidiActivity(direction) {
    const el = document.getElementById(direction === 'in' ? 'midiInActivity' : 'midiOutActivity');
    if (!el) return;
    el.classList.add('active');
    const timerRef = direction === 'in' ? 'midiInActivityTimer' : 'midiOutActivityTimer';
    clearTimeout(window[timerRef]);
    window[timerRef] = setTimeout(() => el.classList.remove('active'), 120);
  }

  function handleMIDIMessage(msg) {
    const data = msg.data;
    if (!data || data.length < 1) return;

    const status = data[0];
    const channel = status & 0x0f;
    const command = status & 0xf0;

    // Channel filter
    if (midiListenChannel >= 0 && channel !== midiListenChannel) return;

    flashMidiActivity('in');

    switch (command) {
      case 0x90: { // Note On
        const note = data[1];
        const velocity = data[2];
        if (velocity > 0) {
          const vel = velocitySensitive ? velocity / 127 : 1;
          noteOn(note, vel);
          logMIDI('note-on', `NoteOn  ${midiNoteName(note)} vel:${velocity}`);
        } else {
          noteOff(note);
          logMIDI('note-off', `NoteOff ${midiNoteName(note)}`);
        }
        break;
      }
      case 0x80: { // Note Off
        const note = data[1];
        noteOff(note);
        logMIDI('note-off', `NoteOff ${midiNoteName(note)}`);
        break;
      }
      case 0xb0: { // Control Change
        const cc = data[1];
        const value = data[2];
        handleCC(cc, value);
        logMIDI('cc', `CC${cc} val:${value}`);
        break;
      }
      case 0xe0: { // Pitch Bend
        const lsb = data[1];
        const msb = data[2];
        const bend = ((msb << 7) | lsb) - 8192; // -8192 to +8191
        handlePitchBend(bend);
        logMIDI('pitch-bend', `Bend ${bend > 0 ? '+' : ''}${bend}`);
        break;
      }
    }
  }

  function handleCC(cc, value) {
    const normalized = value / 127;

    switch (cc) {
      case 1: // Mod Wheel → Filter Envelope Amount
        synthParams.filter.envAmount = normalized * 10000;
        const envEl = document.getElementById('filterEnvAmount');
        if (envEl) {
          envEl.value = synthParams.filter.envAmount;
          envEl.nextElementSibling.textContent = synthParams.filter.envAmount.toFixed(0);
        }
        break;

      case 74: // CC74 (Brightness) → Filter Cutoff
        const cutoffVal = 20 + normalized * 19980;
        synthParams.filter.frequency = cutoffVal;
        if (filterNode) filterNode.frequency.value = cutoffVal;
        const cutoffEl = document.getElementById('filterCutoff');
        if (cutoffEl) {
          cutoffEl.value = cutoffVal;
          cutoffEl.nextElementSibling.textContent = cutoffVal >= 1000 ? (cutoffVal / 1000).toFixed(1) + 'k' : cutoffVal.toFixed(0);
        }
        break;

      case 71: // CC71 (Resonance) → Filter Resonance
        const resoVal = normalized * 30;
        synthParams.filter.Q = resoVal;
        if (filterNode) filterNode.Q.value = resoVal;
        const resoEl = document.getElementById('filterResonance');
        if (resoEl) {
          resoEl.value = resoVal;
          resoEl.nextElementSibling.textContent = resoVal.toFixed(1);
        }
        break;

      case 7: // CC7 (Volume) → Master Volume
        synthParams.masterVolume = normalized;
        if (masterGain) masterGain.gain.value = normalized;
        const volEl = document.getElementById('masterVolume');
        if (volEl) {
          volEl.value = normalized;
          document.getElementById('masterVolumeVal').textContent = Math.round(normalized * 100) + '%';
        }
        break;

      case 64: // Sustain pedal
        if (value >= 64) {
          // Sustain on — keep current notes
        } else {
          // Sustain off — release held notes could be added
        }
        break;

      case 123: // All Notes Off
        panicAllNotes();
        break;
    }
  }

  function handlePitchBend(bend) {
    // Map -8192..+8191 → -200..+200 cents of detune on all oscillators
    const detuneAmount = (bend / 8192) * 200;
    for (const [, voice] of activeVoices) {
      for (const { osc } of voice.oscillators) {
        osc.detune.value = (synthParams.oscillators[0].detune || 0) + detuneAmount;
      }
    }
  }

  function midiNoteName(midi) {
    const note = noteNamesForMidi[midi % 12];
    const oct = Math.floor(midi / 12) - 1;
    return `${note}${oct}`.padEnd(4);
  }

  function logMIDI(type, text) {
    const monitor = document.getElementById('midiMonitor');
    if (!monitor) return;

    const div = document.createElement('div');
    div.className = `midi-msg ${type}`;
    div.textContent = text;
    monitor.appendChild(div);

    // Keep max 30 lines
    while (monitor.children.length > 31) { // +1 for the label
      monitor.removeChild(monitor.children[1]);
    }

    monitor.scrollTop = monitor.scrollHeight;
  }

  // ── MIDI OUTPUT ──
  function sendMIDINoteOn(note, velocity) {
    if (!midiOutputEnabled || !selectedMidiOutput) return;
    const vel = velocity !== undefined ? Math.round(velocity * 127) : 100;
    selectedMidiOutput.send([0x90 | midiOutChannel, note, vel]);
    flashMidiActivity('out');
  }

  function sendMIDINoteOff(note) {
    if (!midiOutputEnabled || !selectedMidiOutput) return;
    selectedMidiOutput.send([0x80 | midiOutChannel, note, 0]);
    flashMidiActivity('out');
  }

  function sendMIDICC(cc, value) {
    if (!midiOutputEnabled || !selectedMidiOutput) return;
    selectedMidiOutput.send([0xb0 | midiOutChannel, cc, Math.round(value)]);
    flashMidiActivity('out');
  }

  // ──────────────────────────────────────────────
  // CANVAS RESIZE
  // ──────────────────────────────────────────────
  function resizeCanvases() {
    const eqCanvas = document.getElementById('eqCanvas');
    const analyzerCanvas = document.getElementById('analyzerCanvas');
    const envCanvas = document.getElementById('envelopeCanvas');

    function setCanvasSize(canvas, heightPx) {
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      canvas.width = rect.width * dpr;
      canvas.height = heightPx * dpr;
      canvas.getContext('2d').scale(dpr, dpr);
    }

    if (eqCanvas.getBoundingClientRect().width > 0) {
      setCanvasSize(eqCanvas, 200);
      setCanvasSize(analyzerCanvas, 100);
      setCanvasSize(envCanvas, 80);
      drawEQ();
      drawEnvelope();
    }
  }

  // ──────────────────────────────────────────────
  // INIT
  // ──────────────────────────────────────────────
  function init() {
    buildKeyboard();
    setupControls();
    setupMIDI();
    drawEnvelope();
    drawEQ();
    drawAnalyzer();

    window.addEventListener('resize', () => {
      clearTimeout(window._resizeTimer);
      window._resizeTimer = setTimeout(resizeCanvases, 150);
    });

    setTimeout(resizeCanvases, 100);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
