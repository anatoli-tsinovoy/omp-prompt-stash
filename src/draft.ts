import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { RichText, RichTextPart } from "@oh-my-pi/pi-wire";

type Mode = InstanceType<ExtensionAPI["pi"]["InteractiveMode"]>;
type Composer = Mode["composer"];
type Parts = readonly RichTextPart[];
type Slots<T> = (T | null)[];

export interface Draft {
  text: string;
  rich?: {
    parts: Parts;
    images?: Slots<Composer["pendingImages"][number]>;
    imageLinks?: Slots<string>;
    audios?: Slots<Composer["pendingAudios"][number]>;
    audioLinks?: Slots<string>;
  };
}

// OMP's interactive getEditorText() reads this.ctx.composer.text(). Intercept
// just that synchronous lookup, using the host's own class (not a second SDK).
function readEditor(pi: ExtensionAPI, ctx: ExtensionContext) {
  const proto = pi.pi?.InteractiveMode?.prototype;
  const descriptor =
    proto && Object.getOwnPropertyDescriptor(proto, "composer");
  const get = descriptor?.get;
  let composer: Composer | undefined;
  if (!get || !descriptor.configurable)
    return { text: ctx.ui.getEditorText(), composer };

  Object.defineProperty(proto, "composer", {
    ...descriptor,
    get(this: Mode) {
      return (composer = get.call(this));
    },
  });
  try {
    const text = ctx.ui.getEditorText();
    return { text, composer };
  } finally {
    Object.defineProperty(proto, "composer", descriptor);
  }
}

// Deleted attachments may still be in the composer's undo history. Only save
// referenced slots; setRichText remaps the 1-based indices on restore.
function captureRich(
  composer: Composer,
  parts: Parts,
): NonNullable<Draft["rich"]> {
  const rich: NonNullable<Draft["rich"]> = { parts };
  function visit(part: RichText): void {
    if (typeof part === "string") return;
    if (!("type" in part)) {
      part.forEach(visit);
      return;
    }
    if (part.type === "paste") visit(part.content);
    if (part.type === "image" || part.type === "video") {
      const i = part.n - 1;
      const { type, data, mimeType } = composer.pendingImages[i];
      (rich.images ??= [])[i] = { type, data, mimeType };
      (rich.imageLinks ??= [])[i] = composer.pendingImageLinks[i] ?? null;
    }
    if (part.type === "audio") {
      const i = part.n - 1;
      (rich.audios ??= [])[i] = composer.pendingAudios[i];
      (rich.audioLinks ??= [])[i] = composer.pendingAudioLinks[i] ?? null;
    }
  }
  parts.forEach(visit);
  // JSON represents holes as null. Match that representation for deduplication.
  for (const slots of [
    rich.images,
    rich.imageLinks,
    rich.audios,
    rich.audioLinks,
  ]) {
    if (slots) for (let i = 0; i < slots.length; i++) slots[i] ??= null;
  }
  return rich;
}

export function captureDraft(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
): Draft | undefined {
  const { text, composer } = readEditor(pi, ctx);
  if (!composer?.richText) {
    if (text && ctx.ui.composer) {
      ctx.ui.notify(
        "Cannot access the rich draft. Editor left unchanged.",
        "warning",
      );
      return;
    }
    return { text };
  }
  if (composer.waitingForAttachments()) {
    ctx.ui.notify(
      "Wait for attachments to finish loading before stashing.",
      "warning",
    );
    return;
  }
  const parts = composer.richText();
  return parts.some((part) => typeof part !== "string")
    ? { text, rich: captureRich(composer, parts) }
    : { text };
}

export function clearDraft(pi: ExtensionAPI, ctx: ExtensionContext): void {
  const { composer } = readEditor(pi, ctx);
  if (composer) composer.clearDraft({ recall: false });
  else ctx.ui.setEditorText("");
}

function slots<T>(values?: Slots<T>) {
  return values?.map((value) => value ?? undefined);
}

export function restoreDraft(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  draft: Draft,
): void {
  const { rich } = draft;
  if (!rich) {
    ctx.ui.setEditorText(draft.text);
    return;
  }
  const { composer } = readEditor(pi, ctx);
  if (!composer?.setRichText) {
    ctx.ui.notify("Cannot restore rich drafts in this editor.", "warning");
    return;
  }
  const images = slots(rich.images) ?? [];
  const links = slots(rich.imageLinks);
  if (rich.audios) {
    composer.clearDraft({ recall: false });
    composer.insertRichText(
      rich.parts,
      images,
      links,
      slots(rich.audios),
      slots(rich.audioLinks),
    );
  } else {
    composer.setRichText(rich.parts, images, links);
  }
}
