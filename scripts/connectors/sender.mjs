import fs from "node:fs";

// Inline the reviewed sender so removing the app cannot break a host import.
export function standaloneReporter() {
  return fs.readFileSync(new URL("./reporter.mjs", import.meta.url), "utf8")
    .replace("export function createReporter", "function createReporter");
}

// Only validated data is interpolated, never host-supplied code or commands.
export function nodeSender({id, events}) {
  return `${standaloneReporter()}
export function bind(helper) {
  const send = createReporter(helper, ${JSON.stringify(id)});
  const handlers = Object.create(null);
  for (const [event, status] of Object.entries(${JSON.stringify(events)})) {
    handlers[event] = row => {
      const {session, cwd, completion, tty} = row ?? {};
      const done = status === "waiting_confirm";
      if (done && !completion) return;
      send({event, session, cwd, tty, completion: done ? completion : undefined});
    };
  }
  return handlers;
}
`;
}
