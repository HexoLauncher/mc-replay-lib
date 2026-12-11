import { SvelteSet } from 'svelte/reactivity';
import { CHANNELS } from '../rendering/editors2d.js';

export class CurveView {
  activeChannel = $state('x');
  visibleChannels = $state.raw(new SvelteSet(['x', 'y', 'z']));
  normalize = $state(true);

  activate(channel: string) {
    this.activeChannel = channel;
    this.visibleChannels.add(channel);
  }

  select(channel: string, add: boolean) {
    if (add) {
      this.activate(channel);
    } else {
      this.activeChannel = channel;
      this.visibleChannels = new SvelteSet([channel]);
      this.normalize = false;
    }
  }

  toggleVisibility(channel: string) {
    if (this.visibleChannels.has(channel) && this.visibleChannels.size > 1) {
      this.visibleChannels.delete(channel);
    } else {
      this.visibleChannels.add(channel);
    }
  }

  applyPreset(preset: string) {
    switch (preset) {
      case 'pos':
        this.visibleChannels = new SvelteSet(['x', 'y', 'z']);
        this.activeChannel = 'x';
        this.normalize = true;
        break;
      case 'rot':
        this.visibleChannels = new SvelteSet(['yaw', 'pitch', 'roll']);
        this.activeChannel = 'yaw';
        this.normalize = true;
        break;
      case 'replay':
        this.select('replay', false);
        break;
      case 'all':
        this.visibleChannels = new SvelteSet(CHANNELS.map(channel => channel.id));
        this.normalize = true;
        break;
    }
  }
}
