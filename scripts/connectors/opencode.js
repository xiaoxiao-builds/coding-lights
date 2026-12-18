// Coding Lights for OpenCode v1. Only forward lifecycle metadata from primary sessions.
import {createReporter} from "./reporter.mjs";

const helper = "__CODING_LIGHTS_HELPER__";

export const CodingLights = async () => {
  const sessions = new Map();
  const pendingTurns = new Map();
  const send = createReporter(helper, "opencode");
  const report = (session, state, event, completion) => send({session, cwd: state.cwd, event, completion});

  function start(session, state) {
    if (!state.busy || state.running || state.ended) return;
    state.running = true;
    report(session, state, "started");
  }

  return {
    event: async ({event}) => {
      const p = event.properties;
      // Older v1 events carry the session only in the typed message or session record.
      const record = event.type === "session.created" || event.type === "session.updated" || event.type === "session.deleted";
      const nested = record ? p?.info?.id : event.type === "message.updated" ? p?.info?.sessionID : undefined;
      const session = p?.sessionID ?? nested;
      if (typeof session !== "string" || (nested !== undefined && nested !== session)) return;
      const state = sessions.get(session);
      // On --continue the user message precedes the first session record. Wait for
      // the project and primary-session evidence before sending anything.
      if (!state && event.type === "message.updated" && nested === session && p.info.role === "user"
        && typeof p.info.id === "string") {
        if (pendingTurns.size >= 128) pendingTurns.delete(pendingTurns.keys().next().value);
        pendingTurns.set(session, p.info.id);
        return;
      }
      const turn = pendingTurns.get(session);
      if (record) pendingTurns.delete(session);
      if (event.type === "session.created" || event.type === "session.updated") {
        const info = p.info;
        if (info?.id !== session || info.parentID || typeof info.directory !== "string") return;
        if (!info.time?.archived) {
          if (!state && sessions.size < 512) sessions.set(session, {cwd: info.directory, turn});
          return;
        }
      }
      if (!state) return;
      const settleIdle = () => {
        state.busy = false;
        if (!state.running) return;
        state.running = false;
        state.ended = true;
        if (state.error) report(session, state, state.error === "MessageAbortedError" ? "cancelled" : "failed");
        else if (state.reply) report(session, state, "reply", state.reply);
        else report(session, state, "cancelled");
        state.error = state.reply = undefined;
      };
      switch (event.type) {
        case "session.deleted":
        case "session.updated":
          sessions.delete(session);
          report(session, state, "closed");
          break;
        case "message.updated": {
          const msg = p.info;
          if (msg?.sessionID !== session) return;
          if (msg.role === "user" && typeof msg.id === "string" && state.turn !== msg.id) {
            state.turn = msg.id;
            state.error = state.reply = undefined;
            state.ended = false;
            start(session, state);
          } else if (msg.role === "assistant" && state.turn && msg.parentID === state.turn) {
            if (msg.error) state.error = msg.error.name;
            if (msg.finish === "stop" && msg.time?.completed && !msg.error && typeof msg.id === "string") state.reply = msg.id;
          }
          break;
        }
        case "session.error":
          if (state.running) state.error = p.error?.name ?? "error";
          break;
        case "session.status":
          if (p.status?.type === "busy") {
            state.busy = true;
            start(session, state);
            return;
          }
          // Some v1 clients also send session.idle. Settle the current run only once.
          if (p.status?.type === "idle") settleIdle();
          break;
        case "session.idle":
          settleIdle();
          break;
      }
    },
  };
};
