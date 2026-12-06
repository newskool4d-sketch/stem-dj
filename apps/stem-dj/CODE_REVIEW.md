# Stem DJ Lab 코드 점검 보고서 (`CODE_REVIEW.md`)

- **점검 일시**: 2026-11-02 KST
- **대상 경로**: `d:\Ai 산출물\stem-dj`
- **점검 범위**: 백엔드(`server.py`), 프런트엔드(`static/*.js`, `static/index.html`, `static/styles.css`), 테스트 및 QA 스크립트(`tests/*`), 설계·계획 문서(`README.md`, `DESIGN.md`, `docs/STEM-DJ-PRODUCTION-PROMPT.md`, `.omo/plans/stem-dj-overhaul.md`)
- **전체 판정**: **PARTIAL** (Wave 1~2 초반 구현 및 단위·계약 테스트 59건은 모두 `PASS`이나, Wave 2 후반~Wave 6 로드맵 미완료 항목 및 런타임 예외·오디오 리소스 정리 결함이 존재함)

---

## 1. 자동화 테스트 및 계약 검증 결과

| 검증 항목 | 실행 명령 | 결과 | 세부 내용 |
| :--- | :--- | :---: | :--- |
| **JavaScript 단위 테스트** | `node --test tests/*.test.js` | **PASS** | 50 / 50 통과 (`analysis`, `audio-params`, `deck-logic`, `platter-logic`, `ui-state`, `util`) |
| **Python 서버 테스트** | `python -m unittest discover -s tests -p "test_*.py" -v` | **PASS** | 9 / 9 통과 (임시 픽스처 격리, `.stems` 스캔 제외, 경로 탈출 방어, Job ID 충돌 방지 및 Stale 정리) |
| **Python 구문 검사** | `python -m py_compile server.py` | **PASS** | 문법 오류 없음 (Exit code `0`) |
| **디자인 시스템 계약 검사** | `node tests/design-contract-check.mjs --design DESIGN.md --plan .omo/plans/stem-dj-overhaul.md` | **PASS** | 필수 섹션 7개, 색상·레이아웃 토큰, 컴포넌트 상태, 금지 규칙 충족 (Exit code `0`) |
| **실시간 브라우저/오디오 QA** | `tests/browser-qa.mjs` | **미검증** | 코드 점검 요청 범위에서는 기존 파일·프로세스 보존을 위해 헤드리스 브라우저 기동을 생략함 (과거 Task 8 증거는 `PASS` 기록 보유) |

---

## 2. 로드맵 대비 구현 현황 (`.omo/plans/stem-dj-overhaul.md` 기준)

- **완료 구간 (`Task 1 ~ Task 8`)**
  - **Wave 1 (서버 안전 및 순수 로직 분리)**: 임시 픽스처 하네스, `/stem` 경로 탈출 차단, UUID 기반 Job ID 및 Stale Job 정리, DSP/플래터/AudioParam 순수 함수 분리 완료.
  - **Wave 2 초반 (디자인 계약 및 콘솔 셸)**: `DESIGN.md` 정본화, 반응형 그리드 셸(`#performView`), 컨트롤 상태(hover/active/focus-visible/disabled) 토큰 적용 완료.
- **미완료 구간 (`Task 9 ~ Task 30`)**
  - **Wave 2 후반 (`Task 9 ~ 11`)**: `REC`/`FX` 오버레이 모달 접근성(포커스 트랩, `Escape` 닫기, 포커스 복원), 비기능 `.library-menu` 레일 제거, 트랙 목록 행 키보드 탐색 미구현.
  - **Wave 3 (`Task 12 ~ 16`)**: 채널 볼륨·EQ·필터·FX 스무딩 일괄 적용, 마스터 버스 헤드룸/리미터(`DynamicsCompressorNode`), 덱/마스터 `AnalyserNode` 레벨 미터, 오디오 그래프 dispose 라이프사이클 미구현.
  - **Wave 4 (`Task 17 ~ 21`)**: 플래터 포인터 캡처 손실(`blur`/`lostpointercapture`) 방어, 다중 해상도 파형 개선, 플래터 상태 시각 피드백 강화 미구현.
  - **Wave 5 (`Task 22 ~ 26`)**: Stem 폴링 백오프/타임아웃/오류 복구, Stem 카드 세부 상태(`aria-pressed` 등), Library/Browse 필터 헬퍼 통합 미구현.
  - **Wave 6 (`Task 27 ~ 30`)**: 통합 브라우저/오디오 시나리오 최종 게이트 미실행.

---

## 3. 우선순위별 코드 결함 및 개선 필요 사항

### 🔴 High — 런타임 예외·리소스 누수·동시성 위험

