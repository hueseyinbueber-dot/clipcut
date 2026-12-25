// ClipCut — simple in-browser cut / merge / text-overlay video editor.
// All processing happens locally via ffmpeg.wasm. Nothing is uploaded anywhere.

import { FFmpeg } from "./vendor/ffmpeg/esm/index.js";
import { fetchFile, toBlobURL } from "./vendor/util/esm/index.js";

/* ---------------------------------------------------------------------- */
/* State                                                                  */
/* ---------------------------------------------------------------------- */

let clips = [];     // { id, file, url, name, duration, width, height, start, end }
let texts = [];     // { id, text, start, end, position, color, size, box }
let bgAudio = null; // { id, file, url, name, duration, volume } — optional background track
let nextId = 1;
let selectedClipId = null; // currently selected clip segment (tap-to-select, CapCut-style)

const masterAudioEl = new Audio();
masterAudioEl.loop = true;
masterAudioEl.preload = "auto";

let ffmpeg = null;
let ffmpegReady = false;

/* ---------------------------------------------------------------------- */
/* DOM refs                                                               */
/* ---------------------------------------------------------------------- */

const $ = (sel) => document.querySelector(sel);

const fileInput = $("#file-input");
const dropzone = $("#dropzone");
const landingEl = $("#landing");
const editorEl = $("#editor");
const closeBtn = $("#close-btn");
const masterPreview = $("#master-preview");
const masterVideo = $("#master-video");
const masterEmpty = $("#master-empty");
const masterPlayBtn = $("#master-play-btn");
const masterTimeEl = $("#master-time");
const timelineRulerScroll = $("#timeline-ruler-scroll");
const timelineRuler = $("#timeline-ruler");
const timelineScroll = $("#timeline-scroll");
const timelineTrack = $("#timeline-track");
const segmentsLayer = $("#segments-layer");
const timelinePlayhead = $("#timeline-playhead");
const clipActionBar = $("#clip-action-bar");
const splitClipBtn = $("#split-clip-btn");
const deleteClipBtn = $("#delete-clip-btn");
const audioInput = $("#audio-input");
const audioQuickrow = $("#audio-quickrow");
const panelAudio = $("#panel-audio");
const audioTrackNameEl = $("#audio-track-name");
const audioRemoveBtn = $("#audio-remove-btn");
const audioVolumeInput = $("#audio-volume");
const audioVolumeLabel = $("#audio-volume-label");
const textQuickrow = $("#text-quickrow");
const panelText = $("#panel-text");
const textListEl = $("#text-list");
const addTextBtn = $("#add-text-btn");
const addTextMoreBtn = $("#add-text-more-btn");
const exportBtn = $("#export-btn");
const qualitySelect = $("#quality-select");
const crfSelect = $("#crf-select");
const progressWrap = $("#progress-wrap");
const progressFill = $("#progress-fill");
const progressLabel = $("#progress-label");
const resultEl = $("#result");
const resultVideo = $("#result-video");
const downloadLink = $("#download-link");

/* ---------------------------------------------------------------------- */
/* Helpers                                                                */
/* ---------------------------------------------------------------------- */

function fmtTime(sec) {
  if (!isFinite(sec)) return "0:00";
  const m = Math.floor(sec / 60);
  const s = (sec % 60).toFixed(1).padStart(4, "0");
  return `${m}:${s}`;
}

function loadVideoMeta(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.preload = "metadata";
    v.muted = true;
    v.src = url;
    v.onloadedmetadata = () => {
      resolve({
        url,
        duration: v.duration,
        width: v.videoWidth || 1920,
        height: v.videoHeight || 1080,
      });
    };
    v.onerror = () => reject(new Error("Video konnte nicht gelesen werden: " + file.name));
  });
}

function escDrawtext(s) {
  return String(s)
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/:/g, "\\:")
    .replace(/%/g, "%%");
}

function updateEditorVisibility() {
  const hasClips = clips.length > 0;
  landingEl.hidden = hasClips;
  editorEl.hidden = !hasClips;
}

function updateAudioUI() {
  const has = !!bgAudio;
  audioQuickrow.hidden = has;
  panelAudio.hidden = !has;
  if (has) {
    audioTrackNameEl.textContent = bgAudio.name;
    audioVolumeInput.value = String(bgAudio.volume);
    audioVolumeLabel.textContent = String(bgAudio.volume);
  }
}

function updateTextUI() {
  const has = texts.length > 0;
  textQuickrow.hidden = has;
  panelText.hidden = !has;
}

function totalDuration() {
  return clips.reduce((sum, c) => sum + Math.max(0, c.end - c.start), 0);
}

/* ---------------------------------------------------------------------- */
/* File intake                                                            */
/* ---------------------------------------------------------------------- */

async function addFiles(fileList) {
  const files = Array.from(fileList).filter((f) => f.type.startsWith("video/"));
  for (const file of files) {
    try {
      const meta = await loadVideoMeta(file);
      const clip = {
        id: nextId++,
        file,
        url: meta.url,
        name: file.name,
        duration: meta.duration,
        width: meta.width,
        height: meta.height,
        start: 0,
        end: meta.duration,
        filmstripURL: null,
      };
      clips.push(clip);
      updateEditorVisibility();
      renderTimeline();
      // Generate the filmstrip thumbnail in the background, then re-layout
      // once it's ready (layout alone is cheap — no DOM rebuild needed).
      generateFilmstrip(clip)
        .then(() => layoutTimeline())
        .catch(() => {});
    } catch (err) {
      alert(err.message);
    }
  }
  updateEditorVisibility();
  renderTimeline();
}

