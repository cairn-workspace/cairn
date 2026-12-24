export type PhoneComposerScope = 'coordinator' | 'task';

export interface PhoneComposerLayoutInput {
  scope: PhoneComposerScope;
  hasText: boolean;
  recording: boolean;
}

export interface PhoneComposerLayout {
  readonly scope: PhoneComposerScope;
  readonly rowCount: 1;
  readonly minHeightPt: number;
  readonly plusWeight: 'light';
  readonly voiceButtonPt: number;
  readonly sendButtonPt: number;
  readonly modelPickerStyle: 'icon_menu';
  readonly showContextRing: false;
  readonly primaryTrailingAction: 'voice' | 'send' | 'stop_recording';
}

export interface PhoneModelOption {
  id: string;
  label: string;
}

export interface PhoneProviderGroup {
  id: string;
  label: string;
  models: readonly PhoneModelOption[];
}

export type PhoneModelMenuNode =
  | { kind: 'separator' }
  | {
      kind: 'action';
      label: string;
      checked: boolean;
      onSelect: () => void;
    }
  | {
      kind: 'submenu';
      label: string;
      items: readonly {
        kind: 'action';
        label: string;
        checked: boolean;
        onSelect: () => void;
      }[];
    };

export interface BuildPhoneModelMenuInput {
  providers: readonly PhoneProviderGroup[];
  selectedProviderId: string | null;
  selectedModelId: string | null;
  reasoningEfforts?: readonly string[];
  selectedReasoningEffort?: string | null;
  onSelectModel: (providerId: string, modelId: string) => void;
  onSelectReasoningEffort?: (effort: string) => void;
}

/**
 * Resolves the unified single-row phone composer layout shared by both the
 * Coordinator and worker tasks (#6672): slim 1-row bar, light plus button,
 * finger-sized 44 pt voice button, compact icon model menu, and no context ring.
 */
export function resolvePhoneComposerLayout(
  input: PhoneComposerLayoutInput,
): PhoneComposerLayout {
  const primaryTrailingAction = input.recording
    ? 'stop_recording'
    : input.hasText
      ? 'send'
      : 'voice';

  return {
    scope: input.scope,
    rowCount: 1,
    minHeightPt: 48,
    plusWeight: 'light',
    voiceButtonPt: 44,
    sendButtonPt: 36,
    modelPickerStyle: 'icon_menu',
    showContextRing: false,
    primaryTrailingAction,
  };
}

/**
 * Builds the two-level native `UIMenu` structure for the slim phone model icon
 * trigger: each provider expands to its models, followed by a sibling reasoning
 * effort submenu when available.
 */
export function buildPhoneModelMenu(input: BuildPhoneModelMenuInput): PhoneModelMenuNode[] {
  const nodes: PhoneModelMenuNode[] = [];

  for (const provider of input.providers) {
    if (provider.models.length === 0) continue;
    nodes.push({
      kind: 'submenu',
      label: provider.label,
      items: provider.models.map((model) => ({
        kind: 'action',
        label: model.label,
        checked:
          provider.id === input.selectedProviderId && model.id === input.selectedModelId,
        onSelect: () => input.onSelectModel(provider.id, model.id),
      })),
    });
  }

  const efforts = input.reasoningEfforts ?? [];
  if (efforts.length > 0 && input.onSelectReasoningEffort !== undefined) {
    const onSelectEffort = input.onSelectReasoningEffort;
    if (nodes.length > 0) {
      nodes.push({ kind: 'separator' });
    }
    nodes.push({
      kind: 'submenu',
      label: 'Reasoning effort',
      items: efforts.map((effort) => ({
        kind: 'action',
        label: effort,
        checked: effort === input.selectedReasoningEffort,
        onSelect: () => onSelectEffort(effort),
      })),
    });
  }

  return nodes;
}
