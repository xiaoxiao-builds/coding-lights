import { t } from "../language.ts";
import { useCallback, useRef } from "react";
import type { PointerEvent } from "react";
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
  onStartDrag: (event: PointerEvent<HTMLElement>) => void;
}) {
  const pointerGestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    dragging: boolean;
  } | null>(null);

  const panelActionText = panelExpanded ? t("收起右侧面板", "Close panel") : t("展开右侧面板", "Open panel");

  const resetSignalPointerGesture = useCallback(() => {
    pointerGestureRef.current = null;
  }, []);

  const handleSignalPointerDown = useCallback((event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    pointerGestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dragging: false,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is a convenience; click/drag handling still works without it.
    }
  }, []);

  const handleSignalPointerMove = useCallback((event: PointerEvent<HTMLElement>) => {
    const gesture = pointerGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if ((event.buttons & 1) !== 1) {
      resetSignalPointerGesture();
      return;
    }
    if (gesture.dragging) return;

    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    if (Math.hypot(dx, dy) < SIGNAL_DRAG_THRESHOLD_PX) return;

    gesture.dragging = true;
    event.preventDefault();
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Releasing capture lets the platform window drag take over when available.
    }
    onStartDrag(event);
  }, [onStartDrag, resetSignalPointerGesture]);

  const handleSignalPointerUp = useCallback((event: PointerEvent<HTMLElement>) => {
    const gesture = pointerGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    pointerGestureRef.current = null;
    if (!gesture.dragging) {
      onTogglePanel();
    }
  }, [onTogglePanel]);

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
        <div
          className="traffic-housing traffic-drag-handle"
          role="button"
          tabIndex={0}
          aria-expanded={panelExpanded}
          onKeyDown={event => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            if (!event.repeat) onTogglePanel();
          }}
          onPointerDown={handleSignalPointerDown}
          onPointerMove={handleSignalPointerMove}
          onPointerUp={handleSignalPointerUp}
          onPointerCancel={resetSignalPointerGesture}
          aria-label={[panelActionText, collapsedSummary.title].filter(Boolean).join(t("，", ", "))}
          title={[t(`点击${panelActionText}，拖动移动 Coding Lights`, `${panelActionText} · Drag to move Coding Lights`), collapsedSummary.title, compactStatusTitle].filter(Boolean).join("\n")}
        >
          {SIGNAL_COLORS.map((color) => (
            <div
              key={color}
              className={`traffic-bulb bulb-${color}${activeColors.has(color) ? " bulb-active" : ""}${color === "red" && !redBlinkActive ? " bulb-steady" : ""}${color === "yellow" && completionPulse ? " bulb-complete-pulse" : ""}`}
              aria-hidden="true"
            >
              <span />
            </div>
          ))}
        </div>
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
