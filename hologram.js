import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";

// The Cloudflare Worker that answers questions (see ~/Desktop/hologram-assistant/worker).
const WORKER_URL = "https://ahmed-hologram.ahmed-hologram.workers.dev/chat";
const VOICE_URL = "https://ahmed-hologram.ahmed-hologram.workers.dev/speak"; // Ahmed's cloned voice
const AVATAR_URL = "assets/avatar.glb";
const EMAIL = "ahmedtfarag22@gmail.com";
const RESUME_URL = "Ahmed_Farag_Resume.pdf";

// ?look=x,y fixes where the avatar looks (-1..1), for screenshots and testing.
const params = new URLSearchParams(location.search);
const fixedLook = params.get("look")?.split(",").map(Number);
// ?raw shows the plain 3D render instead of the text effect.
const rawView = params.has("raw");
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

const $ = (id) => document.getElementById(id);
const canvas = $("holo");
const screen = $("screen");
const loadingEl = $("loading");
const tally = $("tally");
const caption = $("caption");
const captionQ = $("captionQ");
const captionA = $("captionA");
const announce = $("announce");
const cuesEl = $("cues");
const form = $("form");
const input = $("input");
const askBtn = $("ask");
const micBtn = $("mic");
const muteBtn = $("mute");
const convoBtn = $("convo");

// ================= text-character hologram renderer =================
// The 3D scene renders into a tiny target (one texel per character cell),
// then a full-screen shader draws each cell as a glyph picked by brightness.
const CELL_W = Number(params.get("cw")) || 6; // CSS px per character
const CELL_H = Number(params.get("ch")) || 10;
const EXPOSURE = Number(params.get("exp")) || 0.8;
const SHARPEN = Number(params.get("sh")) || 2;
const RAMP = " .,:-=+*coaO#%@";
// White with a little blue, so the figure reads as broadcast video on the navy monitor.
const GLYPH = new THREE.Color("#f2f5ff");

const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: false });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setClearColor(0x000000, 0);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(20, 1, 0.1, 20);
scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 1.5));
const key = new THREE.DirectionalLight(0xffffff, 3.8);
key.position.set(1.4, 1.2, 1.6);
scene.add(key);
const rim = new THREE.DirectionalLight(0xffffff, 2.0);
rim.position.set(-1.5, 1.5, -1.5);
scene.add(rim);

function makeGlyphAtlas() {
  const w = 32, h = 48;
  const c = document.createElement("canvas");
  c.width = w * RAMP.length;
  c.height = h;
  const g = c.getContext("2d");
  g.fillStyle = "#000";
  g.fillRect(0, 0, c.width, c.height);
  g.fillStyle = "#fff";
  g.font = "700 40px 'Barlow Condensed', monospace";
  g.textAlign = "center";
  g.textBaseline = "middle";
  [...RAMP].forEach((ch, i) => g.fillText(ch, i * w + w / 2, h / 2 + 2));
  const tex = new THREE.CanvasTexture(c);
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  return tex;
}

