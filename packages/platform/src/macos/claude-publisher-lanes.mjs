import { createClaudeProjectResolver, createMacosClaudePoll } from "./claude-watcher.mjs";
import { createClaudePresentationPublisher } from "./claude-conversation-metadata.mjs";
import { createMacosClaudeTransport } from "./claude-watcher-transport.mjs";
import { createWatcherPollLane } from "./watcher-poll-lane.mjs";

export function createClaudePublisherLanes({ lease, broker, env, execFileImpl, nowMs }) {
  const resolveProject = createClaudeProjectResolver({ env });
  const transportFor = (refreshLease) => {
    const transport = createMacosClaudeTransport({ env, refreshLease });
    return {
      readTasks(options) {
        lease.assertCurrent();
        return transport.readTasks(options);
      },
      deliverEvent(event, options) {
        lease.assertCurrent();
        return transport.deliverEvent(event, options);
      },
      postEvent(event, options) {
        lease.assertCurrent();
        return transport.postEvent(event, options);
      },
    };
  };
  return {
    createClaudeLane() {
      const transport = transportFor(true);
      return createWatcherPollLane({
        assertOwnership: lease.assertCurrent,
        poll: createMacosClaudePoll({
          broker,
          env,
          execFileImpl,
          nowMs,
          resolveProject,
          transport,
          publishPresentations: createClaudePresentationPublisher({ env, transport }),
        }),
      });
    },
  };
}
