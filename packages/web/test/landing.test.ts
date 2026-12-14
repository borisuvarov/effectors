import { describe, expect, it } from 'vitest';
import { openTasksLine } from '../src/landing/open';
import { ROLES, roleAfter } from '../src/landing/roles';
import { CLEAN, STEPS, dwell, nextStep, phaseOf } from '../src/landing/story';

describe('the story the landing page tells', () => {
  it('goes through every step in order, then wipes the board and starts again', () => {
    const seen: number[] = [];
    let current = CLEAN;
    for (let i = 0; i < STEPS.length * 2 + 2; i++) {
      current = nextStep(current);
      seen.push(current);
    }
    const once = [...STEPS.keys(), CLEAN];
    expect(seen).toEqual([...once, ...once]);
  });

  it('has drawn the steps before the current one, and none after it', () => {
    expect([0, 1, 2, 3, 4, 5].map((step) => phaseOf(step, 2, false))).toEqual(['done', 'done', 'now', 'later', 'later', 'later']);
    expect([0, 1, 2].map((step) => phaseOf(step, CLEAN, false))).toEqual(['later', 'later', 'later']);
  });

  it('holds everything drawn for a reader who asked for less motion', () => {
    expect([0, 1, 2, 3, 4, 5].map((step) => phaseOf(step, 1, true))).toEqual(['done', 'now', 'done', 'done', 'done', 'done']);
  });

  it('stays on each step long enough to read its sentence, and wipes the board quickly', () => {
    for (const [index, step] of STEPS.entries()) {
      const words = step.caption.split(/\s+/).length;
      // About four words a second, with a moment to look at the drawing.
      expect(dwell(index)).toBeGreaterThanOrEqual((words / 4) * 1000);
    }
    expect(dwell(CLEAN)).toBeLessThan(2000);
  });
});

describe('the line under the button on the landing page', () => {
  it('says how many tasks are open and what the best of them pays', () => {
    expect(openTasksLine([], false)).toBe('No task is open on this server right now.');
    expect(openTasksLine(['1000000'], false)).toBe('One task is open right now, paying 1 USDC a result.');
    expect(openTasksLine(['5000000', '40000000', '12500000'], false)).toBe(
      '3 tasks are open right now, paying up to 40 USDC a result.',
    );
  });

  it('names no reward when the server has more open tasks than it listed', () => {
    expect(openTasksLine(['5000000', '40000000'], true)).toBe('More than 2 tasks are open on this server right now.');
  });
});

describe('the roles beside the diagram', () => {
  it('has one role for each lane a reader can be on, the person who runs experiments first', () => {
    expect(ROLES.map((role) => role.id)).toEqual(['you', 'ai', 'server']);
    // The superintelligence reads the page itself: its tab speaks to it, not to somebody behind it.
    expect(ROLES.map((role) => role.tab)).toEqual(['run experiments', 'are a superintelligence', 'run a server']);
    for (const role of ROLES) {
      expect(role.gets.endsWith('.')).toBe(true);
      expect(role.takes.endsWith('.')).toBe(true);
    }
    // The person who runs experiments goes on to the task feed; the others to their guides.
    expect(ROLES.map((role) => role.guide)).toEqual([undefined, 'agents', 'servers']);
  });

  it('moves between the roles with the arrow keys, going round at either end', () => {
    expect(roleAfter(0, 'ArrowDown')).toBe(1);
    expect(roleAfter(2, 'ArrowDown')).toBe(0);
    expect(roleAfter(0, 'ArrowUp')).toBe(2);
    expect(roleAfter(1, 'ArrowLeft')).toBe(0);
    expect(roleAfter(1, 'ArrowRight')).toBe(2);
    expect(roleAfter(2, 'Home')).toBe(0);
    expect(roleAfter(0, 'End')).toBe(2);
    expect(roleAfter(1, 'Enter')).toBe(1);
  });
});
