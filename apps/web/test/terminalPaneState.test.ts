import assert from "node:assert/strict";
import test from "node:test";
import {
  appendPausedOutput,
  canAutoAttachSession,
  canAttachSession,
  canTerminateSession,
  DEFAULT_TERMINAL_SIZE,
  emptyPausedOutputBuffer,
  selectFocusedSessionId,
  terminalSizeOrDefault,
  terminalSizesEqual,
  validTerminalSizeOrNull
} from "../src/components/terminalPaneState.js";

test("selectFocusedSessionId preserves focus when the session still exists", () => {
  assert.equal(selectFocusedSessionId("s2", ["s1", "s2", "s3"]), "s2");
});

test("selectFocusedSessionId falls back to the first session", () => {
  assert.equal(selectFocusedSessionId("missing", ["s1", "s2"]), "s1");
  assert.equal(selectFocusedSessionId(null, ["s1", "s2"]), "s1");
  assert.equal(selectFocusedSessionId("missing", []), null);
});

test("appendPausedOutput keeps a bounded buffer and counts dropped chunks", () => {
  let buffer = emptyPausedOutputBuffer();
  buffer = appendPausedOutput(buffer, "one", 2);
  buffer = appendPausedOutput(buffer, "two", 2);
  buffer = appendPausedOutput(buffer, "three", 2);

  assert.deepEqual(buffer.chunks, ["two", "three"]);
  assert.equal(buffer.droppedChunks, 1);
});

test("terminal sizing helpers enforce production bounds and fallback defaults", () => {
  assert.deepEqual(validTerminalSizeOrNull({ cols: 20, rows: 5 }), { cols: 20, rows: 5 });
  assert.deepEqual(validTerminalSizeOrNull({ cols: 500, rows: 200 }), { cols: 500, rows: 200 });
  assert.equal(validTerminalSizeOrNull({ cols: 19, rows: 24 }), null);
  assert.equal(validTerminalSizeOrNull({ cols: 120.5, rows: 32 }), null);
  assert.deepEqual(terminalSizeOrDefault({ cols: 0, rows: 0 }), DEFAULT_TERMINAL_SIZE);
  assert.equal(terminalSizesEqual({ cols: 120, rows: 32 }, { cols: 120, rows: 32 }), true);
  assert.equal(terminalSizesEqual({ cols: 120, rows: 32 }, { cols: 121, rows: 32 }), false);
});

test("attach and terminate eligibility follow session status and socket state", () => {
  assert.equal(canAttachSession("connected", true), true);
  assert.equal(canAttachSession("detached", true), true);
  assert.equal(canAttachSession("recoverable", true), true);
  assert.equal(canAttachSession("exited", true), false);
  assert.equal(canAttachSession("connected", false), false);

  assert.equal(canAutoAttachSession("connected", true), true);
  assert.equal(canAutoAttachSession("recoverable", true), false);

  assert.equal(canTerminateSession("connected"), true);
  assert.equal(canTerminateSession("error"), true);
  assert.equal(canTerminateSession("recoverable"), false);
  assert.equal(canTerminateSession("exited"), false);
});