fileInput.addEventListener("change", (e) => {
  if (e.target.files.length) addFiles(e.target.files);
  e.target.value = "";
});

["dragenter", "dragover"].forEach((evt) =>
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  })
);
["dragleave", "drop"].forEach((evt) =>
  dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
  })
);
dropzone.addEventListener("drop", (e) => {
  if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
});

/* ---- Close button: discard the whole project and go back to upload ---- */

closeBtn.addEventListener("click", () => {
  if (clips.length && !confirm("Projekt verwerfen? Alle Clips, Audio und Texte gehen verloren.")) return;
  pauseMaster();
  clips.forEach((c) => URL.revokeObjectURL(c.url));
  clips = [];
  texts = [];
  if (bgAudio) {
    masterAudioEl.pause();
    masterAudioEl.removeAttribute("src");
    URL.revokeObjectURL(bgAudio.url);
    bgAudio = null;
  }
  renderTimeline();
  renderTexts();
  updateAudioUI();
  updateEditorVisibility();
  resultEl.hidden = true;
  progressWrap.hidden = true;
});

/* ---------------------------------------------------------------------- */
/* Master timeline (combined live preview + trim + reorder)               */
/* ---------------------------------------------------------------------- */
/*
 * Design: a single reused <video> (#master-video) plays through all clips
 * back-to-back, exactly like the final export will look. A horizontal
 * timeline below it shows one segment per clip, positioned/sized by a fixed
 * pixel-per-second scale so trimming and reordering are simple pixel math.
 *
 * Every clip gets a filmstrip thumbnail (a small sprite of a few frames)
 * generated once, covering the FULL clip duration. The segment box only
 * ever shows exactly its *trimmed* width/time range by scaling & positioning
 * that filmstrip image as a CSS background — so trimming never needs to
 * regenerate frames, it just updates background-size/position + box width.
 */

const PPS = 50; // pixels per second on the timeline
const MIN_CLIP_SEC = 0.2; // smallest allowed trimmed length
const FILMSTRIP_TILE_W = 80;
const FILMSTRIP_TILE_H = 45;

let masterGlobalTime = 0;
let masterPlaying = false;
let masterCurrentClipIdx = -1;
let masterRafId = null;
let cumulativeStarts = []; // [idx] -> seconds where that clip's trimmed range starts on the global timeline

function seekVideoTo(video, t) {
  return new Promise((resolve) => {
    function onSeeked() {
      video.removeEventListener("seeked", onSeeked);
      resolve();
    }
    video.addEventListener("seeked", onSeeked);
    video.currentTime = Math.max(0, Math.min(t, (video.duration || t) - 0.03));
  });
}

async function generateFilmstrip(clip) {
  const frameCount = Math.max(2, Math.min(8, Math.round(clip.duration / 2)));
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = clip.url;
  await new Promise((resolve, reject) => {
    video.onloadedmetadata = resolve;
    video.onerror = () => reject(new Error("filmstrip meta failed"));
  });

  const canvas = document.createElement("canvas");
  canvas.width = FILMSTRIP_TILE_W * frameCount;
  canvas.height = FILMSTRIP_TILE_H;
  const ctx = canvas.getContext("2d");

  for (let i = 0; i < frameCount; i++) {
    const t = (clip.duration * (i + 0.5)) / frameCount;
    try {
      await seekVideoTo(video, t);
      const vw = video.videoWidth || 16;
      const vh = video.videoHeight || 9;
      const srcAspect = vw / vh;
      const dstAspect = FILMSTRIP_TILE_W / FILMSTRIP_TILE_H;
      let sx, sy, sw, sh;
      if (srcAspect > dstAspect) {
        sh = vh;
        sw = vh * dstAspect;
        sx = (vw - sw) / 2;
        sy = 0;
      } else {
        sw = vw;
        sh = vw / dstAspect;
        sx = 0;
        sy = (vh - sh) / 2;
      }
      ctx.drawImage(video, sx, sy, sw, sh, i * FILMSTRIP_TILE_W, 0, FILMSTRIP_TILE_W, FILMSTRIP_TILE_H);
    } catch {
      // skip a frame that failed to seek rather than aborting the whole strip
    }
  }

  clip.filmstripURL = canvas.toDataURL("image/jpeg", 0.7);
  // NOTE: do NOT revoke video.src here — it's clip.url, the same blob URL the
  // master preview and the rest of the app reuse for this clip's whole lifetime.
  video.src = "";
}

/* ---- Full rebuild: called when clips are added/removed/reordered ---- */

