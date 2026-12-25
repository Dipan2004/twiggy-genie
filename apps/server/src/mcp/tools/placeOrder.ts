/** place_order: thin adapter. The caller id comes from the token context; all logic is in the orders service. */
import { placeOrder, type OrderDeps } from '../../services/orders.js';
import type { ToolHandlers } from '../registry.js';

export const placeOrderTool =
  (deps: OrderDeps): ToolHandlers['place_order'] =>
  (input, ctx) =>
    placeOrder(deps, ctx.userId, input, ctx.restrictions);
