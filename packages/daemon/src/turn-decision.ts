import { statusToColor } from "@coding-lights/shared";
import { isCompletionStatus } from "./event-contract.js";
import type { TurnObservation } from "./observation.js";

interface TurnContext {
  matchingOwner: boolean;
  viewed: boolean;
  preserveUserAcknowledgement: boolean;
  inferredCompletion: boolean;
  dismissed: boolean;
  delegated: boolean;
}

// Pure decision, shared by native and extension events. A completion and
// responsibility for foreground attention are separate questions.
export function decideTurn(observation: TurnObservation, context: TurnContext) {
  const {previousTask, desktopDormancyEvent, preservePendingConfirmation,
    preserveAttention, preserveAutonomousRunning, dormantAfterView} = observation;
  const {matchingOwner, viewed, preserveUserAcknowledgement, inferredCompletion, dismissed, delegated} = context;
  const incoming = observation.normalizedPayload.status;
  const resumeAutonomousWorkAfterAck = viewed
    && previousTask?.backgroundState === "active"
    && isCompletionStatus(previousTask.current_status);
  const acknowledgeDormantDesktop = viewed && !resumeAutonomousWorkAfterAck
    && previousTask?.dormantSinceMs !== undefined
    && isCompletionStatus(previousTask.current_status);
  const acknowledgeActiveDesktop = viewed
    && previousTask !== undefined
    && observation.desktopSession
    && !previousTask.terminal_tty
    && previousTask.dormantSinceMs === undefined
    && previousTask.backgroundState !== "active"
    && isCompletionStatus(previousTask.current_status);
  const preserveViewedDesktop = preserveUserAcknowledgement
    && (previousTask?.clientSurface === "desktop" || observation.desktopSession)
    && previousTask?.dormantSinceMs !== undefined
    && previousTask.current_status === "confirmed";
  const status = acknowledgeDormantDesktop
    ? "confirmed"
    : desktopDormancyEvent && previousTask
    ? isCompletionStatus(previousTask.current_status) ? previousTask.current_status : "idle"
    : resumeAutonomousWorkAfterAck
    ? "running"
    : preserveUserAcknowledgement
    ? "confirmed"
    : preservePendingConfirmation
    ? previousTask?.current_status || "waiting_confirm"
    : preserveAttention
    ? previousTask?.current_status || "needs_attention"
    : preserveAutonomousRunning
    ? "running"
    : inferredCompletion
    ? "waiting_confirm"
    : incoming;
  const retainIdle = observation.retainIdle
    && ["confirmed", "idle", "presence"].includes(status.toLowerCase());
  const color = statusToColor(status);
  const dismissedReply = dismissed && isCompletionStatus(status);
  const suppressDelegatedCompletion = !preserveUserAcknowledgement
    && (isCompletionStatus(incoming) || inferredCompletion) && matchingOwner
    && Boolean(delegated
      || (dismissedReply && (previousTask?.delegationOrigin || previousTask?.delegationReleased)));
  const taskCompleted = !observation.repeatedCompletion && !preserveUserAcknowledgement
    && !suppressDelegatedCompletion
    && (isCompletionStatus(incoming) || inferredCompletion);
  const terminal = (status.toLowerCase() === "confirmed"
    && !acknowledgeDormantDesktop && !dormantAfterView && !acknowledgeActiveDesktop && !preserveViewedDesktop && !observation.keepViewed)
    || status.toLowerCase() === "inactive"
    || suppressDelegatedCompletion;
  return {
    status, color, terminal, taskCompleted, dismissedReply, suppressDelegatedCompletion, retainIdle,
    resumeAutonomousWorkAfterAck, acknowledgeDormantDesktop, acknowledgeActiveDesktop, preserveViewedDesktop,
  };
}
