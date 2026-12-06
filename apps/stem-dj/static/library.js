// 트랙 라이브러리 — 목록 상태·렌더·탐색. 덱 의존은 initLibrary 콜백으로 주입 (순환 의존 차단)
import { $, log, getBpmCache } from "./util.js";
import {
  searchTracks, filterAndSortTracks, browseTracks, limitRows, trackKey, isSameTrack,
} from "./library-logic.js";

let libraryTracks = [];
let selectedTrack = null;

// initLibrary로 주입되는 어댑터
let loadTrack = () => {};
const BROWSE_EXTS = ["mp3", "wav", "flac", "m4a", "aac", "ogg"];

export function initLibrary(adapters) {
  loadTrack = adapters.loadTrack;
  bindLibraryControls();
}

export async function refreshLibrary() {
  const res = await fetch("/api/library");
  if (!res.ok) throw new Error(`라이브러리 조회 실패 (HTTP ${res.status})`);
  const data = await res.json();
  // "Add files"로 추가한 로컬 곡(id 없음)은 서버 목록에 없으므로 새로고침에도 유지한다.
  libraryTracks = [...libraryTracks.filter((t) => t.id === null), ...data.tracks];
  libraryTracks.forEach(t => { if (!t.bpm) t.bpm = getBpmCache(t.id); });
  $("libraryPath").textContent = data.library;
  $("libraryInput").value = data.library;
  const demucsText = data.demucs ? "Demucs detected. Stem Split is available." : "Demucs not detected. Playback works; stem split needs Demucs.";
  $("demucsState").textContent = data.scanMessage ? `${demucsText} ${data.scanMessage}` : demucsText;
  renderTracks();
  renderLibraryTab();
}

export function renderTracks() {
  const q = $("search").value.trim().toLowerCase();
  const list = $("trackList");
  list.innerHTML = "";
  const { rows, hidden } = limitRows(searchTracks(libraryTracks, q));
  rows.forEach((track) => {
    const row = document.createElement("div");
    row.className = "track" + (isSameTrack(selectedTrack, track) ? " selected" : "");
    const size = track.size ? `${Math.round(track.size / 1024 / 1024)} MB` : "local";
    const titleEl = document.createElement("strong");
    titleEl.textContent = track.title;

    const fnameEl = document.createElement("span");
    fnameEl.textContent = track.filename;

    const stemsEl = document.createElement("span");
    stemsEl.textContent = track.stemReady ? "stems ready" : "original";

    const sizeEl = document.createElement("span");
    sizeEl.textContent = size;

    row.appendChild(titleEl);
    row.appendChild(fnameEl);
    row.appendChild(stemsEl);
    row.appendChild(sizeEl);
    row.addEventListener("click", () => {
      selectedTrack = track;
      renderTracks();
      renderSelectedPreview();
    });
    row.addEventListener("dblclick", () => loadTrack("A", track));
    makeRowKeyboardSelectable(row, track, list, ".track");
    list.appendChild(row);
  });
  appendHiddenNotice(list, hidden);
}

// 화면에 다 그리지 않은 곡이 있으면 그 수를 알린다(검색은 전체 목록을 대상으로 한다).
function appendHiddenNotice(container, hidden) {
  if (!hidden) return;
  const note = document.createElement("div");
  note.className = "notice";
  note.textContent = `${hidden}곡이 더 있습니다. 검색으로 좁혀 보세요.`;
  container.appendChild(note);
}