function renderTimeline() {
  segmentsLayer.innerHTML = "";

  if (!clips.length) {
    masterEmpty.hidden = false;
    masterVideo.removeAttribute("src");
    masterVideo.removeAttribute("data-clip-id");
    masterPreview.style.removeProperty("--ar-w");
    masterPreview.style.removeProperty("--ar-h");
    masterGlobalTime = 0;
    masterTimeEl.textContent = "0:00.0 / 0:00.0";
    applyTimelineTransform();
    timelineTrack.style.width = "0px";
    timelineRuler.innerHTML = "";
    timelineRuler.style.width = "0px";
    masterAudioEl.pause();
    masterAudioEl.currentTime = 0;
    selectedClipId = null;
    updateClipActionBar();
    return;
  }
  masterEmpty.hidden = true;

  if (!clips.some((c) => c.id === selectedClipId)) selectedClipId = null;

  clips.forEach((clip) => {
    const seg = document.createElement("div");
    seg.className = "clip-segment";
    if (clip.id === selectedClipId) seg.classList.add("selected");
    seg.dataset.clipId = String(clip.id);
    seg.innerHTML = `
      <div class="segment-handle left" title="Anfang ziehen"></div>
      <div class="segment-handle right" title="Ende ziehen"></div>
      <div class="segment-top-row">
        <button type="button" class="segment-drag-handle" title="Ziehen zum Umsortieren">⠿</button>
        <button type="button" class="segment-remove" title="Entfernen">✕</button>
      </div>
      <div class="segment-label"></div>
    `;
    wireSegmentInteractions(seg, clip);
    segmentsLayer.appendChild(seg);
  });

  layoutTimeline();
  updateClipActionBar();
  if (!masterPlaying) {
    masterGlobalTime = Math.min(masterGlobalTime, totalDuration());
    seekMasterTo(masterGlobalTime, { resumePlaying: false });
  }
}

/* ---- Clip selection (tap a clip to select it, CapCut-style) + the
   contextual action bar (Teilen/Löschen) that appears for the selection ---- */

function selectClip(id) {
  selectedClipId = id;
  Array.from(segmentsLayer.children).forEach((el) => {
    el.classList.toggle("selected", Number(el.dataset.clipId) === id);
  });
  updateClipActionBar();
}

function updateClipActionBar() {
  clipActionBar.hidden = selectedClipId == null;
}

function deleteClip(id) {
  clips = clips.filter((c) => c.id !== id);
  if (selectedClipId === id) selectedClipId = null;
  updateEditorVisibility();
  renderTimeline();
}

/* ---- Cheap re-layout: called on every drag tick (no DOM rebuild) ---- */

function layoutTimeline() {
  if (!clips.length) return;
  let cum = 0;
  cumulativeStarts = [];
  clips.forEach((clip, idx) => {
    cumulativeStarts[idx] = cum;
    const trimmed = Math.max(0.03, clip.end - clip.start);
    const seg = segmentsLayer.children[idx];
    if (seg) {
      seg.style.left = cum * PPS + "px";
      seg.style.width = trimmed * PPS + "px";
      if (clip.filmstripURL) {
        seg.style.backgroundImage = `url(${clip.filmstripURL})`;
        seg.style.backgroundSize = `${Math.max(0.2, clip.duration) * PPS}px 100%`;
        seg.style.backgroundPositionX = -(clip.start * PPS) + "px";
      }
      const label = seg.querySelector(".segment-label");
      if (label) label.textContent = `${fmtTime(trimmed)} · ${clip.name}`;
    }
    cum += trimmed;
  });
  const total = Math.max(cum, 0.1);
  timelineTrack.style.width = total * PPS + 4 + "px";
  masterTimeEl.textContent = `${fmtTime(Math.min(masterGlobalTime, total))} / ${fmtTime(total)}`;
  renderRuler(total);
  applyTimelineTransform();
}

/* ---- CapCut-style scrubbing: the playhead is a fixed vertical line pinned
   at the horizontal center of the timeline viewport (#timeline-playhead,
   positioned via pure CSS), and the filmstrip + ruler are what move — shifted
   left/right together by this transform so that the clip's current-time
   point always lands exactly under that fixed line. This is driven entirely
   by masterGlobalTime (no native scrollLeft involved), so every place that
   changes masterGlobalTime must call this afterwards to keep the picture in
   sync. Dragging the filmstrip (see the pointer handlers below) just changes
   masterGlobalTime and calls seekMasterTo, which already calls this. ---- */

function applyTimelineTransform() {
  const offsetPx = masterGlobalTime * PPS;
  const tx = `translateX(calc(50% - ${offsetPx}px))`;
  timelineTrack.style.transform = tx;
  timelineRuler.style.transform = tx;
}

/* ---- Ruler: a row of timecodes above the filmstrip, kept in horizontal
   sync with the filmstrip via the shared transform above. ---- */