#### H-1. 오디오 노드 및 스크래치 그레인 미해제 (`static/deck.js`, `static/fx.js`)
- **위치**: `static/deck.js:61-125` (`initGraph`), `static/deck.js:616-640` (`playScratchGrain`), `static/fx.js:17-71` (`FlangerNode`, `PhaserNode`)
- **현상**:
  1. `playScratchGrain()` 호출 시마다 `audioCtx.createBufferSource()`와 `audioCtx.createGain()`(`env`)을 생성해 `this.deckInput`에 연결하지만, 재생 종료(`onended`) 후 `disconnect()`를 호출하지 않아 스크래치 반복 시 오디오 그래프 노드가 계속 누적됩니다.
  2. `FlangerNode`와 `PhaserNode` 내부 LFO(`OscillatorNode`)를 정지시키는 `dispose()` 메서드가 작성되어 있으나 실제로 호출되는 곳이 없습니다.
- **권장 조치**: `source.addEventListener("ended", () => { source.disconnect(); env.disconnect(); }, { once: true })`를 추가하고, 덱 재초기화/해제 시 이펙터 `dispose()` 경로를 연결합니다.

#### H-2. HTTP `Range` 헤더 파싱 예외 및 `POST` JSON 예외 미방어 (`server.py`)
- **위치**: `server.py:188-223` (`stream_file`), `server.py:368-407` (`do_POST`)
- **현상**:
  1. `stream_file()`에서 `Range: bytes=invalid-range` 또는 `start > end`, `start >= size` 요청이 들어오면 `int(left)`/`int(right)`에서 `ValueError`가 발생하거나 잘못된 범위를 응답합니다.
  2. `do_POST()`에서 비정상 JSON 본문이 들어올 경우 `json.loads()`에서 `JSONDecodeError`가 처리되지 않아 `500` 에러 로그가 발생하며, `Content-Length` 상한 검증이 없습니다.
- **권장 조치**: `Range` 파싱부를 `try...except ValueError`로 감싸고 범위 역전/초과 시 `416 Range Not Satisfiable`을 반환하며, `do_POST` 본문 파싱에 최대 크기 제한(예: 64KB)과 `JSONDecodeError` 예외 처리(`400 Bad Request`)를 추가합니다.

#### H-3. 멀티스레드 환경에서 `TRACKS` 딕셔너리 경쟁 조건 (`server.py`)
- **위치**: `server.py:38`, `server.py:83-130` (`scan_library`), `server.py:133-141` (`safe_track_path`)
- **현상**: `ThreadingHTTPServer`는 요청마다 별도 스레드로 동작하지만, `scan_library()`가 시작될 때 전역 `TRACKS.clear()`를 수행한 뒤 순차적으로 채웁니다. 스캔 도중 다른 스레드가 `/media?id=...`나 `/api/stems`를 호출하면 유효한 트랙이 일시적으로 `None`(`404`)으로 판정될 수 있습니다.
- **권장 조치**: 스캔 중에는 지역 딕셔너리(`new_tracks`)에 수집한 뒤, 스캔 완료 시점에 락(`TRACKS_LOCK`) 내부에서 `TRACKS.clear(); TRACKS.update(new_tracks)`로 원자적 교체합니다.

#### H-4. Stem 폴링 네트워크 예외 및 트랙 교체 시 타이머 누수 (`static/deck.js`)
- **위치**: `static/deck.js:658-709` (`splitStems`, `pollStemJob`)
- **현상**:
  1. `pollStemJob()`의 `setInterval` 콜백 내부에 `try...catch`가 없어 일시적 통신 실패나 비정상 JSON 수신 시 Unhandled Rejection이 발생하고, 타이머가 멈추지 않거나 `deck.stemJobRunning`이 `true`로 고착됩니다.
  2. Stem 분리 대기 중 해당 덱에 다른 곡을 로드(`loadMix`)해도 기존 `timer`가 취소되지 않아, 이전 곡의 분리가 끝나면 현재 재생 중인 새 곡을 이전 곡의 Stem으로 덮어쓰게 됩니다.
- **권장 조치**: 덱 인스턴스에 `stemPollTimer`와 요청 당시 `track.id`를 저장하여 `loadMix()` 호출 시 기존 타이머를 취소하고, 폴링 루프에 `try...catch`와 최대 대기 시간(timeout)·백오프를 적용합니다.

---

### 🟡 Medium — 기능 불일치·오디오 품질·UX 결함

#### M-1. FX 오버레이 ↔ 센터 믹서 슬라이더 단방향 동기화 (`static/app.js`)
- **위치**: `static/app.js:64-75` (`bindFxOverlayControls`)
- **현상**: 주석에는 `"기존 Filter/Echo/Reverb: utility row 슬라이더와 양방향 동기"`로 기재되어 있으나, 실제로는 `fxOverlay` 슬라이더 조작 시 `center-mixer` 슬라이더(`filterA`, `echoA`, `reverbA`)를 갱신하는 단방향 리스너만 등록되어 있습니다. 오버레이가 열린 상태에서 센터 믹서 슬라이더를 움직이면 오버레이 슬라이더는 갱신되지 않습니다.
- **권장 조치**: `util` 슬라이더에서 `overlay` 슬라이더로 값을 복사하는 역방향 `input` 리스너를 추가합니다(재귀 디스패치 방지를 위해 값 대입만 수행).

