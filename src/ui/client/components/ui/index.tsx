import * as React from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import * as SelectPrimitive from '@radix-ui/react-select';
import * as SliderPrimitive from '@radix-ui/react-slider';
import * as SwitchPrimitive from '@radix-ui/react-switch';
import * as TabsPrimitive from '@radix-ui/react-tabs';
import * as TooltipPrimitive from '@radix-ui/react-tooltip';
import { cva, type VariantProps } from 'class-variance-authority';
import { Check, ChevronDown, Copy, ShieldAlert, X } from 'lucide-react';
import { t as i18nTranslate } from '../../i18n.js';
import { cn, getJobTone } from '../../lib/utils.js';
import {
  ALL_JOB_STATUSES,
  type BreakerState,
  type JobAttemptRecord,
  type JobStatus,
  type PermissionMode,
  type ReadonlyTier,
  type SideEffectEvidence,
  type TranslateFn,
  type UiBeamPalette,
  type UiLanguage,
} from '../../types.js';

/* -------------------------------------------------------------------------- */
/* Button (shadcn/ui)                                                         */
/* -------------------------------------------------------------------------- */

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 cursor-pointer select-none',
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground shadow-xs hover:bg-primary/90',
        secondary: 'bg-secondary text-secondary-foreground hover:bg-secondary/80',
        outline: 'border border-border bg-card text-foreground hover:bg-accent hover:text-accent-foreground',
        ghost: 'text-muted-foreground hover:bg-accent hover:text-foreground',
        destructive: 'bg-destructive/10 text-destructive border border-destructive/25 hover:bg-destructive/18',
        destructiveSolid: 'bg-destructive text-destructive-foreground shadow-xs hover:bg-destructive/90',
      },
      size: {
        default: 'h-8 px-3 py-1.5',
        sm: 'h-7 rounded-md px-2.5 text-[11px]',
        lg: 'h-9 rounded-lg px-4 text-sm',
        pill: 'h-8 rounded-full px-3.5',
        icon: 'h-8 w-8 rounded-full p-0',
        iconSm: 'h-7 w-7 rounded-lg p-0',
      },
    },
    defaultVariants: {
      variant: 'outline',
      size: 'default',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, type = 'button', ...props }, ref) => (
    <button
      ref={ref}
      type={type}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    />
  ),
);
Button.displayName = 'Button';

