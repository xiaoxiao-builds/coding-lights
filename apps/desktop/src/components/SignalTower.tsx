import { t } from "../language.ts";
import { useCallback, useRef } from "react";
import type { KeyboardEvent, MouseEvent, PointerEvent } from "react";
import type { SignalColor } from "../generated/protocol";
import { compactBadgeCount } from "../agent-group-visibility";
import type { CollapsedSignalSummary } from "../desktop-projection";
import { PowerIcon } from "./DashboardPanel";

export const SIGNAL_COLORS: SignalColor[] = ["red", "yellow", "green"];
export const SIGNAL_DRAG_THRESHOLD_PX = 6;

export function SignalTower({
  activeColors,
  redBlinkActive,
  completionPulse,
  collapsedSummary,
  railRecoveredBlue,
  compactAgents,
  compactStatusTitle,
  compactAttentionCount,
  compact,
  panelExpanded,
  onTogglePanel,
  onExitApp,
  onStartDrag,
}: {
  activeColors: ReadonlySet<SignalColor>;
  redBlinkActive: boolean;
  completionPulse: boolean;
  collapsedSummary: CollapsedSignalSummary;
  railRecoveredBlue?: boolean;
  compactAgents: string;
  compactStatusTitle: string;
  compactAttentionCount: number;
  compact: boolean;
  panelExpanded: boolean;
  onTogglePanel: () => void;
  onExitApp: () => void;
  onStartDrag?: (event: PointerEvent<HTMLElement>) => void;
}) {
  const pointerGestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
  } | null>(null);

  const draggable = Boolean(onStartDrag);
  const panelActionText = panelExpanded ? t("收起右侧面板", "Close panel") : t("展开右侧面板", "Open panel");
  const signalHint = draggable
    ? t(`点击${panelActionText}，拖动移动 Coding Lights`, `${panelActionText} · Drag to move Coding Lights`)
    : t(`点击${panelActionText}`, panelActionText);

  const handleSignalPointerCancel = useCallback((event: PointerEvent<HTMLElement>) => {
    if (pointerGestureRef.current?.pointerId === event.pointerId) {
      pointerGestureRef.current = null;
    }
  }, []);

  const handleSignalMouseDown = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    if (event.button === 0) {
      event.preventDefault();
    }
  }, []);

  const handleSignalPointerDown = useCallback((event: PointerEvent<HTMLElement>) => {
    if (!onStartDrag || event.button !== 0 || pointerGestureRef.current) return;
    pointerGestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is a convenience; click/drag handling still works without it.
    }
  }, [onStartDrag]);

  const handleSignalPointerMove = useCallback((event: PointerEvent<HTMLElement>) => {
    const gesture = pointerGestureRef.current;
    if (!onStartDrag || !gesture || gesture.pointerId !== event.pointerId) return;
    if ((event.buttons & 1) !== 1) {
      pointerGestureRef.current = null;
      return;
    }

    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    if (Math.hypot(dx, dy) < SIGNAL_DRAG_THRESHOLD_PX) return;

    // Clear the tracked gesture immediately upon native drag handoff: macOS/Tauri window
    // dragging absorbs mouse-up outside the button so pointerup/pointercancel may never arrive.
    pointerGestureRef.current = null;
    event.preventDefault();
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Releasing capture lets the platform window drag take over when available.
    }
    onStartDrag(event);
  }, [onStartDrag]);

  const handleSignalPointerUp = useCallback((event: PointerEvent<HTMLElement>) => {
    const gesture = pointerGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    pointerGestureRef.current = null;
    const moved = Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY);
    if (moved < SIGNAL_DRAG_THRESHOLD_PX) {
      onTogglePanel();
    }
  }, [onTogglePanel]);

  const handleSignalKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
    }
  }, []);

  const handleSignalClick = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    if (!onStartDrag || event.detail === 0) {
      onTogglePanel();
    }
  }, [onStartDrag, onTogglePanel]);

  const badgeCount = compactBadgeCount(
    compactAttentionCount,
    collapsedSummary.color,
  );

  return (
    <aside
      className={compact ? "signal-rail signal-rail-compact" : "signal-rail"}
      aria-label={t("全局信号灯", "Status light")}
    >
      <div className={compact && !panelExpanded ? "signal-control-row signal-control-collapsed" : "signal-control-row"}>
        <button
          type="button"
          className="traffic-housing traffic-drag-handle"
          aria-expanded={panelExpanded}
          onKeyDown={handleSignalKeyDown}
          onClick={handleSignalClick}
          onMouseDown={handleSignalMouseDown}
          onPointerDown={handleSignalPointerDown}
          onPointerMove={handleSignalPointerMove}
          onPointerUp={handleSignalPointerUp}
          onPointerCancel={handleSignalPointerCancel}
          onLostPointerCapture={handleSignalPointerCancel}
          aria-label={[panelActionText, collapsedSummary.title].filter(Boolean).join(t("，", ", "))}
          title={[signalHint, collapsedSummary.title, compactStatusTitle].filter(Boolean).join("\n")}
        >
          {SIGNAL_COLORS.map((color) => (
            <span
              key={color}
              className={`traffic-bulb bulb-${color}${activeColors.has(color) ? " bulb-active" : ""}${color === "red" && !redBlinkActive ? " bulb-steady" : ""}${color === "yellow" && completionPulse ? " bulb-complete-pulse" : ""}`}
              aria-hidden="true"
            >
              <span />
            </span>
          ))}
        </button>
        {compact && !panelExpanded && (
          <div
            className={`rail-status-badge status-${railRecoveredBlue ? "blue" : activeColors.size === 0 ? "muted" : collapsedSummary.color}`}
            role="status"
            aria-label={compactAgents ? t(`监控 ${compactAgents}；${collapsedSummary.title}`, `Monitoring ${compactAgents} · ${collapsedSummary.title}`) : collapsedSummary.title}
            title={[compactAgents, collapsedSummary.title, compactStatusTitle].filter(Boolean).join("\n")}
          >
            <span className="rail-status-dot" />
            <span className="rail-status-label">{compactAgents || collapsedSummary.label}</span>
            {badgeCount !== undefined && <b>{t("共", "Σ ")}{badgeCount}</b>}
          </div>
        )}
        {compact && (
          <button
            className="rail-exit-button"
            type="button"
            onClick={onExitApp}
            onPointerDown={(event) => event.stopPropagation()}
            aria-label={t("退出 Coding Lights", "Quit Coding Lights")}
            title={t("退出 Coding Lights", "Quit Coding Lights")}
          >
            <PowerIcon />
          </button>
        )}
      </div>
    </aside>
  );
}
