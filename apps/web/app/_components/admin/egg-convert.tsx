"use client";
/** Nieuwe template uit een egg-bestand van Pterodactyl of Pelican: bestand kiezen of plakken, nakijken, dan pas opslaan. */
import { Egg } from "lucide-react";
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { Button } from "@/app/_components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/app/_components/ui/card";
import { Spinner } from "@/app/_components/ui/spinner";
import { errorText } from "@/app/_lib/errors";
import { useT } from "@/app/_lib/i18n";

const MAX = 1_000_000;

export function EggConvertCard({ onConverted }: { onConverted: (yaml: string) => void }) {
  const t = useT().eggConvert;
  const [text, setText] = useState("");
  const [tooBig, setTooBig] = useState(false);
  const conv = trpc.admin.templates.fromEgg.useMutation({ onSuccess: (r) => onConverted(r.yaml) });
  const run = (s: string) => {
    setTooBig(s.length > MAX);
    if (s.length <= MAX && s.trim()) conv.mutate({ text: s });
  };
  return (
    <Card data-testid="egg-convert-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Egg className="size-4" /> {t.title}
        </CardTitle>
        <CardDescription>{t.text}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <input
          type="file"
          accept=".json,.yaml,.yml"
          aria-label={t.file}
          className="block w-full text-sm"
          onChange={async (e) => {
            const input = e.currentTarget;
            const f = input.files?.[0];
            if (!f) return;
            if (f.size > 4 * MAX) return setTooBig(true);
            const s = await f.text();
            input.value = "";
            setText(s);
            run(s);
          }}
        />
        <textarea
          aria-label={t.paste}
          placeholder={t.paste}
          spellCheck={false}
          value={text}
          onChange={(e) => setText(e.target.value)}
          className="min-h-24 w-full rounded-md border border-input bg-transparent px-3 py-2 font-mono text-xs"
        />
        <Button variant="outline" size="sm" onClick={() => run(text)} disabled={!text.trim() || conv.isPending}>
          {conv.isPending && <Spinner />} {t.convert}
        </Button>
        {tooBig && <p className="text-sm text-destructive">{t.tooBig}</p>}
        {conv.error && <p className="text-sm text-destructive">{conv.error.message === "EGG_INVALID" ? t.invalid : errorText(conv.error)}</p>}
        {conv.data && (
          <div className="space-y-1 text-sm" data-testid="egg-result">
            <p className={conv.data.errors.length ? "text-destructive" : "text-success"}>{conv.data.errors.length ? t.errors : t.done}</p>
            <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
              {[...conv.data.errors, ...conv.data.notes].map((n, i) => (
                <li key={i} className="break-words">
                  {n}
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
