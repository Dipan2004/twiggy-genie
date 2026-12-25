/** search_restaurants: thin adapter. The caller id comes from the token context; all logic is in the catalog service. */
import { searchRestaurants, type CatalogDeps } from '../../services/catalog.js';
import type { ToolHandlers } from '../registry.js';

export const searchRestaurantsTool =
  (deps: CatalogDeps): ToolHandlers['search_restaurants'] =>
  (input, ctx) =>
    searchRestaurants(deps, ctx.userId, input, ctx.restrictions);