#### M-2. `AudioParam` 스무딩 미적용 컨트롤 잔존 (`static/deck.js`)
- **위치**: `static/deck.js:139-178` (`bindControls`)
- **현상**: 크로스페이더·마스터 볼륨·플랜저·페이저·스템 볼륨은 `applyAudioParamTarget()`으로 스무딩 처리되어 있으나, `chanVol`(`this.chanGain.gain.value`), EQ(`this.low/mid/high.gain.value`), `filter`(`this.filter.frequency.value`), `echo`(`this.echoWet.gain.value`), `reverb`(`this.reverbWet.gain.value`)는 즉시 값 대입(`.value = ...`)을 사용하여 빠른 페이더 조작 시 지퍼 노이즈(클릭음)가 발생할 수 있습니다.
- **권장 조치**: 모든 연속형 오디오 파라미터 변경에 `applyAudioParamTarget()` 및 `audioParamTarget()`을 일관되게 적용합니다.

#### M-3. BROWSE 탭 확장자 필터에서 `.aac`, `.ogg` 누락 (`static/index.html`, `static/library.js`)
- **위치**: `static/index.html:238-243`, `static/library.js:156-165`, `static/library.js:290`
- **현상**: 서버(`AUDIO_EXTENSIONS`)는 `mp3, wav, flac, m4a, aac, ogg` 6종을 스캔하지만, BROWSE 탭 UI와 `extChecks` 배열에는 `["mp3", "wav", "flac", "m4a"]` 4종만 정의되어 있습니다. 초기 상태에서 4개 체크박스가 켜져 있으므로 `exts.length > 0`이 되어 `.aac`와 `.ogg` 트랙은 BROWSE 탭에서 항상 필터링되어 숨겨집니다.
- **권장 조치**: BROWSE 탭 필터에 `aac`, `ogg` 체크박스를 추가하고 `extChecks` 배열을 6종으로 맞춥니다.

#### M-4. 플래터 드래그 중 포인터 캡처 유실 시 상태 고착 (`static/deck.js`)
- **위치**: `static/deck.js:576-614` (`bindPlatter`)
- **현상**: `pointerdown` 시 `this.dragging = true` 및 `if (this.vinylMode) this.pause()`를 수행하나, 드래그 도중 `Alt+Tab` 등으로 창 포커스를 잃거나(`window.blur`), `lostpointercapture`가 발생할 때 이를 종료하는 핸들러가 없어 드래그 상태가 풀리지 않을 수 있습니다.
- **권장 조치**: `lostpointercapture`, `window.addEventListener("blur", up)`, `document.addEventListener("visibilitychange", ...)`에 종료 핸들러(`up`)를 연결합니다.

#### M-5. 마스터 버스 헤드룸/리미터 및 레벨 미터 부재 (`static/audio-engine.js`)
- **위치**: `static/audio-engine.js:8-16`
- **현상**: Deck A와 Deck B가 각각 EQ(+12dB 부스트 가능)와 이펙터를 거쳐 `masterGain`에서 단순 합산된 뒤 `audioCtx.destination` 및 `recorderDestination`으로 직결됩니다. 두 덱 동시 재생 시 클리핑 방지용 리미터/컴프레서와 시각적 피크 미터가 없습니다.
- **권장 조치**: Wave 3 계획(Task 13~14)에 따라 `masterGain` 후단에 헤드룸 스테이지와 `DynamicsCompressorNode`(리미터 설정) 및 `AnalyserNode`를 배치하고, 출력과 녹음이 동일한 최종 마스터 버스를 공유하도록 구성합니다.

---

### 🟢 Low — 접근성·UI 일관성·문서 관리

#### L-1. 오버레이 다이얼로그 시맨틱 및 키보드 트랩 부재 (`static/index.html`, `static/app.js`)
- **위치**: `static/index.html:255-302`, `static/app.js:47-52`
- **현상**: `#recOverlay`, `#fxOverlay`에 `role="dialog"`, `aria-modal="true"`, `aria-labelledby` 속성이 없고, `Escape` 키로 닫기, 오픈 시 첫 컨트롤 포커스 이동, 닫힘 시 트리거 버튼으로 포커스 복원이 구현되어 있지 않습니다.

