import test from "node:test";
import assert from "node:assert/strict";
import {
  computeStemGains,
  loopWrapPosition,
  crossfadeGains,
  clampSeek,
} from "../static/deck-logic.js";

const STEMS = ["vocals", "drums", "bass", "other"];

function state(overrides = {}) {
  return {
    volumes: { vocals: 1, drums: 1, bass: 1, other: 1 },
    mutes: {},
    solos: {},
    ...overrides,
  };
}

test("computeStemGains: no mute/solo → each stem at its volume", () => {
  const gains = computeStemGains(STEMS, state({ volumes: { vocals: 0.5, drums: 1, bass: 0.2, other: 0 } }));
  assert.deepEqual(gains, { vocals: 0.5, drums: 1, bass: 0.2, other: 0 });
});

test("computeStemGains: muted stem is 0 regardless of volume", () => {
  const gains = computeStemGains(STEMS, state({ mutes: { drums: true } }));
  assert.equal(gains.drums, 0);
  assert.equal(gains.vocals, 1);
});

test("computeStemGains: solo silences all non-soloed stems", () => {
  const gains = computeStemGains(STEMS, state({ solos: { vocals: true } }));
  assert.deepEqual(gains, { vocals: 1, drums: 0, bass: 0, other: 0 });
});

test("computeStemGains: mute wins over solo on the same stem", () => {
  const gains = computeStemGains(STEMS, state({ solos: { vocals: true }, mutes: { vocals: true } }));
  assert.equal(gains.vocals, 0);
});

test("loopWrapPosition: returns null when loop is off", () => {
  assert.equal(loopWrapPosition(10, 0, 0), null);
});

test("loopWrapPosition: returns null while inside the loop", () => {
  assert.equal(loopWrapPosition(4.5, 4, 5), null);
});

test("loopWrapPosition: wraps overshoot back into the loop", () => {
  // 루프 4–5초, 현재 5.3초 → overshoot 0.3 → 4.3초로 점프
  const pos = loopWrapPosition(5.3, 4, 5);
  assert.ok(Math.abs(pos - 4.3) < 1e-9, `expected 4.3, got ${pos}`);
});

test("loopWrapPosition: overshoot beyond one loop length wraps modulo", () => {
  // 루프 길이 1초, overshoot 2.4 → 0.4
  const pos = loopWrapPosition(7.4, 4, 5);
  assert.ok(Math.abs(pos - 4.4) < 1e-9, `expected 4.4, got ${pos}`);
});

test("loopWrapPosition: zero-length loop jumps to loop start", () => {
  assert.equal(loopWrapPosition(5.2, 5, 5), 5);
});

test("crossfadeGains: full left → deck A only", () => {
  const { a, b } = crossfadeGains(-100);
  assert.ok(Math.abs(a - 1) < 1e-9);
  assert.ok(Math.abs(b) < 1e-9);
});

test("crossfadeGains: full right → deck B only", () => {
  const { a, b } = crossfadeGains(100);
  assert.ok(Math.abs(a) < 1e-9);
  assert.ok(Math.abs(b - 1) < 1e-9);
});

test("crossfadeGains: center is equal-power (≈0.707 each)", () => {
  const { a, b } = crossfadeGains(0);
  assert.ok(Math.abs(a - Math.SQRT1_2) < 1e-9);
  assert.ok(Math.abs(b - Math.SQRT1_2) < 1e-9);
});

test("clampSeek: negative time clamps to 0", () => {
  assert.equal(clampSeek(-3, 100), 0);
});

test("clampSeek: time beyond duration clamps to duration", () => {
  assert.equal(clampSeek(150, 100), 100);
});

test("clampSeek: unknown duration (0) passes time through", () => {
  assert.equal(clampSeek(42, 0), 42);
});

import {
  leavesLoop, filterSettings, syncTempoPercent, driftedIndexes, STEM_DRIFT_TOLERANCE,
  computeLoopBounds, LOOP_END_MARGIN,
} from "../static/deck-logic.js";

