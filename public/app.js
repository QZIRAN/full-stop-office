const $ = id => document.getElementById(id);
const phrases = { today: "You’ve done enough for today", inbox: "The inbox can wait", rest: "It’s okay to rest" };
const labels = {
  filed: "Filing copies", folder: "Checking payroll", checked: "Calling the panel", clock: "Calling the panel",
  pause: "One last pause", eval: "Stamping", retired: "Retired"
};
const initialTitle = $("title").innerHTML;
const initialStory = $("story").textContent;
let current, busy = false, timer, generation = 0;
const button = $("file");
$("guide").onclick = () => $("info").showModal();
$("close").onclick = () => $("info").close();
$("choice").onchange = () => {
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
  } catch {}
}
async function request(path, options) {
  const response = await fetch(path, { ...options, signal: AbortSignal.timeout(8500) });
  const row = await response.json();
  if (!response.ok) {
    const error = new Error(row.message || "Case unavailable. Try a fresh application.");
    error.status = response.status;
    throw error;
  }
  return row;
}
function screen(row) {
  current = row;
  document.body.dataset.state = row.status;
  const retired = row.status === "retired";
  const waiting = row.status === "pending";
  const last = row.log.at(-1);
  $("choice").value = row.choice;
  $("choice").onchange();
  $("choice").disabled = waiting;
  $("choice").hidden = $("choice").labels[0].hidden = retired;
  $("mark").textContent = retired ? "." : ",";
  $("sentenceLabel").textContent = retired ? "Your full stop" : "Sentence on file";
  $("verdict").hidden = $("note").hidden = $("save").hidden = !retired;
  $("withdraw").hidden = !waiting;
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
    $("story").textContent = last.text;
    say(last.text);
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
  } else {
    $("story").textContent = last.text;
    button.textContent = "Try again →";
    say(last.text);
  }
}
function reset() {
  generation++;
  clearTimeout(timer);
  current = null;
  storage(null);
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
  $("hint").hidden = button.disabled = false;
  $("hint").textContent = "One click · About 10 seconds";
  button.innerHTML = 'Retire this comma <span aria-hidden="true">→</span>';
  say("");
}
async function follow(id, cancel = false) {
  const token = ++generation;
  clearTimeout(timer);
  try {
    const row = await request("/api/case", { method: cancel ? "DELETE" : "GET", headers: { "x-case": id } });
    if (generation !== token) return;
    screen(row);
    if (row.status === "pending") {
      timer = setTimeout(() => follow(id), 650);
    }
  } catch (err) {
    if (generation !== token) return;
    if (err.status === 404) reset();
    else {
      current = { id, status: "pending" };
      button.disabled = false;
      button.textContent = "Check status";
    }
    problem(err.status ? err.message : "Couldn’t reach the filing cabinet. Try again.");
  } finally { if (generation === token) busy = false; }
}
button.onclick = async () => {
  if (busy) return;
  if (current?.status === "retired") return reset();
  if (current?.status === "pending") return follow(current.id);
  reset();
  button.disabled = $("choice").disabled = busy = true;
  button.textContent = "Filing…";
  try {
    const row = await request("/api/cases", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ choice: $("choice").value })
    });
    storage(row.id);
    screen(row);
    if (row.status === "pending") timer = setTimeout(() => follow(row.id), 500);
  } catch (err) {
    reset();
    const text = err.status ? err.message : "Office unavailable. Try again soon.";
    problem(text);
  } finally { busy = false; }
};
$("withdraw").onclick = async () => {
  if (!current || busy) return;
  busy = $("withdraw").disabled = true;
  await follow(current.id, true);
  $("withdraw").disabled = false;
  button.focus();
};
try {
  const id = sessionStorage.getItem("case");
  if (id) {
    button.disabled = $("choice").disabled = true;
    follow(id);
  }
} catch {}
