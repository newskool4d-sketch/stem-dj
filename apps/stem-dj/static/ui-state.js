const STEM_NAMES = ["vocals", "drums", "bass", "other"];

function stemCount(stems = {}) {
  return STEM_NAMES.filter((name) => stems[name]).length;
}

export function stemReadinessLabel(state = {}) {
  if (!state.ready) return "Stems not ready";
  return `Stems ready (${stemCount(state.stems)}/${STEM_NAMES.length})`;
}

export function stemActionLabel({ running = false, mode = "mix" } = {}) {
  if (running) return "Cancel Split";
  return mode === "stems" ? "Original Mix" : "Stem Split";
}

export function formatStemJobStatus(state = {}) {
  const status = state.status || "unknown";
  switch (status) {
    case "queued":
      return state.message || "Stem job queued";
    case "running":
      return state.message || "Stem job running";
    case "done":
      return state.message || `Stem job complete (${stemCount(state.stems)}/${STEM_NAMES.length})`;
    case "error":
      return state.message || "Stem job failed";
    case "missing":
      return state.message || "Stem job missing";
    default:
      return state.message || `Stem job ${status}`;
  }
}

// 전역 단축키를 지금 처리해도 되는지.
// 페이더(range)·체크박스에 포커스가 남아 있어도 단축키는 동작해야 한다. 글자를 입력하는 칸과,
// 그 컨트롤이 직접 쓰는 키(슬라이더의 방향키, 체크박스의 Space)만 양보한다.
export function shortcutAllowed({ code, ctrl, meta, alt, repeat, tag, type } = {}) {
  if (ctrl || meta || alt) return false;  // 브라우저 단축키(Ctrl+R 등)와 겹치지 않게
  const isArrow = code === "ArrowLeft" || code === "ArrowRight";
  if (repeat && !isArrow) return false;  // 키를 누르고 있어도 한 번만 동작
  const isRange = tag === "INPUT" && type === "range";
  const isCheckbox = tag === "INPUT" && type === "checkbox";
  if (tag === "SELECT" || tag === "TEXTAREA" || (tag === "INPUT" && !isRange && !isCheckbox)) return false;
  if (isRange && isArrow) return false;
  if (isCheckbox && code === "Space") return false;
  return true;
}
