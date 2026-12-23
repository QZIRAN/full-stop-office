import { Inngest, NonRetriableError, experiment } from "inngest";
import { scoreMiddleware } from "inngest/experimental";
import { panel, inspect, tally, terminal } from "./office.mjs";

export const names = {
  file: "stop/copy.filed", review: "stop/review.requested", vote: "stop/ballot.cast",
  ready: "stop/panel.cleared", clock: "stop/overtime.scheduled",
  closed: "stop/case.closed", recall: "stop/case.withdrawn"
};

export function copies(id, choice) {
  return [1, 2, 3].map(copy => ({
    name: names.file, id: id + "-copy-" + copy, data: { id, choice, mark: ",", copy }
  }));
}

export function createOffice(book, cloud = false) {
  const client = new Inngest({
    id: "full-stop-office", isDev: !cloud,
    ...(!cloud && { baseUrl: "http://127.0.0.1:18333" }),
    middleware: [scoreMiddleware()]
  });
  const key = "event.data.id";
  const match = "data.id";
  const withdrawn = { event: names.recall, match };
  const atomic = fn => book.atomic ? book.atomic(fn) : fn(book);
  const active = (book, id) => {
    const current = book.read(id, Date.now());
    return current && !terminal.has(current.status);
  };

  const clerk = client.createFunction({
    id: "verify-employment", retries: 1
  }, async ({ event, step }) => step.run("verify-mark", () => atomic(book => {
    const sentence = inspect(event.data);
    book.write(event.data.id, "checked", "Payroll confirms one very tired comma.");
    return sentence;
  })));

  // A real deadline. A successful case cancels the sleeping run before overtime.
  const clock = client.createFunction({
    id: "overtime", triggers: { event: names.clock }, retries: 1,
    cancelOn: [withdrawn, { event: names.closed, match }]
  }, async ({ step, event }) => {
    const { id } = event.data;
    await step.run("wind-clock", () => book.write(id, "clock", "Overtime alarm set for 95 seconds."));
    await step.sleep("grace-period", "95s");
    return step.run("ring", () => book.write(id, "expired", "Office closed. Your comma is safe. Please try again."));
  });

  const reviewer = client.createFunction({
    id: "review", triggers: { event: names.review }, retries: 1,
    concurrency: { key, limit: 1 },
    throttle: { key, limit: 1, period: "1s", burst: 1 },
    priority: { run: "event.data.priority" },
    cancelOn: [withdrawn]
  }, async ({ event, step, runId }) => {
    const { id, desk } = event.data;
    const job = panel.find(d => d.desk === desk);
    if (!job) throw new NonRetriableError("Unrecognized desk.");
    const approved = await step.run("stamp", () => atomic(book => {
      if (!active(book, id)) return false;
      book.write(id, desk, job.vote, { runId, priority: job.priority });
      return true;
    }));
    if (approved) await step.sendEvent("cast", {
      id: id + "-" + desk, name: names.vote, data: { id, desk }
    });
    return { id, desk, approved };
  });

  const bundle = client.createFunction({
    id: "bundle-ballots", triggers: { event: names.vote }, retries: 1,
    batchEvents: { key, maxSize: 3, timeout: "3s" }
  }, async ({ events, step, runId }) => {
    const id = events[0].data.id;
    const desks = await step.run("check-quorum", () => atomic(book => {
      if (!active(book, id)) return [];
      const ballots = events.map(e => e.data);
      const row = book.read(id);
      // In a slow queue, two separate timed-out batches may complete the quorum.
      const previous = row.log.filter(e => e.key.startsWith("batch-")).flatMap(e => e.desks);
      const incoming = ballots.filter(b => b.id === id).map(b => b.desk);
      const all = [...new Set([...previous, ...incoming])];
      const complete = tally(id, all.map(desk => ({ id, desk })));
      book.write(id, "batch-" + runId, complete ? "Three votes bound with a single staple." :
        "A partial bundle arrived. Waiting for the remaining votes.", { desks: incoming, runId });
      return complete ? all : [];
    }));
    if (desks.length === 3) await step.sendEvent("release-panel", {
      id: id + "-clear", name: names.ready, data: { id, desks }
    });
    return desks;
  });

  const retire = client.createFunction({
    id: "retirement", triggers: { event: names.file }, retries: 1,
    debounce: { key, period: "1s", timeout: "3s" },
    cancelOn: [withdrawn]
  }, async ({ step, group, event, runId }) => {
    const { id, choice, mark, copy } = event.data;
    const pending = book => {
      const row = book.read(id, Date.now());
      if (row?.status === "pending" && row.choice === choice && typeof runId === "string" && runId.trim())
        return row;
    };
    const folder = row => row.log.find(item => item.key === "folder");
    const accepted = await step.run("one-folder", () => atomic(book => {
      inspect(event.data);
      const row = pending(book);
      if (!row) return false;
      // A replay of the opening step belongs to the original run only.
      const opened = folder(row);
      if (opened) return opened.runId === runId;
      return book.write(id, "folder", "Three copies, one case. Duplicate paperwork retired first.", { runId, copy });
    }));
    if (!accepted) return { skipped: true };
    const sentence = await step.invoke("ask-payroll", { function: clerk, data: { id, choice, mark } });
    const [clearance] = await Promise.all([
      step.waitForEvent("listen-for-staple", { event: names.ready, match, timeout: "75s" }),
      step.sendEvent("call-the-panel", [
        { name: names.clock, id: id + "-clock", data: { id } },
        ...panel.map(({ desk, priority }) => ({
          name: names.review, id: id + "-ask-" + desk, data: { id, desk, priority }
        }))
      ])
    ]);
    if (!clearance || !tally(id, clearance.data.desks.map(desk => ({ id: clearance.data.id, desk })))) {
      await step.run("close-window", () => book.write(id, "expired", "No quorum in time. Your comma is safe."));
      return { expired: true };
    }
    await step.run("award-break", () => book.write(id, "pause", "One last paid pause. Two seconds."));
    await step.sleep("last-paid-pause", "2s");
    const { variant, experimentRef, result } = await group.experiment("pension-note", {
      select: experiment.weighted({ formal: 50, seaside: 50 }),
      variants: {
        formal: () => step.run("type-policy", () => "Granted indefinite leave with full punctuation benefits."),
        seaside: () => step.run("type-holiday", () => "No more clauses. Just waves.")
      }
    });
    const fits = result.length <= 36;
    const measured = await step.run("measure-postcard", async () => {
      // Recheck after the wait, including runs that cached an older opening decision.
      const row = await atomic(pending);
      if (!row || folder(row)?.runId !== runId) return false;
      // The SDK sends current-run experiment metadata in this step's checkpoint.
      // Do not treat a local row as proof that Inngest received the checkpoint.
      await client.score.experiment({ name: "fits-one-line", value: fits, experiment: experimentRef, runId });
      return { runId, variant, fits, length: result.length };
    });
    if (!measured || measured.runId !== runId || measured.variant !== variant ||
        measured.fits !== fits || measured.length !== result.length) return { skipped: true };
    const stamped = await step.run("stamp-period", () => book.stamp(id, {
      choice, runId, sentence, note: result, variant, fits
    }));
    if (stamped) await step.sendEvent("cancel-overtime", {
      name: names.closed, id: id + "-closed", data: { id }
    });
    return { id, stamped, variant, fits };
  });
  return { client, functions: [retire, clerk, clock, reviewer, bundle] };
}
