"use client";
import { FolderInput } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/app/_components/ui/dropdown-menu";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { folderIcon } from "./sidebar";
import { useMail, useFolderLabel } from "./store";

/** Knop "Verplaatsen naar…" met alle mappen behalve de huidige (en virtuele mappen). */
export function MoveMenu({ onMove, className, label }: { onMove: (to: string) => void; className?: string; label?: string }) {
  const t = useT().webmail;
  const { folders, folder } = useMail();
  const name = useFolderLabel();
  const targets = folders.filter((f) => f.name !== folder && f.role !== "flagged" && f.role !== "all" && f.role !== "drafts");
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t.actions.move}
          title={t.actions.move}
          className={cn("inline-flex h-9 items-center gap-2 rounded-lg px-2 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground data-[state=open]:bg-accent", label ? "px-3" : "w-9 justify-center", className)}
          data-testid="webmail-move"
        >
          <FolderInput className="size-[18px]" />
          {label && <span className="hidden lg:inline">{label}</span>}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-80 overflow-y-auto">
        <DropdownMenuLabel className="text-xs font-semibold text-muted-foreground">{t.actions.move}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {targets.map((f) => {
          const Icon = folderIcon(f);
          return (
            <DropdownMenuItem key={f.name} onSelect={() => onMove(f.name)} data-testid={`webmail-move-${f.role ?? f.name}`}>
              <Icon />
              {name(f)}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
