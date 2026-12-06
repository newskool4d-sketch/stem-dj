// 라이브러리 목록 검색·필터·정렬 순수 함수 — DOM 의존 없음 (Node 테스트 가능)

// 한 번에 화면에 그리는 행 수. 목록 전체는 메모리에 있고 검색은 전체를 대상으로 한다.
export const RENDER_LIMIT = 500;

function matchesQuery(track, query) {
  return !query || track.title.toLowerCase().includes(query) || track.filename.toLowerCase().includes(query);
}

export function searchTracks(tracks, query = "") {
  const q = query.trim().toLowerCase();
  return tracks.filter((t) => matchesQuery(t, q));
}

export function filterAndSortTracks(tracks, { query = "", filter = "all", sort = "title" } = {}) {
  const q = query.trim().toLowerCase();
  const matched = tracks.filter((t) => {
    const matchF =
      filter === "all" ||
      (filter === "stems" && t.stemReady) ||
      (filter === "nostems" && !t.stemReady);
    return matchesQuery(t, q) && matchF;
  });
  return matched.sort((a, b) => {
    if (sort === "bpm") return (a.bpm ?? 9999) - (b.bpm ?? 9999);
    if (sort === "size") return (b.size ?? 0) - (a.size ?? 0);
    if (sort === "modified") return (b.modified ?? 0) - (a.modified ?? 0);
    return a.title.localeCompare(b.title);
  });
}

export function browseTracks(tracks, { bpmMin, bpmMax, stemsReady, stemsNo, exts = [] }) {
  return tracks.filter((t) => {
    const bpmOk = !t.bpm || (t.bpm >= bpmMin && t.bpm <= bpmMax);
    const stemsOk = (stemsReady && t.stemReady) || (stemsNo && !t.stemReady);
    const ext = t.filename.split(".").pop().toLowerCase();
    const extOk = exts.length === 0 || exts.includes(ext);
    return bpmOk && Boolean(stemsOk) && extOk;
  });
}

export function limitRows(list, limit = RENDER_LIMIT) {
  return { rows: list.slice(0, limit), hidden: Math.max(0, list.length - limit) };
}

// 서버 트랙은 id로, "Add files" 로컬 트랙(id: null)은 고유 object URL로 식별한다.
export function trackKey(track) {
  if (!track) return null;
  return track.id ?? track.url ?? null;
}

export function isSameTrack(a, b) {
  const ka = trackKey(a);
  const kb = trackKey(b);
  return ka !== null && ka === kb;
}
