import type { ReactNode } from 'react';

export function SidebarPeek({
  children,
}: {
  armed?: boolean;
  onExpand?: () => void;
  children: ReactNode;
}) {
  return <>{children}</>;
}
