import {
  clamp, clone, computeUnwrappedAngles, cubic, getChannelHandleValue, getChannelValue,
  moveOutputKey, moveOutputKeys, sampleTrack, scaleOutputKeys, segmentHandles,
  setChannelHandle, setChannelValue,
} from '../core/model.js';
import { syncCanvasSize } from '../core/math3d.js';

export const CHANNELS = [
  { id: 'x', label: '位置 X', unit: 'm', color: '#ff3352', group: 'pos' },
  { id: 'y', label: '位置 Y (高)', unit: 'm', color: '#8bdc00', group: 'pos' },
  { id: 'z', label: '位置 Z', unit: 'm', color: '#2890ff', group: 'pos' },
  { id: 'yaw', label: '偏航 Yaw', unit: '°', color: '#c3ef6b', group: 'rot' },
  { id: 'pitch', label: '俯仰 Pitch', unit: '°', color: '#ff8095', group: 'rot' },
  { id: 'roll', label: '翻滾 Roll', unit: '°', color: '#76b8ff', group: 'rot' },
  { id: 'fov', label: '視野 FOV', unit: '°', color: '#e6c84a', group: 'lens' },
  { id: 'replay', label: '錄影時間', unit: 's', color: '#b38ae0', group: 'time' },
];

const CHANNEL_MAP = Object.fromEntries(CHANNELS.map(c => [c.id, c]));

const PAD_LEFT = 56;
const PAD_RIGHT = 18;
const RULER_H = 24;

function niceTimeStep(spanMs, pixelWidth) {
  const maxTicks = Math.max(2, Math.floor(pixelWidth / 72));
  const raw = spanMs / maxTicks;
  const steps = [50, 100, 200, 250, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000];
  return steps.find(s => s >= raw) ?? Math.ceil(raw / 60000) * 60000;
}

function niceValueStep(spanVal, maxTicks = 5) {
  const raw = Math.max(1e-6, spanVal) / Math.max(2, maxTicks);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const residual = raw / mag;
  const mult = residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 5 ? 5 : 10;
  return mult * mag;
}

function formatSecLabel(ms, stepMs) {
  const sec = ms / 1000;
  if (stepMs < 250) return `${sec.toFixed(2)}s`;
  if (stepMs < 1000) return `${sec.toFixed(1)}s`;
  return `${sec.toFixed(0)}s`;
}

function formatChannelVal(ch, val) {
  if (ch === 'replay') return `${(val / 1000).toFixed(1)}s`;
  if (['yaw', 'pitch', 'roll', 'fov'].includes(ch)) return `${val.toFixed(1)}°`;
  return val.toFixed(1);
}

function drawDiamond(ctx, cx, cy, r, fill, stroke, lineW = 1.6) {
  ctx.fillStyle = fill;
  ctx.strokeStyle = stroke;
  ctx.lineWidth = lineW;
  ctx.beginPath();
  ctx.moveTo(cx, cy - r);
  ctx.lineTo(cx + r, cy);
  ctx.lineTo(cx, cy + r);
  ctx.lineTo(cx - r, cy);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
}

function drawPlayheadBadge(ctx, x, label, topY, bottomY, color = '#4772b3') {
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x, topY);
  ctx.lineTo(x, bottomY);
  ctx.stroke();

  if (label) {
    ctx.font = '600 10.5px Inter, "Segoe UI", sans-serif';
    const tw = ctx.measureText(label).width;
    const bw = tw + 10, bh = 16;
    const bx = Math.round(x - bw / 2);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(bx, 3, bw, bh, 4);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.fillText(label, bx + 5, 14.5);
  }
}

/**
 * Creates synchronized HiDPI Blender-style Dual-Track Timeline (Dope Sheet) + F-Curve Graph Editor.
 */
