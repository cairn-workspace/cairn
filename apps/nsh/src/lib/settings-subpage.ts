export interface SettingsSubpageDescriptor {
  readonly backTestID: string;
  readonly parentLabel: string;
  readonly detailTitle: string;
  readonly close: () => void;
}

export interface ResolveSettingsSubpageInput {
  readonly section: string;
  readonly skillId: string;
  readonly machineId: string;
  readonly projectId: string;
  readonly worktreesOpen: boolean;
  readonly skills: readonly { id?: string; name?: string }[];
  readonly machines: readonly { id: string; name?: string | null; hostname?: string | null }[];
  readonly projects: readonly { id: string; name: string }[];
  readonly labels: {
    readonly skills: string;
    readonly machines: string;
    readonly projects: string;
    readonly git: string;
    readonly allWorktrees: string;
  };
  readonly closeSkill: () => void;
  readonly closeMachine: () => void;
  readonly closeProject: () => void;
  readonly closeWorktrees: () => void;
  readonly formatMachineName?: (machine: { id: string; name?: string | null; hostname?: string | null }) => string;
}

export function resolveSettingsSubpage(input: ResolveSettingsSubpageInput): SettingsSubpageDescriptor | null {
  if (input.section === "skills" && input.skillId) {
    const skill = input.skills.find((s) => (s.id ?? s.name ?? "") === input.skillId);
    if (!skill) return null;
    return {
      backTestID: "skill-detail-back",
      parentLabel: input.labels.skills,
      detailTitle: skill.name ?? input.skillId,
      close: input.closeSkill,
    };
  }
  if (input.section === "machines" && input.machineId) {
    const machine = input.machines.find((m) => m.id === input.machineId);
    if (!machine) return null;
    const title = input.formatMachineName
      ? input.formatMachineName(machine)
      : (machine.name || machine.hostname || machine.id);
    return {
      backTestID: "machine-detail-back",
      parentLabel: input.labels.machines,
      detailTitle: title,
      close: input.closeMachine,
    };
  }
  if (input.section === "projects" && input.projectId) {
    const project = input.projects.find((p) => p.id === input.projectId);
    if (!project) return null;
    return {
      backTestID: "project-settings-back",
      parentLabel: input.labels.projects,
      detailTitle: project.name,
      close: input.closeProject,
    };
  }
  if (input.section === "git" && input.worktreesOpen) {
    return {
      backTestID: "git-worktrees-back",
      parentLabel: input.labels.git,
      detailTitle: input.labels.allWorktrees,
      close: input.closeWorktrees,
    };
  }
  return null;
}
