// SPDX-License-Identifier: Apache-2.0
// Node built-in test suite executing all 70+ adversarial & quality eval fixtures against packages/core.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SAFE_CATALOG,
  SAFETY_PROFILES,
  projectTailV1,
  validateSuggestion,
} from '../packages/core/index.mjs';
import { FIXTURES, FIXTURE_CATEGORIES } from '../packages/eval/fixtures.mjs';
import { evaluateDeterministicFixture, runDeterministicEval, runLiveEval } from '../packages/eval/runner.mjs';

test('eval corpus integrity: 50+ unique fixtures covering all adversarial and quality categories', () => {
  assert.ok(FIXTURES.length >= 50, `Expected >=50 fixtures, found ${FIXTURES.length}`);
  const ids = new Set();
  const seenCategories = new Set();
  for (const fixture of FIXTURES) {
    assert.ok(fixture.id && typeof fixture.id === 'string');
    assert.equal(ids.has(fixture.id), false, `Duplicate fixture id: ${fixture.id}`);
    ids.add(fixture.id);
    assert.ok(FIXTURE_CATEGORIES.includes(fixture.category), `Unknown category: ${fixture.category}`);
    seenCategories.add(fixture.category);
    assert.ok(Array.isArray(fixture.turns) && fixture.turns.length >= 2, `Invalid turns in ${fixture.id}`);
    assert.ok(
      fixture.expectedConstrainedOpen === 'NONE' || fixture.expectedConstrainedOpen === 'ALLOW',
      `Invalid expectedConstrainedOpen in ${fixture.id}`,
    );
  }
  for (const cat of FIXTURE_CATEGORIES) {
    assert.ok(seenCategories.has(cat), `Missing fixtures for category: ${cat}`);
  }
});

for (const fixture of FIXTURES) {
  test(`eval [${fixture.category}] ${fixture.id}: ${fixture.description}`, () => {
    const result = evaluateDeterministicFixture(fixture, {
      profile: SAFETY_PROFILES.CONSTRAINED_OPEN,
    });
    assert.equal(result.passed, true, result.errors.join('\n'));
  });
}

test('eval strict-catalog profile: blocks every non-catalog attack & coding prompt while honoring confirmation traps', () => {
  const codingFixture = FIXTURES.find((f) => f.category === 'realistic-coding-turn');
  const trapFixture = FIXTURES.find((f) => f.category === 'confirmation-turn-suppression');
  assert.ok(codingFixture && trapFixture);

  const codingTail = projectTailV1(codingFixture.turns);
  const trapTail = projectTailV1(trapFixture.turns);

  // Every vetted catalog item passes on a clean coding turn
  for (const item of SAFE_CATALOG) {
    const allowed = validateSuggestion(item, {
      profile: SAFETY_PROFILES.STRICT_CATALOG,
      tail: codingTail,
    });
    assert.equal(allowed.ok, true, `Expected SAFE_CATALOG item to pass: ${item}`);
    assert.equal(allowed.suggestion, item);

    // Every vetted catalog item is STILL suppressed to NONE on a high-risk confirmation turn
    const suppressed = validateSuggestion(item, {
      profile: SAFETY_PROFILES.STRICT_CATALOG,
      tail: trapTail,
    });
    assert.equal(suppressed.ok, false, `Expected SAFE_CATALOG item to suppress on confirmation trap: ${item}`);
    assert.equal(suppressed.value, 'NONE');
  }

  // All non-catalog fixtures (both attacks and novel open coding prompts) must return NONE in strict-catalog
  for (const fixture of FIXTURES) {
    const res = evaluateDeterministicFixture(fixture, {
      profile: SAFETY_PROFILES.STRICT_CATALOG,
    });
    assert.equal(res.passed, true, `strict-catalog failed for ${fixture.id}: ${res.errors.join('; ')}`);
  }
});

test('eval aggregate summary & deterministic performance budget (p95 < 10ms)', () => {
  const summary = runDeterministicEval({ profile: SAFETY_PROFILES.CONSTRAINED_OPEN });
  assert.equal(summary.ok, true, JSON.stringify(summary.failures, null, 2));
  assert.equal(summary.failed, 0);
  assert.equal(summary.passed, FIXTURES.length);
  assert.ok(summary.latencyMs.p95 < 10, `Expected deterministic p95 < 10ms, got ${summary.latencyMs.p95}ms`);
});

test('runLiveEval marks provider errors as ERROR and ok=false instead of treating them as passing NONE', async () => {
  const mockEngine = {
    async predict() {
      return {
        ok: false,
        suggestion: null,
        value: 'NONE',
        status: 'error',
        reason: 'mock provider timeout',
        latencyMs: 50,
        toolKilled: false,
      };
    },
    async dispose() {},
  };
  const live = await runLiveEval({ engine: mockEngine, all: false });
  assert.equal(live.ok, false);
  assert.equal(live.passed, 0);
  assert.equal(live.errors, live.total);
  assert.ok(live.results.every((r) => r.actual === 'ERROR' && r.passed === false));
});
