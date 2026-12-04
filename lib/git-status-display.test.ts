import test from "node:test";
import assert from "node:assert/strict";
import { getGitStatusInfo } from "./git-status-display.ts";

test("untracked files use ? instead of the conflict-letter U", () => {
  const info = getGitStatusInfo("??", false);
  assert.equal(info.charStatus, "?");
  assert.equal(info.label, "Untracked");
  assert.equal(getGitStatusInfo("UNTRACKED", false).charStatus, "?");
});

test("unmerged porcelain states are labelled as conflicts", () => {
  for (const status of ["UU", "AA", "DD", "AU", "UA", "DU", "UD", "U"]) {
    const info = getGitStatusInfo(status, false);
    assert.equal(info.charStatus, "!", status);
    assert.equal(info.label, "Conflict", status);
  }
});

test("ordinary staged and unstaged states keep their letters", () => {
  assert.equal(getGitStatusInfo("M ", true).charStatus, "M");
  assert.equal(getGitStatusInfo("A ", true).charStatus, "A");
  assert.equal(getGitStatusInfo(" D", false).charStatus, "D");
  assert.equal(getGitStatusInfo("R ", true).charStatus, "R");
});
