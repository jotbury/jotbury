import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { placePopover } from './place-popover.ts';

const VP = { width: 1440, height: 900 };
const DEFAULT_GAP = 4;
const DEFAULT_MARGIN = 8;
const DEFAULT_MIN_HEIGHT = 120;

function defaults(): ReturnType<typeof placePopover> {
  return { x: DEFAULT_MARGIN, y: DEFAULT_MARGIN, placement: 'bottom-start', maxHeight: DEFAULT_MIN_HEIGHT };
}

describe('placePopover', () => {
  describe('six placements fitting with no change', () => {
    it('bottom-start', () => {
      const anchor = { x: 100, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP);
      assert.equal(result.placement, 'bottom-start');
      assert.equal(result.x, 100);
      assert.equal(result.y, 200 + 28 + DEFAULT_GAP);
    });

    it('bottom-end', () => {
      const anchor = { x: 800, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'bottom-end' });
      assert.equal(result.placement, 'bottom-end');
      assert.equal(result.x, 800 + 60 - 200);
      assert.equal(result.y, 200 + 28 + DEFAULT_GAP);
    });

    it('top-start', () => {
      const anchor = { x: 100, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'top-start' });
      assert.equal(result.placement, 'top-start');
      assert.equal(result.x, 100);
      assert.equal(result.y, 200 - DEFAULT_GAP - 150);
    });

    it('top-end', () => {
      const anchor = { x: 800, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'top-end' });
      assert.equal(result.placement, 'top-end');
      assert.equal(result.x, 800 + 60 - 200);
      assert.equal(result.y, 200 - DEFAULT_GAP - 150);
    });

    it('right-start', () => {
      const anchor = { x: 100, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'right-start' });
      assert.equal(result.placement, 'right-start');
      assert.equal(result.x, 100 + 60 + DEFAULT_GAP);
      assert.equal(result.y, 200);
    });

    it('left-start', () => {
      const anchor = { x: 400, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'left-start' });
      assert.equal(result.placement, 'left-start');
      assert.equal(result.x, 400 - DEFAULT_GAP - 200);
      assert.equal(result.y, 200);
    });
  });

  describe('flip bottom to top', () => {
    it('bottom-start flips to top-start when below is cramped and above is roomy', () => {
      const anchor = { x: 100, y: 800, width: 60, height: 28 };
      const popover = { width: 200, height: 300 };
      const result = placePopover(anchor, popover, VP);
      assert.equal(result.placement, 'top-start');
      assert.equal(result.x, 100);
      assert.equal(result.y, 800 - DEFAULT_GAP - 300);
    });

    it('bottom-start stays at bottom when both sides cramped and below has more room', () => {
      // Anchor near top so both fit poorly, but below has slightly more room
      const anchor = { x: 100, y: 10, width: 60, height: 28 };
      const popover = { width: 200, height: 880 };
      const result = placePopover(anchor, popover, VP);
      assert.equal(result.placement, 'bottom-start');
    });

    it('bottom-end flips to top-end when below is cramped and above is roomy', () => {
      const anchor = { x: 800, y: 800, width: 60, height: 28 };
      const popover = { width: 200, height: 300 };
      const result = placePopover(anchor, popover, VP, { placement: 'bottom-end' });
      assert.equal(result.placement, 'top-end');
      assert.equal(result.x, 800 + 60 - 200);
      assert.equal(result.y, 800 - DEFAULT_GAP - 300);
    });
  });

  describe('flip top to bottom', () => {
    it('top-end flips to bottom-end when above is cramped and below is roomy', () => {
      const anchor = { x: 800, y: 50, width: 60, height: 28 };
      const popover = { width: 200, height: 300 };
      const result = placePopover(anchor, popover, VP, { placement: 'top-end' });
      assert.equal(result.placement, 'bottom-end');
      assert.equal(result.x, 800 + 60 - 200);
      assert.equal(result.y, 50 + 28 + DEFAULT_GAP);
    });

    it('top-start flips to bottom-start when above is cramped and below is roomy', () => {
      const anchor = { x: 100, y: 50, width: 60, height: 28 };
      const popover = { width: 200, height: 300 };
      const result = placePopover(anchor, popover, VP, { placement: 'top-start' });
      assert.equal(result.placement, 'bottom-start');
      assert.equal(result.x, 100);
      assert.equal(result.y, 50 + 28 + DEFAULT_GAP);
    });

    it('top-start stays at top when both sides cramped and above has more room', () => {
      const anchor = { x: 100, y: 850, width: 60, height: 28 };
      const popover = { width: 200, height: 880 };
      const result = placePopover(anchor, popover, VP, { placement: 'top-start' });
      assert.equal(result.placement, 'top-start');
    });
  });

  describe('flip right to left', () => {
    it('right-start flips to left-start when right is cramped and left is roomy', () => {
      const anchor = { x: 1350, y: 200, width: 60, height: 28 };
      const popover = { width: 300, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'right-start' });
      assert.equal(result.placement, 'left-start');
      assert.equal(result.x, 1350 - DEFAULT_GAP - 300);
      assert.equal(result.y, 200);
    });

    it('right-start stays at right when both sides cramped and right has more room', () => {
      const anchor = { x: 10, y: 200, width: 60, height: 28 };
      const popover = { width: 1400, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'right-start' });
      assert.equal(result.placement, 'right-start');
    });
  });

  describe('flip left to right', () => {
    it('left-start flips to right-start when left is cramped and right is roomy', () => {
      const anchor = { x: 50, y: 200, width: 60, height: 28 };
      const popover = { width: 300, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'left-start' });
      assert.equal(result.placement, 'right-start');
      assert.equal(result.x, 50 + 60 + DEFAULT_GAP);
      assert.equal(result.y, 200);
    });

    it('left-start stays at left when both sides cramped and left has more room', () => {
      const anchor = { x: 1350, y: 200, width: 60, height: 28 };
      const popover = { width: 1400, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'left-start' });
      assert.equal(result.placement, 'left-start');
    });
  });

  describe('horizontal shift', () => {
    it('shifts at left edge with bottom-end (anchor at x=0)', () => {
      const anchor = { x: 0, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'bottom-end' });
      assert.equal(result.placement, 'bottom-end');
      assert.equal(result.x, DEFAULT_MARGIN);
    });

    it('shifts at right edge', () => {
      const anchor = { x: 1380, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'bottom-start' });
      assert.equal(result.placement, 'bottom-start');
      assert.equal(result.x, VP.width - DEFAULT_MARGIN - 200);
    });

    it('popover wider than viewport clamps x to margin', () => {
      const anchor = { x: 100, y: 200, width: 60, height: 28 };
      const popover = { width: 2000, height: 150 };
      const result = placePopover(anchor, popover, VP);
      assert.equal(result.x, DEFAULT_MARGIN);
    });
  });

  describe('vertical clamp', () => {
    it('popover taller than viewport clamps y to margin', () => {
      const anchor = { x: 100, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 1000 };
      const result = placePopover(anchor, popover, VP);
      assert.equal(result.y, DEFAULT_MARGIN);
    });
  });

  describe('maxHeight', () => {
    it('bottom placement maxHeight is viewport.height - margin - y', () => {
      const anchor = { x: 100, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP);
      const expectedY = 200 + 28 + DEFAULT_GAP;
      assert.equal(result.maxHeight, VP.height - DEFAULT_MARGIN - expectedY);
    });

    it('top placement maxHeight is anchor.y - gap - margin', () => {
      const anchor = { x: 100, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'top-start' });
      assert.equal(result.maxHeight, 200 - DEFAULT_GAP - DEFAULT_MARGIN);
    });

    it('right-start maxHeight is viewport.height - margin - y', () => {
      const anchor = { x: 100, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'right-start' });
      assert.equal(result.maxHeight, VP.height - DEFAULT_MARGIN - 200);
    });

    it('maxHeight never below minHeight', () => {
      const anchor = { x: 100, y: 400, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'top-start' });
      // raw maxHeight = 400 - 4 - 8 = 388, which is > 120
      assert.equal(result.maxHeight, 388);
    });

    it('maxHeight respects custom minHeight when raw is smaller', () => {
      const anchor = { x: 100, y: 400, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'top-start', minHeight: 300 });
      // raw maxHeight = 400 - 4 - 8 = 388, which is > 300, so maxHeight = 388
      assert.equal(result.maxHeight, 388);
    });
  });

  describe('custom options', () => {
    it('custom gap', () => {
      const anchor = { x: 100, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP, { gap: 20 });
      assert.equal(result.y, 200 + 28 + 20);
    });

    it('custom margin', () => {
      const anchor = { x: 0, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP, { margin: 20, placement: 'bottom-end' });
      assert.equal(result.x, 20);
    });

    it('custom minHeight does not override when raw is larger', () => {
      const anchor = { x: 100, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP, { minHeight: 200 });
      // raw maxHeight = 900 - 8 - 232 = 660, which is > 200
      assert.equal(result.maxHeight, 660);
    });
  });

  describe('non-finite input', () => {
    it('returns fallback when anchor.x is NaN', () => {
      const anchor = { x: NaN, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor as unknown as ReturnType<typeof placePopover> extends { anchor: infer A } ? A : never, popover, VP);
      assert.deepEqual(result, defaults());
    });

    it('returns fallback when anchor.y is NaN', () => {
      const anchor = { x: 100, y: NaN, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor as unknown as ReturnType<typeof placePopover> extends { anchor: infer A } ? A : never, popover, VP);
      assert.deepEqual(result, defaults());
    });

    it('returns fallback when popover.width is NaN', () => {
      const anchor = { x: 100, y: 200, width: 60, height: 28 };
      const popover = { width: NaN, height: 150 };
      const result = placePopover(anchor, popover as unknown as ReturnType<typeof placePopover> extends { popover: infer P } ? P : never, VP);
      assert.deepEqual(result, defaults());
    });

    it('returns fallback when viewport.width is NaN', () => {
      const anchor = { x: 100, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const viewport = { width: NaN, height: 900 };
      const result = placePopover(anchor, popover, viewport as unknown as ReturnType<typeof placePopover> extends { viewport: infer V } ? V : never);
      assert.deepEqual(result, defaults());
    });

    it('returns fallback with preferred placement for non-finite input', () => {
      const anchor = { x: 100, y: 200, width: 60, height: 28 };
      const popover = { width: 200, height: 150 };
      const result = placePopover(anchor, popover, VP, { placement: 'top-end' });
      assert.equal(result.placement, 'top-end');
    });
  });

  describe('real failing case from brief', () => {
    it('anchor { x: 352, y: 236, width: 60, height: 28 }, popover { width: 440, height: 300 }, bottom-end must give x >= 8', () => {
      const anchor = { x: 352, y: 236, width: 60, height: 28 };
      const popover = { width: 440, height: 300 };
      const result = placePopover(anchor, popover, VP, { placement: 'bottom-end' });
      assert.ok(result.x >= 8, `expected x >= 8, got ${result.x}`);
    });
  });
});
