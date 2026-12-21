// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExpandableText } from "./expandable-text";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function dimensions(height: () => number) {
  // jsdom has no layout. Supply the browser's measured heights.
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(height);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(60);
}

describe("expandable text", () => {
  it("offers long text, expands the full passage, and collapses again", () => {
    dimensions(() => 180);
    const text = "Context that needs several lines. ".repeat(30);
    const action = vi.fn();
    const shortcut = vi.fn();
    render(<div onClick={action} onKeyDown={shortcut}><ExpandableText text={text} testId="text" /></div>);
    const paragraph = screen.getByTestId("text");
    const button = screen.getByRole("button", { name: "Read more" });
    expect(paragraph.classList.contains("line-clamp-3")).toBe(true);
    expect(button.getAttribute("aria-controls")).toBe(paragraph.id);
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.keyDown(button, { key: "e" });
    fireEvent.keyDown(button, { key: "Enter" });
    fireEvent.click(button);
    expect(action).not.toHaveBeenCalled();
    expect(shortcut).not.toHaveBeenCalled();
    expect(paragraph.classList.contains("line-clamp-3")).toBe(false);
    expect(paragraph.textContent).toBe(text);
    expect(screen.getByRole("button", { name: "Show less" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(button);
    expect(paragraph.classList.contains("line-clamp-3")).toBe(true);
    expect(button.textContent).toBe("Read more");
  });

  it("hides the button for text that fits, regardless of character count", () => {
    dimensions(() => 60);
    render(<ExpandableText text={"Fits in a wide container. ".repeat(30)} />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("checks again when the window or text container resizes", () => {
    let height = 60;
    dimensions(() => height);
    let resized: ResizeObserverCallback = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { resized = callback; }
      observe() {}
      disconnect = disconnect;
    });
    const view = render(<ExpandableText text="Context" />);
    expect(screen.queryByRole("button")).toBeNull();
    height = 120;
    fireEvent(window, new Event("resize"));
    expect(screen.getByRole("button", { name: "Read more" })).toBeTruthy();
    height = 60;
    // Deliver the observer notification inside React's event boundary.
    window.addEventListener("test-resize", () => resized([], {} as ResizeObserver), { once: true });
    fireEvent(window, new Event("test-resize"));
    expect(screen.queryByRole("button")).toBeNull();
    view.unmount();
    expect(disconnect).toHaveBeenCalled();
  });
});
