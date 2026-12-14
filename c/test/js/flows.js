/* GATA Cloud Uploader - update flows (the equivalent of dfu_programmer.py's main()).
 *
 * Three user-facing modes, all built on the same phases:
 *   "controller" - DFU system firmware + controller application (ESP32 untouched)
 *   "cloud"      - DFU system firmware + ESP32 firmware only (application kept:
 *                  no FORMAT is sent, so after the ESP upload the controller's
 *                  own 15-second revalidation boots the existing app again)
 *   "both"       - everything (system + ESP32 + application)
 *
 * The 15-second update window: after DFU the bootloader waits 15 s and, if a
 * valid app exists, boots it. First-ever runs can lose that race (the browser
 * shows a one-time port-permission picker). _establishUpdateMode() therefore
 * retries the whole DFU+connect cycle - with the ALTERNATE B file, so the
 * version-mismatch window is guaranteed to reopen - after asking the user to
 * re-enter BOOT mode. In "controller"/"both" mode FORMAT is sent immediately
 * after connecting, which closes the window for good.
 */
"use strict";

const Flows = {
  cancelRequested: false,
  running: false,
  _wakeLock: null,

  cancel() { this.cancelRequested = true; },
  _ck() {
    if (this.cancelRequested) throw new UploaderError(I18N.t("err.cancelled"));
  },

  /* ------------------------------------------------ screen wake lock ----- */
  /* Phones must not sleep mid-flash: a suspended tab stops the USB transfer. */
  async _acquireWakeLock() {
    try {
      if (navigator.wakeLock && !this._wakeLock) {
        this._wakeLock = await navigator.wakeLock.request("screen");
        this._wakeLock.addEventListener("release", () => { this._wakeLock = null; });
        Util.info("Screen wake-lock acquired (device will not sleep during the update).");
      }
    } catch (e) { Util.warn("No wake-lock (" + e.message + ") - keep the screen on manually."); }
  },
  async _releaseWakeLock() {
    try { if (this._wakeLock) { await this._wakeLock.release(); this._wakeLock = null; } }
    catch (e) { /* ignore */ }
  },
  installWakeLockKeeper() {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && this.running) this._acquireWakeLock();
    });
  },

  /* ------------------------------------------------ update history ------- */
  history() {
    try { return JSON.parse(store.getItem("gata.history") || "[]"); }
    catch (e) { return []; }
  },
  _record(actionKey, ok, seconds, version) {
    try {
      const list = this.history();
      list.unshift({
        date: new Date().toISOString(), action: actionKey,
        ok: !!ok, seconds: Math.round(seconds), version: version || "",
      });
      store.setItem("gata.history", JSON.stringify(list.slice(0, APP_CONFIG.historyMax)));
    } catch (e) { /* history is best-effort */ }
  },

  /* --------------------------------------------------------------- helpers */

  /* close() can hang on a just-unplugged Windows COM port - never wait
   * more than 2 s for it. */
  async _safeClose(t) {
    try { await Promise.race([t.close(), Util.sleep(2000)]); } catch (e) { /* ignore */ }
  },

  /* A chip erase says NOTHING until it is finished - the controller is busy
   * with the flash and cannot report a percentage. All that is really known is
   * how long it has been going, so the bar is an ESTIMATE against how long
   * this erase normally takes, and it deliberately stops short of full: the
   * only thing that fills it is the controller actually answering. Without it
   * the screen sat still for half a minute and looked frozen.
   *
   * expected: seconds a typical erase of that memory takes. */
  _erasedFraction(sec, expected) {
    return Math.min(0.95, Math.max(0.02, sec / expected));
  },

  async _openDfu(ctx) {
    if (ctx.demo) return new MockDfuDevice();
    let dev = ctx._pickedDfu || null;      // already picked at the connect gate
    ctx._pickedDfu = null;
    if (!dev) dev = await DfuSeDevice.getAuthorizedDevice();
    if (!dev) {
      dev = await ctx.ui.userGate(I18N.t("gate.dfu.btn"), I18N.t("gate.dfu.text"),
        () => DfuSeDevice.requestDevice());
    }
    await dev.open();
    return dev;
  },

  /* The board is sitting in ROM DFU ("DFU in FS Mode") when we expected the
   * update firmware - the BOOT switch is (still) in the update position, so
   * every reset lands back in the ROM. DfuSe "leave" makes the ROM JUMP to
   * the resident bootloader WITHOUT a reset, so the BOOT pin is never
   * re-sampled - the switch position stops mattering for this whole update. */
  async _kickPastBootSwitch(ctx) {
    try {
      const d = await DfuSeDevice.getAuthorizedDevice();
      if (!d) return false;
      Util.warn("Board is in ROM DFU (BOOT switch in update position) - jumping past it automatically.");
      ctx._bootSwitchHigh = true;
      await d.open();
      await d._ensureIdle();
      await d.leave(APP_CONFIG.systemFlashAddr);
      await Util.sleep(2500);
      return true;
    } catch (e) {
      Util.warn("DFU jump attempt failed: " + e.message);
      return false;
    }
  },

  /* Connect to the CDC bootloader and complete the INFO handshake.
   * Self-healing against every known branch:
   *  - board reappears in ROM DFU (BOOT switch high) -> jump past it;
   *  - the RUNNING APPLICATION answers instead (e.g. the fresh system
   *    firmware's version already matched, so it started the app straight
   *    away) -> send enterBootloader and keep going;
   *  - port not there yet (app takes ~15 s to boot) -> retry long enough;
   *  - the first-time permission gate auto-continues when a port appears. */
  async _connectBootloader(ctx, opts) {
    const o = Object.assign({ tries: 12, delay: 1200, promptAfter: 0 }, opts || {});
    let lastErr = null;
    for (let attempt = 0; attempt < o.tries; attempt++) {
      this._ck();
      let transport = null;
      try {
        if (ctx.demo) {
          transport = new MockTransport({ hasEsp: ctx.demoHasEsp });
        } else {
          await this._kickPastBootSwitch(ctx);
          /* The port the person already chose when they pressed the button -
           * asking for it a second time is the wait this avoids. */
          if (ctx.preConnected) { transport = ctx.preConnected; ctx.preConnected = null; }
          if (!transport) transport = await Transport.reconnect();
          if (!transport && attempt === 0 && o.promptAfter > 0) {
            // say what the quiet wait is for, so it never looks stuck
            Util.info(I18N.t("d.waitPort"));
          }
          if (!transport && attempt >= o.promptAfter) {
            transport = await ctx.ui.userGate(I18N.t("gate.ser.btn"), I18N.t("gate.ser.text"),
              () => Transport.request(),
              null,
              async () => (await Transport.reconnect()) || null);
          }
          if (!transport) { await Util.sleep(o.delay); continue; }
        }
        await transport.open();
        const bl = new GataBootloader(transport);
        bl.shouldAbort = () => this.cancelRequested;
        if (ctx.onDeviceLine) bl.onDeviceLine = ctx.onDeviceLine;
        await Util.sleep(ctx.demo ? 100 : 700);   // let the port settle

        // The APPLICATION owns this port? Command it back into update mode.
        if (!ctx.demo && bl._buf.includes("*?")) {
          Util.info("Running application answered - commanding it into update mode.");
          try { await bl.enterBootloaderViaApp(); } catch (e2) { /* fall through */ }
          await this._safeClose(transport);
          await Util.sleep(2500);
          continue;
        }

        await bl.handshake();
        return bl;
      } catch (e) {
        if (e.message === I18N.t("err.cancelled")) throw e;
        lastErr = e;
        Util.warn("Connect attempt " + (attempt + 1) + "/" + o.tries + " failed: " + e.message);
        if (transport) { try { await transport.close(); } catch (e2) { /* ignore */ } }
        await Util.sleep(o.delay);
      }
    }
    throw new UploaderError("Could not reach the update firmware over USB." +
      (lastErr ? " (" + lastErr.message + ")" : ""), I18N.t("hint.boot"));
  },

  /* Open one serial transport and sort out WHO answers:
   *  - the update firmware (INFO handshake works)   -> done, return it;
   *  - the running application                       -> send enterBootloader,
   *    the board reboots itself into update mode     -> reconnect, return it;
   *  - neither (old app firmware without the command) -> null (DFU fallback).
   */
  async _probeOrCommand(ctx, transport, step) {
    try { await transport.open(); }
    catch (e) { Util.warn("Could not open the port: " + e.message); return null; }
    const bl = new GataBootloader(transport);
    bl.shouldAbort = () => this.cancelRequested;
    if (ctx.onDeviceLine) bl.onDeviceLine = ctx.onDeviceLine;
    await Util.sleep(900);

    // The APPLICATION streams HMI frames ("value*?identifier*?...") on this
    // port nonstop - if they are already in the buffer, skip the handshake
    // attempt entirely and command the reboot straight away.
    const looksLikeApp = bl._buf.includes("*?");
    if (looksLikeApp) {
      Util.info("Application traffic detected on the port - sending enterBootloader.");
    } else {
      try {
        await bl.handshake();
        step("system", "done", I18N.t("d.sysSkipped"), 1);
        step("connect", "done", I18N.t("d.connected"), 1);
        ctx._probeEntry = "already";               // no application was running
        return bl;                                 // already in update mode
      } catch (e) {
        if (e.message === I18N.t("err.cancelled")) throw e;
      }
    }

    // The application owns the port -> ask it to reboot into update mode.
    step("connect", "active", I18N.t("d.cmdReboot"), null);
    let acked = false;
    try { acked = await bl.enterBootloaderViaApp(); }
    catch (e) { if (e.message === I18N.t("err.cancelled")) throw e; }
    try { await transport.close(); } catch (e) { /* resetting anyway */ }
    if (!acked) {
      // The ack string routinely LOSES the race: the board resets ~1 s after
      // the command and the reply drowns in the streaming HMI frames. The
      // real success signal is who answers on the port next - so always go
      // and look instead of trusting the ack.
      Util.info("No ack seen (board may have reset mid-reply) - checking who owns the port now...");
    }

    /* The controller is back on the bus about 3-4 s after the command, so look
     * early and often instead of waiting in long steps - the reconnect should
     * feel immediate, with nothing to read. */
    await Util.sleep(1200);
    let appSeenAgain = 0;
    const tries = Transport.isAndroid() ? 30 : 16;
    for (let i = 0; i < tries; i++) {
      this._ck();
      const t2 = await Transport.reconnect();
      if (t2) {
        let opened = false;
        try {
          await t2.open();
          opened = true;
          const bl2 = new GataBootloader(t2);
          bl2.shouldAbort = () => this.cancelRequested;
          if (ctx.onDeviceLine) bl2.onDeviceLine = ctx.onDeviceLine;
          await Util.sleep(700);
          if (bl2._buf.includes("*?")) {
            // The APPLICATION is (still/again) running. A single command
            // frame can get LOST inside the app (its receive path competes
            // with the nonstop telemetry stream - the HMI protocol itself is
            // built around resending for this reason). So RESEND on every
            // sighting; only after 3 sightings each followed by a fresh
            // resend is the command really unsupported -> DFU fallback.
            appSeenAgain++;
            if (appSeenAgain >= 3 && !acked) {
              await this._safeClose(t2);
              Util.warn("Application still running after 3x enterBootloader - firmware without the command.");
              return null;
            }
            if (!acked) {
              Util.info("Application still streaming - resending enterBootloader (attempt " +
                        (appSeenAgain + 1) + "/3).");
              try { acked = await bl2.enterBootloaderViaApp(); }
              catch (e3) { if (e3.message === I18N.t("err.cancelled")) throw e3; }
              // A dying port right here usually IS the reset taking effect.
            }
            await this._safeClose(t2);
            await Util.sleep(acked ? 2500 : 1200);
            continue;
          }
          await bl2.handshake();
          step("system", "done", I18N.t("d.sysCmd"), 1);
          step("connect", "done", I18N.t("d.connected"), 1);
          ctx._probeEntry = "app";                 // the running application restarted itself
          return bl2;
        } catch (e) {
          if (e.message === I18N.t("err.cancelled")) throw e;
          if (opened) { try { await t2.close(); } catch (e2) { /* ignore */ } }
        }
      }
      await Util.sleep(600);   // look again quickly - the board is only ~4 s away
    }

    /* We reached the running application and told it to restart. Whether or
     * not its acknowledgement survived the disconnect, the controller is in
     * update mode now - it is simply not visible to this browser yet (a phone
     * that dropped the USB session, or a permission that did not survive the
     * re-enumeration). Keep asking for it; BOOT mode would be wrong advice
     * and cannot help. Firmware that truly lacks the command has already
     * returned above, after three ignored attempts. */
    {
      try {
        const t3 = await ctx.ui.userGate(I18N.t("gate.run.btn"), I18N.t("gate.replug.text"),
          async () => await Transport.request(), null,
          async () => (await Transport.reconnect()) || null);
        if (t3) {
          await t3.open();
          const bl3 = new GataBootloader(t3);
          bl3.shouldAbort = () => this.cancelRequested;
          if (ctx.onDeviceLine) bl3.onDeviceLine = ctx.onDeviceLine;
          await Util.sleep(700);
          await bl3.handshake();
          step("system", "done", I18N.t("d.sysCmd"), 1);
          step("connect", "done", I18N.t("d.connected"), 1);
          ctx._probeEntry = "app";
          return bl3;
        }
      } catch (e) {
        if (e.message === I18N.t("err.cancelled")) throw e;
        Util.warn("Still could not reach the controller (" + e.message + ").");
      }
    }
    return null;
  },

  /* DFU fallback: flash the (alternating) system firmware, then connect to
   * the update firmware's serial port - retrying if the 15 s window was
   * missed. Also used directly when the board is already in BOOT mode. */
  async _dfuCycle(ctx, step) {
    const maxCycles = 3;
    let lastErr = null;
    for (let cycle = 0; cycle < maxCycles; cycle++) {
      this._ck();
      /* Copy first: the package may be installed again later, and the stamp
       * must be fresh every time. */
      const image = Uint8Array.from(ctx.pkg.system);
      const stamp = DfuSeDevice.stampSession(image);
      if (stamp !== null) {
        Util.info("This install is marked so the controller waits for the updater " +
                  "instead of starting its old software.");
      }
      step("system", "active",
        I18N.t("d.sysFlashing", { s: Util.fmtBytes(image.length) }), 0);
      const dfu = await this._openDfu(ctx);
      this._ck();
      await dfu.flash(APP_CONFIG.systemFlashAddr, image, p => {
        const frac = p.phase === "erase" ? p.value * 0.25 : 0.25 + p.value * 0.75;
        step("system", "active",
          p.phase === "erase" ? I18N.t("d.sysErasing") : I18N.t("d.sysWriting"), frac);
      });
      step("system", "done", I18N.t("d.sysDone"), 1);
      Util.ok("System firmware installed - controller rebooting into update mode.");
      /* No rush from here: a freshly installed system firmware (1.0.12+) holds
       * update mode open for ten minutes, and every command sent to it starts
       * that clock again. Say so, because on a phone this step means granting
       * USB permission and picking the device from a list, which is exactly
       * where the old one-minute window used to run out. */
      Util.info(I18N.t("d.windowOpen"));
      await Util.sleep(ctx.demo ? 300 : 2000);

      step("connect", "active", I18N.t("d.waitPort"), null);
      try {
        /* Do NOT put a second picker in front of the person straight away.
         * The controller has just restarted and needs a moment to come back;
         * once it does, the browser hands it over with no prompt at all if it
         * has been seen before. Only after several quiet attempts is it worth
         * asking - which is the difference between "one button, once" and a
         * second selector appearing on top of the one already answered. */
        const bl = await this._connectBootloader(ctx, { promptAfter: 4 });
        step("connect", "done", I18N.t("d.connected"), 1);
        return bl;
      } catch (e) {
        if (this.cancelRequested || e.message === I18N.t("err.cancelled")) throw e;
        lastErr = e;
        if (cycle === maxCycles - 1) break;
        Util.warn(I18N.t("d.winLost"));
        step("connect", "warn", I18N.t("d.winLost"), null);

        // The board likely booted the existing application. If that firmware
        // knows the enterBootloader command, recover with NO buttons at all.
        if (!ctx.demo) {
          const t3 = await Transport.reconnect();
          if (t3) {
            const bl3 = await this._probeOrCommand(ctx, t3, step);
            if (bl3) return bl3;
          }
        }
        // Old firmware: one more BOOT-mode cycle (alternate B file reopens
        // the window even if the stored version happens to match).
        await ctx.ui.userGate(I18N.t("gate.reboot.btn"), I18N.t("gate.reboot.text"),
          async () => true);
      }
    }
    throw lastErr || new UploaderError("Could not reach the update firmware.", I18N.t("hint.boot"));
  },

  /* Get a connected bootloader with as little user involvement as possible:
   * one serial connection (a picker only on the very first run), the running
   * application reboots itself into update mode via enterBootloader, and the
   * BOOT-button + DFU path remains as the fallback for old/blank firmware. */
  async _establishUpdateMode(ctx, step) {
    /* 2026-12-05: is this a RUNNING STATION? Only then may the cloud module
     * keep its saved data (see _espFull). Decided here, once, from how update
     * mode was reached - never from a later restart inside the flow. */
    ctx._espKeepOk = false;
    ctx._probeEntry = null;
    if (ctx.demo) return this._dfuCycle(ctx, step);

    step("connect", "active", I18N.t("d.waitPort"), null);
    /* The controller the user approved when they pressed UPDATE (one tap, no
     * second button). Falls back to any already-approved device. */
    let transport = ctx.preConnected || await Transport.reconnect();
    ctx.preConnected = null;
    let bootModeChosen = false;

    /* Already answered when the button was pressed: the person said the board
     * is in update mode and picked it there. Asking again would be the very
     * wait this is meant to remove. */
    if (!transport && ctx.preDfu) {
      ctx._pickedDfu = ctx.preDfu;
      ctx.preDfu = null;
      bootModeChosen = true;
    } else if (!transport) {
      // No authorized serial port. If a known DFU device is already present,
      // the board is sitting in BOOT mode - go straight to the DFU path.
      const dfuThere = await DfuSeDevice.getAuthorizedDevice();
      if (!dfuThere) {
        // PRIMARY button = board in BOOT mode -> the DFU picker opens in that
        // same click ("STM32 BOOTLOADER"). Secondary = board running normally
        // -> serial picker. The poll auto-continues the moment the board
        // appears in ANY state the browser can access without a prompt:
        // DFU device (BOOT mode) or serial port (running app OR the parked
        // no-firmware bootloader) - policies/persisted grants make both
        // visible, so plugging the board in is enough, no click.
        /* Primary button = the normal situation (the controller is running);
         * BOOT mode is the fallback for old or blank firmware. */
        const picked = await ctx.ui.userGate(
          I18N.t("gate.run.btn"),
          I18N.t("gate.connect.text") + " " +
            I18N.t(Transport.isAndroid() ? "gate.connect.tipMobile" : "gate.connect.tipPc"),
          async () => ({ serial: await Transport.request() }),
          { label: I18N.t("gate.boot.btn"), action: async () => ({ dfu: await DfuSeDevice.requestDevice() }) },
          async () => {
            const d = await DfuSeDevice.getAuthorizedDevice();
            if (d) return { dfu: d };
            const t = await Transport.reconnect();
            if (t) return { serial: t };
            return null;
          });
        if (picked.dfu) { ctx._pickedDfu = picked.dfu; bootModeChosen = true; }
        else transport = picked.serial;
      } else {
        bootModeChosen = true;
      }
    }

    if (transport && !bootModeChosen) {
      const bl = await this._probeOrCommand(ctx, transport, step);
      if (bl) {
        ctx._espKeepOk = (ctx._probeEntry === "app");
        Util.info(ctx._espKeepOk
          ? "This controller was running its software - a station in service: the cloud module keeps its Wi-Fi and pairing."
          : "This controller was not running any software - treated as a new board: the cloud module is written whole.");
        return bl;
      }
      step("connect", "active", I18N.t("d.waitPort"), null);
    }
    Util.info("Update mode reached through BOOT mode - treated as a new board: the cloud module is written whole.");
    return this._dfuCycle(ctx, step);
  },

  /* ------------------------------------------------------------- main flow */

  /* ctx = {
   *   mode: "controller" | "cloud" | "both",
   *   pkg: { main, b1, b3, esp|null },        // Uint8Arrays
   *   version,                                 // for the history entry
   *   demo, demoHasEsp, autoJump,
   *   ui: { step(id, state, detail, progress), userGate(title, text, action) },
   *   onDeviceLine(line),
   * }
   */
  /* 2026-12-05: does the cloud module get the WHOLE image?
   *
   * A module that was never programmed needs it, or it does not start. The
   * updater cannot read the module, so it goes by the controller:
   *   - reached in BOOT mode, or found waiting in update mode with no software
   *     running            -> a NEW board (user: "I need this to work in a brand
   *                           new board") -> whole image, no tick needed;
   *   - "First installation" or "New or replaced cloud module" ticked
   *                        -> whole image;
   *   - the controller was RUNNING its software and restarted itself into
   *     update mode        -> a station in service -> the application alone, so
   *                           the module keeps its Wi-Fi and its pairing key
   *                           (see Esp32.pickImage).
   * Anything not known to be a running station gets the whole image: a module
   * that loses its pairing can be paired again, a module written without its
   * boot loader is dead until someone finds out why.
   * 2026-12-14: "the whole image" is now the whole SET in two writes that keep
   * the module's saved data (Esp32.pickWrites, _espWriteAll) - a whole write
   * costs a second session, never the pairing. */
  _espFull(ctx) {
    if (!ctx) return true;
    /* 2026-12-13 (user: "why does it show not paired although I was paired
     * before - why do you lose the pairing on the ESP?"). The HMI's System &
     * Updates page knows, before it starts, whether the controller reported
     * the cloud module's build (espBuildOfStm): then the module RUNS our
     * firmware, so its boot loader and partition table are there and the
     * application alone is enough - its Wi-Fi and its pairing key stay. This
     * holds also with "First installation" ticked (kept ticked for mass
     * installation) and when update mode was not reached through the running
     * application. A module that reported no build (a brand-new board, a
     * blank or unknown module) is still written whole. "New or replaced cloud
     * module" still forces the whole image. The standalone updater never sets
     * espRunsOurs: its behaviour is unchanged.
     * BOTH must hold: the page's build can be an earlier board's (it is kept
     * while the screen runs - mass installation), so it only counts when THIS
     * controller was running its software at the start of this install
     * (_espKeepOk, decided live in _establishUpdateMode). A brand-new board
     * (blank controller) never passes that, so its module is written whole. */
    if (ctx.espRunsOurs === true && ctx._espKeepOk === true && !ctx.espNewModule) return false;
    return !!(ctx.firstInstall || ctx.espNewModule || ctx._espKeepOk !== true);
  },

  /* 2026-12-14 (user: "don't want to repair - if GATE answers, we are paired as
   * before"): every flow writes the cloud module through here. Esp32.pickWrites
   * gives one write (the program at 0x10000) or - the whole set, _espFull - two
   * writes that never touch the module's saved data (program from 0xE000, then
   * boot loader + partition table from 0x1000). The system firmware takes ONE
   * module image per session and restarts the controller after ESP_COMPLETE,
   * so between two writes the update connection is made again
   * (_connectBootloader - it also brings a controller that came back in its
   * program into update mode) and the module is found again before write 2.
   * Returns the session to carry on with (the caller closes or reconnects
   * after the last write, as before). */
  async _espWriteAll(ctx, bl, step) {
    const writes = Esp32.pickWrites(ctx.pkg.esp, this._espFull(ctx));
    const total = writes.reduce((n, w) => n + w.image.length, 0) || 1;
    let done = 0;
    for (let i = 0; i < writes.length; i++) {
      const w = writes[i];
      if (i > 0) {
        Util.info("Controller restarts after the cloud-module write - reconnecting for the " +
          w.what + " (write " + (i + 1) + " of " + writes.length + ")...");
        try { await bl.t.close(); } catch (e) { /* the port is dropping anyway */ }
        step("connect", "active", I18N.t("d.reconWait"), null);
        await Util.sleep(ctx.demo ? 300 : 4000);
        bl = await this._connectBootloader(ctx, { tries: 12, delay: 1200 });
        step("connect", "done", I18N.t("d.reconnected"), 1);
        step("esp", "active", I18N.t("d.espCheck"), null);
        const again = await bl.espDetect(false);
        this._ck();
        if (!again) {
          Util.err("The cloud module did not answer before its " + w.what + " - run the update again " +
            "(its program is in; its saved data is untouched).");
          throw new UploaderError(I18N.t("err.noEsp"), I18N.t("hint.retry"));
        }
      }
      Util.info("Cloud module write " + (i + 1) + " of " + writes.length + ": " + w.what + " at " +
        Util.hex(w.addr, 5) + " (" + Util.fmtBytes(w.image.length) + ")");
      const base = done;
      await bl.espWrite(w.addr, w.image,
        f => {
          const p = (base + f * w.image.length) / total;
          step("esp", "active", I18N.t("d.espProg", { p: Math.round(p * 100) }), p);
        },
        msg => step("esp", "active", msg, null));
      done += w.image.length;
    }
    return bl;
  },

  async runFullUpdate(ctx) {
    if (this.running) throw new UploaderError("An update is already running.");
    const mode = ctx.mode || "both";
    const actionKey = mode === "controller" ? "action.ctrl"
                    : mode === "cloud" ? "action.cloud" : "action.full";
    this.running = true;
    this.cancelRequested = false;
    const step = ctx.ui.step;
    const t0 = Date.now();
    let ok = false;

    try {
      /* The key names must match validate.js exactly: an unknown key silently
       * falls back to its default (true), which made "update cloud module"
       * demand a controller file it deliberately never downloads. */
      Validate.checkPackage(ctx.pkg, {
        controller: mode !== "cloud",
        system: true,                 // system firmware is always in the package
        esp: mode === "cloud",
      });
      await this._acquireWakeLock();

      /* ---- phases 1+2: reach the update firmware ------------------------
       * One serial connection: the running application reboots itself into
       * update mode (enterBootloader); BOOT-button DFU is the fallback. */
      let bl = await this._establishUpdateMode(ctx, step);

      /* Rev 6 boards: the ESP32 moved to another UART (USART3/PD8-PD9).
       * System firmware 1.0.9+ probes the board itself and drives the right
       * pins on both revisions - so the gate is decided by what is actually
       * INSTALLED on the board, not by the board alone. Older firmware on a
       * rev 6 board would talk to the microSD pads: harmless but dead, so
       * say so instead of timing out. */
      /* Compare the revision NUMBER: the controller cannot tell the two rev 5
       * batches apart, so "rev5" from it matches "rev5old" picked here. */
      if (bl.boardRev && !Cloud.sameBoardFamily(bl.boardRev, ctx.board)) {
        Util.warn("The controller reports a " + bl.boardRev + " board but '" +
                  ctx.board + "' is selected - trusting the controller.");
      }
      /* Rev 6 and every later board carry the ESP32 on USART3. */
      const espPossible = (bl.blVersion || 0) >= 0x00010009 ||
                          Cloud.boardNum(bl.boardRev || ctx.board) < 6;

      /* =================================================== mode: cloud ==== */
      if (mode === "cloud") {
        if (!espPossible) {
          throw new UploaderError(I18N.t("err.espRev6"), I18N.t("hint.espRev6"));
        }
        // No FORMAT: the controller application stays untouched. Move quickly -
        // the 15 s window keeps ticking until ESP_WRITE reaches the device
        // (from then on the firmware blocks its own auto-exit).
        step("esp", "active", I18N.t("d.espCheck"), null);
        const hasEsp = await bl.espDetect(true);
        this._ck();
        if (!hasEsp) throw new UploaderError(I18N.t("err.noEsp"), I18N.t("hint.noEsp"));

        step("esp", "active", I18N.t("d.espFound"), 0);
        bl = await this._espWriteAll(ctx, bl, step);   /* 2026-12-14: saved data kept */
        step("esp", "done", I18N.t("d.espDone"), 1);
        try { await bl.t.close(); } catch (e) { /* controller resets itself */ }

        Util.ok("CLOUD MODULE UPDATE COMPLETE.");
        ok = true;
        return true;
      }

      /* ====================================== modes: controller / both ==== */
      /* A version published as "only for boards with a cloud module" is
       * checked HERE - before the erase, so a board that is refused keeps the
       * software it has. See _requireEspGate. */
      await this._requireEspGate(ctx, bl, step, espPossible);
      if (ctx._gateBl) bl = ctx._gateBl;      /* the check restarted the controller */

      /* Erase external flash FIRST - this closes the 15 s window for good. */
      step("app", "active", I18N.t("d.extErase"), 0);
      await bl.format(sec => step("app", "active",
        I18N.t("d.extEraseSec", { t: Math.round(sec) }),
        this._erasedFraction(sec, 35)));
      this._ck();
      step("app", "active", I18N.t("d.extErased"), 0.15);

      /* First installation: also prepare the settings & logs memory (the
       * second external flash) - full erase + littlefs format, mirroring the
       * HMI's factory reset - so the controller boots clean on the first try
       * instead of limping through its mount-failure recovery. Deliberately
       * AFTER the app-flash erase: with no valid application present the
       * update window cannot close mid-way through the minutes-long erase.
       * This is independent of HOW update mode was reached (self-commanded
       * or BOOT buttons) - a board can need BOOT mode without being new, and
       * a new board usually IS in BOOT mode, but neither implies the other. */
      if (ctx.firstInstall) {
        if ((bl.blVersion || 0) >= 0x0001000A) {
          step("wipe", "active", I18N.t("d.wipeStart"), null);
          await bl.formatData(sec => step("wipe", "active",
            I18N.t("d.wipeSec", { t: Math.round(sec) }),
            this._erasedFraction(sec, 60)));
          this._ck();
          step("wipe", "done", I18N.t("d.wipeDone"), 1);
        } else {
          step("wipe", "warn", I18N.t("d.wipeOld"), 1);
        }
      }

      /* ESP32 phase (mode "both" only) - BETWEEN erase and app install, and
       * the app region stays erased throughout it, which makes the ordering
       * bulletproof: with no valid app the bootloader never auto-exits, so
       * there is no time pressure, and any mid-phase reset just returns here.
       *
       * Why the ESP must be silenced BEFORE the app is streamed (8:47 PM run):
       * an incompatible/old ESP firmware chatters on the shared UART from
       * power-on, and the interrupt load slows the bootloader's USB write
       * path ~80x until it wedges (4 s per 4 KB, dead at 12 KB). Flashing the
       * ESP first puts it into its silent ROM download mode and installs
       * firmware that does not chatter - the app then streams at full speed.
       * And why a FAILED probe needs a reboot (5:05/6:12 runs): ESP_DETECT on
       * a board without an ESP leaves the probe UART armed and a delayed
       * interrupt storm kills the stream ~13 s later at the same byte - a
       * reset fully defuses it (nothing re-arms the UART on the next boot). */
      if (mode === "both" && !ctx.pkg.esp) {
        /* This release deliberately carries no cloud-module firmware (boards
         * without an ESP32). Nothing to install, and no reason to probe for a
         * module we could not update anyway - say so and move on. */
        step("esp", "done", I18N.t("d.espNotIncluded"), 1);
      } else if (mode === "both" && !espPossible) {
        /* warn, not done - a green check here read as "cloud module updated"
         * when it was actually skipped (needs the one-time BOOT-mode install
         * of system firmware 1.0.9). */
        step("esp", "warn", I18N.t("d.espRev6") + " " + I18N.t("hint.espRev6"), 1);
      } else if (mode === "both") {
        step("esp", "active", I18N.t("d.espCheck"), null);
        let hasEsp = await bl.espDetect(true);
        this._ck();

        /* One unanswered check must not cost the cloud module. When ESP_DETECT
         * gets no answer the system firmware shuts its ESP serial port down
         * and never re-opens it in that session, so asking again on the same
         * connection can never succeed - and this flow used to give up there
         * and report "no ESP32", while the stand-alone cloud update (whose
         * check is the first thing it does) found the same module fine. So:
         * restart the controller - safe here, the old application is already
         * erased, so it comes back in update mode - and check once more on a
         * fresh session. A board that really has no module just costs one
         * extra restart. */
        if (!hasEsp && ctx.pkg.esp && !ctx.demo) {
          Util.warn("The cloud module did not answer - restarting the controller and checking once more...");
          try { await bl.jump(); } catch (e) { /* reply not expected */ }
          try { await bl.t.close(); } catch (e) { /* resetting anyway */ }
          step("connect", "active", I18N.t("d.reconWait"), null);
          await Util.sleep(3000);
          bl = await this._connectBootloader(ctx, { tries: 12, delay: 1200 });
          step("connect", "done", I18N.t("d.reconnected"), 1);
          step("esp", "active", I18N.t("d.espCheck"), null);
          hasEsp = await bl.espDetect(false);
          this._ck();
          Util.info(hasEsp ? "Cloud module found on the second check."
                           : "Cloud module still not answering - treating this board as having none.");
        }

        /* "Needs a cloud module" version: the module answered before the erase
         * (the gate above) and does not answer now, even after the restart.
         * It exists, so this is a communication problem - but the version is
         * one set, and its controller software must not go in without its
         * cloud-module software. Stop; the board waits in update mode and the
         * update can simply be run again. */
        if (!hasEsp && ctx.pkg.requireEsp === true) {
          Util.err("The cloud module answered before the erase but not now - stopping (this version needs it).");
          throw new UploaderError(I18N.t("err.espReqLost"), I18N.t("hint.retry"));
        }

        if (hasEsp && ctx.pkg.esp) {
          step("esp", "active", I18N.t("d.espFound"), 0);
          bl = await this._espWriteAll(ctx, bl, step);   /* 2026-12-14: saved data kept */
          step("esp", "done", I18N.t("d.espDone"), 1);
          /* The STM32 restarts itself after ESP_COMPLETE; the app region is
           * erased, so the bootloader waits for us - reconnect, no hurry. */
          Util.info("Controller restarts after the ESP32 upload - reconnecting...");
          try { await bl.t.close(); } catch (e) { /* port is dropping anyway */ }
          step("connect", "active", I18N.t("d.reconWait"), null);
          await Util.sleep(ctx.demo ? 300 : 4000);
          bl = await this._connectBootloader(ctx, { tries: 12, delay: 1200 });
          step("connect", "done", I18N.t("d.reconnected"), 1);
        } else {
          if (hasEsp && !ctx.pkg.esp) step("esp", "warn", I18N.t("d.espNoFiles"), 1);
          else step("esp", "done", I18N.t("d.espNone"), 1);
          /* System firmware >= 1.0.8 shuts the probe down itself, so the
           * defusing reboot is unnecessary - and every reboot costs a phone
           * user a reconnect (the USB-OTG session dies with the device). */
          const selfDefusing = (bl.blVersion || 0) >= 0x00010008;
          if (selfDefusing) {
            Util.info("Cloud-module check closed itself - no restart needed.");
          }
          if (!ctx.demo && !selfDefusing) {
            /* Defuse the failed-probe storm: reboot the board. The erased
             * app region keeps the bootloader in update mode afterwards. */
            Util.info("Rebooting the controller to clear the ESP probe (fresh start for the install)...");
            try { await bl.jump(); } catch (e) { /* reply not expected */ }
            try { await bl.t.close(); } catch (e) { /* resetting anyway */ }
            step("connect", "active", I18N.t("d.reconWait"), null);
            await Util.sleep(3000);
            bl = await this._connectBootloader(ctx, { tries: 12, delay: 1200 });
            step("connect", "done", I18N.t("d.reconnected"), 1);
          }
        }
      }

      /* Expansion board (2026-11-06) - after the ESP, before the application:
       * the app region is still erased, so the update window cannot close
       * during the ~1-2 minute I2C programming, and the old application is
       * not running to talk on that cable meanwhile. A failure here does NOT
       * stop the controller update - the expansion's ROM bootloader cannot be
       * erased, so it can be repeated at any time with "Expansion board only". */
      bl = (await this._expansionPhase(ctx, bl, step, false)).bl;   /* may be a new session (BOOT-mode update program) */

      /* Application - streamed with the ESP silenced (or absent + defused).
       * If the controller stops accepting data mid-stream, do NOT end the
       * update: ask for a power cycle, wait for the board to come back and
       * redo erase+write at a gentler pace (half-size pieces, longer gaps).
       * A stalled write leaves the flash half-written, so the erase has to be
       * repeated - which is safe, the bootloader stays in update mode while
       * no valid application is present. */
      const writeAttempts = [
        { chunk: 1024, pace: 8,  stallMs: 8000 },
        { chunk: 512,  pace: 25, stallMs: 15000 },
      ];
      for (let attempt = 0; attempt < writeAttempts.length; attempt++) {
        try {
          step("app", "active",
            I18N.t("d.appInstalling", { s: Util.fmtBytes(ctx.pkg.controller.length) }), 0.15);
          await bl.writeApp(ctx.pkg.controller, f =>
            step("app", "active", I18N.t("d.appProg", { p: Math.round(f * 100) }), 0.15 + f * 0.8),
            writeAttempts[attempt]);
          break;                                   // written
        } catch (e) {
          const isStall = e && typeof e.stalledAt === "number";
          if (!isStall || attempt === writeAttempts.length - 1 || ctx.demo) throw e;
          Util.warn("Write stalled - asking for a power cycle and retrying more gently.");
          step("app", "warn", I18N.t("d.stallRetry"), null);
          await this._safeClose(bl.t);
          await ctx.ui.userGate(I18N.t("gate.power.btn"), I18N.t("gate.power.text"),
            async () => true, null,
            async () => (await Transport.reconnect()) || null);
          bl = await this._connectBootloader(ctx, { tries: 15, delay: 1200 });
          step("app", "active", I18N.t("d.extErase"), 0);
          await bl.format(sec => step("app", "active",
            I18N.t("d.extEraseSec", { t: Math.round(sec) }), null));
        }
      }
      this._ck();
      await bl.verify();
      step("app", "done", I18N.t("d.appDone"), 1);

      /* The work is finished here: the software is written and VERIFIED. Tell
       * the controller to start and stop.
       *
       * There used to be a "finish" stage that sent the restart and then
       * watched the port for up to 40 seconds, waiting for the application's
       * HMI stream to prove it had come back. It proved nothing worth having:
       * the install was already verified, and the person was left staring at a
       * progress row doing nothing long after the update was done. The LED on
       * the board says the same thing, immediately. */
      if (ctx.autoJump !== false) await bl.jump();
      await this._safeClose(bl.t);
      Util.ok("UPDATE COMPLETE.");
      ok = true;
      return true;
    } finally {
      this.running = false;
      await this._releaseWakeLock();
      this._record(actionKey, ok, (Date.now() - t0) / 1000, ctx.version);
    }
  },

  /* ---- "only for boards with a cloud module" (2026-12-05) -----------------
   * User: "an option to prevent any installation of the new update if the
   * board doesn't have the ESP module, so the customer doesn't use the full
   * capabilities firmware on the cheap board ... also on a new board without
   * any firmware on ESP or STM".
   *
   * A version published with "requireEsp": true (Release Manager tick box,
   * inside the SIGNED list) is installed only on a controller where a cloud
   * module answers. How it can know, even on a blank board:
   *   - a blank controller is reached in BOOT mode, where the system firmware
   *     (update program) is installed first - that is what answers here;
   *   - ESP_DETECT puts the module into its ROM download mode and asks it to
   *     SYNC. That loader is in the chip itself, so a module with NO software
   *     answers too. No module fitted -> no answer.
   *
   * Asked BEFORE anything is erased: a refused board keeps the controller
   * software it has, and is sent back to it. On a blank board the update
   * program stays installed (it had to be, to ask) but the controller
   * software is never written.
   *
   * FAIL CLOSED: "no answer", "update program too old to ask" and "the
   * command is unknown" all mean NOT installed. A module that is fitted but
   * did not answer once only costs the user a second press of the button.
   *
   * Returns true when the check ran and a module answered, false when the
   * version does not ask for it. Throws when the board is refused. */
  /* Back into update mode after a restart in the middle of a flow: the port the
   * person already approved, then whoever answers on it (the update program, or
   * the application, which is asked to restart into update mode). null = could
   * not be reached. */
  async _reachUpdateModeAgain(ctx, step) {
    for (let i = 0; i < 10; i++) {
      this._ck();
      const t = await Transport.reconnect();
      if (t) {
        const bl = await this._probeOrCommand(ctx, t, step);
        if (bl) return bl;
      }
      await Util.sleep(1200);
    }
    return null;
  },

  async _requireEspGate(ctx, bl, step, espPossible) {
    if (ctx) ctx._gateBl = null;
    if (!ctx.pkg || ctx.pkg.requireEsp !== true) return false;
    /* controller-only runs hide the cloud-module row: report on a visible one */
    const row = ctx.mode === "controller" ? "app" : "esp";
    step(row, "active", I18N.t("d.espReqCheck"), null);
    Util.info("This version is only for boards with a cloud module - checking the controller before anything is erased...");

    let found = false;
    let cannotAsk = false;
    if (!espPossible) {
      /* rev 6+ board whose update program is older than 1.0.9: it would talk
       * to the wrong pins, so its answer means nothing */
      cannotAsk = true;
      Util.warn("The update program on this controller is too old to check for a cloud module (needs 1.0.9 or newer).");
    } else {
      found = await bl.espDetect(true);
      this._ck();

      /* 2026-12-05 (field: a board WITH a cloud module was refused): one
       * unanswered check must not refuse the board. The module can miss its
       * first SYNC, and after a miss the update program shuts its module port
       * for the rest of that session - asking again on the same connection can
       * never succeed (the same thing the full update already handles after
       * its erase). So: restart the controller - nothing is erased, it comes
       * back with the software it has - bring it into update mode again and
       * ask once more on a fresh session. Still no answer = refused. */
      if (!found && !ctx.demo) {
        Util.warn("The cloud module did not answer - restarting the controller and asking once more (nothing is erased)...");
        step(row, "active", I18N.t("d.espReqRetry"), null);
        try { await bl.jump(); } catch (e) { /* no reply expected */ }
        await this._safeClose(bl.t);
        await Util.sleep(4000);
        let bl2 = null;
        try { bl2 = await this._reachUpdateModeAgain(ctx, step); }
        catch (e) {
          if (e.message === I18N.t("err.cancelled")) throw e;
          Util.warn("Could not get back into update mode for the second check: " + e.message);
        }
        if (bl2) {
          bl = bl2;
          ctx._gateBl = bl2;            /* the caller goes on with THIS connection */
          step(row, "active", I18N.t("d.espReqCheck"), null);
          found = await bl.espDetect(false);
          this._ck();
          Util.info(found ? "Cloud module found on the second check."
                          : "Cloud module still not answering on a fresh session.");
        }
      }
    }

    if (found) {
      Util.ok("Cloud module found - this version may be installed on this controller.");
      step(row, "active", I18N.t("d.espReqOk"), null);
      return true;
    }

    Util.err(cannotAsk
      ? "REFUSED: this version needs a cloud module and this controller cannot be asked - nothing was erased or installed."
      : "REFUSED: this version needs a cloud module and none answered on this controller - nothing was erased or installed.");
    /* Nothing was touched: hand the controller back to the software it has.
     * (A blank board has none and simply stays in update mode.) */
    try { await bl.jump(); } catch (e) { /* no reply expected */ }
    await this._safeClose(bl.t);
    const err = new UploaderError(
      I18N.t(cannotAsk ? "err.espReqOldBl" : "err.espReq"),
      I18N.t(cannotAsk ? "hint.espRev6" : "hint.espReq"));
    err.espRequired = true;
    throw err;
  },

  /* ------------------------------------------------- individual (advanced) */

  /* Erase the controller software - the way out of any corner.
   *
   * A controller with no complete software waits in update mode FOR EVER
   * (there is nothing to fall back to), so it can always be reached again.
   * That makes this the answer to "it keeps starting the old software before
   * I can connect": erase it once, and the board sits waiting until a new
   * one is installed. It needs no firmware files and no internet. */
  async runEraseApp(ctx) {
    this.cancelRequested = false;
    this.running = true;
    const t0 = Date.now();
    let ok = false;
    try {
      await this._acquireWakeLock();

      /* A controller in BOOT mode is a bare STM32 in DFU - there is no GATA
       * bootloader there yet to take an erase command, so this used to be a
       * serial-only action and choosing "in update mode" simply waited for a
       * port that never appeared. _establishUpdateMode handles both: a running
       * controller is asked to reboot into update mode, and a board in BOOT
       * mode gets the system firmware installed FIRST (which is what puts a
       * bootloader there), then the erase runs over its serial link.
       *
       * Without the system firmware in hand there is nothing to install, so
       * the old serial-only path stays as the fallback. */
      const step = (ctx.ui && ctx.ui.step) || (() => {});
      const canBoot = !!(ctx.pkg && ctx.pkg.system) || !!ctx.demo;
      const bl = canBoot
        ? await this._establishUpdateMode(ctx, step)
        : await this._connectBootloader(ctx, { tries: 6, delay: 1200 });
      Util.warn("Erasing the controller software - the controller will then wait for a new one.");
      step("app", "active", I18N.t("d.extErase"), 0.02);
      await bl.format(sec => {
        if (ctx.onTick) ctx.onTick(sec);
        step("app", "active", I18N.t("d.extEraseSec", { t: Math.round(sec) }),
             this._erasedFraction(sec, 35));
      });
      this._ck();
      step("app", "done", I18N.t("d.extErased"), 1);
      /* Do NOT restart it: with the software gone there is nothing to start,
       * and staying here means the next install can begin immediately. */
      Util.ok("Controller software erased. The controller is waiting in update mode - " +
              "install software with UPDATE whenever you are ready.");
      try { await bl.t.close(); } catch (e) { /* ignore */ }
      ok = true;
    } finally {
      this.running = false;
      await this._releaseWakeLock();
      this._record("action.erase", ok, (Date.now() - t0) / 1000, "-");
    }
  },

  async runSystemOnly(ctx) {
    this.cancelRequested = false;
    this.running = true;
    const t0 = Date.now();
    let ok = false;
    try {
      if (!ctx.pkg.system) throw new UploaderError("The system firmware file is not loaded.",
        I18N.t("hint.pickBoth"));
      if (!Validate.isValidSystem(ctx.pkg.system)) {
        throw new UploaderError(I18N.t("val.boot", { f: "system firmware" }));
      }
      /* Work on a copy: the stamp must be fresh on every install, and the
       * downloaded package may be installed more than once. */
      const image = Uint8Array.from(ctx.pkg.system);
      await this._acquireWakeLock();
      DfuSeDevice.stampSession(image);   // same mark as the full update
      const dfu = await this._openDfu(ctx);
      await dfu.flash(APP_CONFIG.systemFlashAddr, image, p =>
        ctx.onProgress && ctx.onProgress(p.phase, p.value));
      Util.ok("System firmware installed - device reboots into update mode.");
      ok = true;
    } finally {
      this.running = false;
      await this._releaseWakeLock();
      this._record("action.system", ok, (Date.now() - t0) / 1000, ctx.version);
    }
  },

  async runAppOnly(ctx) {
    this.cancelRequested = false;
    this.running = true;
    const t0 = Date.now();
    let ok = false;
    try {
      if (!Validate.isValidApp(ctx.pkg.controller)) {
        throw new UploaderError(I18N.t("val.main", { f: "M*.bin" }));
      }
      await this._acquireWakeLock();
      let bl = await this._connectBootloader(ctx, { tries: 3 });
      /* 2026-12-05: the same "only for boards with a cloud module" check as
       * the full update, before the erase */
      await this._requireEspGate(ctx, bl, () => {},
        (bl.blVersion || 0) >= 0x00010009 || Cloud.boardNum(bl.boardRev || ctx.board) < 6);
      if (ctx._gateBl) bl = ctx._gateBl;      /* the check restarted the controller */
      await bl.format(sec => ctx.onProgress && ctx.onProgress("erase", sec));
      await bl.writeApp(ctx.pkg.controller, f => ctx.onProgress && ctx.onProgress("write", f));
      await bl.verify();
      if (ctx.autoJump !== false) await bl.jump();
      try { await bl.t.close(); } catch (e) { /* ignore */ }
      Util.ok("Application update finished.");
      ok = true;
    } finally {
      this.running = false;
      await this._releaseWakeLock();
      this._record("action.app", ok, (Date.now() - t0) / 1000, ctx.version);
    }
  },

  /* One expansion pass on an open bootloader session. strict = throw on any
   * problem (stand-alone action); otherwise report it on the step and go on.
   * Returns { ok, bl } - bl is a NEW session when the update program had to be
   * replaced first (the caller must go on with that one). */
  async _expansionPhase(ctx, bl, step, strict) {
    const out = (ok) => ({ ok, bl });
    if (!ctx.pkg.expansion) {
      step("exp", "done", I18N.t("d.expNotIncluded"), 1);
      return out(false);
    }
    /* the update program in this version, by its mark (1.0.18+), e.g. 0x010012 */
    const sysMark = ctx.pkg.system ? Validate.blVersionMark(ctx.pkg.system) : 0;
    const sysNewer = sysMark > 0 && (bl.blVersion || 0) > 0 && sysMark > bl.blVersion;
    if (sysNewer && !ctx.demo) {
      Util.info("This version carries a newer update program (" + Util.fmtBlVersion(sysMark) + ") than the controller runs (" +
                Util.fmtBlVersion(bl.blVersion) + ") - it fixes the expansion programming, installing it first.");
    }
    if ((!bl.expSupported || sysNewer) && !ctx.demo) {
      /* 2026-11-06: the board's update program is older than 1.0.17 and cannot
       * program the expansion. A new update program is written ONLY in BOOT
       * mode (DFU) - so when this version carries one that can, ask for BOOT
       * mode once, install it, and go on in the same run, instead of failing.
       * A version whose own update program is old too cannot help: say so. */
      const sysCan = ctx.pkg.system && Validate._has(ctx.pkg.system, "EXP_DETECT") >= 0;
      Util.warn("This controller's update program cannot program the expansion board (older than 1.0.17)" +
                (sysCan ? " - installing this version's update program in BOOT mode first." :
                          " - and this version's own update program is old too."));
      if (!sysCan) {
        if (strict) throw new UploaderError(I18N.t("err.expSysOld"), I18N.t("hint.expSysOld"));
        step("exp", "warn", I18N.t("err.expSysOld") + " " + I18N.t("hint.expSysOld"), 1);
        return out(false);
      }
      try {
        step("exp", "active", I18N.t("d.expNeedBoot"), null);
        await this._safeClose(bl.t);
        ctx._pickedDfu = await ctx.ui.userGate(I18N.t("gate.dfu.btn"), I18N.t("gate.expBoot.text"),
          () => DfuSeDevice.requestDevice(), null,
          async () => (await DfuSeDevice.getAuthorizedDevice()) || null);
        bl = await this._dfuCycle(ctx, step);
        this._ck();
      } catch (e) {
        if (strict || (e && e.message === I18N.t("err.cancelled"))) throw e;
        Util.err("Could not install the new update program: " + (e && e.message));
        step("exp", "warn", I18N.t("err.expOld") + " " + I18N.t("hint.expOld"), 1);
        throw e;          /* the session is gone - the update cannot go on without it */
      }
      if (!bl.expSupported || (sysMark > 0 && (bl.blVersion || 0) < sysMark)) {
        if (strict) throw new UploaderError(I18N.t("err.expOld"), I18N.t("hint.expOld"));
        step("exp", "warn", I18N.t("err.expOld") + " " + I18N.t("hint.expOld"), 1);
        return out(false);
      }
      Util.ok("Update program " + (bl.blVersion ? ((bl.blVersion >> 16) + "." + ((bl.blVersion >> 8) & 255) + "." + (bl.blVersion & 255)) : "") +
              " installed - it can program the expansion board.");
    }
    step("exp", "active", I18N.t("d.expCheck"), null);
    const det = ctx.demo ? { found: !!ctx.demoHasExp, reason: "NO_BOARD" } : await bl.expDetect();
    this._ck();
    if (!det.found) {
      Util.info("Expansion board check: " + det.reason);
      if (det.reason === "NO_BOARD" && !strict) {
        step("exp", "done", I18N.t("d.expNone"), 1);     // nothing fitted - nothing to do
        return out(false);
      }
      /* 2026-11-07: the expansion firmware updates itself (update program
       * 1.0.21+). Firmware from before that answers but cannot take an update
       * over the cable - it needs ONE install with an ST-Link first. */
      const noSelf = /^NO_SELF_UPDATE/.test(det.reason);
      const msg = det.reason === "NO_BOARD" ? I18N.t("err.noExp")
        : noSelf ? I18N.t("err.expNoSelf") : I18N.t("err.expNoBoot", { r: det.reason });
      const hint = noSelf ? I18N.t("hint.expNoSelf") : I18N.t("hint.expRetry");
      if (strict) throw new UploaderError(msg, hint);
      step("exp", "warn", msg + " " + hint, 1);
      return out(false);
    }
    step("exp", "active", I18N.t("d.expFound"), 0);
    try {
      if (ctx.demo) {
        for (let i = 1; i <= 10; i++) { await Util.sleep(150); step("exp", "active", I18N.t("d.expProg", { p: i * 10 }), i / 10); }
      } else {
        await bl.expWrite(ctx.pkg.expansion,
          f => step("exp", "active", I18N.t("d.expProg", { p: Math.round(f * 100) }), f),
          msg => step("exp", "active", msg, null));
      }
    } catch (e) {
      if (strict || (e && e.message === I18N.t("err.cancelled"))) throw e;
      Util.err("Expansion board update failed: " + (e && e.message));
      step("exp", "warn", I18N.t("d.expFailed") + " " + I18N.t("hint.expRetry"), 1);
      return out(false);
    }
    step("exp", "done", I18N.t("d.expDone"), 1);
    return out(true);
  },

  async runExpOnly(ctx) {
    this.cancelRequested = false;
    this.running = true;
    const t0 = Date.now();
    let ok = false;
    try {
      if (!ctx.pkg.expansion) throw new UploaderError(I18N.t("err.noExpFile"));
      if (!Validate.isValidExpansion(ctx.pkg.expansion)) {
        throw new UploaderError(I18N.t("val.exp", { f: "expansion firmware" }));
      }
      await this._acquireWakeLock();
      const step = (ctx.ui && ctx.ui.step) || (() => {});
      /* Same way in as the full update: a running controller is asked to
       * reboot into update mode, a board in BOOT mode gets the system
       * firmware (the part that knows how to flash the expansion) first. */
      let bl = (ctx.pkg.system || ctx.demo)
        ? await this._establishUpdateMode(ctx, step)
        : await this._connectBootloader(ctx, { tries: 3 });
      bl = (await this._expansionPhase(ctx, bl, (id, st, d, p) => {
        step(id, st, d, p);
        if (p != null && ctx.onProgress) ctx.onProgress("exp", p);
      }, true)).bl;
      /* The controller application was not touched - restart into it. */
      if (ctx.autoJump !== false) await bl.jump();
      try { await bl.t.close(); } catch (e) { /* ignore */ }
      Util.ok("Expansion board update finished.");
      ok = true;
    } finally {
      this.running = false;
      await this._releaseWakeLock();
      this._record("action.exp", ok, (Date.now() - t0) / 1000, ctx.version);
    }
  },

  async runEspOnly(ctx) {
    this.cancelRequested = false;
    this.running = true;
    const t0 = Date.now();
    let ok = false;
    try {
      if (!ctx.pkg.esp || !ctx.pkg.esp.firmware) {
        throw new UploaderError(I18N.t("err.noEspFiles"));
      }
      await this._acquireWakeLock();
      let bl = await this._connectBootloader(ctx, { tries: 3 });
      /* Same rev 6 rule as the main flows: only system firmware 1.0.9+
       * reaches the ESP32 on a rev 6 board (USART3/PD8-PD9). */
      if ((bl.blVersion || 0) < 0x00010009 && Cloud.boardNum(bl.boardRev || ctx.board) >= 6) {
        throw new UploaderError(I18N.t("err.espRev6"), I18N.t("hint.espRev6"));
      }
      const hasEsp = await bl.espDetect(true);
      if (!hasEsp) throw new UploaderError(I18N.t("err.noEsp"), I18N.t("hint.noEsp"));
      /* 2026-12-14: through _espWriteAll (saved data kept); its progress also
       * reaches onProgress, as before */
      const stepEsp = (id, st, d, p) => {
        if (ctx.ui && ctx.ui.step) ctx.ui.step(id, st, d, p);
        if (id === "esp" && p != null && ctx.onProgress) ctx.onProgress("esp", p);
      };
      bl = await this._espWriteAll(ctx, bl, stepEsp);
      try { await bl.t.close(); } catch (e) { /* ignore */ }
      Util.ok("ESP32 update finished - controller restarts.");
      ok = true;
    } finally {
      this.running = false;
      await this._releaseWakeLock();
      this._record("action.esp", ok, (Date.now() - t0) / 1000, ctx.version);
    }
  },
};
