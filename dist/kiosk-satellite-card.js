// Kiosk Satellite: a single Lovelace card that renders a full-screen wall-tablet dashboard.
//
// Layout follows a two-step "target area -> target action" flow: a sidebar of rooms (from Home
// Assistant areas), a Home hub, one shared layout for every room, a Scenes page and a Music page.
// The whole UI is drawn on a fixed 1024x640 design canvas and scaled with CSS `zoom` to whatever
// the card is given, so every size below is in design pixels.
//
// Alarms and timers are local to the tablet (localStorage) and ring through Web Audio, because
// "rings on this tablet" is the point of them; nothing about them is stored in Home Assistant.

// The ?v= must equal VERSION: without it a browser keeps a cached icons.js after a deploy and new
// icons render as the fallback. tools/deploy.sh refuses to run when they differ.
import { ICONS } from "./icons.js?v=2026.12.10.2";

const VERSION = "2026.12.10.2";
const DESIGN_W = 1024;
const SS_WAKE_START = ["pointerdown", "touchstart", "mousedown"];
const SS_WAKE_END = ["pointerup", "pointercancel", "touchend", "touchcancel", "mouseup"];
const DESIGN_H = 640;
const LS = "kiosk-satellite.";
const MAX_ALARMS = 3;
const MAX_TIMERS = 3;

const AREA_ICONS = [
  [/living|lounge|family/, "sofa"],
  [/kitchen/, "utensils"],
  [/dining/, "armchair"],
  [/office|study|desk/, "monitor"],
  [/guest/, "bed-single"],
  [/primary|master|bed/, "bed-double"],
  [/bath/, "bath"],
  [/entry|hall|foyer/, "door-open"],
  [/courtyard|garden|yard|patio/, "trees"],
  [/outdoor_kitchen|grill|bbq/, "flame"],
  [/outside|exterior|front/, "fence"],
  [/gym|studio/, "dumbbell"],
  [/garage/, "car"],
];

// US EPA AQI bands, the same colours as the Clock dashboard's AQI widget.
const AQI_BANDS = [[50, "#66bb6a"], [100, "#fdd835"], [150, "#ff9800"], [200, "#ef5350"], [300, "#ab47bc"], [Infinity, "#b71c1c"]];

const WEATHER = {
  "clear-night": ["moon", "Clear", "#c7d2fe"],
  cloudy: ["cloud", "Cloudy", "#cbd5e1"],
  exceptional: ["cloud", "Unusual", "#cbd5e1"],
  fog: ["cloud-fog", "Fog", "#cbd5e1"],
  hail: ["cloud-drizzle", "Hail", "#bae6fd"],
  lightning: ["cloud-lightning", "Storms", "#fde68a"],
  "lightning-rainy": ["cloud-lightning", "Storms", "#fde68a"],
  partlycloudy: ["cloud-sun", "Partly cloudy", "#fcd34d"],
  pouring: ["cloud-rain", "Pouring", "#7dd3fc"],
  rainy: ["cloud-rain", "Rain", "#7dd3fc"],
  snowy: ["cloud-snow", "Snow", "#e0f2fe"],
  "snowy-rainy": ["cloud-snow", "Sleet", "#e0f2fe"],
  sunny: ["sun", "Sunny", "#fbbf24"],
  windy: ["wind", "Windy", "#cbd5e1"],
  "windy-variant": ["wind", "Windy", "#cbd5e1"],
};

const HVAC_LABEL = { off: "Off", heat: "Heat", cool: "Cool", heat_cool: "Auto", auto: "Auto", dry: "Dry", fan_only: "Fan" };

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const ic = (name, cls = "") =>
  `<svg class="i ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ICONS.house}</svg>`;

const lsGet = (k, d) => {
  try {
    const v = localStorage.getItem(LS + k);
    return v == null ? d : JSON.parse(v);
  } catch {
    return d;
  }
};
const lsSet = (k, v) => {
  try {
    localStorage.setItem(LS + k, JSON.stringify(v));
  } catch {
    /* private mode or blocked storage: settings just do not persist */
  }
};

const uid = () => Math.random().toString(36).slice(2, 9);
const pad2 = (n) => String(n).padStart(2, "0");

class KioskSatelliteCard extends HTMLElement {
  static getStubConfig() {
    return { title: "Home Control" };
  }

  setConfig(config) {
    this._config = { title: "Home Control", ...config };
    this._view = this._view || "home";
    this._modal = null;
    this._used = new Set();
    this._alarms = lsGet("alarms", []);
    this._timers = lsGet("timers", []);
    this._prefs = { hiddenRooms: [], ssDelay: 5, ssMode: "blank", ...lsGet("prefs", {}) };
    this._customMinutes = 10;
    this._musicPlayer = lsGet("musicPlayer", null);
    this._render();
  }

  set hass(hass) {
    const old = this._hass;
    this._hass = hass;
    if (!old) {
      this._subscribeForecasts();
      this._render();
      return;
    }
    if (this._holdRender || this._holdSelect) return;
    for (const id of this._used) {
      if (old.states[id] !== hass.states[id]) {
        this._render();
        return;
      }
    }
  }

  getCardSize() {
    return 12;
  }

  connectedCallback() {
    this._tick = setInterval(() => this._onTick(), 1000);
    this._ro = new ResizeObserver(() => this._fit());
    this._ro.observe(this);
    window.addEventListener("resize", (this._onResize = () => this._fit()));
    this._loadFont();
    this._initBattery();
    if (this._hass) this._subscribeForecasts();
    // Screen saver, after Homie's: any touch, key or wheel restarts the idle countdown.
    this._onActivity = () => this._ssArm();
    for (const t of ["pointerdown", "pointermove", "keydown", "wheel"]) window.addEventListener(t, this._onActivity, { passive: true, capture: true });
    for (const t of SS_WAKE_START) window.addEventListener(t, this._onWakeStart, { passive: true, capture: true });
    for (const t of SS_WAKE_END) window.addEventListener(t, this._onWakeEnd, { passive: true, capture: true });
    window.addEventListener("click", this._onSwallowClick, { capture: true });
    this._ssArm();
  }

  // Waking follows Homie, which works on the TSW-1060: the first touch anywhere wakes the screen,
  // whatever event the panel's browser sends for it. A click on the overlay alone did not wake
  // the TSW. The dashboard comes back when the finger lifts, and clicks in the next 600 ms are
  // swallowed, so the waking tap cannot press the button that appears under it.
  _onWakeStart = () => {
    if (!this._dim || this._waking) return;
    this._waking = true;
    this._wakeTimer = setTimeout(this._onWakeEnd, 800);
  };

  _onWakeEnd = () => {
    if (!this._waking) return;
    this._waking = false;
    clearTimeout(this._wakeTimer);
    this._swallowUntil = Date.now() + 600;
    this._actions.undim.call(this);
  };

  _onSwallowClick = (e) => {
    if (Date.now() < (this._swallowUntil || 0)) {
      e.stopPropagation();
      e.preventDefault();
    }
  };

  _ssArm() {
    clearTimeout(this._ssTimer);
    if (this._dim || !this._prefs.ssDelay) return;
    this._ssTimer = setTimeout(() => {
      if (this._ringing || this._holdRender || this._holdSelect) return this._ssArm();
      this._dim = this._prefs.ssMode === "clock" ? "clock" : "blank";
      this._modal = null;
      this._render();
    }, this._prefs.ssDelay * 60000);
  }

  disconnectedCallback() {
    clearInterval(this._tick);
    this._ro?.disconnect();
    window.removeEventListener("resize", this._onResize);
    this._unsubForecasts();
    this._stopRinging();
    clearTimeout(this._ssTimer);
    for (const t of ["pointerdown", "pointermove", "keydown", "wheel"]) window.removeEventListener(t, this._onActivity, { capture: true });
    for (const t of SS_WAKE_START) window.removeEventListener(t, this._onWakeStart, { capture: true });
    for (const t of SS_WAKE_END) window.removeEventListener(t, this._onWakeEnd, { capture: true });
    window.removeEventListener("click", this._onSwallowClick, { capture: true });
    clearTimeout(this._wakeTimer);
  }

  // ---------------------------------------------------------------- setup

  _loadFont() {
    // @font-face does not work from inside a shadow root, so the font link goes in the document.
    if (document.getElementById("kiosk-satellite-font")) return;
    const l = document.createElement("link");
    l.id = "kiosk-satellite-font";
    l.rel = "stylesheet";
    l.href = "https://fonts.googleapis.com/css2?family=Goudy+Bookletter+1911&display=swap";
    document.head.appendChild(l);
  }

  async _initBattery() {
    if (this._batteryInit || !navigator.getBattery) return;
    this._batteryInit = true;
    try {
      const b = await navigator.getBattery();
      const upd = () => {
        this._battery = { level: Math.round(b.level * 100), charging: b.charging };
        this._paintBattery();
      };
      b.addEventListener("levelchange", upd);
      b.addEventListener("chargingchange", upd);
      upd();
    } catch {
      /* not exposed by this browser; the battery readout stays hidden */
    }
  }

  async _subscribeForecasts() {
    const w = this._weatherId();
    if (!this._hass || !w || this._forecastFor === w) return;
    this._unsubForecasts();
    this._forecastFor = w;
    const sub = (type) =>
      this._hass.connection
        .subscribeMessage(
          (ev) => {
            this[`_${type}`] = ev.forecast || [];
            this._render();
          },
          { type: "weather/subscribe_forecast", entity_id: w, forecast_type: type },
        )
        .catch(() => null);
    this._unsubs = await Promise.all([sub("daily"), sub("hourly")]);
  }

  _unsubForecasts() {
    (this._unsubs || []).forEach((u) => u && u());
    this._unsubs = [];
    this._forecastFor = null;
  }

  _fit() {
    const root = this.shadowRoot?.querySelector(".stage");
    if (!root) return;
    const top = this.getBoundingClientRect().top + window.scrollY;
    const w = this.clientWidth || window.innerWidth;
    const h = Math.max(400, window.innerHeight - Math.max(0, top));
    const z = Math.min(w / DESIGN_W, h / DESIGN_H);
    this.style.height = `${h}px`;
    root.style.zoom = z;
    root.style.width = `${w / z}px`;
    root.style.height = `${h / z}px`;
    // Rows shrink to fit first, then switch to compact rows; only a list that still overflows gets
    // the fade and a visible scrollbar.
    const list = root.querySelector(".nav-list");
    if (list) {
      const over = () => list.scrollHeight > list.clientHeight + 1;
      list.classList.remove("compact", "overflow");
      if (over()) list.classList.add("compact");
      if (over()) list.classList.add("overflow");
    }
  }

  // ---------------------------------------------------------------- state helpers

  _st(id) {
    if (!id) return undefined;
    this._used.add(id);
    return this._hass?.states[id];
  }

  _name(id) {
    const s = this._st(id);
    const ov = this._config.names?.[id];
    if (ov) return ov;
    const n = s?.attributes.friendly_name || id;
    const areaName = this._areaName(this._areaOf(id));
    // Crestron loads are named "<Area> <Load>"; inside a room the area prefix is noise.
    return areaName && n.startsWith(areaName + " ") ? n.slice(areaName.length + 1) : n;
  }

  _areaOf(id) {
    const e = this._hass?.entities?.[id];
    if (!e) return null;
    return e.area_id || this._hass.devices?.[e.device_id]?.area_id || null;
  }

  _areaName(a) {
    return a ? this._hass?.areas?.[a]?.name || a : "";
  }

  _visible(id) {
    const e = this._hass?.entities?.[id];
    if (!e || e.hidden || e.entity_category) return false;
    return !(this._config.exclude || []).includes(id);
  }

  _isOn(s) {
    return s && ["on", "open", "playing", "unlocked", "heat", "cool", "heat_cool"].includes(s.state);
  }

  _unavail(s) {
    return !s || s.state === "unavailable" || s.state === "unknown";
  }

  _entitiesIn(area) {
    const out = [];
    for (const id of Object.keys(this._hass?.entities || {})) {
      if (this._areaOf(id) === area && this._visible(id) && this._hass.states[id]) out.push(id);
    }
    return out.sort((a, b) => this._name(a).localeCompare(this._name(b)));
  }

  _rooms() {
    const areas = this._hass?.areas || {};
    let ids = this._config.rooms;
    if (!ids) {
      ids = Object.keys(areas).filter((a) => this._entitiesIn(a).some((e) => e.startsWith("light.")));
      ids.sort((a, b) => this._areaName(a).localeCompare(this._areaName(b)));
    }
    return ids.filter((a) => areas[a] && !this._prefs.hiddenRooms.includes(a));
  }

  _areaIcon(a) {
    const key = `${a} ${this._areaName(a)}`.toLowerCase().replace(/\s+/g, "_");
    return (this._config.room_icons || {})[a] || AREA_ICONS.find(([re]) => re.test(key))?.[1] || "house";
  }

  _isGroup(s) {
    return Array.isArray(s?.attributes?.entity_id);
  }

  _allLights() {
    return Object.keys(this._hass?.states || {}).filter((id) => {
      if (!id.startsWith("light.") || !this._visible(id)) return false;
      const s = this._st(id);
      return !this._isGroup(s) && this._areaOf(id);
    });
  }

  _weatherId() {
    if (this._config.weather) return this._config.weather;
    return Object.keys(this._hass?.states || {}).find((id) => id.startsWith("weather."));
  }

  _maPlayers() {
    const cfg = this._config.music?.players;
    const ids = cfg || Object.keys(this._hass?.states || {}).filter((id) => {
      const s = this._hass.states[id];
      return id.startsWith("media_player.") && s.attributes.app_id === "music_assistant";
    });
    return ids.filter((id) => !this._unavail(this._st(id)) || cfg);
  }

  _activePlayer() {
    const players = this._maPlayers();
    if (this._musicPlayer && players.includes(this._musicPlayer)) return this._musicPlayer;
    const playing = players.find((p) => this._st(p)?.state === "playing");
    return playing || this._config.music?.default_player || players[0];
  }

  _fmtTemp(v, unit) {
    if (v == null || v === "" || isNaN(Number(v))) return "--";
    const n = Number(v);
    return unit === "°F" || unit === "F" ? `${Math.round(n)}°` : `${n.toFixed(1)}°`;
  }

  _hour12() {
    if (this._prefs.clock24 != null) return !this._prefs.clock24;
    const tf = this._hass?.locale?.time_format;
    if (tf === "12") return true;
    if (tf === "24") return false;
    return new Intl.DateTimeFormat(this._hass?.locale?.language || undefined, { hour: "numeric" }).resolvedOptions().hour12;
  }

  _clockHTML(d) {
    const t = this._fmtTime(d);
    return this._hour12() ? `${t}<span class="ampm">${d.getHours() >= 12 ? "PM" : "AM"}</span>` : t;
  }

  _fmtTime(d, withSuffix = false) {
    const h12 = this._hour12();
    let h = d.getHours();
    const m = pad2(d.getMinutes());
    if (!h12) return `${pad2(h)}:${m}`;
    const suf = h >= 12 ? "PM" : "AM";
    h = h % 12 || 12;
    return withSuffix ? `${h}:${m} ${suf}` : `${h}:${m}`;
  }

  _call(domain, service, data = {}, target) {
    return this._hass.callService(domain, service, data, target).catch((err) => {
      this._toast(err?.message || `${domain}.${service} failed`);
    });
  }

  _moreInfo(entityId) {
    this.dispatchEvent(new CustomEvent("hass-more-info", { bubbles: true, composed: true, detail: { entityId } }));
  }

  _toast(message) {
    this.dispatchEvent(new CustomEvent("hass-notification", { bubbles: true, composed: true, detail: { message } }));
  }

  // ---------------------------------------------------------------- rendering

  _render() {
    if (!this._config || !this._hass) return;
    if (!this.shadowRoot) {
      this.attachShadow({ mode: "open" });
      this.shadowRoot.addEventListener("click", (e) => this._onClick(e));
      this.shadowRoot.addEventListener("input", (e) => this._onInput(e));
      this.shadowRoot.addEventListener("change", (e) => this._onChange(e));
      this.shadowRoot.addEventListener("pointerdown", (e) => {
        if (e.target.matches?.("input[type=range]")) this._holdRender = true;
      });
      const release = () => {
        if (!this._holdRender) return;
        this._holdRender = false;
        setTimeout(() => this._render(), 400);
      };
      window.addEventListener("pointerup", release);
      window.addEventListener("pointercancel", release);
      // A repaint would close an open source picker, so hold repaints while a <select> has focus.
      this.shadowRoot.addEventListener("focusin", (e) => {
        if (e.target.tagName === "SELECT") this._holdSelect = true;
      });
      this.shadowRoot.addEventListener("focusout", (e) => {
        if (e.target.tagName !== "SELECT") return;
        this._holdSelect = false;
        setTimeout(() => this._render(), 100);
      });
    }
    // While dimmed the dashboard is not rendered at all: backdrop-filter layers composite above an
    // overlay in Chromium, and an empty stage also costs the tablet nothing to keep on screen.
    // A full repaint would drop focus and an in-flight drag, so skip it while a slider is held.
    if (this._holdRender || this._holdSelect) return;
    this._used = new Set();
    const music = this._view === "music";
    const modal = this._modal ? this._renderModal() : "";
    const html = `
      <style>${STYLES}</style>
      <div class="stage ${music ? "music-mode" : ""} ${this._dim ? "dimmed" : ""}">
        <div class="bg"></div>
        ${this._dim ? "" : `<div class="app">
          ${this._renderSidebar()}
          <main class="main">${this._renderView()}</main>
        </div>`}
        ${modal}
        ${this._ringing ? this._renderRinging() : ""}
        ${this._dim === "blank" ? `<button class="dim-overlay blank" data-action="undim" aria-label="Tap to wake"></button>`
          : this._dim ? `<button class="dim-overlay" data-action="undim"><span data-clock="big">${this._clockHTML(new Date())}</span><small>Tap to wake</small></button>` : ""}
      </div>`;
    // Rewriting the markup resets the room list to the top, which would undo a scroll on every
    // state update, so carry its position across.
    const scrolled = this.shadowRoot.querySelector(".nav-list")?.scrollTop || 0;
    // An open modal whose markup has not changed keeps its old nodes. Rebuilding it on every
    // state update reloaded the browse grid's images and reset its scroll, and the plugs' power
    // sensors alone trigger a repaint about once a second.
    const keep = modal && modal === this._modalHTML ? this.shadowRoot.querySelector(".scrim") : null;
    const modalScroll = keep?.querySelector(".modal")?.scrollTop || 0;
    this.shadowRoot.innerHTML = html;
    if (keep) this.shadowRoot.querySelector(".scrim").replaceWith(keep);
    // The entry animation plays once per opening. Re-inserted or rebuilt, a modal would replay it
    // on every repaint and blink.
    if (this._modal && this._modal === this._modalShown) this.shadowRoot.querySelector(".scrim")?.classList.add("settled");
    this._modalHTML = modal;
    this._modalShown = this._modal;
    this._fit();
    // After _fit, for the modal as for the room list: until the stage is sized the modal is taller,
    // and a restored scrollTop clamps short of the bottom of the browse grid.
    if (keep) keep.querySelector(".modal").scrollTop = modalScroll;
    // After _fit: until the stage is sized the list does not overflow and scrollTop clamps to 0.
    const list = this.shadowRoot.querySelector(".nav-list");
    if (list) {
      list.scrollTop = scrolled;
      // If the list still has to scroll, never leave the current page's entry out of sight.
      const active = list.querySelector(".nav.active");
      if (active) {
        const l = list.getBoundingClientRect(), a = active.getBoundingClientRect();
        if (a.bottom > l.bottom || a.top < l.top) active.scrollIntoView({ block: "nearest" });
      }
    }
    this._paintBattery();
  }

