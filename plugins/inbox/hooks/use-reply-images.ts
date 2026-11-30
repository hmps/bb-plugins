// Images pasted or dropped into a reply box. Each one uploads at once to the
// source thread's project attachments, as in the bb composer, so Send only
// passes paths. The page shows a local preview while it uploads.
import { useCallback, useEffect, useRef, useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import type { AnswerImage, Item } from "../contract";
import { errorText } from "../lib/inbox";

/** LIMITS.images in contract.ts, inlined so zod stays out of the bundle. */
export const MAX_REPLY_IMAGES = 10;

export interface ReplyImage {
  id: string;
  name: string;
  /** An object URL of the local file, for the thumbnail. */
  previewUrl: string;
  /** Null while the upload runs. */
  uploaded: AnswerImage | null;
}

/** The image files in a paste or a drop. */
export function imageFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = Array.from(data.files ?? []);
  const fromItems = files.length
    ? files
    : Array.from(data.items ?? [])
        .filter((entry) => entry.kind === "file")
        .map((entry) => entry.getAsFile())
        .filter((file): file is File => file !== null);
  return fromItems.filter((file) => file.type.startsWith("image/"));
}

let nextId = 0;

export function useReplyImages(item: Pick<Item, "projectId" | "threadId">) {
  const sdk = useSdk();
  const [images, setImages] = useState<ReplyImage[]>([]);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(images);
  live.current = images;

  // Release the previews when the box goes away.
  useEffect(
    () => () => {
      for (const image of live.current) URL.revokeObjectURL(image.previewUrl);
    },
    [],
  );

  const add = useCallback(
    (files: File[]) => {
      const room = MAX_REPLY_IMAGES - live.current.length;
      if (files.length > room) {
        setError(`A reply takes at most ${MAX_REPLY_IMAGES} images.`);
      } else {
        setError(null);
      }
      for (const file of files.slice(0, Math.max(0, room))) {
        const id = `img_${++nextId}`;
        const name = file.name || "image.png";
        const entry: ReplyImage = { id, name, previewUrl: URL.createObjectURL(file), uploaded: null };
        live.current = [...live.current, entry];
        setImages((current) => [...current, entry]);
        void (async () => {
          try {
            const projectId =
              item.projectId ?? (await sdk.threads.get({ threadId: item.threadId })).projectId;
            if (!projectId) throw new Error("the thread has no project");
            const result = await sdk.projects.attachments.upload({
              projectId,
              clientFile: file,
              filename: name,
              mimeType: file.type || undefined,
            });
            setImages((current) =>
              current.map((image) =>
                image.id === id ? { ...image, uploaded: { path: result.path, name: result.name || name } } : image,
              ),
            );
          } catch (caught) {
            URL.revokeObjectURL(entry.previewUrl);
            setImages((current) => current.filter((image) => image.id !== id));
            setError(`Could not upload ${name}: ${errorText(caught)}`);
          }
        })();
      }
    },
    [item.projectId, item.threadId, sdk],
  );

  const remove = useCallback((id: string) => {
    setImages((current) => {
      const gone = current.find((image) => image.id === id);
      if (gone) URL.revokeObjectURL(gone.previewUrl);
      return current.filter((image) => image.id !== id);
    });
  }, []);

  const uploading = images.some((image) => image.uploaded === null);
  const uploaded = images.flatMap((image) => (image.uploaded ? [image.uploaded] : []));
  return { images, uploaded, uploading, error, add, remove };
}