#### L-2. 동작하지 않는 `.library-menu` 레일 및 트랙 행 키보드 접근성 (`static/index.html`, `static/library.js`)
- **위치**: `static/index.html:165-170`, `static/library.js:43-70`, `static/library.js:97-143`
- **현상**:
  1. 하단 라이브러리 좌측의 `Collection (All Tracks / Stems / Playlists)` 영역은 기능이 없는 `.disabled` 텍스트만 배치되어 수평 공간을 차지하고 있습니다(Task 10에서 제거 예정).
  2. `.track`, `.lib-row` 요소에 `styles.css:126-127`에서 `:focus-visible` 스타일은 준비되어 있으나, 정작 DOM 생성 시 `tabindex="0"`이나 `keydown`(`Enter`/`Space` 선택·로드) 이벤트가 부여되지 않아 키보드로 트랙을 선택할 수 없습니다.

#### L-3. 문서 내 경로 표기 및 Git 저장소 상태
- **위치**: `README.md:8, 77, 99`
- **현상**:
  1. `README.md`의 실행 경로 예시가 이전 경로(`C:\Users\<USER>\workspace\apps\stem-dj`)로 기재되어 있습니다.
  2. 루트에 `.gitignore` 파일은 존재하나 `.git` 폴더가 없어 현재 Git 버전 관리가 비활성화되어 있습니다.

---

## 4. 권장 후속 작업 순서

1. **즉시 패치 권장 (안정성·버그 수정)**
   - `server.py`: `Range` 헤더 파싱 예외(`416`) 처리, `POST` JSON 예외(`400`) 처리, `scan_library()` 락 보호 추가
   - `static/deck.js`: 스크래치 그레인 `ended` 시 노드 `disconnect()`, Stem 폴링 `try...catch` 및 트랙 변경 시 타이머 정리, 플래터 `lostpointercapture`/`blur` 복구
   - `static/library.js` & `static/index.html`: BROWSE 탭 `aac`, `ogg` 필터 추가 및 트랙 행 키보드 접근성(`tabindex="0"`, `keydown`) 부여
   - `static/app.js` & `static/deck.js`: FX 오버레이 양방향 동기화 및 `AudioParam` 스무딩 일괄 적용
2. **로드맵 순차 이행 (`.omo/plans/stem-dj-overhaul.md`)**
   - **Wave 2 마무리 (`Task 9 ~ 11`)** → **Wave 3 오디오 버스/미터 (`Task 12 ~ 16`)** → **Wave 4~6 통합 QA (`Task 17 ~ 30`)** 순으로 진행

---

## 5. 재점검 및 개선 결과 (2026-11-02 추가)