  _renderSidebar() {
    const rooms = this._rooms();
    // dot is a status colour class, shown after the badge when both are present.
    const item = (view, icon, label, badge = "", dot = "") => `
      <button class="nav ${this._view === view ? "active" : ""}" data-action="view" data-view="${esc(view)}">
        <span class="nav-ic">${ic(icon)}</span><span class="nav-label">${esc(label)}</span>${badge ? `<span class="nav-badge">${esc(badge)}</span>` : ""}${dot ? `<i class="nav-dot ${dot}"></i>` : ""}
      </button>`;
    const extras = [item("scenes", "sparkles", "Scenes")];
    if (this._config.av) {
      const on = this._config.av.zones.filter((z) => this._isOn(this._st(z.power))).length;
      extras.push(item("av", "speaker", "A/V", on || ""));
    }
    if (this._config.tv) {
      extras.push(item("tv", "tv", "TV", this._tvLit() ? "On" : ""));
    }
    if (this._config.irrigation) {
      const zones = this._config.irrigation.zones.map((z) => this._st(z.entity));
      const on = zones.filter((s) => this._isOn(s)).length;
      // A zone whose switch is unavailable is the one the Irrigation page shows as Disabled.
      const disabled = zones.some((s) => this._unavail(s));
      extras.push(item("irrigation", "droplets", "Irrigation", on || "", disabled ? "d-critical" : ""));
    }
    if (this._showNas()) {
      const health = this._st(this._config.nas.health)?.state;
      const dot = { Healthy: "d-healthy", Attention: "d-attention", Critical: "d-critical" }[health] || "d-unknown";
      extras.push(item("nas", "hard-drive", "NAS", "", dot));
    }
    const p = this._activePlayer();
    const ps = this._st(p);
    const playing = ps?.state === "playing";
    const sub = ps && ps.attributes.media_title
      ? `${ps.attributes.media_title} · ${this._name(p)}`
      : `Music Assistant · ${ps ? this._name(p) : "no player"}`;
    const host = window.location.host || "home assistant";
    const live = this._hass.connected !== false;
    return `
      <aside class="sidebar card">
        <div class="brand">${esc(this._config.title)}</div>
        <nav class="nav-list">
          ${item("home", "house", "Home")}
          ${rooms.map((a) => item(`room:${a}`, this._areaIcon(a), this._areaName(a), this._roomLightsOn(a) || "")).join("")}
          <i class="nav-sep"></i>
          ${extras.join("")}
        </nav>
        <button class="music-pill ${this._view === "music" ? "active" : ""} ${playing ? "playing" : ""}" data-action="view" data-view="music">
          <span class="nav-ic">${ic("music")}</span>
          <span class="mp-text"><b>Music</b><small>${esc(sub)}</small></span>
        </button>
        <div class="foot">
          <div class="status" title="${esc(host)}"><i class="dot ${live ? "" : "off"}"></i>${live ? "Live" : "Offline"}</div>
          <div class="tools">
            <button class="tool" data-action="dim" title="Dim screen">${ic("sun")}</button>
            <button class="tool" data-action="edit" title="Edit dashboard">${ic("pencil")}</button>
            <button class="tool" data-action="settings" title="Tablet settings">${ic("sliders-vertical")}</button>
          </div>
        </div>
      </aside>`;
  }

  _renderView() {
    if (this._view === "home") return this._renderHome();
    if (this._view === "scenes") return this._renderScenes();
    if (this._view === "music") return this._renderMusic();
    if (this._view === "av" && this._config.av) return this._renderAv();
    if (this._view === "tv" && this._config.tv) return this._renderTv();
    if (this._view === "irrigation" && this._config.irrigation) return this._renderIrrigation();
    if (this._view === "nas" && this._showNas()) return this._renderNas();
    if (this._view.startsWith("room:")) return this._renderRoom(this._view.slice(5));
    return this._renderHome();
  }

  // ---------------------------------------------------------------- home

  _renderHome() {
    return `
      <div class="home">
        <div class="col-left">
          ${this._renderClockCard()}
          ${this._renderWeatherCard()}
          ${this._renderBottomLeftCard()}
        </div>
        <div class="col-right">
          <div class="row-top">
            ${this._renderLightsSummary()}
            ${this._config.power ? this._renderPowerCard() : this._renderLockCard()}
          </div>
          ${this._renderClimateCard()}
          <div class="section-label">Lights</div>
          <div class="tile-grid fav">
            ${(this._config.favorites || []).map((f) => (typeof f === "string" ? { entity: f } : f)).filter((f) => this._hass.states[f.entity]).map((f) => this._renderTile(f.entity, true, f.tap, f.name)).join("") || `<div class="empty">Add <code>favorites:</code> to the card config.</div>`}
          </div>
        </div>
      </div>`;
  }

  _renderClockCard() {
    const now = new Date();
    const lang = this._hass.locale?.language;
    const day = now.toLocaleDateString(lang, { weekday: "long" });
    const date = now.toLocaleDateString(lang, { day: "numeric", month: "long", year: "numeric" });
    const nextAlarm = this._nextAlarm();
    const timer = this._timers.slice().sort((a, b) => a.end - b.end)[0];
    return `
      <section class="card clock-card">
        <div class="clock" data-clock="big">${this._clockHTML(now)}</div>
        <div class="date-row">
          <div><div class="day" data-clock="day">${esc(day)}</div><div class="date" data-clock="date">${esc(date)}</div></div>
          <div class="battery" data-battery></div>
        </div>
        <div class="divider"></div>
        <div class="at-row">
          <button class="at" data-action="alarms">
            <span class="at-ic ${nextAlarm ? "on" : ""}">${ic("bell")}</span>
            <span><b>${nextAlarm ? esc(nextAlarm.time) : "No alarm"}</b><small>${nextAlarm ? esc(nextAlarm.label) : "Tap to set"}</small></span>
          </button>
          <button class="at" data-action="alarms">
            <span class="at-ic ${timer ? "on" : ""}">${ic("timer")}</span>
            <span><b data-timer="${timer ? timer.id : ""}">${timer ? this._fmtRemain(timer) : "No timer"}</b><small>${timer ? `${timer.minutes} min timer` : "Tap to set"}</small></span>
          </button>
        </div>
      </section>`;
  }

  // Laid out after the weather half of the Clock dashboard's wall-clock card: conditions, five
  // forecast columns (low over high, as there), then the AQI.
  _renderWeatherCard() {
    const id = this._weatherId();
    const s = this._st(id);
    if (!s) return `<section class="card weather-card"><div class="empty">No weather entity</div></section>`;
    const unit = s.attributes.temperature_unit;
    const [icon, label, color] = WEATHER[s.state] || WEATHER.cloudy;
    const lang = this._hass.locale?.language;
    const days = (this._daily || []).slice(0, 5);
    const sun = this._st("sun.sun");
    return `
      <section class="card weather-card" data-action="forecast">
        <div class="w-top">
          <span class="w-ic" style="color:${color}">${ic(icon)}</span>
          <div class="w-temp">${this._fmtTemp(s.attributes.temperature, unit)}</div>
          <div class="w-cond">${esc(label)}</div>
          <span class="w-more">5-day ›</span>
        </div>
        <div class="w-days">
          ${days.map((d) => {
            const [dIcon, , dColor] = WEATHER[d.condition] || WEATHER.cloudy;
            return `
              <div class="w-day">
                <b>${esc(new Date(d.datetime).toLocaleDateString(lang, { weekday: "short" }))}</b>
                <span class="w-ic sm" style="color:${dColor}">${ic(dIcon)}</span>
                <span class="lo">${this._fmtTemp(d.templow, unit)}</span>
                <span class="hi">${this._fmtTemp(d.temperature, unit)}</span>
              </div>`;
          }).join("")}
        </div>
        ${this._renderAqi()}
        <div class="spacer"></div>
        ${sun ? this._renderSunArc(sun) : ""}
      </section>`;
  }

  _renderAqi() {
    const s = this._st(this._config.aqi);
    if (this._unavail(s)) return "";
    const v = Math.round(Number(s.state));
    const color = AQI_BANDS.find(([max]) => v <= max)[1];
    return `
      <div class="w-aqi" style="color:${color}">
        <small>AQI</small>
        <div>${ic("haze")}<b>${v}</b></div>
      </div>`;
  }

  _renderSunArc(sun) {
    const rise = new Date(sun.attributes.next_rising);
    const set = new Date(sun.attributes.next_setting);
    let progress = null;
    if (sun.state === "above_horizon") {
      const todayRise = rise > set ? new Date(rise.getTime() - 86400000) : rise;
      progress = Math.min(1, Math.max(0, (Date.now() - todayRise) / (set - todayRise)));
    }
    let dot = "";
    if (progress != null) {
      const a = Math.PI * (1 - progress);
      const x = 50 + 46 * Math.cos(a);
      const y = 44 - 40 * Math.sin(a);
      dot = `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4" fill="#fbbf24"/>`;
    }
    return `
      <div class="sun-row">
        <div class="sun-t"><b>${ic("sunrise")} ${this._fmtTime(rise)}</b><small>Sunrise</small></div>
        <svg class="arc" viewBox="0 0 100 46"><path d="M4 44 A46 40 0 0 1 96 44" fill="none" stroke="rgba(148,163,184,.45)" stroke-width="1.2" stroke-dasharray="1.5 3"/><line x1="0" y1="44.5" x2="100" y2="44.5" stroke="rgba(148,163,184,.25)" stroke-width="1"/>${dot}</svg>
        <div class="sun-t r"><b>${this._fmtTime(set)} ${ic("sunset")}</b><small>Sunset</small></div>
      </div>`;
  }

  _renderBottomLeftCard() {
    const cams = Object.keys(this._hass.states).filter((id) => id.startsWith("camera.") && this._visible(id));
    if (cams.length) {
      return `
        <button class="card link-card" data-action="cameras">
          <span class="lc-ic">${ic("camera")}</span>
          <span class="lc-text"><b>Cameras</b><small>${cams.length} live feed${cams.length === 1 ? "" : "s"}</small></span>
          ${ic("chevron-right", "chev")}
        </button>`;
    }
    const alarm = this._config.alarm_panel || Object.keys(this._hass.states).find((id) => id.startsWith("alarm_control_panel."));
    const s = this._st(alarm);
    if (!s) return "";
    const armed = s.state.startsWith("armed") || s.state === "triggered";
    return `
      <button class="card link-card ${armed ? "armed" : ""}" data-action="more" data-entity="${esc(alarm)}">
        <span class="lc-ic">${ic(armed ? "shield-check" : "shield")}</span>
        <span class="lc-text"><b>Security</b><small>${esc(s.state.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase()))}</small></span>
        ${ic("chevron-right", "chev")}
      </button>`;
  }

  _renderLightsSummary() {
    const lights = this._allLights();
    const on = lights.filter((id) => this._st(id)?.state === "on");
    const n = on.length;
    return `
      <section class="card summary ${n ? "lit" : ""}">
        <span class="sq-ic ${n ? "on" : ""}">${ic("lightbulb")}</span>
        <b class="sum-text">${n ? `${n} light${n === 1 ? "" : "s"} on` : "All lights off"}</b>
        <button class="pill-btn" data-action="all-off" ${n ? "" : "disabled"}>Turn all off</button>
      </section>`;
  }

  // Live solar, house and grid power, in the Clock dashboard's colours. Grid is negative while
  // exporting, as sensor.homie_grid_flow reports it.
  _renderPowerCard() {
    const pw = this._config.power;
    const kw = (id) => {
      const s = this._st(id);
      const v = Number.parseFloat(s?.state);
      return Number.isFinite(v) ? v : null;
    };
    const fmt = (v) => (v == null ? "--" : Math.abs(v).toFixed(1));
    const solar = kw(pw.solar), house = kw(pw.house), grid = kw(pw.grid);
    const gridLabel = grid == null ? "Grid" : grid < 0 ? "Exporting" : grid > 0 ? "Importing" : "Grid";
    const gridTone = grid == null || grid === 0 ? "" : grid < 0 ? " pos" : " neg";
    return `
      <button class="card summary power" data-action="${pw.today ? "power-today" : "more"}" data-entity="${esc(pw.solar)}">
        <span class="pw solar"><b>${fmt(solar)}<i>kW</i></b><small>Solar</small></span>
        <span class="pw house"><b>${fmt(house)}<i>kW</i></b><small>House</small></span>
        <span class="pw grid${gridTone}"><b>${fmt(grid)}<i>kW</i></b><small>${gridLabel}</small></span>
      </button>`;
  }

  _renderPowerModal() {
    const t = this._config.power.today;
    const kwh = (id) => {
      const v = Number.parseFloat(this._st(id)?.state);
      return Number.isFinite(v) ? v : null;
    };
    const fmt = (v) => (v == null ? "n/a" : `${v.toFixed(1)} kWh`);
    const exp = kwh(t.exported), imp = kwh(t.imported);
    const net = exp == null || imp == null ? null : exp - imp;
    const row = (label, id) => `<button class="nas-row" data-action="more" data-entity="${esc(id)}"><span>${label}</span><b>${fmt(kwh(id))}</b></button>`;
    return `
      ${this._modalHead("sun", "Today so far", "Energy since midnight")}
      ${row("Produced", t.produced)}${row("Used", t.used)}${row("Exported", t.exported)}${row("Imported", t.imported)}
      <div class="nas-row net"><span>Net export</span><b class="${net == null ? "" : net < 0 ? "neg" : "pos"}">${net == null ? "n/a" : `${net.toFixed(1)} kWh`}</b></div>`;
  }

  _renderLockCard() {
    const id = this._config.lock || Object.keys(this._hass.states).find((e) => e.startsWith("lock.") && this._visible(e));
    const s = this._st(id);
    if (!s) return "";
    const locked = s.state === "locked";
    const name = this._config.lock_name || this._name(id);
    const busy = ["locking", "unlocking", "jammed", "open", "opening"].includes(s.state);
    return `
      <button class="card summary lock ${locked ? "locked" : "unlocked"}" data-action="lock" data-entity="${esc(id)}">
        <span class="sq-ic on">${ic(locked ? "lock" : "lock-open")}</span>
        <span class="lock-text"><b>${esc(name)} ${esc(busy ? s.state : locked ? "locked" : "unlocked")}</b>
        <small>${locked ? "Tap to unlock" : "Tap to lock"}</small></span>
      </button>`;
  }

  _climates() {
    const cfg = this._config.climates;
    if (cfg) return cfg.map((c) => (typeof c === "string" ? { entity: c } : c));
    return Object.keys(this._hass.states).filter((id) => id.startsWith("climate.")).map((entity) => ({ entity }));
  }

  _renderClimateCard() {
    const list = this._climates().filter((c) => this._st(c.entity));
    if (!list.length) return "";
    const idx = Math.min(this._climateIdx || 0, list.length - 1);
    const c = list[idx];
    const s = this._st(c.entity);
    const a = s.attributes;
    const unit = a.temperature_unit || this._hass.config.unit_system.temperature;
    const mode = s.state;
    const action = a.hvac_action;
    const tone = mode === "cool" || action === "cooling" ? "cool" : mode === "off" ? "off" : "heat";
    const status = [action ? action.replace(/_/g, " ") : null, HVAC_LABEL[mode] || mode]
      .filter(Boolean)
      .map((x) => x.replace(/^./, (ch) => ch.toUpperCase()))
      .join(" · ");
    const target = (attr, label) => `
      <div class="ct-target">
        <button class="round-btn" data-action="temp" data-entity="${esc(c.entity)}" data-attr="${attr}" data-delta="-1">${ic("minus")}</button>
        <div class="ct-col"><small>${label}</small><div class="ct-num">${this._fmtTemp(a[attr], unit)}</div></div>
        <button class="round-btn accent" data-action="temp" data-entity="${esc(c.entity)}" data-attr="${attr}" data-delta="1">${ic("plus")}</button>
      </div>`;
    let targets;
    if (mode === "off") targets = `<div class="ct-col ct-offnote"><small>Target</small><div class="ct-num muted">Off</div></div>`;
    else if (a.temperature != null) targets = target("temperature", "Target");
    else if (mode === "heat_cool" || mode === "auto") targets = target("target_temp_low", "Heat to") + target("target_temp_high", "Cool to");
    else targets = target("temperature", "Target");
    const modes = (a.hvac_modes || []).slice().sort((x, y) => ["off", "heat_cool", "auto", "heat", "cool"].indexOf(x) - ["off", "heat_cool", "auto", "heat", "cool"].indexOf(y));
    return `
      <section class="card climate tone-${tone}">
        <div class="ct-head">
          <span class="sq-ic warm">${ic("thermometer")}</span>
          <div class="ct-title">
            <b>${esc(c.name || this._name(c.entity))}</b>
            <span class="ct-status">${esc(status)}</span>
            ${list.length > 1 ? `<div class="zone-switch">${list.map((z, i) => `<button class="${i === idx ? "on" : ""}" data-action="zone" data-idx="${i}">${esc(z.short || z.name || this._name(z.entity))}</button>`).join("")}</div>` : ""}
          </div>
          <div class="ct-col ct-indoor"><small>Indoor</small><div class="ct-num">${this._fmtTemp(a.current_temperature, unit)}</div></div>
          ${targets}
        </div>
        <div class="mode-row">
          ${modes.map((m) => `<button class="mode ${m === mode ? "on" : ""}" data-action="hvac" data-entity="${esc(c.entity)}" data-mode="${esc(m)}">${esc(HVAC_LABEL[m] || m)}</button>`).join("")}
        </div>
      </section>`;
  }

