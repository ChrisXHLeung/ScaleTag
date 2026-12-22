// node:test reporter for CI: evidence lines, test results and sanitized failures. Raw child output and
// foreign exception messages are counted, not printed, because they may quote private fixture data.
import { formatEvent, show } from "./evidence.mjs";

export default async function* evidenceReporter(source) {
  let withheld = 0;
  for await (const event of source) {
    const line = formatEvent(event);
    if (line) yield `${line}\n`;
    else if (event.type === "test:stdout" || event.type === "test:stderr") withheld++;
    // t.diagnostic() text is authored for the log by the test itself.
    else if (event.type === "test:diagnostic") yield `INFO ${show(event.data.message)}\n`;
  }
  if (withheld) yield `INFO withheld_output_events=${withheld}\n`;
}
