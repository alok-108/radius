import type { ChatComposerController } from '@renderer/features/chat/components/chat-surface'

export type PageComposerController = Omit<ChatComposerController, 'input'>

export function startComposerDropdownController(controller: PageComposerController): PageComposerController {
  return {
    ...controller,
    showBranchDropdown: false,
    providers: controller.providers
      ? { ...controller.providers, openDirection: 'down' as const }
      : controller.providers,
    models: controller.models
      ? { ...controller.models, openDirection: 'up' as const }
      : controller.models,
  }
}