  // ---------------------------------------------------------------- tiles

  _tileIcon(id, s) {
    const d = id.split(".")[0];
    const n = (s?.attributes.friendly_name || "").toLowerCase();
    if (s?.attributes.icon?.startsWith?.("mdi:")) {
      const m = s.attributes.icon;
      if (/fan/.test(m)) return "fan";
      if (/tv|television/.test(m)) return "tv";
      if (/speaker/.test(m)) return "speaker";
    }
    if (d === "light") return /lamp/.test(n) ? "lamp" : "lightbulb";
    if (d === "fan") return "fan";
    if (d === "switch") return /plug|outlet/.test(n) ? "plug" : "power";
    if (d === "media_player") return s?.attributes.device_class === "tv" ? "tv" : "speaker";
    if (d === "script" || d === "scene") return "sparkles";
    if (d === "lock") return "lock";
    return "power";
  }

  // tap names a scene or script that a tap on the tile runs in place of toggling the entity. A
  // scene's members then stand in for the entity's own in the count, the state line and the glow.
  _renderTile(id, withArea = false, tap = null, name = null) {
    const s = this._st(id);
    const d = id.split(".")[0];
    const un = this._unavail(s);
    const sceneMembers = tap?.startsWith("scene.") ? this._st(tap)?.attributes.entity_id : null;
    const group = sceneMembers || (this._isGroup(s) ? s.attributes.entity_id : null);
    const on = !un && (sceneMembers ? sceneMembers.some((m) => this._st(m)?.state === "on") : this._isOn(s));
    const modes = s?.attributes.supported_color_modes || [];
    const dimmable = d === "light" && modes.some((m) => m !== "onoff");
    const color = d === "light" && modes.some((m) => ["hs", "xy", "rgb", "rgbw", "rgbww", "color_temp"].includes(m));
    const bri = s?.attributes.brightness;
    const pct = on && bri != null ? Math.round((bri / 255) * 100) : 0;
    let state;
    if (un) state = "Unavailable";
    else if (group) {
      const members = group.map((g) => this._st(g)).filter(Boolean);
      const onCount = members.filter((m) => m.state === "on").length;
      state = onCount === 0 ? `All ${members.length} off` : onCount === members.length ? `All ${members.length} on` : `${onCount} of ${members.length} on`;
    } else if (on) state = dimmable && bri != null ? `On · ${pct}%` : "On";
    else state = "Off";
    const area = withArea ? this._areaName(this._areaOf(id)) : "";
    return `
      <div class="tile ${on ? "on" : ""} ${un ? "unavail" : ""} ${dimmable ? "has-slider" : ""}" data-action="${tap ? "activate" : "toggle"}" data-entity="${esc(tap || id)}">
        <div class="tile-top">
          <span class="tile-ic ${color ? "rainbow" : ""} ${on ? "on" : ""}">${ic(this._tileIcon(id, s))}${group ? `<i class="badge">${group.length}</i>` : ""}</span>
          <button class="dots" data-action="more" data-entity="${esc(id)}" aria-label="More">${ic("ellipsis")}</button>
        </div>
        <div class="tile-body">
          ${area ? `<small class="tile-area">${esc(area)}</small>` : ""}
          <b class="tile-name">${esc(name || this._name(id))}</b>
          <span class="tile-state">${esc(state)}</span>
          ${dimmable ? `<input type="range" class="slider" min="1" max="100" value="${pct}" data-action="brightness" data-entity="${esc(id)}" style="--p:${pct}%">` : ""}
        </div>
      </div>`;
  }

  // ---------------------------------------------------------------- rooms

  _roomParts(area) {
    const ids = this._entitiesIn(area);
    const climate = ids.find((i) => i.startsWith("climate."));
    // Thermostat integrations hang their settings switches (away mode and so on) off sibling
    // devices, so exclude by integration rather than by device.
    const climatePlatforms = new Set(ids.filter((i) => i.startsWith("climate.")).map((i) => this._hass.entities[i]?.platform));
    const audio = ids.find((i) => /^switch\.crestron_.*_audio$/.test(i));
    const tv = ids.find((i) => i.startsWith("media_player.") && this._hass.states[i].attributes.device_class === "tv");
    const fan = ids.find((i) => i.startsWith("fan."));
    const lights = ids.filter((i) => i.startsWith("light."));
    const plugs = ids.filter((i) => {
      if (!i.startsWith("switch.") || /^switch\.crestron_/.test(i)) return false;
      return !climatePlatforms.has(this._hass.entities[i]?.platform);
    });
    const temp = this._hass.areas[area]?.temperature_entity_id
      || ids.find((i) => i.startsWith("sensor.") && this._hass.states[i].attributes.device_class === "temperature");
    const hum = this._hass.areas[area]?.humidity_entity_id
      || ids.find((i) => i.startsWith("sensor.") && this._hass.states[i].attributes.device_class === "humidity");
    return { climate, audio, tv, fan, lights, plugs, temp, hum };
  }

  // Light groups are left out so a lit member is not counted twice.
  _roomLightsOn(area) {
    return this._roomParts(area).lights.filter((l) => !this._isGroup(this._st(l)) && this._st(l)?.state === "on").length;
  }

  _renderRoom(area) {
    const p = this._roomParts(area);
    const now = new Date();
    const singles = p.lights.filter((l) => !this._isGroup(this._st(l)));
    const onCount = this._roomLightsOn(area);
    const anyOn = onCount > 0;

    // Sensor card: prefer real sensors, fall back to the room's thermostat readings.
    const cs = this._st(p.climate);
    const tS = this._st(p.temp);
    const hS = this._st(p.hum);
    const unit = tS?.attributes.unit_of_measurement || cs?.attributes.temperature_unit || this._hass.config.unit_system.temperature;
    const temp = tS ? tS.state : cs?.attributes.current_temperature;
    const hum = hS ? hS.state : cs?.attributes.current_humidity;
    const hasSensor = temp != null && temp !== "unavailable";

    const target = cs
      ? cs.attributes.temperature != null
        ? this._fmtTemp(cs.attributes.temperature, unit)
        : cs.state === "off"
          ? "Off"
          : `${this._fmtTemp(cs.attributes.target_temp_low, unit)}–${this._fmtTemp(cs.attributes.target_temp_high, unit)}`
      : "";

    const core = (opts) => `
      <div class="card core ${opts.on ? "on" : ""} ${opts.none ? "none" : ""}" ${opts.none ? "" : `data-action="${opts.action}" data-entity="${esc(opts.entity || "")}"`}>
        <span class="sq-ic ${opts.on ? "on" : ""}">${ic(opts.icon)}</span>
        <span class="core-text"><b>${esc(opts.title)}</b><small>${esc(opts.sub)}</small></span>
        <span class="switch ${opts.on ? "on" : ""}"><i></i></span>
      </div>`;

    const audioS = this._st(p.audio);
    const srcS = p.audio ? this._st(p.audio.replace(/^switch\./, "select.").replace(/_audio$/, "_source")) : null;
    const tvS = this._st(p.tv);

    const grid = [...p.lights, ...p.plugs];
    return `
      <div class="room">
        <div class="room-top">
          <section class="card mini-clock">
            <div class="clock sm" data-clock="big">${this._clockHTML(now)}</div>
            <div class="battery" data-battery></div>
          </section>
          <section class="card sensor ${hasSensor ? "" : "none"}">
            <span class="sq-ic">${ic("thermometer")}</span>
            <div><small>${esc(this._areaName(area))} sensor</small>
              <div class="sensor-vals">${hasSensor ? `<b>${this._fmtTemp(temp, unit)}</b>${hum != null && hum !== "unavailable" ? `<span class="hum">${ic("droplet")}${Math.round(Number(hum))}%</span>` : ""}` : `<b class="muted">None here</b>`}</div>
            </div>
          </section>
          <section class="card radiator ${cs ? "" : "none"}" ${cs ? `data-action="more" data-entity="${esc(p.climate)}"` : ""}>
            <span class="sq-ic warm">${ic("heater")}</span>
            <div><small>${cs ? `${esc(HVAC_LABEL[cs.state] || cs.state)} · target` : "Climate"}</small><b class="warm-text">${cs ? target : "None in this room"}</b></div>
          </section>
        </div>
        <div class="room-core">
          ${core({ action: "room-lights", entity: area, on: anyOn, icon: "lightbulb", title: "All lights", sub: singles.length ? `${singles.length} light${singles.length === 1 ? "" : "s"} · ${anyOn ? `${onCount} on` : "all off"}` : "None in this room", none: !singles.length })}
          ${core(p.audio
            ? { action: "toggle", entity: p.audio, on: audioS?.state === "on", icon: "speaker", title: "Audio", sub: audioS?.state === "on" ? srcS && !this._unavail(srcS) ? srcS.state : "On" : "Off" }
            : p.fan
              ? { action: "toggle", entity: p.fan, on: this._st(p.fan)?.state === "on", icon: "fan", title: "Fan", sub: this._st(p.fan)?.state === "on" ? "On" : "Off" }
              : { icon: "speaker", title: "Audio", sub: "None in this room", none: true })}
          ${core(p.tv
            ? { action: "toggle", entity: p.tv, on: tvS?.state !== "off" && !this._unavail(tvS), icon: "tv", title: "TV", sub: this._unavail(tvS) ? "Unavailable" : tvS.state === "off" ? "Off" : tvS.attributes.source || "On" }
            : { icon: "tv", title: "TV", sub: "None in this room", none: true })}
        </div>
        <div class="section-label">Lights &amp; plugs</div>
        <div class="tile-grid">
          ${grid.map((id) => this._renderTile(id)).join("") || `<div class="empty">Nothing controllable in this room.</div>`}
        </div>
      </div>`;
  }

  // ---------------------------------------------------------------- scenes

  // A scene entry is an entity id, which just runs, or an object that mirrors a Homie Scenes
  // bubble: `entities` decides when it glows (any on, or every one with `all`), and tapping a
  // glowing one turns those entities off and runs `off` unless `activate_only` is set.
  _scenes() {
    const raw = this._config.scenes
      || Object.keys(this._hass.states).filter((id) => (id.startsWith("scene.") || id.startsWith("script.")) && this._visible(id));
    return raw.map((sc) => (typeof sc === "string" ? { activate: sc } : sc)).filter((sc) => this._st(sc.activate));
  }

  _sceneTargets(sc) {
    const all = (sc.entities || []).flatMap((id) =>
      id.startsWith("scene.") ? this._st(id)?.attributes.entity_id || [] : [id]);
    return [...new Set(all)];
  }

  _sceneOn(sc) {
    const targets = this._sceneTargets(sc);
    if (!targets.length) return false;
    const on = (id) => this._isOn(this._st(id));
    return sc.all ? targets.every(on) : targets.some(on);
  }

  _renderScenes() {
    return `
      <div class="scenes">
        <div class="section-label first">Scenes</div>
        <div class="scene-grid">
          ${this._scenes().map((sc, i) => {
            const running = sc.activate.startsWith("script.") && this._st(sc.activate).state === "on";
            const on = this._sceneOn(sc);
            const hint = running ? "Running…" : on && !sc.activate_only ? "On · tap to turn off" : on ? "On" : "Tap to run";
            return `
              <button class="card scene ${on || running ? "on" : ""}" data-action="scene" data-index="${i}">
                <span class="sq-ic ${on || running ? "on" : ""}">${ic(sc.icon || this._config.scene_icons?.[sc.activate] || "sparkles")}</span>
                <b>${esc(sc.name || this._name(sc.activate))}</b>
                <small>${hint}</small>
              </button>`;
          }).join("")}
        </div>
      </div>`;
  }

  // ---------------------------------------------------------------- a/v, irrigation, nas
  // Ports of Homie's A/V, Irrigation and NAS chips. Nothing here is optimistic: a control is busy
  // for the life of its service call, which for a Crestron zone lasts until the command finished.

  _isBusy(key) {
    return this._busy?.has(key);
  }

  async _busyCall(key, domain, service, data = {}, target) {
    if (this._isBusy(key)) return;
    (this._busy ||= new Set()).add(key);
    this._render();
    await this._call(domain, service, data, target);
    this._busy.delete(key);
    this._render();
  }

  _avFresh() {
    const oldest = this._st(this._config.av.refresh)?.attributes.oldest_read;
    const readMs = oldest ? Date.parse(oldest) : NaN;
    let text;
    if (!Number.isFinite(readMs)) text = "Not all rooms have been read yet.";
    else {
      const age = (Date.now() - readMs) / 1000;
      if (age < 90) text = "Read just now.";
      else if (age < 3600) text = `Oldest room read ${Math.round(age / 60)} min ago.`;
      else text = `Oldest room read ${(age / 3600).toFixed(1)} h ago.`;
    }
    return `${text} A wall panel can change a room without Home Assistant noticing, so tap Refresh.`;
  }

  _renderAv() {
    const av = this._config.av;
    const link = this._st(av.link);
    const linkOk = !link || link.state === "on";
    const btn = (entity, action, icon, label) => `
      <button class="pill-btn ${this._isBusy(entity) ? "busy" : ""}" data-action="${action}" data-entity="${esc(entity)}" ${this._isBusy(entity) ? "disabled" : ""}>${ic(icon)}${esc(label)}</button>`;
    return `
      <div class="page">
        <div class="page-head">
          <div class="section-label first">Audio zones</div>
          ${link ? `<span class="link-chip ${linkOk ? "" : "bad"}">${ic(linkOk ? "link" : "wifi-off")}AADS link ${linkOk ? "up" : "down"}</span>` : ""}
        </div>
        <div class="av-actions">
          ${av.all_on ? btn(av.all_on, "av-script", "speaker", "All AirPlay") : ""}
          ${av.all_off ? btn(av.all_off, "av-script", "volume-x", "All Off") : ""}
          ${av.refresh ? btn(av.refresh, "av-refresh", "refresh-cw", "Refresh") : ""}
        </div>
        ${av.refresh ? `<p class="av-fresh" data-fresh>${esc(this._avFresh())}</p>` : ""}
        <div class="av-grid">${av.zones.map((z, i) => this._renderAvZone(z, i)).join("")}</div>
      </div>`;
  }

  _renderAvZone(z, i) {
    const power = this._st(z.power);
    const src = this._st(z.source);
    const vol = this._st(z.volume);
    const mute = this._st(z.mute);
    const on = this._isOn(power);
    const busy = this._isBusy(`av:${i}`);
    const volOff = this._unavail(vol);
    const muted = mute?.state === "on";
    const min = vol?.attributes.min ?? 0;
    const max = vol?.attributes.max ?? 100;
    const v = volOff ? min : Number(vol.state);
    const pct = ((v - min) / (max - min || 1)) * 100;
    const options = src?.attributes.options || [];
    // An off room keeps power and source usable: either one is how the room gets switched on.
    return `
      <div class="card av-zone ${on ? "on" : ""} ${busy ? "busy" : ""}">
        <div class="avz-head">
          <b>${esc(z.name || this._name(z.power))}</b>
          <button class="avz-btn ${on ? "on" : ""}" data-action="av-power" data-idx="${i}" ${busy || !power ? "disabled" : ""} title="Power">${ic("power")}</button>
        </div>
        <select class="avz-src" data-action="av-source" data-idx="${i}" ${busy || !src ? "disabled" : ""}>
          ${on && options.includes(src.state) ? "" : `<option value="" selected disabled>${on ? "Source" : "Off"}</option>`}
          ${options.map((o) => `<option value="${esc(o)}" ${on && src.state === o ? "selected" : ""}>${esc(o)}</option>`).join("")}
        </select>
        <div class="avz-vol">
          <input type="range" class="slider" data-action="av-volume" data-idx="${i}" min="${min}" max="${max}" step="${vol?.attributes.step ?? 1}" value="${v}" style="--p:${pct}%" ${busy || volOff ? "disabled" : ""}>
          <span class="vol-pct" data-avvol="${i}">${volOff ? "--" : `${Math.round(v)}%`}</span>
          <button class="avz-btn ${muted ? "on" : ""}" data-action="av-mute" data-idx="${i}" ${busy || this._unavail(mute) ? "disabled" : ""} title="Mute">${ic(muted ? "volume-x" : "volume-2")}</button>
        </div>
      </div>`;
  }

  _renderIrrigation() {
    const zones = this._config.irrigation.zones;
    const running = zones.filter((z) => this._isOn(this._st(z.entity))).length;
    return `
      <div class="page">
        <div class="section-label first">Irrigation · ${running ? `${running} running` : "all off"}</div>
        <div class="irr-grid">
          ${zones.map((z, i) => {
            const s = this._st(z.entity);
            const disabled = this._unavail(s);
            const on = !disabled && this._isOn(s);
            const busy = this._isBusy(`irr:${i}`);
            return `
              <button class="card irr-zone ${on ? "on" : ""} ${disabled ? "disabled" : ""}" data-action="irr" data-idx="${i}" ${disabled || busy ? "disabled" : ""}>
                <span class="sq-ic ${on ? "on" : ""}">${ic("droplet")}</span>
                <span class="irr-text"><b>${esc(z.name || this._name(z.entity))}</b><small>${disabled ? "Disabled" : busy ? "…" : on ? "Running" : "Off"}</small></span>
                ${disabled ? "" : `<span class="switch ${on ? "on" : ""}"><i></i></span>`}
              </button>`;
          }).join("")}
        </div>
      </div>`;
  }

  // The TV page ports Homie's TV chip: Harmony Activities and the Integra receiver's volume on the
  // left, the Samsung set's own power and remote pad on the right. Pad presses never wait on the
  // previous one: the integration adds a fixed second per call and concurrent calls do not queue.

  _tvLit() {
    const tv = this._config.tv;
    return this._st(tv.player)?.state === "on" || this._st(tv.harmony)?.state === "on";
  }

