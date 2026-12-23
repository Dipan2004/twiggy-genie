/** track_order: thin adapter. The caller id comes from the token context; all logic is in the lifecycle service. */
import { trackOrder, type LifecycleDeps } from '../../services/lifecycle.js';
import type { ToolHandlers } from '../registry.js';

export const trackOrderTool =
  (deps: LifecycleDeps): ToolHandlers['track_order'] =>
  (input, ctx) =>
    trackOrder(deps, ctx.userId, input);