/* -------------------------------------------------------------------------- */
/* Input & SearchPillInput                                                    */
/* -------------------------------------------------------------------------- */

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  ({ className, ...props }, ref) => (
    <input
      ref={ref}
      className={cn(
        'flex h-8 w-full rounded-lg border border-border bg-background px-3 py-1 text-xs text-foreground shadow-2xs transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 focus-visible:border-ring disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      {...props}
    />
  ),
);
Input.displayName = 'Input';

export function SearchPillInput(
  props: React.InputHTMLAttributes<HTMLInputElement> & { icon?: React.ReactNode; containerClassName?: string },
): React.JSX.Element {
  const { icon, containerClassName, className, ...rest } = props;
  return (
    <div
      className={cn(
        'flex h-8.5 items-center gap-2 rounded-full bg-secondary/75 px-3.5 text-xs text-foreground border border-transparent transition-all focus-within:bg-card focus-within:border-border focus-within:ring-2 focus-within:ring-ring/25',
        containerClassName,
      )}
    >
      {icon && <span className="text-muted-foreground shrink-0">{icon}</span>}
      <input
        type="search"
        className={cn(
          'w-full min-w-0 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none',
          className,
        )}
        {...rest}
      />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Card (Powertools subtle bordered surface)                                  */
/* -------------------------------------------------------------------------- */

export function Card({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>): React.JSX.Element {
  return (
    <div
      className={cn(
        'rounded-2xl border border-border bg-card text-card-foreground shadow-[0_1px_2px_rgba(0,0,0,0.03)]',
        className,
      )}
      {...props}
    />
  );
}

export function CardHeader({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>): React.JSX.Element {
  return <div className={cn('flex items-center justify-between gap-3 px-5 pt-4 pb-2', className)} {...props} />;
}

export function CardTitle({
  className,
  ...props
}: React.HTMLAttributes<HTMLHeadingElement>): React.JSX.Element {
  return <h3 className={cn('text-[13px] font-semibold tracking-tight text-foreground m-0', className)} {...props} />;
}

export function CardDescription({
  className,
  ...props
}: React.HTMLAttributes<HTMLParagraphElement>): React.JSX.Element {
  return <p className={cn('text-xs text-muted-foreground m-0', className)} {...props} />;
}

export function CardContent({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>): React.JSX.Element {
  return <div className={cn('px-5 pb-4', className)} {...props} />;
}

/* -------------------------------------------------------------------------- */
/* Badges & Semantic Status Indicators                                        */
/* -------------------------------------------------------------------------- */

const badgeVariants = cva(
  'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap transition-colors',
  {
    variants: {
      tone: {
        neutral: 'bg-secondary text-muted-foreground border border-border/60',
        primary: 'bg-primary/10 text-primary border border-primary/20',
        success: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20',
        warning: 'bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/25',
        danger: 'bg-red-500/10 text-red-600 dark:text-red-400 border border-red-500/20',
      },
    },
    defaultVariants: {
      tone: 'neutral',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, tone, ...props }: BadgeProps): React.JSX.Element {
  return <span className={cn(badgeVariants({ tone }), className)} {...props} />;
}

/** Powertools-style clean status dot + text (e.g. `• 已成功`) */
export function StatusDotBadge({
  status,
  label,
  pill = false,
  className,
}: {
  status: JobStatus;
  label: string;
  pill?: boolean;
  className?: string;
}): React.JSX.Element {
  const tone = getJobTone(status);
  const dotClass =
    tone === 'success'
      ? 'bg-emerald-500'
      : tone === 'danger'
        ? 'bg-red-500'
        : tone === 'warning'
          ? 'bg-amber-500'
          : tone === 'primary'
            ? 'bg-blue-500 animate-pulse'
            : 'bg-zinc-400';
  const textClass =
    tone === 'success'
      ? 'text-emerald-600 dark:text-emerald-400'
      : tone === 'danger'
        ? 'text-red-600 dark:text-red-400'
        : tone === 'warning'
          ? 'text-amber-600 dark:text-amber-400'
          : tone === 'primary'
            ? 'text-blue-600 dark:text-blue-400'
            : 'text-muted-foreground';

  if (pill) {
    return (
      <Badge tone={tone} className={className} data-status={status}>
        <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', dotClass)} aria-hidden="true" />
        <span>{label}</span>
      </Badge>
    );
  }

  return (
    <span
      className={cn('inline-flex items-center gap-1.5 text-xs font-medium whitespace-nowrap', textClass, className)}
      data-status={status}
    >
      <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', dotClass)} aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

export function BreakerBadge({
  state,
  label,
  className,
}: {
  state: BreakerState;
  label: string;
  className?: string;
}): React.JSX.Element {
  const tone = state === 'closed' ? 'success' : state === 'open' ? 'danger' : 'warning';
  const dotClass =
    state === 'closed' ? 'bg-emerald-500' : state === 'open' ? 'bg-red-500' : 'bg-amber-500';
  return (
    <Badge tone={tone} className={className} data-state={state}>
      <span className={cn('h-1.5 w-1.5 rounded-full shrink-0', dotClass)} aria-hidden="true" />
      {label}
    </Badge>
  );
}

export function TierBadge({
  tier,
  mode,
  label,
  title,
  className,
}: {
  tier: ReadonlyTier;
  mode?: PermissionMode;
  label: string;
  title?: string;
  className?: string;
}): React.JSX.Element {
  const isWarning = Number(tier) === 3;
  return (
    <Badge
      tone={isWarning ? 'warning' : 'neutral'}
      title={title ?? label}
      data-tier={tier}
      data-mode={mode}
      className={cn('px-2 py-0 text-[10px]', className)}
    >
      {isWarning && <ShieldAlert className="h-3 w-3 shrink-0" aria-hidden="true" />}
      {label}
    </Badge>
  );
}

/* -------------------------------------------------------------------------- */
/* Tabs (Radix Tabs — Powertools pill & sub-tab styles)                       */
/* -------------------------------------------------------------------------- */

export const Tabs = TabsPrimitive.Root;

export const TabsList = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.List>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.List
    ref={ref}
    className={cn(
      'inline-flex items-center gap-0.5 rounded-full bg-secondary/80 p-1 text-muted-foreground',
      className,
    )}
    {...props}
  />
));
TabsList.displayName = TabsPrimitive.List.displayName;

export const TabsTrigger = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Trigger
    ref={ref}
    className={cn(
      'inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1 text-xs font-medium transition-all cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50 hover:text-foreground data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:shadow-xs',
      className,
    )}
    {...props}
  />
));
TabsTrigger.displayName = TabsPrimitive.Trigger.displayName;

export const TabsContent = React.forwardRef<
  React.ComponentRef<typeof TabsPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Content
    ref={ref}
    className={cn('focus-visible:outline-none', className)}
    {...props}
  />
));
TabsContent.displayName = TabsPrimitive.Content.displayName;

/* -------------------------------------------------------------------------- */
/* Select & PillSelect (Radix Select — replaces ugly native <select>)         */
/* -------------------------------------------------------------------------- */

export const Select = SelectPrimitive.Root;
export const SelectValue = SelectPrimitive.Value;

export const SelectTrigger = React.forwardRef<
  React.ComponentRef<typeof SelectPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger> & { pill?: boolean }
>(({ className, children, pill = true, ...props }, ref) => (
  <SelectPrimitive.Trigger
    ref={ref}
    className={cn(
      'inline-flex h-8.5 items-center justify-between gap-2 border border-border/80 bg-card px-3.5 text-xs font-medium text-foreground shadow-2xs transition-colors hover:bg-accent/60 focus:outline-none focus:ring-2 focus:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer whitespace-nowrap',
      pill ? 'rounded-full' : 'rounded-lg',
      className,
    )}
    {...props}
  >
    {children}
    <SelectPrimitive.Icon asChild>
      <ChevronDown className="h-3.5 w-3.5 text-muted-foreground opacity-80 shrink-0" />
    </SelectPrimitive.Icon>
  </SelectPrimitive.Trigger>
));
SelectTrigger.displayName = SelectPrimitive.Trigger.displayName;

export const SelectContent = React.forwardRef<
  React.ComponentRef<typeof SelectPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Content>
>(({ className, children, position = 'popper', ...props }, ref) => (
  <SelectPrimitive.Portal>
    <SelectPrimitive.Content
      ref={ref}
      position={position}
      sideOffset={5}
      className={cn(
        'relative z-50 max-h-72 min-w-[9rem] overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-lg',
        className,
      )}
      {...props}
    >
      <SelectPrimitive.Viewport className="p-1">{children}</SelectPrimitive.Viewport>
    </SelectPrimitive.Content>
  </SelectPrimitive.Portal>
));
SelectContent.displayName = SelectPrimitive.Content.displayName;

export const SelectItem = React.forwardRef<
  React.ComponentRef<typeof SelectPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof SelectPrimitive.Item>
>(({ className, children, ...props }, ref) => (
  <SelectPrimitive.Item
    ref={ref}
    className={cn(
      'relative flex w-full cursor-pointer select-none items-center rounded-lg py-1.5 pl-7 pr-3 text-xs outline-none transition-colors focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50',
      className,
    )}
    {...props}
  >
    <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
      <SelectPrimitive.ItemIndicator>
        <Check className="h-3.5 w-3.5 text-primary" />
      </SelectPrimitive.ItemIndicator>
    </span>
    <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
  </SelectPrimitive.Item>
));
SelectItem.displayName = SelectPrimitive.Item.displayName;

export function PillSelect<T extends string>({
  value,
  onValueChange,
  options,
  ariaLabel,
  pill = true,
  className,
}: {
  value: T;
  onValueChange: (next: T) => void;
  options: ReadonlyArray<{ readonly value: T; readonly label: string }>;
  ariaLabel?: string;
  pill?: boolean;
  className?: string;
}): React.JSX.Element {
  return (
    <Select value={value} onValueChange={(next) => onValueChange(next as T)}>
      <SelectTrigger aria-label={ariaLabel} pill={pill} className={className}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((opt) => (
          <SelectItem key={opt.value} value={opt.value}>
            {opt.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/* -------------------------------------------------------------------------- */
/* Switch & Slider (Radix — Powertools Settings controls)                     */
/* -------------------------------------------------------------------------- */

export const Switch = React.forwardRef<
  React.ComponentRef<typeof SwitchPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof SwitchPrimitive.Root>
>(({ className, ...props }, ref) => (
  <SwitchPrimitive.Root
    ref={ref}
    className={cn(
      'peer inline-flex h-5.5 w-10 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent shadow-2xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:bg-primary data-[state=unchecked]:bg-zinc-300 dark:data-[state=unchecked]:bg-zinc-700',
      className,
    )}
    {...props}
  >
    <SwitchPrimitive.Thumb
      className={cn(
        'pointer-events-none block h-4.5 w-4.5 rounded-full bg-white shadow-sm ring-0 transition-transform data-[state=checked]:translate-x-4.5 data-[state=unchecked]:translate-x-0',
      )}
    />
  </SwitchPrimitive.Root>
));
Switch.displayName = SwitchPrimitive.Root.displayName;

export const Slider = React.forwardRef<
  React.ComponentRef<typeof SliderPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof SliderPrimitive.Root>
>(({ className, ...props }, ref) => (
  <SliderPrimitive.Root
    ref={ref}
    className={cn('relative flex w-full touch-none select-none items-center py-1.5 cursor-pointer', className)}
    {...props}
  >
    <SliderPrimitive.Track className="relative h-1.5 w-full grow overflow-hidden rounded-full bg-secondary">
      <SliderPrimitive.Range className="absolute h-full bg-primary" />
    </SliderPrimitive.Track>
    <SliderPrimitive.Thumb className="block h-4 w-4 rounded-full border-2 border-primary bg-background shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:pointer-events-none disabled:opacity-50" />
  </SliderPrimitive.Root>
));
Slider.displayName = SliderPrimitive.Root.displayName;

/* -------------------------------------------------------------------------- */
/* Sheet (Radix Dialog — right slide-over / narrow bottom drawer)             */
/* -------------------------------------------------------------------------- */

export const Sheet = DialogPrimitive.Root;
export const SheetTrigger = DialogPrimitive.Trigger;
export const SheetClose = DialogPrimitive.Close;

export const SheetContent = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & { closeLabel?: string }
>(({ className, children, closeLabel = 'Close', ...props }, ref) => (
  <DialogPrimitive.Portal>
    <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-black/30 backdrop-blur-[1.5px] transition-opacity" />
    <DialogPrimitive.Content
      ref={ref}
      className={cn(
        'fixed z-50 flex flex-col bg-card text-card-foreground border-border shadow-2xl focus:outline-none',
        'inset-x-0 bottom-0 max-h-[86dvh] rounded-t-2xl border-t sm:inset-y-0 sm:right-0 sm:left-auto sm:h-full sm:max-h-none sm:w-[min(560px,92vw)] sm:rounded-none sm:rounded-l-2xl sm:border-t-0 sm:border-l',
        className,
      )}
      {...props}
    >
      {children}
      <DialogPrimitive.Close
        aria-label={closeLabel}
        className="absolute top-3.5 right-3.5 inline-flex h-7 w-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus:outline-none focus:ring-2 focus:ring-ring/40 cursor-pointer"
      >
        <X className="h-4 w-4" />
      </DialogPrimitive.Close>
    </DialogPrimitive.Content>
  </DialogPrimitive.Portal>
));
SheetContent.displayName = 'SheetContent';

export function SheetHeader({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>): React.JSX.Element {
  return <div className={cn('flex flex-col gap-1.5 border-b border-border px-5 py-4 pr-11', className)} {...props} />;
}

export const SheetTitle = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title ref={ref} className={cn('text-sm font-semibold text-foreground m-0', className)} {...props} />
));
SheetTitle.displayName = DialogPrimitive.Title.displayName;

export const SheetDescription = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description ref={ref} className={cn('text-xs text-muted-foreground m-0', className)} {...props} />
));
SheetDescription.displayName = DialogPrimitive.Description.displayName;

/* -------------------------------------------------------------------------- */
/* Tooltip (Radix Tooltip)                                                    */
/* -------------------------------------------------------------------------- */

export const TooltipProvider = TooltipPrimitive.Provider;
export const Tooltip = TooltipPrimitive.Root;
export const TooltipTrigger = TooltipPrimitive.Trigger;

export const TooltipContent = React.forwardRef<
  React.ComponentRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 6, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      className={cn(
        'z-50 max-w-xs rounded-lg border border-border bg-popover px-2.5 py-1.5 text-[11px] text-popover-foreground shadow-md',
        className,
      )}
      {...props}
    />
  </TooltipPrimitive.Portal>
));
TooltipContent.displayName = TooltipPrimitive.Content.displayName;

/* -------------------------------------------------------------------------- */
/* BeamSurface (Powertools-inspired 6-palette streaming glow wrapper)         */
/* -------------------------------------------------------------------------- */

export function BeamSurface({
  beam = 'none',
  enabled = true,
  palette = 'gemini',
  speed = 1,
  className,
  children,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & {
  beam?: 'none' | 'running' | 'waiting';
  enabled?: boolean;
  palette?: UiBeamPalette;
  speed?: number;
}): React.JSX.Element {
  const showBeam = enabled && beam !== 'none';
  const safeSpeed = Number.isFinite(speed) && speed > 0 ? Math.max(0.5, Math.min(2, speed)) : 1;
  const durationSec = (3.2 / safeSpeed).toFixed(2);
  return (
    <div
      className={cn('sd-beam-surface', className)}
      data-beam={showBeam ? beam : 'none'}
      data-palette={palette}
      style={{ '--sd-beam-duration': `${durationSec}s` } as React.CSSProperties}
      {...props}
    >
      {children}
      {showBeam && <span className="sd-beam-ring" aria-hidden="true" />}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Powertools Row-Based Settings Layout Primitives                            */
/* -------------------------------------------------------------------------- */

export function SettingSection({
  title,
  description,
  action,
  children,
  className,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}): React.JSX.Element {
  return (
    <section className={cn('space-y-2', className)}>
      <div className="flex items-center justify-between gap-3 px-1">
        <div>
          <h3 className="text-[13px] font-semibold tracking-tight text-foreground m-0">{title}</h3>
          {description && <p className="text-xs text-muted-foreground mt-0.5 m-0">{description}</p>}
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
      <Card className="divide-y divide-border/75 overflow-hidden">{children}</Card>
    </section>
  );
}

export function SettingRow({
  title,
  description,
  control,
  children,
  className,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  control?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
}): React.JSX.Element {
  return (
    <div className={cn('px-5 py-3.5', className)}>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-foreground">{title}</div>
          {description && <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground m-0">{description}</p>}
        </div>
        {control && <div className="shrink-0 flex items-center gap-2">{control}</div>}
      </div>
      {children && <div className="mt-3">{children}</div>}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Domain Primitives: SlotDotProgress, CopyCmdBox, AttemptTrail               */
/* -------------------------------------------------------------------------- */

export function SlotDotProgress({
  active,
  queued,
  max = 12,
  label,
}: {
  active: number;
  queued: number;
  max?: number;
  label?: string;
}): React.JSX.Element {
  const capacity = Math.max(1, Math.min(24, Math.trunc(max || 12)));
  const used = Math.max(0, Math.min(capacity, Math.trunc(active || 0)));
  const pending = Math.max(0, Math.trunc(queued || 0));
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={capacity}
      aria-valuenow={used}
      className="inline-flex flex-wrap items-center gap-1.5"
    >
      {Array.from({ length: capacity }, (_, index) => {
        const state = index < used ? 'active' : index < used + pending ? 'queued' : 'idle';
        return (
          <span
            key={index}
            aria-hidden="true"
            className={cn(
              'h-2 w-2 rounded-full transition-all',
              state === 'active'
                ? 'bg-primary ring-2 ring-primary/20'
                : state === 'queued'
                  ? 'bg-amber-500/80'
                  : 'bg-secondary border border-border',
            )}
          />
        );
      })}
    </div>
  );
}

export function CopyCmdBox({
  command,
  copyLabel,
  copiedLabel,
  className,
}: {
  command: string;
  copyLabel: string;
  copiedLabel: string;
  className?: string;
}): React.JSX.Element {
  const codeRef = React.useRef<HTMLElement>(null);
  const timerRef = React.useRef<number>(0);
  const [copied, setCopied] = React.useState(false);

  React.useEffect(() => {
    setCopied(false);
    return () => window.clearTimeout(timerRef.current);
  }, [command]);

  const handleCopy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(command);
        setCopied(true);
        window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setCopied(false), 1600);
        return;
      }
    } catch {
      // Fallback to text selection when host iframe restricts clipboard write.
    }
    if (codeRef.current) {
      window.getSelection()?.selectAllChildren(codeRef.current);
    }
  };

  return (
    <div
      className={cn(
        'flex items-center justify-between gap-2 rounded-xl border border-border bg-secondary/55 px-3 py-1.5',
        className,
      )}
    >
      <code ref={codeRef} dir="ltr" className="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] text-foreground whitespace-pre">
        {command}
      </code>
      <Button
        size="sm"
        variant="outline"
        onClick={() => void handleCopy()}
        className={cn('shrink-0 h-7 px-2.5', copied && 'border-emerald-500/40 text-emerald-600 dark:text-emerald-400')}
      >
        {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        <span>{copied ? copiedLabel : copyLabel}</span>
      </Button>
    </div>
  );
}

function trHelper(
  t: TranslateFn,
  lang: UiLanguage,
  key: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  const value = t(key, params);
  return value && value !== key ? value : i18nTranslate(lang, key, params);
}

export function AttemptTrail({
  attempts,
  lang,
  t,
}: {
  attempts: readonly JobAttemptRecord[];
  lang: UiLanguage;
  t: TranslateFn;
}): React.JSX.Element {
  if (attempts.length === 0) {
    return <p className="text-xs text-muted-foreground py-3 m-0">{trHelper(t, lang, 'attempts.empty')}</p>;
  }

  return (
    <ol className="space-y-2.5 list-none m-0 p-0">
      {attempts.map((attempt, index) => {
        const round = attempt.attempt ?? index + 1;
        const status = ALL_JOB_STATUSES.find((s) => s === attempt.status);
        const statusLabel = status ? trHelper(t, lang, `status.${status}`) : String(attempt.status);
        const retryText = attempt.retry_class ? trHelper(t, lang, `retry.${attempt.retry_class}`) : null;
        const ev: SideEffectEvidence | undefined = attempt.side_effect_evidence;
        const durMs = attempt.duration_ms;
        const durText =
          typeof durMs === 'number' && Number.isFinite(durMs)
            ? durMs < 1000
              ? `${Math.round(durMs)}ms`
              : `${(durMs / 1000).toFixed(1)}s`
            : trHelper(t, lang, 'common.unavailable');

        return (
          <li
            key={round}
            className="flex items-start gap-3 rounded-xl border border-border bg-secondary/35 p-3"
          >
            <span className="inline-flex h-6 min-w-7 items-center justify-center rounded-md border border-border bg-card px-1.5 font-mono text-[11px] font-medium text-muted-foreground">
              #{round}
            </span>
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {status ? <StatusDotBadge status={status} label={statusLabel} pill /> : <Badge>{statusLabel}</Badge>}
                  {retryText && (
                    <Badge tone="warning" className="font-mono text-[10px]">
                      {retryText}
                    </Badge>
                  )}
                </div>
                <span className="font-mono text-[11px] text-muted-foreground">{durText}</span>
              </div>
              {attempt.reason && (
                <p className="text-[11px] text-muted-foreground m-0 font-mono">{attempt.reason}</p>
              )}
              {ev && (
                <div className="flex flex-wrap items-center gap-2 pt-0.5 text-[11px] text-muted-foreground">
                  <code className="rounded bg-card px-1.5 py-0.5 text-[10px] border border-border text-foreground">
                    {trHelper(t, lang, `evidence.${ev.kind}`)}
                  </code>
                  <span>
                    {trHelper(t, lang, 'evidence.tool_calls')}: <strong className="text-foreground">{ev.tool_call_count}</strong>
                  </span>
                  {ev.archive_check && (
                    <>
                      <span>
                        .zstd {ev.archive_check.frames} {trHelper(t, lang, 'evidence.frames')}
                      </span>
                      <span
                        className={cn(
                          'font-medium',
                          ev.archive_check.checksum_verified
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-amber-600 dark:text-amber-400',
                        )}
                      >
                        XXH64 {ev.archive_check.checksum_verified ? trHelper(t, lang, 'evidence.verified') : trHelper(t, lang, 'evidence.unverified')}
                      </span>
                    </>
                  )}
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
