import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BrowserRouter } from "react-router-dom";
import NotificationsBell from "./NotificationsBell";
import * as api from "../lib/api";

const mockWallet = {
  publicKey: "GBTESTUSER11111111111111111111111111111111111111111111111",
  signMessage: vi.fn(async () => "sig_123"),
};

vi.mock("../hooks/wallet-context", () => ({
  useWallet: () => mockWallet,
}));

vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return {
    ...actual,
    authenticate: vi.fn(async () => "token_abc"),
    fetchNotifications: vi.fn(),
    markNotificationRead: vi.fn(),
    markAllNotificationsRead: vi.fn(),
  };
});

describe("NotificationsBell component (#66)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    mockWallet.publicKey = "GBTESTUSER11111111111111111111111111111111111111111111111";
  });

  afterEach(() => {
    cleanup();
  });

  it("renders nothing when wallet is disconnected", () => {
    mockWallet.publicKey = null as unknown as string;
    const { container } = render(
      <BrowserRouter>
        <NotificationsBell />
      </BrowserRouter>,
    );
    expect(container.firstChild).toBeNull();
  });

  it("renders bell and displays unread count badge when there are unread notifications", async () => {
    vi.mocked(api.fetchNotifications).mockResolvedValue({
      notifications: [
        {
          id: "notif-1",
          userId: "u1",
          jobId: "job-10",
          type: "FUNDED",
          title: "Escrow Funded",
          message: "Job escrow has been funded.",
          read: false,
          createdAt: "2026-10-16T12:00:00.000Z",
        },
      ],
      unreadCount: 1,
    });

    render(
      <BrowserRouter>
        <NotificationsBell />
      </BrowserRouter>,
    );

    await waitFor(() => {
      expect(screen.getByText("1")).toBeTruthy();
    });

    const bellBtn = screen.getByRole("button", { name: /Notifications/ });
    expect(bellBtn).toBeTruthy();
    expect(bellBtn.getAttribute("aria-label")).toContain("1 unread");
  });

  it("opens dropdown and displays notification details on click", async () => {
    vi.mocked(api.fetchNotifications).mockResolvedValue({
      notifications: [
        {
          id: "notif-1",
          userId: "u1",
          jobId: "job-10",
          type: "FUNDED",
          title: "Escrow Funded",
          message: "Job escrow has been funded.",
          read: false,
          createdAt: "2026-10-16T12:00:00.000Z",
        },
      ],
      unreadCount: 1,
    });

    render(
      <BrowserRouter>
        <NotificationsBell />
      </BrowserRouter>,
    );

    const bellBtn = await screen.findByRole("button", { name: /Notifications/ });
    fireEvent.click(bellBtn);

    expect(screen.getByText("Notifications")).toBeTruthy();
    expect(screen.getByText("Escrow Funded")).toBeTruthy();
    expect(screen.getByText("Job escrow has been funded.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "View Job →" })).toBeTruthy();
  });

  it("marks a notification as read when clicking read button", async () => {
    vi.mocked(api.fetchNotifications).mockResolvedValue({
      notifications: [
        {
          id: "notif-1",
          userId: "u1",
          jobId: "job-10",
          type: "RELEASED",
          title: "Milestone Released",
          message: "Milestone 1 released.",
          read: false,
          createdAt: "2026-10-16T12:00:00.000Z",
        },
      ],
      unreadCount: 1,
    });
    vi.mocked(api.markNotificationRead).mockResolvedValue({
      id: "notif-1",
      userId: "u1",
      jobId: "job-10",
      type: "RELEASED",
      title: "Milestone Released",
      message: "Milestone 1 released.",
      read: true,
      createdAt: "2026-10-16T12:00:00.000Z",
    });

    render(
      <BrowserRouter>
        <NotificationsBell />
      </BrowserRouter>,
    );

    const bellBtn = await screen.findByRole("button", { name: /Notifications/ });
    fireEvent.click(bellBtn);

    const readBtn = screen.getByRole("button", { name: "Mark as read" });
    fireEvent.click(readBtn);

    await waitFor(() => {
      expect(api.markNotificationRead).toHaveBeenCalledWith("token_abc", "notif-1");
      expect(screen.queryByText("1")).toBeNull();
    });
  });

  it("marks all notifications as read", async () => {
    vi.mocked(api.fetchNotifications).mockResolvedValue({
      notifications: [
        {
          id: "notif-1",
          userId: "u1",
          jobId: "job-10",
          type: "DISPUTED",
          title: "Dispute Opened",
          message: "Dispute opened.",
          read: false,
          createdAt: "2026-10-16T12:00:00.000Z",
        },
      ],
      unreadCount: 1,
    });
    vi.mocked(api.markAllNotificationsRead).mockResolvedValue();

    render(
      <BrowserRouter>
        <NotificationsBell />
      </BrowserRouter>,
    );

    const bellBtn = await screen.findByRole("button", { name: /Notifications/ });
    fireEvent.click(bellBtn);

    const markAllBtn = screen.getByRole("button", { name: "Mark all as read" });
    fireEvent.click(markAllBtn);

    await waitFor(() => {
      expect(api.markAllNotificationsRead).toHaveBeenCalledWith("token_abc");
      expect(screen.queryByText("Mark all as read")).toBeNull();
    });
  });

  it("does not present a stale token after auth storage is cleared", async () => {
    const address = mockWallet.publicKey;
    sessionStorage.setItem(api.authTokenStorageKey(address), "stale-token");
    api.clearAuthToken();

    vi.mocked(api.fetchNotifications).mockResolvedValue({
      notifications: [],
      unreadCount: 0,
    });

    render(
      <BrowserRouter>
        <NotificationsBell />
      </BrowserRouter>,
    );

    await waitFor(() => {
      expect(api.authenticate).toHaveBeenCalledWith(address, mockWallet.signMessage);
      expect(api.fetchNotifications).toHaveBeenCalledWith("token_abc");
    });
    expect(sessionStorage.getItem(api.authTokenStorageKey(address))).toBeNull();
  });
});

