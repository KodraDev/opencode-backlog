import { CATEGORY_PRESETS } from "./backlog"
import type { Category, CategoryColor, CategoryIcon } from "./backlog"

// The id in plugin.toml.
const PLUGIN_ID = "kodradev-backlog"

const INK: Record<CategoryColor, SemanticToken> = {
  default: "icon-base",
  subdued: "icon-weaker",
  error: "status-danger",
  warning: "status-warning",
  success: "status-success",
  info: "status-info",
}

export function categoryColor(category: Category): CategoryColor {
  return category.color ?? CATEGORY_PRESETS[category.id]?.color ?? "info"
}

export function categoryIcon(category: Category): CategoryIcon {
  return category.icon ?? CATEGORY_PRESETS[category.id]?.icon ?? "circle"
}

export function categoryInk(category: Category): SemanticToken {
  return INK[categoryColor(category)]
}

/**
 * The category's glyph in icons/, by its qualified name. Rows of a virtual list are built outside the
 * plugin's own render, where a short name falls back to the app's default icon.
 */
export function categoryGlyph(category: Category): string {
  return `${PLUGIN_ID}:state-${categoryIcon(category)}`
}
