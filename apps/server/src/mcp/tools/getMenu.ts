/** get_menu: thin adapter over the catalog service. */
import { getMenu, type CatalogDeps } from '../../services/catalog.js';
import type { ToolHandlers } from '../registry.js';

export const getMenuTool =
  (deps: CatalogDeps): ToolHandlers['get_menu'] =>
  (input, ctx) =>
    getMenu(deps, ctx.userId, input, ctx.restrictions);
