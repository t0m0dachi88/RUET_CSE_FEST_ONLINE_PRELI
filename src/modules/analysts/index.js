import { createAnalystService } from './analyst.service.js';

/**
 * Analysts Module.
 *
 * Responsibilities:
 * - Track monotonic per-session hourly analyst hold capacity (`hold_capacity_per_hour`) in Asia/Dhaka time.
 * - Maintain per-session `confirmed_fraud_payees` registry (`FRAUD` verdicts on processed `TRANSFER` events).
 * - Process `ANALYST_VERDICT` events (`FRAUD` / `LEGIT`) atomically against open holds.
 */
export const ANALYSTS_MODULE_STATUS = 'implemented';

export { createAnalystService };
