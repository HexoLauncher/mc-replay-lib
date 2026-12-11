import { mount } from 'svelte';
import 'mc-replay-editor/styles.css';
import Host from './Host.svelte';
import './host.css';

const target = document.getElementById('host');
if (!target) throw new Error('Missing host mount point');
mount(Host, { target });
