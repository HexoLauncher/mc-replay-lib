import { mount } from 'svelte';
import { createHttpBackend, ReplayEditor } from './lib/index.js';

const target = document.getElementById('app');
if (!target) throw new Error('Missing standalone editor mount point');

mount(ReplayEditor, {
  target,
  props: { backend: createHttpBackend(''), storageKey: '' },
});