test("leavesLoop is true only when a loop is active and the target is outside it", () => {
  assert.equal(leavesLoop(50, 0, 0), false);   // 루프 없음
  assert.equal(leavesLoop(11, 10, 12), false);
  assert.equal(leavesLoop(10, 10, 12), false);
  assert.equal(leavesLoop(12, 10, 12), true);  // 끝은 구간 밖
  assert.equal(leavesLoop(5, 10, 12), true);
  assert.equal(leavesLoop(95, 10, 12), true);
});

test("filterSettings opens continuously from the centre and reaches documented extremes", () => {
  assert.equal(filterSettings(0).type, "allpass");
  const lowOpen = filterSettings(-1);
  assert.equal(lowOpen.type, "lowpass");
  assert.ok(lowOpen.frequency > 18000, `첫 칸은 거의 열림이어야 함: ${lowOpen.frequency}`);
  assert.ok(Math.abs(filterSettings(-100).frequency - 220) < 1e-6);
  const highOpen = filterSettings(1);
  assert.equal(highOpen.type, "highpass");
  assert.ok(highOpen.frequency < 25, `첫 칸은 거의 열림이어야 함: ${highOpen.frequency}`);
  assert.ok(Math.abs(filterSettings(100).frequency - 4000) < 1e-6);
  // 단조 변화
  assert.ok(filterSettings(-50).frequency < filterSettings(-10).frequency);
  assert.ok(filterSettings(50).frequency > filterSettings(10).frequency);
});

test("syncTempoPercent follows deck A's actual playing tempo", () => {
  const plain = syncTempoPercent(120, 1, 150);
  assert.ok(Math.abs(plain.applied - -16) < 1e-9);          // -20%는 한도에서 잘림
  assert.ok(Math.abs(plain.wanted - -20) < 1e-9);
  const withSlider = syncTempoPercent(120, 1.08, 150);      // A가 +8%로 재생 중
  assert.ok(Math.abs(withSlider.applied - -13.6) < 1e-9);
  assert.equal(withSlider.applied, withSlider.wanted);
});

test("syncTempoPercent folds double and half tempo readings", () => {
  assert.ok(Math.abs(syncTempoPercent(87, 1, 174).applied) < 1e-9);
  assert.ok(Math.abs(syncTempoPercent(174, 1, 87).applied) < 1e-9);
  assert.ok(Math.abs(syncTempoPercent(88, 1, 174).applied - (176 / 174 - 1) * 100) < 1e-9);
});

test("driftedIndexes lists only stems beyond the tolerance from the first", () => {
  assert.deepEqual(driftedIndexes([10, 10.01, 10.039, 9.99]), []);
  assert.deepEqual(driftedIndexes([10, 10.05, 10, 9.9]), [1, 3]);
  assert.deepEqual(driftedIndexes([10]), []);
  assert.ok(STEM_DRIFT_TOLERANCE > 0);
});

test("computeLoopBounds clamps end-of-track loops before ended margin", () => {
  const normal = computeLoopBounds(10, 4, 120, 180);
  assert.deepEqual(normal, { loopStart: 10, loopEnd: 12 });

  // 곡 끝(180초) 직전(179초)에서 4박(2초) 루프 → 끝을 180 - LOOP_END_MARGIN으로 당기고 길이 유지
  const tail = computeLoopBounds(179, 4, 120, 180);
  assert.ok(Math.abs(tail.loopEnd - (180 - LOOP_END_MARGIN)) < 1e-9);
  assert.ok(Math.abs((tail.loopEnd - tail.loopStart) - 2) < 1e-9);

  // duration 미상(0)일 때는 기존처럼 계산
  assert.deepEqual(computeLoopBounds(5, 2, null, 0), { loopStart: 5, loopEnd: 6 });
  assert.deepEqual(computeLoopBounds(5, 0, 120, 180), { loopStart: 0, loopEnd: 0 });
});