  _tvSay(text, cls = "", timed = false) {
    clearTimeout(this._tvMsgTimer);
    this._tvMsg = { text, cls };
    if (timed) {
      this._tvMsgTimer = setTimeout(() => {
        this._tvMsg = null;
        this._render();
      }, 2000);
    }
    this._render();
  }

  // Like _call, but reports whether the call succeeded so the page can say so.
  _tryCall(domain, service, data, target) {
    return this._hass.callService(domain, service, data, target).then(() => true, () => false);
  }

  _renderTv() {
    const tv = this._config.tv;
    const hub = this._st(tv.harmony);
    const activity = hub?.attributes.current_activity || (hub?.state === "off" ? "PowerOff" : "");
    const running = activity && activity !== "PowerOff";
    const player = this._st(tv.player);
    const on = player?.state === "on";
    if (this._tvPending && on === (this._tvPending.want === "on")) {
      clearTimeout(this._tvPending.timer);
      this._tvPending = null;
      this._tvMsg = null;
    }
    const pending = Boolean(this._tvPending);
    const stateText = on ? "TV on" : player?.state === "off" ? "TV off" : "TV off or unreachable";
    const acts = tv.activities || [{ name: "Watch TV", icon: "tv" }, { name: "Watch a Movie", icon: "clapperboard" }];
    const actBtn = (name, label, icon, cls = "") => `
      <button class="tv-btn ${cls} ${activity === name ? "active" : ""}" data-action="tv-activity" data-name="${esc(name)}">${ic(icon)}<span>${esc(label)}</span></button>`;
    const volBtn = (cmd, label, icon) => `
      <button class="tv-btn" data-action="tv-volume" data-cmd="${cmd}" ${running ? "" : "disabled"}>${ic(icon)}<span>${label}</span></button>`;
    const pad = tv.pad || {};
    const key = (id, icon, label) => pad[id]
      ? `<button class="tv-btn pad-${id}" data-action="tv-key" data-key="${esc(id)}" ${on ? "" : "disabled"}>${ic(icon)}<span>${label}</span></button>`
      : `<i></i>`;
    const shortcuts = tv.shortcuts || [];
    return `
      <div class="page tv">
        <section class="card tv-card">
          <div class="tv-head">
            <div class="section-label first">Harmony</div>
            <span class="tv-badge ${running ? "on" : ""}">${esc(activity === "PowerOff" ? "Off" : activity || "Unknown")}</span>
          </div>
          <div class="tv-row">
            ${acts.map((a) => actBtn(a.activity || a.name, a.name, a.icon || "tv")).join("")}
            ${actBtn("PowerOff", "All Off", "power", "off")}
          </div>
          <div class="section-label">Receiver volume</div>
          <div class="tv-row">
            ${volBtn("VolumeDown", "Vol −", "volume-1")}
            ${volBtn("Mute", "Mute", "volume-x")}
            ${volBtn("VolumeUp", "Vol +", "volume-2")}
          </div>
          <p class="tv-msg ${esc(this._tvMsg?.cls || "")}">${esc(this._tvMsg?.text || "")}</p>
        </section>
        <section class="card tv-card">
          <div class="tv-head">
            <div class="section-label first">Samsung</div>
            <span class="tv-badge ${on ? "on" : ""}">${stateText}</span>
          </div>
          <button class="tv-btn tv-power ${on ? "active" : ""} ${pending ? "busy" : ""}" data-action="tv-power" ${pending || !player ? "disabled" : ""}>${ic("power")}<span>${pending ? (this._tvPending.want === "on" ? "Waking TV…" : "Turning off…") : on ? "TV off" : "TV on"}</span></button>
          <div class="tv-pad">
            ${key("back", "undo-2", "Back")}${key("up", "chevron-up", "Up")}${key("home", "house", "Home")}
            ${key("left", "chevron-left", "Left")}${key("ok", "circle-dot", "OK")}${key("right", "chevron-right", "Right")}
            ${key("menu", "menu", "Menu")}${key("down", "chevron-down", "Down")}<i></i>
          </div>
          ${shortcuts.length ? `<div class="tv-row">${shortcuts.map((sc, i) => `<button class="tv-btn" data-action="tv-shortcut" data-idx="${i}" ${on ? "" : "disabled"}><span>${esc(sc.label)}</span></button>`).join("")}</div>` : ""}
        </section>
      </div>`;
  }

  _showNas() {
    return Boolean(this._config.nas && this._hass.user?.is_admin);
  }

  _nasFmt(row) {
    const s = this._st(row.entity);
    if (!s) return "—";
    const n = Number.parseFloat(s.state);
    switch (row.format) {
      case "percent": return Number.isFinite(n) ? `${n.toFixed(1)}%` : "—";
      case "temp": return Number.isFinite(n) ? `${Math.round(n)}${s.attributes.unit_of_measurement || "°F"}` : "—";
      case "tb": return Number.isFinite(n) ? `${n.toFixed(2)} TB` : "—";
      case "safety": return s.state === "on" ? "Alert" : "OK";
      case "update": return s.state === "on" ? "Available" : "Up to date";
      case "uptime": {
        const secs = Math.floor((Date.now() - new Date(s.state).getTime()) / 1000);
        if (!Number.isFinite(secs) || secs < 0) return "—";
        if (secs >= 86400) return `Up ${Math.floor(secs / 86400)}d`;
        if (secs >= 3600) return `Up ${Math.floor(secs / 3600)}h`;
        return `Up ${Math.floor(secs / 60)}m`;
      }
      default: return s.state;
    }
  }

  _renderNas() {
    const nas = this._config.nas;
    const known = ["Healthy", "Attention", "Critical", "Unknown"];
    const raw = this._st(nas.health)?.state;
    const state = known.includes(raw) ? raw : "Unknown";
    const heroIcon = { Healthy: "circle-check", Attention: "triangle-alert", Critical: "circle-alert", Unknown: "circle-help" }[state];
    const tile = (t) => {
      const inner = `<small>${esc(t.name)}</small><b>${esc(this._nasFmt(t))}</b>`;
      return t.inert ? `<div class="nas-tile">${inner}</div>`
        : `<button class="nas-tile" data-action="more" data-entity="${esc(t.entity)}">${inner}</button>`;
    };
    const row = (r) => r.section ? `<div class="nas-sec">${esc(r.section)}</div>`
      : `<button class="nas-row" data-action="more" data-entity="${esc(r.entity)}"><span>${esc(r.name)}</span><b>${esc(this._nasFmt(r))}</b></button>`;
    return `
      <div class="page nas">
        <div class="nas-left">
          <div class="card nas-hero h-${state.toLowerCase()}">
            <span class="nh-ic">${ic(heroIcon)}</span>
            <div class="nh-text"><small>NAS health</small><b>${state}</b></div>
            ${state !== "Healthy" && nas.dsm_url ? `<button class="pill-btn" data-action="open-url" data-url="${esc(nas.dsm_url)}">${ic("external-link")}Open DSM</button>` : ""}
          </div>
          <div class="nas-tiles two">${(nas.tiles || []).map(tile).join("")}</div>
          <div class="section-label">System</div>
          <div class="nas-tiles three">${(nas.system || []).map(tile).join("")}</div>
        </div>
        <div class="card nas-checks">
          <div class="section-label first">Health checks</div>
          ${(nas.checks || []).map(row).join("")}
        </div>
      </div>`;
  }

  // ---------------------------------------------------------------- music

  _renderMusic() {
    const pid = this._activePlayer();
    const s = this._st(pid);
    if (!s) return `<div class="card music"><div class="empty">No Music Assistant players found.</div></div>`;
    const a = s.attributes;
    const playing = s.state === "playing";
    const dur = a.media_duration || 0;
    const pos = this._mediaPos(s);
    const pct = dur ? Math.min(100, (pos / dur) * 100) : 0;
    const vol = Math.round((a.volume_level ?? 0) * 100);
    const repeat = a.repeat || "off";
    this._ensureLibrary();
    const lib = this._library || { radio: [], playlist: [] };
    const all = [...lib.radio, ...lib.playlist];
    const pinnedUris = this._config.music?.pinned || [];
    const pinned = pinnedUris.map((u) => all.find((x) => x.uri === u)).filter(Boolean);
    const recent = lib.radio.filter((x) => !pinnedUris.includes(x.uri));
    const tiles = [...pinned.map((x) => ({ ...x, pin: true })), ...recent].slice(0, 4);
    const players = this._maPlayers().slice().sort((x, y) => (x === pid ? -1 : y === pid ? 1 : 0));
    return `
      <div class="card music">
        <div class="np">
          <div class="art">${a.entity_picture ? `<img src="${esc(a.entity_picture)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : ""}<span class="art-ph">${ic("music")}</span></div>
          ${dur ? `
          <input type="range" class="slider amber seek" min="0" max="${Math.round(dur)}" value="${Math.round(pos)}" data-action="seek" data-entity="${esc(pid)}" style="--p:${pct}%">
          <div class="times"><span data-progress="pos">${this._fmtDur(pos)}</span><span>${this._fmtDur(dur)}</span></div>` : `
          <div class="live-row"><span class="live ${playing ? "on" : ""}"><i></i>${a.media_title ? "Live stream" : "No track"}</span></div>`}
          <div class="np-title">${esc(a.media_title || (playing ? "Playing" : "Nothing playing"))}</div>
          <div class="np-artist">${esc(a.media_artist || this._name(pid))}</div>
          <div class="np-album">${esc(a.media_album_name || "")}</div>
          <div class="controls">
            <button class="ctl ${a.shuffle ? "lit" : ""}" data-action="shuffle" data-entity="${esc(pid)}">${ic("shuffle")}</button>
            <button class="ctl" data-action="media" data-svc="media_previous_track" data-entity="${esc(pid)}">${ic("skip-back")}</button>
            <button class="ctl big" data-action="media" data-svc="media_play_pause" data-entity="${esc(pid)}">${ic(playing ? "pause" : "play")}</button>
            <button class="ctl" data-action="media" data-svc="media_next_track" data-entity="${esc(pid)}">${ic("skip-forward")}</button>
            <button class="ctl ${repeat !== "off" ? "lit" : ""}" data-action="repeat" data-entity="${esc(pid)}">${ic(repeat === "one" ? "repeat-1" : "repeat")}</button>
          </div>
        </div>
        <div class="music-side">
          <section class="play-card">
            <div class="pc-head">
              <span class="pc-ic">${ic("list-music")}</span>
              <div><b>Play music</b><small>Pinned &amp; recently played · plays on ${esc(this._name(pid))}</small></div>
            </div>
            <div class="pc-tiles">
              ${tiles.length ? tiles.map((t) => this._renderMediaTile(t)).join("") : `<div class="empty">${this._libraryError ? esc(this._libraryError) : "Loading library…"}</div>`}
            </div>
            <button class="browse" data-action="browse">${ic("list-music")} Browse all ${all.length || ""} stations &amp; playlists ${ic("chevron-right")}</button>
          </section>
          <div class="vol-row">
            <button class="vol-ic" data-action="mute" data-entity="${esc(pid)}">${ic(a.is_volume_muted ? "volume-x" : "volume-2")}</button>
            <input type="range" class="slider amber" min="0" max="100" value="${vol}" data-action="volume" data-entity="${esc(pid)}" style="--p:${vol}%">
            <span class="vol-pct" data-vol>${vol}%</span>
          </div>
          <div class="section-label amber-label">${ic("speaker")} Playing on</div>
          <div class="players">
            ${players.map((p) => {
              const ps = this._st(p);
              const active = p === pid;
              const sub = active ? (ps.state === "playing" ? "Playing" : ps.state.replace(/^./, (c) => c.toUpperCase())) : playing ? "Tap to move music here" : "Tap to select";
              return `<button class="player ${active ? "on" : ""}" data-action="player" data-entity="${esc(p)}">
                <span class="pl-ic">${ic(ps.attributes.device_class === "tv" || /tv|samsung|lg/i.test(p) ? "tv" : "speaker")}</span>
                <span><b>${esc(this._config.music?.names?.[p] || this._name(p))}</b><small>${esc(sub)}</small></span>
              </button>`;
            }).join("")}
          </div>
        </div>
      </div>`;
  }

  _renderMediaTile(t) {
    return `
      <button class="m-tile" data-action="play-uri" data-uri="${esc(t.uri)}" data-type="${esc(t.media_type)}">
        <span class="m-art">
          ${t.image ? `<img src="${esc(t.image.replace(/^http:/, "https:"))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ""}
          <span class="m-ph">${ic(t.media_type === "radio" ? "radio" : "list-music")}</span>
          ${t.pin ? `<i class="pin">${ic("pin")}</i>` : ""}
          <i class="m-play">${ic("play")}</i>
        </span>
        <span class="m-name">${esc(t.name)}</span>
      </button>`;
  }

  _mediaPos(s) {
    const a = s.attributes;
    if (a.media_position == null) return 0;
    let pos = a.media_position;
    if (s.state === "playing" && a.media_position_updated_at) {
      pos += (Date.now() - new Date(a.media_position_updated_at).getTime()) / 1000;
    }
    return Math.max(0, Math.min(pos, a.media_duration || pos));
  }

  _fmtDur(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
  }

  async _ensureLibrary() {
    if (this._libraryLoading || (this._library && Date.now() - this._libraryAt < 600000)) return;
    this._libraryLoading = true;
    try {
      let entry = this._config.music?.config_entry_id;
      if (!entry) {
        const entries = await this._hass.callWS({ type: "config_entries/get", domain: "music_assistant" });
        entry = entries?.[0]?.entry_id;
      }
      if (!entry) throw new Error("Music Assistant integration not found");
      const get = async (media_type) => {
        const r = await this._hass.connection.sendMessagePromise({
          type: "call_service",
          domain: "music_assistant",
          service: "get_library",
          service_data: { config_entry_id: entry, media_type, limit: 500, order_by: "last_played_desc" },
          return_response: true,
        });
        return r?.response?.items || [];
      };
      const [radio, playlist] = await Promise.all([get("radio"), get("playlist")]);
      this._library = { radio, playlist };
      this._libraryAt = Date.now();
      this._libraryError = null;
    } catch (err) {
      this._libraryError = err?.message || "Could not load the library";
      this._libraryAt = Date.now();
      this._library = this._library || { radio: [], playlist: [] };
    } finally {
      this._libraryLoading = false;
      if (this._view === "music" || this._modal?.type === "browse") this._render();
    }
  }

  // ---------------------------------------------------------------- modals

  _renderModal() {
    const m = this._modal;
    let body = "";
    if (m.type === "alarms") body = this._renderAlarmsModal();
    else if (m.type === "forecast") body = this._renderForecastModal();
    else if (m.type === "unlock" || m.type === "confirm") body = this._renderConfirmModal(m);
    else if (m.type === "browse") body = this._renderBrowseModal();
    else if (m.type === "power") body = this._renderPowerModal();
    else if (m.type === "settings") body = this._renderSettingsModal();
    else if (m.type === "cameras") body = this._renderCamerasModal();
    return `<div class="scrim" data-action="close-scrim"><div class="modal m-${esc(m.type)}" role="dialog">${body}</div></div>`;
  }

  _modalHead(icon, title, sub) {
    return `
      <div class="m-head">
        <span class="sq-ic lg">${ic(icon)}</span>
        <div><b>${esc(title)}</b><small>${esc(sub)}</small></div>
        <button class="close" data-action="close">${ic("x")}</button>
      </div>`;
  }

  _renderAlarmsModal() {
    const presets = this._config.alarm_presets || [
      { label: "Work day", time: "07:00", days: [1, 2, 3, 4, 5] },
      { label: "Day off", time: "09:00", days: [0, 6] },
    ];
    const timerPresets = this._config.timer_presets || [5, 20];
    const dayNames = ["S", "M", "T", "W", "T", "F", "S"];
    const alarmRows = this._alarms.map((a) => `
      <div class="row-item">
        <div><b>${esc(a.time)}</b><small>${esc(a.label)}${a.days?.length ? ` · ${a.days.map((d) => dayNames[d]).join(" ")}` : " · once"}</small></div>
        <button class="close sm" data-action="del-alarm" data-id="${a.id}">${ic("x")}</button>
      </div>`).join("");
    const timerRows = this._timers.map((t) => `
      <div class="row-item">
        <div><b data-timer="${t.id}">${this._fmtRemain(t)}</b><small>${t.minutes} min timer</small></div>
        <button class="close sm" data-action="del-timer" data-id="${t.id}">${ic("x")}</button>
      </div>`).join("");
    const custom = this._modal.customAlarm;
    return `
      ${this._modalHead("bell", "Alarms & timers", `Up to ${MAX_ALARMS} of each · rings on this tablet`)}
      <div class="m-cols">
        <section class="m-panel">
          <div class="m-label">${ic("bell")} Alarms <span>${this._alarms.length}/${MAX_ALARMS}</span></div>
          ${alarmRows || `<div class="row-item empty-row"><div><b>None set</b><small>Pick a preset or create one</small></div></div>`}
          <div class="preset-row">
            ${presets.map((p, i) => `<button class="preset" data-action="add-alarm" data-idx="${i}" ${this._alarms.length >= MAX_ALARMS ? "disabled" : ""}><small>${esc(p.label)}</small><b>${esc(p.time)}</b></button>`).join("")}
          </div>
          ${custom ? `
            <div class="custom-alarm">
              <button class="step" data-action="ca" data-d="-60">−1h</button>
              <button class="step" data-action="ca" data-d="-5">−5</button>
              <b>${pad2(Math.floor(custom / 60))}:${pad2(custom % 60)}</b>
              <button class="step" data-action="ca" data-d="5">+5</button>
              <button class="step" data-action="ca" data-d="60">+1h</button>
              <button class="start" data-action="save-custom">${ic("check")} Set</button>
            </div>` : `
            <button class="dashed" data-action="custom-alarm" ${this._alarms.length >= MAX_ALARMS ? "disabled" : ""}>${ic("plus")} Custom alarm</button>`}
        </section>
        <section class="m-panel">
          <div class="m-label">${ic("timer")} Timers <span>${this._timers.length}/${MAX_TIMERS}</span></div>
          ${timerRows || `<div class="row-item empty-row"><div><b>None running</b><small>Pick a preset or set minutes</small></div></div>`}
          <div class="preset-row">
            ${timerPresets.map((m) => `<button class="preset" data-action="add-timer" data-min="${m}" ${this._timers.length >= MAX_TIMERS ? "disabled" : ""}><small>Timer</small><b>${m} min</b></button>`).join("")}
          </div>
          <div class="custom-alarm">
            <button class="step" data-action="tm" data-d="-5">−5</button>
            <button class="step" data-action="tm" data-d="-1">−1</button>
            <b>${this._customMinutes} min</b>
            <button class="step" data-action="tm" data-d="1">+1</button>
            <button class="step" data-action="tm" data-d="5">+5</button>
            <button class="start" data-action="add-timer" data-min="${this._customMinutes}" ${this._timers.length >= MAX_TIMERS ? "disabled" : ""}>${ic("play")} Start</button>
          </div>
        </section>
      </div>`;
  }

  _renderForecastModal() {
    const id = this._weatherId();
    const s = this._st(id);
    const unit = s?.attributes.temperature_unit;
    const days = (this._daily || []).slice(0, 5);
    const lows = days.map((d) => Number(d.templow ?? d.temperature));
    const highs = days.map((d) => Number(d.temperature));
    const min = Math.min(...lows);
    const max = Math.max(...highs);
    const lang = this._hass.locale?.language;
    return `
      ${this._modalHead("cloud-sun", "5-day forecast", s ? `${(WEATHER[s.state] || WEATHER.cloudy)[1]} now · ${this._fmtTemp(s.attributes.temperature, unit)}` : "")}
      <div class="fc-list">
        ${days.map((d, i) => {
          const [icn, lbl, col] = WEATHER[d.condition] || WEATHER.cloudy;
          const lo = Number(d.templow ?? d.temperature);
          const hi = Number(d.temperature);
          const left = ((lo - min) / (max - min || 1)) * 100;
          const width = Math.max(4, ((hi - lo) / (max - min || 1)) * 100);
          return `
            <div class="fc-row">
              <b class="fc-day">${i === 0 ? "Today" : new Date(d.datetime).toLocaleDateString(lang, { weekday: "short" })}</b>
              <span class="w-ic sm" style="color:${col}">${ic(icn)}</span>
              <span class="fc-cond">${esc(lbl)}${d.precipitation_probability ? ` · ${Math.round(d.precipitation_probability)}%` : ""}</span>
              <span class="fc-lo">${this._fmtTemp(d.templow, unit)}</span>
              <span class="fc-bar"><i style="left:${left}%;width:${width}%"></i></span>
              <span class="fc-hi">${this._fmtTemp(d.temperature, unit)}</span>
            </div>`;
        }).join("") || `<div class="empty">Forecast not available yet.</div>`}
      </div>`;
  }

  _renderConfirmModal(m) {
    return `
      ${this._modalHead(m.icon || "lock-open", m.title, m.sub)}
      <div class="confirm-row">
        <button class="pill-btn wide" data-action="close">Cancel</button>
        <button class="start wide" data-action="${esc(m.ok_action || "confirm-unlock")}" data-entity="${esc(m.entity || "")}" data-idx="${m.idx ?? ""}">${ic(m.icon || "lock-open")} ${esc(m.ok || "Unlock")}</button>
      </div>`;
  }

  _renderBrowseModal() {
    const tab = this._modal.tab || "radio";
    const lib = this._library || { radio: [], playlist: [] };
    const items = lib[tab] || [];
    return `
      ${this._modalHead("list-music", "Browse music", `Plays on ${this._name(this._activePlayer())}`)}
      <div class="tabs">
        <button class="${tab === "radio" ? "on" : ""}" data-action="tab" data-tab="radio">Stations · ${lib.radio.length}</button>
        <button class="${tab === "playlist" ? "on" : ""}" data-action="tab" data-tab="playlist">Playlists · ${lib.playlist.length}</button>
      </div>
      <div class="browse-grid">${items.map((t) => this._renderMediaTile(t)).join("") || `<div class="empty">Nothing here.</div>`}</div>`;
  }

  _renderSettingsModal() {
    const all = this._config.rooms || Object.keys(this._hass.areas || {});
    return `
      ${this._modalHead("sliders-vertical", "Tablet settings", "Saved on this tablet only")}
      <div class="m-label">Rooms in the sidebar</div>
      <div class="chip-row">
        ${all.filter((a) => this._hass.areas[a]).map((a) => `<button class="chip ${this._prefs.hiddenRooms.includes(a) ? "" : "on"}" data-action="room-pref" data-area="${esc(a)}">${ic(this._areaIcon(a))}${esc(this._areaName(a))}</button>`).join("")}
      </div>
      <div class="m-label">Clock</div>
      <div class="chip-row">
        <button class="chip ${this._hour12() ? "on" : ""}" data-action="clock-pref" data-v="12">12-hour</button>
        <button class="chip ${this._hour12() ? "" : "on"}" data-action="clock-pref" data-v="24">24-hour</button>
        <button class="chip" data-action="test-chime">${ic("bell")} Test chime</button>
      </div>
      <div class="m-label">Screen saver after</div>
      <div class="chip-row">
        ${[0, 2, 5, 10, 30].map((m) => `<button class="chip ${this._prefs.ssDelay === m ? "on" : ""}" data-action="ss-delay" data-v="${m}">${m ? `${m} min` : "Never"}</button>`).join("")}
      </div>
      <div class="m-label">Screen saver shows</div>
      <div class="chip-row">
        <button class="chip ${this._prefs.ssMode !== "clock" ? "on" : ""}" data-action="ss-mode" data-v="blank">Black screen</button>
        <button class="chip ${this._prefs.ssMode === "clock" ? "on" : ""}" data-action="ss-mode" data-v="clock">Dim clock</button>
      </div>
      <div class="ver">Kiosk Satellite ${VERSION}</div>`;
  }

  _renderCamerasModal() {
    const cams = Object.keys(this._hass.states).filter((id) => id.startsWith("camera.") && this._visible(id));
    return `
      ${this._modalHead("camera", "Cameras", `${cams.length} feed${cams.length === 1 ? "" : "s"}`)}
      <div class="cam-grid">${cams.map((c) => `<button class="cam" data-action="more" data-entity="${esc(c)}"><img src="${esc(this._st(c).attributes.entity_picture)}" alt=""><span>${esc(this._name(c))}</span></button>`).join("")}</div>`;
  }

  _renderRinging() {
    const r = this._ringing;
    return `
      <div class="scrim ringing">
        <div class="modal ring">
          <span class="ring-ic">${ic(r.kind === "timer" ? "timer" : "alarm-clock")}</span>
          <div class="ring-title">${esc(r.title)}</div>
          <div class="ring-sub">${esc(r.sub)}</div>
          <div class="confirm-row">
            ${r.kind === "alarm" ? `<button class="pill-btn wide" data-action="snooze">Snooze 9 min</button>` : ""}
            <button class="start wide" data-action="dismiss">${ic("check")} Dismiss</button>
          </div>
        </div>
      </div>`;
  }

  // ---------------------------------------------------------------- alarms & timers

  _nextAlarm() {
    if (!this._alarms.length) return null;
    const now = new Date();
    let best = null;
    for (const a of this._alarms) {
      const t = this._nextOccurrence(a, now);
      if (t && (!best || t < best.t)) best = { ...a, t };
    }
    return best;
  }

  _nextOccurrence(a, from) {
    const [h, m] = a.time.split(":").map(Number);
    for (let i = 0; i < 8; i++) {
      const d = new Date(from);
      d.setDate(d.getDate() + i);
      d.setHours(h, m, 0, 0);
      if (d <= from) continue;
      if (!a.days?.length || a.days.includes(d.getDay())) return d;
    }
    return null;
  }

  _fmtRemain(t) {
    return this._fmtDur(Math.max(0, (t.end - Date.now()) / 1000));
  }

  _saveAT() {
    lsSet("alarms", this._alarms);
    lsSet("timers", this._timers);
  }

  _checkAlarms(now) {
    const key = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
    for (const a of [...this._alarms]) {
      if (a.time !== `${pad2(now.getHours())}:${pad2(now.getMinutes())}`) continue;
      if (a.days?.length && !a.days.includes(now.getDay())) continue;
      if (a.lastRang === key) continue;
      a.lastRang = key;
      if (!a.days?.length) this._alarms = this._alarms.filter((x) => x.id !== a.id);
      this._saveAT();
      this._ring({ kind: "alarm", title: a.time, sub: a.label, alarm: a });
    }
    for (const t of [...this._timers]) {
      if (t.end <= now.getTime()) {
        this._timers = this._timers.filter((x) => x.id !== t.id);
        this._saveAT();
        this._ring({ kind: "timer", title: "Time's up", sub: `${t.minutes} min timer` });
      }
    }
  }

  _ring(r) {
    this._ringing = r;
    this._dim = false;
    this._startRinging();
    this._render();
  }

  _startRinging() {
    if (this._ringTimer) return;
    const beep = () => {
      try {
        this._ac = this._ac || new (window.AudioContext || window.webkitAudioContext)();
        const ac = this._ac;
        if (ac.state === "suspended") ac.resume();
        [0, 0.18, 0.36].forEach((off) => {
          const o = ac.createOscillator();
          const g = ac.createGain();
          o.type = "sine";
          o.frequency.value = 880;
          g.gain.setValueAtTime(0.0001, ac.currentTime + off);
          g.gain.exponentialRampToValueAtTime(0.4, ac.currentTime + off + 0.02);
          g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + off + 0.15);
          o.connect(g).connect(ac.destination);
          o.start(ac.currentTime + off);
          o.stop(ac.currentTime + off + 0.16);
        });
      } catch {
        /* no audio available; the on-screen alert still shows */
      }
    };
    beep();
    this._ringTimer = setInterval(beep, 1200);
  }

