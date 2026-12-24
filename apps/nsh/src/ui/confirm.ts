import { AlertDialog } from "nsh/base";

export async function confirmed(question: { title: string; description: string; action: string }): Promise<boolean> {
  const answer = await AlertDialog.show({
    title: question.title,
    description: question.description,
    actions: [
      { id: "cancel", label: "取消", role: "cancel" },
      { id: "confirm", label: question.action, role: "destructive" },
    ],
  });
  return answer.action === "confirm";
}
