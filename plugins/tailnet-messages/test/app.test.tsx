// @vitest-environment jsdom
import { cleanup, fireEvent } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, expect, it, vi } from "vitest";
import type { RouteRow } from "../server.ts";

const app = await loadPluginApp(() => import("../app.tsx"));
afterEach(cleanup);

function render() {
  const routes = new Map<string | null, RouteRow>([
    ["sample", { sender: "sample", threadId: "thr_a", title: "Old thread" }],
  ]);
  const setRoute = vi.fn(({ sender, threadId }: { sender: string | null; threadId: string }) => {
    const row = { sender, threadId, title: "New thread" };
    routes.set(sender, row);
    return row;
  });
  const slot = renderSlot(app.settingsSections[0]!, {}, {
    rpc: {
      listRoutes: () => [...routes.values()],
      findThreads: () => [{ id: "thr_b", title: "New thread" }],
      setRoute,
      removeRoute: ({ sender }: { sender: string | null }) => (routes.delete(sender), null),
    } as never,
  });
  const pick = async (label: string) => {
    fireEvent.change(await slot.findByLabelText(`Thread: ${label}`), { target: { value: "new" } });
    fireEvent.click(await slot.findByRole("button", { name: "New thread" }));
    await vi.waitFor(() => expect(slot.queryByLabelText(`Thread: ${label}`)).toBeNull());
  };
  return { slot, setRoute, pick };
}

it("changes the thread of a sender", async () => {
  const { slot, setRoute, pick } = render();
  fireEvent.click(await slot.findByLabelText("Change thread: sample"));
  await pick("sample");
  expect(slot.queryByText("Old thread")).toBeNull();
  expect(setRoute.mock.calls[0]![0]).toEqual({ sender: "sample", threadId: "thr_b" });
});

it("sets the default thread", async () => {
  const { slot, setRoute, pick } = render();
  fireEvent.click(await slot.findByLabelText("Change thread: Default thread"));
  await pick("Default thread");
  expect(setRoute.mock.calls[0]![0]).toEqual({ sender: null, threadId: "thr_b" });
});

it("adds and removes a sender", async () => {
  const { slot, setRoute, pick } = render();
  fireEvent.change(await slot.findByLabelText("Sender name"), { target: { value: "script" } });
  fireEvent.click(slot.getByText("Add sender"));
  await pick("script");
  expect(setRoute.mock.calls[0]![0]).toEqual({ sender: "script", threadId: "thr_b" });
  fireEvent.click(await slot.findByLabelText("Remove: script"));
  await vi.waitFor(() => expect(slot.queryByText("script")).toBeNull());
});

it("closes the thread picker of a removed sender", async () => {
  const { slot } = render();
  fireEvent.click(await slot.findByLabelText("Change thread: sample"));
  fireEvent.click(await slot.findByLabelText("Remove: sample"));
  await vi.waitFor(() => expect(slot.queryByText("sample")).toBeNull());
  expect(slot.queryByLabelText("Thread: sample")).toBeNull();
});
