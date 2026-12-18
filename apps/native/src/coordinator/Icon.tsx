import { Image } from 'nsh';
import { ICONS } from '../theme/icons.gen.js';

export function Icon(props: { name: string; size?: number; color: string; spin?: boolean }) {
  const size = props.size ?? 16;
  return (
    <Image
      src={ICONS[props.name] ?? ICONS.folder}
      style={{
        width: size,
        height: size,
        tintColor: props.color,
        flexShrink: 0,
        ...(props.spin === true
          ? {
              animationName: 'spin',
              animationDuration: 1000,
              animationIterationCount: 'infinite',
              animationTimingFunction: 'linear',
            }
          : {}),
      }}
    />
  );
}