  _stopRinging() {
    clearInterval(this._ringTimer);
    this._ringTimer = null;
  }

  // ---------------------------------------------------------------- periodic updates

  _onTick() {
    if (!this.shadowRoot || !this._hass) return;
    const now = new Date();
    this._checkAlarms(now);
    const t = this._clockHTML(now);
    this.shadowRoot.querySelectorAll('[data-clock="big"]').forEach((el) => {
      if (el.innerHTML !== t) el.innerHTML = t;
    });
    if (now.getSeconds() === 0 && now.getHours() === 0 && now.getMinutes() === 0) this._render();
    this.shadowRoot.querySelectorAll("[data-timer]").forEach((el) => {
      const timer = this._timers.find((x) => x.id === el.dataset.timer);
      if (timer) el.textContent = this._fmtRemain(timer);
    });
    if (this._view === "av" && now.getSeconds() % 30 === 0) {
      const el = this.shadowRoot.querySelector("[data-fresh]");
      if (el) el.textContent = this._avFresh();
    }
    if (this._view === "music" && !this._holdRender) {
      const s = this._hass.states[this._activePlayer()];
      const el = this.shadowRoot.querySelector('[data-progress="pos"]');
      const seek = this.shadowRoot.querySelector(".seek");
      if (s && el && s.state === "playing") {
        const pos = this._mediaPos(s);
        el.textContent = this._fmtDur(pos);
        if (seek && s.attributes.media_duration) {
          seek.value = Math.round(pos);
          seek.style.setProperty("--p", `${(pos / s.attributes.media_duration) * 100}%`);
        }
      }
    }
  }

  _paintBattery() {
    const level = this._config.battery_entity ? Number(this._hass?.states[this._config.battery_entity]?.state) : this._battery?.level;
    const charging = this._battery?.charging;
    this.shadowRoot?.querySelectorAll("[data-battery]").forEach((el) => {
      if (level == null || isNaN(level)) {
        el.innerHTML = "";
        return;
      }
      el.innerHTML = `<span>${Math.round(level)}%</span><i class="batt ${level < 20 ? "low" : ""} ${charging ? "chg" : ""}"><i style="width:${Math.max(6, level)}%"></i></i>`;
    });
  }

  // ---------------------------------------------------------------- events

  _onInput(e) {
    const el = e.target;
    if (el.type !== "range") return;
    const max = Number(el.max) || 100;
    el.style.setProperty("--p", `${(Number(el.value) / max) * 100}%`);
    if (el.dataset.action === "volume") {
      const lbl = this.shadowRoot.querySelector("[data-vol]");
      if (lbl) lbl.textContent = `${el.value}%`;
    }
    if (el.dataset.action === "av-volume") {
      const min = Number(el.min);
      el.style.setProperty("--p", `${((Number(el.value) - min) / (max - min || 1)) * 100}%`);
      const lbl = this.shadowRoot.querySelector(`[data-avvol="${el.dataset.idx}"]`);
      if (lbl) lbl.textContent = `${el.value}%`;
    }
    if (el.dataset.action === "brightness") {
      const st = el.closest(".tile")?.querySelector(".tile-state");
      if (st) st.textContent = `On · ${el.value}%`;
    }
  }

  _onChange(e) {
    const el = e.target;
    const id = el.dataset.entity;
    const v = Number(el.value);
    if (el.dataset.action === "brightness") this._call("light", "turn_on", { brightness_pct: v }, { entity_id: id });
    else if (el.dataset.action === "volume") this._call("media_player", "volume_set", { volume_level: v / 100 }, { entity_id: id });
    else if (el.dataset.action === "seek") this._call("media_player", "media_seek", { seek_position: v }, { entity_id: id });
    else if (el.dataset.action === "av-volume") {
      const z = this._config.av.zones[Number(el.dataset.idx)];
      this._busyCall(`av:${el.dataset.idx}`, "number", "set_value", { value: v }, { entity_id: z.volume });
    } else if (el.dataset.action === "av-source" && el.value) {
      const z = this._config.av.zones[Number(el.dataset.idx)];
      this._holdSelect = false;
      el.blur();
      this._busyCall(`av:${el.dataset.idx}`, "select", "select_option", { option: el.value }, { entity_id: z.source });
    }
  }

  _onClick(e) {
    if (e.target.matches?.("input[type=range]")) return;
    const el = e.target.closest("[data-action]");
    if (!el || el.disabled) return;
    const act = el.dataset.action;
    const id = el.dataset.entity;
    // The scrim closes only when the tap lands on the scrim itself, not on the dialog inside it.
    if (act === "close-scrim") {
      if (e.target === el) this._closeModal();
      return;
    }
    e.stopPropagation();
    const h = this._actions[act];
    if (h) h.call(this, el, id);
  }

  _closeModal() {
    this._modal = null;
    this._render();
  }
}

