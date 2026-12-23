import assert from 'node:assert/strict'
import test from 'node:test'
import {classifyShadowFailure, shadowOutcome, stopsShadow} from '../src/shadow-errors.ts'

test('classifies provider and validation failures with bounded codes', () => {
  const cases = [
    ['LLM HTTP 429', 'provider_rate_limit'],
    ['LLM HTTP 503', 'provider_http_503'],
    ['LLM HTTP 401', 'provider_http_401'],
    ['LLM request failed after configured retries', 'provider_transport_failed'],
    ['Chat Completions response has no choices', 'provider_missing_choices'],
    ['Chat Completions response exceeded output token budget', 'provider_output_limit'],
    ['Chat Completions response did not finish with text', 'provider_incomplete_response'],
    ['Chat Completions response is empty', 'provider_empty_output'],
    ['LLM response contains invalid JSON', 'provider_invalid_json_envelope'],
    ['Review protocol requires one valid JSON object', 'model_output_rejected'],
    ['Finding evidence does not match added source line', 'model_output_rejected'],
    ['Missing usable patch: secret/path.c', 'diff_validation_failed'],
    ['github_rate_limit', 'github_rate_limit'],
    ['stale_pr', 'stale_pr'],
    ['unrecognized provider body: secret-token', 'shadow_review_failed']
  ]

  for (const [message, expected] of cases) {
    assert.equal(classifyShadowFailure(new Error(message)), expected)
  }
})

test('does not expose arbitrary thrown text in the diagnostic code', () => {
  const secret = 'provider response included api-key=do-not-log'
  assert.equal(classifyShadowFailure(new Error(secret)), 'shadow_review_failed')
  assert.equal(classifyShadowFailure(secret), 'shadow_review_failed')
})

test('a run that reviewed nothing is not reported as passed', () => {
  const outcome = (status, filesReviewed, ...incompleteReasons) => shadowOutcome({status, filesReviewed, incompleteReasons})
  assert.equal(outcome('complete', 3), 'ok')
  assert.equal(outcome('inconclusive', 0, 'provider_rate_limit'), 'failed')
  assert.equal(outcome('inconclusive', 0, 'patch_limit:a.c'), 'failed')
  assert.equal(outcome('inconclusive', 2, 'provider_rate_limit'), 'warning')
  assert.equal(outcome('inconclusive', 0, 'no_eligible_files'), 'warning')
  assert.equal(outcome('inconclusive', 0, 'stale_pr'), 'warning')
})

test('one slow or odd answer does not end the run, a refused key does', () => {
  for (const code of ['provider_transport_failed', 'provider_http_503', 'model_output_rejected', 'diff_validation_failed'])
    assert.equal(stopsShadow(code), false, code)
  for (const code of ['provider_rate_limit', 'provider_http_401', 'github_rate_limit', 'stale_pr'])
    assert.equal(stopsShadow(code), true, code)
})
