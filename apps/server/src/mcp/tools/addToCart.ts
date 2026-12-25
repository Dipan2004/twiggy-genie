/** add_to_cart: thin adapter. The caller id comes from the token context; all logic is in the cart service. */
import { addToCart } from '../../services/cart.js';
import type { ToolContext, ToolHandlers } from '../registry.js';

export const addToCartTool = (): ToolHandlers['add_to_cart'] => (input, ctx: ToolContext) =>
  addToCart(ctx.pool, ctx.userId, input, ctx.restrictions);