KioskSatelliteCard.prototype._actions = {
  view(el) {
    this._view = el.dataset.view;
    this._modal = null;
    this._render();
  },
  toggle(el, id) {
    const d = id.split(".")[0];
    if (d === "media_player") {
      const s = this._hass.states[id];
      this._call("media_player", s.state === "off" ? "turn_on" : "turn_off", {}, { entity_id: id });
    } else if (d === "lock") {
      this._actions.lock.call(this, el, id);
    } else {
      this._call("homeassistant", "toggle", {}, { entity_id: id });
    }
  },
  activate(el, id) {
    this._call("homeassistant", "turn_on", {}, { entity_id: id });
  },
  more(el, id) {
    this._moreInfo(id);
  },
  "room-lights"(el, area) {
    const lights = this._roomParts(area).lights.filter((l) => !this._isGroup(this._hass.states[l]));
    const anyOn = lights.some((l) => this._hass.states[l]?.state === "on");
    this._call("light", anyOn ? "turn_off" : "turn_on", {}, { entity_id: anyOn ? lights.filter((l) => this._hass.states[l]?.state === "on") : lights });
  },
  "all-off"() {
    const on = this._allLights().filter((id) => this._hass.states[id]?.state === "on");
    if (on.length) this._call("light", "turn_off", {}, { entity_id: on });
  },
  lock(el, id) {
    const s = this._hass.states[id];
    if (s.state === "locked") {
      this._modal = { type: "unlock", entity: id, title: `Unlock ${this._config.lock_name || this._name(id)}?`, sub: "The door will be unlocked right away" };
      this._render();
    } else {
      this._call("lock", "lock", {}, { entity_id: id });
    }
  },
  // Scripts are called as script.<name>, which returns when the script has finished, so the button
  // stays busy through a six-room walk. script.turn_on would return as soon as it started.
  "av-script"(el, id) {
    this._busyCall(id, "script", id.split(".")[1]);
  },
  "av-refresh"(el, id) {
    this._busyCall(id, "button", "press", {}, { entity_id: id });
  },
  "av-power"(el) {
    const i = Number(el.dataset.idx);
    const z = this._config.av.zones[i];
    const on = this._isOn(this._st(z.power));
    this._busyCall(`av:${i}`, "switch", on ? "turn_off" : "turn_on", {}, { entity_id: z.power });
  },
  "av-mute"(el) {
    const i = Number(el.dataset.idx);
    const z = this._config.av.zones[i];
    const muted = this._st(z.mute)?.state === "on";
    this._busyCall(`av:${i}`, "switch", muted ? "turn_off" : "turn_on", {}, { entity_id: z.mute });
  },
  async "tv-activity"(el) {
    const tv = this._config.tv;
    const name = el.dataset.name;
    this._tvSay("Sending…");
    const ok = name === "PowerOff"
      ? await this._tryCall("remote", "turn_off", {}, { entity_id: tv.harmony })
      : await this._tryCall("remote", "turn_on", { activity: name }, { entity_id: tv.harmony });
    this._tvSay(ok ? "Done" : `${name === "PowerOff" ? "All Off" : name} failed`, ok ? "ok" : "err", true);
  },
  async "tv-volume"(el) {
    const tv = this._config.tv;
    this._tvSay("Sending…");
    const ok = await this._tryCall("remote", "send_command",
      { device: tv.volume_device || "Integra AV Receiver", command: el.dataset.cmd }, { entity_id: tv.harmony });
    this._tvSay(ok ? "Done" : "Volume not sent", ok ? "ok" : "err", true);
  },
  async "tv-key"(el) {
    const tv = this._config.tv;
    const key = tv.pad?.[el.dataset.key];
    if (!key || this._st(tv.player)?.state !== "on") return;
    const ok = await this._tryCall("remote", "send_command", { command: key }, { entity_id: tv.remote });
    if (!ok) this._tvSay("Key not sent", "err", true);
  },
  async "tv-shortcut"(el) {
    const tv = this._config.tv;
    const sc = tv.shortcuts?.[Number(el.dataset.idx)];
    if (!sc) return;
    const call = sc.kind === "source" ? ["media_player", "select_source", { source: sc.value }, tv.player]
      : sc.kind === "app" ? ["media_player", "play_media", { media_content_type: "app", media_content_id: sc.value }, tv.player]
      : ["remote", "send_command", { command: sc.value }, tv.remote];
    const ok = await this._tryCall(call[0], call[1], call[2], { entity_id: call[3] });
    this._tvSay(ok ? "Done" : `${sc.label} failed`, ok ? "ok" : "err", true);
  },
  // Not optimistic: the button stays busy until the set reports the new state, which took up to
  // 11.7 s from cold, and gives up after 30 s.
  async "tv-power"() {
    const tv = this._config.tv;
    if (this._tvPending) return;
    const want = this._st(tv.player)?.state === "on" ? "off" : "on";
    this._tvPending = {
      want,
      timer: setTimeout(() => {
        this._tvPending = null;
        this._tvSay("TV did not respond", "err", true);
      }, 30000),
    };
    this._render();
    const ok = await this._tryCall("media_player", want === "on" ? "turn_on" : "turn_off", {}, { entity_id: tv.player });
    if (!ok) {
      clearTimeout(this._tvPending?.timer);
      this._tvPending = null;
      this._tvSay("TV power failed", "err", true);
    }
  },
  irr(el) {
    const i = Number(el.dataset.idx);
    const z = this._config.irrigation.zones[i];
    if (this._isOn(this._st(z.entity))) {
      this._busyCall(`irr:${i}`, "switch", "turn_off", {}, { entity_id: z.entity });
    } else if (this._config.irrigation.confirm_start !== false) {
      const name = z.name || this._name(z.entity);
      this._modal = { type: "confirm", icon: "droplets", title: `Start ${name}?`, sub: "The zone starts watering right away", ok: "Start", ok_action: "irr-start", idx: i };
      this._render();
    } else {
      this._busyCall(`irr:${i}`, "switch", "turn_on", {}, { entity_id: z.entity });
    }
  },
  "irr-start"(el) {
    const i = Number(el.dataset.idx);
    this._closeModal();
    this._busyCall(`irr:${i}`, "switch", "turn_on", {}, { entity_id: this._config.irrigation.zones[i].entity });
  },
  "power-today"() {
    this._modal = { type: "power" };
    this._render();
  },
  "open-url"(el) {
    window.open(el.dataset.url, "_blank", "noopener");
  },
  "confirm-unlock"(el, id) {
    this._call("lock", "unlock", {}, { entity_id: id });
    this._closeModal();
  },
  zone(el) {
    this._climateIdx = Number(el.dataset.idx);
    this._render();
  },
  temp(el, id) {
    const s = this._hass.states[id];
    const a = s.attributes;
    const step = a.target_temp_step || (a.temperature_unit === "°F" ? 1 : 0.5);
    const attr = el.dataset.attr;
    const d = Number(el.dataset.delta) * step;
    const clamp = (v) => Math.min(a.max_temp ?? 99, Math.max(a.min_temp ?? 40, v));
    if (attr === "temperature") {
      this._call("climate", "set_temperature", { temperature: clamp(Number(a.temperature) + d) }, { entity_id: id });
    } else {
      let lo = Number(a.target_temp_low);
      let hi = Number(a.target_temp_high);
      if (attr === "target_temp_low") lo = clamp(lo + d);
      else hi = clamp(hi + d);
      if (hi - lo < 2) return this._toast("Heat and cool targets must stay at least 2° apart");
      this._call("climate", "set_temperature", { target_temp_low: lo, target_temp_high: hi }, { entity_id: id });
    }
  },
  hvac(el, id) {
    this._call("climate", "set_hvac_mode", { hvac_mode: el.dataset.mode }, { entity_id: id });
  },
  async scene(el) {
    const sc = this._scenes()[Number(el.dataset.index)];
    if (!sc) return;
    if (this._sceneOn(sc) && !sc.activate_only) {
      await this._call("homeassistant", "turn_off", {}, { entity_id: this._sceneTargets(sc) });
      for (const o of sc.off || []) {
        const [domain, service] = o.service.split(".");
        await this._call(domain, service, o.data || {}, o.entity_id ? { entity_id: o.entity_id } : undefined);
      }
    } else {
      await this._call("homeassistant", "turn_on", {}, { entity_id: sc.activate });
    }
  },
  alarms() {
    this._modal = { type: "alarms" };
    this._render();
  },
  forecast() {
    this._modal = { type: "forecast" };
    this._render();
  },
  cameras() {
    this._modal = { type: "cameras" };
    this._render();
  },
  settings() {
    this._modal = { type: "settings" };
    this._render();
  },
  close() {
    this._closeModal();
  },
  "add-alarm"(el) {
    const presets = this._config.alarm_presets || [
      { label: "Work day", time: "07:00", days: [1, 2, 3, 4, 5] },
      { label: "Day off", time: "09:00", days: [0, 6] },
    ];
    const p = presets[Number(el.dataset.idx)];
    if (this._alarms.length >= MAX_ALARMS || this._alarms.some((a) => a.time === p.time && a.label === p.label)) return;
    this._alarms.push({ id: uid(), ...p });
    this._saveAT();
    this._render();
  },
  "custom-alarm"() {
    const n = new Date();
    this._modal.customAlarm = (n.getHours() * 60 + Math.ceil(n.getMinutes() / 5) * 5 + 60) % 1440;
    this._render();
  },
  ca(el) {
    this._modal.customAlarm = (this._modal.customAlarm + Number(el.dataset.d) + 1440) % 1440;
    this._render();
  },
  "save-custom"() {
    const m = this._modal.customAlarm;
    if (this._alarms.length < MAX_ALARMS) {
      this._alarms.push({ id: uid(), label: "Alarm", time: `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`, days: [] });
      this._saveAT();
    }
    this._modal.customAlarm = null;
    this._render();
  },
  "del-alarm"(el) {
    this._alarms = this._alarms.filter((a) => a.id !== el.dataset.id);
    this._saveAT();
    this._render();
  },
  tm(el) {
    this._customMinutes = Math.min(180, Math.max(1, this._customMinutes + Number(el.dataset.d)));
    this._render();
  },
  "add-timer"(el) {
    if (this._timers.length >= MAX_TIMERS) return;
    const minutes = Number(el.dataset.min);
    this._timers.push({ id: uid(), minutes, end: Date.now() + minutes * 60000 });
    this._saveAT();
    // Unlock Web Audio on this user gesture so the timer can ring later without one.
    try {
      this._ac = this._ac || new (window.AudioContext || window.webkitAudioContext)();
      this._ac.resume();
    } catch {
      /* ignore */
    }
    this._render();
  },
  "del-timer"(el) {
    this._timers = this._timers.filter((t) => t.id !== el.dataset.id);
    this._saveAT();
    this._render();
  },
  dismiss() {
    this._ringing = null;
    this._stopRinging();
    this._render();
  },
  snooze() {
    const end = Date.now() + 9 * 60000;
    if (this._timers.length < MAX_TIMERS) this._timers.push({ id: uid(), minutes: 9, end });
    this._saveAT();
    this._actions.dismiss.call(this);
  },
  dim() {
    this._dim = "clock";
    this._modal = null;
    this._render();
  },
  undim() {
    this._dim = false;
    this._render();
    this._ssArm();
  },
  "ss-delay"(el) {
    this._prefs.ssDelay = Number(el.dataset.v);
    lsSet("prefs", this._prefs);
    this._render();
    this._ssArm();
  },
  "ss-mode"(el) {
    this._prefs.ssMode = el.dataset.v;
    lsSet("prefs", this._prefs);
    this._render();
  },
  edit() {
    const u = new URL(window.location.href);
    u.searchParams.set("edit", "1");
    window.history.pushState(null, "", u.toString());
    window.dispatchEvent(new CustomEvent("location-changed"));
  },
  "room-pref"(el) {
    const a = el.dataset.area;
    const hidden = new Set(this._prefs.hiddenRooms);
    hidden.has(a) ? hidden.delete(a) : hidden.add(a);
    this._prefs.hiddenRooms = [...hidden];
    lsSet("prefs", this._prefs);
    this._render();
  },
  "clock-pref"(el) {
    this._prefs.clock24 = el.dataset.v === "24";
    lsSet("prefs", this._prefs);
    this._render();
  },
  "test-chime"() {
    this._startRinging();
    setTimeout(() => this._stopRinging(), 2500);
  },
  media(el, id) {
    this._call("media_player", el.dataset.svc, {}, { entity_id: id });
  },
  shuffle(el, id) {
    this._call("media_player", "shuffle_set", { shuffle: !this._hass.states[id].attributes.shuffle }, { entity_id: id });
  },
  repeat(el, id) {
    const order = ["off", "all", "one"];
    const cur = this._hass.states[id].attributes.repeat || "off";
    this._call("media_player", "repeat_set", { repeat: order[(order.indexOf(cur) + 1) % 3] }, { entity_id: id });
  },
  mute(el, id) {
    this._call("media_player", "volume_mute", { is_volume_muted: !this._hass.states[id].attributes.is_volume_muted }, { entity_id: id });
  },
  player(el, id) {
    const cur = this._activePlayer();
    if (id === cur) return;
    const curS = this._hass.states[cur];
    if (curS?.state === "playing") {
      this._call("music_assistant", "transfer_queue", { source_player: cur, auto_play: true }, { entity_id: id });
    }
    this._musicPlayer = id;
    lsSet("musicPlayer", id);
    this._render();
  },
  "play-uri"(el) {
    const pid = this._activePlayer();
    this._call("music_assistant", "play_media", { media_id: el.dataset.uri, media_type: el.dataset.type, enqueue: "replace" }, { entity_id: pid });
    if (this._modal?.type === "browse") this._closeModal();
  },
  browse() {
    this._modal = { type: "browse", tab: "radio" };
    this._render();
  },
  tab(el) {
    this._modal.tab = el.dataset.tab;
    this._render();
  },
};