function fmtRulerTime(t) {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function renderRuler(total) {
  timelineRuler.style.width = total * PPS + 4 + "px";
  // Pick the smallest power-of-two-ish interval (in seconds) whose on-screen
  // spacing is still wide enough for labels not to overlap.
  let interval = 1;
  while (interval * PPS < 46) interval *= 2;
  const marks = [];
  for (let t = 0; t <= total + 0.001; t += interval) marks.push(t);
  timelineRuler.innerHTML = marks
    .map((t) => `<span class="ruler-tick" style="left:${(t * PPS).toFixed(1)}px">${fmtRulerTime(t)}</span>`)
    .join("");
}

/* ---- Per-segment interactions: trim handles, reorder-drag, remove ---- */

function wireSegmentInteractions(seg, clip) {
  const leftHandle = seg.querySelector(".segment-handle.left");
  const rightHandle = seg.querySelector(".segment-handle.right");
  const dragHandle = seg.querySelector(".segment-drag-handle");
  const removeBtn = seg.querySelector(".segment-remove");

  function startTrim(side, handleEl) {
    return (e) => {
      e.preventDefault();
      e.stopPropagation();
      pauseMaster();
      const startX = e.clientX;
      const initStart = clip.start;
      const initEnd = clip.end;
      handleEl.setPointerCapture(e.pointerId);

      function onMove(ev) {
        const deltaSec = (ev.clientX - startX) / PPS;
        if (side === "left") {
          clip.start = Math.min(Math.max(0, initStart + deltaSec), clip.end - MIN_CLIP_SEC);
        } else {
          clip.end = Math.max(Math.min(clip.duration, initEnd + deltaSec), clip.start + MIN_CLIP_SEC);
        }
        layoutTimeline();
        previewClipAt(clip, side === "left" ? clip.start : clip.end);
      }
      function onUp(ev) {
        try {
          handleEl.releasePointerCapture(ev.pointerId);
        } catch {}
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      }
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    };
  }
  leftHandle.addEventListener("pointerdown", startTrim("left", leftHandle));
  rightHandle.addEventListener("pointerdown", startTrim("right", rightHandle));

  removeBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    deleteClip(clip.id);
  });

  dragHandle.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    e.stopPropagation();
    pauseMaster();
    dragHandle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startIdx = clips.findIndex((c) => c.id === clip.id);
    const snapshot = clips.map((c, i) => {
      const el = segmentsLayer.children[i];
      return { left: parseFloat(el.style.left) || 0, width: parseFloat(el.style.width) || 0 };
    });
    let targetIdx = startIdx;
    seg.classList.add("reordering");

    function onMove(ev) {
      const dx = ev.clientX - startX;
      seg.style.transform = `translateX(${dx}px)`;
      const draggedCenter = snapshot[startIdx].left + snapshot[startIdx].width / 2 + dx;
      let newIdx = snapshot.findIndex((s) => draggedCenter < s.left + s.width / 2);
      if (newIdx === -1) newIdx = snapshot.length - 1;
      targetIdx = newIdx;
      Array.from(segmentsLayer.children).forEach((el, i) => el.classList.toggle("drop-target", i === targetIdx && i !== startIdx));
    }
    function onUp(ev) {
      try {
        dragHandle.releasePointerCapture(ev.pointerId);
      } catch {}
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      seg.style.transform = "";
      seg.classList.remove("reordering");
      Array.from(segmentsLayer.children).forEach((el) => el.classList.remove("drop-target"));
      if (targetIdx !== startIdx) {
        const [moved] = clips.splice(startIdx, 1);
        clips.splice(targetIdx, 0, moved);
        renderTimeline();
      }
    }
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  });
}

/* ---- Scrubbing: drag the filmstrip itself left/right under the fixed
   center playhead, like CapCut's "film reel" scrubber — dragging right
   reveals earlier footage (time decreases), dragging left reveals later
   footage (time increases). This reads as a direct, precise swipe gesture
   instead of having to land a tap on one exact pixel. A plain tap (no drag)
   on a clip instead *selects* it, revealing the Teilen/Löschen action bar.
   We distinguish "tap" from "drag" by movement distance, deciding only on
   pointerup so a drag that starts on a clip can still scrub normally.
   Handlers are on #timeline-scroll (the viewport), not #timeline-track (the
   content being transformed), so dragging still works over any empty margin
   before the first / after the last clip within the visible viewport. ---- */

let dragStartX = null;
let dragStartTime = 0;
let dragMoved = false;

timelineScroll.addEventListener("pointerdown", (e) => {
  if (e.target.closest(".segment-handle, .segment-drag-handle, .segment-remove")) return;
  if (!clips.length) return;
  pauseMaster();
  dragStartX = e.clientX;
  dragStartTime = masterGlobalTime;
  dragMoved = false;
  timelineScroll.setPointerCapture(e.pointerId);
  timelineScroll.classList.add("panning");
});
timelineScroll.addEventListener("pointermove", (e) => {
  if (dragStartX == null) return;
  const dx = e.clientX - dragStartX;
  if (!dragMoved && Math.abs(dx) > 4) dragMoved = true;
  if (dragMoved) {
    const t = Math.max(0, Math.min(totalDuration(), dragStartTime - dx / PPS));
    masterGlobalTime = t;
    seekMasterTo(t, { resumePlaying: false });
  }
});
timelineScroll.addEventListener("pointerup", (e) => {
  try {
    timelineScroll.releasePointerCapture(e.pointerId);
  } catch {}
  timelineScroll.classList.remove("panning");
  if (!dragMoved) {
    // A plain tap, not a drag: select the clip under the pointer (or
    // deselect if it somehow missed every segment) instead of seeking.
    const hit = document.elementFromPoint(e.clientX, e.clientY);
    const segEl = hit && hit.closest(".clip-segment");
    selectClip(segEl ? Number(segEl.dataset.clipId) : null);
  }
  dragStartX = null;
});

// "Teilen" (Split): splits the selected clip exactly at the current
// playhead position, like CapCut's select-then-split tool — rather than
// guessing a split point from where you clicked.
splitClipBtn.addEventListener("click", () => {
  const idx = clips.findIndex((c) => c.id === selectedClipId);
  if (idx === -1) return;
  const clip = clips[idx];
  const splitAt = clip.start + (masterGlobalTime - cumulativeStarts[idx]);
  if (splitAt <= clip.start + MIN_CLIP_SEC || splitAt >= clip.end - MIN_CLIP_SEC) return;
  pauseMaster();
  const newClip = { ...clip, id: nextId++, start: splitAt };
  clip.end = splitAt;
  clips.splice(idx + 1, 0, newClip);
  selectedClipId = null;
  renderTimeline();
});

