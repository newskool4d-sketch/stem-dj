import test from "node:test";
import assert from "node:assert/strict";
import {
  RENDER_LIMIT, searchTracks, filterAndSortTracks, browseTracks, limitRows, trackKey, isSameTrack,
} from "../static/library-logic.js";

const TRACKS = [
  { id: "1", title: "Beta", filename: "beta.mp3", size: 300, modified: 10, stemReady: true, bpm: 128 },
  { id: "2", title: "alpha", filename: "ALPHA.flac", size: 100, modified: 30, stemReady: false, bpm: null },
  { id: "3", title: "Gamma", filename: "gamma.ogg", size: 200, modified: 20, stemReady: false, bpm: 90 },
];

test("searchTracks matches title or filename case-insensitively and keeps all on empty query", () => {
  assert.deepEqual(searchTracks(TRACKS, "  ALP ").map((t) => t.id), ["2"]);
  assert.deepEqual(searchTracks(TRACKS, ".ogg").map((t) => t.id), ["3"]);
  assert.equal(searchTracks(TRACKS, "").length, 3);
});

test("filterAndSortTracks filters by stem state and sorts without mutating input", () => {
  const before = TRACKS.map((t) => t.id);
  assert.deepEqual(filterAndSortTracks(TRACKS, { filter: "stems" }).map((t) => t.id), ["1"]);
  assert.deepEqual(filterAndSortTracks(TRACKS, { filter: "nostems" }).map((t) => t.id), ["2", "3"]);
  assert.deepEqual(filterAndSortTracks(TRACKS, { sort: "title" }).map((t) => t.id), ["2", "1", "3"]);
  assert.deepEqual(filterAndSortTracks(TRACKS, { sort: "size" }).map((t) => t.id), ["1", "3", "2"]);
  assert.deepEqual(filterAndSortTracks(TRACKS, { sort: "modified" }).map((t) => t.id), ["2", "3", "1"]);
  // BPM 미상은 맨 뒤
  assert.deepEqual(filterAndSortTracks(TRACKS, { sort: "bpm" }).map((t) => t.id), ["3", "1", "2"]);
  assert.deepEqual(TRACKS.map((t) => t.id), before);
});

test("browseTracks applies BPM range, stem checkboxes and extension list", () => {
  const all = { bpmMin: 60, bpmMax: 200, stemsReady: true, stemsNo: true, exts: [] };
  assert.equal(browseTracks(TRACKS, all).length, 3);
  // BPM 미상 곡은 범위 필터를 통과한다
  assert.deepEqual(browseTracks(TRACKS, { ...all, bpmMin: 100 }).map((t) => t.id), ["1", "2"]);
  assert.deepEqual(browseTracks(TRACKS, { ...all, stemsNo: false }).map((t) => t.id), ["1"]);
  assert.deepEqual(browseTracks(TRACKS, { ...all, stemsReady: false, stemsNo: false }), []);
  assert.deepEqual(browseTracks(TRACKS, { ...all, exts: ["flac", "ogg"] }).map((t) => t.id), ["2", "3"]);
});

test("limitRows caps rendered rows and reports how many are hidden", () => {
  const many = Array.from({ length: RENDER_LIMIT + 25 }, (_, i) => i);
  const { rows, hidden } = limitRows(many);
  assert.equal(rows.length, RENDER_LIMIT);
  assert.equal(hidden, 25);
  assert.deepEqual(limitRows([1, 2]), { rows: [1, 2], hidden: 0 });
});

test("isSameTrack distinguishes multiple local tracks whose id is null", () => {
  const localA = { id: null, title: "Local A", filename: "a.mp3", url: "blob:local-1" };
  const localB = { id: null, title: "Local B", filename: "b.mp3", url: "blob:local-2" };
  const serverTrack = { id: "abc123", title: "Server", filename: "s.mp3", url: "/media?id=abc123" };

  assert.equal(trackKey(localA), "blob:local-1");
  assert.equal(trackKey(serverTrack), "abc123");
  assert.equal(isSameTrack(localA, localA), true);
  assert.equal(isSameTrack(localA, localB), false);
  assert.equal(isSameTrack(null, localA), false);
  assert.equal(isSameTrack(serverTrack, { ...serverTrack }), true);
});
