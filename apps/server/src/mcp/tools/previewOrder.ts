/** preview_order: thin adapter. The caller id comes from the token context; all logic is in the orders service. */
import { previewOrder, type OrderDeps } from '../../services/orders.js';
import type { ToolHandlers } from '../registry.js';

export const previewOrderTool =
  (deps: OrderDeps): ToolHandlers['preview_order'] =>
  (input, ctx) =>
    previewOrder(deps, ctx.userId, input, ctx.restrictions);