const sceneTarget = new THREE.WebGLRenderTarget(1, 1, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
const asciiMaterial = new THREE.ShaderMaterial({
  transparent: true,
  uniforms: {
    tScene: { value: sceneTarget.texture },
    tGlyphs: { value: null },
    grid: { value: new THREE.Vector2(1, 1) },
    glyphCount: { value: RAMP.length },
    glyph: { value: GLYPH },
    time: { value: 0 },
    glow: { value: 0 },
    motion: { value: reduceMotion ? 0 : 1 },
    exposure: { value: EXPOSURE },
    sharpen: { value: SHARPEN },
  },
  vertexShader: `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
  `,
  fragmentShader: `
    uniform sampler2D tScene, tGlyphs;
    uniform vec2 grid;
    uniform float glyphCount, time, glow, motion, exposure, sharpen;
    uniform vec3 glyph;
    varying vec2 vUv;

    float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

    // Log brightness, so hair, skin and highlights all land in different glyphs.
    float lum(vec2 cell) {
      vec3 c = texture2D(tScene, (cell + 0.5) / grid).rgb;
      float lin = dot(c, vec3(0.2126, 0.7152, 0.0722)) * exposure;
      return clamp(log2(max(lin, 1e-4) / 0.01) / 5.6, 0.0, 1.0);
    }

    void main() {
      vec2 cell = floor(vUv * grid);
      vec2 local = fract(vUv * grid);
      vec4 s = texture2D(tScene, (cell + 0.5) / grid);
      if (s.a < 0.05) discard;

      // Unsharp mask against the neighbouring cells brings out eyes, brows and lips.
      float l = lum(cell);
      float around = 0.25 * (lum(cell + vec2(1.0, 0.0)) + lum(cell - vec2(1.0, 0.0)) + lum(cell + vec2(0.0, 1.0)) + lum(cell - vec2(0.0, 1.0)));
      l = clamp(l + sharpen * (l - around), 0.0, 1.0);
      l = max(l, 0.1) * s.a;

      // Now and then a cell drops to a random glyph, like a weak broadcast signal.
      float n = hash(cell + floor(time * 8.0));
      if (motion > 0.5 && n > 0.996) l = hash(cell * 1.7 + time);

      float idx = floor(l * (glyphCount - 1.0) + 0.5);
      float g = texture2D(tGlyphs, vec2((idx + local.x) / glyphCount, local.y)).r;

      // Broadcast scan lines roll slowly down the monitor.
      float scan = 0.86 + 0.14 * sin(cell.y * 0.9 - time * 6.0 * motion);
      float bright = (0.85 + 0.5 * l + 0.2 * glow) * scan;
      gl_FragColor = vec4(glyph * g * bright, g);
    }
  `,
});
const quadScene = new THREE.Scene();
const quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
quadScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), asciiMaterial));

document.fonts.load("700 40px 'Barlow Condensed'").finally(() => {
  asciiMaterial.uniforms.tGlyphs.value = makeGlyphAtlas();
});

function resize() {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  const cols = Math.max(1, Math.floor(w / CELL_W)), rows = Math.max(1, Math.floor(h / CELL_H));
  sceneTarget.setSize(cols, rows);
  asciiMaterial.uniforms.grid.value.set(cols, rows);
  frameCamera();
}
// Fires once on observe, after this module has finished loading.
new ResizeObserver(resize).observe(canvas);

// ================= avatar =================
let mixer = null;
let headBone = null, neckBone = null;
let headRest = null, neckRest = null; // rest pose; the idle clip no longer animates these
let avatarReady = false;
const faceMeshes = []; // meshes with morph targets

function setMorph(name, value) {
  for (const m of faceMeshes) {
    const i = m.morphTargetDictionary[name];
    if (i !== undefined) m.morphTargetInfluences[i] = value;
  }
}

const headFwd = new THREE.Vector3();
const headHome = new THREE.Vector3(); // head position at rest, for framing

// Head and shoulders, a little high so the lower-third graphics sit on the chest.
// A wide monitor gets a closer shot so the face isn't lost in empty space.
function frameCamera() {
  if (headHome.lengthSq() === 0) return; // avatar not loaded yet
  const wide = camera.aspect > 1;
  // Wide: a mid close-up. Tall (phones): pulled back so the crown clears the tally light.
  const dist = Number(params.get("dist")) || (wide ? 1.25 : 1.9);
  const target = new THREE.Vector3(headHome.x, headHome.y + (wide ? 0.03 : -0.02), headHome.z);
  camera.position.set(target.x, target.y + 0.02, target.z + dist);
  camera.lookAt(target);
}