describe("NotificationsBell accessibility and error recovery (#556)", () => {
  const sample: api.NotificationApi = {
    id: "notif-1",
    userId: "u1",
    jobId: "job-10",
    type: "FUNDED",
    title: "Escrow Funded",
    message: "Job escrow has been funded.",
    read: false,
    createdAt: "2026-10-16T12:00:00.000Z",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    sessionStorage.clear();
    mockWallet.publicKey = "GBTESTUSER11111111111111111111111111111111111111111111111";
  });

  afterEach(() => {
    cleanup();
  });

  it("exposes ARIA dialog semantics and moves focus into the panel", async () => {
    vi.mocked(api.fetchNotifications).mockResolvedValue({
      notifications: [sample],
      unreadCount: 1,
    });

    render(
      <BrowserRouter>
        <NotificationsBell />
      </BrowserRouter>,
    );

    const bell = await screen.findByRole("button", { name: /Notifications/ });
    expect(bell.getAttribute("aria-expanded")).toBe("false");
    expect(bell.getAttribute("aria-haspopup")).toBe("dialog");

    fireEvent.click(bell);

    const panel = screen.getByRole("dialog", { name: "Notifications" });
    expect(bell.getAttribute("aria-expanded")).toBe("true");
    expect(bell.getAttribute("aria-controls")).toBe(panel.id);
    expect(document.activeElement).toBe(panel);
    expect(screen.getByRole("list", { name: "Notifications list" })).toBeTruthy();
  });

  it("closes on Escape and returns focus to the trigger", async () => {
    vi.mocked(api.fetchNotifications).mockResolvedValue({
      notifications: [sample],
      unreadCount: 1,
    });

    render(
      <BrowserRouter>
        <NotificationsBell />
      </BrowserRouter>,
    );

    const bell = await screen.findByRole("button", { name: /Notifications/ });
    fireEvent.click(bell);
    expect(screen.getByRole("dialog", { name: "Notifications" })).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Notifications" })).toBeNull();
    });
    expect(bell.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(bell);
  });

  it("keeps the existing outside-click dismissal", async () => {
    vi.mocked(api.fetchNotifications).mockResolvedValue({
      notifications: [sample],
      unreadCount: 1,
    });

    render(
      <BrowserRouter>
        <NotificationsBell />
      </BrowserRouter>,
    );

    const bell = await screen.findByRole("button", { name: /Notifications/ });
    fireEvent.click(bell);
    expect(screen.getByRole("dialog", { name: "Notifications" })).toBeTruthy();

    fireEvent.mouseDown(document.body);

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Notifications" })).toBeNull();
    });
  });

  it("cycles focus within the panel on Shift+Tab", async () => {
    vi.mocked(api.fetchNotifications).mockResolvedValue({
      notifications: [sample],
      unreadCount: 1,
    });

    render(
      <BrowserRouter>
        <NotificationsBell />
      </BrowserRouter>,
    );

    const bell = await screen.findByRole("button", { name: /Notifications/ });
    fireEvent.click(bell);
    const panel = screen.getByRole("dialog", { name: "Notifications" });
    expect(document.activeElement).toBe(panel);

    fireEvent.keyDown(panel, { key: "Tab", shiftKey: true });

    expect(document.activeElement).toBe(screen.getByRole("link", { name: "View Job →" }));
  });

  it("announces loading errors, offers Retry, and recovers in place", async () => {
    vi.mocked(api.fetchNotifications)
      .mockRejectedValueOnce(
        new api.ApiError({
          status: 500,
          code: "INTERNAL_SERVER_ERROR",
          message: "Could not load notifications (HTTP 500)",
        }),
      )
      .mockResolvedValueOnce({ notifications: [sample], unreadCount: 1 });

    render(
      <BrowserRouter>
        <NotificationsBell />
      </BrowserRouter>,
    );

    const bell = await screen.findByRole("button", { name: /Notifications/ });
    fireEvent.click(bell);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not load notifications (HTTP 500)");
    const live = screen.getByRole("status");
    expect(live.textContent).toContain("Error loading notifications");

    const retry = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retry);

    expect(await screen.findByText("Escrow Funded")).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    });
    expect(api.fetchNotifications).toHaveBeenCalledTimes(2);
  });

  it("shows the server's 401 message and still allows retry", async () => {
    vi.mocked(api.fetchNotifications).mockRejectedValue(
      new api.ApiError({
        status: 401,
        code: "UNAUTHORIZED",
        message: "Invalid or expired token",
      }),
    );

    render(
      <BrowserRouter>
        <NotificationsBell />
      </BrowserRouter>,
    );

    const bell = await screen.findByRole("button", { name: /Notifications/ });
    fireEvent.click(bell);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Invalid or expired token");
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("announces mark-read failures and keeps the unread state", async () => {
    vi.mocked(api.fetchNotifications).mockResolvedValue({
      notifications: [sample],
      unreadCount: 1,
    });
    vi.mocked(api.markNotificationRead).mockRejectedValue(
      new api.ApiError({
        status: 500,
        code: "INTERNAL_SERVER_ERROR",
        message: "Could not mark notification as read (HTTP 500)",
      }),
    );

    render(
      <BrowserRouter>
        <NotificationsBell />
      </BrowserRouter>,
    );

    const bell = await screen.findByRole("button", { name: /Notifications/ });
    fireEvent.click(bell);

    fireEvent.click(screen.getByRole("button", { name: "Mark as read" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not mark the notification as read");
    expect(alert.textContent).toContain("HTTP 500");
    const live = screen.getByRole("status");
    expect(live.textContent).toContain("Could not mark the notification as read");
    expect(bell.getAttribute("aria-label")).toContain("1 unread");
  });

  it("removes document listeners when unmounted", async () => {
    vi.mocked(api.fetchNotifications).mockResolvedValue({
      notifications: [sample],
      unreadCount: 1,
    });
    const removeSpy = vi.spyOn(document, "removeEventListener");

    const { unmount } = render(
      <BrowserRouter>
        <NotificationsBell />
      </BrowserRouter>,
    );

    const bell = await screen.findByRole("button", { name: /Notifications/ });
    fireEvent.click(bell);
    unmount();

    expect(removeSpy).toHaveBeenCalledWith("keydown", expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith("mousedown", expect.any(Function));
  });
});
