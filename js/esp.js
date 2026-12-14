/* GATA Cloud Uploader - ESP32 combined-image builder.
 *
 * Identical to create_combined_esp32_binary() in the Python tool: the four
 * PlatformIO artifacts are merged into ONE image based at 0x1000 so a single
 * ESP_WRITE covers a brand-new (blank) ESP32 chip.
 *
 *   0x01000 bootloader.bin      (offset 0x0000 in the image)
 *   0x08000 partitions.bin      (offset 0x7000)
 *   0x0E000 boot_app0.bin       (offset 0xD000)
 *   0x10000 firmware.bin        (offset 0xF000)
 */
"use strict";

const Esp32 = {
  BASE_ADDR: 0x1000,
  APP_ONLY_ADDR: 0x10000,

  LAYOUT: [
    { key: "bootloader", flashAddr: 0x1000 },
    { key: "partitions", flashAddr: 0x8000 },
    { key: "boot_app0", flashAddr: 0xE000 },
    { key: "firmware", flashAddr: 0x10000 },
  ],

  /* files = { bootloader, partitions, boot_app0, firmware } as Uint8Array. */
  buildCombinedImage(files) {
    for (const part of this.LAYOUT) {
      if (!files[part.key]) throw new UploaderError("Missing ESP32 file: " + part.key + ".bin");
    }
    let end = 0;
    for (const part of this.LAYOUT) {
      end = Math.max(end, (part.flashAddr - this.BASE_ADDR) + files[part.key].length);
    }
    const image = new Uint8Array(end).fill(0xFF);
    for (const part of this.LAYOUT) {
      const off = part.flashAddr - this.BASE_ADDR;
      image.set(files[part.key], off);
      Util.info("ESP32 image: " + part.key + ".bin (" + Util.fmtBytes(files[part.key].length) +
        ") at flash " + Util.hex(part.flashAddr, 5));
    }
    Util.info("Combined ESP32 image: " + Util.fmtBytes(image.length) +
      " based at " + Util.hex(this.BASE_ADDR, 5));
    return image;
  },

  /* Which image goes into the module (2026-12-05).
   *
   * The combined image is ONE write from 0x1000 to the end of the application,
   * and the system firmware erases the whole range first. That range holds the
   * module's own saved data (NVS, 0x9000-0xDFFF): its Wi-Fi name and password,
   * its cloud pairing key and its station id. So every update that wrote the
   * combined image left the station unpaired and off the Wi-Fi - GATE answers
   * "none" to a new key and the station has to be re-paired from the website.
   *
   *   full = true  : the combined image - a module that was never programmed
   *                  (first installation) or was replaced. Saved data erased.
   *   full = false : the application alone at 0x10000 - an update of a module
   *                  that already runs. Boot loader, partition table and the
   *                  saved data are not touched.
   * The system firmware takes ONE module image per session, so the saved-data
   * area cannot be skipped inside a combined write.
   * 2026-12-14: NOT used by the flows any more - they use pickWrites (below),
   * which never erases the saved data. Kept for the tests and the tools. */
  pickImage(files, full) {
    if (full && this.hasCompleteSet(files)) {
      Util.info("Cloud module: WHOLE image (new board, new or replaced module) - a module that was in use loses its saved Wi-Fi and pairing.");
      return { image: this.buildCombinedImage(files), addr: this.BASE_ADDR, full: true };
    }
    if (full) Util.warn("Cloud module: whole image asked for, but the package holds the application only.");
    else Util.info("Cloud module: application only at " + Util.hex(this.APP_ONLY_ADDR, 5) +
      " - saved Wi-Fi and pairing are kept.");
    return { image: files.firmware, addr: this.APP_ONLY_ADDR, full: false };
  },

  hasCompleteSet(files) {
    return this.LAYOUT.every(p => files && files[p.key] && files[p.key].length > 0);
  },

  /* 2026-12-14 (user: "don't want to repair - if GATE answers, we are paired as
   * before"). GATE answers "paired" only for the station KEY it paired with,
   * and that key lives in the module's saved data. The combined image above ran
   * from 0x1000 straight through that area (NVS 0x9000-0xDFFF), so after every
   * whole write the module made a NEW key and GATE answered "none".
   *
   * The whole set now goes in TWO writes that leave the saved data alone:
   *   1. from 0x0E000: boot_app0 + the program (one image, 0xE000 -> end)
   *   2. from 0x01000: boot loader + partition table (one image, ends <= 0x9000)
   * The system firmware erases exactly the size it is sent (4 KB sectors), so
   * neither write reaches 0x9000-0xDFFF. A blank module still gets everything it
   * needs to start (its empty saved-data area is set up by the program at its
   * first start); a module in use keeps its Wi-Fi, its pairing key and its
   * station id. The program goes first: a module in use is fully updated by
   * write 1 alone, write 2 only matters to a blank one. */
  NVS_START: 0x9000,
  NVS_END: 0xE000,

  /* One image from the lowest of `keys` to the end of the highest, 0xFF between. */
  buildPartsImage(files, keys) {
    const parts = this.LAYOUT.filter(p => keys.indexOf(p.key) >= 0);
    for (const part of parts) {
      if (!files[part.key]) throw new UploaderError("Missing ESP32 file: " + part.key + ".bin");
    }
    const base = Math.min.apply(null, parts.map(p => p.flashAddr));
    let end = 0;
    for (const part of parts) end = Math.max(end, (part.flashAddr - base) + files[part.key].length);
    const image = new Uint8Array(end).fill(0xFF);
    for (const part of parts) image.set(files[part.key], part.flashAddr - base);
    return { addr: base, image };
  },

  /* The writes that go into the module - what every flow uses (2026-12-14).
   *   full = false : [the program alone at 0x10000]
   *   full = true  : [program from 0xE000, boot loader + partition table from 0x1000]
   * No write ever covers the saved-data area. */
  pickWrites(files, full) {
    if (full && this.hasCompleteSet(files)) {
      const prog = this.buildPartsImage(files, ["boot_app0", "firmware"]);
      const boot = this.buildPartsImage(files, ["bootloader", "partitions"]);
      if (boot.addr + boot.image.length > this.NVS_START || prog.addr < this.NVS_END) {
        throw new UploaderError("The cloud-module files would overlap its saved data (0x9000-0xDFFF) - nothing written.");
      }
      Util.info("Cloud module: WHOLE set in two writes - the program from " + Util.hex(prog.addr, 5) +
        " (" + Util.fmtBytes(prog.image.length) + "), then the boot loader + partition table from " +
        Util.hex(boot.addr, 5) + " (" + Util.fmtBytes(boot.image.length) +
        "). Its saved data (Wi-Fi, pairing key, 0x9000-0xDFFF) is not touched.");
      return [
        { addr: prog.addr, image: prog.image, what: "program", full: true },
        { addr: boot.addr, image: boot.image, what: "boot loader + partition table", full: true },
      ];
    }
    if (full) Util.warn("Cloud module: whole set asked for, but the package holds the application only.");
    else Util.info("Cloud module: application only at " + Util.hex(this.APP_ONLY_ADDR, 5) +
      " - saved Wi-Fi and pairing are kept.");
    return [{ addr: this.APP_ONLY_ADDR, image: files.firmware, what: "program", full: false }];
  }
};