const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
loader.load(AVATAR_URL, (gltf) => {
  const avatar = gltf.scene;
  avatar.traverse((o) => {
    if (o.isMesh) {
      o.frustumCulled = false;
      // Matte everything: shine on the hair and suit reads as skin-bright glyphs.
      for (const m of [].concat(o.material)) {
        m.roughness = 1;
        m.metalness = 0;
        m.metalnessMap = m.roughnessMap = null;
        // Darken the outfit so the face, not the shirt, gets the brightest glyphs.
        if (o.name.startsWith("avaturn_look")) m.color.multiplyScalar(0.55);
        m.needsUpdate = true;
      }
      if (o.morphTargetDictionary) faceMeshes.push(o);
    }
    if (o.isBone && o.name === "Head") headBone = o;
    if (o.isBone && o.name === "Neck") neckBone = o;
  });
  scene.add(avatar);

  // Keep the idle body motion but drop its face, head and neck tracks: they turn the head
  // well off-centre. Gaze, blinking and speech are driven below instead.
  const clip = gltf.animations[0];
  if (clip) {
    clip.tracks = clip.tracks.filter((t) =>
      !t.name.endsWith(".morphTargetInfluences") && !/^(Head|Neck)\./.test(t.name));
    mixer = new THREE.AnimationMixer(avatar);
    mixer.clipAction(clip).play();
    mixer.update(0);
  }
  if (headBone && neckBone) {
    headRest = headBone.quaternion.clone();
    neckRest = neckBone.quaternion.clone();
  }

  // The idle pose stands turned to one side; spin the whole avatar to face the camera.
  avatar.updateMatrixWorld(true);
  if (headBone) {
    headBone.getWorldDirection(headFwd);
    avatar.rotation.y = -Math.atan2(headFwd.x, headFwd.z);
  }

  avatar.updateMatrixWorld(true);
  (headBone || avatar).getWorldPosition(headHome);
  frameCamera();

  avatarReady = true;
  canvas.classList.add("ready");
  loadingEl.style.opacity = "0";
  setTimeout(() => loadingEl.remove(), 200);
  if (!busy && !speaking && !listening) setStatus("live");
}, (e) => {
  if (e.total) loadingEl.textContent = `Warming up the studio… ${Math.round((e.loaded / e.total) * 100)}%`;
}, (err) => {
  console.error(err);
  loadingEl.textContent = "The hologram couldn't load. You can still type questions below.";
});

// ================= gaze, blinking =================
const look = { x: 0, y: 0 }; // where the visitor's pointer is, -1..1
const gaze = { x: 0, y: 0 }; // smoothed
addEventListener("pointermove", (e) => {
  const r = canvas.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height * 0.3;
  look.x = THREE.MathUtils.clamp((e.clientX - cx) / (innerWidth / 2), -1, 1);
  look.y = THREE.MathUtils.clamp((e.clientY - cy) / (innerHeight / 2), -1, 1);
});
if (fixedLook) [look.x, look.y] = fixedLook;

const pq = new THREE.Quaternion(), wq = new THREE.Quaternion(), euler = new THREE.Euler();
// Rotate a bone by a world-space rotation on top of what the animation set.
function addWorldRotation(bone, yaw, pitch) {
  bone.parent.getWorldQuaternion(pq);
  wq.setFromEuler(euler.set(pitch, yaw, 0, "YXZ"));
  const local = pq.clone().invert().multiply(wq).multiply(pq);
  bone.quaternion.premultiply(local);
}

let nextBlink = 1.5, blinkStart = -1;
function blinkAmount(t) {
  if (blinkStart < 0 && t > nextBlink) blinkStart = t;
  if (blinkStart < 0) return 0;
  const p = (t - blinkStart) / 0.16;
  if (p >= 1) {
    blinkStart = -1;
    nextBlink = t + 2 + Math.random() * 3.5;
    return 0;
  }
  return Math.sin(p * Math.PI);
}

// ================= lip-sync =================
// Text is turned into a timeline of visemes (mouth shapes). The browser voice
// gives word-boundary events, which keep the timeline in step with the audio.
const VISEMES = ["sil", "PP", "FF", "TH", "DD", "kk", "CH", "SS", "nn", "RR", "aa", "E", "I", "O", "U"];
const VISEME_WEIGHT = { aa: 0.6, O: 0.6, E: 0.5, I: 0.45, U: 0.55, PP: 0.8, FF: 0.6, TH: 0.4, DD: 0.4, kk: 0.4, CH: 0.5, SS: 0.45, nn: 0.4, RR: 0.45 };
const DIGRAPHS = { th: "TH", sh: "CH", ch: "CH", ph: "FF", ng: "nn", oo: "U", ee: "I", ou: "O", ow: "O", qu: "kk" };
const LETTERS = {
  a: "aa", e: "E", i: "I", o: "O", u: "U", y: "I", h: "aa", w: "U",
  b: "PP", m: "PP", p: "PP", f: "FF", v: "FF",
  d: "DD", t: "DD", l: "DD", n: "nn", r: "RR",
  c: "kk", g: "kk", k: "kk", q: "kk", x: "kk",
  s: "SS", z: "SS", j: "CH",
};

