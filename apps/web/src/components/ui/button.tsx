import { Button as ButtonPrimitive } from '@base-ui/react/button';
import { mergeProps } from '@base-ui/react/merge-props';
import { useRender } from '@base-ui/react/use-render';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from 'cn';
import { type ComponentProps, isValidElement, type ReactElement } from 'react';

// Labelled buttons are pills (rounded-full); icon buttons are 8px plates (--radius-control), V33.
// Hover and press faces come from the shared press rules in styles/app.css (plan D7): one instant ink step, no motion.
const buttonVariants = cva(
  "group/button relative inline-flex shrink-0 items-center justify-center rounded-full border border-transparent bg-clip-padding text-ui font-medium whitespace-nowrap outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 pointer-coarse:before:absolute pointer-coarse:before:top-1/2 pointer-coarse:before:left-1/2 pointer-coarse:before:size-full pointer-coarse:before:min-h-11 pointer-coarse:before:min-w-11 pointer-coarse:before:-translate-x-1/2 pointer-coarse:before:-translate-y-1/2 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-5",
  {
    variants: {
      variant: {
        primary:
          'bg-primary text-primary-foreground disabled:bg-secondary/50 disabled:text-content-faint disabled:opacity-100 dark:disabled:border-border',
        secondary:
          'bg-tonal text-foreground disabled:bg-tonal/50 disabled:text-content-faint disabled:opacity-100 dark:disabled:border-border dark:disabled:bg-transparent',
        ghost: 'hover:bg-(--menu-hover) hover:text-foreground aria-expanded:text-foreground',
        destructive: 'bg-tint-fail text-tint-fail-ink focus-visible:border-destructive/40',
        link: 'text-foreground underline decoration-border underline-offset-4 hover:decoration-current',
      },
      size: {
        default:
          'h-8 gap-1.5 px-3 has-data-[icon=inline-end]:pr-2.5 has-data-[icon=inline-start]:pl-2.5',
        xs: "h-6 gap-1 px-2 text-caption in-data-[slot=button-group]:rounded-(--radius-control) has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 gap-1 px-2.5 text-ui in-data-[slot=button-group]:rounded-(--radius-control) has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-4",
        lg: 'h-9 gap-1.5 px-4 has-data-[icon=inline-end]:pr-3 has-data-[icon=inline-start]:pl-3',
        icon: 'size-8 rounded-(--radius-control)',
        'icon-xs':
          "size-6 rounded-(--radius-tile) in-data-[slot=button-group]:rounded-(--radius-control) [&_svg:not([class*='size-'])]:size-3",
        'icon-sm':
          "size-7 rounded-(--radius-control) in-data-[slot=button-group]:rounded-(--radius-control) [&_svg:not([class*='size-'])]:size-4",
        'icon-lg': 'size-9 rounded-(--radius-control)',
      },
    },
    compoundVariants: [
      {
        variant: 'ghost',
        size: ['icon', 'icon-xs', 'icon-sm', 'icon-lg'],
        className: 'shadow-none focus-visible:ring-0',
      },
    ],
    defaultVariants: {
      variant: 'secondary',
      size: 'default',
    },
  },
);

type ButtonProps = ButtonPrimitive.Props & VariantProps<typeof buttonVariants>;

export function rendersLink(render: ButtonProps['render']): render is ReactElement {
  if (!isValidElement<{ href?: unknown; to?: unknown }>(render)) return false;
  return render.props.href !== undefined || render.props.to !== undefined;
}

function LinkButton({
  className,
  variant = 'secondary',
  size = 'default',
  render,
  ...props
}: Omit<ButtonProps, 'render'> & { render: ReactElement }) {
  const { nativeButton: _ignored, ...anchorProps } = props;
  return useRender({
    defaultTagName: 'a',
    props: mergeProps<'a'>(
      {
        'data-slot': 'button',
        'data-variant': variant,
        'data-size': size,
        className: cn(buttonVariants({ variant, size, className })),
      } as ComponentProps<'a'>,
      anchorProps as ComponentProps<'a'>,
    ),
    render,
  });
}

function Button({
  className,
  variant = 'secondary',
  size = 'default',
  type,
  ...props
}: ButtonProps) {
  const { render } = props;
  if (rendersLink(render)) {
    return (
      <LinkButton className={className} variant={variant} size={size} {...props} render={render} />
    );
  }
  const resolvedType = type ?? (props.nativeButton === false ? undefined : 'button');
  return (
    <ButtonPrimitive
      type={resolvedType}
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

function PlainButton({
  className,
  variant = 'secondary',
  size = 'default',
  type = 'button',
  ...props
}: ComponentProps<'button'> & VariantProps<typeof buttonVariants>) {
  return (
    <button
      type={type}
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants, PlainButton };
