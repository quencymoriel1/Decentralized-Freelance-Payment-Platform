import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useWallet } from "../hooks/wallet-context";
import {
  authenticate,
  fetchNotifications,
  getCachedAuthToken,
  markAllNotificationsRead,
  markNotificationRead,
  type NotificationApi,
} from "../lib/api";

const visuallyHidden: React.CSSProperties = {
  position: "absolute",
  width: "1px",
  height: "1px",
  padding: 0,
  margin: "-1px",
  overflow: "hidden",
  clip: "rect(0, 0, 0, 0)",
  whiteSpace: "nowrap",
  border: 0,
};

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])';

export default function NotificationsBell() {
  const { publicKey, signMessage } = useWallet();
  const [notifications, setNotifications] = useState<NotificationApi[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [isOpen, setIsOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const loadSeqRef = useRef(0);
  const panelId = useId();
  const headingId = useId();

  const closeAndReturnFocus = useCallback(() => {
    setIsOpen(false);
    // Restore keyboard focus to the trigger that opened the panel.
    triggerRef.current?.focus();
  }, []);

  const getValidToken = useCallback(async (): Promise<string | null> => {
    if (!publicKey) return null;
    // Shared cache with lib/api: clearing auth tokens (logout/account switch)
    // immediately invalidates what the notification poller may present.
    let token = getCachedAuthToken(publicKey);
    if (!token) {
      try {
        token = await authenticate(publicKey, signMessage);
      } catch (err) {
        console.warn("Notification auth failed:", err);
        return null;
      }
    }
    return token;
  }, [publicKey, signMessage]);

  const loadNotifications = useCallback(async () => {
    if (!publicKey) return;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const token = await getValidToken();
      if (seq !== loadSeqRef.current) return;
      if (!token) {
        setLoading(false);
        return;
      }
      const data = await fetchNotifications(token);
      if (seq !== loadSeqRef.current) return;
      setNotifications(data.notifications);
      setUnreadCount(data.unreadCount);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [publicKey, getValidToken]);

  useEffect(() => {
    // Account switch/disconnect must not leave the previous account's data or
    // error visible while the new token is being established, and any in-flight
    // response from the previous account must be ignored.
    loadSeqRef.current += 1;
    setNotifications([]);
    setUnreadCount(0);
    setError(null);
    setActionError(null);
    setLoading(false);
    if (publicKey) {
      void loadNotifications();
      // Poll every 15 seconds while connected
      const interval = setInterval(() => {
        void loadNotifications();
      }, 15000);
      return () => {
        clearInterval(interval);
        loadSeqRef.current += 1;
      };
    } else {
      setIsOpen(false);
    }
  }, [publicKey, loadNotifications]);

  // Move focus into the panel when it opens, and handle Escape + Tab order.
  useEffect(() => {
    if (!isOpen) return;

    panelRef.current?.focus();

    function handleDocumentKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeAndReturnFocus();
      }
    }

    document.addEventListener("keydown", handleDocumentKeyDown);
    return () => document.removeEventListener("keydown", handleDocumentKeyDown);
  }, [isOpen, closeAndReturnFocus]);

  // Close dropdown on outside click (and release the document listener).
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    }
    if (isOpen) {
      document.addEventListener("mousedown", handleClickOutside);
      return () => document.removeEventListener("mousedown", handleClickOutside);
    }
  }, [isOpen]);

  function handlePanelKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Tab") return;
    const panel = panelRef.current;
    if (!panel) return;
    const focusables = Array.from(
      panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
    ).filter((el) => el.tabIndex !== -1);
    if (focusables.length === 0) {
      e.preventDefault();
      panel.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (e.shiftKey) {
      if (active === first || active === panel) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last) {
      e.preventDefault();
      first.focus();
    }
  }

  const handleMarkAsRead = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setActionError(null);
    const token = await getValidToken();
    if (!token) {
      setActionError("Reconnect your wallet to update notifications.");
      return;
    }
    try {
      await markNotificationRead(token, id);
      setNotifications((prev) =>
        prev.map((n) => (n.id === id ? { ...n, read: true } : n)),
      );
      setUnreadCount((prev) => Math.max(0, prev - 1));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setActionError(`Could not mark the notification as read: ${message}`);
    }
  };

  const handleMarkAllRead = async () => {
    setActionError(null);
    const token = await getValidToken();
    if (!token) {
      setActionError("Reconnect your wallet to update notifications.");
      return;
    }
    try {
      await markAllNotificationsRead(token);
      setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
      setUnreadCount(0);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setActionError(`Could not mark all notifications as read: ${message}`);
    }
  };

  if (!publicKey) return null;

  const liveMessage = actionError
    ? actionError
    : error
      ? `Error loading notifications: ${error}`
      : loading
        ? "Loading notifications"
        : unreadCount > 0
          ? `${unreadCount} unread notification${unreadCount === 1 ? "" : "s"}`
          : "No unread notifications";

  return (
    <div
      className="notifications-bell-container"
      ref={containerRef}
      style={{ position: "relative" }}
    >
      <button
        type="button"
        ref={triggerRef}
        className="notifications-bell-btn"
        aria-label={`Notifications${unreadCount > 0 ? ` (${unreadCount} unread)` : ""}`}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={panelId}
        onClick={() => setIsOpen((prev) => !prev)}
        style={{
          background: "none",
          border: "1px solid #ccc",
          borderRadius: "4px",
          padding: "4px 8px",
          cursor: "pointer",
          position: "relative",
          marginRight: "8px",
        }}
      >
        🔔
        {unreadCount > 0 && (
          <span
            className="notifications-badge"
            aria-hidden="true"
            style={{
              position: "absolute",
              top: "-6px",
              right: "-6px",
              background: "#e53e3e",
              color: "#fff",
              borderRadius: "50%",
              padding: "2px 6px",
              fontSize: "11px",
              fontWeight: "bold",
            }}
          >
            {unreadCount}
          </span>
        )}
      </button>

      <div role="status" aria-live="polite" aria-atomic="true" style={visuallyHidden}>
        {liveMessage}
      </div>

      {isOpen && (
        <div
          id={panelId}
          role="dialog"
          aria-modal="false"
          aria-labelledby={headingId}
          tabIndex={-1}
          ref={panelRef}
          className="notifications-dropdown"
          onKeyDown={handlePanelKeyDown}
          style={{
            position: "absolute",
            right: 0,
            top: "calc(100% + 8px)",
            width: "320px",
            maxHeight: "420px",
            overflowY: "auto",
            backgroundColor: "#fff",
            color: "#1a202c",
            border: "1px solid #e2e8f0",
            borderRadius: "8px",
            boxShadow: "0 4px 12px rgba(0,0,0,0.15)",
            zIndex: 1000,
            padding: "12px",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              borderBottom: "1px solid #e2e8f0",
              paddingBottom: "8px",
              marginBottom: "8px",
            }}
          >
            <strong id={headingId} style={{ fontSize: "14px" }}>
              Notifications
            </strong>
            {unreadCount > 0 && (
              <button
                type="button"
                onClick={() => void handleMarkAllRead()}
                style={{
                  background: "none",
                  border: "none",
                  color: "#3182ce",
                  fontSize: "12px",
                  cursor: "pointer",
                  padding: 0,
                }}
              >
                Mark all as read
              </button>
            )}
          </div>

          {loading && notifications.length === 0 && (
            <p style={{ margin: "16px 0", textAlign: "center", color: "#718096" }}>
              Loading notifications…
            </p>
          )}

          {error && (
            <div
              role="alert"
              style={{
                margin: "8px 0",
                color: "#c53030",
                fontSize: "12px",
                display: "flex",
                gap: "8px",
                alignItems: "center",
                flexWrap: "wrap",
              }}
            >
              <span>{error}</span>
              <button
                type="button"
                onClick={() => void loadNotifications()}
                disabled={loading}
                aria-busy={loading}
                style={{
                  background: "none",
                  border: "1px solid #c53030",
                  borderRadius: "4px",
                  color: "#c53030",
                  fontSize: "11px",
                  cursor: "pointer",
                  padding: "2px 6px",
                }}
              >
                Retry
              </button>
            </div>
          )}

          {actionError && (
            <p role="alert" style={{ margin: "8px 0", color: "#c53030", fontSize: "12px" }}>
              {actionError}
            </p>
          )}

          {!loading && !error && notifications.length === 0 && (
            <p style={{ margin: "16px 0", textAlign: "center", color: "#718096", fontSize: "13px" }}>
              No notifications yet.
            </p>
          )}

          <ul
            aria-label="Notifications list"
            style={{ listStyle: "none", margin: 0, padding: 0 }}
          >
            {notifications.map((n) => (
              <li
                key={n.id}
                style={{
                  padding: "8px",
                  borderRadius: "6px",
                  marginBottom: "6px",
                  backgroundColor: n.read ? "#f7fafc" : "#ebf8ff",
                  borderLeft: n.read ? "3px solid #cbd5e0" : "3px solid #3182ce",
                  fontSize: "13px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
                  <span style={{ fontWeight: n.read ? "normal" : "bold", color: "#2d3748" }}>
                    {n.title}
                    {!n.read && <span style={visuallyHidden}> (unread)</span>}
                  </span>
                  {!n.read && (
                    <button
                      type="button"
                      aria-label="Mark as read"
                      title={`Mark "${n.title}" as read`}
                      onClick={(e) => void handleMarkAsRead(n.id, e)}
                      style={{
                        background: "none",
                        border: "none",
                        color: "#3182ce",
                        fontSize: "11px",
                        cursor: "pointer",
                        padding: 0,
                      }}
                    >
                      ✓ Read
                    </button>
                  )}
                </div>
                <p style={{ margin: "4px 0", color: "#4a5568", fontSize: "12px" }}>{n.message}</p>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <small style={{ color: "#a0aec0", fontSize: "10px" }}>
                    {new Date(n.createdAt).toLocaleDateString()}{" "}
                    {new Date(n.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                  </small>
                  {n.jobId && (
                    <Link
                      to={`/jobs/${n.jobId}`}
                      onClick={() => setIsOpen(false)}
                      style={{ color: "#3182ce", fontSize: "11px", textDecoration: "none" }}
                    >
                      View Job →
                    </Link>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
