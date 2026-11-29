/*! Seseo website chat. Add to any page:
 *  <script src="https://YOUR-SESEO/widget.js" data-seseo="CHANNEL_KEY" async></script>
 *  No cookies; one random visitor id in localStorage. Text only, rendered with textContent (no HTML injection). */
(function () {
  var script = document.currentScript || document.querySelector("script[data-seseo]");
  if (!script || window.__seseoLoaded) return;
  window.__seseoLoaded = true;
  var key = script.getAttribute("data-seseo");
  var base = new URL(script.src).origin;
  var api = base + "/api/widget/" + encodeURIComponent(key) + "/messages";
  var store = "seseo_v_" + key;
  function rid() {
    var a = new Uint8Array(24); (window.crypto || window.msCrypto).getRandomValues(a);
    var abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    return Array.prototype.map.call(a, function (b) { return abc.charAt(b & 63); }).join("") + Date.now().toString(36);
  }
  var visitor;
  try { visitor = localStorage.getItem(store) || rid(); localStorage.setItem(store, visitor); } catch (_) { visitor = rid(); }
  var color = "#1D4ED8", last = null, open = false, seen = {}, timer = null;

  var host = document.createElement("div");
  host.id = "seseo-chat";
  var root = host.attachShadow ? host.attachShadow({ mode: "open" }) : host;
  root.innerHTML =
    '<style>' +
    ':host{all:initial}*{box-sizing:border-box;font-family:Inter,system-ui,-apple-system,Segoe UI,Roboto,sans-serif}' +
    '.b{position:fixed;right:20px;bottom:20px;width:60px;height:60px;border-radius:30px;border:0;cursor:pointer;color:#fff;font-size:26px;box-shadow:0 10px 30px rgba(0,0,0,.25);z-index:2147483000}' +
    '.p{position:fixed;right:20px;bottom:92px;width:min(380px,calc(100vw - 24px));height:min(560px,calc(100vh - 120px));background:#fff;border-radius:18px;box-shadow:0 20px 60px rgba(0,0,0,.25);display:none;flex-direction:column;overflow:hidden;z-index:2147483000;color:#0b1220}' +
    '.p.o{display:flex}.h{padding:14px 16px;color:#fff;font-weight:700;display:flex;justify-content:space-between;align-items:center}.h button{background:none;border:0;color:#fff;font-size:20px;cursor:pointer}' +
    '.l{flex:1;overflow-y:auto;padding:12px;background:#f6f8fc}.m{max-width:82%;margin:6px 0;padding:9px 12px;border-radius:14px;font-size:14px;line-height:1.4;white-space:pre-wrap;word-wrap:break-word}' +
    '.you{margin-left:auto;color:#fff}.agent,.team{background:#fff;border:1px solid #e3e8f2}.k{display:flex;flex-wrap:wrap;gap:6px;margin:4px 0 8px}' +
    '.k button{border:1px solid #c7d2fe;background:#fff;border-radius:999px;padding:6px 10px;font-size:13px;cursor:pointer}.t{font-size:12px;color:#6b7790;margin:4px 2px}' +
    '.f{display:flex;gap:6px;padding:10px;border-top:1px solid #e3e8f2}.f input{flex:1;border:1px solid #e3e8f2;border-radius:12px;padding:10px;font-size:14px}.f button{border:0;border-radius:12px;padding:0 14px;color:#fff;font-weight:700;cursor:pointer}' +
    'img.i{max-width:100%;border-radius:10px;margin-top:4px}.pw{font-size:11px;text-align:center;color:#8592aa;padding:4px}' +
    '</style>' +
    '<button class="b" aria-label="Chat with us">💬</button>' +
    '<div class="p" role="dialog" aria-label="Chat"><div class="h"><span class="ti">Chat</span><button aria-label="Close">×</button></div>' +
    '<div class="l" aria-live="polite"></div><form class="f"><input aria-label="Message" placeholder="Type a message…" maxlength="4000"/><button type="submit">Send</button></form><div class="pw">Powered by Seseo</div></div>';
  document.body.appendChild(host);
  var $ = function (s) { return root.querySelector(s); };
  var btn = $(".b"), panel = $(".p"), list = $(".l"), form = $(".f"), input = $(".f input");
  function paint() {
    btn.style.background = color; $(".h").style.background = color; $(".f button").style.background = color;
    var you = root.querySelectorAll(".you"); for (var i = 0; i < you.length; i++) you[i].style.background = color;
  }
  function bubble(msg) {
    if (seen[msg.id]) return; seen[msg.id] = 1;
    var d = document.createElement("div");
    d.className = "m " + msg.from;
    d.textContent = msg.text;
    (msg.images || []).forEach(function (u) { var im = document.createElement("img"); im.className = "i"; im.src = u; im.alt = ""; d.appendChild(im); });
    list.appendChild(d);
    if (msg.buttons && msg.buttons.length && msg.from !== "you") {
      var k = document.createElement("div"); k.className = "k";
      msg.buttons.forEach(function (b) {
        var x = document.createElement("button"); x.type = "button"; x.textContent = b.title;
        x.onclick = function () { send(b.title, b.id); k.remove(); };
        k.appendChild(x);
      });
      list.appendChild(k);
    }
    list.scrollTop = list.scrollHeight; paint();
  }
  var typing = document.createElement("div"); typing.className = "t"; typing.textContent = "typing…";
  function poll() {
    fetch(api + "?visitor=" + visitor + (last ? "&after=" + encodeURIComponent(last) : ""), { credentials: "omit" })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j.config) { color = j.config.color || color; $(".ti").textContent = j.config.title || "Chat"; if (!list.childNodes.length && j.config.greeting) bubble({ id: "greet", from: "agent", text: j.config.greeting }); }
        (j.messages || []).forEach(function (m) { bubble(m); last = m.at; });
        if (j.typing) list.appendChild(typing); else if (typing.parentNode) typing.remove();
        paint();
      }).catch(function () {});
  }
  function send(text, buttonId) {
    if (!text && !buttonId) return;
    bubble({ id: "local" + Date.now(), from: "you", text: text });
    list.appendChild(typing);
    fetch(api, { method: "POST", headers: { "content-type": "application/json" }, credentials: "omit", body: JSON.stringify({ visitor: visitor, text: text, buttonId: buttonId, page: location.href.slice(0, 500) }) })
      .then(function () { setTimeout(poll, 800); }).catch(function () {});
  }
  // Our own messages come back from the server too: match them to the bubble already shown.
  var draw = bubble;
  bubble = function (m) {
    if (m.from === "you" && String(m.id).indexOf("local") !== 0 && !seen[m.id]) {
      var mine = root.querySelectorAll(".you");
      for (var i = 0; i < mine.length; i++) {
        if (mine[i].textContent === m.text && !mine[i].getAttribute("data-sid")) { mine[i].setAttribute("data-sid", m.id); seen[m.id] = 1; return; }
      }
    }
    draw(m);
  };
  btn.onclick = function () { open = !open; panel.classList.toggle("o", open); if (open) { poll(); input.focus(); timer = timer || setInterval(function () { if (open && document.visibilityState === "visible") poll(); }, 2500); } };
  $(".h button").onclick = function () { open = false; panel.classList.remove("o"); };
  form.onsubmit = function (e) { e.preventDefault(); var v = input.value.trim(); input.value = ""; send(v); };
  poll(); paint();
})();
