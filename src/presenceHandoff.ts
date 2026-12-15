// Brings the companion forward once for each proposal that needs a live check,
// so the approver learns where "on your computer" is without hunting for the app.
// Focus theft is limited to one attempt per proposal id, and the notification
// summary uses only the fields the in-app list already shows.

export interface HandoffWindow {
  isMinimized(): boolean;
  isFocused(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
  flashFrame(flag: boolean): void;
  once(event: "focus", listener: () => void): void;
}

export interface HandoffNotification {
  show(): void;
  on?(event: "click", listener: () => void): void;
}

export type NotificationFactory = (init: { title: string; body: string }) => HandoffNotification;

export function presenceHandoff(win: HandoffWindow, notification: NotificationFactory, platform: string) {
  const alerted = new Set<string>();
  // The click handler is dropped with the object, so the latest notification stays referenced.
  let current: HandoffNotification | undefined;
  const forward = () => {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  return (proposal: { id: string; summary: string; requirePresence?: boolean }) => {
    if (!proposal.requirePresence || alerted.has(proposal.id)) return;
    alerted.add(proposal.id);
    forward();
    if (!win.isFocused() && platform === "win32") {
      win.flashFrame(true);
      win.once("focus", () => win.flashFrame(false));
    }
    current = notification({ title: "PulseGate", body: "A live check is needed for " + proposal.summary });
    // Clicking the toast is the natural way back when the focus request was refused.
    current.on?.("click", forward);
    current.show();
  };
}
