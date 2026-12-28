import type { ClaimGuardEvalSummary } from '../types/air'

/**
 * Verified offline baseline snapshot produced by:
 *   cd backend && uv run python -m app.evals.claimguard_eval
 * Mirrors backend/app/evals/latest_eval_summary.json for offline/sample mode.
 */
export const VERIFIED_CLAINGUARD_EVAL_SUMMARY: ClaimGuardEvalSummary = {
  suite: 'claimguard_multilingual_eval',
  mode: 'offline',
  generated_at: '2026-12-16T16:50:20.971217+00:00',
  total_cases: 25,
  passed_cases: 25,
  grounded_cases: 10,
  grounded_pass_count: 10,
  slot_verifier_pass_rate: 1.0,
  adversarial_cases: 15,
  adversarial_caught_count: 15,
  adversarial_catch_rate: 1.0,
  latency_ms: {
    p50: 0.158,
    mean: 0.224,
    max: 0.661,
  },
  languages: ['en', 'hi', 'hinglish', 'kn'],
}
