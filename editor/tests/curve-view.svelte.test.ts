import { describe, expect, it } from 'vitest';
import { CurveView } from '../src/lib/state/curve-view.svelte.js';

describe('CurveView', () => {
  it('applies channel presets and keeps the active channel for the all preset', () => {
    const curves = new CurveView();
    curves.applyPreset('rot');
    expect([...curves.visibleChannels]).toEqual(['yaw', 'pitch', 'roll']);
    expect(curves.activeChannel).toBe('yaw');
    expect(curves.normalize).toBe(true);
    curves.applyPreset('replay');
    expect([...curves.visibleChannels]).toEqual(['replay']);
    expect(curves.activeChannel).toBe('replay');
    expect(curves.normalize).toBe(false);
    curves.applyPreset('all');
    expect([...curves.visibleChannels]).toEqual(['x', 'y', 'z', 'yaw', 'pitch', 'roll', 'fov', 'replay']);
    expect(curves.activeChannel).toBe('replay');
    expect(curves.normalize).toBe(true);
    curves.applyPreset('pos');
    expect([...curves.visibleChannels]).toEqual(['x', 'y', 'z']);
    expect(curves.activeChannel).toBe('x');
  });

  it('supports exclusive and additive selection without hiding the last channel or affecting another instance', () => {
    const curves = new CurveView();
    const other = new CurveView();
    curves.select('y', false);
    curves.toggleVisibility('y');
    expect([...curves.visibleChannels]).toEqual(['y']);
    expect(curves.normalize).toBe(false);
    curves.select('yaw', true);
    curves.activate('replay');
    curves.toggleVisibility('y');
    expect(curves.activeChannel).toBe('replay');
    expect([...curves.visibleChannels]).toEqual(['yaw', 'replay']);
    expect(other.activeChannel).toBe('x');
    expect([...other.visibleChannels]).toEqual(['x', 'y', 'z']);
    expect(other.normalize).toBe(true);
  });
});
