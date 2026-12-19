// Draw a local keepsake from the completed case. No identifiers leave this tab.
const save = document.getElementById("save");
save.onclick = async () => {
  if (document.body.dataset.state !== "retired") return;
  save.disabled = true;
  const art = document.querySelector(".stamp svg").cloneNode(true);
  art.querySelector("#tail").remove();
  art.querySelector("#shades").removeAttribute("display");
  art.setAttribute("width","1060");
  art.setAttribute("height","920");
  const picture = new Image();
  const source = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(art)], {type:"image/svg+xml"}));
  const phrase = document.getElementById("phrase").textContent;
  const note = document.getElementById("note").textContent;
  try {
    picture.src = source;
    await Promise.all([picture.decode(), document.fonts.ready]);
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
    if (!png) throw Error("Export failed");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(png);
    a.download = "a-well-earned-pause.png";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href),30000);
  } catch {
    save.textContent = "Save failed · Retry";
  } finally {
    URL.revokeObjectURL(source);
    save.disabled = false;
  }
};