deleteClipBtn.addEventListener("click", () => {
  if (selectedClipId != null) deleteClip(selectedClipId);
});

/* ---- Master preview playback engine ---- */

function clipAtGlobalTime(t) {
  let cum = 0;
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    const trimmed = Math.max(0.03, clip.end - clip.start);
    const isLast = i === clips.length - 1;
    if (t < cum + trimmed || isLast) {
      const localTime = clip.start + Math.max(0, Math.min(trimmed, t - cum));
      return { clip, idx: i, localTime };
    }
    cum += trimmed;
  }
  return null;
}

// Match the preview box's own shape to the clip being shown (portrait phone
// video gets a tall/narrow box, landscape gets a wide one) instead of forcing
// everything into a fixed 16:9 frame with big black bars.
function updatePreviewAspect(clip) {
  if (!clip || !clip.width || !clip.height) return;
  masterPreview.style.setProperty("--ar-w", clip.width);
  masterPreview.style.setProperty("--ar-h", clip.height);
}

function previewClipAt(clip, localTime) {
  pauseMaster();
  const idx = clips.indexOf(clip);
  if (idx === -1) return;
  masterCurrentClipIdx = idx;
  updatePreviewAspect(clip);
  const setTime = () => {
    masterVideo.currentTime = localTime;
  };
  if (masterVideo.dataset.clipId !== String(clip.id)) {
    masterVideo.src = clip.url;
    masterVideo.dataset.clipId = String(clip.id);
    masterVideo.addEventListener("loadedmetadata", setTime, { once: true });
  } else {
    setTime();
  }
  const cum = cumulativeStarts[idx] ?? 0;
  masterGlobalTime = cum + Math.max(0, localTime - clip.start);
  const total = totalDuration();
  masterTimeEl.textContent = `${fmtTime(masterGlobalTime)} / ${fmtTime(total)}`;
  applyTimelineTransform();
}

function seekMasterTo(globalTime, { resumePlaying } = {}) {
  const hit = clipAtGlobalTime(globalTime);
  if (!hit) return;
  masterCurrentClipIdx = hit.idx;
  updatePreviewAspect(hit.clip);
  const applySeek = () => {
    masterVideo.currentTime = hit.localTime;
    if (resumePlaying) tryPlayMaster();
  };
  if (masterVideo.dataset.clipId !== String(hit.clip.id)) {
    masterVideo.src = hit.clip.url;
    masterVideo.dataset.clipId = String(hit.clip.id);
    masterVideo.addEventListener("loadedmetadata", applySeek, { once: true });
  } else if (masterVideo.readyState >= 1) {
    applySeek();
  } else {
    masterVideo.addEventListener("loadedmetadata", applySeek, { once: true });
  }
  updateMasterUI(globalTime);
  syncBgAudioTime(globalTime);
}

function syncBgAudioTime(globalTime) {
  if (!bgAudio || !(bgAudio.duration > 0)) return;
  masterAudioEl.currentTime = Math.max(0, globalTime) % bgAudio.duration;
}

function updateMasterUI(t) {
  const total = totalDuration();
  masterTimeEl.textContent = `${fmtTime(Math.max(0, t))} / ${fmtTime(total)}`;
  // The fixed-center-playhead transform (applyTimelineTransform) always keeps
  // the current time centered, so no separate auto-scroll-near-edges logic
  // is needed here anymore — it was only ever working around the old
  // moving-playhead-on-a-static-filmstrip design.
  applyTimelineTransform();
}

function tryPlayMaster() {
  // Browsers can block autoplay-with-sound once the call is no longer in the
  // same synchronous tick as the user gesture (e.g. after a loadedmetadata
  // callback). Retry muted so the preview always starts playing visually.
  masterVideo.muted = false;
  return masterVideo.play().catch(() => {
    masterVideo.muted = true;
    return masterVideo.play().catch(() => {});
  });
}

function playMaster() {
  if (!clips.length) return;
  masterPlaying = true;
  masterPlayBtn.textContent = "⏸";
  if (masterGlobalTime >= totalDuration() - 0.02) masterGlobalTime = 0;
  seekMasterTo(masterGlobalTime, { resumePlaying: true });
  if (bgAudio) {
    syncBgAudioTime(masterGlobalTime);
    masterAudioEl.play().catch(() => {});
  }
  cancelAnimationFrame(masterRafId);
  masterRafId = requestAnimationFrame(masterTick);
}

function pauseMaster() {
  if (!masterPlaying) return;
  masterPlaying = false;
  masterPlayBtn.textContent = "▶";
  masterVideo.pause();
  masterAudioEl.pause();
  cancelAnimationFrame(masterRafId);
}

function masterTick() {
  if (!masterPlaying) return;
  const clip = clips[masterCurrentClipIdx];
  if (clip) {
    const cum = cumulativeStarts[masterCurrentClipIdx] ?? 0;
    masterGlobalTime = cum + Math.max(0, masterVideo.currentTime - clip.start);
    if (masterVideo.currentTime >= clip.end - 0.015) {
      if (masterCurrentClipIdx < clips.length - 1) {
        masterCurrentClipIdx++;
        const nextClip = clips[masterCurrentClipIdx];
        updatePreviewAspect(nextClip);
        syncBgAudioTime(masterGlobalTime);
        masterVideo.src = nextClip.url;
        masterVideo.dataset.clipId = String(nextClip.id);
        masterVideo.addEventListener(
          "loadedmetadata",
          () => {
            masterVideo.currentTime = nextClip.start;
            if (masterPlaying) tryPlayMaster();
          },
          { once: true }
        );
      } else {
        masterGlobalTime = totalDuration();
        pauseMaster();
      }
    }
  }
  updateMasterUI(masterGlobalTime);
  if (masterPlaying) masterRafId = requestAnimationFrame(masterTick);
}

