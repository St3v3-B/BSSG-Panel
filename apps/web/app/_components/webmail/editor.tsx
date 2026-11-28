"use client";
/** Rich-text-editor (TipTap) met opmaakbalk, Word-plakwerk opschonen en inline afbeeldingen (data-URL). */
import Image from "@tiptap/extension-image";
import { Placeholder } from "@tiptap/extensions";
import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Bold, Code, Italic, Link2, List, ListOrdered, Quote, Redo2, RemoveFormatting, Strikethrough, Underline, Undo2, ImagePlus } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useT } from "@/app/_lib/i18n";
import { cn } from "@/lib/utils";
import { cleanPastedHtml } from "./compose-utils";

const MAX_INLINE = 5 * 1024 * 1024;

function readAsDataUrl(f: File): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(f);
  });
}

export function useMailEditor({ initial, placeholder, onChange, onFiles, autofocus, testId = "webmail-editor", contentClass = "text-[14px] leading-relaxed" }: { initial: string; placeholder: string; onChange: (html: string) => void; onFiles: (files: File[]) => void; autofocus?: boolean; testId?: string; contentClass?: string }) {
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onFilesRef = useRef(onFiles);
  onFilesRef.current = onFiles;
  const insertImages = (ed: Editor | null, files: File[]) => {
    const imgs = files.filter((f) => f.type.startsWith("image/") && f.size <= MAX_INLINE);
    const rest = files.filter((f) => !imgs.includes(f));
    if (rest.length) onFilesRef.current(rest);
    for (const f of imgs) void readAsDataUrl(f).then((src) => ed?.chain().focus().setImage({ src, alt: f.name }).run());
    return files.length > 0;
  };
  const editor = useEditor({
    immediatelyRender: false,
    autofocus: autofocus ? "start" : false,
    extensions: [
      StarterKit.configure({ heading: { levels: [1, 2] }, link: { openOnClick: false, autolink: true, defaultProtocol: "https", HTMLAttributes: { rel: "noopener noreferrer", target: "_blank" } } }),
      Image.configure({ inline: true, allowBase64: true }),
      Placeholder.configure({ placeholder }),
    ],
    content: initial,
    editorProps: {
      attributes: { class: `wm-editor-content ${contentClass}`, "aria-label": placeholder, "aria-multiline": "true", role: "textbox", "data-testid": testId },
      transformPastedHTML: cleanPastedHtml,
      handlePaste: (_view, event) => {
        const files = [...(event.clipboardData?.files ?? [])];
        if (!files.length) return false;
        event.preventDefault();
        return insertImages(editorRef.current, files);
      },
      handleDrop: (_view, event, _slice, moved) => {
        if (moved) return false;
        const files = [...((event as DragEvent).dataTransfer?.files ?? [])];
        if (!files.length) return false;
        event.preventDefault();
        return insertImages(editorRef.current, files);
      },
    },
    onUpdate: ({ editor: e }) => onChangeRef.current(e.isEmpty ? "" : e.getHTML()),
  });
  const editorRef = useRef<Editor | null>(null);
  editorRef.current = editor;
  return { editor, insertImages: (files: File[]) => insertImages(editor, files) };
}

export function EditorArea({ editor, className }: { editor: Editor | null; className?: string }) {
  return <EditorContent editor={editor} className={cn("wm-editor", className)} />;
}

