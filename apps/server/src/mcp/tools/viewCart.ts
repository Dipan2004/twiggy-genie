/** view_cart: thin adapter (read-only; never creates a cart). */
import { viewCart } from '../../services/cart.js';
import type { ToolContext, ToolHandlers } from '../registry.js';

export const viewCartTool = (): ToolHandlers['view_cart'] => (_input, ctx: ToolContext) =>
  viewCart(ctx.pool, ctx.userId, ctx.restrictions);