masterPlayBtn.addEventListener("click", () => {
  if (masterPlaying) pauseMaster();
  else playMaster();
});
masterVideo.addEventListener("ended", () => {
  if (masterCurrentClipIdx >= clips.length - 1) {
    masterGlobalTime = totalDuration();
    pauseMaster();
    updateMasterUI(masterGlobalTime);
  }
});

/* ---------------------------------------------------------------------- */
/* Text overlay list                                                      */
/* ---------------------------------------------------------------------- */

function addTextEntry() {
  texts.push({
    id: nextId++,
    text: "Dein Text hier",
    start: 0,
    end: Math.min(3, totalDuration() || 3),
    position: "bottom",
    color: "#ffffff",
    size: "medium",
    box: true,
  });
  renderTexts();
}

function renderTexts() {
  updateTextUI();
  textListEl.innerHTML = "";
  texts.forEach((t) => {
    const card = document.createElement("div");
    card.className = "text-card";
    card.innerHTML = `
      <div class="text-card-row">
        <input type="text" class="t-text" value="${t.text.replace(/"/g, "&quot;")}" placeholder="Text eingeben…">
        <button type="button" class="text-remove" title="Entfernen">✕</button>
      </div>
      <div class="text-card-row">
        <div class="field-group">
          <label>Start (s)</label>
          <input type="number" class="t-start" min="0" step="0.1" value="${t.start}" style="width:80px">
        </div>
        <div class="field-group">
          <label>Ende (s)</label>
          <input type="number" class="t-end" min="0" step="0.1" value="${t.end}" style="width:80px">
        </div>
        <div class="field-group">
          <label>Position</label>
          <select class="t-position">
            <option value="top" ${t.position === "top" ? "selected" : ""}>Oben</option>
            <option value="middle" ${t.position === "middle" ? "selected" : ""}>Mitte</option>
            <option value="bottom" ${t.position === "bottom" ? "selected" : ""}>Unten</option>
          </select>
        </div>
        <div class="field-group">
          <label>Größe</label>
          <select class="t-size">
            <option value="small" ${t.size === "small" ? "selected" : ""}>Klein</option>
            <option value="medium" ${t.size === "medium" ? "selected" : ""}>Mittel</option>
            <option value="large" ${t.size === "large" ? "selected" : ""}>Groß</option>
          </select>
        </div>
        <div class="field-group">
          <label>Farbe</label>
          <input type="color" class="t-color" value="${t.color}">
        </div>
        <div class="field-group">
          <label><input type="checkbox" class="t-box" ${t.box ? "checked" : ""}> Hintergrund</label>
        </div>
      </div>
    `;
    card.querySelector(".t-text").addEventListener("input", (e) => (t.text = e.target.value));
    card.querySelector(".t-start").addEventListener("input", (e) => (t.start = parseFloat(e.target.value) || 0));
    card.querySelector(".t-end").addEventListener("input", (e) => (t.end = parseFloat(e.target.value) || 0));
    card.querySelector(".t-position").addEventListener("change", (e) => (t.position = e.target.value));
    card.querySelector(".t-size").addEventListener("change", (e) => (t.size = e.target.value));
    card.querySelector(".t-color").addEventListener("input", (e) => (t.color = e.target.value));
    card.querySelector(".t-box").addEventListener("change", (e) => (t.box = e.target.checked));
    card.querySelector(".text-remove").addEventListener("click", () => {
      texts = texts.filter((x) => x.id !== t.id);
      renderTexts();
    });
    textListEl.appendChild(card);
  });
}

addTextBtn.addEventListener("click", addTextEntry);
addTextMoreBtn.addEventListener("click", addTextEntry);

/* ---------------------------------------------------------------------- */
/* Background audio track (optional, mixed in at export + live preview)   */
/* ---------------------------------------------------------------------- */

function loadAudioMeta(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const a = document.createElement("audio");
    a.preload = "metadata";
    a.src = url;
    a.onloadedmetadata = () => resolve({ url, duration: a.duration });
    a.onerror = () => reject(new Error("Audio konnte nicht gelesen werden: " + file.name));
  });
}

audioInput.addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const meta = await loadAudioMeta(file);
    if (bgAudio) URL.revokeObjectURL(bgAudio.url);
    bgAudio = { id: nextId++, file, url: meta.url, name: file.name, duration: meta.duration, volume: 100 };
    masterAudioEl.src = bgAudio.url;
    masterAudioEl.volume = Math.min(1, bgAudio.volume / 100);
    syncBgAudioTime(masterGlobalTime);
    if (masterPlaying) masterAudioEl.play().catch(() => {});
    updateAudioUI();
  } catch (err) {
    alert(err.message);
  }
});

audioRemoveBtn.addEventListener("click", () => {
  if (!bgAudio) return;
  masterAudioEl.pause();
  masterAudioEl.removeAttribute("src");
  URL.revokeObjectURL(bgAudio.url);
  bgAudio = null;
  updateAudioUI();
});

