// Deck 상태 계산 순수 함수 — DOM·AudioContext 의존 없음 (Node 테스트 가능)

export function computeStemGains(stems, { volumes = {}, mutes = {}, solos = {} }) {
  const soloed = stems.filter((name) => solos[name]);
  const gains = {};
  for (const name of stems) {
    const vol = volumes[name] ?? 1;
    const silenced = mutes[name] || (soloed.length && !soloed.includes(name));
    gains[name] = silenced ? 0 : vol;
  }
  return gains;
}

// 루프 끝을 넘었을 때 점프할 위치. 루프 미적용/루프 안이면 null.
export function loopWrapPosition(currentTime, loopStart, loopEnd) {
  if (!loopEnd || currentTime < loopEnd) return null;
  const loopLen = loopEnd - loopStart;
  const overshoot = currentTime - loopEnd;
  return loopStart + (loopLen > 0 ? overshoot % loopLen : 0);
}

export const LOOP_END_MARGIN = 0.05;

// 루프 구간이 곡 끝(duration)을 넘어 ended로 정지하지 않도록 여유를 두고 보정한다.
export function computeLoopBounds(currentTime, beats, bpm, duration = 0) {
  const safeBeats = Number(beats);
  if (!(safeBeats > 0)) return { loopStart: 0, loopEnd: 0 };
  const length = (60 / (bpm || 120)) * safeBeats;
  let start = Math.max(0, Number(currentTime) || 0);
  let end = start + length;
  const safeDuration = Number.isFinite(duration) ? duration : 0;
  if (safeDuration > LOOP_END_MARGIN * 2) {
    const maxEnd = safeDuration - LOOP_END_MARGIN;
    if (end > maxEnd) {
      end = maxEnd;
      start = Math.max(0, end - length);
    }
  }
  return end > start ? { loopStart: start, loopEnd: end } : { loopStart: 0, loopEnd: 0 };
}

// equal-power 크로스페이드. x: -100(A만) ~ 100(B만)
export function crossfadeGains(x) {
  const t = x / 100;
  return {
    a: Math.cos((t + 1) * Math.PI / 4),
    b: Math.sin((t + 1) * Math.PI / 4),
  };
}

export function clampSeek(time, duration) {
  return Math.max(0, Math.min(time, duration || time));
}

// 루프가 켜진 상태에서 time으로 이동하면 루프 구간을 벗어나는지
export function leavesLoop(time, loopStart, loopEnd) {
  return Boolean(loopEnd) && (time < loopStart || time >= loopEnd);
}

// 필터 슬라이더(-100~100) → 필터 종류·차단 주파수.
// 중앙은 통과, 왼쪽은 저역 통과(20kHz→220Hz), 오른쪽은 고역 통과(20Hz→4kHz)로 끊김 없이 변한다.
export function filterSettings(value) {
  if (value === 0) return { type: "allpass", frequency: 1200 };
  if (value < 0) return { type: "lowpass", frequency: 20000 * (220 / 20000) ** (-value / 100) };
  return { type: "highpass", frequency: 20 * (4000 / 20) ** (value / 100) };
}

// Deck B를 Deck A의 실제 재생 BPM(템포 슬라이더 반영)에 맞추는 템포 %.
// BPM 추정이 2배·½배로 읽힌 조합은 같은 박으로 보고, 슬라이더 한도(±limit)로 자른다.
export function syncTempoPercent(aBpm, aRate, bBpm, limit = 16) {
  let rate = (aBpm * (aRate || 1)) / bBpm;
  while (rate > 1.5) rate /= 2;
  while (rate < 0.75) rate *= 2;
  const wanted = (rate - 1) * 100;
  return { wanted, applied: Math.max(-limit, Math.min(limit, wanted)) };
}

// 기준(times[0])에서 tolerance초 넘게 어긋난 항목의 인덱스
export const STEM_DRIFT_TOLERANCE = 0.04;
export function driftedIndexes(times, tolerance = STEM_DRIFT_TOLERANCE) {
  const out = [];
  for (let i = 1; i < times.length; i++) {
    if (Math.abs(times[i] - times[0]) > tolerance) out.push(i);
  }
  return out;
}
