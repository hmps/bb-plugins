import { useId, useLayoutEffect, useRef, useState } from "react";
import { cn } from "../lib/utils";

/** Measure the collapsed text so every hidden passage can be opened. */
export function ExpandableText({
  text,
  className,
  clampClassName = "line-clamp-3",
  as: Tag = "p",
  testId,
}: {
  text: string;
  className?: string;
  clampClassName?: string;
  as?: "p" | "blockquote" | "span";
  testId?: string;
}) {
  const id = useId();
  const ref = useRef<HTMLParagraphElement & HTMLQuoteElement & HTMLSpanElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);

  useLayoutEffect(() => {
    setExpanded(false);
  }, [text]);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      // Measure with the clamp even while expanded; restore before paint.
      element.classList.add(clampClassName);
      setOverflows(element.scrollHeight > element.clientHeight);
      if (expanded) element.classList.remove(clampClassName);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [text, expanded, clampClassName]);

  return (
    <>
      <Tag
        ref={ref}
        id={id}
        className={cn(className, !expanded && clampClassName)}
        data-testid={testId}
      >
        {text}
      </Tag>
      {(overflows || expanded) && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={id}
          className="mt-1 block rounded text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={(event) => {
            event.stopPropagation();
            setExpanded((value) => !value);
          }}
          onKeyDown={(event) => event.stopPropagation()}
          onKeyUp={(event) => event.stopPropagation()}
        >
          {expanded ? "Show less" : "Read more"}
        </button>
      )}
    </>
  );
}