// Returns one viseme per character of text, so character times map straight onto it.
function textToVisemes(text) {
  const lower = text.toLowerCase();
  const out = new Array(text.length).fill("sil");
  for (let i = 0; i < lower.length; i++) {
    const di = DIGRAPHS[lower.slice(i, i + 2)];
    if (di) { out[i] = out[i + 1] = di; i++; continue; }
    out[i] = LETTERS[lower[i]] || "sil";
  }
  return out;
}

const speech = {
  visemes: [], // per character
  charTimes: [], // seconds from start, per character
  clockStart: 0, // performance.now() / 1000 when charTimes[0] plays
  active: false,
};
const mouth = Object.fromEntries(VISEMES.map((v) => [v, 0]));
let thinking = false;

const MS_PER_CHAR = 62; // browser voice at rate 1, roughly
function estimateCharTimes(text) {
  const times = [];
  let t = 0;
  for (const ch of text) {
    times.push(t);
    t += /[.!?]/.test(ch) ? 0.32 : /[,;:]/.test(ch) ? 0.16 : MS_PER_CHAR / 1000;
  }
  return times;
}

// Index of the character being spoken right now.
function currentChar(now) {
  const t = now - speech.clockStart;
  const times = speech.charTimes;
  if (!times.length || t < 0) return -1;
  let lo = 0, hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (times[mid] <= t) lo = mid; else hi = mid - 1;
  }
  return lo;
}

function currentViseme(now) {
  if (!speech.active) return "sil";
  const times = speech.charTimes;
  if (now - speech.clockStart > times[times.length - 1] + 0.1) return "sil";
  const i = currentChar(now);
  return i < 0 ? "sil" : speech.visemes[i];
}

