/** cancel_order: thin adapter. The caller id comes from the token context; all logic is in the lifecycle service. */
import { cancelOrder, type LifecycleDeps } from '../../services/lifecycle.js';
import type { ToolHandlers } from '../registry.js';

export const cancelOrderTool =
  (deps: LifecycleDeps): ToolHandlers['cancel_order'] =>
  (input, ctx) =>
    cancelOrder(deps, ctx.userId, input);
