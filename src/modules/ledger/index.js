import { createLedgerService } from './ledger.service.js';
import { createDecisionPipeline } from './pipeline.service.js';

/**
 * Financial Ledger & Decision Pipeline Module.
 *
 * Responsibilities:
 * - Atomic per-session account balances, holds, internal transfers, irreversible freezes, and immutable ledger audit entries.
 * - Exact §10.2 7-step decision pipeline for money events, non-money ACKs, analyst verdict delegation,
 *   and provisional injectable Rule Engine adapter invocation.
 */
export const LEDGER_MODULE_STATUS = 'implemented';

export { createLedgerService, createDecisionPipeline };
