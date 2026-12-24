import type { ProjectBranchesResponse } from "../api/types";

export interface BranchPickerOption {
  value: string;
  label: string;
  isDefault: boolean;
  isCurrent: boolean;
}

export function buildBranchPickerOptions(
  response: ProjectBranchesResponse,
  currentBaseBranch: string | null | undefined,
): BranchPickerOption[] {
  const defaultBranch = response.defaultBranch?.trim() || null;
  const names = [...new Set(response.branches.map((b) => b.name.trim()).filter(Boolean))].filter(
    (name) => name !== defaultBranch,
  );
  const selected = currentBaseBranch?.trim() ?? "";
  const picked = defaultBranch !== null && selected === defaultBranch ? "" : selected;
  const defaultLabel = defaultBranch ? `${defaultBranch}（默认）` : "默认分支";

  const options: BranchPickerOption[] = [
    {
      value: "",
      label: defaultLabel,
      isDefault: true,
      isCurrent: picked === "",
    },
  ];

  if (picked !== "" && !names.includes(picked)) {
    options.push({
      value: picked,
      label: picked,
      isDefault: false,
      isCurrent: true,
    });
  }

  for (const name of names) {
    options.push({
      value: name,
      label: name,
      isDefault: false,
      isCurrent: name === picked,
    });
  }

  return options;
}

export function filterBranchPickerOptions(
  options: readonly BranchPickerOption[],
  query: string,
): BranchPickerOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...options];
  return options.filter(
    (opt) => opt.label.toLowerCase().includes(q) || opt.value.toLowerCase().includes(q),
  );
}

export function formatBaseBranchTriggerLabel(
  currentBaseBranch: string | null | undefined,
  defaultBranch?: string | null,
): string {
  const current = currentBaseBranch?.trim() ?? "";
  const def = defaultBranch?.trim() || null;
  if (current) {
    if (def && current === def) return `${def}（默认）`;
    return current;
  }
  if (def) return `${def}（默认）`;
  return "默认分支";
}

export function nextBaseBranchPatchValue(optionValue: string): string | null {
  const trimmed = optionValue.trim();
  return trimmed.length > 0 ? trimmed : null;
}
