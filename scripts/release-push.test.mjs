import assert from "node:assert/strict";
import test from "node:test";
import { releaseOutputs } from "./release-push.mjs";

const push = {
  GITHUB_SHA: "a".repeat(40),
  VERSION: "1.8.2",
  PREVIOUS: "1.8.1"
};
const previous = {
  tag_name: "v1.8.1",
  draft: false,
  prerelease: false,
  published_at: "2026-12-15T12:00:00Z"
};
const draft = {
  id: 42,
  tag_name: "v1.8.2",
  target_commitish: push.GITHUB_SHA,
  draft: true
};
const latest = async () => push.PREVIOUS;

test("an out-of-order run cannot create or resume a draft before its predecessor ships", async () => {
  for (const current of [[], [draft]]) {
    for (const earlier of [
      [],
      [{ ...previous, draft: true }],
      [{ ...previous, prerelease: true }],
      [{ ...previous, published_at: null }]
    ]) {
      await assert.rejects(
        releaseOutputs([...current, ...earlier], push, latest),
        /v1\.8\.1 must be published/
      );
    }
    for (const version of ["1.8.0", "1.8.3", undefined]) {
      await assert.rejects(
        releaseOutputs([...current, previous], push, async () => version),
        /npm latest/
      );
    }
  }
  await assert.rejects(
    releaseOutputs([previous], push, async () => {
      throw new Error("offline");
    }),
    /offline/
  );
});

test("after the previous release ships, retry only the matching draft", async () => {
  assert.deepEqual(await releaseOutputs([previous], push, latest), {
    exists: false
  });
  assert.deepEqual(await releaseOutputs([draft, previous], push, latest), {
    exists: true,
    release_id: 42,
    draft: true
  });
  await assert.rejects(
    releaseOutputs(
      [{ ...draft, target_commitish: "main" }, previous],
      push,
      latest
    ),
    /another commit/
  );
  assert.deepEqual(
    await releaseOutputs([{ ...draft, draft: false }], push, async () =>
      assert.fail("published reruns skip registry lookup")
    ),
    {
      exists: true,
      release_id: 42,
      draft: false
    }
  );
});

test("superseding an unrecoverable version is scoped to one exact replacement commit", async (t) => {
  const warning = t.mock.method(console, "warn", () => {});
  for (const SUPERSEDE_SHA of [
    "",
    "true",
    "b".repeat(40),
    push.GITHUB_SHA.slice(0, 8)
  ]) {
    await assert.rejects(
      releaseOutputs([], { ...push, SUPERSEDE_SHA }, latest),
      /must be published/
    );
  }
  assert.equal(warning.mock.callCount(), 0);
  const replacement = { ...push, SUPERSEDE_SHA: push.GITHUB_SHA };
  assert.deepEqual(await releaseOutputs([], replacement, latest), {
    exists: false
  });
  assert.equal(warning.mock.callCount(), 1);
  assert.match(
    warning.mock.calls[0].arguments[0],
    /v1\.8\.2 supersedes v1\.8\.1/
  );
  await assert.rejects(
    releaseOutputs(
      [{ ...draft, target_commitish: "main" }],
      replacement,
      latest
    ),
    /another commit/
  );
});