export function createTimelineAndCurveEditors({
  timelineCanvas,
  curveCanvas,
  callbacks,
  root,
}) {
  const ownerDocument = timelineCanvas.ownerDocument ?? globalThis.document;
  const events = ownerDocument.defaultView ?? globalThis.window;
  const listeners = new AbortController();
  const listen = (target, type, callback, options) => {
    target.addEventListener(type, callback, { ...options, signal: listeners.signal });
  };
  let pointerId;
  let pointerCanvas;
  const tlWrap = timelineCanvas.parentElement;
  const cvWrap = curveCanvas.parentElement;
  const tlCtx = timelineCanvas.getContext('2d');
  const cvCtx = curveCanvas.getContext('2d');

  let state = {
    track: { keyframes: [] },
    selected: 0,
    selectedSet: new Set([0]),
    playhead: 0,
    replayDurationMs: 10000,
    replaySummary: null,
    markers: [],
    activeChannel: 'x',
    visibleChannels: new Set(['x', 'y', 'z']),
    normalize: false,
    syncTimeZoom: true,
    maskSchedule: { mode: 'off', boxes: [] },
    selectedMaskId: null,
  };

  // Horizontal time window (shared between Timeline & Curve Editor)
  let timeView = {
    startMs: 0,
    endMs: 12000,
    autoFit: true,
  };

  // Vertical value window for Curve Editor
  let valueView = {
    min: -10,
    max: 10,
    autoFit: true,
  };

  let drag = null; // pointer interaction
  let modal = null; // keyboard G / S modal in timeline or curve editor
  let lastPointer = { editor: 'timeline', x: 200, y: 80 };

  function trackDurationMs() {
    return Math.max(1000, state.track.keyframes.at(-1)?.output_ms ?? 1000);
  }

  /**
   * Both lanes share one time scale (output above, recording below), so a keyframe that
   * plays its recording in real time links straight down. Framing covers both.
   */
  function fitEndMs() {
    let end = trackDurationMs();
    for (const k of state.track.keyframes) end = Math.max(end, k.replay_ms ?? 0);
    return end;
  }

  function ensureAutoTimeView() {
    if (!timeView.autoFit) return;
    const dur = fitEndMs();
    const pad = Math.max(200, dur * 0.04);
    timeView.startMs = -pad * 0.35;
    timeView.endMs = dur + pad;
  }

  /**
   * Puts the track back to `snapshot` before applying a drag step. The app replaces its
   * track object, so edits must go to the one it returns, not the stale reference.
   */
  function restoreTrack(snapshot) {
    const next = callbacks.restoreWorkingTrack?.(snapshot);
    if (next) state.track = next;
  }

  function frameAll(bothAxes = true) {
    timeView.autoFit = true;
    ensureAutoTimeView();
    if (bothAxes) valueView.autoFit = true;
    renderAll();
  }

  function timeToX(ms, width) {
    const plotW = Math.max(1, width - PAD_LEFT - PAD_RIGHT);
    return PAD_LEFT + ((ms - timeView.startMs) / Math.max(1, timeView.endMs - timeView.startMs)) * plotW;
  }

  function xToTime(x, width) {
    const plotW = Math.max(1, width - PAD_LEFT - PAD_RIGHT);
    return timeView.startMs + ((x - PAD_LEFT) / plotW) * (timeView.endMs - timeView.startMs);
  }

  const repTimeToX = (ms, width) => timeToX(ms, width);

  function xToRepTime(x, width) {
    return clamp(xToTime(x, width), 0, state.replayDurationMs);
  }

  function computeChannelRawBounds(ch, angles) {
    const keys = state.track.keyframes;
    if (!keys.length) return { min: -1, max: 1 };
    const vals = [];
    for (let i = 0; i < keys.length; i++) {
      vals.push(getChannelValue(state.track, i, ch, angles));
      if (i + 1 < keys.length) vals.push(getChannelHandleValue(state.track, i, i + 1, 'out', ch, angles));
      if (i > 0) vals.push(getChannelHandleValue(state.track, i - 1, i, 'in', ch, angles));
    }
    if (ch === 'replay' && state.replaySummary?.duration_ms) {
      vals.push(0, Math.min(state.replaySummary.duration_ms, Math.max(...vals) * 1.12));
    }
    let min = Math.min(...vals), max = Math.max(...vals);
    const minSpan = ch === 'replay' ? 400 : 2;
    if (max - min < minSpan) {
      const mid = (min + max) / 2;
      min = mid - minSpan / 2;
      max = mid + minSpan / 2;
    }
    return { min, max };
  }

  function computeActivePlotBounds(angles) {
    if (!valueView.autoFit) return { min: valueView.min, max: valueView.max };
    if (state.normalize) return { min: -1.18, max: 1.18 };

    const chans = state.visibleChannels.size ? [...state.visibleChannels] : [state.activeChannel];
    let min = Infinity, max = -Infinity;
    for (const ch of chans) {
      const b = computeChannelRawBounds(ch, angles);
      if (b.min < min) min = b.min;
      if (b.max > max) max = b.max;
    }
    if (!Number.isFinite(min)) { min = -10; max = 10; }
    const pad = Math.max((max - min) * 0.14, state.activeChannel === 'replay' ? 200 : 1);
    return { min: min - pad, max: max + pad };
  }

  function mapChannelValToPlot(rawVal, chBounds) {
    if (!state.normalize) return rawVal;
    const mid = (chBounds.min + chBounds.max) / 2;
    const half = Math.max(1e-6, (chBounds.max - chBounds.min) / 2);
    return (rawVal - mid) / half;
  }

  function unmapPlotToChannelVal(plotVal, chBounds) {
    if (!state.normalize) return plotVal;
    const mid = (chBounds.min + chBounds.max) / 2;
    const half = Math.max(1e-6, (chBounds.max - chBounds.min) / 2);
    return mid + plotVal * half;
  }

  function valToY(plotVal, bounds, height) {
    const top = RULER_H + 10, bottom = height - 14;
    const plotH = Math.max(1, bottom - top);
    return bottom - ((plotVal - bounds.min) / Math.max(1e-6, bounds.max - bounds.min)) * plotH;
  }

  function yToVal(y, bounds, height) {
    const top = RULER_H + 10, bottom = height - 14;
    const plotH = Math.max(1, bottom - top);
    return bounds.min + ((bottom - y) / plotH) * (bounds.max - bounds.min);
  }

  function timelineLayout(height) {
    const gap = 3;
    const topPad = 3;
    const bottomPad = 3;
    const avail = Math.max(36, height - RULER_H - topPad - bottomPad - gap * 2);
    const lane1Top = RULER_H + topPad;
    const lane1H = Math.max(12, Math.floor(avail * 0.34));
    const lane2Top = lane1Top + lane1H + gap;
    const lane2H = Math.max(12, Math.floor(avail * 0.34));
    const lane3Top = lane2Top + lane2H + gap;
    const lane3H = Math.max(12, height - lane3Top - bottomPad);
    return {
      lane1Top, lane1H, lane1Mid: lane1Top + lane1H * 0.5,
      lane2Top, lane2H, lane2Mid: lane2Top + lane2H * 0.5,
      lane3Top, lane3H, lane3Mid: lane3Top + lane3H * 0.5,
    };
  }

  function maskBarRects(width, layout) {
    const boxes = state.maskSchedule?.boxes ?? [];
    if (!boxes.length) return [];
    const maxSlots = Math.min(boxes.length, 4);
    const padY = 2;
    const innerH = Math.max(10, layout.lane3H - padY * 2);
    const gap = maxSlots > 1 ? 2 : 0;
    const rowH = Math.max(6, Math.floor((innerH - gap * (maxSlots - 1)) / maxSlots));
    return boxes.map((box, idx) => {
      const slot = idx % maxSlots;
      const startMs = box.from_ms ?? 0;
      const endMs = box.to_ms ?? state.replayDurationMs;
      const x0 = repTimeToX(startMs, width);
      const x1 = Math.max(x0 + 6, repTimeToX(endMs, width));
      const y = layout.lane3Top + padY + slot * (rowH + gap);
      return { box, x0, x1, y, h: rowH };
    });
  }

  // =========================================================================
  // Render Dual-Track Dope Sheet Timeline + Mask Range Lane
  // =========================================================================
  function renderTimeline() {
    ensureAutoTimeView();
    const { width, height, dpr } = syncCanvasSize(timelineCanvas, tlWrap);
    tlCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    tlCtx.fillStyle = '#2b2b2b';
    tlCtx.fillRect(0, 0, width, height);

    const plotW = Math.max(1, width - PAD_LEFT - PAD_RIGHT);
    const layout = timelineLayout(height);
    const { lane1Top, lane1H, lane1Mid, lane2Top, lane2H, lane2Mid, lane3Top, lane3H } = layout;

    // Ruler background
    tlCtx.fillStyle = '#262626';
    tlCtx.fillRect(0, 0, width, RULER_H);
    tlCtx.strokeStyle = '#1c1c1c';
    tlCtx.lineWidth = 1;
    tlCtx.beginPath();
    tlCtx.moveTo(0, RULER_H + 0.5);
    tlCtx.lineTo(width, RULER_H + 0.5);
    tlCtx.stroke();

    // Time Grid & Ruler Ticks (Output Time)
    const spanMs = Math.max(100, timeView.endMs - timeView.startMs);
    const step = niceTimeStep(spanMs, plotW);
    const firstTick = Math.ceil(timeView.startMs / step) * step;
    tlCtx.font = '11px Inter, "Segoe UI", sans-serif';
    for (let t = firstTick; t <= timeView.endMs; t += step) {
      const x = Math.round(timeToX(t, width)) + 0.5;
      if (x < PAD_LEFT - 2 || x > width - PAD_RIGHT + 2) continue;
      tlCtx.strokeStyle = t === 0 ? '#474747' : '#363636';
      tlCtx.beginPath();
      tlCtx.moveTo(x, RULER_H);
      tlCtx.lineTo(x, lane1Top + lane1H);
      tlCtx.stroke();

      tlCtx.strokeStyle = '#5a5a5a';
      tlCtx.beginPath();
      tlCtx.moveTo(x, RULER_H - 5);
      tlCtx.lineTo(x, RULER_H);
      tlCtx.stroke();

      if (t >= 0) {
        tlCtx.fillStyle = '#b4b4b4';
        tlCtx.fillText(formatSecLabel(t, step), x + 4, 15.5);
      }
    }

    // Lane 1: Camera Output Dope Sheet Track
    // Channel rows span the full width like Blender's dope sheet (labels live in the channel region).
    tlCtx.fillStyle = 'rgba(92, 118, 168, 0.16)';
    tlCtx.fillRect(0, lane1Top, width, lane1H);

    // Dope sheet summary span bar between first and last keyframe
    const keys = state.track.keyframes;
    if (keys.length >= 2) {
      const x0 = clamp(timeToX(keys[0].output_ms, width), PAD_LEFT, width - PAD_RIGHT);
      const x1 = clamp(timeToX(keys.at(-1).output_ms, width), PAD_LEFT, width - PAD_RIGHT);
      if (x1 > x0) {
        tlCtx.fillStyle = 'rgba(255, 255, 255, 0.07)';
        tlCtx.fillRect(x0, lane1Mid - 3, x1 - x0, 6);
      }
    }

    // Lane 2: Replay Source Track
    tlCtx.fillStyle = 'rgba(255, 255, 255, 0.035)';
    tlCtx.fillRect(0, lane2Top, width, lane2H);

    // Lane 3: Block Mask Time Ranges
    tlCtx.fillStyle = 'rgba(255, 170, 64, 0.045)';
    tlCtx.fillRect(0, lane3Top, width, lane3H);

    // Everything placed by time stays inside the plot area once zoomed or panned.
    tlCtx.save();
    tlCtx.beginPath();
    tlCtx.rect(PAD_LEFT - 8, RULER_H, plotW + 16, height - RULER_H);
    tlCtx.clip();

    // Recording-time ticks: same scale as the ruler, labelled in the lane.
    const repStep = step;
    tlCtx.font = '10px Inter, "Segoe UI", sans-serif';
    for (let t = Math.max(0, firstTick); t <= Math.min(timeView.endMs, state.replayDurationMs); t += repStep) {
      const x = Math.round(repTimeToX(t, width)) + 0.5;
      tlCtx.strokeStyle = 'rgba(179, 138, 224, 0.18)';
      tlCtx.lineWidth = 1;
      tlCtx.beginPath();
      tlCtx.moveTo(x, lane2Top);
      tlCtx.lineTo(x, lane2Top + lane2H);
      tlCtx.stroke();
      tlCtx.fillStyle = 'rgba(200, 175, 235, 0.75)';
      tlCtx.fillText(formatSecLabel(t, repStep), x + 3, lane2Top + lane2H - 3);
    }

    // Source recording extent
    const srcX0 = repTimeToX(0, width);
    const srcX1 = repTimeToX(state.replayDurationMs, width);
    if (srcX1 > srcX0) {
      tlCtx.fillStyle = 'rgba(179, 138, 224, 0.10)';
      tlCtx.fillRect(srcX0, lane2Top + 2, srcX1 - srcX0, lane2H - 4);
    }

    // Flashback segments on Lane 2
    if (state.replaySummary?.segments?.length) {
      state.replaySummary.segments.forEach((seg, idx) => {
        const sx = repTimeToX(seg.start_ms, width);
        const ex = repTimeToX(seg.start_ms + seg.duration_ms, width);
        tlCtx.fillStyle = idx % 2 === 0 ? 'rgba(255, 255, 255, 0.04)' : 'rgba(255, 255, 255, 0.08)';
        tlCtx.fillRect(sx, lane2Top + 2, Math.max(1, ex - sx), lane2H - 4);
        if (seg.force_play_snapshot && seg.start_ms > 0) {
          tlCtx.strokeStyle = '#b38ae0';
          tlCtx.setLineDash([2, 2]);
          tlCtx.beginPath();
          tlCtx.moveTo(sx, lane2Top);
          tlCtx.lineTo(sx, lane2Top + lane2H);
          tlCtx.stroke();
          tlCtx.setLineDash([]);
        }
      });
    }

    // Game events on Lane 2
    if (state.replaySummary?.events?.length) {
      for (const ev of state.replaySummary.events) {
        if (ev.type === 'player_join') continue;
        const ex = repTimeToX(ev.time_ms, width);
        tlCtx.strokeStyle = ev.type === 'dimension_change' ? '#b38ae0' : '#6fa8c9';
        tlCtx.lineWidth = 1.8;
        tlCtx.beginPath();
        tlCtx.moveTo(ex, lane2Top + lane2H - 10);
        tlCtx.lineTo(ex, lane2Top + lane2H - 1);
        tlCtx.stroke();
      }
    }

    // Replay Markers on Lane 2
    state.markers.forEach(m => {
      const mx = repTimeToX(m.time_ms, width);
      tlCtx.fillStyle = '#e6e6e6';
      tlCtx.strokeStyle = '#1a1a1a';
      tlCtx.lineWidth = 1.2;
      tlCtx.beginPath();
      tlCtx.moveTo(mx, lane2Top + 13);
      tlCtx.lineTo(mx - 5.5, lane2Top + 3);
      tlCtx.lineTo(mx + 5.5, lane2Top + 3);
      tlCtx.closePath();
      tlCtx.fill();
      tlCtx.stroke();
    });

    // Mapping Connectors + Keyframes (still inside the plot clip). Dense keys (a baked
    // follow writes one every 100 ms) would draw hundreds of overlapping diamonds and
    // connectors: thin them to what the zoom can show, always keeping the ends of the
    // track, of the selection and the active key.
    const oxs = keys.map(k => timeToX(k.output_ms, width));
    const rxs = keys.map(k => repTimeToX(k.replay_ms, width));
    const isSelected = idx => idx === state.selected || state.selectedSet.has(idx);
    const isEdge = idx => idx === 0 || idx === keys.length - 1 || idx === state.selected
      || isSelected(idx) !== isSelected(idx - 1) || isSelected(idx) !== isSelected(idx + 1);
    const thin = (xs, gap) => {
      const keep = new Uint8Array(keys.length);
      let last = -Infinity;
      for (let i = 0; i < keys.length; i++) {
        if (isEdge(i) || Math.abs(xs[i] - last) >= gap) { keep[i] = 1; last = xs[i]; }
      }
      return keep;
    };
    const plotLeft = PAD_LEFT - 8, plotRight = width - PAD_RIGHT + 8;
    const visible = x => x >= plotLeft - 10 && x <= plotRight + 10;
    const connectorGap = 14;
    // Connectors: keep one wherever either end moved at least `connectorGap` pixels.
    const linkKeep = [];
    let lastO = -Infinity, lastR = -Infinity;
    for (let i = 0; i < keys.length; i++) {
      if (isEdge(i) || Math.abs(oxs[i] - lastO) >= connectorGap || Math.abs(rxs[i] - lastR) >= connectorGap) {
        linkKeep.push(i); lastO = oxs[i]; lastR = rxs[i];
      }
    }
    for (const idx of linkKeep) {
      if (!visible(oxs[idx]) && !visible(rxs[idx])) continue;
      const isAct = idx === state.selected;
      const isSel = isSelected(idx);
      tlCtx.strokeStyle = isAct ? 'rgba(255, 190, 50, 0.75)' : isSel ? 'rgba(255, 190, 50, 0.4)' : 'rgba(200, 200, 200, 0.16)';
      tlCtx.lineWidth = isAct ? 1.6 : 1.1;
      tlCtx.beginPath();
      tlCtx.moveTo(oxs[idx], lane1Mid + 7);
      tlCtx.lineTo(rxs[idx], lane2Mid - 5);
      tlCtx.stroke();
    }

    const diamondKeep = thin(oxs, 5);
    const dotKeep = thin(rxs, 4);
    const drawKey = idx => {
      const isAct = idx === state.selected;
      const isSel = isSelected(idx);
      if (diamondKeep[idx] && visible(oxs[idx])) {
        // Upper Lane Blender Keyframe Diamond
        drawDiamond(
          tlCtx,
          oxs[idx],
          lane1Mid,
          isAct ? 6.6 : 5.6,
          isSel ? '#ffbe32' : '#d9d9d9',
          isAct ? '#ffffff' : '#141414',
          isAct ? 1.6 : 1.2,
        );
      }
      if (dotKeep[idx] && visible(rxs[idx])) {
        // Lower Lane Mapped Replay Dot
        const overrun = state.replaySummary && keys[idx].replay_ms > state.replaySummary.duration_ms;
        tlCtx.fillStyle = overrun ? '#e65c5c' : isSel ? '#ffbe32' : '#b38ae0';
        tlCtx.strokeStyle = '#141414';
        tlCtx.lineWidth = 1.2;
        tlCtx.beginPath();
        tlCtx.arc(rxs[idx], lane2Mid, isAct ? 5.2 : 4.0, 0, Math.PI * 2);
        tlCtx.fill();
        tlCtx.stroke();
      }
    };
    keys.forEach((_, idx) => drawKey(idx));

    // Replay Playhead across Lane 2 and Lane 3
    const sample = sampleTrack(state.track, state.playhead);
    const repHeadX = repTimeToX(sample?.replay_ms ?? 0, width);
    tlCtx.strokeStyle = '#7d9fd6';
    tlCtx.lineWidth = 1.6;
    tlCtx.setLineDash([4, 3]);
    tlCtx.beginPath();
    tlCtx.moveTo(repHeadX, lane2Top - 2);
    tlCtx.lineTo(repHeadX, lane3Top + lane3H + 2);
    tlCtx.stroke();
    tlCtx.setLineDash([]);

    // Lane 3: Mask Box Active Range Bars (aligned to replay-time scale)
    const bars = maskBarRects(width, layout);
    const modeOff = !state.maskSchedule || state.maskSchedule.mode === 'off';
    // Draw unselected first, selected last so selected bar and handles stay on top
    const orderedBars = [
      ...bars.filter(b => b.box.id !== state.selectedMaskId),
      ...bars.filter(b => b.box.id === state.selectedMaskId),
    ];
    for (const bar of orderedBars) {
      const { box, x0, x1, y, h } = bar;
      const isSel = box.id === state.selectedMaskId;
      const active = !modeOff && box.enabled;
      const fill = isSel
        ? (active ? 'rgba(255, 170, 64, 0.42)' : 'rgba(241, 88, 0, 0.24)')
        : (active ? 'rgba(180, 180, 180, 0.28)' : 'rgba(115, 115, 115, 0.14)');
      const stroke = isSel
        ? (active ? '#ffaa40' : '#f15800')
        : (active ? '#a0a0a0' : '#666666');
      tlCtx.fillStyle = fill;
      tlCtx.fillRect(x0, y, x1 - x0, h);
      tlCtx.strokeStyle = stroke;
      tlCtx.lineWidth = isSel ? 1.5 : 1;
      tlCtx.strokeRect(x0 + 0.5, y + 0.5, Math.max(1, x1 - x0 - 1), Math.max(1, h - 1));

      // Edge grab tabs (solid for finite bounds, subtle notch for open-ended bounds)
      const tabW = Math.min(4, Math.max(2, (x1 - x0) * 0.2));
      tlCtx.fillStyle = box.from_ms !== null ? stroke : 'rgba(255,255,255,0.22)';
      tlCtx.fillRect(x0, y, tabW, h);
      tlCtx.fillStyle = box.to_ms !== null ? stroke : 'rgba(255,255,255,0.22)';
      tlCtx.fillRect(x1 - tabW, y, tabW, h);

      if (x1 - x0 >= 38 && h >= 11) {
        tlCtx.save();
        tlCtx.beginPath();
        tlCtx.rect(x0 + 5, y, Math.max(0, x1 - x0 - 10), h);
        tlCtx.clip();
        tlCtx.font = '600 10px Inter, "Segoe UI", sans-serif';
        tlCtx.fillStyle = isSel ? '#fff3e0' : (active ? '#e2e2e2' : '#9a9a9a');
        tlCtx.fillText(box.name, x0 + 6, y + Math.min(h - 2, Math.round(h * 0.76)));
        tlCtx.restore();
      }
    }

    tlCtx.restore();

    // Output Playhead + Ruler Badge
    const outHeadX = timeToX(state.playhead, width);
    if (outHeadX >= PAD_LEFT - 4 && outHeadX <= width - PAD_RIGHT + 4) {
      drawPlayheadBadge(tlCtx, outHeadX, `${(state.playhead / 1000).toFixed(2)}s`, RULER_H - 2, height, '#4772b3');
    }

    // Box Select Marquee
    if (drag?.kind === 'boxSelect' && drag.editor === 'timeline') {
      const rx = Math.min(drag.startPt.x, drag.curPt.x);
      const ry = Math.min(drag.startPt.y, drag.curPt.y);
      const rw = Math.abs(drag.curPt.x - drag.startPt.x);
      const rh = Math.abs(drag.curPt.y - drag.startPt.y);
      tlCtx.fillStyle = 'rgba(255, 255, 255, 0.05)';
      tlCtx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
      tlCtx.lineWidth = 1.2;
      tlCtx.setLineDash([4, 3]);
      tlCtx.fillRect(rx, ry, rw, rh);
      tlCtx.strokeRect(rx, ry, rw, rh);
      tlCtx.setLineDash([]);
    }
  }

  // =========================================================================
  // Render F-Curve Graph Editor
  // =========================================================================
  function renderCurve() {
    ensureAutoTimeView();
    const { width, height, dpr } = syncCanvasSize(curveCanvas, cvWrap);
    cvCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    cvCtx.fillStyle = '#303030';
    cvCtx.fillRect(0, 0, width, height);

    const plotW = Math.max(1, width - PAD_LEFT - PAD_RIGHT);
    const angles = computeUnwrappedAngles(state.track);
    const bounds = computeActivePlotBounds(angles);
    const rawBoundsByCh = {};
    for (const ch of CHANNELS) {
      if (state.visibleChannels.has(ch.id) || ch.id === state.activeChannel) {
        rawBoundsByCh[ch.id] = computeChannelRawBounds(ch.id, angles);
      }
    }

    // Ruler Header
    cvCtx.fillStyle = '#262626';
    cvCtx.fillRect(0, 0, width, RULER_H);
    cvCtx.strokeStyle = '#1c1c1c';
    cvCtx.lineWidth = 1;
    cvCtx.beginPath();
    cvCtx.moveTo(0, RULER_H + 0.5);
    cvCtx.lineTo(width, RULER_H + 0.5);
    cvCtx.stroke();

    // Horizontal Value Grid & Y Labels
    const valSpan = Math.max(1e-6, bounds.max - bounds.min);
    const vStep = niceValueStep(valSpan, Math.max(3, Math.floor((height - RULER_H - 24) / 42)));
    const firstVal = Math.ceil(bounds.min / vStep) * vStep;
    cvCtx.font = '10.5px Inter, "Segoe UI", sans-serif';
    for (let v = firstVal; v <= bounds.max + vStep * 0.01; v += vStep) {
      const y = Math.round(valToY(v, bounds, height)) + 0.5;
      if (y < RULER_H + 4 || y > height - 6) continue;
      cvCtx.strokeStyle = Math.abs(v) < vStep * 1e-4 ? '#1e1e1e' : '#292929';
      cvCtx.beginPath();
      cvCtx.moveTo(PAD_LEFT, y);
      cvCtx.lineTo(width - PAD_RIGHT, y);
      cvCtx.stroke();

      cvCtx.fillStyle = '#a6a6a6';
      const label = state.normalize ? v.toFixed(1) : formatChannelVal(state.activeChannel, v);
      cvCtx.fillText(label, 5, y + 3.5);
    }

    // Vertical Time Grid & Ruler Ticks
    const spanMs = Math.max(100, timeView.endMs - timeView.startMs);
    const tStep = niceTimeStep(spanMs, plotW);
    const firstTick = Math.ceil(timeView.startMs / tStep) * tStep;
    cvCtx.font = '11px Inter, "Segoe UI", sans-serif';
    for (let t = firstTick; t <= timeView.endMs; t += tStep) {
      const x = Math.round(timeToX(t, width)) + 0.5;
      if (x < PAD_LEFT - 2 || x > width - PAD_RIGHT + 2) continue;
      cvCtx.strokeStyle = t === 0 ? '#1e1e1e' : '#292929';
      cvCtx.beginPath();
      cvCtx.moveTo(x, RULER_H);
      cvCtx.lineTo(x, height - 8);
      cvCtx.stroke();

      if (t >= 0) {
        cvCtx.fillStyle = '#b4b4b4';
        cvCtx.fillText(formatSecLabel(t, tStep), x + 4, 15.5);
      }
    }

    // Plot Clip Region
    cvCtx.save();
    cvCtx.beginPath();
    cvCtx.rect(PAD_LEFT, RULER_H + 1, plotW, height - RULER_H - 2);
    cvCtx.clip();

    // Replay duration limit line when Replay channel is visible
    if (!state.normalize && state.activeChannel === 'replay' && state.replaySummary?.duration_ms) {
      const limY = valToY(state.replaySummary.duration_ms, bounds, height);
      if (limY >= RULER_H + 4 && limY <= height - 6) {
        cvCtx.strokeStyle = '#d96a4a';
        cvCtx.lineWidth = 1.3;
        cvCtx.setLineDash([5, 4]);
        cvCtx.beginPath();
        cvCtx.moveTo(PAD_LEFT, limY);
        cvCtx.lineTo(width - PAD_RIGHT, limY);
        cvCtx.stroke();
        cvCtx.setLineDash([]);
        cvCtx.fillStyle = '#e89a80';
        cvCtx.font = '10.5px Inter, "Segoe UI", sans-serif';
        cvCtx.fillText(`錄影終點 ${(state.replaySummary.duration_ms / 1000).toFixed(1)}s`, width - PAD_RIGHT - 108, limY - 5);
      }
    }

    const keys = state.track.keyframes;
    const drawOrder = [...state.visibleChannels].filter(c => c !== state.activeChannel);
    if (state.visibleChannels.has(state.activeChannel) || !drawOrder.length) {
      drawOrder.push(state.activeChannel);
    }

    // Draw F-Curves (background visible channels first, active channel crisp on top)
    for (const chId of drawOrder) {
      const meta = CHANNEL_MAP[chId] ?? CHANNELS[0];
      const chRawB = rawBoundsByCh[chId] ?? computeChannelRawBounds(chId, angles);
      const isPrimary = chId === state.activeChannel;

      if (keys.length >= 2) {
        cvCtx.strokeStyle = meta.color;
        cvCtx.globalAlpha = isPrimary ? 1.0 : 0.55;
        cvCtx.lineWidth = isPrimary ? 2 : 1.3;
        cvCtx.beginPath();
        for (let i = 0; i < keys.length - 1; i++) {
          const a = keys[i], b = keys[i + 1];
          const [outMs, inMs] = segmentHandles(a, b);
          const vA = mapChannelValToPlot(getChannelValue(state.track, i, chId, angles), chRawB);
          const vB = mapChannelValToPlot(getChannelValue(state.track, i + 1, chId, angles), chRawB);
          const hOut = mapChannelValToPlot(getChannelHandleValue(state.track, i, i + 1, 'out', chId, angles), chRawB);
          const hIn = mapChannelValToPlot(getChannelHandleValue(state.track, i, i + 1, 'in', chId, angles), chRawB);

          // Sample cubic segment in 24 steps so even non-uniform time handles render exact (t -> (x(t), y(t)))!
          const steps = 24;
          for (let s = 0; s <= steps; s++) {
            const u = s / steps;
            const tMs = cubic(a.output_ms, outMs, inMs, b.output_ms, u);
            const val = cubic(vA, hOut, hIn, vB, u);
            const px = timeToX(tMs, width);
            const py = valToY(val, bounds, height);
            if (i === 0 && s === 0) cvCtx.moveTo(px, py);
            else cvCtx.lineTo(px, py);
          }
        }
        cvCtx.stroke();
        cvCtx.globalAlpha = 1.0;
      }

      // Draw minor dots on non-primary visible curves
      if (!isPrimary) {
        cvCtx.fillStyle = meta.color;
        cvCtx.globalAlpha = 0.62;
        for (let i = 0; i < keys.length; i++) {
          const v = mapChannelValToPlot(getChannelValue(state.track, i, chId, angles), chRawB);
          cvCtx.beginPath();
          cvCtx.arc(timeToX(keys[i].output_ms, width), valToY(v, bounds, height), 2.6, 0, Math.PI * 2);
          cvCtx.fill();
        }
        cvCtx.globalAlpha = 1.0;
      }
    }

    // Active Channel Bezier Tangent Handles & Keyframe Vertices
    const actCh = state.activeChannel;
    const actMeta = CHANNEL_MAP[actCh] ?? CHANNELS[0];
    const actRawB = rawBoundsByCh[actCh] ?? computeChannelRawBounds(actCh, angles);

    // Draw tangent handles for ALL selected keyframes (Blender Graph Editor style!)
    const handleIndices = new Set([state.selected, ...state.selectedSet]);
    for (const idx of handleIndices) {
      const key = keys[idx];
      if (!key) continue;
      const vKey = mapChannelValToPlot(getChannelValue(state.track, idx, actCh, angles), actRawB);
      const kx = timeToX(key.output_ms, width), ky = valToY(vKey, bounds, height);

      for (const [side, neighborIdx] of [['in', idx - 1], ['out', idx + 1]]) {
        if (neighborIdx < 0 || neighborIdx >= keys.length) continue;
        const idxA = side === 'in' ? neighborIdx : idx;
        const idxB = side === 'in' ? idx : neighborIdx;
        const [outMs, inMs] = segmentHandles(keys[idxA], keys[idxB]);
        const hTime = side === 'in' ? inMs : outMs;
        const hVal = mapChannelValToPlot(getChannelHandleValue(state.track, idxA, idxB, side, actCh, angles), actRawB);
        const hx = timeToX(hTime, width), hy = valToY(hVal, bounds, height);

        cvCtx.strokeStyle = idx === state.selected ? '#f0af90' : 'rgba(240, 175, 144, 0.5)';
        cvCtx.lineWidth = 1.3;
        cvCtx.beginPath();
        cvCtx.moveTo(kx, ky);
        cvCtx.lineTo(hx, hy);
        cvCtx.stroke();

        cvCtx.fillStyle = idx === state.selected ? '#ff8500' : '#1a1a1a';
        cvCtx.strokeStyle = idx === state.selected ? '#ffd9b0' : '#c98a6b';
        cvCtx.lineWidth = 1.2;
        cvCtx.beginPath();
        cvCtx.arc(hx, hy, 3.6, 0, Math.PI * 2);
        cvCtx.fill();
        cvCtx.stroke();
      }
    }

    // Active channel keyframe vertices
    keys.forEach((k, idx) => {
      const v = mapChannelValToPlot(getChannelValue(state.track, idx, actCh, angles), actRawB);
      const kx = timeToX(k.output_ms, width), ky = valToY(v, bounds, height);
      const isAct = idx === state.selected;
      const isSel = state.selectedSet.has(idx) || isAct;

      // Blender graph-editor vertices: black, selected orange, active white
      cvCtx.fillStyle = isAct ? '#ffffff' : isSel ? '#ff8500' : '#111111';
      cvCtx.strokeStyle = isSel ? '#111111' : actMeta.color;
      cvCtx.lineWidth = 1.2;
      cvCtx.beginPath();
      cvCtx.arc(kx, ky, isAct ? 4.6 : 3.8, 0, Math.PI * 2);
      cvCtx.fill();
      cvCtx.stroke();
    });

    cvCtx.restore();

    // Playhead
    const headX = timeToX(state.playhead, width);
    if (headX >= PAD_LEFT - 4 && headX <= width - PAD_RIGHT + 4) {
      drawPlayheadBadge(cvCtx, headX, `${(state.playhead / 1000).toFixed(2)}s`, RULER_H - 2, height, '#4772b3');
    }

    // Active Modal Banner inside Graph Editor
    if (modal) {
      const txt = modal.kind === 'grab'
        ? `移動關鍵影格 (${modal.axis === 'x' ? '僅時間 X' : modal.axis === 'y' ? '僅數值 Y' : '自由 XY'}) · LMB/Enter 確認 · RMB/Esc 取消 · X/Y 鎖定軸`
        : `縮放關鍵影格時間 (倍率 ${modal.factor.toFixed(2)}x) · LMB/Enter 確認 · RMB/Esc 取消`;
      cvCtx.fillStyle = 'rgba(24, 24, 24, 0.9)';
      cvCtx.fillRect(PAD_LEFT, height - 24, plotW, 24);
      cvCtx.fillStyle = '#e6e6e6';
      cvCtx.font = '600 11px Inter, "Segoe UI", sans-serif';
      cvCtx.fillText(txt, PAD_LEFT + 8, height - 8);
    }

    // Box Select Marquee
    if (drag?.kind === 'boxSelect' && drag.editor === 'curve') {
      const rx = Math.min(drag.startPt.x, drag.curPt.x);
      const ry = Math.min(drag.startPt.y, drag.curPt.y);
      const rw = Math.abs(drag.curPt.x - drag.startPt.x);
      const rh = Math.abs(drag.curPt.y - drag.startPt.y);
      cvCtx.fillStyle = 'rgba(255, 255, 255, 0.05)';
      cvCtx.strokeStyle = 'rgba(255, 255, 255, 0.8)';
      cvCtx.lineWidth = 1.2;
      cvCtx.setLineDash([4, 3]);
      cvCtx.fillRect(rx, ry, rw, rh);
      cvCtx.strokeRect(rx, ry, rw, rh);
      cvCtx.setLineDash([]);
    }
  }

  function renderAll() {
    renderTimeline();
    renderCurve();
  }

  // =========================================================================
  // Hit Testing & Pointer Interactions
  // =========================================================================
  function localPt(event, wrap) {
    const r = wrap.getBoundingClientRect();
    return { x: event.clientX - r.left, y: event.clientY - r.top, width: Math.max(1, r.width), height: Math.max(1, r.height) };
  }

  function hitTimeline(pt) {
    const { x, y, width, height } = pt;
    if (y <= RULER_H + 2) return { kind: 'scrubRuler' };

    const layout = timelineLayout(height);
    const { lane1Mid, lane2Top, lane2Mid, lane3Top } = layout;

    // Lane 3: Mask box range bars
    if (y >= lane3Top - 2) {
      const bars = maskBarRects(width, layout);
      const searchOrder = [
        ...bars.filter(b => b.box.id === state.selectedMaskId),
        ...bars.filter(b => b.box.id !== state.selectedMaskId).reverse(),
      ];
      for (const bar of searchOrder) {
        if (y < bar.y - 3 || y > bar.y + bar.h + 3) continue;
        if (Math.abs(x - bar.x0) <= 7) return { kind: 'tlMaskEdge', boxId: bar.box.id, edge: 'from' };
        if (Math.abs(x - bar.x1) <= 7) return { kind: 'tlMaskEdge', boxId: bar.box.id, edge: 'to' };
        if (x >= bar.x0 && x <= bar.x1) return { kind: 'tlMaskBody', boxId: bar.box.id };
      }
      return { kind: 'tlMaskEmpty' };
    }

    // Upper lane keyframes
    for (const [idx, k] of state.track.keyframes.entries()) {
      const ox = timeToX(k.output_ms, width);
      if (Math.hypot(x - ox, y - lane1Mid) <= 10) {
        return { kind: 'tlKey', index: idx };
      }
    }

    // Lower lane markers & mapped dots
    if (y >= lane2Top - 4) {
      for (const [idx, m] of state.markers.entries()) {
        const mx = repTimeToX(m.time_ms, width);
        if (Math.hypot(x - mx, y - (lane2Top + 8)) <= 9) {
          return { kind: 'tlMarker', index: idx };
        }
      }
      for (const [idx, k] of state.track.keyframes.entries()) {
        const rx = repTimeToX(k.replay_ms, width);
        if (Math.hypot(x - rx, y - lane2Mid) <= 9) {
          return { kind: 'tlReplayDot', index: idx };
        }
      }
      return { kind: 'tlReplaySeek' };
    }

    return { kind: 'emptyUpper' };
  }

  function hitCurve(pt) {
    const { x, y, width, height } = pt;
    if (y <= RULER_H + 2) return { kind: 'scrubRuler' };

    const angles = computeUnwrappedAngles(state.track);
    const bounds = computeActivePlotBounds(angles);
    const actCh = state.activeChannel;
    const actRawB = computeChannelRawBounds(actCh, angles);
    const keys = state.track.keyframes;

    // 1. Handles of selected keyframe(s)
    const handleIndices = new Set([state.selected, ...state.selectedSet]);
    for (const idx of handleIndices) {
      const key = keys[idx];
      if (!key) continue;
      for (const [side, neighborIdx] of [['in', idx - 1], ['out', idx + 1]]) {
        if (neighborIdx < 0 || neighborIdx >= keys.length) continue;
        const idxA = side === 'in' ? neighborIdx : idx;
        const idxB = side === 'in' ? idx : neighborIdx;
        const [outMs, inMs] = segmentHandles(keys[idxA], keys[idxB]);
        const hTime = side === 'in' ? inMs : outMs;
        const hVal = mapChannelValToPlot(getChannelHandleValue(state.track, idxA, idxB, side, actCh, angles), actRawB);
        const hx = timeToX(hTime, width), hy = valToY(hVal, bounds, height);
        if (Math.hypot(x - hx, y - hy) <= 9) {
          return { kind: 'cvHandle', index: idx, side, bounds, actRawB };
        }
      }
    }

    // 2. Keyframes on active channel (or other visible channel to switch channel!)
    for (const [idx, k] of keys.entries()) {
      const v = mapChannelValToPlot(getChannelValue(state.track, idx, actCh, angles), actRawB);
      const kx = timeToX(k.output_ms, width), ky = valToY(v, bounds, height);
      if (Math.hypot(x - kx, y - ky) <= 10) {
        return { kind: 'cvKey', index: idx, channel: actCh, bounds, actRawB };
      }
    }

    for (const chId of state.visibleChannels) {
      if (chId === actCh) continue;
      const chRawB = computeChannelRawBounds(chId, angles);
      for (const [idx, k] of keys.entries()) {
        const v = mapChannelValToPlot(getChannelValue(state.track, idx, chId, angles), chRawB);
        const kx = timeToX(k.output_ms, width), ky = valToY(v, bounds, height);
        if (Math.hypot(x - kx, y - ky) <= 8) {
          return { kind: 'cvKey', index: idx, channel: chId, bounds, actRawB: chRawB };
        }
      }
    }

    return { kind: 'emptyPlot', bounds };
  }

  function handlePointerDown(editor, wrap, event) {
    wrap.focus?.();
    const pt = localPt(event, wrap);
    lastPointer = { editor, x: pt.x, y: pt.y };

    if (modal) {
      event.preventDefault();
      if (event.button === 0) confirmModal();
      else if (event.button === 2) cancelModal();
      return;
    }

    // Middle mouse OR Alt+Left OR Right mouse: Blender 2D Pan!
    if (event.button === 1 || event.button === 2 || (event.button === 0 && event.altKey)) {
      event.preventDefault();
      const angles = computeUnwrappedAngles(state.track);
      drag = {
        kind: 'panView',
        editor,
        wrap,
        startPt: pt,
        startTime: { ...timeView },
        startVal: computeActivePlotBounds(angles),
      };
      return;
    }

    if (event.button !== 0) return;

    if (editor === 'timeline') {
      const hit = hitTimeline(pt);
      if (hit.kind === 'scrubRuler') {
        callbacks.scrubPlayhead?.(xToTime(pt.x, pt.width));
        drag = { kind: 'scrub', editor, wrap };
        return;
      }
      if (hit.kind === 'tlMaskEdge' || hit.kind === 'tlMaskBody') {
        callbacks.selectMaskBox?.(hit.boxId, true);
        const box = state.maskSchedule?.boxes?.find(b => b.id === hit.boxId);
        if (box) {
          drag = {
            kind: 'dragMaskRange',
            editor,
            wrap,
            mode: hit.kind === 'tlMaskEdge' ? hit.edge : 'body',
            boxId: box.id,
            startFrom: box.from_ms,
            startTo: box.to_ms,
            startPt: pt,
            before: callbacks.beginMaskEdit?.(),
            moved: false,
          };
        }
        return;
      }
      if (hit.kind === 'tlMaskEmpty') {
        callbacks.seekReplayTime?.(xToRepTime(pt.x, pt.width));
        return;
      }
      if (hit.kind === 'tlMarker') {
        callbacks.clickMarker?.(hit.index, event.shiftKey);
        return;
      }
      if (hit.kind === 'tlReplayDot') {
        if (!state.selectedSet.has(hit.index) || event.shiftKey) {
          callbacks.selectKey?.(hit.index, event.shiftKey, true);
        } else {
          callbacks.selectKey?.(hit.index, false, true, true);
        }
        // Dragging a source dot changes which recording moment the keyframe shows:
        // the slope between dots is the playback speed (time-lapse, speed ramps).
        drag = {
          kind: 'moveReplayDots',
          editor,
          wrap,
          startPt: pt,
          before: callbacks.beginEdit?.(),
          anchorIndex: hit.index,
          indices: [...state.selectedSet],
          moved: false,
        };
        return;
      }
      if (hit.kind === 'tlReplaySeek') {
        callbacks.seekReplayTime?.(xToRepTime(pt.x, pt.width));
        return;
      }
      if (hit.kind === 'tlKey') {
        if (!state.selectedSet.has(hit.index) || event.shiftKey) {
          callbacks.selectKey?.(hit.index, event.shiftKey, true);
        } else {
          callbacks.selectKey?.(hit.index, false, true, true); // keep multi-selection when dragging one of them
        }
        drag = {
          kind: 'moveTlKeys',
          editor,
          wrap,
          startPt: pt,
          before: callbacks.beginEdit?.(),
          anchorIndex: hit.index,
          indices: [...state.selectedSet],
          timeSpan: timeView.endMs - timeView.startMs,
        };
        return;
      }
      // Empty upper area: click sets playhead, dragging box-selects keyframes!
      drag = {
        kind: 'boxSelect',
        editor,
        wrap,
        startPt: pt,
        curPt: pt,
        additive: event.shiftKey,
        moved: false,
      };
      return;
    }

    // Curve Editor LMB
    const hit = hitCurve(pt);
    if (hit.kind === 'scrubRuler') {
      callbacks.scrubPlayhead?.(xToTime(pt.x, pt.width));
      drag = { kind: 'scrub', editor, wrap };
      return;
    }
    if (hit.kind === 'cvHandle') {
      callbacks.selectKey?.(hit.index, false, false, true);
      drag = {
        kind: 'moveCvHandle',
        editor,
        wrap,
        index: hit.index,
        side: hit.side,
        bounds: hit.bounds,
        actRawB: hit.actRawB,
        before: callbacks.beginEdit?.(),
      };
      return;
    }
    if (hit.kind === 'cvKey') {
      if (hit.channel !== state.activeChannel) {
        callbacks.setActiveChannel?.(hit.channel);
      }
      if (!state.selectedSet.has(hit.index) || event.shiftKey) {
        callbacks.selectKey?.(hit.index, event.shiftKey, true);
      } else {
        callbacks.selectKey?.(hit.index, false, true, true);
      }
      drag = {
        kind: 'moveCvKey',
        editor,
        wrap,
        index: hit.index,
        indices: [...state.selectedSet],
        startPt: pt,
        bounds: hit.bounds,
        actRawB: hit.actRawB,
        before: callbacks.beginEdit?.(),
      };
      return;
    }

    drag = {
      kind: 'boxSelect',
      editor,
      wrap,
      startPt: pt,
      curPt: pt,
      additive: event.shiftKey,
      moved: false,
    };
  }

  listen(events, 'pointermove', event => {
    if (root && pointerId !== event.pointerId && !tlWrap.contains(event.target) && !cvWrap.contains(event.target)
        && !(modal && root.contains(ownerDocument.activeElement))) return;
    for (const [ed, w] of [['timeline', tlWrap], ['curve', cvWrap]]) {
      if (w.matches?.(':hover')) {
        const p = localPt(event, w);
        lastPointer = { editor: ed, x: p.x, y: p.y };
      }
    }

    if (modal) {
      const wrap = modal.editor === 'curve' ? cvWrap : tlWrap;
      const pt = localPt(event, wrap);
      updateModalFromPointer(pt);
      return;
    }

    if (!drag) return;
    const pt = localPt(event, drag.wrap);

    if (drag.kind === 'scrub') {
      callbacks.scrubPlayhead?.(xToTime(pt.x, pt.width));
      return;
    }

    if (drag.kind === 'panView') {
      const plotW = Math.max(1, pt.width - PAD_LEFT - PAD_RIGHT);
      const dt = -((pt.x - drag.startPt.x) / plotW) * (drag.startTime.endMs - drag.startTime.startMs);
      timeView.autoFit = false;
      timeView.startMs = drag.startTime.startMs + dt;
      timeView.endMs = drag.startTime.endMs + dt;

      if (drag.editor === 'curve') {
        const plotH = Math.max(1, pt.height - RULER_H - 24);
        const dv = ((pt.y - drag.startPt.y) / plotH) * (drag.startVal.max - drag.startVal.min);
        valueView.autoFit = false;
        valueView.min = drag.startVal.min + dv;
        valueView.max = drag.startVal.max + dv;
      }
      renderAll();
      return;
    }

    if (drag.kind === 'dragMaskRange') {
      if (!drag.moved && Math.abs(pt.x - drag.startPt.x) < 3) return;
      drag.moved = true;
      const dur = Math.max(50, state.replayDurationMs);
      let nextFrom = drag.startFrom;
      let nextTo = drag.startTo;
      if (drag.mode === 'from') {
        const raw = callbacks.snapTime?.(xToRepTime(pt.x, pt.width)) ?? Math.round(xToRepTime(pt.x, pt.width));
        const maxBound = nextTo !== null ? Math.max(0, nextTo - 50) : dur;
        nextFrom = clamp(raw, 0, maxBound);
      } else if (drag.mode === 'to') {
        const raw = callbacks.snapTime?.(xToRepTime(pt.x, pt.width)) ?? Math.round(xToRepTime(pt.x, pt.width));
        const minBound = nextFrom !== null ? Math.min(dur, nextFrom + 50) : 50;
        nextTo = clamp(raw, minBound, dur);
      } else {
        const rawDt = xToTime(pt.x, pt.width) - xToTime(drag.startPt.x, pt.width);
        const dt = callbacks.snapDelta?.(rawDt) ?? Math.round(rawDt);
        if (drag.startFrom !== null && drag.startTo !== null) {
          const span = Math.max(50, drag.startTo - drag.startFrom);
          const shiftedFrom = clamp(drag.startFrom + dt, 0, Math.max(0, dur - span));
          nextFrom = shiftedFrom;
          nextTo = shiftedFrom + span;
        } else if (drag.startFrom !== null) {
          nextFrom = clamp(drag.startFrom + dt, 0, dur);
        } else if (drag.startTo !== null) {
          nextTo = clamp(drag.startTo + dt, 50, dur);
        }
      }
      callbacks.mutateMaskBoxLive?.(drag.boxId, { from_ms: nextFrom, to_ms: nextTo });
      return;
    }

    if (drag.kind === 'moveTlKeys') {
      restoreTrack(drag.before);
      const rawTarget = callbacks.snapTime?.(xToTime(pt.x, pt.width)) ?? Math.round(xToTime(pt.x, pt.width));
      const baseMs = drag.before.keyframes[drag.anchorIndex].output_ms;
      if (drag.indices.length <= 1) {
        moveOutputKey(state.track, drag.anchorIndex, rawTarget);
      } else {
        moveOutputKeys(state.track, drag.indices, rawTarget - baseMs);
      }
      callbacks.onTrackMutatedLive?.(state.track.keyframes[drag.anchorIndex].output_ms);
      return;
    }

    if (drag.kind === 'moveReplayDots') {
      if (!drag.moved && Math.abs(pt.x - drag.startPt.x) < 3) return;
      drag.moved = true;
      restoreTrack(drag.before);
      const target = xToRepTime(pt.x, pt.width);
      const snapped = callbacks.snapTime?.(target) ?? Math.round(target);
      const delta = snapped - drag.before.keyframes[drag.anchorIndex].replay_ms;
      for (const idx of drag.indices.length ? drag.indices : [drag.anchorIndex]) {
        const base = drag.before.keyframes[idx]?.replay_ms;
        if (base == null) continue;
        setChannelValue(state.track, idx, 'replay', clamp(base + delta, 0, state.replayDurationMs));
      }
      callbacks.onTrackMutatedLive?.(state.track.keyframes[drag.anchorIndex].output_ms);
      return;
    }

    if (drag.kind === 'moveCvKey') {
      restoreTrack(drag.before);
      const rawTargetTime = callbacks.snapTime?.(xToTime(pt.x, pt.width)) ?? Math.round(xToTime(pt.x, pt.width));
      if (!event.shiftKey || Math.abs(pt.x - drag.startPt.x) >= Math.abs(pt.y - drag.startPt.y)) {
        const baseMs = drag.before.keyframes[drag.index].output_ms;
        if (drag.indices.length <= 1) moveOutputKey(state.track, drag.index, rawTargetTime);
        else moveOutputKeys(state.track, drag.indices, rawTargetTime - baseMs);
      }
      const plotVal = yToVal(pt.y, drag.bounds, pt.height);
      const rawVal = unmapPlotToChannelVal(plotVal, drag.actRawB);
      setChannelValue(state.track, drag.index, state.activeChannel, rawVal);
      callbacks.onTrackMutatedLive?.(state.track.keyframes[drag.index].output_ms);
      return;
    }

    if (drag.kind === 'moveCvHandle') {
      restoreTrack(drag.before);
      const key = state.track.keyframes[drag.index];
      const prevMode = key._tangentMode;
      // Blender behavior: dragging an Auto Clamped ('smooth') handle turns it into 'aligned'; 'free' stays independent!
      const coupled = prevMode === 'smooth' || prevMode === 'aligned';
      key._tangentMode = coupled ? 'aligned' : 'free';
      const rawTime = xToTime(pt.x, pt.width);
      const plotVal = yToVal(pt.y, drag.bounds, pt.height);
      const rawVal = unmapPlotToChannelVal(plotVal, drag.actRawB);
      setChannelHandle(state.track, drag.index, drag.side, state.activeChannel, rawTime, rawVal, coupled);
      callbacks.onTrackMutatedLive?.();
      return;
    }

    if (drag.kind === 'boxSelect') {
      drag.curPt = pt;
      if (Math.hypot(pt.x - drag.startPt.x, pt.y - drag.startPt.y) > 4) drag.moved = true;
      renderAll();
    }
  });

  listen(events, 'pointerup', event => {
    if (root && pointerId !== event.pointerId) return;
    pointerId = pointerCanvas = undefined;
    if (!drag) return;
    const cur = drag;
    drag = null;

    if (cur.kind === 'boxSelect') {
      if (!cur.moved) {
        callbacks.scrubPlayhead?.(xToTime(cur.startPt.x, cur.startPt.width));
      } else {
        const x0 = Math.min(cur.startPt.x, cur.curPt.x), x1 = Math.max(cur.startPt.x, cur.curPt.x);
        const y0 = Math.min(cur.startPt.y, cur.curPt.y), y1 = Math.max(cur.startPt.y, cur.curPt.y);
        const hits = [];
        if (cur.editor === 'timeline') {
          state.track.keyframes.forEach((k, idx) => {
            const ox = timeToX(k.output_ms, cur.curPt.width);
            if (ox >= x0 && ox <= x1) hits.push(idx);
          });
        } else {
          const angles = computeUnwrappedAngles(state.track);
          const bounds = computeActivePlotBounds(angles);
          const actRawB = computeChannelRawBounds(state.activeChannel, angles);
          state.track.keyframes.forEach((k, idx) => {
            const kx = timeToX(k.output_ms, cur.curPt.width);
            const v = mapChannelValToPlot(getChannelValue(state.track, idx, state.activeChannel, angles), actRawB);
            const ky = valToY(v, bounds, cur.curPt.height);
            if (kx >= x0 && kx <= x1 && ky >= y0 && ky <= y1) hits.push(idx);
          });
        }
        if (hits.length) callbacks.setBoxSelection?.(hits, cur.additive);
      }
      renderAll();
      return;
    }

    if (cur.kind === 'dragMaskRange') {
      if (cur.moved && cur.before) {
        callbacks.finishMaskEdit?.(cur.before, false, '已調整遮罩時間區間');
      } else if (cur.before) {
        callbacks.finishMaskEdit?.(cur.before, true);
      }
      return;
    }
    if (cur.kind === 'moveReplayDots' && !cur.moved) {
      callbacks.finishEdit?.(cur.before, true);
      return;
    }
    if (cur.before) {
      callbacks.finishEdit?.(cur.before, false, cur.kind === 'moveReplayDots' ? '已調整關鍵影格的錄影時間' : '已更新時間軸／曲線關鍵影格');
    }
  });

  function handleWheel(editor, wrap, event) {
    event.preventDefault();
    const pt = localPt(event, wrap);
    const factor = event.deltaY > 0 ? 1.15 : 0.87;

    // Zoom Time X unless Ctrl+Wheel in Curve Editor (which zooms Value Y only)
    const zoomX = !(editor === 'curve' && event.ctrlKey && !event.shiftKey);
    const zoomY = editor === 'curve' && !event.shiftKey;

    if (zoomX) {
      const anchorMs = xToTime(pt.x, pt.width);
      const curSpan = Math.max(200, timeView.endMs - timeView.startMs);
      const nextSpan = clamp(curSpan * factor, 250, Math.max(60000, fitEndMs() * 8));
      const ratio = clamp((pt.x - PAD_LEFT) / Math.max(1, pt.width - PAD_LEFT - PAD_RIGHT), 0, 1);
      timeView.autoFit = false;
      timeView.startMs = anchorMs - ratio * nextSpan;
      timeView.endMs = timeView.startMs + nextSpan;
    }

    if (zoomY) {
      const angles = computeUnwrappedAngles(state.track);
      const b = computeActivePlotBounds(angles);
      const anchorVal = yToVal(pt.y, b, pt.height);
      const curSpan = Math.max(1e-3, b.max - b.min);
      const nextSpan = clamp(curSpan * factor, 0.05, 500000);
      const top = RULER_H + 10, bottom = pt.height - 14;
      const ratioFromBottom = clamp((bottom - pt.y) / Math.max(1, bottom - top), 0, 1);
      valueView.autoFit = false;
      valueView.min = anchorVal - ratioFromBottom * nextSpan;
      valueView.max = valueView.min + nextSpan;
    }

    renderAll();
  }

  listen(timelineCanvas, 'contextmenu', e => e.preventDefault());
  listen(curveCanvas, 'contextmenu', e => e.preventDefault());
  listen(timelineCanvas, 'pointerdown', e => {
    pointerId = e.pointerId;
    pointerCanvas = timelineCanvas;
    handlePointerDown('timeline', tlWrap, e);
    if (root && drag) timelineCanvas.setPointerCapture?.(e.pointerId);
  });
  listen(curveCanvas, 'pointerdown', e => {
    pointerId = e.pointerId;
    pointerCanvas = curveCanvas;
    handlePointerDown('curve', cvWrap, e);
    if (root && drag) curveCanvas.setPointerCapture?.(e.pointerId);
  });
  listen(timelineCanvas, 'wheel', e => handleWheel('timeline', tlWrap, e), { passive: false });
  listen(curveCanvas, 'wheel', e => handleWheel('curve', cvWrap, e), { passive: false });

  // =========================================================================
  // Blender Keyboard Modal Operators in Timeline & Graph Editor (G, S, A, B, V, Home)
  // =========================================================================
  function startModal(kind, editor) {
    if (!state.track.keyframes.length) return;
    const wrap = editor === 'curve' ? cvWrap : tlWrap;
    const angles = computeUnwrappedAngles(state.track);
    const bounds = computeActivePlotBounds(angles);
    const actRawB = computeChannelRawBounds(state.activeChannel, angles);
    modal = {
      kind, // 'grab' | 'scale'
      editor,
      before: callbacks.beginEdit?.(),
      indices: [...state.selectedSet],
      startX: lastPointer.x,
      startY: lastPointer.y,
      bounds,
      actRawB,
      axis: null, // null | 'x' | 'y'
      factor: 1,
    };
    void wrap;
    renderAll();
  }

  function updateModalFromPointer(pt) {
    if (!modal) return;
    restoreTrack(modal.before);
    const plotW = Math.max(1, pt.width - PAD_LEFT - PAD_RIGHT);

    if (modal.kind === 'grab') {
      if (modal.axis !== 'y') {
        const dt = ((pt.x - modal.startX) / plotW) * (timeView.endMs - timeView.startMs);
        const snappedDt = callbacks.snapDelta?.(dt) ?? Math.round(dt);
        moveOutputKeys(state.track, modal.indices, snappedDt);
      }
      if (modal.editor === 'curve' && modal.axis !== 'x') {
        const top = RULER_H + 10, bottom = pt.height - 14;
        const dPlot = -((pt.y - modal.startY) / Math.max(1, bottom - top)) * (modal.bounds.max - modal.bounds.min);
        const rawSpan = modal.actRawB.max - modal.actRawB.min;
        const dRaw = state.normalize ? dPlot * (rawSpan / 2) : dPlot;
        for (const idx of modal.indices) {
          const baseVal = getChannelValue(modal.before, idx, state.activeChannel);
          setChannelValue(state.track, idx, state.activeChannel, baseVal + dRaw);
        }
      }
      callbacks.onTrackMutatedLive?.();
      return;
    }

    if (modal.kind === 'scale') {
      const refDist = Math.max(30, Math.abs(modal.startX - timeToX(state.playhead, pt.width)));
      const curDist = pt.x - timeToX(state.playhead, pt.width);
      const sign = modal.startX >= timeToX(state.playhead, pt.width) ? 1 : -1;
      modal.factor = clamp((curDist * sign) / refDist, 0.05, 10);
      scaleOutputKeys(state.track, modal.indices, modal.factor, state.playhead);
      callbacks.onTrackMutatedLive?.();
    }
  }

  function confirmModal() {
    if (!modal) return;
    const cur = modal;
    modal = null;
    callbacks.finishEdit?.(cur.before, false, cur.kind === 'scale' ? '已縮放關鍵影格時間區間 (S)' : '已移動關鍵影格 (G)');
    renderAll();
  }

  function cancelModal() {
    if (!modal) return;
    const cur = modal;
    modal = null;
    callbacks.finishEdit?.(cur.before, true);
    renderAll();
  }

  function handleKeyDown(event) {
    if (modal) {
      if (event.key === 'Enter') { event.preventDefault(); confirmModal(); return; }
      if (event.key === 'Escape') { event.preventDefault(); cancelModal(); return; }
      const lower = event.key.toLowerCase();
      if (modal.kind === 'grab' && (lower === 'x' || lower === 'y')) {
        event.preventDefault();
        modal.axis = modal.axis === lower ? null : lower;
        const wrap = modal.editor === 'curve' ? cvWrap : tlWrap;
        updateModalFromPointer({ x: lastPointer.x, y: lastPointer.y, width: wrap.clientWidth, height: wrap.clientHeight });
      }
      return;
    }

    if (event.target.matches?.('input,select,textarea') || (root ?? ownerDocument).querySelector('dialog[open]')) return;
    const overTl = tlWrap.matches?.(':hover') || ownerDocument.activeElement === timelineCanvas;
    const overCv = cvWrap.matches?.(':hover') || ownerDocument.activeElement === curveCanvas;
    if (!overTl && !overCv) return;
    const editor = overCv ? 'curve' : 'timeline';
    const lower = event.key.toLowerCase();

    if (event.key === 'Home') {
      event.preventDefault();
      frameAll(editor === 'curve');
      return;
    }
    if (!event.ctrlKey && !event.metaKey) {
      if (lower === 'g') { event.preventDefault(); startModal('grab', editor); }
      else if (lower === 's') { event.preventDefault(); startModal('scale', editor); }
      else if (lower === 'a') {
        event.preventDefault();
        callbacks.selectAllKeys?.(!event.altKey);
      }
      else if (lower === 'i') {
        event.preventDefault();
        callbacks.insertKeyAtPlayhead?.();
      }
      else if (event.shiftKey && lower === 'd') {
        event.preventDefault();
        callbacks.duplicateSelected?.();
        startModal('grab', editor);
      }
      else if (lower === 'x') {
        event.preventDefault();
        callbacks.deleteSelected?.();
      }
      else if (lower === 'v') {
        event.preventDefault();
        callbacks.cycleTangentMode?.();
      }
    }
  }

  function releasePointer() {
    if (pointerCanvas?.hasPointerCapture?.(pointerId)) pointerCanvas.releasePointerCapture(pointerId);
    pointerId = pointerCanvas = undefined;
  }

  function clearInteraction() {
    releasePointer();
    if (modal) cancelModal();
    const current = drag;
    drag = null;
    if (current?.kind === 'dragMaskRange' && current.before) {
      callbacks.finishMaskEdit?.(current.before, true);
    } else if (current?.before) callbacks.finishEdit?.(current.before, true);
    else if (current) renderAll();
  }

  listen(events, 'pointercancel', event => {
    if (pointerId === event.pointerId) clearInteraction();
  });
  if (!root) listen(events, 'keydown', handleKeyDown);
  const observer = new ResizeObserver(() => renderAll());
  observer.observe(tlWrap);
  observer.observe(cvWrap);

  return {
    handleKeyDown,
    clearInteraction,
    modalActive: () => modal !== null,
    dispose() {
      listeners.abort();
      observer.disconnect?.();
      releasePointer();
    },
    update(nextState, resetZoom = false) {
      state = { ...state, ...nextState };
      if (resetZoom) {
        timeView.autoFit = true;
        valueView.autoFit = true;
      }
      renderAll();
    },
    frameAll,
    renderAll,
  };
}
