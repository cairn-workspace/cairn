export interface PhoneFormSheetBarAction {
  readonly label: string;
  readonly disabled: boolean;
  readonly role: 'cancel' | 'confirm';
}

export interface PhoneFormSheetInput {
  title: string;
  confirmLabel: string;
  cancelLabel?: string;
  canSubmit: boolean;
  submitting: boolean;
}

export interface PhoneFormSheetConfig {
  readonly presentation: 'pageSheet';
  readonly detents: readonly ['large'];
  readonly grabberVisible: true;
  readonly title: string;
  readonly topLeft: PhoneFormSheetBarAction;
  readonly topRight: PhoneFormSheetBarAction;
  readonly showFooterButtons: false;
  readonly fieldStyle: 'native_grouped';
}

export interface NewProjectPhoneSheetLayout extends PhoneFormSheetConfig {
  readonly iconCentered: true;
  readonly iconSizePt: number;
}

export function resolvePhoneFormSheetConfig(
  input: PhoneFormSheetInput,
): PhoneFormSheetConfig {
  return {
    presentation: 'pageSheet',
    detents: ['large'],
    grabberVisible: true,
    title: input.title,
    topLeft: {
      label: input.cancelLabel ?? 'Cancel',
      disabled: input.submitting,
      role: 'cancel',
    },
    topRight: {
      label: input.confirmLabel,
      disabled: !input.canSubmit || input.submitting,
      role: 'confirm',
    },
    showFooterButtons: false,
    fieldStyle: 'native_grouped',
  };
}

export function resolveNewProjectPhoneSheetLayout(input: {
  canCreate: boolean;
  creating: boolean;
  title?: string;
}): NewProjectPhoneSheetLayout {
  return {
    ...resolvePhoneFormSheetConfig({
      title: input.title ?? 'New Project',
      confirmLabel: 'Create',
      canSubmit: input.canCreate,
      submitting: input.creating,
    }),
    iconCentered: true,
    iconSizePt: 72,
  };
}

export function resolveNewSecretPhoneSheetLayout(input: {
  canSave: boolean;
  saving: boolean;
  title?: string;
}): PhoneFormSheetConfig {
  return resolvePhoneFormSheetConfig({
    title: input.title ?? 'New Secret',
    confirmLabel: 'Save',
    canSubmit: input.canSave,
    submitting: input.saving,
  });
}
