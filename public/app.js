const $ = id => document.getElementById(id);
const phrases = { today: "You’ve done enough for today", inbox: "The inbox can wait", rest: "It’s okay to rest" };
const labels = {
  filed: "Filing copies", folder: "Checking payroll", checked: "Calling the panel", clock: "Calling the panel",
  pause: "One last pause", eval: "Stamping", retired: "Retired"
};
const initialTitle = $("title").innerHTML;
const initialStory = $("story").textContent;
let current, busy = false, timer, generation = 0;
let filing = null;
let storeId = document.body.dataset.store;
let lastContact = Date.now();
const idleLimit = 14 * 60_000;
let unverified = false;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const filingTTL = 15 * 60_000;
const postcardKey = "full-stop-postcard";
const farewells = Object.freeze({
  formal: "Granted indefinite leave with full punctuation benefits.",
  seaside: "No more clauses. Just waves."
});
const withdrawLabel = $("withdraw").textContent;
const button = $("file");
$("guide").onclick = () => $("info").showModal();
$("close").onclick = () => $("info").close();
$("choice").onchange = () => {
  const previous = current?.choice ?? current?.card?.choice;
  if (previous && previous !== $("choice").value) {
    if (["withdrawn", "failed", "expired"].includes(current.status)) return reset();
    $("choice").value = previous;
    return;
  }
  if (filing && filing.choice !== $("choice").value) {
    reset();
    problem("New selection. The previous application may still finish.");
    return;
  }
  $("phrase").textContent = phrases[$("choice").value];
  $("sealText").textContent = "FILE 0" + ($("choice").selectedIndex + 1);
};

