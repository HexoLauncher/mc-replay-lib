import type { EditorBackend } from '../backend.js';
import {
  SHOTS,
  bakeFollow,
  followRange,
  followReplaySpan,
  loadOccupancy,
  occupancyBoxes,
  planFollow,
  preparePath,
} from '../core/follow.js';
import { clamp, clone } from '../core/model.js';
import type { CameraTrack } from '../types.js';
import type { CameraDocument } from './camera-document.svelte.js';
import { clock } from './clock.js';
import type { FollowTargetOption, ReplayData } from './replay-data.svelte.js';

export interface FollowShotRow {
  at: number;
  shot: string;
}

export interface BakeFollowHooks {
  stopPlayback: () => void;
  onStatus: (message: string) => void;
  onCommit: (before: CameraTrack, label: string) => void;
  onRollback: () => void;
}

const planText = (plan: { at: number; shot: string }[]) =>
  plan.map(p => `${p.at.toFixed(1)}s ${SHOTS[p.shot as keyof typeof SHOTS]?.label ?? p.shot}`).join(' → ');

export class FollowSettings {
  planMode = $state<'auto' | 'manual'>('auto');
  side = $state<'right' | 'left'>('right');
  target = $state('');
  distance = $state(6);
  elevation = $state(20);
  softness = $state(50);
  avoid = $state(true);
  opening = $state(true);
  ending = $state(true);
  allowed = $state<string[]>(['close', 'side', 'lead', 'orbit']);
  shots = $state<FollowShotRow[]>([{ at: 0, shot: 'chase' }]);

  readonly targets = $derived.by(() => this.replayData.playerTargets);

  readonly rangeLabel = $derived.by(() => {
    this.cameraDocument.revision;
    const range = followRange(
      this.cameraDocument.track,
      this.cameraDocument.selected,
      this.cameraDocument.selectedSet,
    );
    if (!range) return '至少需要兩個關鍵影格';
    const keys = this.cameraDocument.track.keyframes;
    return `範圍：影格 #${range.startIdx + 1} → #${range.endIdx + 1}（輸出 ${clock(keys[range.startIdx].output_ms)} – ${clock(keys[range.endIdx].output_ms)}）`;
  });

  constructor(
    private readonly cameraDocument: CameraDocument,
    private readonly replayData: ReplayData,
  ) {}

  syncTarget() {
    if (!this.targets.some(target => target.key === this.target)) {
      this.target = this.targets[0]?.key ?? '';
    }
  }

  selectTargetIfAvailable(key: string | null) {
    if (key && this.targets.some(target => target.key === key)) {
      this.target = key;
    }
  }

  setPlanMode(mode: 'auto' | 'manual') {
    this.planMode = mode;
  }

  setSide(side: 'right' | 'left') {
    this.side = side;
  }

  updateShot(index: number, field: 'at' | 'shot', value: string | number) {
    const row = this.shots[index];
    if (!row) return;
    if (field === 'at') row.at = Math.max(0, Number(value) || 0);
    if (field === 'shot') row.shot = String(value);
    this.shots.sort((a, b) => a.at - b.at);
  }

  removeShot(index: number) {
    if (this.shots.length < 2) return;
    this.shots.splice(index, 1);
    this.shots[0].at = 0;
  }

  addShot() {
    const last = this.shots.at(-1);
    if (!last) return;
    this.shots.push({ at: last.at + 4, shot: last.shot === 'chase' ? 'side' : 'chase' });
  }

  options() {
    return {
      distance: Math.max(1.5, Number(this.distance) || 6),
      elevation: clamp(Number(this.elevation) || 0, -10, 80),
      softness: clamp(Number(this.softness) || 0, 0, 100),
      side: this.side,
      opening: this.opening,
      ending: this.ending,
      allowed: ['chase', ...this.allowed, 'flyin', 'reveal'],
      plan: this.planMode === 'manual' ? this.shots.map(p => ({ ...p })) : null,
    };
  }

  async fetchPath(
    target: FollowTargetOption,
    span: { startMs: number; endMs: number },
    backend: Pick<EditorBackend, 'entityPath'>,
    requestSignal: AbortSignal,
  ) {
    const samples = [];
    for (const traj of target.trajectories) {
      if (this.replayData.backendOnline) {
        const body = await backend.entityPath(
          traj.entity_id,
          Math.max(0, span.startMs - 1000),
          span.endMs + 1000,
          requestSignal,
        );
        requestSignal.throwIfAborted();
        samples.push(...body.samples);
      } else {
        samples.push(...traj.samples);
      }
    }
    return preparePath(samples);
  }

