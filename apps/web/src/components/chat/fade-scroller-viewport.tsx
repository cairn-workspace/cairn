import { FOCUS_RING_INSET } from '../../lib/focus-ring.js';
import { MessageScrollerViewport } from '../ui/message-scroller.js';

type Props = React.ComponentProps<typeof MessageScrollerViewport> & {
  reserveEnd: boolean;
};

export function FadeScrollerViewport({ className, reserveEnd, ref, ...props }: Props) {
  return (
    <>
      <MessageScrollerViewport
        ref={ref}
        className={[
          'scroll-edge-fade-source',
          'overflow-x-hidden pointer-fine:overscroll-none',
          reserveEnd && 'pb-(--chat-end-space)',
          FOCUS_RING_INSET,
          className,
        ]
          .filter(Boolean)
          .join(' ')}
        {...props}
      />
      <div aria-hidden="true" data-slot="scroll-edge-fade" className="scroll-edge-fade" />
    </>
  );
}