- **방식**: 위 1~4절 지적사항을 현재 코드와 대조해 재현 여부 확인 → §4.1 "즉시 패치" 범위 수정 → 재검증
- **범위 제외**: Wave 2 후반~Wave 6 로드맵 항목(오버레이 포커스 트랩, `.library-menu` 제거, 리미터·레벨 미터, dispose 라이프사이클)은 잔여로 유지
- **수정 전 원본 백업**: `C:\Users\<USER>\AppData\Local\Temp\claude\D--Ai-----stem-dj\8df43b97-0554-400c-b1ae-fedebe6fb026\scratchpad\orig\` (세션 임시 폴더 — 영구 보존 아님, 원격 저장소 이전 커밋으로도 복원 가능)

### 5-1. 기존 지적사항 처리 현황

| ID | 재점검 결과 | 처리 | 수정 위치 |
| :--- | :--- | :---: | :--- |
| H-1 | 스크래치 그레인 미해제 재현 / FX `dispose()` 미호출은 덱이 페이지 수명 동안 유지되어 실질 누수 아님 | **부분 수정** | `deck.js` `playScratchGrain` — `ended` 시 `source`·`env` `disconnect()` / dispose는 Wave 3(Task 16) 잔여 |
| H-2 | 재현 + 추가 결함 확인(suffix range `bytes=-N` 오해석, `isdigit()`가 통과시키는 유니코드 숫자 `²`, 비객체 JSON·비문자열 `id`·잘못된 `Content-Length` 예외) | **수정** | `server.py` `stream_file`(ASCII 숫자만 허용, 416 + `Content-Range: bytes */size`, suffix range), `_read_json_object`(400/413, 64KB 상한) |
| H-3 | 재현 | **수정** | `server.py` `TRACKS_LOCK` 신설, 지역 dict 수집 후 잠금 내 교체(스캔 중 잠금 미보유), `safe_track_path` 잠금 조회, settings POST의 불필요한 `TRACKS.clear()` 제거 |
| H-4 | 재현 + 추가 결함 확인(`/api/stems/start`가 `done` 반환 시 Stem 미로드, `splitStems` 대기 중 곡 교체 경합) | **수정** | `deck.js` `setTimeout` 체인 폴링, 연속 실패 5회 한도·지수 백오프, 세대 토큰(`stemPollGen`)으로 곡 교체 시 결과 폐기, `loadMix`에서 `cancelStemPoll` |
| M-1 | 재현 | **수정** | `app.js` 센터 슬라이더 → 오버레이 역방향 값 복사(이벤트 재발생 없음) |
| M-2 | 재현 | **수정** | `deck.js` chanVol·EQ(±dB 범위 −24~12)·filter 주파수(20~20000Hz)·echo·reverb 모두 `applyAudioParamTarget` 적용 |
| M-3 | 재현 | **수정** | `index.html` aac·ogg 체크박스, `library.js` `BROWSE_EXTS` 상수로 필터·초기화 목록 통일 |
| M-4 | 재현 | **수정** | `deck.js` `lostpointercapture`·`window blur` → 드래그 종료 |
| M-5 | 재현 | 잔여 | Wave 3(Task 13~14) |
| L-1 | 재현 | 잔여 | Wave 2(Task 9) |
| L-2 | 재현 | **부분 수정** | 트랙 행(`.track`, `.lib-row`) `tabindex=0` + Enter/Space 선택, 전역 단축키 전파 차단, 재렌더 후 포커스 복원 / `.library-menu` 제거는 Task 10 잔여 |
| L-3 | 재현 | **부분 수정** | `README.md` 실행 경로 3곳 → `Set-Location -LiteralPath "D:\Ai 산출물\stem-dj"` / Git 초기화는 미실시(사용자 결정 사항) |

### 5-2. 재점검 중 신규 발견 (미수정)

| ID | 내용 | 비고 |
| :--- | :--- | :--- |
| N-1 | 마우스로 클릭한 버튼에 포커스가 남은 상태에서 Space/Enter 입력 시 전역 단축키(`app.js` keydown)가 `preventDefault`로 버튼 키보드 동작을 가로채고 Deck A/B 재생을 토글 | 전역 단축키가 `BUTTON` 포커스 시에도 동작 — 단축키 정책 결정 필요 |
| N-2 | `refreshLibrary()`가 `res.ok`를 확인하지 않음 | **수정 완료** — HTTP 오류 시 명시적 예외(`library.js`) |
| N-3 | `loadMix` 시 `cancelStemPoll`이 클라이언트 폴링만 끊고 서버 Demucs 작업은 계속 실행. X 분리 시작 → Y 로드 → X 재로드 → Stem 재클릭 시 동일 트랙 작업이 중복 시작되어 같은 대상 폴더에 `copy2` | 이번 수정이 남긴 잔여 — 서버 측 트랙별 작업 중복 방지 필요 |

### 5-3. 검증 결과 (2026-11-02 KST)

| 검증 항목 | 결과 | 세부 |
| :--- | :---: | :--- |
| `node --test tests/*.test.js` | **PASS** | 50 / 50 |
| `python -m unittest discover -s tests -p "test_*.py"` | **PASS** | 14 / 14 (신규 5건: suffix range, 416(유니코드 숫자 포함), 비정상 JSON 400, 413, 재스캔 중 트랙 유지) — 반복 실행 연속 통과 |
| 신규 테스트 역검증 | **부분 확인** | 수정 전 `server.py`로 실행 시 Range·JSON 테스트는 결함으로 실패(실제 검출). 413·재스캔 테스트는 `MAX_JSON_BODY`·`TRACKS_LOCK` 부재로 인한 오류일 뿐 결함 검출 증거는 아님 |
| `python -m py_compile server.py`, `node --check` (deck·app·library) | **PASS** | |
| 디자인 계약 검사 | **PASS** | exit 0 |
| 브라우저 실동작(임시 라이브러리, 내장 브라우저) | **PASS** | BROWSE 4건 표시(aac·ogg 포함), 행 키보드 선택·포커스 복원, 행 Enter/Space 4회의 전역 단축키 도달 0회(대조군 본문 Space는 1회 도달), FX 양방향 동기, 트랙 로드·BPM 분석, Stem 폴링 1회 후 error 종료, 콘솔 오류 0건 |
| 스무딩 청감(지퍼 노이즈 감소)·스크래치 장시간 사용 | **미검증** | 실제 청취 필요 |
| `tests/browser-qa.mjs` 전체 | **미실행** | |

## 6. 잔여 항목 처리 (2026-11-02, PR #12)

| ID | 처리 | 내용 |
| :--- | :--- | :--- |
| N-3 | 수정 | 같은 트랙의 대기·진행 중 Demucs 작업 재사용 (`server.py` start 경로, `JOBS_LOCK` 내 확인·생성) |
| N-1 | 수정 | 버튼·링크 포커스 시 Space/Enter는 기본 동작에 맡김 (`app.js` keydown) |
| L-1 | 수정 | 오버레이 `role=dialog`·`aria-modal`·`aria-labelledby`, Escape·Tab 순환·포커스 이동/복원 |
| L-2 | 수정 | `.library-menu` 레일·CSS 제거 (트랙 행 키보드 접근은 PR #11에서 완료) |
| M-5 | 부분 수정 | 마스터 리미터 추가, 출력·녹음·REC 미터가 리미터 이후 버스 공유 / 덱별 레벨 미터(Task 15)는 잔여 |
| H-1 | 변경 없음 | 덱 그래프는 페이지 수명 동안 1회 생성 — FX `dispose()` 호출 경로 불필요 |

- 검증: Python 15/15, JS 50/50, design-contract PASS, `browser-qa.mjs` layout·control-states PASS, 브라우저 수동 확인(다이얼로그·단축키·리미터, 콘솔 오류 0)
- 미검증: 리미터 청취 테스트, 실제 Demucs 실행 중 작업 재사용

## 7. 적대적 재리뷰 및 수정 (2026-11-21)

- **방식**: 전체 소스 정독 → 의심 결함을 임시 라이브러리·임시 설정·별도 포트(18770)에서 재현 → High·Medium·Low 순으로 수정 → 재검증
- **범위**: `server.py`, `static/*.js`, `tests/test_server.py`, `tests/analysis.test.js`
- **리뷰 시점 기준선**: JS 50 / 50, Python 15 / 15 통과 상태에서 아래 결함이 모두 미검출 (`deck.js`·`library.js`·`app.js`·`recording.js` 단위 테스트 0건)
- **뚫지 못한 방어**: 정적 경로 탈출, POST CSRF(Origin·Content-Type 검사), XSS(`textContent` 사용)

### 7-1. High (5건, 모두 수정)

| ID | 결함 | 수정 | 검증 |
| :--- | :--- | :--- | :--- |
| H1 | 곡 로드 세대 토큰 부재 — 이전 곡의 `analyze()` 결과가 새 곡의 파형·스크래치 버퍼·BPM을 덮어쓰고 BPM 캐시(`localStorage`)를 다른 곡 ID로 오염. 첫 로드 시 연속 클릭하면 먼저 누른 곡이 최종 로드 | `deck.js` `loadGen` 도입, `analyze(track, gen)` | 브라우저: 연속 로드 시 마지막 곡만 로드, 캐시 1건만 기록 |
| H2 | stem 준비 판정이 파일 존재만 확인 + 비원자적 복사 | `server.py` `.part` 복사 후 `os.replace`, 0바이트 파일은 미준비 | 테스트 / 실제 Demucs 복사 경로는 **미검증** |
| H3 | 파일 1건 `stat()` 실패·라이브러리 드라이브 부재 시 `/api/library` 무응답 | `server.py` 실패 파일 건너뜀, 접근 불가 시 빈 목록 + 안내 문구(200) | 테스트 2건 |
| H4 | 곡 종료 후에도 재생 중 판정(`paused`만 확인) | `deck.js` `ended` 확인, 종료 시 버튼 복귀 | 브라우저: 종료 후 "Play" |
| H5 | 루프 판정이 `requestAnimationFrame`에 종속 → 백그라운드 탭에서 루프 이탈 | `deck.js` `checkLoop()` 분리, `app.js` 10ms 타이머 | 브라우저(포그라운드) / 백그라운드 탭은 **미검증** |

### 7-2. Medium (10건, 모두 수정)

| ID | 결함 | 수정 | 검증 |
| :--- | :--- | :--- | :--- |
| M1 | 모르는 id 요청마다 전체 재스캔 | `server.py` 재스캔 5초 1회 제한 | 테스트: 5회 요청 → 스캔 1회 |
| M2 | `Host` 미검증(DNS rebinding으로 GET 노출) | `server.py` `_reject_bad_host` (로컬 이름만 허용) | 테스트: 외부 Host → 403 |
| M3 | 에코·리버브가 채널 볼륨 우회 | `deck.js` 리턴을 `chanGain` 앞으로 | **미검증**(청취) |
| M4 | 곡 로드 시 hot cue·main cue 미초기화 | `deck.js` `loadMix` | 브라우저 |
| M5 | 새로고침 시 "Add files" 로컬 곡 소실 | `library.js` 로컬 곡 유지, object URL 해제 로직 제거 | 브라우저 |
| M6 | 슬라이더 포커스 시 전역 단축키 무력, 수정키·키 반복 미검사 | `app.js` keydown 가드 | 브라우저 |
| M7 | BPM 정수 반올림(±1 BPM), Sync가 Deck A 템포 슬라이더 무시·한도 초과 미표시 | `analysis.js` 2·4·8박 간격 정밀화(소수 1자리), `app.js` Sync 보정 | 측정: 최대 오차 1.0 → 0.2 BPM / 브라우저 |
| M8 | 라이브러리 경로 무검증(`null`·숫자·상대경로·오타 경로 폴더 생성) | `server.py` 존재하는 절대경로 폴더만 허용 | 테스트 |
| M9 | Demucs 동시 실행 상한·타임아웃 없음, 오류 메시지 무제한, `_jobs` 잔재 | `server.py` 동시 1개, 3600초 타임아웃, 2000자 제한, 시작 시 정리, UTF-8 명시 | **미검증**(Demucs 미설치 환경) |
| M10 | 스크래치 그레인이 페이드아웃보다 먼저 끝나 절단 | `deck.js` 엔벌로프를 실제 재생 길이에 맞춤 | **미검증**(청취) |

### 7-3. Low (수정)

| 항목 | 수정 | 검증 |
| :--- | :--- | :--- |
| 스트리밍 중도 끊김 예외 | `stream_file`에서 `ConnectionError` 무시 | 테스트 |
| 접근 로그 무한 증가 | 4xx·5xx만 기록 | 코드 수준 |
| Windows 포트 이중 바인드 | `StemDJServer`(`allow_reuse_address` 비활성), 실패 시 안내 후 종료 | 테스트 |
| 설정 파일 | 원자적 저장, 깨진 설정 경고, 변경 없으면 재읽기 생략 | 테스트 2건 |
| 브라우저 캐시 혼용 | 모든 응답 `Cache-Control: no-cache` (검증 중 구버전 `library.js`와 신버전 `app.js` 혼용으로 라이브러리 미표시 재현) | 브라우저 |
| 루프 중 루프 밖 이동 | hot cue·Cue·방향키 이동 시 루프 해제(`seekByUser`) | 브라우저 |
| 필터 불연속, 플랜저·페이저 레벨·변조 깊이 | 지수 매핑, dry/wet 합 1 유지, 단별 ±50% 변조 | **미검증**(청취) |
| 메모리 | 15분 초과 곡 분석 생략, 교체된 오디오 요소 `src` 해제 | 브라우저(재로드) / 15분 초과 생략은 **미검증** |
| 상태 로그 | 200줄 상한, 폴링 문구 중복 기록 제거 | 브라우저 |
| 저장·새로고침 예외, 녹음 형식 표기, 플래터 회전 주사율 의존 | 예외 로그 표시, 실제 MIME 사용, 경과 시간 기준 회전 | 코드 수준 |

### 7-4. 동작 변경 사항

- 라이브러리 경로: 없는 폴더는 자동 생성하지 않고 오류 반환
- stem 분리: 동시 요청 시 두 번째는 앞 작업 종료까지 대기
- BPM 표시: 소수 첫째 자리까지 표시될 수 있음
- 플랜저·페이저 최대치 음량 감소, 필터 슬라이더 위치별 차단 주파수 변경
- 서버 로그: 정상 요청 미기록

### 7-5. 잔여 (미수정)

| 항목 | 비고 |
| :--- | :--- |
| stem 4개가 독립 오디오 요소 — 샘플 단위 동기 아님 | 단일 버퍼 재생으로의 구조 변경 필요 |
| 174 BPM 곡이 약 87로 표시 | Sync만 2배·½배 보정 |
| stem 모드 스크래치가 뮤트·솔로 무시 | stem 디코드 구조 필요 |
| Demucs 취소 기능 없음, 서버 종료 시 Demucs 고아 프로세스 | |
| 2000곡·6초 스캔 한도 밖 트랙 접근 불가 | 페이지 처리 또는 서버 검색 필요 |
| `HEAD /media` 404 | 호출처 없음 |
| `deck.js`·`library.js`·`app.js`·`recording.js` 단위 테스트 부재 | |

### 7-6. 검증 결과 (2026-11-21 KST)

| 검증 항목 | 결과 | 세부 |
| :--- | :---: | :--- |
| `python -m unittest discover -s tests -p "test_*.py"` | **PASS** | 25 / 25 (신규 10건) |
| `node --test` | **PASS** | 51 / 51 (신규 1건: BPM ±0.3) |
| `python -m py_compile server.py`, `node --check static/*.js` | **PASS** | |
| 디자인 계약 검사 | **PASS** | exit 0 |
| 브라우저 실동작(임시 라이브러리, 포트 18770, 내장 브라우저) | **PASS** | 위 표의 "브라우저" 표기 항목 |
| 청취 검증(M3·M10·필터·플랜저·페이저), 실제 Demucs 실행(H2·M9), 백그라운드 탭 루프(H5) | **미검증** | |
| `tests/browser-qa.mjs` 전체 | **미실행** | |

- 적용 조건: 실행 중인 서버 재시작 + 브라우저 강력 새로고침 1회(이후는 `no-cache`로 불필요)

## 8. 7-5 잔여 항목 처리 (2026-11-21)

| 7-5 항목 | 처리 | 내용 | 검증 |
| :--- | :---: | :--- | :--- |
| stem 4개 샘플 단위 동기 아님 | **완화** | 재생 중 0.5초마다 기준 stem 대비 40ms 넘게 어긋난 stem만 다시 맞춤(`deck.js` `resyncStems`, `deck-logic.js` `driftedIndexes`). 단일 버퍼 재생으로의 구조 변경은 미실시 | 판정 로직 단위 테스트 / 실제 stem 재생 중 동작은 **미검증** |
| 174 BPM이 약 87로 표시 | **수정** | 절반 주기 상관이 최댓값의 80% 이상이면 빠른 템포 채택(`analysis.js`) | 테스트: 174 → 173.9, 약한 엇박이 있는 87 → 86.9 / 실제 음원은 **미검증** |
| stem 모드 스크래치가 뮤트·솔로 무시 | **미수정** | stem 4개 전체 디코드 필요(덱당 약 400MB 이상) — 방식 결정 필요 | |
| Demucs 취소 없음, 고아 프로세스 | **수정** | `POST /api/stems/cancel`, 분리 중 버튼이 "Cancel Split"으로 전환, 프로세스 트리 종료(`taskkill /T`), 서버 종료(Ctrl+C) 시 실행 중 작업 종료, 자식 출력 UTF-8 지정 | 테스트(실행 중인 가짜 Demucs 트리 종료) / 브라우저 / 창을 닫아 강제 종료하는 경우는 **미대응** |
| 2000곡·6초 스캔 한도 | **수정** | 한도 20000곡·20초로 상향, 화면은 500행까지만 그리고 검색·필터는 전체 목록 대상(`library-logic.js`) | 테스트(2050곡 스캔) / 브라우저(522곡 중 500행 + 안내, 한도 밖 곡 검색) / 측정: 2000곡 스캔 0.56초 |
| `HEAD /media` 404 | **수정** | `do_HEAD` 추가, 본문 없이 헤더만 응답 | 테스트 |
| 프런트엔드 단위 테스트 부재 | **부분 수정** | 판단 로직을 순수 함수로 분리해 테스트: `leavesLoop`·`filterSettings`·`syncTempoPercent`·`driftedIndexes`(`deck-logic.js`), `shortcutAllowed`(`ui-state.js`), 검색·필터·정렬·행 상한(`library-logic.js`). DOM·오디오 그래프 배선은 여전히 단위 테스트 없음 | JS 51 → 65건 |

- 동작 변경: 같은 작업을 기다리던 다른 덱도 취소 결과를 함께 받음 / 목록이 500행을 넘으면 나머지는 검색으로 접근
- 검증 결과: Python 29 / 29, JS 65 / 65, `py_compile`·`node --check` PASS, 디자인 계약 PASS, 브라우저 실동작 PASS(임시 라이브러리, 포트 18770)
- 검증 중 확인된 사항: 취소 테스트의 가짜 Demucs(`.cmd`)는 OEM 코드페이지로 작성해야 한글 경로에서 실제로 실행됨(UTF-8로 쓰면 즉시 실패해 취소 검증이 무의미)

## 9. 재점검 및 패치 (2026-12-06)

- **처리 항목**
  1. `tests/test_server.py`: UTF-8 콘솔(`CP65001`) 환경에서도 한글 사용자 경로의 Python이 정상 실행되도록 `STEM_DJ_TEST_PYTHON` 환경변수 기반 순수 ASCII `.cmd`로 수정 + 회귀 테스트 3건 추가
  2. `server.py`: `cancel_job`과 `run_demucs_job` 경합 시 `"running"` 역전 방지(`start_running_job`, `set_job` 취소 보존), 비기본 포트 CSRF `Origin` 동적 허용(`_allowed_origins`), `scan_library` 내 트랙별 반복 `CONFIG_PATH.stat()` 제거
  3. `static/library-logic.js`, `static/library.js`: 로컬 파일(`id: null`) 고유 키(`trackKey`/`isSameTrack`) 비교로 다중 선택 오염 수정, `filePicker` 초기화로 동일 파일 재선택 허용
  4. `static/deck-logic.js`, `static/ui-state.js`, `static/deck.js`: 곡 말미 Beat Loop 보정(`computeLoopBounds` + `ended` 복귀), `mix`↔`stems` 토글(`Stem Split`↔`Original Mix`) 및 위치 보존(`applyInitialPosition`), `mix` 모드 시 Stem 컨트롤 비활성화 및 `aria-pressed` 동기화
  5. `static/audio-engine.js`, `static/recording.js`: `ensureAudio()` 내 `audioCtx.resume()` 시도, 녹음 중복 클릭 재진입 가드(`recordBusy`), `MediaRecorder` 예외·`onerror`·0바이트 Blob 방어
- **검증 결과**: JS 단위 68 / 68 PASS, Python 서버 32 / 32 PASS, 디자인 계약 PASS, `browser-qa.mjs` (`layout`·`control-states` 5개 뷰포트) PASS, 실서버+합성 WAV E2E PASS, 분리된 독립 검토 PASS
