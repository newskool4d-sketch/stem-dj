// DSP 분석 모듈 — DOM·AudioContext 의존 없음 (Node 테스트 가능)

export function makePeaks(samples, count) {
  const block = Math.max(1, Math.floor(samples.length / count));
  const peaks = [];
  for (let i = 0; i < count; i++) {
    let sum = 0;
    for (let j = 0; j < block; j++) sum += Math.abs(samples[i * block + j] || 0);
    peaks.push(Math.min(1, (sum / block) * 3.4));
  }
  return peaks;
}

export function estimateBpm(samples, sampleRate) {
  // 최대 90초만 사용 (속도 최적화)
  const limit = Math.min(samples.length, sampleRate * 90);
  // 11ms 블록 에너지로 onset strength 계산
  const blockSize = Math.max(1, Math.floor(sampleRate * 0.011));
  const onset = [];
  let prevEnergy = 0;
  for (let i = 0; i + blockSize <= limit; i += blockSize) {
    let energy = 0;
    for (let j = 0; j < blockSize; j++) energy += samples[i + j] ** 2;
    energy /= blockSize;
    onset.push(Math.max(0, energy - prevEnergy));
    prevEnergy = energy;
  }
  if (onset.length < 40) return null;
  // 자기상관으로 dominant period 탐색 (60–200 BPM 범위)
  const sr = sampleRate / blockSize;
  const minLag = Math.max(1, Math.round(sr * 60 / 200));
  const maxLag = Math.round(sr * 60 / 60);
  const corrAt = (lag) => {
    const n = onset.length - lag;
    if (lag < 1 || n < 20) return null;
    let corr = 0;
    for (let i = 0; i < n; i++) corr += onset[i] * onset[i + lag];
    return corr / n;
  };
  let best = -1, bestLag = -1;
  for (let lag = minLag; lag <= maxLag; lag++) {
    const corr = corrAt(lag);
    if (corr !== null && corr > best) { best = corr; bestLag = lag; }
  }
  if (bestLag < 1) return null;
  // 절반 주기(2배 빠른 템포)의 상관이 비슷하게 강하면 그쪽을 실제 박으로 본다.
  // 빠른 곡(예: 174 BPM)이 절반(87)으로 읽히는 것을 막는다.
  const half = Math.round(bestLag / 2);
  if (half >= minLag) {
    let halfTop = -1, halfLag = -1;
    for (let t = half - 1; t <= half + 1; t++) {
      const corr = corrAt(t);
      if (corr !== null && corr > halfTop) { halfTop = corr; halfLag = t; }
    }
    if (halfTop >= best * 0.8) bestLag = halfLag;
  }
  // 블록(약 11ms) 단위 lag만으로는 1 BPM 안팎의 오차가 생긴다. 2·4·8박 간격의 정점을
  // 차례로 찾아 박 수로 나누면 같은 해상도로 주기를 8배까지 정밀하게 잴 수 있다.
  let lag = bestLag;
  for (const beats of [2, 4, 8]) {
    const center = Math.round(lag * beats);
    let top = -1, topLag = -1;
    for (let t = center - 2; t <= center + 2; t++) {
      const corr = corrAt(t);
      if (corr === null) { topLag = -1; break; }
      if (corr > top) { top = corr; topLag = t; }
    }
    if (topLag < 0) break;  // 곡이 짧아 더 긴 간격을 잴 수 없음
    lag = topLag / beats;
  }
  let bpm = (60 * sr) / lag;
  while (bpm < 80) bpm *= 2;
  while (bpm > 180) bpm /= 2;
  return Math.round(bpm * 10) / 10;
}

export function sliceFrames(src, startFrame, frameCount, reverse) {
  const out = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    const srcIndex = reverse ? startFrame + frameCount - 1 - i : startFrame + i;
    out[i] = src[srcIndex] || 0;
  }
  return out;
}
