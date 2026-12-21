import { useId, useState, type ReactNode } from "react";
import {
  Activity,
  ArrowLeft,
  ChevronRight,
  Cpu,
  Gauge,
  History,
  Info,
  Layers3,
  Settings2,
  ShieldCheck,
  Terminal,
  X
} from "lucide-react";
import {
  Button,
  Card,
  Dialog,
  DialogClose,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter
} from "@koed-labs/ui";

export const sections = {
  general: {
    label: "General",
    icon: Settings2,
    description: "Appearance, device preferences, and optional tools."
  },
  ai: {
    label: "AI models",
    icon: Cpu,
    description: "Connect AI Clients for Capture and choose a Memory Model."
  },
  history: {
    label: "History",
    icon: History,
    description: null
  },
  summaries: {
    label: "Summaries",
    icon: Layers3,
    description: "See how Koed summarizes Projects and Conversations."
  },
  services: {
    label: "Services",
    icon: Activity,
    description: "Service health and indexing activity on this device."
  },
  about: {
    label: "About",
    icon: Info,
    description: "Koed Desktop version, updates, and data."
  }
};
export type Section = keyof typeof sections;
export const details = {
  "memory-model": {
    label: "Memory Model",
    icon: Cpu,
    parent: "ai",
    description:
      "Koed uses your Memory Model to answer questions about past work and keep your memory up to date. The model and reasoning level you save here apply to all four tasks below."
  },
  graphics: {
    label: "Graphics",
    icon: null,
    parent: "general",
    description: "Adjust Kin detail and graphics acceleration."
  },
  privacy: {
    label: "Privacy Filter",
    icon: ShieldCheck,
    parent: "general",
    description:
      "Filter personal information before sharing Memory with your Team."
  },
  cli: {
    label: "Command line",
    icon: Terminal,
    parent: "general",
    description: "Use the koed command from your terminal."
  },
  health: {
    label: "Service health",
    icon: Activity,
    parent: "services",
    description: "Inspect the services reported by this installation."
  },
  performance: {
    label: "Performance",
    icon: Gauge,
    parent: "services",
    description: "Choose how much of your computer Koed uses."
  },
  embedding: {
    label: "Embedding status",
    icon: Layers3,
    parent: "services",
    description: "Progress, queues, and activity for your local memory index."
  }
} as const;
export type Detail = keyof typeof details;
export const pages = { ...sections, ...details };
export type Page = keyof typeof pages;
export function Group({
  title,
  children
}: {
  title: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="group-block">
      <h3 id={id}>{title}</h3>
      <Card className="group-card">{children}</Card>
    </section>
  );
}
export function Row({
  title,
  description,
  children
}: {
  title: string;
  description?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="setting-row">
      <div className="row-copy">
        <strong>{title}</strong>
        {typeof description === "string" ? <p>{description}</p> : description}
      </div>
      {children}
    </div>
  );
}
export function PageLink({
  page,
  onOpen,
  note,
  icon,
  disabled = false,
  ariaLabel
}: {
  page: Detail;
  onOpen: (p: Detail) => void;
  note?: string;
  icon?: ReactNode;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const { icon: Icon, label, description } = pages[page];
  const noteId = useId();
  return (
    <Button
      variant="ghost"
      className={Icon ? "page-link" : "page-link page-link-plain"}
      data-settings-page={page}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-describedby={ariaLabel ? noteId : undefined}
      onClick={() => onOpen(page)}
    >
      {icon ??
        (Icon && (
          <span className="link-icon">
            <Icon />
          </span>
        ))}
      <span className="row-copy">
        <strong>{label}</strong>
        <small id={noteId}>{note ?? description}</small>
      </span>
      <ChevronRight className="trailing-icon" />
    </Button>
  );
}
export function Back({
  label,
  onClick
}: {
  label: string;
  onClick: () => void;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      className="back"
      aria-label={`Back to ${label}`}
      onClick={onClick}
    >
      <ArrowLeft />
      {label}
    </Button>
  );
}
export function PageHeading({
  page,
  backTo,
  onBack
}: {
  page: Page;
  backTo?: Section;
  onBack?: () => void;
}) {
  const detail = Object.hasOwn(details, page) ? details[page as Detail] : null;
  return (
    <header className="page-heading" data-page={page}>
      {detail && onBack && (
        <Back
          label={sections[backTo ?? detail.parent].label}
          onClick={onBack}
        />
      )}
      <h2 tabIndex={-1}>{pages[page].label}</h2>
      {pages[page].description && <p>{pages[page].description}</p>}
    </header>
  );
}
export function ConfirmAction({
  title,
  description,
  label,
  destructive,
  close,
  confirm
}: {
  title: string;
  description: string;
  label: string;
  destructive?: boolean;
  close: () => void;
  confirm: () => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup
        showCloseButton={false}
        className="v1-settings-confirm v1-app v1-project-ui"
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={close}>
            Cancel
          </Button>
          <Button
            variant={destructive ? "destructive" : "default"}
            onClick={() => {
              close();
              confirm();
            }}
          >
            {label}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export type SettingsError = {
  message: string;
  detail?: string;
};

export function SettingsErrorNotice({
  message,
  detail,
  role = "alert",
  children
}: SettingsError & { role?: "alert" | "status"; children?: ReactNode }) {
  return (
    <div className="grid min-w-0 gap-2">
      <p role={role}>{message}</p>
      {detail ? (
        <DiagnosticDisclosure key={detail} detail={detail}>
          {children}
        </DiagnosticDisclosure>
      ) : (
        children
      )}
    </div>
  );
}

export function DiagnosticDisclosure({
  detail,
  children
}: {
  detail: string;
  children?: ReactNode;
}) {
  const detailsId = useId();
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {children}
        <Button
          size="sm"
          variant="outline"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Hide details" : "View details"}
        </Button>
      </div>
      <div id={detailsId} hidden={!expanded}>
        {expanded && <DiagnosticBlock>{detail}</DiagnosticBlock>}
      </div>
    </>
  );
}

export function DiagnosticBlock({ children }: { children: string }) {
  return (
    <pre className="m-0 max-h-40 overflow-auto rounded-md border bg-muted p-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere] select-text">
      <code>{children}</code>
    </pre>
  );
}

export function ConnectionDetailsPopup({
  label,
  diagnostic,
  action
}: {
  label: string;
  diagnostic: string;
  action?: string | null;
}) {
  return (
    <DialogPopup
      className="v1-settings-confirm v1-app v1-project-ui"
      showCloseButton={false}
    >
      <DialogHeader className="mb-5">
        <DialogTitle>{label} connection details</DialogTitle>
        <DialogClose
          aria-label="Close"
          render={
            <Button
              size="icon-sm"
              variant="ghost"
              className="absolute top-1.5 right-1.5 size-7 border-0"
            />
          }
        >
          <X />
        </DialogClose>
      </DialogHeader>
      <DialogDescription render={<div />}>
        <DiagnosticBlock>{diagnostic}</DiagnosticBlock>
      </DialogDescription>
      {action && <p className="mt-3">{action}</p>}
    </DialogPopup>
  );
}