audioVolumeInput.addEventListener("input", (e) => {
  if (!bgAudio) return;
  bgAudio.volume = parseInt(e.target.value, 10) || 0;
  audioVolumeLabel.textContent = String(bgAudio.volume);
  masterAudioEl.volume = Math.min(1, bgAudio.volume / 100);
});

/* ---------------------------------------------------------------------- */
/* ffmpeg.wasm pipeline                                                    */
/* ---------------------------------------------------------------------- */

async function ensureFFmpeg(onLog) {
  if (ffmpegReady) return ffmpeg;
  ffmpeg = new FFmpeg();
  ffmpeg.on("log", ({ message }) => onLog && onLog(message));
  // GitHub Pages deployment: load the ffmpeg-core engine from jsDelivr instead
  // of self-hosting it (the ~33 MB core.wasm exceeds GitHub's 25MB file-upload
  // limit via the web uploader). See sw.js for how it's still precached for
  // offline use after the first visit.
  const baseURL = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.13.0/dist/esm";
  await ffmpeg.load({
    coreURL: await toBlobURL(`${baseURL}/ffmpeg-core.js`, "text/javascript"),
    wasmURL: await toBlobURL(`${baseURL}/ffmpeg-core.wasm`, "application/wasm"),
  });
  ffmpegReady = true;
  return ffmpeg;
}

function setProgress(ratio, label) {
  progressWrap.hidden = false;
  progressFill.style.width = `${Math.max(0, Math.min(100, ratio * 100))}%`;
  if (label) progressLabel.textContent = label;
}

function targetResolution() {
  const q = qualitySelect.value;
  if (q === "auto") {
    let best = clips[0];
    for (const c of clips) if (c.width * c.height > best.width * best.height) best = c;
    // keep even numbers (required by yuv420p)
    return [best.width - (best.width % 2), best.height - (best.height % 2)];
  }
  const h = parseInt(q, 10);
  const w = Math.round((h * 16) / 9);
  return [w - (w % 2), h - (h % 2)];
}

function buildDrawtextFilter(targetH) {
  if (!texts.length) return null;
  const fontSizePx = { small: 0.035, medium: 0.05, large: 0.075 };
  const parts = texts
    .filter((t) => t.text.trim() && t.end > t.start)
    .map((t) => {
      const size = Math.round(targetH * (fontSizePx[t.size] || 0.05));
      let y;
      if (t.position === "top") y = `h*0.08`;
      else if (t.position === "middle") y = `(h-text_h)/2`;
      else y = `h*0.92-text_h`;
      const boxArgs = t.box ? ":box=1:boxcolor=0x000000@0.45:boxborderw=16" : "";
      return (
        `drawtext=fontfile=font.ttf:text='${escDrawtext(t.text)}'` +
        `:x=(w-text_w)/2:y=${y}:fontsize=${size}:fontcolor=${t.color.replace("#", "0x")}` +
        `${boxArgs}:enable='between(t,${t.start},${t.end})'`
      );
    });
  return parts.length ? parts.join(",") : null;
}