export function renderLibraryTab() {
  const q = ($("libSearch")?.value || "").trim().toLowerCase();
  const filter = $("libFilter")?.value || "all";
  const sort = $("libSort")?.value || "title";

  const tracks = filterAndSortTracks(libraryTracks, { query: q, filter, sort });
  const { rows: visible, hidden } = limitRows(tracks);

  const rows = $("libRows");
  rows.innerHTML = "";

  visible.forEach((track, i) => {
    const row = document.createElement("div");
    row.className = "lib-row" + (isSameTrack(selectedTrack, track) ? " selected" : "");

    const cells = [
      { text: String(i + 1), tag: "span" },
      { text: track.title, tag: "strong" },
      { text: track.filename, tag: "span" },
      { text: track.bpm ?? "—", tag: "span", cls: track.bpm ? "bpm-val" : "bpm-na" },
      { text: track.size ? `${Math.round(Number(track.size) / 1024 / 1024)} MB` : "local", tag: "span" },
      { text: track.stemReady ? "✓" : "—", tag: "span", cls: track.stemReady ? "stems-ready" : "" },
    ];

    cells.forEach(({ text, tag, cls }) => {
      const el = document.createElement(tag);
      el.textContent = text;
      if (cls) el.className = cls;
      row.appendChild(el);
    });

    const actions = document.createElement("div");
    actions.className = "lib-actions";
    ["A", "B"].forEach((deckId) => {
      const btn = document.createElement("button");
      btn.textContent = deckId;
      btn.className = `load-btn load-btn-${deckId.toLowerCase()}`;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        selectedTrack = track;
        loadTrack(deckId, track);
        renderTracks();
        renderSelectedPreview();
      });
      actions.appendChild(btn);
    });
    row.appendChild(actions);

    row.addEventListener("click", () => {
      selectedTrack = track;
      renderTracks();
      renderSelectedPreview();
      rows.querySelectorAll(".lib-row").forEach((r) => r.classList.remove("selected"));
      row.classList.add("selected");
    });
    makeRowKeyboardSelectable(row, track, rows, ".lib-row");

    rows.appendChild(row);
  });
  appendHiddenNotice(rows, hidden);

  const status = $("libStatus");
  if (status && $("libraryPath")) {
    status.textContent = `${tracks.length}개 트랙 · ${$("libraryPath").textContent}`;
  }
}

export function renderBrowseTab() {
  const bpmMin = Number($("bpmMin")?.value ?? 40);
  const bpmMax = Number($("bpmMax")?.value ?? 220);
  const stemsReady = $("fStemsReady")?.checked ?? false;
  const stemsNo = $("fStemsNo")?.checked ?? false;
  const exts = BROWSE_EXTS.filter((e) => $(`fExt_${e}`)?.checked ?? false);

  const results = browseTracks(libraryTracks, { bpmMin, bpmMax, stemsReady, stemsNo, exts });
  const { rows: visible, hidden } = limitRows(results);

  const count = $("browseCount");
  if (count) count.textContent = `${results.length}개 결과`;

  const container = $("browseRows");
  if (!container) return;
  container.innerHTML = "";

  visible.forEach((track) => {
    const row = document.createElement("div");
    row.className = "browse-row";

    const info = document.createElement("div");
    info.className = "browse-info";

    const title = document.createElement("strong");
    title.textContent = track.title;

    const meta = document.createElement("span");
    meta.className = "browse-meta";
    const ext = track.filename.split(".").pop().toLowerCase();
    const sizeStr = track.size ? `${Math.round(Number(track.size) / 1024 / 1024)} MB` : "local";
    meta.textContent = [track.bpm ? `${track.bpm} BPM` : null, ext, sizeStr].filter(Boolean).join(" · ");

    const badge = document.createElement("span");
    badge.className = track.stemReady ? "badge-stems" : "badge-no-stems";
    badge.textContent = track.stemReady ? "stems ✓" : "no stems";

    info.appendChild(title);
    info.appendChild(meta);
    info.appendChild(badge);

    const actions = document.createElement("div");
    actions.className = "browse-actions";
    ["A", "B"].forEach((deckId) => {
      const btn = document.createElement("button");
      btn.textContent = deckId;
      btn.className = `load-btn load-btn-${deckId.toLowerCase()}`;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        selectedTrack = track;
        loadTrack(deckId, track);
      });
      actions.appendChild(btn);
    });

    row.appendChild(info);
    row.appendChild(actions);
    container.appendChild(row);
  });
  appendHiddenNotice(container, hidden);
}