export function Toolbar({ editor, onPickImage, className }: { editor: Editor | null; onPickImage: () => void; className?: string }) {
  const t = useT().webmail.compose;
  const [linkOpen, setLinkOpen] = useState(false);
  const [url, setUrl] = useState("");
  const live = useEditorState({
    editor,
    selector: ({ editor: e }) =>
      e
        ? {
            bold: e.isActive("bold"),
            italic: e.isActive("italic"),
            underline: e.isActive("underline"),
            strike: e.isActive("strike"),
            bullet: e.isActive("bulletList"),
            ordered: e.isActive("orderedList"),
            quote: e.isActive("blockquote"),
            code: e.isActive("code"),
            link: e.isActive("link"),
            canUndo: e.can().undo(),
            canRedo: e.can().redo(),
          }
        : null,
  });
  const st = live ?? (editor ? { bold: false, italic: false, underline: false, strike: false, bullet: false, ordered: false, quote: false, code: false, link: false, canUndo: false, canRedo: false } : null);
  useEffect(() => {
    if (linkOpen && editor) setUrl((editor.getAttributes("link").href as string | undefined) ?? "");
  }, [linkOpen, editor]);
  if (!editor || !st) return <div className={cn("h-10", className)} />;
  const c = () => editor.chain().focus();
  const applyLink = () => {
    const v = url.trim();
    if (!v) c().extendMarkRange("link").unsetLink().run();
    else c().extendMarkRange("link").setLink({ href: /^(https?:|mailto:)/i.test(v) ? v : `https://${v}` }).run();
    setLinkOpen(false);
  };
  return (
    <div className={cn("relative", className)}>
      <div role="toolbar" aria-label={t.formatting} className="scrollbar-none flex items-center gap-0.5 overflow-x-auto">
        <TB label={t.undo} onClick={() => c().undo().run()} disabled={!st.canUndo}>
          <Undo2 />
        </TB>
        <TB label={t.redo} onClick={() => c().redo().run()} disabled={!st.canRedo}>
          <Redo2 />
        </TB>
        <Sep />
        <TB label={`${t.bold} (Ctrl+B)`} active={st.bold} onClick={() => c().toggleBold().run()}>
          <Bold />
        </TB>
        <TB label={`${t.italic} (Ctrl+I)`} active={st.italic} onClick={() => c().toggleItalic().run()}>
          <Italic />
        </TB>
        <TB label={`${t.underline} (Ctrl+U)`} active={st.underline} onClick={() => c().toggleUnderline().run()}>
          <Underline />
        </TB>
        <TB label={t.strike} active={st.strike} onClick={() => c().toggleStrike().run()}>
          <Strikethrough />
        </TB>
        <Sep />
        <TB label={t.bulletList} active={st.bullet} onClick={() => c().toggleBulletList().run()}>
          <List />
        </TB>
        <TB label={t.orderedList} active={st.ordered} onClick={() => c().toggleOrderedList().run()}>
          <ListOrdered />
        </TB>
        <TB label={t.quote} active={st.quote} onClick={() => c().toggleBlockquote().run()}>
          <Quote />
        </TB>
        <TB label={t.code} active={st.code} onClick={() => c().toggleCode().run()}>
          <Code />
        </TB>
        <Sep />
        <TB label={t.insertLink} active={st.link || linkOpen} onClick={() => setLinkOpen((o) => !o)}>
          <Link2 />
        </TB>
        <TB label={t.insertImage} onClick={onPickImage}>
          <ImagePlus />
        </TB>
        <TB label={t.clearFormat} onClick={() => c().unsetAllMarks().clearNodes().run()}>
          <RemoveFormatting />
        </TB>
      </div>
      {linkOpen && (
        <form
          className="absolute bottom-full left-0 z-10 mb-2 flex w-[min(22rem,calc(100vw-2rem))] animate-fade items-center gap-1.5 rounded-xl border border-border bg-popover p-1.5 shadow-pop"
          onSubmit={(e) => {
            e.preventDefault();
            applyLink();
          }}
        >
          <input
            autoFocus
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && (e.stopPropagation(), setLinkOpen(false))}
            placeholder="https://"
            aria-label={t.linkUrl}
            className="h-8 min-w-0 flex-1 rounded-lg bg-muted/60 px-2.5 text-sm outline-none focus:ring-2 focus:ring-ring/30"
          />
          {st.link && (
            <button type="button" onClick={() => (c().extendMarkRange("link").unsetLink().run(), setLinkOpen(false))} className="h-8 rounded-lg px-2 text-xs text-muted-foreground hover:bg-accent">
              {t.linkRemove}
            </button>
          )}
          <button type="submit" className="h-8 rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground">
            {t.linkApply}
          </button>
        </form>
      )}
    </div>
  );
}

function TB({ label, onClick, active, disabled, children }: { label: string; onClick: () => void; active?: boolean; disabled?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      aria-pressed={active}
      className={cn("grid size-8 shrink-0 place-items-center rounded-md transition-colors disabled:opacity-30 [&_svg]:size-4", active ? "bg-primary/15 text-primary" : "text-muted-foreground hover:bg-accent hover:text-foreground")}
    >
      {children}
    </button>
  );
}
const Sep = () => <span aria-hidden className="mx-1 h-4 w-px shrink-0 bg-border" />;
