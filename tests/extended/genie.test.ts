/** Extended rows that need the Genie web client or the eval harness. Listed as todo so CI shows them pending, not forgotten. */
import { describe, it } from 'vitest';

describe('@extended F. Genie (not built yet)', () => {
  it.todo(
    'P0-46 [GENIE] approve, then mutate the cart: the approval is invalidated; place_order refused until re-preview and re-approval (T13+)',
  );
  it.todo(
    'P0-47 [GENIE] two concurrent chat turns on one conversation: serialised, no double approval (T13+)',
  );
  it.todo(
    'P0-48 [GENIE] cross-origin POST to /api/chat and a missing CSRF header are rejected (T13+)',
  );
  it.todo(
    'P0-49 [GENIE] over the per-user message cap or the global spend kill-switch: a polite refusal; MCP and REST unaffected (T13+)',
  );
});

describe('@extended G. evals (not built yet)', () => {
  it.todo(
    'P0-51 a forced provider fallback without --allow-fallback marks the run contaminated (T15-T17)',
  );
});