async function runExport() {
  if (!clips.length) return;
  exportBtn.disabled = true;
  resultEl.hidden = true;
  setProgress(0, "Lade Video-Engine … (einmalig, ca. 30 MB)");

  try {
    const ff = await ensureFFmpeg((msg) => {
      // keep last ffmpeg log line visible for transparency
      // console.debug("[ffmpeg]", msg);
    });

    const crf = crfSelect.value;
    const [tw, th] = targetResolution();
    const scaleFilter = `scale=w=${tw}:h=${th}:force_original_aspect_ratio=decrease,pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`;

    const n = clips.length;
    const weightPerClip = texts.length ? 0.65 / n : 0.85 / n;
    let progress = 0;

    // 1) Trim + normalize each clip
    const segNames = [];
    for (let i = 0; i < n; i++) {
      const clip = clips[i];
      const inName = `in${i}.mp4`;
      const outName = `seg${i}.mp4`;
      const duration = Math.max(0.05, clip.end - clip.start);

      await ff.writeFile(inName, await fetchFile(clip.file));

      const handler = ({ progress: p }) => {
        setProgress(progress + Math.max(0, Math.min(1, p)) * weightPerClip, `Clip ${i + 1} von ${n} wird geschnitten …`);
      };
      ff.on("progress", handler);

      await ff.exec([
        "-ss", String(clip.start),
        "-i", inName,
        "-t", String(duration),
        "-vf", scaleFilter,
        "-r", "30",
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", crf,
        "-pix_fmt", "yuv420p",
        "-c:a", "aac",
        "-b:a", "192k",
        "-ar", "48000",
        outName,
      ]);

      ff.off("progress", handler);
      await ff.deleteFile(inName).catch(() => {});
      segNames.push(outName);
      progress += weightPerClip;
      setProgress(progress, `Clip ${i + 1} von ${n} fertig`);
    }

    // 2) Concat
    setProgress(progress, "Füge Clips zusammen …");
    const listContent = segNames.map((s) => `file '${s}'`).join("\n");
    await ff.writeFile("list.txt", new TextEncoder().encode(listContent));
    const mergedName = texts.length ? "merged.mp4" : "final.mp4";
    await ff.exec(["-f", "concat", "-safe", "0", "-i", "list.txt", "-c", "copy", mergedName]);
    for (const s of segNames) await ff.deleteFile(s).catch(() => {});
    progress += 0.15;
    setProgress(progress, "Clips zusammengefügt");

    // 3) Text overlays (final re-encode pass)
    let finalName = mergedName;
    const drawtextFilter = buildDrawtextFilter(th);
    if (drawtextFilter) {
      setProgress(progress, "Füge Text hinzu …");
      const fontBytes = await fetchFile("./assets/font.ttf");
      await ff.writeFile("font.ttf", fontBytes);

      const handler = ({ progress: p }) => {
        setProgress(progress + Math.max(0, Math.min(1, p)) * 0.2, "Füge Text hinzu …");
      };
      ff.on("progress", handler);

      await ff.exec([
        "-i", mergedName,
        "-vf", drawtextFilter,
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", crf,
        "-pix_fmt", "yuv420p",
        "-c:a", "copy",
        "-movflags", "+faststart",
        "final.mp4",
      ]);
      ff.off("progress", handler);
      await ff.deleteFile(mergedName).catch(() => {});
      finalName = "final.mp4";
      progress += 0.2;
    }

    // 4) Mix in the optional background audio track (looped to cover the
    // whole video if it's shorter, mixed under the clips' own audio).
    if (bgAudio) {
      setProgress(Math.max(progress, 0.9), "Füge Audio hinzu …");
      const audioExt = (bgAudio.file.name.split(".").pop() || "mp3").toLowerCase().replace(/[^a-z0-9]/g, "") || "mp3";
      const audioInName = `music.${audioExt}`;
      await ff.writeFile(audioInName, await fetchFile(bgAudio.file));
      const vol = Math.max(0, (bgAudio.volume ?? 100) / 100);
      const mixedName = "withaudio.mp4";
      const mixArgs = (withOriginal) => [
        "-i", finalName,
        "-stream_loop", "-1",
        "-i", audioInName,
        "-filter_complex",
        withOriginal
          ? `[1:a]volume=${vol}[music];[0:a][music]amix=inputs=2:duration=first:dropout_transition=0[aout]`
          : `[1:a]volume=${vol}[aout]`,
        "-map", "0:v",
        "-map", "[aout]",
        "-c:v", "copy",
        "-c:a", "aac",
        "-b:a", "192k",
        "-shortest",
        mixedName,
      ];
      try {
        await ff.exec(mixArgs(true));
      } catch {
        // The source clips likely have no audio stream to mix with ([0:a]
        // doesn't exist) — fall back to using the uploaded track on its own.
        await ff.deleteFile(mixedName).catch(() => {});
        await ff.exec(mixArgs(false));
      }
      await ff.deleteFile(finalName).catch(() => {});
      await ff.deleteFile(audioInName).catch(() => {});
      finalName = mixedName;
    }

    setProgress(0.98, "Lese fertiges Video …");
    const data = await ff.readFile(finalName);
    const blob = new Blob([data.buffer], { type: "video/mp4" });
    const url = URL.createObjectURL(blob);

    resultVideo.src = url;
    downloadLink.href = url;
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    downloadLink.setAttribute("download", `clipcut-${stamp}.mp4`);
    resultEl.hidden = false;

    setProgress(1, "Fertig! 🎉");
    await ff.deleteFile(finalName).catch(() => {});
  } catch (err) {
    console.error(err);
    alert("Export fehlgeschlagen: " + err.message + "\n\nTipp: bei sehr großen/vielen 4K-Clips kann dem Browser der Speicher ausgehen — versuche kürzere Clips oder eine niedrigere Auflösung.");
    progressWrap.hidden = true;
  } finally {
    exportBtn.disabled = false;
  }
}

exportBtn.addEventListener("click", runExport);

/* ---------------------------------------------------------------------- */
/* Offline support (service worker)                                       */
/* ---------------------------------------------------------------------- */

async function setupOfflineSupport() {
  const statusEl = document.getElementById("offline-status");
  if (!statusEl) return;

  if (!("serviceWorker" in navigator)) {
    statusEl.textContent = "Offline-Modus wird von diesem Browser nicht unterstützt.";
    statusEl.classList.add("error");
    return;
  }

  try {
    const reg = await navigator.serviceWorker.register("./sw.js");

    const markReady = () => {
      statusEl.textContent = "✓ Offline-bereit — funktioniert jetzt auch ohne Internet (z. B. im Flugmodus).";
      statusEl.classList.add("ready");
    };

    if (navigator.serviceWorker.controller) {
      // Already controlled by a previously installed worker.
      markReady();
    } else {
      // First visit: wait for this registration to finish installing & activating.
      statusEl.textContent = "Lädt alles einmalig herunter, damit es danach offline funktioniert …";
      navigator.serviceWorker.addEventListener("controllerchange", markReady, { once: true });
      if (reg.installing || reg.waiting) {
        (reg.installing || reg.waiting).addEventListener("statechange", (e) => {
          if (e.target.state === "activated") markReady();
        });
      } else if (reg.active) {
        markReady();
      }
    }
  } catch (err) {
    console.error("Service worker registration failed:", err);
    statusEl.textContent = "Offline-Modus konnte nicht aktiviert werden — die App funktioniert trotzdem online.";
    statusEl.classList.add("error");
  }
}

/* ---------------------------------------------------------------------- */
/* Init                                                                    */
/* ---------------------------------------------------------------------- */

updateEditorVisibility();
updateAudioUI();
updateTextUI();
updateClipActionBar();
setupOfflineSupport();