  async generateFromAuto(
    backend: Pick<EditorBackend, 'entityPath'>,
    lifecycleSignal: AbortSignal,
    onStatus: (message: string) => void,
  ) {
    const target = this.targets.find(t => t.key === this.target);
    const range = followRange(
      this.cameraDocument.track,
      this.cameraDocument.selected,
      this.cameraDocument.selectedSet,
    );
    if (!target || !range) {
      onStatus(range ? '請先選擇要跟隨的玩家' : '至少需要兩個關鍵影格');
      return;
    }
    try {
      const path = await this.fetchPath(
        target,
        followReplaySpan(this.cameraDocument.track, range),
        backend,
        this.replayData.workSignal,
      );
      lifecycleSignal.throwIfAborted();
      if (!path.length) throw Error('這段錄影時間內沒有此玩家的位置');
      const keys = this.cameraDocument.track.keyframes;
      const { plan } = planFollow(
        this.cameraDocument.track,
        keys[range.startIdx].output_ms,
        keys[range.endIdx].output_ms,
        path,
        { ...this.options(), plan: null, grid: null },
      );
      this.shots = plan.map((p: { at: number; shot: string }) => ({ at: Math.round(p.at * 10) / 10, shot: p.shot }));
      onStatus(`已依 ${target.name} 的移動產生 ${plan.length} 段鏡頭，可再修改`);
    } catch (error) {
      onStatus(`無法產生鏡頭：${(error as Error).message}`);
    }
  }

  async bake(
    backend: Pick<EditorBackend, 'entityPath' | 'occupancy'>,
    lifecycleSignal: AbortSignal,
    hooks: BakeFollowHooks,
  ) {
    const target = this.targets.find(t => t.key === this.target);
    const range = followRange(
      this.cameraDocument.track,
      this.cameraDocument.selected,
      this.cameraDocument.selectedSet,
    );
    if (!target || !range) {
      hooks.onStatus(range ? '請先選擇要跟隨的玩家' : '至少需要兩個關鍵影格');
      return;
    }
    hooks.stopPlayback();
    const before = clone(this.cameraDocument.track);
    const requestSignal = this.replayData.workSignal;
    try {
      hooks.onStatus(`正在讀取 ${target.name} 的移動路徑…`);
      const span = followReplaySpan(this.cameraDocument.track, range);
      const path = await this.fetchPath(target, span, backend, requestSignal);
      requestSignal.throwIfAborted();
      const options = this.options();
      let grid = null;
      if (this.avoid && this.replayData.backendOnline && path.length) {
        hooks.onStatus('正在讀取周圍方塊以避開障礙…');
        try {
          grid = await loadOccupancy(occupancyBoxes(path, span), box => backend.occupancy(box, requestSignal));
        } catch (error) {
          hooks.onStatus(`讀不到周圍方塊（${(error as Error).message}），不避障繼續`);
        }
      }
      requestSignal.throwIfAborted();
      lifecycleSignal.throwIfAborted();
      const result = bakeFollow(this.cameraDocument.track, range, path, { ...options, grid });
      this.cameraDocument.track = result.track;
      this.cameraDocument.selected = result.firstIndex;
      this.cameraDocument.selectedSet = new Set(
        Array.from({ length: result.lastIndex - result.firstIndex + 1 }, (_, i) => result.firstIndex + i),
      );
      const notes = [];
      if (!grid) notes.push('未避障');
      else if (result.fallback) notes.push(`${(result.fallback / 10).toFixed(1)} 秒找不到無遮擋位置`);
      hooks.onCommit(
        before,
        `已烘焙跟隨 ${target.name}：${planText(result.plan)}（${result.lastIndex - result.firstIndex + 1} 個關鍵影格${notes.length ? '，' + notes.join('，') : ''}）`,
      );
    } catch (error) {
      if (requestSignal.aborted || lifecycleSignal.aborted) return;
      this.cameraDocument.track = before;
      hooks.onRollback();
      hooks.onStatus(`跟隨失敗：${(error as Error).message}`);
    }
  }
}