const STYLES = `
:host {
  display: block;
  position: relative;
  overflow: hidden;
  --bg: #05080c;
  --card: rgba(18, 24, 33, 0.72);
  --card-solid: #0d1218;
  --line: rgba(148, 163, 184, 0.10);
  --line-2: rgba(148, 163, 184, 0.16);
  --text: #f1f5f9;
  --text-2: #94a3b8;
  --text-3: #64748b;
  --teal: #22d3ee;
  --teal-2: #0e7490;
  --teal-glow: rgba(34, 211, 238, 0.22);
  --amber: #fcd34d;
  --amber-2: #f5b82e;
  --orange: #fb923c;
  --orange-2: #ea580c;
  --blue: #60a5fa;
  font-family: 'Goudy Bookletter 1911', Georgia, serif;
  -webkit-font-smoothing: antialiased;
  color: var(--text);
}
* { box-sizing: border-box; }
button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; text-align: left; -webkit-tap-highlight-color: transparent; }
button:disabled { opacity: .4; cursor: default; }
b { font-weight: 600; }
small { display: block; }
.i { width: 18px; height: 18px; flex: none; display: block; }
.muted { color: var(--text-3) !important; }

.stage { position: relative; overflow: hidden; transform-origin: 0 0; }
.bg { position: absolute; inset: 0; background:
  radial-gradient(60% 55% at 100% 100%, rgba(76, 54, 120, 0.22), transparent 70%),
  radial-gradient(45% 40% at 55% 55%, rgba(120, 50, 30, 0.10), transparent 70%),
  radial-gradient(50% 50% at 0% 0%, rgba(14, 116, 144, 0.10), transparent 70%),
  var(--bg); transition: background .4s; }
.music-mode .bg { background:
  radial-gradient(70% 60% at 60% 40%, rgba(120, 90, 20, 0.16), transparent 70%),
  radial-gradient(60% 55% at 100% 100%, rgba(76, 54, 120, 0.12), transparent 70%), var(--bg); }
.app { position: relative; display: grid; grid-template-columns: 184px 1fr; gap: 12px; padding: 12px; height: 100%; }
.main { min-width: 0; min-height: 0; overflow-y: auto; scrollbar-width: none; }
.main::-webkit-scrollbar { display: none; }

.card { background: var(--card); border: 1px solid var(--line); border-radius: 20px; box-shadow: 0 1px 0 rgba(255,255,255,.03) inset, 0 10px 30px rgba(0,0,0,.25); backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px); }

/* sidebar */
.sidebar { display: flex; flex-direction: column; padding: 12px 10px 9px; min-height: 0;
  background: linear-gradient(180deg, rgba(20, 52, 60, 0.55) 0%, rgba(13, 22, 30, 0.75) 45%, rgba(10, 14, 20, 0.8) 100%); }
.brand { font-size: 15.5px; font-weight: 600; padding: 0 7px 6px; letter-spacing: -.01em; }
.nav-list { display: flex; flex-direction: column; gap: 3px; overflow-y: auto; min-height: 0; flex: 1; scrollbar-width: none; overscroll-behavior: contain; }
.nav-list::-webkit-scrollbar { display: none; }
.nav-list .nav { height: auto; flex: 1 1 44px; max-height: 44px; min-height: 30px; }
.nav-list.compact .nav { min-height: 26px; }
.nav-list.compact { gap: 2px; }
.nav-list.compact .nav-ic { width: 23px; height: 23px; border-radius: 7px; }
.nav-list.compact .nav-ic .i { width: 15px; height: 15px; }
.nav-sep { display: block; height: 1px; background: var(--line); margin: 2px 8px; flex: none; }
.nav-badge { margin-left: auto; min-width: 19px; height: 19px; padding: 0 5px; border-radius: 10px; background: rgba(34,211,238,.16); color: var(--teal); font-size: 10.5px; font-weight: 600; display: grid; place-items: center; flex: none; }
.nav-badge + .nav-dot { margin-left: 6px; }
.nav-dot { margin-left: auto; margin-right: 6px; width: 9px; height: 9px; border-radius: 50%; flex: none; }
.nav-dot.d-healthy { background: #3fd49a; box-shadow: 0 0 6px rgba(63,212,154,.6); }
.nav-dot.d-attention { background: #ffc107; box-shadow: 0 0 6px rgba(255,193,7,.6); }
.nav-dot.d-critical { background: #ff5252; box-shadow: 0 0 6px rgba(255,82,82,.6); }
.nav-dot.d-unknown { background: var(--text-2); }
.nav-list.overflow { scrollbar-width: thin; scrollbar-color: rgba(148,163,184,.35) transparent; padding-bottom: 14px;
  -webkit-mask-image: linear-gradient(180deg, #000 calc(100% - 22px), transparent); mask-image: linear-gradient(180deg, #000 calc(100% - 22px), transparent); }
.nav-list.overflow::-webkit-scrollbar { display: block; width: 4px; }
.nav-list.overflow::-webkit-scrollbar-thumb { background: rgba(148,163,184,.35); border-radius: 2px; }
.nav { display: flex; align-items: center; gap: 10px; height: 44px; padding: 0 7px; border-radius: 13px; border: 1px solid transparent; flex: none; transition: background .2s, border-color .2s; }
.nav-ic { width: 31px; height: 31px; border-radius: 10px; background: rgba(148,163,184,.08); display: grid; place-items: center; color: var(--text-2); flex: none; }
.nav-ic .i { width: 17px; height: 17px; }
.nav-label { font-size: 13px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.nav.active { border-color: rgba(34, 211, 238, 0.55); background: linear-gradient(90deg, rgba(34,211,238,.20), rgba(34,211,238,.07)); box-shadow: 0 0 22px rgba(34,211,238,.12), inset 0 0 12px rgba(34,211,238,.06); }
.nav.active .nav-ic { color: var(--teal); background: rgba(34,211,238,.14); box-shadow: 0 0 14px rgba(34,211,238,.25); }
.music-pill { display: flex; align-items: center; gap: 10px; margin-top: 7px; padding: 6px 7px; border-radius: 14px; background: rgba(252, 211, 77, 0.06); border: 1px solid rgba(252, 211, 77, 0.14); flex: none; }
.music-pill .nav-ic { background: rgba(252,211,77,.12); color: var(--amber); }
.music-pill.playing .nav-ic { box-shadow: 0 0 14px rgba(252,211,77,.35); }
.music-pill.active { border-color: rgba(252, 211, 77, 0.5); background: rgba(252,211,77,.12); box-shadow: 0 0 22px rgba(252,211,77,.12); }
.mp-text { min-width: 0; }
.mp-text b { font-size: 12.5px; display: block; }
.mp-text small { font-size: 10px; color: #d6b85a; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.foot { display: flex; align-items: center; gap: 6px; margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--line); flex: none; }
.tools { display: flex; gap: 5px; flex: none; }
.tool { width: 34px; height: 34px; border-radius: 11px; background: rgba(148,163,184,.07); border: 1px solid var(--line); display: grid; place-items: center; color: var(--text); }
.status { font-size: 10.5px; color: var(--text-2); display: flex; align-items: center; gap: 6px; padding: 0 5px; flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; }
.dot { width: 6px; height: 6px; border-radius: 50%; background: var(--teal); box-shadow: 0 0 8px var(--teal); flex: none; }
.dot.off { background: #f87171; box-shadow: 0 0 8px #f87171; }

/* shared bits */
.sq-ic { width: 37px; height: 37px; border-radius: 11px; display: grid; place-items: center; background: rgba(148,163,184,.08); color: var(--text-2); flex: none; }
.sq-ic.lg { width: 42px; height: 42px; border-radius: 12px; }
.sq-ic.on { color: var(--teal); background: rgba(34,211,238,.10); border: 1px solid rgba(34,211,238,.35); box-shadow: 0 0 16px rgba(34,211,238,.18); }
.sq-ic.warm { color: var(--orange); background: rgba(251,146,60,.10); border: 1px solid rgba(251,146,60,.35); }
.section-label { font-size: 10.5px; letter-spacing: .12em; text-transform: uppercase; color: var(--text-2); font-weight: 600; margin: 14px 4px 9px; display: flex; align-items: center; gap: 7px; }
.section-label.first { margin-top: 4px; }
.empty { color: var(--text-3); font-size: 12px; padding: 14px; }
.empty code { color: var(--text-2); }
.divider { height: 1px; background: var(--line); margin: 12px 0; }
.spacer { flex: 1; }
.pill-btn { height: 36px; padding: 0 14px; border-radius: 11px; background: rgba(148,163,184,.08); border: 1px solid var(--line-2); font-size: 12.5px; font-weight: 500; white-space: nowrap; }
.pill-btn.wide, .start.wide { flex: 1; height: 44px; justify-content: center; text-align: center; }
.battery { display: flex; align-items: center; gap: 7px; font-size: 11.5px; font-weight: 500; color: var(--text); }
.batt { position: relative; width: 23px; height: 12px; border: 1.5px solid rgba(241,245,249,.85); border-radius: 3.5px; padding: 1.5px; display: block; }
.batt::after { content: ""; position: absolute; right: -4px; top: 3px; width: 2px; height: 4px; border-radius: 0 1px 1px 0; background: rgba(241,245,249,.85); }
.batt > i { display: block; height: 100%; border-radius: 1.5px; background: var(--teal); box-shadow: 0 0 6px var(--teal); }
.batt.low > i { background: #f87171; box-shadow: none; }

/* home */
.home { display: grid; grid-template-columns: 248px 1fr; grid-template-rows: minmax(0, 1fr); gap: 12px; height: 100%; }
.col-left { display: flex; flex-direction: column; gap: 12px; min-height: 0; }
.col-right { min-width: 0; min-height: 0; overflow-y: auto; scrollbar-width: none; }
.col-right::-webkit-scrollbar { display: none; }
.clock-card { padding: 16px 16px 14px; background: linear-gradient(180deg, rgba(16, 32, 40, .7), rgba(14, 19, 26, .72)); flex: none; }
.clock { font-size: 62px; font-weight: 700; letter-spacing: -.035em; line-height: .95; font-variant-numeric: tabular-nums; }
.clock.sm { font-size: 34px; letter-spacing: -.03em; }
.ampm { font-size: .3em; font-weight: 600; letter-spacing: 0; color: var(--text-2); margin-left: .25em; vertical-align: .15em; }
.date-row { display: flex; align-items: flex-end; justify-content: space-between; margin-top: 12px; }
.day { font-size: 14.5px; font-weight: 600; }
.date { font-size: 11.5px; color: var(--text-2); margin-top: 2px; }
.at-row { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.at { display: flex; align-items: center; gap: 8px; min-width: 0; }
.at b { font-size: 14.5px; display: block; color: var(--text-2); white-space: nowrap; }
.at small { font-size: 10px; color: var(--text-3); }
.at-ic { width: 34px; height: 34px; border-radius: 10px; background: rgba(148,163,184,.07); display: grid; place-items: center; color: var(--text-3); flex: none; }
.at-ic.on { color: var(--teal); background: rgba(34,211,238,.1); }
.at-ic.on + span b { color: var(--text); }

.weather-card { padding: 14px 14px 12px; display: flex; flex-direction: column; flex: 1; min-height: 0; cursor: pointer;
  background: linear-gradient(180deg, rgba(15, 21, 30, .72), rgba(20, 16, 18, .72)); }
.w-top { display: flex; align-items: center; gap: 9px; position: relative; }
.w-temp { font-size: 44px; font-weight: 700; letter-spacing: -.03em; line-height: 1; }
.w-cond { font-size: 13px; color: var(--text-2); align-self: flex-start; margin-top: 6px; }
.w-ic .i { width: 34px; height: 34px; stroke-width: 1.6; }
.w-ic.sm .i { width: 22px; height: 22px; }
.w-more { position: absolute; right: 0; top: -2px; font-size: 10.5px; color: var(--text-2); }
.w-days { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); margin-top: 12px; padding: 10px 4px; border-radius: 12px; background: rgba(5, 8, 12, .45); border: 1px solid var(--line); }
.w-day { display: flex; flex-direction: column; align-items: center; gap: 4px; font-variant-numeric: tabular-nums; }
.w-day b { font-size: 14px; }
.w-day .lo { font-size: 15px; color: var(--text-2); }
.w-day .hi { font-size: 15px; font-weight: 600; }
.w-aqi { display: flex; flex-direction: column; align-items: center; margin: 8px 0 10px; }
.w-aqi small { font-size: 13px; font-weight: 600; letter-spacing: .06em; }
.w-aqi div { display: flex; align-items: center; gap: 8px; }
.w-aqi .i { width: 26px; height: 26px; stroke-width: 1.6; }
.w-aqi b { font-size: 30px; font-weight: 700; line-height: 1.05; }
.sun-row { display: grid; grid-template-columns: auto 1fr auto; align-items: end; gap: 8px; padding-top: 10px; border-top: 1px solid var(--line); }
.sun-t b { display: flex; align-items: center; gap: 5px; font-size: 12.5px; }
.sun-t b .i { width: 15px; height: 15px; color: var(--orange); }
.sun-t small { font-size: 9.5px; color: var(--text-3); margin-top: 1px; }
.sun-t.r { text-align: right; }
.sun-t.r b { justify-content: flex-end; }
.arc { width: 100%; height: 30px; }

.link-card { display: flex; align-items: center; gap: 12px; padding: 9px 12px; flex: none; width: 100%; }
.lc-ic { width: 34px; height: 34px; border-radius: 10px; background: rgba(148,163,184,.08); display: grid; place-items: center; color: var(--text-2); }
.lc-text b { font-size: 13.5px; display: block; }
.lc-text small { font-size: 10.5px; color: var(--text-2); }
.chev { margin-left: auto; color: var(--text-2); }
.link-card.armed .lc-ic { color: var(--teal); background: rgba(34,211,238,.1); }

.row-top { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.summary { display: flex; align-items: center; gap: 11px; height: 60px; padding: 0 12px; border-color: rgba(34,211,238,.18); }
.summary.lit { border-color: rgba(34,211,238,.35); box-shadow: 0 0 24px rgba(34,211,238,.08), 0 10px 30px rgba(0,0,0,.25); }
.sum-text { font-size: 14.5px; font-weight: 500; flex: 1; white-space: nowrap; }
.lock { width: 100%; }
.power { width: 100%; justify-content: space-around; gap: 6px; border-color: rgba(148,163,184,.14); }
.pw { display: flex; flex-direction: column; align-items: center; line-height: 1.1; }
.pw b { font-size: 21px; font-weight: 700; font-variant-numeric: tabular-nums; }
.pw b i { font-style: normal; font-size: 11px; font-weight: 500; margin-left: 2px; opacity: .8; }
.pw small { font-size: 10.5px; color: var(--text-2); }
.pw.solar b { color: #f9a825; }
.pw.house b { color: #42a5f5; }
.pw.grid b { color: #ab47bc; }
.pw.grid.pos b { color: #34d399; }
.pw.grid.neg b { color: #f87171; }
.modal.m-power { width: 420px; }
.nas-row.net b.pos { color: #34d399; }
.nas-row.net b.neg { color: #f87171; }
.lock-text b { font-size: 14px; display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.lock-text small { font-size: 10.5px; color: var(--text-2); }
.lock.unlocked { border-color: rgba(251,146,60,.4); }
.lock.unlocked .sq-ic { color: var(--orange); border-color: rgba(251,146,60,.4); background: rgba(251,146,60,.1); box-shadow: none; }
.dim-card { opacity: .5; }

.climate { margin-top: 12px; padding: 13px 13px 12px; border-color: rgba(251,146,60,.38);
  background: linear-gradient(135deg, rgba(60, 26, 14, .55), rgba(22, 16, 18, .72) 55%, rgba(18, 14, 22, .72)); box-shadow: 0 0 30px rgba(234,88,12,.08), 0 10px 30px rgba(0,0,0,.25); }
.climate.tone-cool { border-color: rgba(96,165,250,.38); background: linear-gradient(135deg, rgba(14, 36, 60, .55), rgba(14, 19, 26, .72) 55%); }
.climate.tone-cool .sq-ic.warm { color: var(--blue); border-color: rgba(96,165,250,.4); background: rgba(96,165,250,.1); }
.climate.tone-cool .ct-status { color: var(--blue); }
.climate.tone-off { border-color: var(--line-2); background: var(--card); box-shadow: none; }
.climate.tone-off .ct-status { color: var(--text-2); }
.ct-head { display: flex; align-items: center; gap: 10px; }
.ct-title { flex: 1; min-width: 0; }
.ct-title b { font-size: 16px; display: block; line-height: 1.15; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ct-status { font-size: 12px; color: var(--orange); font-weight: 500; display: block; margin-top: 2px; }
.zone-switch { display: inline-flex; gap: 3px; margin-top: 6px; padding: 2px; border-radius: 9px; background: rgba(0,0,0,.25); border: 1px solid var(--line); }
.zone-switch button { font-size: 10.5px; padding: 3px 9px; border-radius: 7px; color: var(--text-2); font-weight: 500; }
.zone-switch button.on { background: rgba(251,146,60,.18); color: var(--text); }
.ct-col { text-align: center; min-width: 46px; }
.ct-col small { font-size: 9.5px; color: var(--text-2); }
.ct-num { font-size: 25px; font-weight: 700; letter-spacing: -.03em; line-height: 1.1; }
.ct-indoor { padding: 0 10px; border-left: 1px solid var(--line-2); border-right: 1px solid var(--line-2); }
.ct-target { display: flex; align-items: center; gap: 4px; }
.round-btn { width: 34px; height: 34px; border-radius: 11px; display: grid; place-items: center; background: rgba(0,0,0,.25); border: 1px solid var(--line-2); color: var(--text); }
.round-btn.accent { border-color: rgba(251,146,60,.55); background: rgba(234,88,12,.12); color: var(--orange); }
.tone-cool .round-btn.accent { border-color: rgba(96,165,250,.55); background: rgba(59,130,246,.12); color: var(--blue); }
.mode-row { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 8px; margin-top: 12px; }
.mode { height: 39px; border-radius: 11px; background: rgba(0,0,0,.25); border: 1px solid var(--line); text-align: center; font-size: 12.5px; font-weight: 500; }
.mode.on { background: linear-gradient(180deg, rgba(234,88,12,.75), rgba(154,52,18,.75)); border-color: rgba(251,146,60,.8); box-shadow: 0 0 18px rgba(234,88,12,.3); color: #fff; }
.tone-cool .mode.on { background: linear-gradient(180deg, rgba(37,99,235,.75), rgba(30,64,175,.75)); border-color: rgba(96,165,250,.8); box-shadow: 0 0 18px rgba(59,130,246,.3); }
.tone-off .mode.on { background: rgba(148,163,184,.2); border-color: var(--line-2); box-shadow: none; }

/* tiles */
.tile-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 11px; }
.tile-grid.fav .tile { min-height: 158px; }
.tile { position: relative; display: flex; flex-direction: column; min-height: 137px; padding: 12px; border-radius: 18px; cursor: pointer;
  background: rgba(13, 18, 25, .72); border: 1px solid var(--line); transition: border-color .2s, background .2s, box-shadow .2s; }
.tile.on { border-color: rgba(34,211,238,.45); background: linear-gradient(160deg, rgba(14, 60, 70, .45), rgba(13, 18, 25, .72) 60%); box-shadow: 0 0 26px rgba(34,211,238,.10); }
.tile.unavail { opacity: .45; }
.tile-top { display: flex; justify-content: space-between; align-items: flex-start; }
.tile-ic { position: relative; width: 39px; height: 39px; border-radius: 11px; display: grid; place-items: center; background: rgba(148,163,184,.08); color: var(--text-2); }
.tile-ic .i { width: 19px; height: 19px; }
.tile-ic.on { color: var(--teal); background: rgba(34,211,238,.1); }
.tile-ic.rainbow { background: linear-gradient(rgba(13,18,25,1), rgba(13,18,25,1)) padding-box, linear-gradient(135deg, #2dd4bf, #818cf8 50%, #fb923c) border-box; border: 1.5px solid transparent; }
.badge { position: absolute; right: -7px; bottom: -7px; min-width: 19px; height: 19px; padding: 0 4px; border-radius: 10px; background: #111827; border: 1px solid var(--line-2); font-size: 9.5px; font-style: normal; font-weight: 600; display: grid; place-items: center; color: var(--text); }
.dots { color: var(--text-2); padding: 2px 4px; margin: -4px -4px 0 0; }
.tile-body { margin-top: auto; padding-top: 10px; }
.tile-area { font-size: 10.5px; color: var(--text-3); margin-bottom: 2px; }
.tile-name { font-size: 15px; display: block; line-height: 1.2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tile-state { font-size: 12px; color: var(--text-2); display: block; margin-top: 3px; }
.tile.on .tile-state { color: var(--teal); }

.slider { -webkit-appearance: none; appearance: none; width: 100%; height: 22px; margin: 8px 0 0; background: transparent; --p: 0%; --c: var(--teal); cursor: pointer; }
.slider::-webkit-slider-runnable-track { height: 7px; border-radius: 4px; background: linear-gradient(90deg, var(--c) var(--p), rgba(148,163,184,.18) var(--p)); }
.slider::-moz-range-track { height: 7px; border-radius: 4px; background: linear-gradient(90deg, var(--c) var(--p), rgba(148,163,184,.18) var(--p)); }
.slider::-webkit-slider-thumb { -webkit-appearance: none; width: 21px; height: 21px; margin-top: -7px; border-radius: 50%; background: #f8fafc; box-shadow: 0 0 10px rgba(34,211,238,.45); border: 0; }
.slider::-moz-range-thumb { width: 21px; height: 21px; border-radius: 50%; background: #f8fafc; border: 0; }
.tile:not(.on) .slider::-webkit-slider-thumb { background: #8b95a7; box-shadow: none; }
.slider.amber { --c: linear-gradient(90deg, #f5b82e, #fcd34d); }
.slider.amber::-webkit-slider-runnable-track { background: linear-gradient(90deg, #e3a92b, var(--amber) var(--p), rgba(148,163,184,.18) var(--p)); }
.slider.amber::-webkit-slider-thumb { box-shadow: 0 0 12px rgba(252,211,77,.5); }

/* room */
.room-top, .room-core { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 11px; }
.room-core { margin-top: 11px; }
.mini-clock { display: flex; align-items: center; justify-content: space-between; height: 60px; padding: 0 16px; background: linear-gradient(90deg, rgba(16, 36, 44, .7), rgba(14, 19, 26, .72)); }
.sensor, .radiator { display: flex; align-items: center; gap: 11px; height: 60px; padding: 0 12px; }
.sensor small, .radiator small { font-size: 10.5px; color: var(--text-2); }
.sensor-vals { display: flex; align-items: center; gap: 10px; }
.sensor-vals b, .radiator b { font-size: 19px; font-weight: 700; letter-spacing: -.02em; display: block; line-height: 1.15; }
.sensor-vals b.muted { font-size: 13px; font-weight: 500; }
.hum { display: flex; align-items: center; gap: 3px; font-size: 16px; font-weight: 600; color: var(--blue); }
.hum .i { width: 14px; height: 14px; }
.radiator { border-color: rgba(251,146,60,.25); background: linear-gradient(90deg, rgba(50, 22, 14, .5), rgba(16, 15, 20, .72)); cursor: pointer; }
.radiator .sq-ic.warm { border: 0; }
.warm-text { color: #fdba74; }
.radiator.none, .sensor.none { opacity: .45; cursor: default; }
.radiator.none b { font-size: 13px; color: var(--text-2); }
.core { display: flex; align-items: center; gap: 11px; height: 68px; padding: 0 12px; cursor: pointer; }
.core-text { flex: 1; min-width: 0; }
.core-text b { font-size: 15px; display: block; }
.core-text small { font-size: 11.5px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.core.on { border-color: rgba(34,211,238,.45); background: linear-gradient(90deg, rgba(14, 60, 70, .45), rgba(13, 18, 25, .72)); box-shadow: 0 0 24px rgba(34,211,238,.10); }
.core.on small { color: var(--teal); }
.core.none { opacity: .38; cursor: default; }
.switch { width: 40px; height: 23px; border-radius: 12px; background: rgba(148,163,184,.14); border: 1px solid var(--line-2); position: relative; flex: none; transition: background .2s; }
.switch i { position: absolute; top: 3px; left: 3px; width: 15px; height: 15px; border-radius: 50%; background: #8b95a7; transition: transform .2s, background .2s; }
.switch.on { background: rgba(34,211,238,.25); border-color: rgba(34,211,238,.55); }
.switch.on i { transform: translateX(17px); background: #f8fafc; box-shadow: 0 0 8px rgba(34,211,238,.6); }

/* scenes */
.scene-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 11px; }
.scene { display: flex; flex-direction: column; gap: 8px; min-height: 120px; padding: 14px; }
.scene b { font-size: 15px; margin-top: auto; }
.scene small { font-size: 11.5px; color: var(--text-2); }
.scene.on { border-color: rgba(34,211,238,.45); box-shadow: 0 0 24px rgba(34,211,238,.12); }
.scene.on small { color: var(--teal); }

/* music */
.music { height: 100%; display: grid; grid-template-columns: 1fr 1fr; gap: 26px; padding: 22px 28px; border-color: rgba(252,211,77,.10);
  background: linear-gradient(160deg, rgba(30, 26, 12, .6), rgba(12, 14, 18, .75) 55%); }
.np { display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 0; }
.art { position: relative; width: min(100%, 292px); aspect-ratio: 1; border-radius: 22px; overflow: hidden; background: rgba(148,163,184,.08); box-shadow: 0 20px 50px rgba(0,0,0,.5), 0 0 0 1px rgba(255,255,255,.04); }
.art img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; z-index: 1; }
.art-ph { position: absolute; inset: 0; display: grid; place-items: center; color: rgba(252,211,77,.35); }
.art-ph .i { width: 64px; height: 64px; stroke-width: 1.2; }
.seek { width: min(100%, 292px); margin-top: 18px; }
.times { width: min(100%, 292px); display: flex; justify-content: space-between; font-size: 10.5px; color: var(--text-2); font-variant-numeric: tabular-nums; }
.live-row { width: min(100%, 292px); display: flex; justify-content: center; margin-top: 18px; height: 37px; align-items: center; }
.live { display: inline-flex; align-items: center; gap: 7px; padding: 5px 12px; border-radius: 20px; font-size: 11px; font-weight: 600; letter-spacing: .08em; text-transform: uppercase; color: var(--text-2); background: rgba(148,163,184,.08); border: 1px solid var(--line); }
.live i { width: 7px; height: 7px; border-radius: 50%; background: var(--text-3); }
.live.on { color: var(--amber); border-color: rgba(252,211,77,.35); }
.live.on i { background: var(--amber); box-shadow: 0 0 8px var(--amber); animation: pulse-dot 1.6s infinite; }
@keyframes pulse-dot { 50% { opacity: .35; } }
.np-title { font-size: 23px; font-weight: 700; letter-spacing: -.02em; margin-top: 10px; text-align: center; max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.np-artist { font-size: 15px; margin-top: 4px; text-align: center; }
.np-album { font-size: 11.5px; color: var(--text-2); margin-top: 2px; min-height: 14px; text-align: center; }
.controls { display: flex; align-items: center; gap: 12px; margin-top: 14px; }
.ctl { width: 51px; height: 51px; border-radius: 15px; display: grid; place-items: center; background: rgba(148,163,184,.08); border: 1px solid var(--line); }
.ctl .i { width: 20px; height: 20px; }
.ctl.lit { color: var(--amber); border-color: rgba(252,211,77,.4); background: rgba(252,211,77,.08); }
.ctl.big { width: 74px; height: 74px; border-radius: 22px; color: #1a1406; background: linear-gradient(180deg, #fde68a, #f5b82e); border: 0; box-shadow: 0 0 34px rgba(245,184,46,.45); }
.ctl.big .i { width: 30px; height: 30px; fill: currentColor; }
.music-side { display: flex; flex-direction: column; justify-content: center; min-height: 0; }
.play-card { padding: 14px; border-radius: 20px; border: 1px solid rgba(252,211,77,.35); background: linear-gradient(160deg, rgba(60, 48, 14, .45), rgba(20, 18, 14, .6)); box-shadow: 0 0 30px rgba(252,211,77,.08); }
.pc-head { display: flex; align-items: center; gap: 11px; }
.pc-ic { width: 37px; height: 37px; border-radius: 11px; display: grid; place-items: center; background: var(--amber); color: #3a2a05; }
.pc-head b { font-size: 17px; display: block; }
.pc-head small { font-size: 11px; color: #cdb469; }
.pc-tiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 9px; margin-top: 12px; }
.m-tile { min-width: 0; }
.m-art { position: relative; display: block; aspect-ratio: 1; border-radius: 13px; overflow: hidden; background: rgba(148,163,184,.1); }
.m-art img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; z-index: 1; }
.m-ph { position: absolute; inset: 0; display: grid; place-items: center; color: rgba(252,211,77,.5); }
.m-ph .i { width: 30px; height: 30px; }
.pin { position: absolute; z-index: 2; left: 6px; top: 6px; width: 20px; height: 20px; border-radius: 50%; background: var(--amber); color: #3a2a05; display: grid; place-items: center; }
.pin .i { width: 11px; height: 11px; }
.m-play { position: absolute; z-index: 2; right: 6px; bottom: 6px; width: 25px; height: 25px; border-radius: 50%; background: var(--amber); color: #1a1406; display: grid; place-items: center; box-shadow: 0 2px 8px rgba(0,0,0,.4); }
.m-play .i { width: 12px; height: 12px; fill: currentColor; margin-left: 1px; }
.m-name { display: block; font-size: 11px; font-weight: 600; margin-top: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.browse { display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; height: 44px; margin-top: 12px; border-radius: 13px; background: linear-gradient(180deg, #fde68a, #f5c84c); color: #241a04; font-size: 14px; font-weight: 700; box-shadow: 0 0 22px rgba(245,200,76,.25); }
.vol-row { display: flex; align-items: center; gap: 12px; margin-top: 18px; padding-bottom: 14px; border-bottom: 1px solid var(--line); }
.vol-ic { width: 32px; height: 32px; border-radius: 10px; display: grid; place-items: center; background: rgba(148,163,184,.08); border: 1px solid var(--line); flex: none; }
.vol-row .slider { margin: 0; }
.vol-pct { font-size: 11.5px; color: var(--text-2); min-width: 32px; text-align: right; font-variant-numeric: tabular-nums; }
.amber-label { color: var(--text-2); }
.amber-label .i { width: 14px; height: 14px; color: var(--amber); }
.players { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; max-height: 126px; overflow-y: auto; scrollbar-width: none; }
.player { display: flex; align-items: center; gap: 10px; height: 51px; padding: 0 10px; border-radius: 14px; background: rgba(148,163,184,.05); border: 1px solid var(--line); min-width: 0; }
.player span:last-child { min-width: 0; }
.player b { font-size: 12.5px; display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.player small { font-size: 9.5px; color: var(--text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pl-ic { width: 31px; height: 31px; border-radius: 9px; display: grid; place-items: center; background: rgba(148,163,184,.08); color: var(--text-2); flex: none; }
.player.on { border-color: rgba(252,211,77,.55); background: rgba(252,211,77,.08); }
.player.on .pl-ic { color: var(--amber); background: rgba(252,211,77,.12); }
.player.on small { color: var(--amber); }

/* modals */
.scrim { position: absolute; inset: 0; z-index: 10; display: grid; place-items: center; background: rgba(2,4,8,.55); backdrop-filter: blur(6px); -webkit-backdrop-filter: blur(6px); animation: fade .18s ease-out; }
.scrim.settled, .scrim.settled .modal { animation: none; }
@keyframes fade { from { opacity: 0; } }
@keyframes pop { from { opacity: 0; transform: translateY(8px) scale(.98); } }
.modal { width: 664px; max-height: calc(100% - 48px); overflow-y: auto; padding: 18px; border-radius: 24px; background: linear-gradient(180deg, rgba(24, 30, 42, .96), rgba(14, 18, 26, .97)); border: 1px solid var(--line-2); box-shadow: 0 30px 80px rgba(0,0,0,.6); animation: pop .2s ease-out; scrollbar-width: none; }
.m-head { display: flex; align-items: center; gap: 12px; padding-bottom: 14px; border-bottom: 1px solid var(--line); margin-bottom: 14px; }
.m-head > div { flex: 1; }
.m-head b { font-size: 17px; display: block; }
.m-head small { font-size: 11.5px; color: var(--text-2); margin-top: 2px; }
.close { width: 38px; height: 38px; border-radius: 12px; display: grid; place-items: center; background: rgba(148,163,184,.1); border: 1px solid var(--line); flex: none; }
.close.sm { width: 30px; height: 30px; border-radius: 9px; }
.close.sm .i { width: 14px; height: 14px; }
.m-cols { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.m-panel { padding: 12px; border-radius: 18px; background: rgba(8, 11, 16, .5); border: 1px solid var(--line); display: flex; flex-direction: column; gap: 8px; }
.m-label { display: flex; align-items: center; gap: 7px; font-size: 10.5px; letter-spacing: .12em; text-transform: uppercase; color: var(--text-2); font-weight: 600; margin: 2px 2px 4px; }
.m-label .i { width: 14px; height: 14px; }
.m-label span { margin-left: auto; letter-spacing: 0; }
.row-item { display: flex; align-items: center; justify-content: space-between; padding: 9px 12px; border-radius: 12px; background: rgba(148,163,184,.06); border: 1px solid var(--line); }
.row-item b { font-size: 18px; display: block; font-variant-numeric: tabular-nums; }
.row-item small { font-size: 10.5px; color: var(--text-2); }
.empty-row b { color: var(--text-2); }
.preset-row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.preset { padding: 8px 12px; border-radius: 12px; background: rgba(148,163,184,.06); border: 1px solid var(--line); }
.preset small { font-size: 10px; color: var(--text-2); }
.preset b { font-size: 16px; }
.dashed { display: flex; align-items: center; justify-content: center; gap: 7px; height: 40px; border-radius: 12px; border: 1px dashed var(--line-2); font-size: 12.5px; font-weight: 500; }
.custom-alarm { display: flex; align-items: center; gap: 5px; }
.custom-alarm b { flex: 1; text-align: center; font-size: 16px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.step { width: 35px; height: 38px; border-radius: 11px; background: rgba(148,163,184,.08); border: 1px solid var(--line-2); text-align: center; font-size: 11.5px; font-weight: 600; flex: none; }
.start { display: flex; align-items: center; gap: 6px; height: 38px; padding: 0 12px; border-radius: 11px; background: rgba(14, 116, 144, .35); border: 1px solid rgba(34,211,238,.5); color: var(--text); font-size: 12.5px; font-weight: 600; box-shadow: 0 0 16px rgba(34,211,238,.15); flex: none; }
.start .i { width: 15px; height: 15px; }
.confirm-row { display: flex; gap: 10px; margin-top: 4px; }
.modal.m-unlock { width: 420px; }
/* a/v, irrigation, nas */
.page { display: flex; flex-direction: column; min-height: 100%; }
.page-head { display: flex; align-items: center; justify-content: space-between; }
.link-chip { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; color: var(--teal); padding: 4px 10px; border-radius: 12px; background: rgba(34,211,238,.08); border: 1px solid rgba(34,211,238,.3); }
.link-chip .i { width: 13px; height: 13px; }
.link-chip.bad { color: #f87171; background: rgba(248,113,113,.08); border-color: rgba(248,113,113,.35); }
.av-actions { display: flex; gap: 9px; }
.av-actions .pill-btn { display: inline-flex; align-items: center; gap: 7px; height: 40px; }
.av-actions .pill-btn .i { width: 16px; height: 16px; }
.pill-btn.busy, .av-zone.busy { opacity: .55; }
.av-fresh { font-size: 11.5px; color: var(--text-2); margin: 10px 4px 12px; }
.av-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 11px; }
.av-zone { padding: 13px; display: flex; flex-direction: column; gap: 11px; transition: opacity .2s; }
.av-zone.on { border-color: rgba(34,211,238,.4); }
.avz-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.avz-head b { font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.avz-btn { width: 36px; height: 36px; border-radius: 11px; display: grid; place-items: center; background: rgba(148,163,184,.08); border: 1px solid var(--line-2); color: var(--text-2); flex: none; }
.avz-btn .i { width: 17px; height: 17px; }
.avz-btn.on { color: var(--teal); background: rgba(34,211,238,.12); border-color: rgba(34,211,238,.45); }
.avz-btn:disabled { opacity: .4; }
.avz-src { width: 100%; height: 38px; border-radius: 11px; background: rgba(5,8,12,.5); border: 1px solid var(--line-2); color: var(--text); font: inherit; font-size: 13px; padding: 0 10px; }
.avz-src:disabled { opacity: .5; }
.avz-vol { display: flex; align-items: center; gap: 9px; }
.avz-vol .slider { margin: 0; flex: 1; }
.avz-vol .slider:disabled { opacity: .35; }
.irr-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 11px; }
.irr-zone { display: flex; align-items: center; gap: 12px; padding: 14px; text-align: left; }
.irr-zone.on { border-color: rgba(34,211,238,.45); box-shadow: 0 0 24px rgba(34,211,238,.12); }
.irr-text { display: flex; flex-direction: column; gap: 2px; flex: 1; min-width: 0; }
.irr-text b { font-size: 15px; }
.irr-text small { font-size: 11.5px; color: var(--text-2); }
.irr-zone.on .irr-text small { color: var(--teal); }
.irr-zone.disabled { border-color: rgba(255,82,82,.35); }
.irr-zone.disabled .sq-ic, .irr-zone.disabled small { color: #ff5252; }
.page.nas { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 11px; align-items: start; }
.nas-hero { display: flex; align-items: center; gap: 13px; padding: 16px; }
.nh-ic .i { width: 34px; height: 34px; stroke-width: 1.7; }
.nh-text { flex: 1; display: flex; flex-direction: column; }
.nh-text small { font-size: 10.5px; letter-spacing: .1em; text-transform: uppercase; color: var(--text-2); }
.nh-text b { font-size: 24px; }
.nas-hero .pill-btn { display: inline-flex; align-items: center; gap: 6px; }
.nas-hero .pill-btn .i { width: 14px; height: 14px; }
.h-healthy { background: rgba(50,210,130,.10); border-color: rgba(50,210,130,.4); } .h-healthy .nh-ic { color: #3fd49a; }
.h-attention { background: rgba(255,193,7,.12); border-color: rgba(255,193,7,.45); } .h-attention .nh-ic { color: #ffc107; }
.h-critical { background: rgba(255,82,82,.14); border-color: rgba(255,82,82,.5); } .h-critical .nh-ic { color: #ff5252; }
.h-unknown .nh-ic { color: var(--text-2); }
.nas-tiles { display: grid; gap: 9px; margin-top: 11px; }
.nas-tiles.two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.nas-tiles.three { grid-template-columns: repeat(3, minmax(0, 1fr)); margin-top: 0; }
.nas-tile { display: flex; flex-direction: column; gap: 3px; padding: 11px 12px; border-radius: 14px; background: var(--card); border: 1px solid var(--line); text-align: left; }
.nas-tile small { font-size: 10.5px; color: var(--text-2); }
.nas-tile b { font-size: 18px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.nas-checks { padding: 12px 12px 8px; }
.nas-row { display: flex; justify-content: space-between; align-items: center; width: 100%; padding: 7px 4px; border-bottom: 1px solid var(--line); font-size: 13px; text-align: left; }
.nas-row span { color: var(--text-2); }
.nas-row b { font-weight: 600; }
.nas-sec { font-size: 10.5px; letter-spacing: .1em; text-transform: uppercase; color: var(--text-3); margin: 11px 4px 3px; }
.modal.m-confirm { width: 420px; }
.page.tv { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 11px; align-items: start; }
.tv-card { padding: 14px; display: flex; flex-direction: column; }
.tv-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px; }
.tv-head .section-label { margin-bottom: 4px; }
.tv-badge { font-size: 11px; padding: 4px 10px; border-radius: 12px; color: var(--text-2); background: rgba(148,163,184,.08); border: 1px solid var(--line-2); }
.tv-badge.on { color: var(--teal); background: rgba(34,211,238,.08); border-color: rgba(34,211,238,.35); }
.tv-row { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 9px; }
.tv-btn { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 5px; min-height: 64px; border-radius: 14px; background: rgba(148,163,184,.07); border: 1px solid var(--line-2); font-size: 12.5px; color: var(--text); }
.tv-btn .i { width: 21px; height: 21px; color: var(--text-2); }
.tv-btn.active { border-color: rgba(34,211,238,.55); background: rgba(34,211,238,.12); }
.tv-btn.active .i { color: var(--teal); }
.tv-btn.off.active { border-color: var(--line-2); background: rgba(148,163,184,.07); }
.tv-btn:disabled { opacity: .35; }
.tv-btn.busy { opacity: .6; }
.tv-msg { min-height: 16px; margin: 10px 2px 0; font-size: 11.5px; color: var(--text-2); }
.tv-msg.ok { color: var(--teal); }
.tv-msg.err { color: #f87171; }
.tv-power { flex-direction: row; min-height: 48px; margin: 6px 0 12px; }
.tv-pad { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 9px; }
.tv-pad .pad-ok { border-color: rgba(34,211,238,.35); }


.fc-list { display: flex; flex-direction: column; gap: 6px; }
.fc-row { display: grid; grid-template-columns: 56px 30px 1fr 40px 150px 40px; align-items: center; gap: 10px; padding: 9px 12px; border-radius: 12px; background: rgba(148,163,184,.05); border: 1px solid var(--line); }
.fc-day { font-size: 13.5px; }
.fc-cond { font-size: 12px; color: var(--text-2); }
.fc-lo { text-align: right; color: var(--text-2); font-size: 13px; }
.fc-hi { font-size: 13px; font-weight: 600; }
.fc-bar { position: relative; height: 5px; border-radius: 3px; background: rgba(148,163,184,.14); }
.fc-bar i { position: absolute; top: 0; bottom: 0; border-radius: 3px; background: linear-gradient(90deg, var(--blue), var(--orange)); }
.tabs { display: flex; gap: 6px; margin-bottom: 12px; }
.tabs button { padding: 7px 14px; border-radius: 10px; font-size: 12.5px; font-weight: 500; background: rgba(148,163,184,.06); border: 1px solid var(--line); color: var(--text-2); }
.tabs button.on { color: #241a04; background: var(--amber); border-color: var(--amber); }
.modal.m-browse { width: 760px; }
.browse-grid { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 10px; }
.chip-row { display: flex; flex-wrap: wrap; gap: 7px; margin-bottom: 14px; }
.chip { display: flex; align-items: center; gap: 6px; padding: 7px 11px; border-radius: 10px; font-size: 12px; font-weight: 500; background: rgba(148,163,184,.06); border: 1px solid var(--line); color: var(--text-2); }
.chip .i { width: 14px; height: 14px; }
.chip.on { color: var(--text); border-color: rgba(34,211,238,.5); background: rgba(34,211,238,.12); }
.ver { font-size: 10px; color: var(--text-3); text-align: right; }
.cam-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.cam img { width: 100%; border-radius: 12px; display: block; }
.cam span { font-size: 12px; color: var(--text-2); }
.modal.ring { width: 380px; text-align: center; display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 26px; border-color: rgba(34,211,238,.4); box-shadow: 0 0 60px rgba(34,211,238,.18), 0 30px 80px rgba(0,0,0,.6); }
.ring-ic { width: 64px; height: 64px; border-radius: 20px; display: grid; place-items: center; color: var(--teal); background: rgba(34,211,238,.12); animation: pulse 1.2s ease-in-out infinite; }
.ring-ic .i { width: 32px; height: 32px; }
@keyframes pulse { 50% { box-shadow: 0 0 0 12px rgba(34,211,238,0); transform: scale(1.06); } 0%, 100% { box-shadow: 0 0 0 0 rgba(34,211,238,.35); } }
.ring-title { font-size: 34px; font-weight: 700; letter-spacing: -.02em; margin-top: 8px; }
.ring-sub { font-size: 13px; color: var(--text-2); margin-bottom: 12px; }
.ring .confirm-row { width: 100%; }

.dim-overlay { position: absolute; inset: 0; z-index: 20; background: #000; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; text-align: center; }
.dim-overlay > span { font-size: 120px; font-weight: 600; letter-spacing: -.04em; color: rgba(148,163,184,.35); font-variant-numeric: tabular-nums; }
.dim-overlay .ampm { color: inherit; }
.dim-overlay small { font-size: 12px; color: rgba(148,163,184,.3); }
.dim-overlay.blank { cursor: none; }
`;

if (!customElements.get("kiosk-satellite-card")) {
  customElements.define("kiosk-satellite-card", KioskSatelliteCard);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "kiosk-satellite-card",
    name: "Kiosk Satellite",
    description: "Full-screen wall tablet dashboard: rooms sidebar, home hub, room views, scenes and music.",
  });
  console.info(`%c KIOSK-SATELLITE %c ${VERSION} `, "background:#0e7490;color:#fff;border-radius:3px 0 0 3px", "background:#111827;color:#22d3ee;border-radius:0 3px 3px 0");
}