function say(text) {
  if ($("notice").textContent !== text) $("notice").textContent = text;
}
function problem(text) {
  $("story").textContent = text;
  say(text);
}
function storage(id) {
  try {
    if (id) sessionStorage.setItem("case", id);
    else sessionStorage.removeItem("case");
    return !id || sessionStorage.getItem("case") === id;
  } catch { return false; }
}
function forgetPostcard() {
  try { sessionStorage.removeItem(postcardKey); } catch {}
}
function validPostcard(card, id) {
  const now = Date.now();
  return card && Object.keys(card).length === 4 && uuid.test(id) && card.id === id &&
    typeof card.choice === "string" && Object.hasOwn(phrases, card.choice) &&
    typeof card.variant === "string" && Object.hasOwn(farewells, card.variant) &&
    Number.isSafeInteger(card.created) && card.created <= now && now - card.created < filingTTL;
}
function rememberPostcard(row, last) {
  if (row.status !== "retired" || last.key !== "retired") return;
  const card = { id: row.id, choice: row.choice, variant: last.variant, created: row.created };
  try {
    if (validPostcard(card, sessionStorage.getItem("case")) &&
        Number.isSafeInteger(last.at) && last.at >= row.created && last.at <= Date.now() &&
        last.note === farewells[last.variant] && last.text === phrases[row.choice] + ".")
      sessionStorage.setItem(postcardKey, JSON.stringify(card));
  } catch {} // A live postcard still works if the tab cannot cache it.
}
function expireLocalCopy() {
  if (current?.status !== "local-copy") return;
  reset();
  button.textContent = "File new application";
  problem("This local copy is no longer available. No application was sent.");
}
function readPostcard(id) {
  try {
    if (sessionStorage.getItem("case") !== id) return;
    const card = JSON.parse(sessionStorage.getItem(postcardKey));
    if (validPostcard(card, id)) return card;
  } catch {}
}
function showLocalCopy(id) {
  const card = readPostcard(id);
  if (!card) return false;
  current = { status: "local-copy", card };
  // Keep the existing export and short-screen styling, without rendering a case.
  document.body.dataset.state = "retired";
  document.body.dataset.copy = "local";
  $("title").innerHTML = "Local <em>copy<span>.</span></em>";
  problem("Saved in this tab. The server has no case record.");
  $("choice").value = card.choice;
  $("choice").disabled = $("choice").hidden = $("choice").labels[0].hidden = true;
  document.querySelector(".stub").hidden = true;
  $("process").hidden = $("verdict").hidden = $("withdraw").hidden = true;
  $("trail").replaceChildren();
  $("caseNumber").textContent = $("technical").textContent = "";
  $("sentenceLabel").textContent = "Local postcard";
  $("phrase").textContent = phrases[card.choice];
  $("mark").textContent = ".";
  $("note").textContent = farewells[card.variant];
  // The SVG is also the exported keepsake. Keep the local-copy notice on the page.
  $("caption").textContent = "OFF DUTY · FOREVER";
  $("sealText").textContent = "COPY";
  document.querySelector("figure").setAttribute("aria-label", "Local copy of a seaside postcard.");
  $("hint").textContent = "Local copy · No server receipt";
  $("hint").hidden = $("note").hidden = $("save").hidden = button.disabled = false;
  button.textContent = "Start over";
  timer = setTimeout(expireLocalCopy, card.created + filingTTL - Date.now());
  return true;
}
// A background tab can resume after its expiry timer was due.
$("save").addEventListener?.("click", () => {
  if (current?.status === "local-copy" &&
      JSON.stringify(readPostcard(current.card.id)) !== JSON.stringify(current.card)) expireLocalCopy();
}, true);
function cannotVerify() {
  unverified = true;
  button.disabled = false;
  button.textContent = "Start over";
  $("choice").disabled = $("withdraw").hidden = $("hint").hidden = true;
  problem("We can’t verify the original application. It may still finish. Start over only to file a new one.");
}
async function wakeOffice() {
  const signal = AbortSignal.timeout(85_000);
  const response = await fetch("/", {
    method: "GET", cache: "no-store", redirect: "error", mode: "same-origin", signal
  });
  if (!response.ok || response.status !== 200 || response.redirected ||
      !/^text\/html(?:;|$)/i.test(response.headers.get("content-type") || "")) return;
  const html = await response.text();
  // Parse only the document head and opening body. Never mount the returned page.
  const header = html.indexOf('<header class="bar">');
  if (signal.aborted || header < 0 || !html.includes('<button class="primary" id="file">') ||
      !html.trimEnd().endsWith("</body></html>")) return;
  const page = new DOMParser().parseFromString(html.slice(0, header), "text/html");
  const id = page.body.dataset.store;
  if (page.title === "Full Stop Office · Comma Retirement" && uuid.test(id)) return id;
}
async function request(path, options) {
  const polling = path === "/api/case" && options.method === "GET";
  let response, row;
  try {
    response = await fetch(path, { ...options, signal: AbortSignal.timeout(8500) });
    row = await response.json();
  } catch (cause) {
    if (!polling) throw cause;
    // A gateway may send a non-JSON error page. Keep its status and retry policy.
    const error = new Error("Couldn’t read the case status. Try again.");
    error.status = response?.status;
    error.retryStatus = !response || (!response.redirected && !response.headers?.get?.("retry-after") &&
      (response.ok || [408, 502, 503, 504].includes(response.status)));
    throw error;
  }
  if (!response.ok) {
    if (response.status === 412 && uuid.test(row?.store)) storeId = row.store;
    const error = new Error(row?.message || "Case unavailable. Try a fresh application.");
    error.status = response.status;
    error.retryStatus = polling && !response.redirected && [408, 502, 503, 504].includes(response.status) &&
      !response.headers?.get?.("retry-after");
    // A proxy throttle or a failed lookup says nothing about a previous send.
    error.admissionLimited = response.status === 429 && path === "/api/cases" && options.method === "POST" &&
      error.message.startsWith("No new application filed.") &&
      /^[1-9]\d*$/.test(response.headers?.get?.("retry-after"));
    error.missingCase = response.status === 404 && path === "/api/case" && options.method === "GET";
    throw error;
  }
  if (uuid.test(row.id)) lastContact = Date.now();
  return row;
}
function screen(row) {
  current = row;
  document.body.dataset.state = row.status;
  const retired = row.status === "retired";
  const waiting = row.status === "pending";
  const last = row.log.at(-1);
  forgetPostcard();
  $("choice").value = row.choice;
  $("choice").onchange();
  $("choice").disabled = waiting;
  $("choice").hidden = $("choice").labels[0].hidden = retired;
  $("mark").textContent = retired ? "." : ",";
  $("sentenceLabel").textContent = retired ? "Your full stop" : "Sentence on file";
  $("verdict").hidden = $("note").hidden = $("save").hidden = !retired;
  $("withdraw").hidden = !waiting;
  $("withdraw").textContent = withdrawLabel;
  $("hint").hidden = waiting;
  $("process").hidden = false;
  $("caseNumber").textContent = "Case " + row.id.slice(0, 8);
  $("trail").replaceChildren(...row.log.map(item => {
    const li = document.createElement("li");
    const time = document.createElement("time");
    time.dateTime = new Date(item.at).toISOString();
    time.textContent = "+" + ((item.at - row.created) / 1000).toFixed(2) + "s";
    const msg = document.createElement("span");
    msg.textContent = item.text;
    li.append(time, msg);
    return li;
  }));
  $("technical").textContent = row.log.flatMap(item => {
    if (item.key === "folder") return ["Retirement · " + item.runId + "\nDebounced copy #" + item.copy];
    if (item.key === "eval") return ["pension-note / " + item.variant + " · " + item.length +
      " characters · fits-one-line = " + item.fits];
    if (item.desks) return ["Batch · " + item.runId + "\nBallots · " + item.desks.join(", ")];
    if (item.priority !== undefined) return [item.key + " (priority +" + item.priority + "s) · " + item.runId];
    return [];
  }).join("\n") || "Awaiting first checkpoint…";
  button.disabled = waiting;
  if (waiting) {
    const count = row.log.filter(x => ["tail","breath","word"].includes(x.key)).length;
    button.textContent = (labels[last.key] || (count === 3 ? "Binding votes" : "Votes " + count + "/3")) + "…";
    const slow = Date.now() - row.created >= 15_000;
    const message = !slow ? last.text : row.log.some(item => item.key === "folder")
      ? "Still reviewing. Allow up to 2 min 15 sec from filing, or withdraw now."
      : "Waiting to start. Allow up to 45 seconds from filing, or withdraw now.";
    $("story").textContent = message;
    say(message);
  } else if (retired) {
    $("title").innerHTML = "At last,<br><em>a period<span>.</span></em>";
    $("story").textContent = "The comma is off the clock. You can be, too.";
    $("note").textContent = last.note;
    $("caption").textContent = "OFF DUTY · FOREVER";
    $("sealText").textContent = "RETIRED";
    document.querySelector("figure").setAttribute("aria-label", "A retired period wearing sunglasses at the seaside.");
    button.textContent = "File another →";
    $("hint").textContent = "Case closed in " + ((last.at - row.created) / 1000).toFixed(1) + "s";
    say("Retirement approved. " + last.text);
    rememberPostcard(row, last);
  } else {
    $("story").textContent = last.text;
    button.textContent = "Try again →";
    say(last.text);
  }
}
function reset() {
  generation++;
  unverified = false;
  clearTimeout(timer);
  current = null;
  filing = null;
  storage(null);
  forgetPostcard();
  delete document.body.dataset.copy;
  document.querySelector(".stub").hidden = false;
  document.body.dataset.state = "idle";
  $("title").innerHTML = initialTitle;
  $("story").textContent = initialStory;
  $("choice").disabled = $("choice").hidden = $("choice").labels[0].hidden = false;
  $("choice").onchange();
  $("mark").textContent = ",";
  $("sentenceLabel").textContent = "Sentence on file";
  $("caption").textContent = "A WELL-EARNED PAUSE";
  document.querySelector("figure").setAttribute("aria-label","A smiling comma heads to the seaside with a suitcase.");
  $("process").hidden = $("note").hidden = $("verdict").hidden = $("withdraw").hidden = $("save").hidden = true;
  $("caseNumber").textContent = $("technical").textContent = $("note").textContent = "";
  $("trail").replaceChildren();
  document.querySelector("#process details").open = false;
  $("hint").hidden = button.disabled = false;
  $("hint").textContent = "One click · About 10 seconds";
  button.innerHTML = 'Retire this comma <span aria-hidden="true">→</span>';
  say("");
}
async function follow(id, cancel = false, attempt = 0) {
  const token = ++generation;
  clearTimeout(timer);
  try {
    const row = await request("/api/case", { method: cancel ? "DELETE" : "GET", headers: { "x-case": id } });
    if (generation !== token) return;
    if (row.id !== id) {
      forgetPostcard();
      return cannotVerify();
    }
    screen(row);
    if (row.status === "pending") {
      timer = setTimeout(() => follow(id), 650);
    }
  } catch (err) {
    if (generation !== token) return;
    if (err.status === 404 && (cancel || err.missingCase)) {
      if (!cancel && err.missingCase && showLocalCopy(id)) return;
      forgetPostcard();
      return cannotVerify();
    }
    // Only retry a read of a confirmed pending application. Never replay a write.
    if (!cancel && err.retryStatus && attempt < 2 && current?.id === id &&
        current.status === "pending" && current.log?.length) {
      button.disabled = true;
      button.textContent = "Reconnecting…";
      problem("Checking the same application again. No new filing.");
      timer = setTimeout(() => {
        if (generation === token && current?.id === id && current.status === "pending")
          return follow(id, false, attempt + 1);
      }, attempt === 0 ? 1500 : 3000);
      return;
    }
    if (current?.id !== id) current = { id, status: "pending" };
    $("hint").hidden = true;
    button.disabled = false;
    button.textContent = "Check status";
    if (err.status === 429) {
      $("hint").hidden = true;
      return problem("Case status unavailable. Keep this tab and check again later.");
    }
    problem(err.status ? err.message : "Couldn’t reach the filing cabinet. Try again.");
  } finally { if (generation === token) busy = false; }
}
async function submit(lookupOnly = false) {
  const token = ++generation;
  const choice = $("choice").value;
  const newFiling = !lookupOnly && !filing && !current;
  if (filing && (filing.choice !== choice || Date.now() - filing.at >= filingTTL)) {
    reset();
    problem("Recovery window closed. File again only if you want a new case.");
    return;
  }
  button.disabled = $("choice").disabled = busy = true;
  $("withdraw").hidden = true;
  button.textContent = lookupOnly ? "Checking…" : "Filing…";
  try {
    // Only a new, user-initiated filing can refresh the binding. Never rekey a retry.
    if (newFiling && Date.now() - lastContact >= idleLimit) {
      $("hint").hidden = true;
      button.textContent = "Waking office…";
      problem("Waking the office. This can take up to 85 seconds. Nothing sent yet.");
      const fresh = await wakeOffice().catch(() => undefined);
      if (generation !== token) return;
      if (!fresh || filing || current || choice !== $("choice").value) {
        button.disabled = $("choice").disabled = false;
        button.textContent = "Retry wake-up";
        problem("Couldn’t verify the office. No application was sent. Please retry.");
        return;
      }
      storeId = fresh;
      lastContact = Date.now();
      button.textContent = "Filing…";
      problem("The office is awake. Filing your application…");
    }
    // Bind before sending. Never replace the prefix of an uncertain filing.
    if (!filing && !uuid.test(storeId)) {
      reset();
      problem("Office unavailable. Reload this page before filing.");
      return;
    }
    filing ??= { choice, key: storeId + "." + crypto.randomUUID(), at: Date.now() };
    // A saved legacy UUID can locate an existing filing, never recreate it.
    if (!filing.key.includes(".")) lookupOnly = true;
    if (!lookupOnly && !storage(JSON.stringify(filing))) {
      button.disabled = false;
      button.textContent = "Retry same application";
      problem("This tab couldn’t save the receipt key. Nothing was sent this time. Enable tab storage to retry.");
      return;
    }
    const headers = { "idempotency-key": filing.key };
    const row = await request("/api/cases", lookupOnly ? {
      method: "GET", headers: { ...headers, "x-choice": choice }
    } : {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ choice })
    });
    if (generation !== token) return;
    if (!row.id || row.choice !== choice || !row.log?.length) throw new Error("Wrong application");
    storage(row.id);
    filing = null;
    screen(row);
    if (row.status === "pending") timer = setTimeout(() => follow(row.id), 500);
  } catch (err) {
    if (generation !== token) return;
    if (newFiling && err.admissionLimited) {
      reset();
      $("hint").hidden = true;
      button.textContent = "Try again later";
      problem(err.message);
      return;
    }
    if (err.status === 412 || (filing && !filing.key.includes(".") && err.status === 404))
      return cannotVerify();
    if (!filing || [400, 409, 410, 422].includes(err.status)) {
      reset();
      problem("Cannot recover this application. Start a new case only if needed.");
      return;
    }
    button.disabled = $("choice").disabled = $("withdraw").hidden = false;
    button.textContent = "Retry same application";
    $("withdraw").textContent = "Start over";
    if (err.status === 429) {
      $("hint").hidden = true;
      problem("Original receipt unconfirmed. " + (err.admissionLimited ? err.message : "Keep this tab and check again later."));
    } else problem("Receipt not confirmed. Retry to check or finish this filing.");
  } finally { busy = false; }
}
button.onclick = async () => {
  if (busy) return;
  if (unverified) {
    reset();
    button.textContent = "File new application";
    problem("The original may still finish. Filing now creates a separate application.");
    return;
  }
  if (current?.status === "retired" || current?.status === "local-copy") return reset();
  if (current?.status === "pending") {
    // A manual status check can still be superseded by withdrawal.
    if (button.disabled) return;
    button.disabled = true;
    button.textContent = "Checking…";
    return follow(current.id);
  }
  if (!filing) reset();
  return submit();
};
$("withdraw").onclick = async () => {
  if (filing && !busy) {
    reset();
    problem("Ready for a new case. The previous filing may still finish.");
    return;
  }
  if (current?.status !== "pending" || busy) return;
  busy = $("withdraw").disabled = true;
  await follow(current.id, true);
  $("withdraw").disabled = false;
  button.focus();
};
try {
  const id = sessionStorage.getItem("case");
  if (id?.startsWith("{")) {
    forgetPostcard();
    const saved = JSON.parse(id);
    if (!Object.hasOwn(phrases, saved.choice) || typeof saved.key !== "string" ||
        !Number.isFinite(saved.at)) throw new Error("Invalid filing");
    filing = saved;
    $("choice").value = saved.choice;
    $("choice").onchange();
    submit(true);
  } else if (id && uuid.test(id)) {
    button.disabled = $("choice").disabled = busy = true;
    follow(id);
  } else forgetPostcard();
} catch { reset(); }
