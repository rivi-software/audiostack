// Settings page of AudioStack Link. Plain JavaScript, no build step.
(function () {
  "use strict";

  const $ = (sel, root) => (root || document).querySelector(sel);
  const form = $("#settings");
  const field = (name) => form.elements[name];

  const METER_FLOOR = -60; // dB at the left edge of the meters
  const HOLD_MS = 1500;    // how long the peak marker stays

  let state = null;        // last /api/state response
  let devices = [];
  let dirty = false;       // the form has unsaved edits
  let lastLogSeq = 0;
  let events = null;
  let levelsAt = 0;

  // ---------- helpers ----------

  async function api(method, path, body) {
    const opts = { method, headers: {} };
    if (method !== "GET") {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body === undefined ? {} : body);
    }
    const res = await fetch(path, opts);
    let data = null;
    try { data = await res.json(); } catch (e) { /* no body */ }
    if (!res.ok) {
      throw new Error((data && data.error) || ("The program answered with an error (" + res.status + ")."));
    }
    return data;
  }

  function show(el, text, kind) {
    if (!text) { el.hidden = true; el.textContent = ""; return; }
    el.hidden = false;
    el.textContent = text;
    if (el.classList.contains("msg")) {
      el.classList.remove("ok", "err", "warn");
      if (kind) el.classList.add(kind);
    }
  }

  function duration(since) {
    if (!since) return "";
    let s = Math.max(0, Math.floor((Date.now() - new Date(since).getTime()) / 1000));
    const d = Math.floor(s / 86400); s -= d * 86400;
    const h = Math.floor(s / 3600); s -= h * 3600;
    const m = Math.floor(s / 60); s -= m * 60;
    const pad = (n) => String(n).padStart(2, "0");
    return (d > 0 ? d + " d " : "") + pad(h) + ":" + pad(m) + ":" + pad(s);
  }

  function codecLabel(id) {
    const c = state && state.codecs.find((x) => x.id === id);
    return c ? c.label.replace(/ \(.*\)$/, "") : id;
  }

  // ---------- status ----------

  const stateWords = {
    stopped: "Stopped",
    connecting: "Connecting",
    streaming: "On air",
    reconnecting: "Reconnecting",
    error: "Cannot start",
  };

  function renderStatus() {
    if (!state) return;
    const st = state.status;
    const card = $("#status-card");
    card.dataset.state = st.state;
    $("#state-pill").textContent = stateWords[st.state] || st.state;

    const colors = { streaming: "var(--ok)", connecting: "var(--warn)", reconnecting: "var(--warn)", error: "var(--bad)" };
    $("#brand-dot").style.background = colors[st.state] || "var(--idle)";
    document.title = (stateWords[st.state] || "") + " - AudioStack Link";

    const target = st.target || "the server";
    let text = "";
    switch (st.state) {
      case "stopped": text = state.ready ? "Not sending audio." : "Not set up yet."; break;
      case "connecting": text = "Connecting to " + target + "..."; break;
      case "streaming": text = "Sending audio to " + target; break;
      case "reconnecting": text = "Trying to reach " + target + "..."; break;
      case "error": text = "Something needs your attention."; break;
    }
    $("#state-text").textContent = text;
    renderSub();

    const showError = st.lastError && st.state !== "streaming" && st.state !== "stopped";
    show($("#last-error"), showError ? st.lastError : "");
    if (st.state === "stopped" && !state.ready && state.notReady) {
      show($("#last-error"), "");
      show($("#silence"), "To get started: " + lowerFirst(state.notReady));
    } else {
      renderSilence();
    }

    const btn = $("#toggle");
    btn.disabled = false;
    if (state.running) {
      btn.textContent = "Stop streaming";
      btn.className = "btn btn-stop";
    } else {
      btn.textContent = "Start streaming";
      btn.className = "btn btn-primary";
      btn.disabled = !state.ready;
    }

    if (st.state === "stopped") setLevels(null);
    renderHealth();
    renderRecording();
  }

  function lowerFirst(s) { return s ? s.charAt(0).toLowerCase() + s.slice(1) : s; }

  function renderSub() {
    if (!state) return;
    const st = state.status;
    const parts = [];
    if (st.name) parts.push(st.name);
    if (st.deviceName) parts.push(st.deviceName);
    if (st.codec) {
      const c = state.codecs.find((x) => x.id === st.codec);
      parts.push(codecLabel(st.codec) + (c && c.lossless ? "" : " " + st.bitrateKbps + " kbit/s"));
    }
    if (st.state === "streaming" && st.connectedSince) parts.push("connected for " + duration(st.connectedSince));
    if (st.reconnects > 0 && st.state !== "stopped") {
      parts.push(st.reconnects + (st.reconnects === 1 ? " reconnect" : " reconnects"));
    }
    $("#state-sub").textContent = parts.join("  ·  ");
  }

  function renderSilence() {
    const st = state.status;
    if (st.state === "streaming" && st.silent) {
      show($("#silence"), "No audio on the input for " + duration(st.silentSince) + ". Check the mixer output and the cable.");
    } else {
      show($("#silence"), "");
    }
  }

  // ---------- connection health ----------

  const qualityWords = { good: "Good", unsteady: "Unsteady", poor: "Poor" };
  const qualityHints = {
    unsteady: "The line had trouble in the last 10 minutes. If it keeps happening, raise the latency.",
    poor: "The line is struggling. Raise the latency (for example to 800 ms), choose a lower bitrate, or have the internet line checked for packet loss.",
  };

  function bytes(n) {
    if (n >= 1e9) return (n / 1e9).toFixed(1) + " GB";
    if (n >= 1e6) return (n / 1e6).toFixed(1) + " MB";
    if (n >= 1e3) return Math.round(n / 1e3) + " kB";
    return n + " B";
  }

  function ms(n) {
    if (n <= 0) return "none";
    return n < 1000 ? n + " ms" : (n / 1000).toFixed(1) + " s";
  }

  function clock(t) {
    return new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  function renderHealth() {
    const card = $("#health-card");
    if (!state || !state.running) { card.hidden = true; return; }
    card.hidden = false;
    const st = state.status;
    const h = st.health || {};
    const pill = $("#quality");
    pill.dataset.quality = h.quality || "";
    pill.textContent = qualityWords[h.quality] || "-";
    show($("#quality-hint"), qualityHints[h.quality] || "");

    const live = st.state === "streaming";
    $("#h-rate").textContent = live && h.sendKbps ? h.sendKbps + " kbit/s" : "-";
    $("#h-onair").textContent = h.runningMs > 0 ? Math.min(100, (100 * h.onAirMs) / h.runningMs).toFixed(1) + " %" : "-";
    $("#h-dropped").textContent = ms(h.droppedMs || 0) + (h.drops > 1 ? " in " + h.drops + " gaps" : "");
    $("#h-sent").textContent = bytes(h.sentBytes || 0);

    drawGraph(h.rates || [], st.bitrateKbps);

    const list = $("#h-events");
    list.textContent = "";
    (h.events || []).forEach((ev) => {
      const li = document.createElement("li");
      const t = document.createElement("span");
      t.className = "t";
      t.textContent = clock(ev.at);
      const k = document.createElement("span");
      k.className = "k " + ev.kind;
      const x = document.createElement("span");
      x.textContent = ev.text;
      li.append(t, k, x);
      list.appendChild(li);
    });
  }

  // drawGraph shows the send rate of the last two minutes, one bar per
  // second, against the bitrate that was chosen.
  function drawGraph(rates, expected) {
    const canvas = $("#h-graph");
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const slots = 120;
    const top = Math.max(expected * 1.5, ...rates, 1);
    const bw = w / slots;
    const y = (v) => h - 4 - (v / top) * (h - 8);
    const css = getComputedStyle(document.documentElement);
    rates.forEach((v, i) => {
      const x = (slots - rates.length + i) * bw;
      const low = expected && v < expected * 0.8;
      ctx.fillStyle = low ? css.getPropertyValue("--warn") : css.getPropertyValue("--accent");
      ctx.fillRect(x + 0.5, y(v), Math.max(1, bw - 1), h - 4 - y(v));
    });
    if (expected) {
      ctx.strokeStyle = "rgba(230,233,238,0.35)";
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, Math.round(y(expected)) + 0.5);
      ctx.lineTo(w, Math.round(y(expected)) + 0.5);
      ctx.stroke();
      ctx.setLineDash([]);
      $("#h-graph-note").textContent = "dashed: " + expected + " kbit/s chosen";
    }
  }

  // ---------- recording ----------

  function renderRecording() {
    if (!state) return;
    const r = state.status.recording || {};
    const c = state.config;
    const dot = $("#rec-dot");
    dot.className = "rec-dot";
    let line;
    if (!c.recordEnabled) {
      line = "Off.";
    } else if (!state.running) {
      line = "Starts together with the stream.";
    } else if (r.error) {
      dot.classList.add("warn");
      line = r.error;
    } else if (r.active) {
      dot.classList.add("on");
      line = "Recording" + (r.file ? " to " + r.file : "") + (r.freeBytes > 0 ? "  ·  " + bytes(r.freeBytes) + " free" : "");
    } else {
      line = "Waiting for audio from the device.";
    }
    $("#rec-line").textContent = line;
    $("#open-rec").hidden = !state.canOpen;
  }

  $("#open-rec").addEventListener("click", async () => {
    try {
      await api("POST", "/api/recordings/open");
      show($("#rec-msg"), "");
    } catch (err) {
      show($("#rec-msg"), err.message, "err");
    }
  });

  // ---------- input processing ----------
  // These apply at once, without the Save button: they are adjusted while
  // watching the meters.

  const gain = $("#gain"), channels = $("#channels"), limiter = $("#limiter");
  let processingTimer = 0;

  function fillProcessing() {
    gain.min = state.minGainDb;
    gain.max = state.maxGainDb;
    gain.value = state.config.inputGainDb;
    channels.value = state.config.channels || "stereo";
    limiter.checked = !!state.config.limiter;
    showGain();
  }

  function showGain() {
    const v = parseFloat(gain.value) || 0;
    $("#gain-out").textContent = (v > 0 ? "+" : "") + v.toFixed(1) + " dB";
  }

  async function saveProcessing() {
    clearTimeout(processingTimer);
    try {
      const next = await api("PUT", "/api/config", {
        inputGainDb: parseFloat(gain.value) || 0,
        channels: channels.value,
        limiter: limiter.checked,
      });
      state.config.inputGainDb = next.config.inputGainDb;
      state.config.channels = next.config.channels;
      state.config.limiter = next.config.limiter;
      show($("#processing-msg"), "");
    } catch (err) {
      show($("#processing-msg"), err.message, "err");
    }
  }

  [gain, channels, limiter].forEach((el) => {
    // Not part of the form that the Save button saves.
    el.addEventListener("input", (ev) => {
      ev.stopPropagation();
      if (el === gain) {
        showGain();
        clearTimeout(processingTimer);
        processingTimer = setTimeout(saveProcessing, 150);
      }
    });
    el.addEventListener("change", saveProcessing);
  });

  // ---------- meters ----------

  const meters = {};
  document.querySelectorAll(".meter").forEach((el) => {
    meters[el.dataset.ch] = { fill: $(".fill", el), hold: $(".hold", el), db: $(".db", el), peak: -Infinity, peakAt: 0 };
  });

  (function buildScale() {
    const scale = $("#scale");
    [-60, -48, -36, -24, -18, -12, -6, 0].forEach((db) => {
      const span = document.createElement("span");
      span.textContent = db === 0 ? "0 dBFS" : String(db);
      span.style.left = pct(db) + "%";
      scale.appendChild(span);
    });
  })();

  function pct(db) {
    return Math.max(0, Math.min(100, ((db - METER_FLOOR) / -METER_FLOOR) * 100));
  }

  function setMeter(m, peak) {
    const now = performance.now();
    if (peak === null) {
      m.fill.style.clipPath = "inset(0 100% 0 0)";
      m.hold.style.opacity = "0";
      m.db.textContent = "-∞";
      m.peak = -Infinity;
      return;
    }
    m.fill.style.clipPath = "inset(0 " + (100 - pct(peak)) + "% 0 0)";
    if (peak >= m.peak || now - m.peakAt > HOLD_MS) { m.peak = peak; m.peakAt = now; }
    m.hold.style.left = "calc(" + pct(m.peak) + "% - 1px)";
    m.hold.style.opacity = m.peak > METER_FLOOR ? "0.85" : "0";
    m.db.textContent = peak <= -119 ? "-∞" : peak.toFixed(1) + " dB";
  }

  function setLevels(lv) {
    setMeter(meters.L, lv ? lv.peakL : null);
    setMeter(meters.R, lv ? lv.peakR : null);
    levelsAt = lv ? performance.now() : 0;
  }

  // ---------- form ----------

  function fillSelect(sel, options, value) {
    sel.textContent = "";
    options.forEach((o) => {
      const opt = document.createElement("option");
      opt.value = String(o.value);
      opt.textContent = o.label;
      sel.appendChild(opt);
    });
    sel.value = String(value);
  }

  function fillBitrates(codecId, value) {
    const c = state.codecs.find((x) => x.id === codecId) || state.codecs[0];
    const sel = field("bitrateKbps");
    if (c.lossless) {
      fillSelect(sel, [{ value: c.defaultKbps, label: "about " + c.defaultKbps + " kbit/s" }], c.defaultKbps);
      sel.disabled = true;
    } else {
      const v = c.bitrates.includes(value) ? value : c.defaultKbps;
      fillSelect(sel, c.bitrates.map((b) => ({ value: b, label: b + " kbit/s" })), v);
      sel.disabled = false;
    }
    show($("#codec-msg"), c.experimental
      ? "Experimental: uncompressed audio needs about 1.6 Mbit/s of steady upload. Check with whoever runs the server that this input accepts it."
      : "", "warn");
  }

  function fillDevices(selected, selectedName) {
    const opts = [{ value: "", label: "Choose a device..." }].concat(devices.map((d) => ({ value: d.id, label: d.name })));
    if (selected && !devices.some((d) => d.id === selected)) {
      opts.push({ value: selected, label: (selectedName || selected) + " (not found right now)" });
    }
    fillSelect(field("device"), opts, selected || "");
  }

  function fillForm() {
    const c = state.config;
    field("name").value = c.name || "";
    field("host").value = c.host || "";
    field("port").value = c.port || "";
    field("latencyMs").value = c.latencyMs;
    field("streamId").value = c.streamId || "";
    field("passphrase").value = "";
    field("passphrase").placeholder = c.passphraseSet ? "Saved. Type to replace it." : "10 to 79 characters";
    fillSelect(field("codec"), state.codecs.map((x) => ({ value: x.id, label: x.label + (x.experimental ? " (experimental)" : "") })), c.codec);
    fillBitrates(c.codec, c.bitrateKbps);
    fillDevices(c.device, c.deviceName);
    field("autoStart").checked = !!c.autoStart;
    field("silenceSeconds").value = c.silenceSeconds;
    field("silenceThresholdDb").value = c.silenceThresholdDb;
    field("recordEnabled").checked = !!c.recordEnabled;
    field("recordDir").value = c.recordDir || "";
    field("recordDir").placeholder = state.defaultRecordDir;
    // The service records as SYSTEM: only an administrator picks the folder.
    field("recordDir").disabled = state.mode === "service";
    field("recordDir").title = state.mode === "service" ? "An administrator sets this in config.json while the service is installed." : "";
    field("recordFormat").value = c.recordFormat;
    const seg = field("recordSegmentMinutes");
    if (![...seg.options].some((o) => o.value === String(c.recordSegmentMinutes))) {
      const opt = document.createElement("option");
      opt.value = String(c.recordSegmentMinutes);
      opt.textContent = c.recordSegmentMinutes + " minutes";
      seg.appendChild(opt);
    }
    seg.value = String(c.recordSegmentMinutes);
    field("recordKeepDays").value = c.recordKeepDays;
    fillProcessing();
    dirty = false;
  }

  function renderStatic() {
    const row = $("#startwithos-row");
    row.hidden = !state.startWithOS.supported;
    $("#startwithos").checked = !!state.startWithOS.enabled;

    const ff = state.ffmpeg;
    show($("#ffmpeg-problem"), ff.problem || "");

    $("#startwithos-label").textContent = state.os === "darwin"
      ? "Open this program when I log in to the Mac"
      : "Start this program when I sign in to Windows";
    const modes = { tray: state.os === "darwin" ? "menu bar app" : "tray program", service: "Windows service", console: "console" };
    $("#meta").textContent = "v" + state.version + " · " + (modes[state.mode] || state.mode);
    $("#foot-info").textContent = "Settings file: " + state.configPath + (ff.version ? "   ·   ffmpeg " + ff.version : "");
  }

  function applyState(next, refill) {
    state = next;
    renderStatic();
    renderStatus();
    if (refill || !dirty) fillForm();
  }

  form.addEventListener("input", () => { dirty = true; show($("#save-msg"), ""); });
  field("codec").addEventListener("change", () => fillBitrates(field("codec").value, 0));

  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const dev = devices.find((d) => d.id === field("device").value);
    const body = {
      name: field("name").value.trim(),
      host: field("host").value.trim(),
      port: parseInt(field("port").value, 10) || 0,
      latencyMs: parseInt(field("latencyMs").value, 10) || 0,
      streamId: field("streamId").value.trim(),
      device: field("device").value,
      codec: field("codec").value,
      bitrateKbps: parseInt(field("bitrateKbps").value, 10) || 0,
      autoStart: field("autoStart").checked,
      silenceSeconds: parseInt(field("silenceSeconds").value, 10) || 0,
      silenceThresholdDb: parseFloat(field("silenceThresholdDb").value) || -50,
      recordEnabled: field("recordEnabled").checked,
      recordDir: field("recordDir").value.trim(),
      recordFormat: field("recordFormat").value,
      recordSegmentMinutes: parseInt(field("recordSegmentMinutes").value, 10) || 60,
      recordKeepDays: Math.max(0, parseInt(field("recordKeepDays").value, 10) || 0),
    };
    if (dev) body.deviceName = dev.name;
    if (field("passphrase").value) body.passphrase = field("passphrase").value;
    const msg = $("#save-msg");
    $("#save").disabled = true;
    try {
      const next = await api("PUT", "/api/config", body);
      applyState(next, true);
      show(msg, changeWords[next.change] || "Saved.", "ok");
    } catch (err) {
      show(msg, err.message, "err");
    } finally {
      $("#save").disabled = false;
    }
  });

  // What a save did to a running stream, see engine.Change.
  const changeWords = {
    live: "Saved.",
    recorder: "Saved. The recording continues in a new file.",
    reconnect: "Saved. The stream reconnects with the new settings; the recording goes on.",
    restart: "Saved. Starting again with the new settings.",
  };

  async function doImport(text) {
    const msg = $("#import-msg");
    if (!text.trim()) { show(msg, "Paste an srt:// address first, or open a connection file.", "err"); return; }
    if (dirty && !window.confirm("Importing replaces the server settings and drops your unsaved changes. Continue?")) return;
    try {
      applyState(await api("POST", "/api/import", { text }), true);
      $("#import-text").value = "";
      show(msg, state.config.device
        ? "Imported."
        : "Imported. Now choose the input device, save, and press Start streaming.", "ok");
    } catch (err) {
      show(msg, err.message, "err");
    }
  }

  $("#import-btn").addEventListener("click", () => doImport($("#import-text").value));
  $("#import-text").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); doImport($("#import-text").value); }
  });
  $("#import-text").addEventListener("input", (ev) => ev.stopPropagation()); // not part of the saved form
  $("#import-file").addEventListener("change", async (ev) => {
    const file = ev.target.files[0];
    ev.target.value = "";
    if (file) doImport(await file.text());
  });

  async function loadDevices(refresh) {
    const btn = $("#refresh-devices");
    btn.disabled = true;
    try {
      const res = await api("GET", "/api/devices" + (refresh ? "?refresh=1" : ""));
      devices = res.devices || [];
      show($("#device-msg"), res.error || "", "err");
      const keep = dirty ? field("device").value : state.config.device;
      fillDevices(keep, state.config.deviceName);
    } catch (err) {
      show($("#device-msg"), err.message, "err");
    } finally {
      btn.disabled = false;
    }
  }
  $("#refresh-devices").addEventListener("click", () => loadDevices(true));

  $("#toggle").addEventListener("click", async () => {
    const btn = $("#toggle");
    btn.disabled = true;
    try {
      applyState(await api("POST", state.running ? "/api/stop" : "/api/start"), false);
    } catch (err) {
      show($("#last-error"), err.message);
      btn.disabled = false;
    }
  });

  $("#startwithos").addEventListener("input", (ev) => ev.stopPropagation());
  $("#startwithos").addEventListener("change", async (ev) => {
    try {
      applyState(await api("PUT", "/api/startwithos", { enabled: ev.target.checked }), false);
    } catch (err) {
      ev.target.checked = !ev.target.checked;
      window.alert(err.message);
    }
  });

  // ---------- log ----------

  const logEl = $("#log");
  function appendLog(lines) {
    if (!lines || !lines.length) return;
    const stick = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 30;
    lines.forEach((l) => {
      if (l.seq <= lastLogSeq) return;
      lastLogSeq = l.seq;
      const row = document.createElement("div");
      if (l.src === "ffmpeg") row.className = "ff";
      const t = document.createElement("span");
      t.className = "t";
      t.textContent = new Date(l.time).toLocaleTimeString() + "  ";
      row.appendChild(t);
      row.appendChild(document.createTextNode(l.text));
      logEl.appendChild(row);
    });
    while (logEl.childNodes.length > 500) logEl.removeChild(logEl.firstChild);
    if (stick) logEl.scrollTop = logEl.scrollHeight;
  }

  // ---------- live updates ----------

  function connectEvents() {
    if (events) events.close();
    events = new EventSource("/api/events?logAfter=" + lastLogSeq);
    events.addEventListener("open", () => { $("#offline").hidden = true; });
    events.addEventListener("status", (ev) => {
      if (!state) return;
      const st = JSON.parse(ev.data);
      state.running = st.running;
      state.status = st;
      renderStatus();
    });
    events.addEventListener("levels", (ev) => {
      if (state && state.status.state !== "stopped") setLevels(JSON.parse(ev.data));
    });
    events.addEventListener("log", (ev) => appendLog(JSON.parse(ev.data)));
    events.addEventListener("error", () => {
      // EventSource reconnects by itself. Tell the user meanwhile.
      $("#offline").hidden = false;
      setLevels(null);
    });
  }

  setInterval(() => {
    if (!state) return;
    renderSub();
    if (state.status.state === "streaming" && state.status.silent) renderSilence();
    // Levels stopped arriving: do not leave a frozen meter on screen.
    if (levelsAt && performance.now() - levelsAt > 1500) setLevels(null);
  }, 1000);

  window.addEventListener("resize", () => renderHealth());

  async function start() {
    try {
      applyState(await api("GET", "/api/state"), true);
      const logs = await api("GET", "/api/logs");
      appendLog(logs.lines);
      logEl.scrollTop = logEl.scrollHeight;
      connectEvents();
      loadDevices(false);
    } catch (err) {
      $("#offline").hidden = false;
      setTimeout(start, 2000);
    }
  }
  start();
})();