// 행을 Tab 포커스 가능하게 하고 Enter/Space로 클릭(선택)과 동일하게 동작시킨다.
// 전역 단축키(Space=Deck A, Enter=Deck B)로 전파되지 않도록 막고,
// 클릭 핸들러가 목록을 다시 그리므로 같은 트랙 행에 포커스를 복원한다.
function makeRowKeyboardSelectable(row, track, container, selector) {
  row.tabIndex = 0;
  row.dataset.trackKey = trackKey(track) ?? "";
  row.addEventListener("keydown", (e) => {
    if (e.target !== row || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    e.stopPropagation();
    const key = row.dataset.trackKey;
    row.click();
    const next = [...container.querySelectorAll(selector)].find((r) => r.dataset.trackKey === key);
    next?.focus();
  });
}

export function renderSelectedPreview() {
  const box = $("selectedPreview");
  if (!selectedTrack) {
    box.textContent = "No track selected";
    return;
  }
  box.innerHTML = "";
  const titleEl = document.createElement("strong");
  titleEl.textContent = selectedTrack.title;
  const fnameEl = document.createElement("span");
  fnameEl.textContent = selectedTrack.filename;
  const stemsEl = document.createElement("span");
  stemsEl.textContent = selectedTrack.stemReady ? "Stem cache ready" : "Original track";
  [titleEl, document.createElement("br"), fnameEl, document.createElement("br"), stemsEl]
    .forEach((el) => box.appendChild(el));
}

function localFileTrack(file) {
  const url = URL.createObjectURL(file);
  return {
    id: null,
    title: file.name.replace(/\.[^.]+$/, ""),
    filename: file.name,
    url,
  };
}

function loadSelectedTo(deckId) {
  if (!selectedTrack) {
    log("먼저 라이브러리에서 곡을 선택하세요.");
    return;
  }
  loadTrack(deckId, selectedTrack);
}

function bindLibraryControls() {
  $("refreshLibrary").addEventListener("click", () => refreshLibrary().catch((err) => log(err.message)));
  $("saveLibrary").addEventListener("click", async () => {
    const library = $("libraryInput").value.trim();
    if (!library) {
      log("라이브러리 경로가 비어 있습니다.");
      return;
    }
    let response, data;
    try {
      response = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ library }),
      });
      data = await response.json();
    } catch (err) {
      log(`라이브러리 설정 실패: ${err.message}`);
      return;
    }
    if (!response.ok || data.status === "error") {
      log(data.message || "라이브러리 설정 실패");
      return;
    }
    selectedTrack = null;
    await refreshLibrary().catch((err) => log(err.message));
    renderSelectedPreview();
    log(`Library set: ${data.library}`);
  });
  $("search").addEventListener("input", renderTracks);
  // LIBRARY 탭 컨트롤
  $("libSearch")?.addEventListener("input", renderLibraryTab);
  $("libFilter")?.addEventListener("change", renderLibraryTab);
  $("libSort")?.addEventListener("change", renderLibraryTab);
  $("libRefresh")?.addEventListener("click", () => refreshLibrary().then(renderLibraryTab).catch((err) => log(err.message)));
  // BROWSE 탭 컨트롤
  $("browseApply")?.addEventListener("click", renderBrowseTab);
  $("browseReset")?.addEventListener("click", () => {
    $("bpmMin").value = 60;
    $("bpmMax").value = 200;
    ["fStemsReady", "fStemsNo"].forEach((id) => { $(id).checked = true; });
    BROWSE_EXTS.forEach((e) => { $(`fExt_${e}`).checked = true; });
    renderBrowseTab();
  });
  $("loadToA").addEventListener("click", () => loadSelectedTo("A"));
  $("loadToB").addEventListener("click", () => loadSelectedTo("B"));
  $("filePicker").addEventListener("change", (event) => {
    const files = [...event.target.files];
    event.target.value = "";  // 같은 파일을 다시 선택해도 change 이벤트가 발생하게 한다
    if (!files.length) return;
    const localTracks = files.map(localFileTrack);
    libraryTracks = [...localTracks, ...libraryTracks];
    selectedTrack = localTracks[0] || selectedTrack;
    renderTracks();
    renderLibraryTab();
    renderSelectedPreview();
    log(`${localTracks.length} local file(s) added`);
  });
}
