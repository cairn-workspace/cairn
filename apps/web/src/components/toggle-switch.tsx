import type { Switch as SwitchPrimitive } from '@base-ui/react/switch';
import { Switch } from './ui/switch.js';

export function ToggleSwitch(props: SwitchPrimitive.Root.Props) {
  return <Switch {...props} />;
}