// ================= main loop =================
const clock = new THREE.Clock();
let glow = 0;
function frame() {
  if (!onScreen) { running = false; return; }
  const dt = Math.min(clock.getDelta(), 0.05);
  const t = clock.elapsedTime;
  const now = performance.now() / 1000;

  if (mixer) mixer.update(dt);

  // While thinking, glance up and to the side.
  const lookX = thinking ? 0.35 : look.x, lookY = thinking ? -0.55 : look.y;
  const k = 1 - Math.exp(-dt * 6);
  gaze.x += (lookX - gaze.x) * k;
  gaze.y += (lookY - gaze.y) * k;

  const v = currentViseme(now);
  const km = 1 - Math.exp(-dt * 22);
  let open = 0;
  for (const name of VISEMES) {
    const target = name === v ? (VISEME_WEIGHT[name] || 0) : 0;
    mouth[name] += (target - mouth[name]) * km;
    open += mouth[name];
  }
  const glowTarget = speech.active ? 1 : thinking ? 0.35 + (reduceMotion ? 0 : 0.25 * Math.sin(t * 4)) : 0;
  glow += (glowTarget - glow) * (1 - Math.exp(-dt * 4));

  if (headRest) {
    headBone.quaternion.copy(headRest);
    neckBone.quaternion.copy(neckRest);
    const nod = speech.active && !reduceMotion ? Math.sin(t * 5.3) * 0.025 * open + Math.sin(t * 1.7) * 0.015 : 0;
    // The idle animation turns the whole body; cancel that so the face points where we want.
    headBone.getWorldDirection(headFwd);
    const bodyYaw = Math.atan2(headFwd.x, headFwd.z);
    const drift = reduceMotion ? 0 : Math.sin(t * 0.31) * 0.05;
    const yaw = gaze.x * 0.4 + drift - bodyYaw, pitch = gaze.y * 0.22 + nod + Math.sin(t * 0.47) * 0.02;
    addWorldRotation(neckBone, yaw * 0.4, pitch * 0.4);
    addWorldRotation(headBone, yaw * 0.6, pitch * 0.6);
  }

  if (faceMeshes.length) {
    for (const name of VISEMES) setMorph("viseme_" + name, mouth[name]);
    setMorph("jawOpen", Math.min(open, 1) * 0.18);

    // This avatar's eyeBlinkLeft barely moves, so close both eyes with eyesClosed.
    setMorph("eyesClosed", blinkAmount(t));

    // Eyes lead the head a little. The avatar's left is the viewer's right.
    const ex = gaze.x * 0.6, ey = gaze.y * 0.5;
    setMorph("eyeLookOutLeft", Math.max(ex, 0));
    setMorph("eyeLookInRight", Math.max(ex, 0));
    setMorph("eyeLookInLeft", Math.max(-ex, 0));
    setMorph("eyeLookOutRight", Math.max(-ex, 0));
    setMorph("eyeLookDownLeft", Math.max(ey, 0));
    setMorph("eyeLookDownRight", Math.max(ey, 0));
    setMorph("eyeLookUpLeft", Math.max(-ey, 0));
    setMorph("eyeLookUpRight", Math.max(-ey, 0));

    setMorph("mouthSmile", 0.18);
    setMorph("browInnerUp", speech.active ? 0.15 + 0.1 * Math.sin(t * 2.1) : thinking ? 0.3 : 0.05);
  }

  asciiMaterial.uniforms.time.value = t;
  asciiMaterial.uniforms.glow.value = glow;

  if (rawView) {
    renderer.render(scene, camera);
  } else {
    renderer.setRenderTarget(sceneTarget);
    renderer.clear();
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    renderer.clear();
    if (asciiMaterial.uniforms.tGlyphs.value) renderer.render(quadScene, quadCamera);
  }
  requestAnimationFrame(frame);
}

// Only render while the monitor is on screen.
let running = false, onScreen = true;
function start() {
  if (running) return;
  running = true;
  clock.getDelta();
  requestAnimationFrame(frame);
}
new IntersectionObserver(([entry]) => {
  onScreen = entry.isIntersecting;
  if (onScreen) start();
}).observe(canvas);
start();

// ================= tally light =================
const TALLY = {
  live: "Live",
  thinking: "Thinking",
  listening: "Listening",
  speaking: "On air",
  offline: "Offline",
  paused: "Hands-free paused",
};
let offline = false;
function setStatus(state) {
  if (state === "live" && offline) state = "offline";
  tally.dataset.state = state;
  tally.textContent = TALLY[state];
}

// ================= voice =================
let muted = false;
let speaking = false; // from the start of an answer's playback until it ends or is stopped
let endSpeech = null; // resolves the current playback early

function pickVoice() {
  const voices = speechSynthesis.getVoices().filter((v) => v.lang.startsWith("en"));
  const local = voices.filter((v) => /en[-_](US|CA)/i.test(v.lang));
  return local.find((v) => /Aaron|Alex|Evan|Guy|Andrew|Google US English/i.test(v.name)) || local[0] || voices[0];
}

let clonedVoice = true; // turns off for the session if the voice service isn't set up
let speechToken = 0;     // bumps on every stop, so a late-arriving clip is ignored
const voiceAudio = new Audio();

