import { expect, test } from "nsh/test";
import { resolveSettingsSubpage } from "../src/lib/settings-subpage";

test("resolveSettingsSubpage maps all 4 settings drill-down views to unified top-bar breadcrumbs", () => {
  let clearedSkill = false;
  let clearedMachine = false;
  let clearedProject = false;
  let closedWorktrees = false;

  const skillPage = resolveSettingsSubpage({
    section: "skills",
    skillId: "sk-1",
    machineId: "",
    projectId: "",
    worktreesOpen: false,
    skills: [{ id: "sk-1", name: "cua-driver" }],
    machines: [],
    projects: [],
    labels: { skills: "技能", machines: "设备", projects: "项目", git: "Git", allWorktrees: "全部工作树" },
    closeSkill: () => { clearedSkill = true; },
    closeMachine: () => { clearedMachine = true; },
    closeProject: () => { clearedProject = true; },
    closeWorktrees: () => { closedWorktrees = true; },
  });
  expect(skillPage?.backTestID).toBe("skill-detail-back");
  expect(skillPage?.parentLabel).toBe("技能");
  expect(skillPage?.detailTitle).toBe("cua-driver");
  skillPage?.close();
  expect(clearedSkill).toBe(true);

  const machinePage = resolveSettingsSubpage({
    section: "machines",
    skillId: "",
    machineId: "m1",
    projectId: "",
    worktreesOpen: false,
    skills: [],
    machines: [{ id: "m1", name: "Mac" }],
    projects: [],
    labels: { skills: "技能", machines: "设备", projects: "项目", git: "Git", allWorktrees: "全部工作树" },
    closeSkill: () => {},
    closeMachine: () => { clearedMachine = true; },
    closeProject: () => {},
    closeWorktrees: () => {},
  });
  expect(machinePage?.backTestID).toBe("machine-detail-back");
  expect(machinePage?.parentLabel).toBe("设备");
  expect(machinePage?.detailTitle).toBe("Mac");
  machinePage?.close();
  expect(clearedMachine).toBe(true);

  const projectPage = resolveSettingsSubpage({
    section: "projects",
    skillId: "",
    machineId: "",
    projectId: "p1",
    worktreesOpen: false,
    skills: [],
    machines: [],
    projects: [{ id: "p1", name: "cairn" }],
    labels: { skills: "技能", machines: "设备", projects: "项目", git: "Git", allWorktrees: "全部工作树" },
    closeSkill: () => {},
    closeMachine: () => {},
    closeProject: () => { clearedProject = true; },
    closeWorktrees: () => {},
  });
  expect(projectPage?.backTestID).toBe("project-settings-back");
  expect(projectPage?.parentLabel).toBe("项目");
  expect(projectPage?.detailTitle).toBe("cairn");
  projectPage?.close();
  expect(clearedProject).toBe(true);

  const wtPage = resolveSettingsSubpage({
    section: "git",
    skillId: "",
    machineId: "",
    projectId: "",
    worktreesOpen: true,
    skills: [],
    machines: [],
    projects: [],
    labels: { skills: "技能", machines: "设备", projects: "项目", git: "Git", allWorktrees: "全部工作树" },
    closeSkill: () => {},
    closeMachine: () => {},
    closeProject: () => {},
    closeWorktrees: () => { closedWorktrees = true; },
  });
  expect(wtPage?.backTestID).toBe("git-worktrees-back");
  expect(wtPage?.parentLabel).toBe("Git");
  expect(wtPage?.detailTitle).toBe("全部工作树");
  wtPage?.close();
  expect(closedWorktrees).toBe(true);

  const none = resolveSettingsSubpage({
    section: "skills",
    skillId: "missing",
    machineId: "",
    projectId: "",
    worktreesOpen: false,
    skills: [{ id: "sk-1", name: "cua-driver" }],
    machines: [],
    projects: [],
    labels: { skills: "技能", machines: "设备", projects: "项目", git: "Git", allWorktrees: "全部工作树" },
    closeSkill: () => {},
    closeMachine: () => {},
    closeProject: () => {},
    closeWorktrees: () => {},
  });
  expect(none).toBeNull();
});
