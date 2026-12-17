// packages/functions/src/shared/ai/capabilities/script.ts

/**
 * @fileoverview The bot's script: the welcome variants and the scope buttons, the editor's over the code's
 * @description The code defines the script (`defineAI` `welcome` and `scope`); the editor may
 * replace the buttons of a welcome variant (`BotSettings.welcome`, keyed by the variant's stable
 * `id`, never by position) and the scope list (`BotSettings.scope`). An absent override is the
 * code's value. The `when` of each variant and its text key stay the code's (texts are
 * overridden through `BotSettings.texts`). Every reader of the welcome or the scope (`list`,
 * `route`, the admin function's operations) reads it through {@link scriptOf}: one merge. An override naming
 * a variant the code no longer has is never applied (`botScript` reports it).
 *
 * @version 0.1.0
 * @since 0.5.0
 * @author AMBROISE PARK Consulting
 */

import type { Action } from '@donotdev/core/server';

import type { AIView, AIWelcomeVariant } from './define.js';
import type { BotSettings } from './stores.js';

/** The script a caller gets: the welcome variants (in order) and the scope buttons. */
export interface AIScript {
  welcome: readonly AIWelcomeVariant[];
  scope: readonly Action[];
}

/**
 * The script with the editor's overrides of `settings` merged over the code's: each variant's
 * buttons replaced when `settings.welcome` holds its id, the scope replaced when
 * `settings.scope` is set.
 *
 * @param ai - The app's AI (its definition's welcome and scope)
 * @param settings - The bot's settings (published to serve callers; the draft to show the editor's)
 * @returns The merged script
 *
 * @example
 * ```typescript
 * const { welcome, scope } = scriptOf(ai, await settingsFor(stores, ai.definition.bot, false));
 * ```
 */
export function scriptOf<P>(ai: AIView<P>, settings: BotSettings): AIScript {
  const { welcome, scope } = ai.definition;
  const overrides = settings.welcome ?? {};
  return {
    welcome: welcome.map((variant) =>
      Object.hasOwn(overrides, variant.id) ? { ...variant, actions: overrides[variant.id] } : variant
    ),
    scope: settings.scope ?? scope ?? [],
  };
}
