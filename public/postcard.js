// Draw a local keepsake from the completed case. No identifiers leave this tab.
const save = document.getElementById("save");
const saveLabel = save.textContent;
let postcardTask = null;

// app.js updates the same button as the tab moves between applications.
function samePostcard(task) {
  return task === postcardTask && task.row === current && task.generation === generation &&
    !save.hidden && document.body.dataset.state === "retired";
}
function canExport(task) {
  if (!samePostcard(task)) return false;
  if (task.row.status === "local-copy" &&
      JSON.stringify(readPostcard(task.row.card.id)) !== JSON.stringify(task.row.card)) {
    expireLocalCopy();
    return false;
  }
  return true;
}
function releaseSave() {
  save.removeAttribute("aria-busy");
  save.removeAttribute("aria-disabled");
}
new MutationObserver(() => {
  if (postcardTask && !samePostcard(postcardTask)) {
    postcardTask = null;
    releaseSave();
    save.textContent = saveLabel;
  }
}).observe(save, { attributes: true, attributeFilter: ["hidden"] });

save.onclick = async () => {
  if (!current || save.hidden || document.body.dataset.state !== "retired") return;
  if (postcardTask?.busy && samePostcard(postcardTask)) return;
  const task = postcardTask = { row: current, generation, busy: true };
  // Native disabled drops keyboard focus. Guard duplicate clicks above instead.
  save.setAttribute("aria-busy", "true");
  save.setAttribute("aria-disabled", "true");
  say("Preparing postcard download…");
  let source, download;
  try {
    if (!canExport(task)) return;
    const art = document.querySelector(".stamp svg").cloneNode(true);
    art.querySelector("#tail").remove();
    art.querySelector("#shades").removeAttribute("display");
    art.setAttribute("width","1060");
    art.setAttribute("height","920");
    const picture = new Image();
    source = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(art)], {type:"image/svg+xml"}));
    const phrase = document.getElementById("phrase").textContent;
    const note = document.getElementById("note").textContent;
    picture.src = source;
    await Promise.all([picture.decode(), document.fonts.ready]);
    if (!canExport(task)) return;
    const canvas = document.createElement("canvas");
    canvas.width = 1800;
    canvas.height = 1080;
    const ctx = canvas.getContext("2d");
    ctx.scale(2,2);
    const ink = "#1d2940", red = "#bf351f";
    ctx.fillStyle = "#fff9e8";
    ctx.fillRect(0,0,900,540);
    ctx.strokeStyle = ink;
    ctx.lineWidth = 2;
    ctx.strokeRect(16,16,868,508);
    ctx.save();
    ctx.translate(42,88);
    ctx.rotate(-.075);
    ctx.fillStyle = "#fffdf6";
    ctx.fillRect(0,0,418,363);
    ctx.drawImage(picture,0,0,418,363);
    ctx.restore();
    function line(text, x, y, font, color=ink) {
      ctx.fillStyle = color;
      ctx.font = font;
      ctx.fillText(text,x,y,x === 495 ? 350 : 425);
    }
    line("FULL STOP OFFICE   /   RETIREMENT POST",48,488,"14px IBM, monospace");
    line("POSTCARD FROM A PERIOD",495,99,"15px IBM, monospace",red);
    const words = phrase.split(" ");
    const split = Math.ceil(words.length/2);
    const large = "630 35px Fraunces, Georgia, serif";
    line(words.slice(0,split).join(" "),495,188,large);
    line(words.slice(split).join(" ") + ".",495,237,large);
    ctx.strokeStyle = "#aeafa4";
    ctx.beginPath();
    ctx.moveTo(495,273);
    ctx.lineTo(845,273);
    ctx.stroke();
    const small = "19px DM, sans-serif";
    if (note.length > 36) {
      const cut = note.lastIndexOf(" ",36);
      line(note.slice(0,cut),495,320,small);
      line(note.slice(cut+1),495,347,small);
    } else line(note,495,320,small);
    line("Off duty forever,",495,417,"italic 530 23px Fraunces, Georgia, serif");
    line("your former comma",495,450,"italic 530 23px Fraunces, Georgia, serif",red);
    const png = await new Promise(resolve => canvas.toBlob(resolve,"image/png"));
    if (!canExport(task)) return;
    if (!png) throw Error("Export failed");
    const a = document.createElement("a");
    download = URL.createObjectURL(png);
    a.href = download;
    a.download = "a-well-earned-pause.png";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href),30000);
    download = null;
    if (samePostcard(task)) {
      save.textContent = saveLabel;
      say("Postcard download requested. Check your browser’s downloads.");
    }
  } catch {
    if (canExport(task)) {
      save.textContent = "Save failed · Retry";
      say("Postcard download failed. Try the save button again.");
    }
  } finally {
    if (source) URL.revokeObjectURL(source);
    if (download) URL.revokeObjectURL(download);
    if (postcardTask === task) {
      task.busy = false;
      releaseSave();
    }
  }
};