// A 0.05 s silent WAV, built here so it is always valid audio.
function silentWav() {
  const samples = 400, buf = new DataView(new ArrayBuffer(44 + samples * 2));
  const str = (o, s) => [...s].forEach((c, i) => buf.setUint8(o + i, c.charCodeAt(0)));
  str(0, "RIFF"); buf.setUint32(4, 36 + samples * 2, true); str(8, "WAVEfmt ");
  buf.setUint32(16, 16, true); buf.setUint16(20, 1, true); buf.setUint16(22, 1, true);
  buf.setUint32(24, 8000, true); buf.setUint32(28, 16000, true); buf.setUint16(32, 2, true);
  buf.setUint16(34, 16, true); str(36, "data"); buf.setUint32(40, samples * 2, true);
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

// iOS only lets a page play sound after a tap, and answers arrive after a network wait,
// so on the first tap unlock both the audio element and speech synthesis for the session.
addEventListener("pointerdown", () => {
  voiceAudio.src = silentWav();
  voiceAudio.play().catch(() => {});
  if (window.speechSynthesis) speechSynthesis.speak(new SpeechSynthesisUtterance(""));
}, { once: true });

// Asks the backend for the answer in Ahmed's cloned voice. Null means use the fallback.
async function fetchVoice(text) {
  try {
    const res = await fetch(VOICE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (res.status === 503) clonedVoice = false; // not configured: stop asking
    if (!res.ok) return null;
    const clip = await res.json();
    return clip.audio ? clip : null;
  } catch {
    return null;
  }
}

// Plays an answer and resolves when it ends or is stopped. Ahmed's cloned voice when it's
// available, else the browser's voice, else (muted) silent mouth movement. The caption is
// revealed in step with the mouth. onStart fires when playback begins.
async function speak(text, onStart = () => {}) {
  const token = ++speechToken;
  speech.visemes = textToVisemes(text);
  speech.charTimes = estimateCharTimes(text);
  const clip = !muted && clonedVoice ? await fetchVoice(text) : null;
  if (token !== speechToken) return; // stopped while the clip was loading

  return new Promise((resolve) => {
    speaking = true;
    setAskMode("stop");

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      speaking = false;
      speech.active = false;
      endSpeech = null;
      voiceAudio.onplaying = voiceAudio.ontimeupdate = voiceAudio.onended = voiceAudio.onerror = null;
      captionA.textContent = text;
      setAskMode("ask");
      resolve();
    };
    endSpeech = finish;

    const begin = () => {
      onStart();
      if (reduceMotion) { captionA.textContent = text; return; }
      const reveal = () => {
        if (finished) return;
        const i = speech.active ? currentChar(performance.now() / 1000) : -1;
        captionA.textContent = text.slice(0, i + 1);
        caption.scrollTop = caption.scrollHeight;
        requestAnimationFrame(reveal);
      };
      requestAnimationFrame(reveal);
    };

    const silent = () => {
      speech.clockStart = performance.now() / 1000;
      speech.active = true;
      begin();
      setTimeout(finish, (speech.charTimes[text.length - 1] + 0.4) * 1000);
    };

    if (clip) {
      // ElevenLabs times every character it spoke; use them when they line up with the text.
      if (clip.starts.length === text.length) speech.charTimes = clip.starts;
      const sync = () => { speech.clockStart = performance.now() / 1000 - voiceAudio.currentTime; };
      voiceAudio.onplaying = () => { sync(); speech.active = true; begin(); };
      voiceAudio.ontimeupdate = sync;
      voiceAudio.onended = voiceAudio.onerror = finish;
      voiceAudio.src = "data:audio/mpeg;base64," + clip.audio;
      voiceAudio.play().catch(silent); // blocked autoplay: captions and mouth still run
      return;
    }

    if (muted || !window.speechSynthesis) { silent(); return; }

    speechSynthesis.cancel();
    const sentences = text.match(/[^.!?]+[.!?]*\s*/g) || [text];
    let offset = 0, begun = false;
    sentences.forEach((sentence, i) => {
      const start = offset;
      offset += sentence.length;
      const u = new SpeechSynthesisUtterance(sentence);
      const voice = pickVoice();
      if (voice) u.voice = voice;
      u.rate = 1;
      const sync = (charIndex) => {
        speech.clockStart = performance.now() / 1000 - speech.charTimes[Math.min(start + charIndex, text.length - 1)];
        speech.active = true;
        if (!begun) { begun = true; begin(); }
      };
      u.onstart = () => sync(0);
      u.onboundary = (e) => sync(e.charIndex || 0);
      if (i === sentences.length - 1) u.onend = u.onerror = finish;
      speechSynthesis.speak(u);
    });
  });
}

function stopSpeaking() {
  speechToken++;
  if (window.speechSynthesis) speechSynthesis.cancel();
  voiceAudio.pause();
  speech.active = false;
  if (endSpeech) endSpeech();
}

muteBtn.addEventListener("click", () => {
  muted = !muted;
  muteBtn.setAttribute("aria-pressed", String(!muted));
  $("muteState").textContent = muted ? "off" : "on";
  if (muted) stopSpeaking();
});

addEventListener("keydown", (e) => { if (e.key === "Escape" && speaking) stopSpeaking(); });
screen.addEventListener("click", () => { if (speaking) stopSpeaking(); });

// ================= listening =================
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null, listening = false, conversation = false, heard = false, silentRestarts = 0;

const MIC_ERRORS = {
  "not-allowed": "Your microphone is blocked. Allow it in the address bar, or type your question instead.",
  "service-not-allowed": "Voice input isn't available in this browser. Type your question instead.",
  "audio-capture": "I can't find a microphone. Type your question instead.",
  "network": "Voice input needs an internet connection. Type your question instead.",
};

function setConversation(on) {
  conversation = on;
  convoBtn.setAttribute("aria-pressed", String(on));
  $("convoState").textContent = on ? "on" : "off";
}

if (!Recognition) {
  micBtn.hidden = true;
  convoBtn.hidden = true;
} else {
  rec = new Recognition();
  rec.lang = "en-US";
  rec.interimResults = false;
  rec.onresult = (e) => {
    heard = true;
    silentRestarts = 0;
    ask(e.results[0][0].transcript);
  };
  rec.onerror = (e) => {
    const message = MIC_ERRORS[e.error];
    if (!message) return; // "no-speech" and "aborted" are handled in onend
    setConversation(false);
    showAnswer("", message);
  };
  rec.onend = () => {
    listening = false;
    micBtn.classList.remove("listening");
    micBtn.setAttribute("aria-label", "Ask out loud");
    if (busy || speaking) return;
    // Chrome stops listening after a few seconds of silence; keep going in hands-free mode.
    if (conversation && !heard) {
      if (++silentRestarts > 2) {
        setConversation(false);
        silentRestarts = 0;
        setStatus("paused");
        return;
      }
      listen();
      return;
    }
    setStatus("live");
  };
  micBtn.addEventListener("click", () => (listening ? rec.stop() : listen()));
  convoBtn.addEventListener("click", () => {
    setConversation(!conversation);
    silentRestarts = 0;
    if (conversation) listen(); else if (listening) rec.stop();
  });
}

function listen() {
  if (!rec || listening) return;
  stopSpeaking();
  heard = false;
  listening = true;
  micBtn.classList.add("listening");
  micBtn.setAttribute("aria-label", "Stop listening");
  setStatus("listening");
  try { rec.start(); } catch { listening = false; }
}

// ================= conversation =================
const STORE = "ahmed-hologram-chat";
let history = [];
try { history = JSON.parse(sessionStorage.getItem(STORE)) || []; } catch { history = []; }
if (history.length % 2) history.pop();
let busy = false;

function saveHistory() {
  try { sessionStorage.setItem(STORE, JSON.stringify(history.slice(-12))); } catch {}
}

// Puts a new question and answer in the lower third, wiping the bar in like a broadcast graphic.
function showAnswer(question, answer) {
  captionQ.hidden = !question;
  captionQ.textContent = question ? "Q: " + question : "";
  captionA.textContent = answer;
  caption.classList.add("wipe");
  caption.getBoundingClientRect();
  caption.classList.remove("wipe");
  if (answer && answer !== "…") announce.textContent = answer;
}

const QUESTIONS = [
  "What are you studying?",
  "What's your favourite project?",
  "What roles are you looking for?",
  "Tell me about your internship at SociaLink Rx",
  "How did the sports referee model work?",
  "How does TACTI detect a move?",
  "What tools do you use most?",
];

function cue(label, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "cue";
  b.textContent = label;
  b.addEventListener("click", onClick);
  return b;
}

function cueLink(label, href) {
  const a = document.createElement("a");
  a.className = "cue go";
  a.textContent = label;
  a.href = href;
  if (!href.startsWith("#")) { a.target = "_blank"; a.rel = "noopener"; }
  return a;
}

// Before the first answer: three starter questions. After: two unasked questions
// plus the ways into the rest of the site.
function renderCues(retry) {
  const asked = new Set(history.filter((m) => m.role === "user").map((m) => m.content));
  const fresh = QUESTIONS.filter((q) => !asked.has(q));
  cuesEl.replaceChildren();
  if (retry) cuesEl.appendChild(cue("Try that again", () => ask(retry)));
  if (!history.length) {
    fresh.slice(0, 3).forEach((q) => cuesEl.appendChild(cue(q, () => ask(q))));
    return;
  }
  fresh.slice(0, 2).forEach((q) => cuesEl.appendChild(cue(q, () => ask(q))));
  cuesEl.appendChild(cueLink("See the projects", "#yyz"));
  cuesEl.appendChild(cueLink("Open the resume", RESUME_URL));
  cuesEl.appendChild(cueLink("Email Ahmed", "mailto:" + EMAIL));
}

function setAskMode(mode) {
  askBtn.textContent = mode === "stop" ? "Stop" : "Ask";
  askBtn.dataset.mode = mode;
}

function setBusy(on) {
  busy = on;
  askBtn.disabled = on;
  input.readOnly = on;
  input.placeholder = on ? "Thinking…" : "Ask a question";
}

async function ask(question) {
  question = question.trim();
  if (busy || !question) return false;
  stopSpeaking();
  setBusy(true);
  thinking = true;
  history.push({ role: "user", content: question });
  showAnswer(question, "…");
  setStatus("thinking");

  let reply = null, failure = null;
  try {
    const res = await fetch(WORKER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: history }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.reply) reply = data.reply;
    else failure = data.reply || `Something went wrong on my end. Try again, or email me at ${EMAIL}.`;
    offline = false;
  } catch {
    offline = true;
    failure = `I can't connect right now. Try again in a moment, or email me at ${EMAIL}.`;
  }
  setBusy(false);

  if (failure) {
    thinking = false;
    // Keep failures out of the conversation the AI sees.
    history.pop();
    showAnswer(question, failure);
    setStatus("live");
    renderCues(question);
    return true;
  }

  history.push({ role: "assistant", content: reply });
  saveHistory();
  renderCues();
  captionA.textContent = "";
  announce.textContent = reply;
  await speak(reply, () => { thinking = false; setStatus("speaking"); });
  thinking = false;
  if (listening || busy) return true;
  setStatus("live");
  if (conversation) listen();
  return true;
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (askBtn.dataset.mode === "stop") { stopSpeaking(); return; }
  const q = input.value;
  if (!q.trim() || busy) return;
  input.value = "";
  if (!(await ask(q))) input.value = q;
});

document.querySelector("[data-focus-ask]")?.addEventListener("click", () => {
  setTimeout(() => input.focus({ preventScroll: true }), 300);
});

// Restore this tab's last exchange (e.g. after opening a case study and coming back).
if (history.length >= 2) {
  const last = history.length - 2;
  captionQ.hidden = false;
  captionQ.textContent = "Q: " + history[last].content;
  captionA.textContent = history[last + 1].content;
}
renderCues();
setStatus("live");

// ================= masthead, copy email =================
const masthead = $("masthead");
const sentinel = document.createElement("div");
sentinel.style.cssText = "position:absolute;top:0;height:1px;width:1px";
document.body.prepend(sentinel);
new IntersectionObserver(([entry]) => masthead.classList.toggle("scrolled", !entry.isIntersecting)).observe(sentinel);

const copyBtn = $("copyEmail");
copyBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(EMAIL);
    copyBtn.textContent = "Copied";
  } catch {
    copyBtn.textContent = EMAIL;
  }
  setTimeout(() => { copyBtn.textContent = "Copy email"; }, 2000);
});
